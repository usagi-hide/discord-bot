require('dotenv').config();

const { Client, GatewayIntentBits } = require('discord.js');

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
    bachira: new Client({ intents }), // メッセージ返信提案(mail/Slack)
    nagi: new Client({ intents }),    // スライド作成
    reo: new Client({ intents })      // 経理・請求書
};

// 起動確認イベント
Object.entries(aiBots).forEach(([name, bot]) => {
    bot.once('ready', () => console.log(`⚽ [${name.toUpperCase()}] ${bot.user.tag} フィールドイン！`));
});

// 各機能の登録(featuresは自身が担当するBotのイベントを登録する)
require('./features/admin')(adminBot);
require('./features/isagi-orchestrator')(aiBots);
require('./features/bachira-reply')(aiBots);

// --------------------------------------------------
// 🚀 全 Bot 一括ログイン
// --------------------------------------------------
adminBot.login(process.env.DISCORD_TOKEN);
aiBots.isagi.login(process.env.TOKEN_ISAGI);
aiBots.rin.login(process.env.TOKEN_RIN);
aiBots.bachira.login(process.env.TOKEN_BACHIRA);
aiBots.nagi.login(process.env.TOKEN_NAGI);
aiBots.reo.login(process.env.TOKEN_REO);
