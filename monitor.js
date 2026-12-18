// monitor.js — resource + lifecycle logger for cyberBOT
//
// Every INTERVAL_MS it records memory, CPU and event-loop lag, and writes the
// record to a small capped MongoDB collection (oldest records drop off
// automatically). Because the records live in MongoDB, they survive restarts
// and spin-downs, which Render's free tier logs and metrics do not.
//
// It also records lifecycle events:
//   START    on boot, including how the PREVIOUS run ended
//   SIGTERM  Render stopped the process politely (spin-down, deploy, restart)
//   GAP      timers fired very late: the process was frozen/suspended, not killed
//
// How to read it later:
//   previous run ended with SIGTERM  -> Render stopped it (idle spin-down / deploy)
//   previous run just stops, no SIGTERM -> killed (usually out of memory) or frozen

const fs = require('node:fs');
const os = require('node:os');
const { monitorEventLoopDelay } = require('node:perf_hooks');
const mongoose = require('mongoose');
const { getRegion, formatUptime, sendAdminLogEmbed } = require('./utils');

const COLLECTION = 'resource_logs';
const INTERVAL_MS = Number(process.env.MONITOR_INTERVAL_MS) || 60_000;
const INSTANCE = process.env.RENDER_SERVICE_NAME || os.hostname();
const MB = 1024 * 1024;
const MEM_WARN_MB = 400; // free instances have 512 MB
const LAG_WARN_MS = 1500;
const ALERT_COOLDOWN_MS = 15 * 60 * 1000;

const ring = []; // last 60 snapshots, kept in memory for /stats
const loopDelay = monitorEventLoopDelay({ resolution: 20 });
const lastAlertAt = new Map();
let col = null;
let previousRunInfo = null;
let lastCpu = process.cpuUsage();
let lastTime = Date.now();
let stopping = false;

const mb = (bytes) => Math.round((bytes / MB) * 10) / 10;
const ms = (ns) => Math.round((ns / 1e6) * 10) / 10;

function readNumber(path) {
    try {
        const v = fs.readFileSync(path, 'utf8').trim();
        return v === 'max' ? null : Number(v);
    } catch {
        return null;
    }
}

// Container-level memory (includes native memory that heapUsed does not show)
function cgroupMemory() {
    const cur = readNumber('/sys/fs/cgroup/memory.current')
        ?? readNumber('/sys/fs/cgroup/memory/memory.usage_in_bytes');
    let max = readNumber('/sys/fs/cgroup/memory.max')
        ?? readNumber('/sys/fs/cgroup/memory/memory.limit_in_bytes');
    if (max && max > 1e12) max = null; // cgroup v1 "unlimited" sentinel
    return { cur, max };
}

function snapshot(client) {
    const now = Date.now();
    const cpu = process.cpuUsage(lastCpu);
    const elapsedUs = (now - lastTime) * 1000;
    const cpuPct = elapsedUs > 0
        ? Math.round(((cpu.user + cpu.system) / elapsedUs) * 1000) / 10
        : 0; // % of one core over the interval
    lastCpu = process.cpuUsage();
    lastTime = now;

    const m = process.memoryUsage();
    const cg = cgroupMemory();
    const snap = {
        t: new Date(now),
        instance: INSTANCE,
        event: 'SNAPSHOT',
        uptimeS: Math.floor(process.uptime()),
        rssMB: mb(m.rss),
        heapUsedMB: mb(m.heapUsed),
        heapTotalMB: mb(m.heapTotal),
        externalMB: mb(m.external),
        arrayBuffersMB: mb(m.arrayBuffers),
        containerMemMB: cg.cur ? mb(cg.cur) : null,
        containerLimitMB: cg.max ? mb(cg.max) : null,
        cpuPct,
        loopLagP99Ms: ms(loopDelay.percentile(99)),
        loopLagMaxMs: ms(loopDelay.max),
        discord: client?.isReady?.() ? 'READY' : `NOT_READY(${client?.ws?.status})`,
        wsPingMs: client?.ws?.ping ?? -1,
        mongoState: mongoose.connection.readyState,
    };
    loopDelay.reset();
    return snap;
}

async function persist(doc) {
    if (!col) return;
    try {
        await col.insertOne({ ...doc });
    } catch (e) {
        console.error('[Monitor] write failed:', e.message);
    }
}

async function sendCrashRiskAlert(client, key, { title, possibility, steps, metrics }) {
    const now = Date.now();
    const prevAt = lastAlertAt.get(key) || 0;
    if (now - prevAt < ALERT_COOLDOWN_MS) return;
    lastAlertAt.set(key, now);

    const region = await getRegion();
    await sendAdminLogEmbed(client, {
        title,
        color: 0xFF4500,
        fields: [
            { name: '🌍 Region', value: `\`${region}\``, inline: true },
            { name: '🖥️ Instance', value: `\`${INSTANCE}\``, inline: true },
            { name: '⚠️ Possibility', value: possibility, inline: false },
            { name: '📊 Live Metrics', value: metrics, inline: false },
            { name: '🛠️ Steps to Consider', value: steps, inline: false }
        ],
        footer: 'CyberBOT Early Warning Monitor • Cooldown: 15m'
    });
}

function diagnosePreviousRun(info) {
    if (!info) return null;

    const { prevEnd, event, gapMin, uptimeS, rssMB, containerMemMB, containerLimitMB, loopLagMaxMs, discord } = info;
    const nearMemLimit = (containerLimitMB && containerMemMB >= containerLimitMB * 0.85)
        || (containerMemMB != null && containerMemMB >= 430)
        || (rssMB != null && rssMB >= MEM_WARN_MB);

    if (prevEnd === 'graceful') {
        if (gapMin != null && gapMin >= 10) {
            return {
                severity: 'warn',
                possibility: `Render Free-Tier Idle Spin-Down (service slept for ~${gapMin} min)`,
                steps: [
                    '• Verify **cron-job.org** is enabled and hitting `/health` every 5 minutes.',
                    '• Confirm `RENDER_URL` is set cleanly on Render for the 7-minute backup self-ping.',
                    '• For zero spin-downs during live events, consider Render Starter tier.'
                ].join('\n')
            };
        }
        return {
            severity: 'info',
            possibility: `Graceful Restart / Deploy (${event}${uptimeS != null ? ` after ${formatUptime(uptimeS)}` : ''}, down ~${gapMin ?? 0}m)`,
            steps: '• Normal if you ran `/restart`, `/redeploy`, or pushed a commit.\n• If unexpected, run `/stats` to verify stability.'
        };
    }

    if (nearMemLimit) {
        return {
            severity: 'danger',
            possibility: 'Out-of-Memory (`OOM`) Kill near Render 512 MB Limit',
            steps: [
                '• Run `/stats` to watch `rssMB` and `containerMemMB` growth.',
                '• Run **`/restart`** proactively if memory climbs above 400 MB.',
                '• If a recent change introduced a memory leak, run **`/redeploy`** after rolling back or fixing it.'
            ].join('\n')
        };
    }

    if ((loopLagMaxMs != null && loopLagMaxMs >= 1000) || event === 'GAP') {
        return {
            severity: 'danger',
            possibility: 'Severe Event-Loop Freeze / CPU Stall',
            steps: [
                '• Run `/stats` to inspect `CPU%` and `loopLagP99Ms` / `loopLagMaxMs`.',
                '• If interactions become slow or time out, run **`/restart`**.',
                '• If stalls persist, check recent commits and **`/redeploy`**.'
            ].join('\n')
        };
    }

    if (discord && String(discord).startsWith('NOT_READY')) {
        return {
            severity: 'danger',
            possibility: 'Discord Gateway Watchdog Exit (10+ min disconnect) or Rate Limit (`429`)',
            steps: [
                '• Run `/stats` to confirm Gateway is `READY` and check ping.',
                '• Check Render logs for `429` / Cloudflare `1015` IP blocks.',
                '• If disconnects keep repeating, run **`/redeploy`** or switch Render regions.'
            ].join('\n')
        };
    }

    if (gapMin != null && gapMin <= 3) {
        return {
            severity: 'info',
            possibility: 'Render Rolling Deploy Swap or Quick Host Restart',
            steps: '• Normal during a fresh Git push / `/redeploy` (new container boots before the old one exits).\n• If you did not deploy recently, check `/stats` to monitor uptime.'
        };
    }

    return {
        severity: 'warn',
        possibility: `Abrupt Termination / Unplanned Outage (down ~${gapMin ?? '?'} min)`,
        steps: [
            '• Run `/stats` (or check `/stats?key=...&history=200`) to inspect the last records.',
            '• Verify **cron-job.org** ping history and Render service logs.',
            '• Run **`/restart`** or **`/redeploy`** if behavior stays abnormal.'
        ].join('\n')
    };
}

async function startMonitor({ client, addLog = () => {} } = {}) {
    try {
        const db = mongoose.connection.db;
        try {
            // ~5000 small records (about 3.5 days at one per minute), hard-capped at 2 MB
            await db.createCollection(COLLECTION, { capped: true, size: 2 * MB, max: 5000 });
        } catch (e) {
            if (e.code !== 48 && !/already exists/i.test(e.message)) throw e; // 48 = exists
        }
        col = db.collection(COLLECTION);

        // How did the previous run of this service end?
        const prev = await col.find({ instance: INSTANCE }).sort({ $natural: -1 }).limit(1).next();
        let prevEnd = 'unknown (first run with monitor)';
        let gapMin = null;
        if (prev) {
            gapMin = Math.round((Date.now() - new Date(prev.t).getTime()) / 60000);
            const graceful = prev.event === 'SIGTERM' || prev.event === 'SIGINT';
            prevEnd = graceful ? 'graceful' : 'abrupt';
            previousRunInfo = {
                prevEnd,
                event: prev.event,
                gapMin,
                uptimeS: prev.uptimeS ?? null,
                rssMB: prev.rssMB ?? null,
                containerMemMB: prev.containerMemMB ?? null,
                containerLimitMB: prev.containerLimitMB ?? null,
                loopLagMaxMs: prev.loopLagMaxMs ?? null,
                discord: prev.discord ?? null
            };
            const line = graceful
                ? `Previous run ended gracefully (${prev.event}) after ${prev.uptimeS}s. Render stopped it: idle spin-down, deploy or restart. Down for ~${gapMin} min.`
                : `Previous run ended ABRUPTLY. Last record: ${prev.event}, rss=${prev.rssMB}MB, container=${prev.containerMemMB}MB, loopLagMax=${prev.loopLagMaxMs}ms, ${gapMin} min ago. Likely killed (out of memory) or frozen.`;
            console.log(`[Monitor] ${line}`);
            addLog('MONITOR_PREV_RUN', line);
        }
        await persist({
            t: new Date(), instance: INSTANCE, event: 'START', uptimeS: 0,
            prevEnd, gapMin, node: process.version,
        });

        loopDelay.enable();
        let lastTick = Date.now();
        const timer = setInterval(async () => {
            try {
                const now = Date.now();
                const drift = now - lastTick;
                if (drift > INTERVAL_MS * 3) {
                    // Timer fired far later than scheduled: process was frozen/suspended
                    const stallMin = Math.round(drift / 60000);
                    const line = `Timers stalled for ~${stallMin} min (process was frozen or suspended, not restarted).`;
                    console.warn(`[Monitor] ${line}`);
                    addLog('MONITOR_GAP', line);
                    await persist({
                        t: new Date(), instance: INSTANCE, event: 'GAP',
                        uptimeS: Math.floor(process.uptime()), gapMin: stallMin,
                    });
                    sendCrashRiskAlert(client, 'stall', {
                        title: '⚠️ Crash Risk: Process Freeze / Timer Stall',
                        possibility: `Event-loop timers stalled for ~${stallMin} min (CPU throttling or container pause).`,
                        metrics: `Uptime: \`${formatUptime(process.uptime())}\` • Stall: ~\`${stallMin}m\``,
                        steps: '• Run `/stats` to check loop lag & CPU%.\n• If bot is sluggish, run **`/restart`**.\n• Check Render dashboard if freezes repeat.'
                    }).catch(() => null);
                }
                lastTick = now;

                const snap = snapshot(client);
                ring.push(snap);
                if (ring.length > 60) ring.shift();

                const nearLimit = snap.containerLimitMB && snap.containerMemMB > snap.containerLimitMB * 0.85;
                if (snap.rssMB > MEM_WARN_MB || nearLimit) {
                    console.warn(`[Monitor] High memory: rss=${snap.rssMB}MB container=${snap.containerMemMB}/${snap.containerLimitMB}MB`);
                    sendCrashRiskAlert(client, 'memory', {
                        title: '⚠️ Crash Risk: High Memory Usage',
                        possibility: 'Approaching Render 512 MB RAM ceiling (high OOM kill risk).',
                        metrics: `RSS: \`${snap.rssMB} MB\` • Heap: \`${snap.heapUsedMB}/${snap.heapTotalMB} MB\`${snap.containerMemMB != null ? ` • Container: \`${snap.containerMemMB}/${snap.containerLimitMB || '?'} MB\`` : ''}`,
                        steps: '• Run `/stats` to check if memory is climbing.\n• Run **`/restart`** now to clear RAM cleanly before Linux kills the container.\n• If RAM spikes again soon after, inspect recent changes and run **`/redeploy`**.'
                    }).catch(() => null);
                }
                if (snap.loopLagMaxMs >= LAG_WARN_MS) {
                    console.warn(`[Monitor] High event-loop lag: p99=${snap.loopLagP99Ms}ms max=${snap.loopLagMaxMs}ms`);
                    sendCrashRiskAlert(client, 'lag', {
                        title: '⚠️ Crash Risk: High Event-Loop Lag',
                        possibility: 'Heavy blocking work or Render CPU throttling (risk of command timeouts / Discord disconnect).',
                        metrics: `CPU: \`${snap.cpuPct}%\` • Loop Lag (p99/max): \`${snap.loopLagP99Ms}ms / ${snap.loopLagMaxMs}ms\``,
                        steps: '• Run `/stats` to monitor CPU & lag.\n• If commands begin timing out, run **`/restart`**.\n• Consider **`/redeploy`** if a recent change triggered heavy blocking.'
                    }).catch(() => null);
                }
                await persist(snap);
            } catch (e) {
                console.error('[Monitor] tick failed:', e.message);
            }
        }, INTERVAL_MS);
        timer.unref();

        // Render sends SIGTERM before spin-down, deploys and restarts
        for (const sig of ['SIGTERM', 'SIGINT']) {
            process.on(sig, async () => {
                if (stopping) return;
                stopping = true;
                console.log(`[Monitor] Received ${sig} after ${Math.floor(process.uptime())}s`);
                const snap = snapshot(client);
                snap.event = sig;
                await Promise.race([persist(snap), new Promise((r) => setTimeout(r, 3000))]);
                process.exit(0);
            });
        }

        console.log(`[Monitor] Started: ${INSTANCE}, every ${INTERVAL_MS / 1000}s`);
    } catch (e) {
        // The monitor must never take the bot down
        console.error('[Monitor] Failed to start (bot continues without it):', e.message);
    }
}

function getStats() {
    return { instance: INSTANCE, latest: ring[ring.length - 1] || null, recent: ring.slice(-30) };
}

async function getHistory(limit = 200) {
    if (!col) return [];
    const docs = await col.find({ instance: INSTANCE }).sort({ $natural: -1 }).limit(limit).toArray();
    return docs.reverse().map(({ _id, ...rest }) => rest);
}

function getPreviousRunInfo() {
    if (!previousRunInfo) return null;
    return {
        ...previousRunInfo,
        diagnosis: diagnosePreviousRun(previousRunInfo)
    };
}

module.exports = { startMonitor, getStats, getHistory, getPreviousRunInfo };
