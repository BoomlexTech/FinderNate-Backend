import Post from '../models/userPost.models.js';
import {
    isStreamEnabled,
    isStreamUrl,
    getStreamVideo,
    bestAvailableRendition,
    streamVideoUrl,
    streamGuidFromUrl,
} from '../utils/bunny.js';

/**
 * Keeps a post's `media.processing` flag in step with Bunny Stream.
 *
 * A video is uploaded to Bunny Stream and stored with `processing: true`.
 * That flag hides the post from everyone but its author (home feed, Vibes,
 * trending) and makes the apps show "Processing your video" instead of a
 * player. Until now the ONLY thing that ever cleared it was Bunny's webhook.
 * When that call does not arrive (the library has no webhook URL set, or the
 * call fails) the flag stays true forever: the author watches a progress bar
 * that never ends while the same file plays on their profile, which reads the
 * URL directly, and nobody else ever sees the post.
 *
 * So the webhook is no longer the only path. Three callers end up here:
 *   - the webhook, when Bunny does call (immediate);
 *   - GET /posts/:postId/video-status, which the apps poll while showing the
 *     processing card (asks Bunny on demand);
 *   - a sweep every minute (jobs/streamEncoding.job.js), so a post is
 *     unstuck even if its author never opens the app again.
 */

export const STREAM_STATUS = Object.freeze({
    FINISHED: 4,
    ERROR: 5,
    UPLOAD_FAILED: 6,
});

const FINAL = [STREAM_STATUS.FINISHED, STREAM_STATUS.ERROR, STREAM_STATUS.UPLOAD_FAILED];

/**
 * What this module reaches outside itself for. The cache helper is loaded on
 * first use: it pulls in the Redis client, which connects the moment it is
 * imported. The tests swap both for fakes (setStreamEncodingDefaults), so a
 * test run never reaches Bunny or a Redis server.
 */
const defaults = {
    getVideo: (guid) => getStreamVideo(guid),
    invalidate: async (postId, userId) => {
        const { invalidatePostCaches } = await import('../controllers/post/helpers.js');
        return invalidatePostCaches(postId, userId);
    },
};

/** Test hook: replace getVideo / invalidate. Returns the previous values. */
export const setStreamEncodingDefaults = (over = {}) => {
    const previous = { ...defaults };
    Object.assign(defaults, over);
    return previous;
};

/** A GUID from an untrusted body is used inside a regex; escape it. */
const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Applies a final Bunny status (finished, error, upload failed) to every post
 * holding this video.
 *
 * - Finished: the flag clears, and the stored URL is switched to the best size
 *   Bunny actually made. Upload stores the 720p URL, but Bunny never upscales:
 *   a 480p source only ever has a 480p MP4 and the stored URL 404s forever.
 * - Error / upload failed: it will never play. The flag clears anyway so the
 *   apps stop waiting and show their normal "Unable to load video" state.
 *
 * `video` is Bunny's record when the caller already has it; otherwise it is
 * fetched (finished only — that is the only case that needs it).
 * Returns { affected, modified }.
 */
export const applyStreamStatus = async (guid, status, video = null, deps = {}) => {
    const d = { ...defaults, ...deps };
    if (!guid || !FINAL.includes(status)) return { affected: 0, modified: 0 };

    // The GUID is the first path segment of the stored URL, so an anchored
    // match on "/<guid>/" cannot collide with another video's id appearing
    // elsewhere in the string.
    const safeGuid = escapeRegex(guid);
    const match = { 'media.url': { $regex: `/${safeGuid}/` } };

    // Ids are needed for cache invalidation, which keys off the post id.
    const affected = await Post.find(match).select('_id userId').lean();
    if (affected.length === 0) return { affected: 0, modified: 0 };

    const set = { 'media.$[item].processing': false };
    if (status === STREAM_STATUS.FINISHED) {
        try {
            const record = video || await d.getVideo(guid);
            const resolutions = record?.availableResolutions || '';
            const best = bestAvailableRendition(resolutions);
            if (best) {
                set['media.$[item].url'] = streamVideoUrl(guid, best);
                set['media.$[item].availableResolutions'] = resolutions;
            }
            // Bunny reports length in seconds once encoding finishes. Vibes
            // eligibility is decided on it, and nothing else ever sets it.
            if (Number.isFinite(record?.length) && record.length > 0) {
                set['media.$[item].duration'] = record.length;
            }
        } catch {
            // Leave the stored URL alone rather than guessing. Worst case it
            // is the 720p one, which is right for any normal phone recording.
        }
    }

    const result = await Post.updateMany(
        match,
        { $set: set },
        { arrayFilters: [{ 'item.url': { $regex: `/${safeGuid}/` } }] }
    );

    // The feeds cache post documents; without this the media stays
    // "processing" for viewers until the cache expires on its own.
    await Promise.allSettled(
        affected.map((p) => d.invalidate(p._id.toString(), p.userId?.toString()))
    );

    return { affected: affected.length, modified: result?.modifiedCount || 0 };
};

// ── Asking Bunny, at most once every few seconds per video ──────────────────

const CHECK_EVERY_MS = 4000;
const recentChecks = new Map(); // guid -> { at, result: Promise }

/** Test hook: forget the per-video throttle. */
export const resetStreamCheckThrottle = () => recentChecks.clear();

const clampPercent = (value) => {
    const n = Number(value);
    if (!Number.isFinite(n)) return null;
    return Math.max(0, Math.min(100, Math.round(n)));
};

/**
 * Asks Bunny where a video's encoding stands and, if it is finished or has
 * failed, settles every post holding it.
 *
 * Returns { state, progress, status }:
 *   state    'ready' | 'failed' | 'encoding' | 'unknown' (Bunny unreachable)
 *   progress Bunny's own encodeProgress, 0-100, while encoding; else null
 *
 * However often it is called, Bunny is asked at most every few seconds per
 * video, and calls that arrive together share one request.
 */
export const checkStreamVideo = (guid, deps = {}) => {
    const d = { getVideo: defaults.getVideo, apply: applyStreamStatus, now: () => Date.now(), ...deps };
    const now = d.now();
    const recent = recentChecks.get(guid);
    if (recent && now - recent.at < CHECK_EVERY_MS) return recent.result;

    const result = (async () => {
        let video;
        try {
            video = await d.getVideo(guid);
        } catch {
            return { state: 'unknown', progress: null, status: null };
        }
        const status = Number(video?.status);
        if (status === STREAM_STATUS.FINISHED) {
            await d.apply(guid, status, video);
            return { state: 'ready', progress: 100, status };
        }
        if (status === STREAM_STATUS.ERROR || status === STREAM_STATUS.UPLOAD_FAILED) {
            await d.apply(guid, status, video);
            return { state: 'failed', progress: null, status };
        }
        return { state: 'encoding', progress: clampPercent(video?.encodeProgress), status };
    })();

    recentChecks.set(guid, { at: now, result });
    // Keep the map small: drop entries that are well past their window.
    if (recentChecks.size > 500) {
        for (const [key, entry] of recentChecks) {
            if (now - entry.at > CHECK_EVERY_MS * 4) recentChecks.delete(key);
        }
    }
    return result;
};

/** The video item of a post that is still encoding on Bunny Stream, if any. */
export const encodingVideoOf = (post) =>
    (post?.media || []).find((m) => m?.type === 'video' && m.processing === true && isStreamUrl(m.url)) || null;

// ── The sweep ───────────────────────────────────────────────────────────────

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const sweepChecked = new Map(); // guid -> last time the sweep asked Bunny

/** Test hook. */
export const resetStreamSweepMemory = () => sweepChecked.clear();

/**
 * How long the sweep waits between asking about one video. A fresh upload is
 * asked about every minute; one that has been "encoding" for a day is very
 * likely never going to finish, and is only asked about a few times a day.
 */
export const sweepInterval = (ageMs) => {
    if (ageMs < HOUR) return 0;            // every run (each minute)
    if (ageMs < 24 * HOUR) return 10 * MINUTE;
    return 6 * HOUR;
};

/**
 * Finds posts whose video is still marked as encoding and asks Bunny about
 * each one that is due.
 *
 * After a start it looks at every post, a few dozen videos a minute, until it
 * has asked about all of them once: a backlog stuck from before this existed
 * is cleared after a deploy. From then on it looks at the last 30 days only,
 * which the createdAt index answers cheaply.
 */
let caughtUp = false;
export const resetStreamSweepCatchUp = () => { caughtUp = false; };

export const runStreamEncodingSweep = async (deps = {}) => {
    const d = { check: checkStreamVideo, now: () => Date.now(), maxChecks: 40, ...deps };
    if (!isStreamEnabled() && !deps.force) return { looked: 0, checked: 0, ready: 0, failed: 0 };

    const now = d.now();
    const windowed = caughtUp;
    const filter = {
        media: { $elemMatch: { type: 'video', processing: true } },
        ...(windowed ? { createdAt: { $gte: new Date(now - 30 * 24 * HOUR) } } : {}),
    };
    const posts = await Post.find(filter)
        .select('_id createdAt media')
        .sort({ createdAt: -1 })
        .limit(windowed ? 200 : 1000)
        .lean();

    let checked = 0, ready = 0, failed = 0;
    const seen = new Set();
    for (const post of posts) {
        if (checked >= d.maxChecks) break;
        const item = encodingVideoOf(post);
        const guid = item && streamGuidFromUrl(item.url);
        if (!guid || seen.has(guid)) continue;
        seen.add(guid);

        const age = now - new Date(post.createdAt || now).getTime();
        const last = sweepChecked.get(guid) || 0;
        if (last && now - last < sweepInterval(age)) continue;
        sweepChecked.set(guid, now);

        checked++;
        const outcome = await d.check(guid);
        if (outcome?.state === 'ready') ready++;
        else if (outcome?.state === 'failed') failed++;
    }

    // Every due video was asked about without hitting the cap: the backlog is
    // done, and later runs can stay within the recent window.
    if (!caughtUp && checked < d.maxChecks) caughtUp = true;

    if (sweepChecked.size > 5000) {
        for (const [key, at] of sweepChecked) if (now - at > 12 * HOUR) sweepChecked.delete(key);
    }
    return { looked: posts.length, checked, ready, failed, windowed };
};
