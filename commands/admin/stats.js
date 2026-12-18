const { SlashCommandBuilder, PermissionFlagsBits, EmbedBuilder } = require('discord.js');
const mongoose = require('mongoose');
const { execSync } = require('child_process');
const { getStats, getHistory } = require('../../monitor');
const { getRegion, formatUptime } = require('../../utils');

const WS_STATES = ['READY', 'CONNECTING', 'RECONNECTING', 'IDLE', 'NEARLY', 'DISCONNECTED', 'WAITING_FOR_GUILDS', 'IDENTIFYING', 'RESUMING'];
const MONGO_STATES = ['DISCONNECTED', 'CONNECTED', 'CONNECTING', 'DISCONNECTING'];
const MB = 1024 * 1024;

function getCommitInfo() {
    let commit = process.env.RENDER_GIT_COMMIT || '';
    let branch = process.env.RENDER_GIT_BRANCH || '';
    const repoSlug = process.env.RENDER_GIT_REPO_SLUG || 'aaron0745/cyberBOT';
    if (!commit) {
        try {
            commit = execSync('git rev-parse HEAD').toString().trim();
            branch = branch || execSync('git rev-parse --abbrev-ref HEAD').toString().trim();
        } catch (_) {}
    }
    const shortCommit = commit ? commit.substring(0, 7) : 'Unknown';
    const commitDisplay = (commit && commit !== 'Unknown')
        ? `[\`${shortCommit}\`](https://github.com/${repoSlug}/commit/${commit})`
        : '`Unknown`';
    return { commitDisplay, branch: branch || 'main' };
}

module.exports = {
    data: new SlashCommandBuilder()
        .setName('stats')
        .setDescription('View live bot region, uptime, memory, CPU, and monitor telemetry')
        .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),
    async execute(interaction) {
        await interaction.deferReply({ flags: 64 });

        if (!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
            return interaction.editReply({ content: '⛔ Only administrators can use this command.' });
        }

        try {
            const [region, history] = await Promise.all([
                getRegion(),
                getHistory(15)
            ]);

            const monitorStats = getStats();
            const latest = monitorStats.latest;
            const liveMem = process.memoryUsage();
            const rssMB = latest ? latest.rssMB : Math.round((liveMem.rss / MB) * 10) / 10;
            const heapUsedMB = latest ? latest.heapUsedMB : Math.round((liveMem.heapUsed / MB) * 10) / 10;
            const heapTotalMB = latest ? latest.heapTotalMB : Math.round((liveMem.heapTotal / MB) * 10) / 10;

            const uptimeSec = Math.floor(process.uptime());
            const bootUnix = Math.floor(Date.now() / 1000) - uptimeSec;
            const client = interaction.client;
            const wsStatus = WS_STATES[client.ws?.status] || String(client.ws?.status ?? 'UNKNOWN');
            const mongoState = MONGO_STATES[mongoose.connection.readyState] || String(mongoose.connection.readyState);
            const isHealthy = client.isReady() && mongoose.connection.readyState === 1;

            const { commitDisplay, branch } = getCommitInfo();

            // Build memory & event-loop line
            const memLines = [
                `RSS: \`${rssMB} MB\` • Heap: \`${heapUsedMB}/${heapTotalMB} MB\``
            ];
            if (latest?.containerMemMB != null) {
                const limitStr = latest.containerLimitMB ? `/${latest.containerLimitMB}` : '';
                memLines.push(`Container: \`${latest.containerMemMB}${limitStr} MB\``);
            }
            if (latest) {
                memLines.push(`CPU: \`${latest.cpuPct}%\` • Loop Lag (p99/max): \`${latest.loopLagP99Ms}ms / ${latest.loopLagMaxMs}ms\``);
            } else {
                memLines.push('*(Waiting for first 60s monitor snapshot for CPU / loop lag)*');
            }

            // Summarize last START / GAP lifecycle record if present
            const lastStart = [...history].reverse().find(d => d.event === 'START');
            const lastGap = [...history].reverse().find(d => d.event === 'GAP');
            const lifecycleLines = [];
            if (lastStart) {
                const gapInfo = lastStart.gapMin != null ? ` (downtime ~${lastStart.gapMin}m)` : '';
                lifecycleLines.push(`Previous Run: \`${lastStart.prevEnd || 'unknown'}\`${gapInfo}`);
            }
            if (lastGap) {
                lifecycleLines.push(`Last Freeze Gap: ~\`${lastGap.gapMin}m\` (<t:${Math.floor(new Date(lastGap.t).getTime() / 1000)}:R>)`);
            }
            lifecycleLines.push(
                `RENDER_URL: ${process.env.RENDER_URL ? '✅' : '❌'} • STATS_KEY: ${process.env.STATS_KEY ? '✅' : '❌'} • BOT_ACTIVE: ${process.env.BOT_ACTIVE !== 'false' ? '✅' : '❌'}`
            );

            const embed = new EmbedBuilder()
                .setTitle('📊 CyberBOT System Telemetry')
                .setColor(isHealthy ? 0x00FF78 : 0xFFA500)
                .addFields(
                    { name: '🌍 Region', value: `\`${region}\``, inline: true },
                    { name: '🖥️ Instance', value: `\`${monitorStats.instance}\``, inline: true },
                    { name: '⏱️ Uptime', value: `\`${formatUptime(uptimeSec)}\` (up <t:${bootUnix}:R>)`, inline: true },
                    {
                        name: '🛰️ Discord Gateway',
                        value: `Ready: ${client.isReady() ? '🟢 YES' : '🔴 NO'}\nStatus: \`${wsStatus}\`\nPing: \`${Math.round(client.ws?.ping ?? -1)}ms\``,
                        inline: true
                    },
                    {
                        name: '🗄️ Database & Scope',
                        value: `MongoDB: \`${mongoState}\`\nGuilds: \`${client.guilds.cache.size}\`\nCommands: \`${client.commands.size}\``,
                        inline: true
                    },
                    {
                        name: '📦 Deployment',
                        value: `Commit: ${commitDisplay}\nBranch: \`${branch}\`\nNode: \`${process.version}\``,
                        inline: true
                    },
                    { name: '🧠 Memory & Event Loop', value: memLines.join('\n'), inline: false },
                    { name: '📜 Lifecycle & Config', value: lifecycleLines.join('\n'), inline: false }
                )
                .setFooter({ text: 'Backup self-ping: 7m • Monitor snapshots: 60s' })
                .setTimestamp();

            await interaction.editReply({ embeds: [embed] });
        } catch (error) {
            console.error('Error executing /stats:', error);
            await interaction.editReply({ content: `❌ Failed to gather telemetry: \`${error.message}\`` }).catch(() => null);
        }
    }
};
