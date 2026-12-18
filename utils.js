const https = require('https');
const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const { Models } = require('./database/mongoose');

let cachedRegion = null;

/**
 * Resolves the hosting region from explicit env vars, Render service metadata,
 * or Cloudflare edge trace (cached once per process lifetime).
 */
async function getRegion() {
    if (cachedRegion) return cachedRegion;

    const explicit = (process.env.BOT_REGION || process.env.RENDER_REGION || '').trim();
    if (explicit) {
        cachedRegion = explicit;
        return cachedRegion;
    }

    const hint = `${process.env.RENDER_SERVICE_NAME || ''} ${process.env.RENDER_EXTERNAL_URL || ''} ${process.env.RENDER_URL || ''}`.toLowerCase();
    const knownRegions = [
        ['frankfurt', 'Frankfurt (EU)'],
        ['virginia', 'Virginia (US East)'],
        ['oregon', 'Oregon (US West)'],
        ['ohio', 'Ohio (US East)'],
        ['singapore', 'Singapore (AP)'],
    ];
    for (const [needle, label] of knownRegions) {
        if (hint.includes(needle)) {
            cachedRegion = label;
            return cachedRegion;
        }
    }

    const isRender = Boolean(process.env.RENDER || process.env.RENDER_SERVICE_ID || process.env.RENDER_SERVICE_NAME);

    try {
        const trace = await new Promise((resolve) => {
            const req = https.get('https://cloudflare.com/cdn-cgi/trace', (res) => {
                let data = '';
                res.on('data', (c) => { data += c; });
                res.on('end', () => resolve(res.statusCode === 200 ? data : ''));
            });
            req.on('error', () => resolve(''));
            req.setTimeout(1500, () => { req.destroy(); resolve(''); });
        });
        const colo = trace.match(/^colo=(.+)$/m)?.[1]?.trim();
        const loc = trace.match(/^loc=(.+)$/m)?.[1]?.trim();
        if (colo || loc) {
            if (!isRender) {
                cachedRegion = `Local (${[colo, loc].filter(Boolean).join(', ')})`;
                return cachedRegion;
            }
            const coloMap = {
                FRA: 'Frankfurt (FRA)',
                IAD: 'Virginia (IAD)',
                PDX: 'Oregon (PDX)',
                SEA: 'Oregon/Seattle (SEA)',
                CMH: 'Ohio (CMH)',
                SIN: 'Singapore (SIN)',
            };
            const baseLabel = (colo && coloMap[colo]) || colo || 'Cloud';
            cachedRegion = loc && !baseLabel.includes(loc) ? `${baseLabel} [${loc}]` : baseLabel;
            return cachedRegion;
        }
    } catch (_) {}

    cachedRegion = isRender ? (process.env.RENDER_SERVICE_NAME || 'Render (Unknown)') : 'Local / Unknown';
    return cachedRegion;
}

/**
 * Formats seconds into a human-readable duration like "2h 14m 5s".
 */
function formatUptime(seconds) {
    const s = Math.max(0, Math.floor(Number(seconds) || 0));
    const d = Math.floor(s / 86400);
    const h = Math.floor((s % 86400) / 3600);
    const m = Math.floor((s % 3600) / 60);
    const rem = s % 60;
    const parts = [];
    if (d) parts.push(`${d}d`);
    if (h) parts.push(`${h}h`);
    if (m) parts.push(`${m}m`);
    parts.push(`${rem}s`);
    return parts.join(' ');
}

function generateLeaderboardEmbed(allScores, page) {
    const itemsPerPage = 10;
    const maxPages = Math.ceil(allScores.length / itemsPerPage) || 1;
    const start = page * itemsPerPage;
    const currentScores = allScores.slice(start, start + itemsPerPage);
    let desc = '';
    currentScores.forEach((score, index) => {
        let icon = '';
        const rank = start + index + 1;
        if (rank === 1) icon = '👑';
        else if (rank === 2) icon = '🥈';
        else if (rank === 3) icon = '🥉';
        else icon = `**#${rank}**`;
        const name = score.display_name || score.username;
        const userDisplay = name ? `**${name}** (<@${score.user_id}>)` : `<@${score.user_id}>`;
        desc += `${icon} • ${userDisplay} — \`${score.points || 0} pts\`\n`;
    });
    return new EmbedBuilder()
        .setTitle('🏆 CyberBOT GLOBAL STANDINGS')
        .setDescription(desc || "No operational data available.")
        .setColor(0xFFD700)
        .setFooter({ text: `Page ${page + 1} of ${maxPages} • Refreshes periodically` });
}

function getLeaderboardButtons(page, maxPages, prefix = 'lb_persist') {
    return new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId(`${prefix}_prev`)
            .setLabel('◄ Prev')
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(page === 0),
        new ButtonBuilder()
            .setCustomId(`${prefix}_next`)
            .setLabel('Next ►')
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(page >= maxPages - 1 || maxPages === 0)
    );
}

async function updateLeaderboard(client) {
    try {
        // 1. Reconcile Score records with current solves and hint purchases in DB
        const activeSolves = await Models.Solve.aggregate([
            { $group: { _id: "$user_id", total: { $sum: { $ifNull: ["$points_awarded", 0] } } } }
        ]);
        const activeUserIds = activeSolves.map(s => s._id);

        // Delete orphaned score records for users who have no solves in the DB
        await Models.Score.deleteMany({ user_id: { $nin: activeUserIds } });

        // Update score points to reflect net earnings (solves - hint costs)
        const activeHints = await Models.UnlockedHint.aggregate([
            { $group: { _id: "$user_id", total: { $sum: { $ifNull: ["$cost_paid", 0] } } } }
        ]);
        const hintMap = new Map(activeHints.map(h => [h._id, h.total]));

        for (const s of activeSolves) {
            const hintCost = hintMap.get(s._id) || 0;
            const netPoints = Math.max(0, s.total - hintCost);
            const existingScore = await Models.Score.findOne({ user_id: s._id });
            const updateFields = { points: netPoints };
            if (!existingScore || !existingScore.display_name) {
                try {
                    let serverNick = null;
                    if (process.env.GUILD_ID) {
                        try {
                            const guild = client.guilds.cache.get(process.env.GUILD_ID) || await client.guilds.fetch(process.env.GUILD_ID).catch(() => null);
                            if (guild) {
                                const member = await guild.members.fetch(s._id).catch(() => null);
                                if (member) serverNick = member.displayName;
                            }
                        } catch (e) {}
                    }
                    const user = await client.users.fetch(s._id).catch(() => null);
                    if (user) {
                        updateFields.username = user.username;
                        updateFields.display_name = serverNick || user.displayName || user.username;
                    } else if (serverNick) {
                        updateFields.display_name = serverNick;
                    }
                } catch (e) {}
            }
            await Models.Score.updateOne({ user_id: s._id }, { $set: updateFields }, { upsert: true });
        }

        // 2. Fetch all scores excluding hidden users and users with 0 points
        const hiddenConfig = await Models.Config.findOne({ key: 'hidden_users' });
        const hiddenUsers = hiddenConfig && Array.isArray(hiddenConfig.value) ? hiddenConfig.value : [];

        const allScores = await Models.Score.aggregate([
            { $match: { user_id: { $nin: hiddenUsers }, points: { $gt: 0 } } },
            { $lookup: { from: 'solves', localField: 'user_id', foreignField: 'user_id', as: 'user_solves' } },
            { $addFields: { latest_solve: { $ifNull: [{ $max: "$user_solves.timestamp" }, 9999999999999] } } },
            { $sort: { points: -1, latest_solve: 1 } }
        ]);

        // 3. Auto-post or edit persistent leaderboard card (always updates, even if empty)
        const lbChannelConf = await Models.Config.findOne({ key: 'channel_leaderboard' });
        const lbMsgConf = await Models.Config.findOne({ key: 'msg_leaderboard' });
        
        if (lbChannelConf && lbChannelConf.value) {
            try {
                const lbChannel = await client.channels.fetch(lbChannelConf.value);
                if (lbChannel) {
                    const maxPages = Math.ceil(allScores.length / 10) || 1;
                    const top10Embed = generateLeaderboardEmbed(allScores, 0);
                    const buttons = getLeaderboardButtons(0, maxPages);

                    let msg;
                    if (lbMsgConf && lbMsgConf.value) {
                        try { msg = await lbChannel.messages.fetch(lbMsgConf.value); } catch(e){}
                    }
                    if (msg) {
                        await msg.edit({ embeds: [top10Embed], components: [buttons] });
                    } else {
                        msg = await lbChannel.send({ embeds: [top10Embed], components: [buttons] });
                        await Models.Config.updateOne({ key: 'msg_leaderboard' }, { $set: { value: msg.id } }, { upsert: true });
                    }
                }
            } catch(e){}
        }

        // 4. Champion handoff or vacancy reset
        const roleChampionConf = await Models.Config.findOne({ key: 'role_champion' });
        if (allScores.length > 0) {
            const championId = allScores[0].user_id;
            const prevChampionConf = await Models.Config.findOne({ key: 'current_champion_id' });
            const prevChampionId = prevChampionConf ? prevChampionConf.value : null;
            
            if (!prevChampionId || prevChampionId !== championId) {
                // Announce to general channel (separate messages for first claim vs dethroning)
                const genChannelConf = await Models.Config.findOne({ key: 'channel_general' });
                if (genChannelConf && genChannelConf.value) {
                    try {
                        const genChannel = await client.channels.fetch(genChannelConf.value);
                        if (genChannel) {
                            if (!prevChampionId) {
                                genChannel.send(`🩸 **FIRST BLOOD!** <@${championId}> has claimed the Champion's Belt and taken the #1 spot on the leaderboard!`);
                            } else {
                                genChannel.send(`👑 **NEW KING!** <@${championId}> has dethroned <@${prevChampionId}> and taken the #1 spot on the leaderboard!`);
                            }
                        }
                    } catch(e){}
                }

                await Models.Config.updateOne({ key: 'current_champion_id' }, { value: championId }, { upsert: true });

                // Actually swap the roles across the guild if role_champion is configured
                if (roleChampionConf && roleChampionConf.value) {
                    client.guilds.cache.forEach(async guild => {
                        try {
                            const role = await guild.roles.fetch(roleChampionConf.value);
                            if (role) {
                                await guild.members.fetch();
                                role.members.forEach(async (member) => {
                                    if (member.id !== championId) {
                                        try { await member.roles.remove(role); } catch(e){}
                                    }
                                });
                                const newChamp = await guild.members.fetch(championId).catch(()=>null);
                                if (newChamp) await newChamp.roles.add(role).catch(()=>null);
                            }
                        } catch(e){}
                    });
                }
            }
        } else {
            // Empty leaderboard: clear champion if one was previously recorded
            const prevChampionConf = await Models.Config.findOne({ key: 'current_champion_id' });
            if (prevChampionConf) {
                await Models.Config.deleteOne({ key: 'current_champion_id' });
                if (roleChampionConf && roleChampionConf.value) {
                    client.guilds.cache.forEach(async guild => {
                        try {
                            const role = await guild.roles.fetch(roleChampionConf.value);
                            if (role) {
                                await guild.members.fetch();
                                role.members.forEach(async (member) => {
                                    try { await member.roles.remove(role); } catch(e){}
                                });
                            }
                        } catch(e){}
                    });
                }
            }
        }

        return allScores;
    } catch (e) {
        console.error("updateLeaderboard error:", e);
        return [];
    }
}

async function updateChallengePost(client, challenge_id) {
    try {
        const flag = await Models.Flag.findOne({ challenge_id });
        if (!flag || !flag.msg_id || !flag.channel_id) return;
        
        const channel = await client.channels.fetch(flag.channel_id).catch(()=>null);
        if (!channel) return;
        
        const existingMsg = await channel.messages.fetch(flag.msg_id).catch(()=>null);
        if (!existingMsg) return;

        const now = Math.floor(Date.now() / 1000);
        const isExpired = flag.end_time && now > flag.end_time;

        let finalDesc = `**Objective:**\n\`\`\`text\n${flag.description || 'N/A'}\n\`\`\``;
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

        await existingMsg.edit({ embeds: [embed], components });
    } catch(e) { console.error("updateChallengePost error:", e); }
}

/**
 * Sends an embed to the configured #admin-logs channel if the client is ready.
 */
async function sendAdminLogEmbed(client, { title, description, fields = [], color = 0xFFA500, footer = null }) {
    try {
        if (!client?.isReady?.()) return false;
        const adminLogConf = await Models.Config.findOne({ key: 'channel_admin_logs' });
        if (!adminLogConf || !adminLogConf.value) return false;

        const adminChannel = client.channels.cache.get(adminLogConf.value)
            || await client.channels.fetch(adminLogConf.value).catch(() => null);
        if (!adminChannel) return false;

        const embed = new EmbedBuilder()
            .setTitle(title)
            .setColor(color)
            .setTimestamp();
        if (description) embed.setDescription(description);
        if (fields && fields.length > 0) embed.addFields(fields);
        if (footer) embed.setFooter({ text: footer });

        await adminChannel.send({ embeds: [embed] });
        return true;
    } catch (e) {
        console.error('sendAdminLogEmbed error:', e.message);
        return false;
    }
}

module.exports = {
    updateLeaderboard,
    updateChallengePost,
    generateLeaderboardEmbed,
    getLeaderboardButtons,
    getRegion,
    formatUptime,
    sendAdminLogEmbed
};
