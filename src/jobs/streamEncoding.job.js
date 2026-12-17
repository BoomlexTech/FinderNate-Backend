import cron from 'node-cron';
import { redisClient } from '../config/redis.config.js';
import { isStreamEnabled } from '../utils/bunny.js';
import { runStreamEncodingSweep } from '../services/streamEncoding.service.js';

/**
 * Every minute: posts whose video is still marked "processing" are checked
 * against Bunny Stream, and cleared once Bunny has finished (or failed).
 *
 * Bunny's webhook used to be the only thing that cleared the flag. Without it
 * a post stayed "processing" forever: hidden from everyone but its author,
 * and showing its author a progress bar that never finished. See
 * services/streamEncoding.service.js.
 *
 * Safe on several instances: a short Redis lock lets one run at a time. If
 * Redis is down the run goes ahead anyway — a second instance asking Bunny
 * the same question is harmless, a post stuck for good is not.
 */

const LOCK_KEY = 'fn:jobs:stream-encoding-sweep:lock';
const LOCK_SECONDS = 55;

const runOnce = async () => {
    if (!isStreamEnabled()) return;
    let locked = true;
    try {
        locked = (await redisClient.set(LOCK_KEY, String(process.pid), 'EX', LOCK_SECONDS, 'NX')) === 'OK';
    } catch {
        locked = true;
    }
    if (!locked) return;
    try {
        const outcome = await runStreamEncodingSweep();
        if (outcome.ready || outcome.failed) {
            console.log(`[stream-encoding] ${outcome.ready} video(s) ready, ${outcome.failed} failed (asked about ${outcome.checked})`);
        }
    } catch (error) {
        console.warn('[stream-encoding] sweep failed:', error?.message || error);
    }
    // The lock is left to expire: it is what spaces the runs across instances.
};

export const startStreamEncodingJob = () => {
    cron.schedule('* * * * *', runOnce);
    // Shortly after start, so a backlog stuck from before is cleared after a
    // deploy without waiting for the first full minute.
    setTimeout(runOnce, 20 * 1000).unref?.();
};
