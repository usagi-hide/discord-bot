require('dotenv').config();

const { Client, GatewayIntentBits } = require('discord.js');
const { exec } = require('child_process');
const axios = require('axios');

// 共通インテント設定
const intents = [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent
];

// 🤖 Bot クライアント群の初期化
const adminBot = new Client({ intents }); // 管理用Bot
const aiBots = {
    isagi: new Client({ intents }),   // 司令塔
    rin: new Client({ intents }),     // タスク管理
    bachira: new Client({ intents }), // スライド作成
    kurona: new Client({ intents }),  // 返信対応 (mail/slack)
    reo: new Client({ intents })      // 経理・請求書
};

// 設定情報 (.env から取得)
const ADMIN_ID = process.env.ADMIN_ID;
const BOT_ADMIN_CHANNEL_NAME = process.env.BOT_ADMIN_CHANNEL_NAME;

const SSH_KEY_PATH = process.env.SSH_KEY_PATH || '~/.ssh/id_ed25519_usagihide';
const SSH_OPT = `-i ${SSH_KEY_PATH} -o StrictHostKeyChecking=no -o ConnectTimeout=10`;
const WIN_HOST = process.env.WIN_HOST;
const WSL_HOST = process.env.WSL_HOST;
const SCRIPTS_DIR = process.env.SCRIPTS_DIR;

const WSL_START_CMD = `ssh ${SSH_OPT} ${WIN_HOST} "wsl -d Ubuntu -u root service ssh start"`;
const WSL_STOP_CMD = `ssh ${SSH_OPT} ${WIN_HOST} "wsl --shutdown"`;

const DIFY_ON_CMD = `ssh ${SSH_OPT} ${WSL_HOST} "/mnt/c/Users/usagi/dify-on.sh"`;
const DIFY_OFF_CMD = `ssh ${SSH_OPT} ${WSL_HOST} "/mnt/c/Users/usagi/dify-off.sh"`;

const NOTIFY_HUB_CMDS = {
    start: `ssh ${SSH_OPT} ${WSL_HOST} "${SCRIPTS_DIR}/notify-hub-start.sh"`,
    stop: `ssh ${SSH_OPT} ${WSL_HOST} "${SCRIPTS_DIR}/notify-hub-stop.sh"`,
    restart: `ssh ${SSH_OPT} ${WSL_HOST} "${SCRIPTS_DIR}/notify-hub-restart.sh"`,
    status: `ssh ${SSH_OPT} ${WSL_HOST} "${SCRIPTS_DIR}/notify-hub-status.sh"`,
};

// 起動確認イベント
adminBot.once('ready', () => console.log(`🛠️ [ADMIN] ${adminBot.user.tag} 起動完了！`));
Object.entries(aiBots).forEach(([name, bot]) => {
    bot.once('ready', () => console.log(`⚽ [${name.toUpperCase()}] ${bot.user.tag} フィールドイン！`));
});

// --------------------------------------------------
// 🛠️ 1. 管理用 Bot のイベント処理
// --------------------------------------------------
adminBot.on('messageCreate', async message => {
    if (message.author.bot) return;

    if (message.content === '!help' || message.content === '!コマンド') {
        const helpText = `
🤖 **Bot 利用可能コマンド一覧**

🔒 **【管理専用 (#${BOT_ADMIN_CHANNEL_NAME}) 限定】**
• \`!wsl start\` : WSL2を起動します
• \`!wsl stop\` : WSL2を完全停止してメモリを全解放します
• \`!wsl status\` : WSL2の稼働状況を確認します
• \`!dify on\` : Difyを開通してURLを発行します（約10秒）
• \`!dify off\` : Difyのトンネルを安全に閉鎖します
• \`!notify start\` : notify-hub を起動してURLを表示します
• \`!notify stop\` : notify-hub を停止します
• \`!notify restart\` : notify-hub を再起動してURLを表示します
• \`!notify status\` : notify-hub の稼働状況を確認します
• \`!cmd pm2 restart discord-bot\` : Botを再起動します
• \`!help\` / \`!コマンド\` : このヘルプを表示します
`.trim();
        return message.reply(helpText);
    }

    const isAdminCmd = message.content.startsWith('!wsl')
        || message.content.startsWith('!dify')
        || message.content.startsWith('!notify')
        || message.content.startsWith('!cmd pm2 restart');

    if (isAdminCmd) {
        if (message.channel.name !== BOT_ADMIN_CHANNEL_NAME) {
            return message.reply(`⚠️ 管理コマンドは **#${BOT_ADMIN_CHANNEL_NAME}** チャンネルでのみ実行できます。`);
        }
        if (message.author.id !== ADMIN_ID) {
            return message.reply('❌ 権限がありません。');
        }
    }

    if (message.content.startsWith('!wsl')) {
        const sub = message.content.slice('!wsl'.length).trim();
        if (sub === 'start') {
            message.reply('⏳ WSL2を起動しています...');
            exec(WSL_START_CMD, { timeout: 15000 }, (error) => {
                if (error) return message.reply(`⚠️ 起動失敗: ${error.message}`);
                message.reply('🟢 **WSL2が起動しました！** SSH接続が可能です。');
            });
            return;
        }
        if (sub === 'stop') {
            message.reply('⏳ WSL2を停止してメモリを解放しています...');
            exec(WSL_STOP_CMD, { timeout: 15000 }, (error) => {
                if (error) return message.reply(`⚠️ 停止失敗: ${error.message}`);
                message.reply('🔴 **WSL2を停止しました。** メモリが全解放されました。');
            });
            return;
        }
        if (sub === 'status') {
            const statusCmd = `ssh ${SSH_OPT} ${WIN_HOST} "wsl -l -q --running"`;
            exec(statusCmd, { timeout: 10000 }, (error, stdout) => {
                const cleanStdout = (stdout || '').replace(/\0/g, '').replace(/\r/g, '').trim();
                if (error) return message.reply(`⚠️ **エラー:**\n\`\`\`${error.message}\`\`\``);
                if (cleanStdout.length > 0) {
                    message.reply(`🟢 **WSL2は現在稼働中です**\n稼働中: \`${cleanStdout}\``);
                } else {
                    message.reply('🔴 **WSL2は停止しています**');
                }
            });
            return;
        }
    }

    if (message.content === '!dify on') {
        message.reply('⏳ Difyのトンネルを開設中...10秒ほどお待ちください。');
        exec(DIFY_ON_CMD, (error, stdout) => {
            if (error) return message.reply(`⚠️ エラー: ${error.message}`);
            message.reply(`🌐 **Difyが開通しました！**\nURL: ${stdout.trim()}`);
        });
        return;
    }

    if (message.content === '!dify off') {
        exec(DIFY_OFF_CMD, (error, stdout) => {
            if (error) return message.reply(`⚠️ エラー: ${error.message}`);
            message.reply(`🔒 ${stdout.trim()}`);
        });
        return;
    }

    if (message.content.startsWith('!notify')) {
        const sub = message.content.slice('!notify'.length).trim();
        const cmd = NOTIFY_HUB_CMDS[sub];
        if (!cmd) return message.reply('⚠️ `!notify start` / `stop` / `restart` / `status` のいずれかを指定してください。');

        exec(cmd, { timeout: 15000 }, (error, stdout, stderr) => {
            if (error) return message.reply(`⚠️ エラー: ${error.message}`);
            const result = (stdout || stderr || '実行完了').trim();
            if (sub === 'start' || sub === 'restart') {
                message.reply(`🌐 **notify-hub が${sub === 'start' ? '起動' : '再起動'}しました！**\nURL: ${result}`);
            } else {
                message.reply(`💻 ${result}`);
            }
        });
        return;
    }

    if (message.content === '!cmd pm2 restart discord-bot') {
        await message.reply('🔄 Botを再起動しています...');
        setTimeout(() => exec('pm2 restart discord-bot'), 1000);
        return;
    }
});

// --------------------------------------------------
// ⚽ 2. ブルーロック AI オーケストレーター処理 (Isagi 監視)
// --------------------------------------------------
aiBots.isagi.on('messageCreate', async message => {
    if (message.author.bot) return;

    // #orchestrator チャンネル以外での発言はスルー
    if (message.channel.id !== process.env.CHANNEL_ORCHESTRATOR_ID) return;

    try {
        await message.react('🧩'); // 思考中リアクション

        // Dify API 呼び出し
        const difyResponse = await axios.post(
            `${process.env.DIFY_BASE_URL}/workflows/run`,
            {
                inputs: {},
                query: message.content,
                response_mode: 'blocking',
                user: message.author.id
            },
            {
                headers: {
                    'Authorization': `Bearer ${process.env.DIFY_MAIN_API_KEY}`,
                    'Content-Type': 'application/json'
                }
            }
        );

        let outputs = difyResponse.data?.data?.outputs;
        if (typeof outputs === 'string') {
            outputs = JSON.parse(outputs);
        }

        // 送信先キャラ、チャンネル、コンテンツの抽出
        const { target_bot, target_channel_id, content } = outputs || {};

        if (!target_bot || !target_channel_id || !content) {
            throw new Error('Dify からの返答フォーマットが不正です。(target_bot, target_channel_id, content が必要です)');
        }

        // 担当する AI Bot の特定
        const selectedBot = aiBots[target_bot.toLowerCase()];
        if (!selectedBot) {
            throw new Error(`指定された Bot [${target_bot}] が存在しません。`);
        }

        // 対象チャンネルへメッセージ投稿
        const targetChannel = await selectedBot.channels.fetch(target_channel_id);
        if (targetChannel) {
            await targetChannel.send(content);
            await message.react('⚽'); // 成功リアクション
        } else {
            throw new Error(`チャンネル ID [${target_channel_id}] が見つかりませんでした。`);
        }

    } catch (error) {
        console.error('AI Orchestration Error:', error.response?.data || error.message);
        await message.react('❌');
        await message.reply(`💥 **エラーが発生しました:**\n\`\`\`${error.message}\`\`\``);
    }
});

// --------------------------------------------------
// 🚀 3. 全 Bot 一括ログイン
// --------------------------------------------------
adminBot.login(process.env.DISCORD_TOKEN);
aiBots.isagi.login(process.env.TOKEN_ISAGI);
aiBots.rin.login(process.env.TOKEN_RIN);
aiBots.bachira.login(process.env.TOKEN_BACHIRA);
aiBots.kurona.login(process.env.TOKEN_KURONA);
aiBots.reo.login(process.env.TOKEN_REO);
