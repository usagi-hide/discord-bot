const axios = require('axios');

// --------------------------------------------------
// ⚽ ブルーロック AI オーケストレーター処理 (Isagi 監視)
// --------------------------------------------------
module.exports = function registerIsagiOrchestrator(aiBots) {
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
};
