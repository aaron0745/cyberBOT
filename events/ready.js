const { Events, ActivityType, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const { Models } = require('../database/mongoose');
const { getRegion, formatUptime } = require('../utils');
const { getPreviousRunInfo } = require('../monitor');

module.exports = {
    name: Events.ClientReady,
    once: true,
    async execute(client) {
        console.log(`✅ Logged in as ${client.user.tag}`);
        console.log('🚀 CyberBOT Node.js migration operational.');

        // Auto-sync guild slash commands on startup if GUILD_ID is provided
        if (process.env.GUILD_ID && client.commands && client.commands.size > 0) {
            try {
                const commandList = Array.from(client.commands.values()).map(c => c.data.toJSON());
                await client.application.commands.set(commandList, process.env.GUILD_ID);
                console.log(`✅ Auto-synced ${commandList.length} slash commands to guild ${process.env.GUILD_ID}.`);
            } catch (cmdErr) {
                console.warn('⚠️ Could not auto-sync commands on startup:', cmdErr.message);
            }
        }

        // Send startup deployment alert in Admin Logs Channel
        try {
            const adminLogConf = await Models.Config.findOne({ key: 'channel_admin_logs' });
            if (adminLogConf && adminLogConf.value) {
                const adminChannel = client.channels.cache.get(adminLogConf.value) || await client.channels.fetch(adminLogConf.value).catch(() => null);
                if (adminChannel) {
                    let commit = process.env.RENDER_GIT_COMMIT || '';
                    let branch = process.env.RENDER_GIT_BRANCH || '';
                    let repoSlug = process.env.RENDER_GIT_REPO_SLUG || 'aaron0745/cyberBOT';
                    if (!commit) {
                        try {
                            const { execSync } = require('child_process');
                            commit = execSync('git rev-parse HEAD').toString().trim();
                            branch = execSync('git rev-parse --abbrev-ref HEAD').toString().trim();
                        } catch (e) {}
                    }
                    const shortCommit = commit ? commit.substring(0, 7) : 'Unknown';
                    const commitDisplay = (commit && commit !== 'Unknown')
                        ? `[\`${shortCommit}\`](https://github.com/${repoSlug}/commit/${commit})`
                        : '`Unknown`';
                    const region = await getRegion();

                    const prevInfo = getPreviousRunInfo();
                    const startupFields = [
                        { name: '📦 Deployed Commit', value: commitDisplay, inline: true },
                        { name: '🌿 Branch', value: `\`${branch || 'main'}\``, inline: true },
                        { name: '🌍 Region', value: `\`${region}\``, inline: true },
                        { name: '⏱️ Boot Time', value: `<t:${Math.floor(Date.now() / 1000)}:R>`, inline: true }
                    ];
                    if (prevInfo?.diagnosis) {
                        startupFields.push({
                            name: '🕵️ Previous Run',
                            value: `\`${prevInfo.prevEnd}\` (${prevInfo.event}, gap ~${prevInfo.gapMin ?? '?'}m)\n*${prevInfo.diagnosis.possibility}*`,
                            inline: false
                        });
                    }

                    const startupEmbed = new EmbedBuilder()
                        .setTitle('🟢 CyberBOT System Online')
                        .setColor(0x00FF78)
                        .addFields(startupFields)
                        .setFooter({ text: 'Render Deployment Monitor' })
                        .setTimestamp();

                    await adminChannel.send({ embeds: [startupEmbed] });

                    if (prevInfo?.diagnosis && (prevInfo.diagnosis.severity === 'danger' || prevInfo.diagnosis.severity === 'warn')) {
                        const statsParts = [
                            `Event: \`${prevInfo.event}\``,
                            prevInfo.uptimeS != null ? `Uptime: \`${formatUptime(prevInfo.uptimeS)}\`` : null,
                            prevInfo.rssMB != null ? `RSS: \`${prevInfo.rssMB} MB\`` : null,
                            prevInfo.containerMemMB != null ? `Container: \`${prevInfo.containerMemMB}${prevInfo.containerLimitMB ? `/${prevInfo.containerLimitMB}` : ''} MB\`` : null,
                            prevInfo.loopLagMaxMs != null ? `Loop Lag Max: \`${prevInfo.loopLagMaxMs}ms\`` : null,
                            prevInfo.discord ? `Discord: \`${prevInfo.discord}\`` : null
                        ].filter(Boolean);

                        const crashEmbed = new EmbedBuilder()
                            .setTitle('⚠️ Previous Session Crash / Outage Diagnostic')
                            .setColor(prevInfo.diagnosis.severity === 'danger' ? 0xFF3333 : 0xFFA500)
                            .addFields(
                                { name: '🌍 Region', value: `\`${region}\``, inline: true },
                                { name: '⏱️ Downtime', value: `~\`${prevInfo.gapMin ?? '?'} min\``, inline: true },
                                { name: '⚠️ Possibility', value: prevInfo.diagnosis.possibility, inline: false },
                                { name: '📊 Last Recorded Snapshot', value: statsParts.join(' • ') || 'N/A', inline: false },
                                { name: '🛠️ Steps to Consider', value: prevInfo.diagnosis.steps, inline: false }
                            )
                            .setFooter({ text: 'CyberBOT Crash & Outage Monitor' })
                            .setTimestamp();

                        await adminChannel.send({ embeds: [crashEmbed] });
                    }
                }
            }
        } catch (err) {
            console.error('Failed to send startup log to admin channel:', err);
        }

        // Set initial activity
        client.user.setPresence({
            activities: [{ name: 'Capture The Flag 🚩', type: ActivityType.Playing }],
            status: 'online',
        });
        
        // Rotating presence
        const activities = [
            { name: 'Capture The Flag 🚩', type: ActivityType.Playing },
            { name: 'for Solves 👀', type: ActivityType.Watching }
        ];
        
        let i = 0;
        setInterval(() => {
            i = (i + 1) % activities.length;
            client.user.setActivity(activities[i]);
        }, 150000);

        // --- BACKGROUND WATCHDOG ---
        const runWatchdog = async () => {
            try {
                const now = Math.floor(Date.now() / 1000);
                
                // 1. Scheduled Posts
                const scheduled = await Models.Flag.find({ start_time: { $lte: now }, msg_id: null, channel_id: { $ne: null } });
                for (const flag of scheduled) {
                    const channel = client.channels.cache.get(flag.channel_id);
                    if (!channel) continue;

                    let finalDesc = `**Objective:**\n\`\`\`text\n${flag.description}\n\`\`\``;
                    if (flag.connection_info) finalDesc += `\n**📡 Connection:**\n\`\`\`text\n${flag.connection_info}\n\`\`\``;

                    const embed = new EmbedBuilder()
                        .setTitle(`🛡️ MISSION: ${flag.challenge_id}`)
                        .setDescription(finalDesc)
                        .setColor(0xff0000)
                        .addFields(
                            { name: '💰 Bounty', value: `**${flag.points} Points**`, inline: true },
                            { name: '📂 Category', value: `**${flag.category || "General"}**`, inline: true },
                            { name: '⏳ Time Left', value: `<t:${flag.end_time}:R>`, inline: true },
                            { name: '🩸 First Blood', value: '*Waiting...*', inline: false }
                        );
                    
                    if (flag.image_url) embed.setImage(flag.image_url);
                    if (flag.file_url) embed.setFooter({ text: "📁 See attached file below" });

                    const has_hints = await Models.Hint.countDocuments({ challenge_id: flag.challenge_id }) > 0;
                    const btnSubmit = new ButtonBuilder().setCustomId(`submit:${flag.challenge_id}`).setLabel("Submit Flag").setStyle(ButtonStyle.Success).setEmoji("🚩");
                    const btnHint = new ButtonBuilder().setCustomId(`hints:${flag.challenge_id}`).setLabel("Hints").setStyle(ButtonStyle.Secondary).setEmoji("💡");

                    const row = new ActionRowBuilder().addComponents(btnSubmit);
                    if (has_hints) row.addComponents(btnHint);

                    // Check for challenge ping role
                    const pingRoleConf = await Models.Config.findOne({ key: 'role_challenge_ping' });
                    const pingContent = (pingRoleConf && pingRoleConf.value) ? `<@&${pingRoleConf.value}>` : undefined;

                    const postMsg = await channel.send({ content: pingContent, embeds: [embed], components: [row] });
                    let fMsg = null;
                    if (flag.file_url) fMsg = await channel.send({ files: [flag.file_url] });

                    await Models.Flag.updateOne({ challenge_id: flag.challenge_id }, { msg_id: postMsg.id, file_msg_id: fMsg ? fMsg.id : null, posted_at: now });
                }

                // 2. Anti-Deletion Watchdog & Expiry Checker
                const active = await Models.Flag.find({ msg_id: { $ne: null }, channel_id: { $ne: null } });
                for (const flag of active) {
                    const channel = client.channels.cache.get(flag.channel_id);
                    if (!channel) continue;

                    const isExpired = flag.end_time && now > flag.end_time;
                    let existingMsg = null;
                    try {
                        existingMsg = await channel.messages.fetch(flag.msg_id);
                    } catch(e) {}

                    let existingFileMsg = null;
                    if (flag.file_url && flag.file_msg_id) {
                        try {
                            existingFileMsg = await channel.messages.fetch(flag.file_msg_id);
                        } catch(e) {}
                    }

                    let finalDesc = `**Objective:**\n\`\`\`text\n${flag.description}\n\`\`\``;
                    if (flag.connection_info) finalDesc += `\n**📡 Connection:**\n\`\`\`text\n${flag.connection_info}\n\`\`\``;

                    const embed = new EmbedBuilder()
                        .setTitle(`🛡️ MISSION: ${flag.challenge_id}`)
                        .setDescription(finalDesc)
                        .setColor(isExpired ? 0x555555 : 0xff0000)
                        .addFields(
                            { name: '💰 Bounty', value: `**${flag.points} Points**`, inline: true },
                            { name: '📂 Category', value: `**${flag.category || "General"}**`, inline: true },
                            { name: '⏳ Time Left', value: isExpired ? 'EXPIRED' : `<t:${flag.end_time}:R>`, inline: true },
                        );

                    const solves = await Models.Solve.find({ challenge_id: flag.challenge_id }).sort({ timestamp: 1 }).limit(1);
                    if (solves.length > 0) {
                        embed.addFields({ name: '🩸 First Blood', value: `<@${solves[0].user_id}>`, inline: false });
                    } else {
                        embed.addFields({ name: '🩸 First Blood', value: '*Waiting...*', inline: false });
                    }

                    if (flag.image_url) embed.setImage(flag.image_url);
                    if (flag.file_url) embed.setFooter({ text: "📁 See attached file below" });

                    const totalSolves = await Models.Solve.countDocuments({ challenge_id: flag.challenge_id });
                    const components = [];
                    const has_hints = await Models.Hint.countDocuments({ challenge_id: flag.challenge_id }) > 0;

                    const row = new ActionRowBuilder();
                    if (!isExpired) {
                        const btnSubmit = new ButtonBuilder().setCustomId(`submit:${flag.challenge_id}`).setLabel("Submit Flag").setStyle(ButtonStyle.Success).setEmoji("🚩");
                        row.addComponents(btnSubmit);
                    } else {
                        const btnExpired = new ButtonBuilder().setCustomId(`expired:${flag.challenge_id}`).setLabel("Time Expired").setStyle(ButtonStyle.Danger).setEmoji("⏳").setDisabled(true);
                        row.addComponents(btnExpired);
                    }

                    if (has_hints) {
                        const btnHint = new ButtonBuilder().setCustomId(`hints:${flag.challenge_id}`).setLabel("Hints").setStyle(ButtonStyle.Secondary).setEmoji("💡");
                        row.addComponents(btnHint);
                    }

                    components.push(row);

                    if (totalSolves > 0) {
                        const btnSolvers = new ButtonBuilder().setCustomId(`view_solves:${flag.challenge_id}`).setLabel(`${totalSolves} Solves`).setStyle(ButtonStyle.Primary).setEmoji("📜");
                        components[0].addComponents(btnSolvers);
                    }

                   if (!existingMsg) {
                        // Card was deleted. Nuke any orphaned file message first, then re-post both fresh.
                        if (existingFileMsg) {
                            try { await existingFileMsg.delete(); } catch(e) {}
                        }
                        const postMsg = await channel.send({ embeds: [embed], components });
                        let fMsg = null;
                        if (flag.file_url) fMsg = await channel.send({ files: [flag.file_url] });
                        await Models.Flag.updateOne({ challenge_id: flag.challenge_id }, { msg_id: postMsg.id, file_msg_id: fMsg ? fMsg.id : null });
                    } else {
                        const hasSubmit = existingMsg.components.some(r => r.components.some(btn => btn.customId && btn.customId.startsWith('submit')));
                        const hasExpired = existingMsg.components.some(r => r.components.some(btn => btn.customId && btn.customId.startsWith('expired')));
                        if (isExpired && (hasSubmit || !hasExpired)) {
                            // Update buttons to expired state while preserving hints/solves
                            await existingMsg.edit({ embeds: [embed], components });
                        }
                        if (flag.file_url && !existingFileMsg) {
                            // Card is fine but the file message was deleted independently. Re-post file only.
                            const fMsg = await channel.send({ files: [flag.file_url] });
                            await Models.Flag.updateOne({ challenge_id: flag.challenge_id }, { file_msg_id: fMsg.id });
                        }
                    }
                }

                // 3. Persistent Leaderboard Recovery Watchdog
                const lbChannelConf = await Models.Config.findOne({ key: 'channel_leaderboard' });
                const lbMsgConf = await Models.Config.findOne({ key: 'msg_leaderboard' });
                if (lbChannelConf && lbChannelConf.value) {
                    try {
                        const lbChannel = client.channels.cache.get(lbChannelConf.value);
                        if (lbChannel) {
                            let lbMsg = null;
                            if (lbMsgConf && lbMsgConf.value) {
                                try {
                                    lbMsg = await lbChannel.messages.fetch(lbMsgConf.value);
                                } catch (e) {}
                            }
                            if (!lbMsg) {
                                console.log("🔍 Leaderboard message missing. Recreating...");
                                const { updateLeaderboard } = require('../utils');
                                await updateLeaderboard(client);
                            }
                        }
                    } catch (e) {
                        console.error("Leaderboard watchdog error:", e);
                    }
                }
            } catch (err) {
                console.error("Watchdog loop error:", err);
            }
        };

        // Align execution to the first second of the next minute
        const nowTime = new Date();
        const msUntilNextMinute = (60 - nowTime.getSeconds()) * 1000 - nowTime.getMilliseconds();
        const delay = msUntilNextMinute + 1000; // Add 1 second offset to guarantee crossing the minute boundary

        setTimeout(() => {
            runWatchdog();
            setInterval(runWatchdog, 60000); // Check every 60 seconds
        }, delay);
    },
};
