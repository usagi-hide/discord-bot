const fs = require('fs');
const path = require('path');
const axios = require('axios');
const { App: SlackApp } = require('@slack/bolt');
const {
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    EmbedBuilder,
    ModalBuilder,
    TextInputBuilder,
    TextInputStyle
} = require('discord.js');

const XAI_API_KEY = process.env.XAI_API_KEY;
const XAI_BASE_URL = process.env.XAI_BASE_URL || 'https://api.x.ai/v1';
const XAI_MODEL = process.env.XAI_MODEL || 'grok-4-latest';
const MAX_RETRY_COUNT = 5;

// Discord側の投稿先(提案メッセージをボタン付きで表示するチャンネル)
const CHANNEL_SLACK_REPLY_ID = process.env.CHANNEL_SLACK_REPLY_ID;

const slackApp = new SlackApp({
    token: process.env.SLACK_USER_TOKEN,
    appToken: process.env.SLACK_APP_TOKEN,
    socketMode: true,
    // trueだとコンストラクタ内で即座にauth.testを実行し、そのPromiseがどこにも
    // 束縛されないため無効トークン時に捕捉不能なunhandledRejectionになる。
    // falseにして検証をイベント処理時(app.error()で捕捉可能な経路)に遅延させる。
    tokenVerificationEnabled: false,
});

// Slack側の認証エラー等でプロセス全体(他のBotも含む)が
// 巻き込まれて落ちないよう、Bolt内部のエラーをここで受け止める
slackApp.error(async (error) => {
    console.error('Slack App Error:', error);
});

// key: 提案メッセージ(bachiraがDiscordに投稿したボタン付きメッセージ)のID
// value: { originalText, slackChannelId, channelLabel, slackThreadTs, draftText, retryCount }
//
// pm2再起動でMapの中身が消えると、再起動前に出した提案のボタンが押せなくなる
// (「対象の提案が見つかりませんでした」エラーになる)ため、set/delete毎にJSONファイルへ
// 同期的に書き出して永続化する。書き込み頻度は新着メッセージ・ボタン操作単位なので低く、
// 同期I/Oで十分。
const STATE_FILE = path.join(__dirname, '..', 'data', 'bachira-reply-states.json');

function loadReplyStates() {
    try {
        const raw = fs.readFileSync(STATE_FILE, 'utf8');
        return new Map(Object.entries(JSON.parse(raw)));
    } catch (error) {
        if (error.code !== 'ENOENT') {
            console.error('Failed to load reply states:', error.message);
        }
        return new Map();
    }
}

class PersistentMap {
    constructor(initialEntries, filePath) {
        this.map = new Map(initialEntries);
        this.filePath = filePath;
    }

    get(key) { return this.map.get(key); }

    set(key, value) {
        this.map.set(key, value);
        this._save();
        return this;
    }

    delete(key) {
        const result = this.map.delete(key);
        this._save();
        return result;
    }

    _save() {
        try {
            fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
            fs.writeFileSync(this.filePath, JSON.stringify(Object.fromEntries(this.map), null, 2));
        } catch (error) {
            console.error('Failed to save reply states:', error.message);
        }
    }
}

const replyStates = new PersistentMap(loadReplyStates(), STATE_FILE);

// key: Slackチャンネル/DM ID, value: 表示名(#channel-name や DMの相手名)
const channelLabelCache = new Map();

async function resolveChannelLabel(channelId) {
    if (channelLabelCache.has(channelId)) return channelLabelCache.get(channelId);

    let label = channelId;
    try {
        const info = await slackApp.client.conversations.info({ channel: channelId });
        if (info.channel?.is_im) {
            label = 'DM';
        } else {
            label = `#${info.channel?.name || channelId}`;
        }
    } catch (error) {
        console.error('conversations.info failed:', error.data || error.message);
    }

    channelLabelCache.set(channelId, label);
    return label;
}

async function generateReplyDraft(originalText, feedback = null) {
    const systemPrompt = 'あなたは丁寧なビジネスチャットの返信文を作成するアシスタントです。簡潔で失礼のない返信案を1つだけ提案してください。前置きや説明は不要で、返信文の本文のみを出力してください。';

    let userPrompt = `以下のメッセージへの返信案を作成してください。\n\n---\n${originalText}\n---`;
    if (feedback) {
        userPrompt += `\n\n前回の提案は不採用でした。以下の点を踏まえて別の案を作成してください: ${feedback}`;
    }

    const response = await axios.post(
        `${XAI_BASE_URL}/chat/completions`,
        {
            model: XAI_MODEL,
            messages: [
                { role: 'system', content: systemPrompt },
                { role: 'user', content: userPrompt }
            ]
        },
        {
            headers: {
                'Authorization': `Bearer ${XAI_API_KEY}`,
                'Content-Type': 'application/json'
            }
        }
    );

    return response.data.choices[0].message.content.trim();
}

function buildReplyProposalPayload(originalText, draftText, retryCount, channelLabel) {
    const embed = new EmbedBuilder()
        .setColor(0x5865F2)
        .setTitle('💬 返信案の提案')
        .addFields(
            { name: `元メッセージ(Slack ${channelLabel})`, value: originalText.slice(0, 1000) || '(空)' },
            { name: '提案する返信文', value: draftText.slice(0, 1000) || '(空)' }
        )
        .setFooter({ text: `再提案回数: ${retryCount}/${MAX_RETRY_COUNT}` });

    const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('reply_send').setLabel('✅ 送信').setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId('reply_retry').setLabel('🔄 再提案').setStyle(ButtonStyle.Secondary)
            .setDisabled(retryCount >= MAX_RETRY_COUNT),
        new ButtonBuilder().setCustomId('reply_edit').setLabel('✏️ 編集').setStyle(ButtonStyle.Primary)
    );

    return { embeds: [embed], components: [row] };
}

// Slackの元メッセージのスレッドへ実際に返信を送信する
async function sendReplyToDestination(state, finalText) {
    await slackApp.client.chat.postMessage({
        channel: state.slackChannelId,
        thread_ts: state.slackThreadTs,
        text: finalText,
    });
}

// --------------------------------------------------
// 💬 メッセージ返信提案機能 (Bachira担当)
// Slack Socket Mode でSlackの新着をリアルタイムに検知し、
// Discord側にボタン付きの返信案を提案する。
// --------------------------------------------------
module.exports = function registerBachiraReply(aiBots) {
    const bachira = aiBots.bachira;

    // ユーザートークン自身(監視に使っているSlackアカウント本人)のuser_id。
    // ユーザートークンだと本人が送ったメッセージもイベントとして飛んでくるため、
    // 自分自身への返信案生成を避けるのに使う。起動時に一度だけ取得する。
    let slackSelfUserId = null;

    slackApp.event('message', async ({ event }) => {
        console.log(`[BACHIRA] Slack message event received: channel=${event.channel} type=${event.channel_type} user=${event.user} subtype=${event.subtype || '-'}`);

        if (event.subtype || event.bot_id) return; // 編集/削除/Bot自身の投稿は無視
        if (slackSelfUserId && event.user === slackSelfUserId) return; // 監視アカウント本人の発言は無視

        // 全チャンネル監視だと無関係な雑談まで拾ってしまうため、
        // 自分へのメンションとDM(1:1 / グループDM)だけを対象にする
        const isDirectMessage = event.channel_type === 'im' || event.channel_type === 'mpim';
        const isMentioned = Boolean(slackSelfUserId) && event.text?.includes(`<@${slackSelfUserId}`);
        if (!isDirectMessage && !isMentioned) {
            console.log('[BACHIRA] -> skipped (not a DM/mention)');
            return;
        }
        console.log('[BACHIRA] -> matched, generating draft');

        try {
            const [draft, channelLabel] = await Promise.all([
                generateReplyDraft(event.text),
                resolveChannelLabel(event.channel)
            ]);

            const proposalChannel = await bachira.channels.fetch(CHANNEL_SLACK_REPLY_ID);
            const payload = buildReplyProposalPayload(event.text, draft, 0, channelLabel);
            const proposalMessage = await proposalChannel.send(payload);

            replyStates.set(proposalMessage.id, {
                originalText: event.text,
                slackChannelId: event.channel,
                channelLabel,
                slackThreadTs: event.ts,
                draftText: draft,
                retryCount: 0
            });
        } catch (error) {
            console.error('Reply Draft Generation Error:', error.response?.data || error.message);
        }
    });

    // Discordクライアントのログイン完了後にSlack Socket Mode接続を開始する
    bachira.once('ready', async () => {
        try {
            const authTest = await slackApp.client.auth.test();
            slackSelfUserId = authTest.user_id;
        } catch (error) {
            console.error('Slack auth.test failed:', error.data || error.message);
        }

        await slackApp.start();
        console.log('⚡️ [BACHIRA] Slack Socket Mode 接続完了');
    });

    bachira.on('interactionCreate', async interaction => {
        // ① モーダル送信(編集後の内容確定)
        if (interaction.isModalSubmit() && interaction.customId.startsWith('reply_edit_modal_')) {
            const targetMessageId = interaction.customId.replace('reply_edit_modal_', '');
            const state = replyStates.get(targetMessageId);
            if (!state) {
                return interaction.reply({ content: '⚠️ 対象の提案が見つかりませんでした(期限切れの可能性があります)。', ephemeral: true });
            }

            const editedText = interaction.fields.getTextInputValue('reply_text_input');
            state.draftText = editedText;
            replyStates.set(targetMessageId, state);

            const proposalMessage = await interaction.channel.messages.fetch(targetMessageId);
            await proposalMessage.edit(buildReplyProposalPayload(state.originalText, state.draftText, state.retryCount, state.channelLabel));

            return interaction.reply({ content: '✏️ 提案文を編集しました。内容を確認して送信/再提案を選んでください。', ephemeral: true });
        }

        // ② ボタン押下
        if (!interaction.isButton()) return;
        if (!['reply_send', 'reply_retry', 'reply_edit'].includes(interaction.customId)) return;

        const targetMessageId = interaction.message.id;
        const state = replyStates.get(targetMessageId);
        if (!state) {
            return interaction.reply({ content: '⚠️ 対象の提案が見つかりませんでした(期限切れの可能性があります)。', ephemeral: true });
        }

        if (interaction.customId === 'reply_send') {
            await sendReplyToDestination(state, state.draftText);
            replyStates.delete(targetMessageId);

            await interaction.update({
                embeds: [interaction.message.embeds[0]],
                components: [] // ボタンを消して完了状態にする
            });
            return;
        }

        if (interaction.customId === 'reply_retry') {
            if (state.retryCount >= MAX_RETRY_COUNT) {
                return interaction.reply({ content: '⚠️ 再提案回数の上限に達しました。編集ボタンから直接修正してください。', ephemeral: true });
            }
            await interaction.deferUpdate();

            const newDraft = await generateReplyDraft(state.originalText, `前回の提案(${state.draftText})は不採用でした。別の切り口で提案してください。`);
            state.draftText = newDraft;
            state.retryCount += 1;
            replyStates.set(targetMessageId, state);

            await interaction.editReply(buildReplyProposalPayload(state.originalText, state.draftText, state.retryCount, state.channelLabel));
            return;
        }

        if (interaction.customId === 'reply_edit') {
            const modal = new ModalBuilder()
                .setCustomId(`reply_edit_modal_${targetMessageId}`)
                .setTitle('返信文を編集');

            const textInput = new TextInputBuilder()
                .setCustomId('reply_text_input')
                .setLabel('返信文')
                .setStyle(TextInputStyle.Paragraph)
                .setValue(state.draftText.slice(0, 4000))
                .setRequired(true);

            modal.addComponents(new ActionRowBuilder().addComponents(textInput));
            await interaction.showModal(modal);
            return;
        }
    });
};
