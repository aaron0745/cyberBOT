const express = require('express');
const https = require('https');
const mongoose = require('mongoose');
const { getStats, getHistory } = require('./monitor');
const app = express();

let clientRef = null;
let lastHealthPing = null;
const recentLogs = [];

function addLog(type, msg) {
    recentLogs.unshift({
        time: new Date().toISOString(),
        type,
        msg: typeof msg === 'string' ? msg : (msg?.stack || JSON.stringify(msg))
    });
    if (recentLogs.length > 25) recentLogs.pop();
}

// Public and minimal on purpose: this is what the external pingers hit.
// It exposes no IDs, tokens or logs.
app.get('/health', (req, res) => {
    const ua = (req.get('user-agent') || 'unknown').slice(0, 120);
    lastHealthPing = { time: new Date().toISOString(), source: ua };
    console.log(`[Health] Ping received from "${ua}"`);
    res.json({
        status: 'ok',
        uptime: Math.floor(process.uptime()),
        discordReady: clientRef?.isReady?.() || false
    });
});

// Private diagnostics. Disabled (404) unless STATS_KEY is set in the environment.
//   /stats?key=YOURKEY               current state + last 30 minutes in memory
//   /stats?key=YOURKEY&history=200   plus the last 200 records saved in MongoDB
app.get('/stats', async (req, res) => {
    const key = process.env.STATS_KEY;
    if (!key || req.query.key !== key) return res.status(404).send('Bot is running!');

    const wsStates = ['READY', 'CONNECTING', 'RECONNECTING', 'IDLE', 'NEARLY', 'DISCONNECTED', 'WAITING_FOR_GUILDS', 'IDENTIFYING', 'RESUMING'];
    const mongoStates = ['DISCONNECTED', 'CONNECTED', 'CONNECTING', 'DISCONNECTING'];
    const n = Math.min(Number(req.query.history) || 0, 1000);

    try {
        res.json({
            status: 'ok',
            uptime: Math.floor(process.uptime()),
            deployedCommit: process.env.RENDER_GIT_COMMIT || 'unknown',
            botActive: process.env.BOT_ACTIVE !== 'false',
            discord: {
                ready: clientRef?.isReady?.() || false,
                status: wsStates[clientRef?.ws?.status] || clientRef?.ws?.status,
                ping: clientRef?.ws?.ping ?? -1,
                user: clientRef?.user?.tag || null,
                guildCount: clientRef?.guilds?.cache?.size || 0,
                commandsCount: clientRef?.commands?.size || 0
            },
            mongodb: {
                readyState: mongoStates[mongoose.connection.readyState] || mongoose.connection.readyState
            },
            ...getStats(),
            lastHealthPing,
            recentLogs,
            history: n ? await getHistory(n) : undefined
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Everything else (including "/") gets the plain reply.
app.use((req, res) => {
    res.send('Bot is running!');
});

function keepAlive(client) {
    if (client) clientRef = client;
    const port = process.env.PORT || 3000;
    app.listen(port, () => {
        console.log(`Server is ready on port ${port}. Keep-alive active.`);

        // Backup self-ping every 7 minutes (survives 1 missed ping under Render's 15m idle limit).
        // External pingers (e.g. cron-job.org) are still needed to wake a stopped container.
        const base = (process.env.RENDER_URL || '').trim().replace(/\/+$/, '');
        if (!base) return;
        setInterval(() => {
            const req = https.get(`${base}/health`, { headers: { 'User-Agent': 'CyberBOT-SelfPing' } }, (resp) => {
                resp.resume(); // consume the response to free the socket
                console.log(`[Self-Ping] Status: ${resp.statusCode}`);
            });
            req.setTimeout(10000, () => {
                req.destroy();
                console.log('[Self-Ping]: Request timed out after 10s, connection reset.');
            });
            req.on('error', (err) => {
                console.log(`[Self-Ping Error]: ${err.message}`);
                addLog('SELF_PING_ERROR', err.message);
            });
        }, 7 * 60 * 1000);
    });
}

module.exports = { keepAlive, addLog };
