const { keepAlive, addLog } = require('./keep_alive');
const { connectDB } = require('./database/mongoose');
const { startMonitor } = require('./monitor');

process.env.TZ = 'Asia/Kolkata';

// Prevent unhandled errors or rejected promises from crashing the bot process
process.on('unhandledRejection', (reason, promise) => {
    console.error('⚠️ Unhandled Rejection at:', promise, 'reason:', reason);
    addLog('UNHANDLED_REJECTION', reason?.stack || reason);
});

process.on('uncaughtException', (err) => {
    console.error('⚠️ Uncaught Exception thrown:', err);
    addLog('UNCAUGHT_EXCEPTION', err?.stack || err);
});
const fs = require('node:fs');
const path = require('node:path');
const { Client, Collection, GatewayIntentBits } = require('discord.js');
require('dotenv').config();

const client = new Client({ 
    intents: [
        GatewayIntentBits.Guilds, 
        GatewayIntentBits.GuildMessages, 
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.GuildMembers
    ] 
});

client.commands = new Collection();
const commandsPath = path.join(__dirname, 'commands');

function loadCommands(dir) {
    if (!fs.existsSync(dir)) return;
    const files = fs.readdirSync(dir);
    for (const file of files) {
        const fullPath = path.join(dir, file);
        if (fs.statSync(fullPath).isDirectory()) {
            loadCommands(fullPath);
        } else if (file.endsWith('.js')) {
            const command = require(fullPath);
            if ('data' in command && 'execute' in command) {
                client.commands.set(command.data.name, command);
            }
        }
    }
}

loadCommands(commandsPath);

const eventsPath = path.join(__dirname, 'events');
if (fs.existsSync(eventsPath)) {
    const eventFiles = fs.readdirSync(eventsPath).filter(file => file.endsWith('.js'));
    for (const file of eventFiles) {
        const filePath = path.join(eventsPath, file);
        const event = require(filePath);
        if (event.once) {
            client.once(event.name, (...args) => event.execute(...args, client));
        } else {
            client.on(event.name, (...args) => event.execute(...args, client));
        }
    }
}

// Client connection diagnostics
client.on('debug', (info) => {
    if (!info.includes('Heartbeat')) {
        addLog('DISCORD_DEBUG', info);
    }
});
client.rest.on('rateLimited', (info) => {
    addLog('REST_RATE_LIMITED', JSON.stringify(info));
});
client.rest.on('invalidRequestWarning', (info) => {
    addLog('REST_INVALID_REQUEST', JSON.stringify(info));
});
client.on('error', (err) => {
    console.error('❌ Discord Client Error:', err);
    addLog('DISCORD_CLIENT_ERROR', err?.message || err);
});
client.on('shardError', (err) => {
    console.error('❌ Discord Shard Error:', err);
    addLog('DISCORD_SHARD_ERROR', err?.message || err);
});
client.on('shardDisconnect', (event, id) => {
    console.warn(`🔌 Discord Shard ${id} disconnected (code: ${event.code}, reason: ${event.reason})`);
    addLog('DISCORD_DISCONNECT', `Shard ${id} disconnected code=${event.code} reason=${event.reason}`);
});

keepAlive(client);

// ---------------------------------------------------------------------------
// Multi-region switching: only the service with BOT_ACTIVE != 'false' logs in.
// Set BOT_ACTIVE=false on standby services so two copies never run at once.
// ---------------------------------------------------------------------------
const BOT_ACTIVE = process.env.BOT_ACTIVE !== 'false';

// Gateway watchdog: if Discord stays disconnected for 10 minutes, exit so
// Render restarts the service (the uncaughtException handler above would
// otherwise keep a half-dead process alive forever).
function startGatewayWatchdog() {
    const LIMIT_MS = 10 * 60 * 1000;
    let notReadySince = Date.now();
    setInterval(() => {
        if (client.isReady()) { notReadySince = null; return; }
        notReadySince ??= Date.now();
        if (Date.now() - notReadySince > LIMIT_MS) {
            console.error('[Watchdog] Discord gateway down for 10+ minutes. Exiting so Render restarts the service.');
            addLog('WATCHDOG_EXIT', 'Gateway down for 10+ minutes');
            process.exit(1);
        }
    }, 30 * 1000).unref();
}

if (!BOT_ACTIVE) {
    console.log('💤 Standby instance (BOT_ACTIVE=false): not connecting to Discord or MongoDB.');
} else {
    // Connect to MongoDB before logging in
    connectDB()
        .then(async () => {
            await startMonitor({ client, addLog }); // memory/CPU/lifecycle logging to MongoDB
            const rawToken = process.env.DISCORD_TOKEN;
            const token = rawToken ? rawToken.trim() : null;
            addLog('STARTUP_LOGIN_CALL', `Attempting login with token length: ${token ? token.length : 0}`);
            console.log('🔄 Connecting to Discord Gateway...');
            startGatewayWatchdog();
            await client.login(token);
            addLog('STARTUP_LOGIN_SUCCESS', `Logged in as ${client.user?.tag}`);
        })
        .catch((err) => {
            console.error('❌ Fatal Startup Error:', err);
            addLog('FATAL_STARTUP', err?.stack || err?.message || err);
            process.exit(1);
        });
}
