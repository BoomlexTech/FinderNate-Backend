import axios from 'axios';
import cron from 'node-cron';
import AppRelease from '../models/appRelease.models.js';
import { redisClient } from '../config/redis.config.js';
import { sendUpdatePush } from '../controllers/appUpdate.controllers.js';
import { compareVersions, parsePlayListingVersion } from '../utils/appVersion.utils.js';

/**
 * "When a new version is on the Play Store, users see it automatically,
 * without anyone announcing it" (6 Dec 2026).
 *
 * Once a day, at 12:00 noon India time (the user's choice: every 30 minutes,
 * then 6 hours, then 24 hours, 7 Dec 2026), and 2 minutes after the server
 * starts, this reads the app's public Google Play page. When the
 * version there is newer than the newest one on record, it is recorded as a
 * release (source 'play') and the "Update available" push goes to every
 * Android phone on an older version, exactly as an admin announcement does
 * (controllers/appUpdate.controllers.js). From then on GET /meta/app-version
 * answers with it, so every app from 4.9.33 shows its "Update available"
 * notice when opened; apps from 4.9.38 also ask Google Play directly.
 *
 * The public page shows the Production version only, after Google's review,
 * so a version on a testing track or still in review is never announced.
 *
 * Safe on several instances: a Redis lock lets one run at a time, and the
 * release row is written before the push, so a second run sees it and does
 * not push again.
 */

const LISTING_URL = 'https://play.google.com/store/apps/details?id=com.findernate.app&hl=en&gl=IN';
const LOCK_KEY = 'fn:app-release-watch';
const LOCK_SECONDS = 20 * 60;

export const fetchPlayVersion = async () => {
    const { data } = await axios.get(LISTING_URL, {
        timeout: 20000,
        responseType: 'text',
        headers: {
            // The page Google serves to a browser; a bare client gets a
            // different, shorter page.
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
            'Accept-Language': 'en'
        }
    });
    return parsePlayListingVersion(data);
};

/**
 * One check. Returns what it did, for the log and the tests:
 * { version, announced, sent?, reason? }.
 */
export const checkPlayRelease = async ({ fetchVersion = fetchPlayVersion, push = sendUpdatePush } = {}) => {
    const version = await fetchVersion();
    if (!version) return { version: null, announced: false, reason: 'no version on the Play page' };

    const latest = await AppRelease.findOne({ platform: 'android' }).sort({ announcedAt: -1 }).lean();
    if (latest && compareVersions(version, latest.version) <= 0) {
        return { version, announced: false, reason: `already on record (${latest.version})` };
    }

    // Written first and only if absent, so this version is announced once.
    const result = await AppRelease.findOneAndUpdate(
        { platform: 'android', version },
        { $setOnInsert: { platform: 'android', version, notes: '', pushSent: 0, source: 'play', announcedAt: new Date() } },
        { upsert: true, new: true, includeResultMetadata: true }
    );
    if (result?.lastErrorObject?.updatedExisting) {
        return { version, announced: false, reason: 'already on record' };
    }

    const sent = await push({ version, notes: '' });
    await AppRelease.updateOne({ _id: result.value._id }, { $set: { pushSent: sent?.sent || 0 } });
    return { version, announced: true, sent: sent?.sent || 0, phones: sent?.phones || 0 };
};

const runOnce = async () => {
    let locked = false;
    try {
        locked = (await redisClient.set(LOCK_KEY, String(process.pid), 'EX', LOCK_SECONDS, 'NX')) === 'OK';
    } catch (error) {
        console.warn('[app-release-watch] no Redis lock, skipping this run:', error?.message);
        return;
    }
    if (!locked) return;
    try {
        const outcome = await checkPlayRelease();
        if (outcome.announced) {
            console.log(`[app-release-watch] ${outcome.version} is on Google Play: announced, push sent to ${outcome.sent} of ${outcome.phones} phone(s)`);
        }
    } catch (error) {
        console.warn('[app-release-watch] check failed:', error?.message);
    } finally {
        try { await redisClient.del(LOCK_KEY); } catch { /* expires by itself */ }
    }
};

export const startAppReleaseWatchJob = () => {
    // Once a day at 12:00 noon India time, and two minutes after start: a
    // deploy or restart picks a new version up at once.
    cron.schedule('0 12 * * *', runOnce, { timezone: 'Asia/Kolkata' });
    setTimeout(runOnce, 2 * 60 * 1000).unref?.();
};
