import test, { mock, afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

// Fake Stream settings, set BEFORE the modules load: bunny.js reads them once,
// and dotenv never overrides a value that is already set, so the real ones in
// .env are not used. Every call to Bunny and to the cache below is a fake.
process.env.BUNNY_STREAM_LIBRARY_ID = 'lib-test';
process.env.BUNNY_STREAM_API_KEY = 'key-test';
process.env.BUNNY_STREAM_CDN_HOST = 'vz-test.b-cdn.test';

const { default: Post } = await import('../../src/models/userPost.models.js');
const { default: MediaEdit } = await import('../../src/models/mediaEdit.models.js');
const svc = await import('../../src/services/streamEncoding.service.js');
const { handleStreamWebhook, getPostVideoStatus } = await import('../../src/controllers/streamWebhook.controllers.js');

const {
    applyStreamStatus, checkStreamVideo, runStreamEncodingSweep, sweepInterval, encodingVideoOf,
    setStreamEncodingDefaults, resetStreamCheckThrottle, resetStreamSweepMemory, resetStreamSweepCatchUp,
} = svc;

const HOST = 'https://vz-test.b-cdn.test';
const url = (guid, size = '720p') => `${HOST}/${guid}/play_${size}.mp4`;
const chain = (value) => ({
    select: () => chain(value), sort: () => chain(value), limit: () => chain(value),
    populate: () => chain(value), lean: async () => value,
    then: (res, rej) => Promise.resolve(value).then(res, rej),
});

let invalidated;
let bunnyAsked;
beforeEach(() => {
    invalidated = [];
    bunnyAsked = [];
    resetStreamCheckThrottle();
    resetStreamSweepMemory();
    resetStreamSweepCatchUp();
    setStreamEncodingDefaults({
        invalidate: async (postId, userId) => { invalidated.push([postId, userId]); },
        getVideo: async (guid) => { bunnyAsked.push(guid); throw new Error('no fake Bunny answer set for this test'); },
    });
});
afterEach(() => mock.restoreAll());

/** Bunny answers with these records, by GUID. */
const bunny = (records) => setStreamEncodingDefaults({
    getVideo: async (guid) => {
        bunnyAsked.push(guid);
        if (!(guid in records)) throw new Error('404');
        return records[guid];
    },
});

/** An in-memory posts collection that understands the few queries used here. */
const fakePosts = (posts) => {
    const writes = [];
    const guidOf = (filter) => {
        const re = filter?.['media.url']?.$regex;
        return re ? re.replaceAll('/', '').replaceAll('\\', '') : null;
    };
    mock.method(Post, 'find', (filter) => {
        const guid = guidOf(filter);
        let rows = posts;
        if (guid) rows = rows.filter((p) => p.media.some((m) => m.url.includes(`/${guid}/`)));
        if (filter?.media?.$elemMatch) rows = rows.filter((p) => p.media.some((m) => m.type === 'video' && m.processing === true));
        if (filter?.createdAt?.$gte) rows = rows.filter((p) => p.createdAt >= filter.createdAt.$gte);
        return chain(rows.map((p) => ({ ...p })));
    });
    mock.method(Post, 'findById', (id) => chain(posts.find((p) => String(p._id) === String(id)) || null));
    mock.method(Post, 'updateMany', async (filter, update) => {
        writes.push({ filter, update });
        const guid = guidOf(filter);
        let modified = 0;
        for (const p of posts) {
            for (const m of p.media) {
                if (!m.url.includes(`/${guid}/`)) continue;
                for (const [k, v] of Object.entries(update.$set)) m[k.replace('media.$[item].', '')] = v;
                modified++;
            }
        }
        return { modifiedCount: modified };
    });
    return writes;
};

const call = (handler, req) => new Promise((resolve) => {
    const res = { status(code) { this.code = code; return this; }, json(body) { resolve({ code: this.code, body, error: null }); return this; } };
    handler(req, res, (error) => resolve({ code: null, body: null, error }));
});

const POST_ID = '64b7f0000000000000000001';
const AUTHOR = '64b7f00000000000000000aa';
const stuckPost = (over = {}) => ({
    _id: POST_ID,
    userId: AUTHOR,
    createdAt: new Date(),
    media: [{ type: 'video', url: url('guid-1'), thumbnailUrl: `${HOST}/guid-1/thumbnail.jpg`, processing: true }],
    ...over,
});

// ── Settling a post once Bunny has an answer ────────────────────────────────

test('finished → flag cleared, URL switched to the size Bunny made, caches dropped', async () => {
    const post = stuckPost();
    const writes = fakePosts([post]);
    const out = await applyStreamStatus('guid-1', 4, { status: 4, availableResolutions: '240p,360p,480p', length: 12 });
    assert.deepEqual(out, { affected: 1, modified: 1 });
    assert.equal(post.media[0].processing, false);
    assert.equal(post.media[0].url, url('guid-1', '480p'));
    assert.equal(post.media[0].availableResolutions, '240p,360p,480p');
    assert.equal(post.media[0].duration, 12);
    assert.equal(writes.length, 1);
    assert.deepEqual(invalidated, [[POST_ID, AUTHOR]]);
});

test('failed → flag cleared so the apps stop waiting; Bunny is not asked for sizes', async () => {
    const post = stuckPost();
    fakePosts([post]);
    await applyStreamStatus('guid-1', 5);
    assert.equal(post.media[0].processing, false);
    assert.equal(post.media[0].url, url('guid-1'));
    assert.deepEqual(bunnyAsked, []);
});

test('a status that is not final, or a video no post holds, changes nothing', async () => {
    const writes = fakePosts([stuckPost()]);
    assert.deepEqual(await applyStreamStatus('guid-1', 3), { affected: 0, modified: 0 });
    assert.deepEqual(await applyStreamStatus('someone-else', 4, { status: 4 }), { affected: 0, modified: 0 });
    assert.equal(writes.length, 0);
});

// ── Asking Bunny ────────────────────────────────────────────────────────────

test('still encoding → Bunny\'s own progress is passed on, nothing is written', async () => {
    const writes = fakePosts([stuckPost()]);
    bunny({ 'guid-1': { status: 3, encodeProgress: 42 } });
    const out = await checkStreamVideo('guid-1');
    assert.deepEqual(out, { state: 'encoding', progress: 42, status: 3 });
    assert.equal(writes.length, 0);
});

test('Bunny is asked at most once every few seconds per video, however often the apps poll', async () => {
    fakePosts([stuckPost()]);
    bunny({ 'guid-1': { status: 2, encodeProgress: 5 } });
    let now = 1_000_000;
    const at = { now: () => now };
    await Promise.all([checkStreamVideo('guid-1', at), checkStreamVideo('guid-1', at), checkStreamVideo('guid-1', at)]);
    assert.equal(bunnyAsked.length, 1);
    now += 2000;
    await checkStreamVideo('guid-1', at);
    assert.equal(bunnyAsked.length, 1);
    now += 3000;
    await checkStreamVideo('guid-1', at);
    assert.equal(bunnyAsked.length, 2);
});

test('finished on Bunny → ready, and the post is settled there and then', async () => {
    const post = stuckPost();
    fakePosts([post]);
    bunny({ 'guid-1': { status: 4, availableResolutions: '360p,480p,720p,1080p' } });
    const out = await checkStreamVideo('guid-1');
    assert.equal(out.state, 'ready');
    assert.equal(post.media[0].processing, false);
    assert.equal(post.media[0].url, url('guid-1', '720p'));
});

test('Bunny unreachable → unknown, nothing changes, the apps keep waiting', async () => {
    const post = stuckPost();
    fakePosts([post]);
    const out = await checkStreamVideo('guid-1'); // default fake throws
    assert.equal(out.state, 'unknown');
    assert.equal(post.media[0].processing, true);
});

// ── The sweep: unsticks posts even if Bunny's webhook never arrives ─────────

test('the sweep settles every stuck video, each asked about once', async () => {
    const a = stuckPost({ _id: 'p1' });
    const b = stuckPost({ _id: 'p2', media: [{ type: 'video', url: url('guid-2'), processing: true }] });
    const sameVideo = stuckPost({ _id: 'p3' }); // a repost of guid-1
    const storage = stuckPost({ _id: 'p4', media: [{ type: 'video', url: 'https://cdn.other.test/posts/x.mp4', processing: true }] });
    fakePosts([a, b, sameVideo, storage]);
    bunny({ 'guid-1': { status: 4, availableResolutions: '720p' }, 'guid-2': { status: 3, encodeProgress: 70 } });

    const out = await runStreamEncodingSweep({ force: true });
    assert.equal(out.checked, 2);
    assert.equal(out.ready, 1);
    assert.deepEqual(bunnyAsked.sort(), ['guid-1', 'guid-2']);
    assert.equal(a.media[0].processing, false);
    assert.equal(sameVideo.media[0].processing, false);
    assert.equal(b.media[0].processing, true);
    assert.equal(storage.media[0].processing, true); // not a Stream video: not ours to judge
});

test('the sweep asks about old stuck videos far less often than fresh ones', async () => {
    assert.equal(sweepInterval(5 * 60 * 1000), 0);
    assert.equal(sweepInterval(2 * 3600 * 1000), 10 * 60 * 1000);
    assert.equal(sweepInterval(3 * 24 * 3600 * 1000), 6 * 3600 * 1000);

    let now = Date.UTC(2026, 11, 17, 10);
    const fresh = stuckPost({ _id: 'p1', createdAt: new Date(now - 60 * 1000) });
    const old = stuckPost({ _id: 'p2', createdAt: new Date(now - 3 * 24 * 3600 * 1000), media: [{ type: 'video', url: url('guid-old'), processing: true }] });
    fakePosts([fresh, old]);
    bunny({ 'guid-1': { status: 3 }, 'guid-old': { status: 2 } });

    const run = () => runStreamEncodingSweep({ force: true, now: () => now, check: (g, deps) => checkStreamVideo(g, { now: () => now, ...deps }) });
    await run();
    assert.deepEqual(bunnyAsked.sort(), ['guid-1', 'guid-old']);
    now += 60 * 1000;
    await run();
    assert.deepEqual(bunnyAsked.sort(), ['guid-1', 'guid-1', 'guid-old']);
});

test('after start the sweep looks at every post until the backlog is done, then the last 30 days', async () => {
    const now = Date.UTC(2026, 11, 17, 10);
    const ancient = stuckPost({ _id: 'p1', createdAt: new Date(now - 200 * 24 * 3600 * 1000) });
    fakePosts([ancient]);
    bunny({ 'guid-1': { status: 4, availableResolutions: '480p' } });
    const first = await runStreamEncodingSweep({ force: true, now: () => now });
    assert.equal(first.windowed, false);
    assert.equal(ancient.media[0].processing, false);
    const second = await runStreamEncodingSweep({ force: true, now: () => now + 60_000 });
    assert.equal(second.windowed, true);
});

test('a backlog bigger than one run is worked through over several runs', async () => {
    const now = Date.UTC(2026, 11, 17, 10);
    const posts = Array.from({ length: 5 }, (_, i) => stuckPost({
        _id: `p${i}`, createdAt: new Date(now - (100 + i) * 24 * 3600 * 1000),
        media: [{ type: 'video', url: url(`g${i}`), processing: true }],
    }));
    fakePosts(posts);
    bunny(Object.fromEntries(posts.map((_, i) => [`g${i}`, { status: 4, availableResolutions: '720p' }])));
    const r1 = await runStreamEncodingSweep({ force: true, now: () => now, maxChecks: 2 });
    assert.equal(r1.checked, 2);
    const r2 = await runStreamEncodingSweep({ force: true, now: () => now + 60_000, maxChecks: 2 });
    assert.equal(r2.windowed, false);
    const r3 = await runStreamEncodingSweep({ force: true, now: () => now + 120_000, maxChecks: 2 });
    assert.equal(r3.windowed, false);
    assert.ok(posts.every((p) => p.media[0].processing === false));
});

// ── GET /posts/:postId/video-status ─────────────────────────────────────────

test('status: the author is told it is ready, with the URL Bunny actually made', async () => {
    const post = stuckPost();
    fakePosts([post]);
    bunny({ 'guid-1': { status: 4, availableResolutions: '360p,480p' } });
    const { code, body, error } = await call(getPostVideoStatus, { params: { postId: POST_ID }, user: { _id: AUTHOR } });
    assert.equal(error, null);
    assert.equal(code, 200);
    assert.equal(body.data.state, 'ready');
    assert.equal(body.data.processing, false);
    assert.equal(body.data.url, url('guid-1', '480p'));
    assert.equal(body.data.availableResolutions, '360p,480p');
});

test('status: still encoding → real progress from Bunny, and it keeps saying processing', async () => {
    fakePosts([stuckPost()]);
    bunny({ 'guid-1': { status: 3, encodeProgress: 63 } });
    const { body } = await call(getPostVideoStatus, { params: { postId: POST_ID }, user: { _id: AUTHOR } });
    assert.equal(body.data.state, 'encoding');
    assert.equal(body.data.processing, true);
    assert.equal(body.data.progress, 63);
});

test('status: anyone else learns only whether it is ready, never the video URL', async () => {
    fakePosts([stuckPost()]);
    bunny({ 'guid-1': { status: 4, availableResolutions: '720p' } });
    const { body } = await call(getPostVideoStatus, { params: { postId: POST_ID }, user: { _id: '64b7f00000000000000000bb' } });
    assert.equal(body.data.state, 'ready');
    assert.equal(body.data.url, undefined);
    const guest = await call(getPostVideoStatus, { params: { postId: POST_ID } });
    assert.equal(guest.body.data.url, undefined);
});

test('status: a post that is already playable is answered without asking Bunny', async () => {
    fakePosts([stuckPost({ media: [{ type: 'video', url: url('guid-1'), processing: false }] })]);
    const { body } = await call(getPostVideoStatus, { params: { postId: POST_ID }, user: { _id: AUTHOR } });
    assert.equal(body.data.state, 'ready');
    assert.deepEqual(bunnyAsked, []);
});

test('status: a bad or unknown post id is refused', async () => {
    fakePosts([]);
    assert.equal((await call(getPostVideoStatus, { params: { postId: 'nope' } })).error.statusCode, 400);
    assert.equal((await call(getPostVideoStatus, { params: { postId: '64b7f0000000000000000999' } })).error.statusCode, 404);
});

// ── The webhook still works, through the same code ──────────────────────────

test('webhook: finished clears the flag and fixes the URL, as before', async () => {
    const post = stuckPost();
    fakePosts([post]);
    mock.method(MediaEdit, 'find', () => chain([]));
    bunny({ 'guid-1': { status: 4, availableResolutions: '240p,360p' } });
    const { body } = await call(handleStreamWebhook, { body: { VideoGuid: 'guid-1', Status: 4 } });
    assert.equal(body.data.note, 'cleared 1');
    assert.equal(post.media[0].processing, false);
    assert.equal(post.media[0].url, url('guid-1', '360p'));
});

test('webhook: statuses that are not final are ignored', async () => {
    const writes = fakePosts([stuckPost()]);
    const { body } = await call(handleStreamWebhook, { body: { VideoGuid: 'guid-1', Status: 3 } });
    assert.equal(body.data.note, 'status 3 ignored');
    assert.equal(writes.length, 0);
});

test('encodingVideoOf picks the encoding Stream video, not photos or settled clips', () => {
    assert.equal(encodingVideoOf({ media: [{ type: 'image', url: url('x'), processing: true }] }), null);
    assert.equal(encodingVideoOf({ media: [{ type: 'video', url: url('x'), processing: false }] }), null);
    const v = { type: 'video', url: url('x'), processing: true };
    assert.equal(encodingVideoOf({ media: [{ type: 'image', url: 'a' }, v] }), v);
});

// ── Wiring (read from source: loading these would connect to Redis) ─────────

test('the sweep runs every minute from server start, one instance at a time', async () => {
    const { readFileSync } = await import('node:fs');
    const job = readFileSync(new URL('../../src/jobs/streamEncoding.job.js', import.meta.url), 'utf8');
    const index = readFileSync(new URL('../../src/index.js', import.meta.url), 'utf8');
    assert.match(job, /cron\.schedule\('\* \* \* \* \*', runOnce\)/);
    assert.match(job, /redisClient\.set\(LOCK_KEY, String\(process\.pid\), 'EX', LOCK_SECONDS, 'NX'\)/);
    assert.match(index, /startStreamEncodingJob\(\);/);
});

test('the status route is public-readable (optional sign-in), so a guest is never signed out by it', async () => {
    const { readFileSync } = await import('node:fs');
    const routes = readFileSync(new URL('../../src/routes/post.routes.js', import.meta.url), 'utf8');
    assert.match(routes, /router\.route\("\/:postId\/video-status"\)\.get\(optionalVerifyJWT, getPostVideoStatus\)/);
});
