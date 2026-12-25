import test, { mock, before, beforeEach, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import http from 'node:http';
import net from 'node:net';
import axios from 'axios';
import bcrypt from 'bcrypt';
import express from 'express';
import mongoose from 'mongoose';
import sharp from 'sharp';
import { fakeMongo } from './helpers/fakeMongo.js';
import { offline, run } from './helpers/handlers.js';

// Photos are stored as AVIF, which iPhones before iOS 16 and Android phones before
// Android 12 cannot show. For them every picture gets a twin, "x.avif" ->
// "x.compat.webp". The storage of these tests is a real server on this computer that
// answers like Bunny's.

const CDN = 'https://cdn.test';
const KEY = 'storage-key';
let files; // what is stored: path -> { body, type }
let asked; // every request, "GET posts/1.avif"
let step; // lets a test come in before or after a request, or answer it itself

const storage = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const { method } = req;
    const path = req.url.replace(/^\/zone\//, '');
    assert.equal(req.headers.accesskey, KEY);
    asked.push(`${method} ${path}`);
    const normal = () => {
        const file = files.get(path);
        if (method === 'PUT') files.set(path, { body: Buffer.concat(chunks), type: req.headers['content-type'] });
        if (method === 'DELETE') files.delete(path);
        if (method === 'PUT') return res.writeHead(201).end('{"HttpCode":201,"Message":"File uploaded."}');
        if (!file) return res.writeHead(404).end('{"HttpCode":404,"Message":"Object Not Found"}');
        if (method === 'DELETE') return res.writeHead(200).end('{"HttpCode":200,"Message":"File deleted successfuly."}');
        return res.writeHead(200, { 'Content-Type': file.type, 'Content-Length': file.body.length }).end(file.body);
    };
    await step({ method, path, res, actor: req.headers['x-actor'] }, normal);
});
const listen = (server) => new Promise((resolve) => { server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)); });

Object.assign(process.env, {
    BUNNY_STORAGE_ZONE_NAME: 'zone', BUNNY_ACCESS_KEY: KEY, BUNNY_STORAGE_API_URL: `${await listen(storage)}/zone`, BUNNY_CDN_URL: CDN,
});
const { uploadBufferToBunny, deleteFromBunny, deleteMultipleFromBunny, storedFilesIn, convertImageForWeb } = await import('../../src/utils/bunny.js');
const { compatPicture } = await import('../../src/services/compatPicture.service.js');
const { removeDueFiles } = await import('../../src/services/accountDeletion.service.js');
const { validateSettingValue } = await import('../../src/controllers/admin/settings.helpers.js');
const { ALLOWED_SETTING_KEYS } = await import('../../src/constants/settings.js');
const { clearSettingCache } = await import('../../src/utils/appSettings.utils.js');
const { errorHandler } = await import('../../src/middlewares/errorHandler.js');
const { redisClient } = await import('../../src/config/redis.config.js');
const { default: mediaRouter } = await import('../../src/routes/media.routes.js');
const { deleteAccount } = await import('../../src/controllers/user/profile.js');

const app = express();
app.set('trust proxy', 1);
app.use('/api/v1/media', mediaRouter);
app.use(errorHandler);
const api = http.createServer(app);
let apiUrl;
let arrived; // requests that have reached it
api.on('request', () => { arrived += 1; });

// Who asks the storage, for the tests about two things at the same time.
const actor = new AsyncLocalStorage();
let onTheWay = 0; // requests to the storage without an answer yet
axios.interceptors.request.use((config) => {
    if (actor.getStore()) config.headers['x-actor'] = actor.getStore();
    onTheWay += 1;
    return config;
});
axios.interceptors.response.use(
    (response) => { onTheWay -= 1; return response; },
    (error) => { onTheWay -= 1; throw error; },
);

let db;
let hits;
let photo; // a JPEG as a phone sends it
let avif; // the same as it is stored

before(async () => {
    const { connect } = net.Socket.prototype;
    await offline();
    // Only this computer can be reached, so a request to the CDN or anywhere else fails.
    const nowhere = net.Socket.prototype.connect;
    net.Socket.prototype.connect = function onlyHere(...args) {
        const [options] = [].concat(args[0]);
        return (options.host === '127.0.0.1' ? connect : nowhere).apply(this, args);
    };
    apiUrl = await listen(api);
    photo = await sharp({ create: { width: 1000, height: 1600, channels: 3, background: '#c33' } })
        .withMetadata({ orientation: 6, exif: { IFD0: { Copyright: 'somebody' } } }).jpeg().toBuffer();
    avif = await convertImageForWeb(photo);
});
after(() => { for (const server of [storage, api]) { server.closeAllConnections(); server.close(); } });
beforeEach(() => {
    mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-25T10:00:00Z') });
    for (const level of ['log', 'warn', 'error']) mock.method(console, level, () => {});
    clearSettingCache();
    files = new Map();
    asked = [];
    arrived = 0;
    step = (_request, normal) => normal();
    db = fakeMongo(mock, Object.values(mongoose.models));
    hits = new Map();
    mock.method(redisClient, 'incr', async (key) => { hits.set(key, (hits.get(key) || 0) + 1); return hits.get(key); });
    mock.method(redisClient, 'expire', async () => 1);
    mock.method(redisClient, 'pttl', async () => 60_000);
});
afterEach(async () => { await quiet(); mock.timers.reset(); mock.restoreAll(); clearSettingCache(); });

const { setTimeout: realTimeout } = globalThis; // some tests stop the clock
const rest = (ms) => new Promise((resolve) => { realTimeout(resolve, ms); });
/** Until [condition] holds. What goes on in the background has no promise to wait for. */
const until = async (condition) => {
    const started = performance.now();
    while (!condition()) {
        if (performance.now() - started > 10_000) assert.fail(`never: ${condition}`);
        await rest(1);
    }
};
let serial = 0;
const pathOf = (folder = 'posts', ending = 'avif') => {
    serial += 1;
    return `${folder}/1790000000000-0a1b2c3d-0000-4000-8000-${String(serial).padStart(12, '0')}.${ending}`;
};
const twinOf = (path) => path.replace(/avif$/, 'compat.webp');
/** A picture from before this feature: without a twin. */
const oldPicture = (folder) => { const path = pathOf(folder); files.set(path, { body: avif, type: 'image/avif' }); return path; };
const pathIn = (address) => address.replace(`${CDN}/`, '').split('?')[0];
const count = (request) => asked.filter((one) => one === request).length;
/** What the server asks first, at the same time: is the picture there, and has it a twin? */
const firstLook = (path) => [`GET ${path}`, `GET ${twinOf(path)}`];
/**
 * Until nothing goes on in the background any more: no picture is converted, nothing
 * is written down, and only the [held] requests wait for an answer.
 */
const quiet = async (held = 0) => {
    let calm = 0;
    let before;
    await until(() => {
        const { queue, process: converting } = sharp.counters();
        const now = `${asked.length} ${db.FileRemoval.calls.length}`;
        calm = now === before && onTheWay === held && !queue && !converting ? calm + 1 : 0;
        before = now;
        return calm > 10;
    });
};
/** Not with fetch: it looks at the clock, which jumps in these tests, and gives up. */
const request = (path, { method = 'GET', headers = {} } = {}) => new Promise((resolve, reject) => {
    http.request(`${apiUrl}/api/v1/media/${path}`, { method, headers }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk)).on('error', reject)
            .on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    }).on('error', reject).end();
});
/** What a phone does when the CDN has no twin. */
const ask = (address, headers) => request(`compat?url=${encodeURIComponent(address)}`, { headers });
const statusOf = async (address) => (await ask(address)).status;

// ── Uploading ───────────────────────────────────────────────────────────────

test('an uploaded photo gets a second version that older phones can show', async () => {
    const { secure_url: address } = await uploadBufferToBunny(photo, 'posts');
    const path = pathIn(address);
    assert.match(path, /^posts\/\d{13}-[\w-]{36}\.avif$/);
    await until(() => files.has(twinOf(path)));

    const { body, type } = files.get(twinOf(path));
    assert.equal(type, 'image/webp');
    const { format, width, height, exif, icc, xmp, orientation } = await sharp(body).metadata();
    // The photo lies on its side (orientation 6), so 1000 x 1600 is really 1600 x 1000.
    assert.deepEqual({ format, width, height }, { format: 'webp', width: 1280, height: 800 });
    assert.deepEqual([exif, icc, xmp, orientation], [undefined, undefined, undefined, undefined]);
    const { dominant } = await sharp(body).stats();
    assert.ok(Math.abs(dominant.r - 0xcc) < 12 && Math.abs(dominant.g - 0x33) < 12, JSON.stringify(dominant));
});

test('transparent stays transparent, and a small picture is not enlarged', async () => {
    const logo = await sharp({ create: { width: 300, height: 200, channels: 4, background: { r: 0, g: 0, b: 255, alpha: 0 } } }).png().toBuffer();
    const { secure_url: address } = await uploadBufferToBunny(logo, 'images');
    await until(() => files.has(twinOf(pathIn(address))));
    const { data, info } = await sharp(files.get(twinOf(pathIn(address))).body).raw().toBuffer({ resolveWithObject: true });
    assert.deepEqual([info.width, info.height, info.channels, data[3]], [300, 200, 4, 0]);
});

test('whoever uploads gets the same answer as before, and does not wait for the second version', async () => {
    const held = [];
    step = ({ path }, normal) => (path.endsWith('.compat.webp') ? held.push(normal) : normal());
    const answer = await uploadBufferToBunny(photo, 'profiles', 'me.jpg');
    const path = pathIn(answer.secure_url);
    assert.deepEqual(answer, {
        success: true,
        secure_url: `${CDN}/${path}`,
        public_id: path,
        resource_type: 'image',
        thumbnailUrl: `${CDN}/${path}?width=300&height=300&crop=fill`,
        format: 'avif',
        bytes: avif.length,
        url: `${CDN}/${path}`,
    });
    assert.deepEqual(files.get(path), { body: avif, type: 'image/avif' });
    await until(() => held.length === 1);
    assert.equal(files.has(twinOf(path)), false);
    held[0]();
    await until(() => files.has(twinOf(path)));
});

test('an upload does not fail with the second version', async () => {
    step = ({ path, res }, normal) => (path.endsWith('.compat.webp') ? res.writeHead(500).end() : normal());
    const { success, secure_url: address } = await uploadBufferToBunny(photo, 'posts');
    assert.equal(success, true);
    await until(() => count(`PUT ${twinOf(pathIn(address))}`) === 1);
    await quiet();
    assert.deepEqual([...files.keys()], [pathIn(address)]);

    // A phone that asks for it later gets it.
    step = (_request, normal) => normal();
    assert.equal(await statusOf(address), 200);
});

test('a photo that comes as AVIF gets its second version when a phone asks for it', async () => {
    // It is stored as it came, so nobody knows how large it is, and a large one takes a
    // lot of memory to read. Uploads do not do that; ten of them can arrive at once.
    const { secure_url: address } = await uploadBufferToBunny(avif, 'chat_images', 'photo.avif', 'image/avif');
    await quiet();
    assert.deepEqual([...files.keys()], [pathIn(address)]);
    assert.equal(await statusOf(address), 200);
    await quiet();
    assert.deepEqual([...files.keys()], [pathIn(address), twinOf(pathIn(address))]);
});

test('only pictures stored as AVIF get one, and identity papers never', async () => {
    const gif = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(40)]);
    await uploadBufferToBunny(gif, 'posts');
    await uploadBufferToBunny(Buffer.from('%PDF-1.4 x'), 'chat_files', 'price list.pdf', 'application/pdf');
    await uploadBufferToBunny(photo, 'documents', 'aadhaar.jpg');
    await uploadBufferToBunny(avif, 'documents', 'aadhaar.avif');
    await quiet();
    assert.equal(asked.length, 4);
    assert.deepEqual([...files.keys()].map((path) => path.replace(/\/.*\./, ' ')), ['posts gif', 'chat_files pdf', 'documents jpg', 'documents avif']);
});

// ── A phone asks ────────────────────────────────────────────────────────────

test('a picture from before gets its second version when a phone asks for it the first time', async () => {
    const path = oldPicture();
    const first = await ask(`${CDN}/${path}`);
    assert.equal(first.status, 200);
    assert.equal(first.headers['content-type'], 'image/webp');
    assert.equal(first.headers['cache-control'], 'public, max-age=31536000, immutable');
    const picture = first.body;
    const { format, width, height } = await sharp(picture).metadata();
    assert.deepEqual({ format, width, height }, { format: 'webp', width: 1280, height: 800 });

    // From now on the CDN has it, and whoever still asks here gets that one.
    await until(() => files.has(twinOf(path)));
    assert.deepEqual(files.get(twinOf(path)), { body: picture, type: 'image/webp' });
    await quiet();
    asked.length = 0;
    // The small pictures in lists have the same address with a size behind it.
    const second = await ask(`${CDN}/${path}?width=300&height=300&crop=fill`);
    assert.deepEqual([second.status, second.body], [200, picture]);
    assert.deepEqual(asked.toSorted(), firstLook(path));
    assert.equal(db.FileRemoval.rows.length, 0);
});

test('guests may ask; everything else about media still needs a sign-in', async () => {
    assert.equal(await statusOf(`${CDN}/${oldPicture()}`), 200);
    for (const [method, path] of [['POST', 'upload-single'], ['POST', 'upload-multiple'], ['DELETE', 'delete'], ['DELETE', 'delete-multiple'], ['GET', 'info']]) {
        assert.equal((await request(path, { method })).status, 401, path);
    }
});

test('only addresses of our own AVIF pictures are accepted, and for others nobody is asked', async () => {
    const path = oldPicture();
    const name = path.replace('posts/', '');
    files.set(`documents/${name}`, { body: avif, type: 'image/avif' });
    for (const address of [
        // Not our CDN, or not quite.
        `http://cdn.test/${path}`, `https://cdn.test.evil.test/${path}`, `https://evil.test/${path}`, `https://evil.test/${CDN}/${path}`, `https://evil.test/?${CDN}/${path}`,
        `https://cdn.test:8443/${path}`, `https://cdn.test@evil.test/${path}`, `https://me:secret@cdn.test/${path}`, `https://cdnXtest/${path}`, `//cdn.test/${path}`, `file:///${path}`,
        'https://127.0.0.1/zone/posts/', process.env.BUNNY_STORAGE_API_URL, `${process.env.BUNNY_STORAGE_API_URL}/${path}`, ` ${CDN}/${path}`,
        // Not a clean path to one of our AVIF pictures.
        `${CDN}/`, `${CDN}/posts`, `${CDN}/posts/`, `${CDN}/${name}`, `${CDN}/posts/../documents/${name}`, `${CDN}/posts/%2e%2e/documents/${name}`, `${CDN}//${path}`, `${CDN}/posts/a/${name}`,
        `${CDN}/posts\\${name}`, `${CDN}/posts/x.avif`, `${CDN}/${path}/`, `${CDN}/${path}#x`, `${CDN}/${path}\n`, `${CDN}/${path}%00`, `${CDN}/${path.replace('avif', 'jpg')}`, `${CDN}/${path}.jpg`,
        `${CDN}/${twinOf(path)}`, `${CDN}/${path.toUpperCase()}`,
        // Never the identity papers of businesses.
        `${CDN}/documents/${name}`,
        '', 'null',
    ]) assert.equal(await statusOf(address), 400, address);
    for (const query of ['', '?url', `?url=${CDN}/${path}&url=${CDN}/${path}`, `?url[a]=${CDN}/${path}`]) {
        assert.equal((await request(`compat${query}`)).status, 400, query);
    }
    assert.deepEqual(asked, []);
});

test('without an https address for the CDN in the settings no address is accepted', async () => {
    const path = pathOf();
    try {
        for (const [i, cdn] of ['http://cdn.test', undefined].entries()) {
            if (cdn) process.env.BUNNY_CDN_URL = cdn;
            else delete process.env.BUNNY_CDN_URL;
            const { avifPathOf } = await import(`../../src/utils/bunny.js?setting=${i}`);
            assert.equal(avifPathOf(`${cdn}/${path}`), null);
        }
    } finally {
        process.env.BUNNY_CDN_URL = CDN;
    }
});

test('the same picture asked for many times at once is converted once', async () => {
    const path = oldPicture();
    const held = [];
    step = (_request, normal) => held.push(normal);
    const phones = Array.from({ length: 25 }, () => ask(`${CDN}/${path}`));
    await until(() => arrived === 25 && held.length === 2);
    step = (_request, normal) => normal();
    held.forEach((go) => go());
    const answers = await Promise.all(phones);
    assert.deepEqual(new Set(answers.map(({ status }) => status)), new Set([200]));
    assert.equal(new Set(answers.map(({ body }) => body.toString('base64'))).size, 1);
    await until(() => count(`GET ${path}`) === 3);
    await quiet();
    // Then the picture was read, its twin stored, and the picture looked for once more.
    assert.deepEqual(asked.slice(0, 2).toSorted(), firstLook(path));
    assert.deepEqual(asked.slice(2), [`GET ${path}`, `PUT ${twinOf(path)}`, `GET ${path}`]);
});

test('whoever asks while the second version is still being stored gets the same one', async () => {
    const path = oldPicture();
    const held = [];
    step = ({ method }, normal) => (method === 'PUT' ? held.push(normal) : normal());
    assert.equal(await statusOf(`${CDN}/${path}`), 200);
    await until(() => held.length === 1);
    asked.length = 0;
    assert.equal(await statusOf(`${CDN}/${path}`), 200);
    assert.deepEqual(asked, []);
    held[0]();
    await until(() => files.has(twinOf(path)));
});

test('two at a time; the others wait, and after five seconds they are told to come back', async () => {
    mock.timers.reset();
    mock.timers.enable({ apis: ['Date', 'setTimeout'], now: new Date('2026-12-25T10:00:00Z') });
    const paths = Array.from({ length: 5 }, () => oldPicture());
    const held = [];
    // The second time a picture is asked for, it is read.
    step = ({ path }, normal) => (paths.includes(path) && count(`GET ${path}`) === 2 ? held.push({ path, go: normal }) : normal());
    const answers = Object.fromEntries(paths.map((path) => [path, statusOf(`${CDN}/${path}`)]));
    const answersFor = (some) => Promise.all(some.map((path) => answers[path]));
    await until(() => held.length === 2 && asked.length === 12);
    await quiet(2);
    assert.equal(held.length, 2, 'the other three pictures are not even read');

    // One is done: the next one gets its place.
    mock.timers.tick(4_000);
    held[0].go();
    assert.deepEqual(await answersFor([held[0].path]), [200]);
    await until(() => held.length === 3);
    mock.timers.tick(1_000);
    const read = held.map(({ path }) => path);
    assert.deepEqual(await answersFor(paths.filter((path) => !read.includes(path))), [503, 503]);

    // Nobody lost their place for good.
    step = (_request, normal) => normal();
    held.slice(1).forEach(({ go }) => go());
    assert.deepEqual(await answersFor(read), [200, 200, 200]);
    await quiet();
    assert.deepEqual(await Promise.all(paths.map((path) => statusOf(`${CDN}/${path}`))), [200, 200, 200, 200, 200]);
});

test('made-up names do not keep anybody waiting', async () => {
    const [path, ...madeUp] = [oldPicture(), pathOf(), pathOf(), pathOf()];
    const held = [];
    step = (request, normal) => (madeUp.includes(request.path) ? held.push(normal) : normal());
    const answers = madeUp.map((one) => statusOf(`${CDN}/${one}`));
    await until(() => held.length === 3);
    let status;
    statusOf(`${CDN}/${path}`).then((answer) => { status = answer; });
    await until(() => status);
    assert.equal(status, 200);
    held.forEach((go) => go());
    assert.deepEqual(await Promise.all(answers), [404, 404, 404]);
});

test('however many pictures are asked for at once, most of the connections stay free for uploads', async () => {
    // The storage takes 100 at once from this server and refuses uploads too when they are used up.
    const held = [];
    step = (_request, normal) => held.push(normal);
    const answers = Array.from({ length: 60 }, () => statusOf(`${CDN}/${pathOf()}`));
    await until(() => arrived === 60);
    await quiet(120);
    assert.equal(held.length, 30);
    step = (_request, normal) => normal();
    held.forEach((go) => go());
    assert.deepEqual(new Set(await Promise.all(answers)), new Set([404]));
});

test('a picture that is not there: 404, and for ten minutes the storage is not asked again', async () => {
    const path = pathOf();
    assert.equal(await statusOf(`${CDN}/${path}`), 404);
    assert.deepEqual(asked.toSorted(), firstLook(path));
    mock.timers.tick(9 * 60_000);
    assert.equal(await statusOf(`${CDN}/${path}`), 404);
    assert.equal(asked.length, 2);
    mock.timers.tick(2 * 60_000);
    files.set(path, { body: avif, type: 'image/avif' });
    assert.equal(await statusOf(`${CDN}/${path}`), 200);
});

test('what cannot be converted safely is refused, and not tried again and again', async () => {
    const huge = await sharp({ create: { width: 13_100, height: 1_000, channels: 3, background: '#fff' } }).avif({ effort: 0 }).toBuffer();
    for (const [what, body] of Object.entries({
        'another kind of picture with the name of an AVIF': await sharp(photo).png().toBuffer(),
        'a drawing, which is a program for whoever draws it': Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>'),
        // At the place where an AVIF says what it is. With a filter or a picture inside, 41 KB of this took 2 GB of memory.
        'a drawing that says it is an AVIF': Buffer.from('<!--ftypavif--><svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>'),
        'half a picture': avif.subarray(0, avif.length / 2),
        'more than 13 million pixels': huge,
        'more than 10 MB': Buffer.concat([avif, Buffer.alloc(10 * 1024 * 1024)]),
        'nothing at all': Buffer.alloc(0),
    })) {
        const path = pathOf();
        files.set(path, { body, type: 'image/avif' });
        asked.length = 0;
        assert.equal(await statusOf(`${CDN}/${path}`), 404, what);
        assert.equal(await statusOf(`${CDN}/${path}`), 404, what);
        assert.deepEqual(asked.toSorted(), [`GET ${path}`, ...firstLook(path)], what);
    }
});

test('the storage has trouble: 503, and the next time it works', async () => {
    const path = oldPicture();
    const troubles = {
        'an error': ({ res }) => res.writeHead(500).end(),
        'the key is refused': ({ res }) => res.writeHead(401).end(),
        // Never followed: a redirect could lead anywhere.
        'a redirect': ({ res }) => res.writeHead(302, { Location: `${process.env.BUNNY_STORAGE_API_URL}/elsewhere` }).end(),
        'the line goes dead': ({ res }) => res.writeHead(200, { 'Content-Length': 5000 }).write('abc', () => res.destroy()),
    };
    for (const [what, trouble] of Object.entries(troubles)) {
        // For the twin, for the picture itself, and only when the picture is read.
        for (const [file, time] of [[twinOf(path), 1], [path, 1], [path, 2]]) {
            asked.length = 0;
            step = (request, normal) => (request.path === file && count(`GET ${file}`) >= time ? trouble(request) : normal());
            assert.equal(await statusOf(`${CDN}/${path}`), 503, `${what}, ${file} the ${time}. time`);
        }
    }
    assert.equal(asked.some((request) => request.includes('elsewhere')), false);
    step = (_request, normal) => normal();
    assert.equal(await statusOf(`${CDN}/${path}`), 200);
});

test('a storage that never answers is given ten seconds', async () => {
    mock.timers.reset();
    mock.timers.enable({ apis: ['Date', 'AbortSignal.timeout'], now: new Date('2026-12-25T10:00:00Z') });
    step = () => {};
    const answer = statusOf(`${CDN}/${oldPicture()}`);
    await until(() => asked.length === 2);
    mock.timers.tick(10_000);
    assert.equal(await answer, 503);
});

test('one address may ask for 1200 pictures a minute: many phones share it', async () => {
    const path = pathOf();
    const from = (sender) => ask(`${CDN}/${path}`, { 'X-Forwarded-For': sender });
    assert.equal((await from('203.0.113.7')).status, 404);
    for (const key of hits.keys()) hits.set(key, 1199);
    assert.equal((await from('203.0.113.7')).status, 404);
    const refused = await from('203.0.113.7');
    assert.equal(refused.status, 429);
    assert.ok(Number(refused.headers['retry-after']) > 0);
    assert.equal((await from('203.0.113.8')).status, 404);
    // Without Redis nobody can count, and the pictures matter more.
    redisClient.incr.mock.mockImplementation(async () => { throw new Error('Redis is down'); });
    assert.equal((await from('203.0.113.7')).status, 404);
});

test('an admin can switch it off: no new ones are made, and those there are stay', async () => {
    assert.ok(ALLOWED_SETTING_KEYS.includes('COMPAT_PICTURES_ENABLED'));
    assert.deepEqual([validateSettingValue('COMPAT_PICTURES_ENABLED', false).valid, validateSettingValue('COMPAT_PICTURES_ENABLED', 'no').valid], [true, false]);
    const [withTwin, without] = [oldPicture(), oldPicture()];
    files.set(twinOf(withTwin), { body: Buffer.from('a webp'), type: 'image/webp' });

    db.Setting.raw({ key: 'COMPAT_PICTURES_ENABLED', value: false });
    const { secure_url: uploaded } = await uploadBufferToBunny(photo, 'posts');
    assert.deepEqual([await statusOf(`${CDN}/${withTwin}`), await statusOf(`${CDN}/${without}`), await statusOf(uploaded)], [200, 503, 503]);
    await quiet();
    assert.deepEqual([...files.keys()].filter((path) => path.endsWith('.webp')), [twinOf(withTwin)]);

    db.Setting.rows[0].value = true;
    clearSettingCache();
    assert.deepEqual([await statusOf(`${CDN}/${without}`), await statusOf(uploaded)], [200, 200]);
});

// ── Deleting ────────────────────────────────────────────────────────────────

test('when a picture is deleted, its second version goes too', async () => {
    const [both, alone, thumbnail] = [oldPicture(), oldPicture('stories'), oldPicture('profiles')];
    for (const path of [both, thumbnail]) files.set(twinOf(path), { body: avif, type: 'image/webp' });
    assert.deepEqual(await deleteFromBunny(`${CDN}/${both}`), { success: true, result: 'ok', url: `${CDN}/${both}` });
    // That there is none is no error, and neither is that both are gone already.
    assert.deepEqual(await deleteFromBunny(`${CDN}/${alone}`), { success: true, result: 'ok', url: `${CDN}/${alone}` });
    assert.equal((await deleteFromBunny(`${CDN}/${both}`)).result, 'not_found');
    asked.length = 0;
    const small = `${CDN}/${thumbnail}?width=300&height=300`;
    const { results, ...totals } = await deleteMultipleFromBunny([`${CDN}/${thumbnail}`, small]);
    assert.deepEqual(totals, { totalDeleted: 1, totalSkipped: 1, errors: [] });
    assert.deepEqual(results[1], { url: small, success: true, result: 'not_found' });
    assert.equal(files.size, 0);
    // Emptying the bin takes no longer than before: two requests for the two addresses.
    assert.deepEqual(asked, [`DELETE ${thumbnail}`, `DELETE ${twinOf(thumbnail)}`]);
    // And if the first one fails, the second address is another chance, as before.
    files.set(thumbnail, { body: avif, type: 'image/avif' });
    step = ({ path, res }, normal) => (count(`DELETE ${path}`) === 1 ? res.writeHead(500).end() : normal());
    asked.length = 0;
    assert.equal((await deleteMultipleFromBunny([`${CDN}/${thumbnail}`, small])).totalDeleted, 1);
    assert.equal(files.size, 0);
    step = (_request, normal) => normal();

    // For any other file it is one request, as before.
    asked.length = 0;
    for (const path of [pathOf('videos', 'mp4'), pathOf('chat_audio', 'm4a'), pathOf('images', 'jpg'), pathOf('documents')]) {
        files.set(path, { body: avif, type: 'x' });
        await deleteFromBunny(`${CDN}/${path}`);
    }
    assert.equal(asked.length, 4);
    assert.equal(files.size, 0);
});

test('a picture that is gone gets no new second version, even while the CDN still shows it', async () => {
    const path = oldPicture();
    await deleteFromBunny(`${CDN}/${path}`);
    const { host } = new URL(process.env.BUNNY_STORAGE_API_URL);
    const hosts = new Set();
    const watch = axios.interceptors.request.use((config) => { hosts.add(new URL(config.url).host); return config; });
    assert.equal(await statusOf(`${CDN}/${path}`), 404);
    axios.interceptors.request.eject(watch);
    assert.deepEqual([...hosts], [host], 'only the storage knows what was deleted');
    assert.equal(files.size, 0);
});

/**
 * Two things at the same time, one request to the storage after the other in every
 * order there is. [others] are the turns of whoever makes the second version, "two"
 * those of whoever deletes: the picture and then its second version.
 */
const everyOrder = (others) => {
    const orders = [];
    for (let a = 0; a <= others; a += 1) for (let b = a; b <= others; b += 1) orders.push([a, b]);
    return orders.map(([a, b]) => {
        const order = [];
        for (let turn = 0; turn <= others; turn += 1) {
            if (turn === a) order.push('delete');
            if (turn === b) order.push('delete');
            if (turn < others) order.push('make');
        }
        return order;
    });
};
/** Lets both go on in that [order]; a turn of somebody who is done is left out. */
const play = async (order, jobs) => {
    const pending = { make: [], delete: [] };
    const done = { make: false, delete: false };
    step = (request, normal) => pending[request.actor].push(normal);
    for (const [name, job] of Object.entries(jobs)) actor.run(name, job).then(() => { done[name] = true; });
    for (const name of [...order, ...Array.from({ length: 6 }, () => ['make', 'delete']).flat()]) {
        await until(() => pending[name].length || done[name]);
        pending[name].shift()?.();
    }
    assert.deepEqual(done, { make: true, delete: true });
};
/** The work on a second version is over when its note is off the list again. */
const madeAndStored = async (path) => {
    const notes = db.FileRemoval.calls.length;
    if ((await compatPicture(path).catch(({ statusCode }) => statusCode)) === 404) return;
    await until(() => db.FileRemoval.calls.slice(notes).some(({ name }) => name === 'deleteOne'));
};

test('a picture is deleted while its second version is being made: nothing stays, in whatever order', async () => {
    const orders = everyOrder(6);
    assert.equal(orders.length, 28);
    let stored = 0;
    for (const order of orders) {
        const path = oldPicture();
        asked.length = 0;
        await play(order, { make: () => madeAndStored(path), delete: () => deleteFromBunny(`${CDN}/${path}`) });
        stored += count(`PUT ${twinOf(path)}`);
        assert.deepEqual([...files.keys()], [], order.join(' '));
        assert.equal(db.FileRemoval.rows.length, 0);
    }
    assert.ok(stored >= 10, 'in most of them it had been stored');
});

test('the same for a photo that is deleted right after its upload', async () => {
    const small = await sharp({ create: { width: 40, height: 30, channels: 3, background: '#3c3' } }).jpeg().toBuffer();
    for (const order of everyOrder(3)) {
        const held = [];
        step = (request, normal) => (request.path.endsWith('.webp') ? held.push(normal) : normal());
        const { secure_url: address } = await uploadBufferToBunny(small, 'stories');
        const notes = () => db.FileRemoval.calls.filter(({ name }) => name === 'deleteOne').length;
        const before = notes();
        await until(() => held.length === 1);
        // The upload began to store it by itself; from here on its requests are those of "make".
        const pending = { make: held, delete: [] };
        let deleted = false;
        step = (request, normal) => pending[request.actor || 'make'].push(normal);
        actor.run('delete', () => deleteFromBunny(address)).then(() => { deleted = true; });
        for (const name of [...order, 'make', 'delete', 'make', 'delete', 'make', 'delete']) {
            await until(() => pending[name].length || (name === 'delete' ? deleted : notes() > before));
            pending[name].shift()?.();
        }
        await until(() => deleted && notes() > before);
        assert.deepEqual([...files.keys()], [], order.join(' '));
        assert.equal(db.FileRemoval.rows.length, 0);
    }
});

test('the storage fails just when a picture is deleted: the job that removes files takes the second version away', async () => {
    const send = () => assert.fail('no e-mail expected');
    const minutes = (n) => mock.timers.tick(n * 60_000);

    // It is stored, but then nobody can tell whether the picture is still there.
    const path = oldPicture();
    step = ({ method, path: at, res }, normal) => {
        if (method === 'GET' && at === path && files.has(twinOf(path))) return res.writeHead(500).end();
        return normal();
    };
    assert.equal(await statusOf(`${CDN}/${path}`), 200);
    await until(() => count(`GET ${path}`) === 3);
    await quiet();
    files.delete(path);
    assert.deepEqual([...files.keys()], [twinOf(path)]);
    step = (_request, normal) => normal();
    minutes(5);
    assert.deepEqual(await removeDueFiles({ send }), { removed: 0, stillUsed: 0, failed: 0 }, 'it may still be on its way');
    minutes(6);
    assert.deepEqual(await removeDueFiles({ send }), { removed: 1, stillUsed: 0, failed: 0 });
    assert.equal(files.size, 0);

    // The picture is deleted, and its second version cannot be. For whoever deletes
    // it that is no error: the picture is gone.
    const other = oldPicture();
    files.set(twinOf(other), { body: avif, type: 'image/webp' });
    step = ({ path: at, res }, normal) => (at.endsWith('.webp') ? res.writeHead(503).end() : normal());
    assert.deepEqual(await deleteFromBunny(`${CDN}/${other}`), { success: true, result: 'ok', url: `${CDN}/${other}` });
    minutes(11);
    assert.deepEqual(await removeDueFiles({ send }), { removed: 0, stillUsed: 0, failed: 1 });
    step = (_request, normal) => normal();
    minutes(61);
    assert.deepEqual(await removeDueFiles({ send }), { removed: 1, stillUsed: 0, failed: 0 });
    assert.equal(files.size, 0);
    assert.equal(db.FileRemoval.rows.length, 0);
});

test('nothing is left of a deleted account, even when older phones ask for its pictures all the time', async () => {
    const me = new mongoose.Types.ObjectId();
    db.User.add({ _id: me, uid: 'asha', username: 'asha', fullName: 'asha', email: 'asha@example.test', password: bcrypt.hashSync('Secret123', 4) });
    const paths = Array.from({ length: 6 }, () => oldPicture());
    for (const path of paths) db.Post.raw({ userId: me, media: [{ type: 'image', url: `${CDN}/${path}` }] });
    const askForAll = () => Promise.all(paths.map((path) => statusOf(`${CDN}/${path}`)));

    // Some have a second version, some get one after the account is gone, and some while the files go.
    assert.equal(await statusOf(`${CDN}/${paths[0]}`), 200);
    await quiet();
    assert.equal((await run(deleteAccount, { user: { _id: me }, body: { password: 'Secret123' } })).status, 200);
    assert.equal(await statusOf(`${CDN}/${paths[1]}`), 200);
    await quiet();
    mock.timers.tick(11 * 60_000);
    const [removed] = await Promise.all([removeDueFiles({ send: () => assert.fail('no e-mail expected') }), askForAll()]);
    assert.deepEqual(removed, { removed: 6, stillUsed: 0, failed: 0 });
    await quiet();
    assert.deepEqual([...files.keys()], []);
    assert.deepEqual(await askForAll(), [404, 404, 404, 404, 404, 404]);
    await quiet();
    assert.deepEqual([...files.keys()], []);
    assert.equal(db.FileRemoval.rows.length, 0);
});

test('a second version does not outlive its picture, even where something still links to that', async () => {
    // The seller deleted the post; the order for it keeps the address of its picture.
    const path = oldPicture();
    files.set(twinOf(path), { body: avif, type: 'image/webp' });
    db.Order.raw({ productDetails: { images: [`${CDN}/${path}`] } });
    step = ({ path: at, res }, normal) => (at.endsWith('.webp') ? res.writeHead(503).end() : normal());
    await deleteFromBunny(`${CDN}/${path}`);
    assert.deepEqual([...files.keys()], [twinOf(path)]);
    // While nobody can tell whether the picture is there, nothing happens.
    step = ({ res }) => res.writeHead(503).end();
    mock.timers.tick(11 * 60_000);
    assert.deepEqual(await removeDueFiles({}), { removed: 0, stillUsed: 0, failed: 1 });
    step = (_request, normal) => normal();
    mock.timers.tick(61 * 60_000);
    assert.deepEqual(await removeDueFiles({}), { removed: 1, stillUsed: 0, failed: 0 });
    assert.equal(files.size, 0);
    assert.equal(db.FileRemoval.rows.length, 0);
});

test('the job leaves the second version of a picture that is still used alone', async () => {
    const path = oldPicture();
    files.set(twinOf(path), { body: avif, type: 'image/webp' });
    db.Post.raw({ media: [{ type: 'image', url: `${CDN}/${path}` }] });
    db.FileRemoval.add({ url: `${CDN}/${twinOf(path)}`, nextAttemptAt: new Date() });
    assert.deepEqual(await removeDueFiles({}), { removed: 0, stillUsed: 1, failed: 0 });
    assert.equal(files.size, 2);
});

test('a link to the second version counts as one to the picture', () => {
    const path = pathOf();
    const [name] = path.replace('posts/', '').split('.');
    const picture = { [name]: `${CDN}/${path}` };
    // As a link of its own, and in a text somebody wrote.
    assert.deepEqual(Object.fromEntries(storedFilesIn([`${CDN}/${twinOf(path)}`], { alone: true })), picture);
    assert.deepEqual(Object.fromEntries(storedFilesIn(`look: ${CDN}/${twinOf(path)}, nice?`)), picture);
});
