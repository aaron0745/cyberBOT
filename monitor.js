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

const COLLECTION = 'resource_logs';
const INTERVAL_MS = Number(process.env.MONITOR_INTERVAL_MS) || 60_000;
const INSTANCE = process.env.RENDER_SERVICE_NAME || os.hostname();
const MB = 1024 * 1024;
const MEM_WARN_MB = 400; // free instances have 512 MB

const ring = []; // last 60 snapshots, kept in memory for /stats
const loopDelay = monitorEventLoopDelay({ resolution: 20 });
let col = null;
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
                    const line = `Timers stalled for ~${Math.round(drift / 60000)} min (process was frozen or suspended, not restarted).`;
                    console.warn(`[Monitor] ${line}`);
                    addLog('MONITOR_GAP', line);
                    await persist({
                        t: new Date(), instance: INSTANCE, event: 'GAP',
                        uptimeS: Math.floor(process.uptime()), gapMin: Math.round(drift / 60000),
                    });
                }
                lastTick = now;

                const snap = snapshot(client);
                ring.push(snap);
                if (ring.length > 60) ring.shift();

                const nearLimit = snap.containerLimitMB && snap.containerMemMB > snap.containerLimitMB * 0.85;
                if (snap.rssMB > MEM_WARN_MB || nearLimit) {
                    console.warn(`[Monitor] High memory: rss=${snap.rssMB}MB container=${snap.containerMemMB}/${snap.containerLimitMB}MB`);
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

module.exports = { startMonitor, getStats, getHistory };
