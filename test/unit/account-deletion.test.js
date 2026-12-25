import test, { mock, before, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import axios from 'axios';
import bcrypt from 'bcrypt';
import mongoose from 'mongoose';
import { fakeMongo } from './helpers/fakeMongo.js';
import { run, offline } from './helpers/handlers.js';

// Deleting an account also deletes the person's files (App Store guideline
// 5.1.1). A deleted file cannot be brought back, so most of what follows is about
// the files that must NOT go.

const CDN = 'https://cdn.test';
const STREAM = 'stream.test';
Object.assign(process.env, {
    BUNNY_STORAGE_ZONE_NAME: 'zone', BUNNY_ACCESS_KEY: 'k', BUNNY_STORAGE_API_URL: 'https://storage.test/zone', BUNNY_CDN_URL: CDN,
    BUNNY_STREAM_LIBRARY_ID: 'lib', BUNNY_STREAM_API_KEY: 'k', BUNNY_STREAM_CDN_HOST: STREAM,
});
const modelsDir = new URL('../../src/models/', import.meta.url);
for (const file of fs.readdirSync(modelsDir)) await import(new URL(file, modelsDir));
const { storedFilesIn, uploadBufferToBunny } = await import('../../src/utils/bunny.js');
const { clearSettingCache } = await import('../../src/utils/appSettings.utils.js');
const { redisClient } = await import('../../src/config/redis.config.js');
const { LINKS, removeDueFiles } = await import('../../src/services/accountDeletion.service.js');
const { deleteAccount } = await import('../../src/controllers/user/profile.js');

const id = (n) => new mongoose.Types.ObjectId(n.toString(16).padStart(24, '64b7f0c2a1d3e4f5a6b70000'));
const ME = id(1);
const RAVI = id(2);
const PASSWORD = 'Secret123';
const HASH = bcrypt.hashSync(PASSWORD, 4);
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

let db;
let storage; // the names of the files that exist
let asked; // every request to the storage
let down; // the storage does not answer
let redis;
let serial = 0;

const uuid = () => { serial += 1; return `0a1b2c3d-0000-4000-8000-${String(serial).padStart(12, '0')}`; };
/** A file in the storage, as uploadBufferToBunny names it. */
const file = (folder = 'posts', ext = 'avif') => {
    const path = `${folder}/1790000000000-${uuid()}.${ext}`;
    storage.add(path);
    return `${CDN}/${path}`;
};
/** A video at Bunny Stream. */
const video = () => { const guid = uuid(); storage.add(guid); return `https://${STREAM}/${guid}/play_720p.mp4`; };
const still = (url) => url.replace('play_720p.mp4', 'thumbnail.jpg');
const nameOf = (url) => (url.includes(STREAM) ? url.split('/')[3] : url.replace(`${CDN}/`, '').split('?')[0]);
const exists = (url) => storage.has(nameOf(url));
/** The version of an AVIF picture for older phones, next to it in the storage. */
const twinOf = (url) => url.replace(/avif$/, 'compat.webp');
const picturesIn = (urls) => Object.values(urls).filter((url) => url.endsWith('.avif'));

before(offline);
beforeEach(() => {
    mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-24T10:00:00Z') });
    clearSettingCache();
    for (const level of ['log', 'warn', 'error']) mock.method(console, level, () => {});
    db = fakeMongo(mock, Object.values(mongoose.models));
    storage = new Set();
    asked = [];
    down = false;
    mock.method(axios, 'delete', async (url, { timeout }) => {
        assert.ok(timeout > 0, 'a storage that never answers must not hold up the rest');
        asked.push(url);
        if (down) throw Object.assign(new Error('Request failed with status code 503'), { response: { status: 503 } });
        const name = url.replace('https://storage.test/zone/', '').replace('https://video.bunnycdn.com/library/lib/videos/', '');
        if (!storage.delete(name)) throw Object.assign(new Error('gone'), { response: { status: 404 } });
        return { status: 200 };
    });
    redis = { drafts: [], deleted: [], keys: new Map() };
    mock.method(redisClient, 'smembers', async (key) => { assert.equal(key, `fn:draftmedia:${ME}`); return redis.drafts; });
    mock.method(redisClient, 'del', async (key) => { redis.deleted.push(key); });
    mock.method(redisClient, 'set', async (key, _v, _ex, seconds, nx) => {
        assert.equal(nx, 'NX');
        if (redis.keys.get(key) > Date.now()) return null;
        redis.keys.set(key, Date.now() + seconds * 1000);
        return 'OK';
    });
    const person = (_id, username, over = {}) => db.User.add({ _id, uid: username, username, fullName: username, email: `${username}@example.test`, password: HASH, ...over });
    person(ME, 'asha');
    person(RAVI, 'ravi');
});
afterEach(() => { mock.restoreAll(); mock.timers.reset(); clearSettingCache(); });

const deleteMe = (password = PASSWORD) => run(deleteAccount, { user: { _id: ME }, body: { password } });
const send = () => assert.fail('no e-mail expected');
/** Everything that comes up for removal in the next [ms], with a look every hour, or every six when it is about days. */
const workFor = async (ms, options = { send }) => {
    const total = { removed: 0, stillUsed: 0, failed: 0 };
    const step = (ms >= 2 * DAY ? 6 : 1) * 60 * MINUTE;
    for (let passed = 0; passed < ms; passed += step) {
        mock.timers.tick(step);
        const done = await removeDueFiles(options);
        for (const key of Object.keys(total)) total[key] += done[key];
    }
    return total;
};

const post = (userId, fields = {}) => db.Post.add({ _id: id(1000 + (serial += 1)), userId, postType: 'photo', contentType: 'normal', media: [], ...fields });
const image = (url) => ({ type: 'image', url, thumbnailUrl: `${url}?width=300&height=300&quality=85&crop=fill` });
const message = (sender, chatId, fields) => db.Message.add({ sender, chatId, timestamp: new Date(), ...fields });
const story = (userId, fields) => db.Story.add({ userId, mediaType: 'image', expiresAt: new Date(Date.now() + DAY), ...fields });
const order = (fields) => db.Order.add({ orderNumber: `O${serial += 1}`, sellerId: ME, buyerId: RAVI, productDetails: { price: 100 }, amount: 100, sellerAmount: 90, commissionRate: 0, ...fields });

// ── Everything of the account ───────────────────────────────────────────────

test('all the files of an account go, and none of anybody else', async () => {
    const mine = {};
    const kept = {};

    // The profile and the business.
    mine.profile = file('profiles');
    db.User.rows[0].profileImageUrl = mine.profile;
    mine.logo = file('images');
    mine.licence = file('documents', 'pdf');
    mine.aadhaar = file('documents', 'jpg');
    mine.qr = file('payment-qr-codes');
    db.Business.add({
        userId: ME, businessName: 'Asha Sarees', logoUrl: mine.logo,
        documents: [mine.licence, mine.aadhaar].map((documentUrl) => ({ documentType: 'gst_certificate', documentName: 'x', documentUrl })),
        bankDetails: { paymentQRCode: mine.qr },
    });

    // Posts, vibes, stories, the Bin, drafts.
    mine.photo = file();
    mine.second = file();
    post(ME, { media: [{ ...image(mine.photo), additionalMedia: [image(mine.second)] }] });
    mine.vibe = video();
    mine.cover = file();
    post(ME, { postType: 'reel', media: [{ type: 'video', url: mine.vibe, thumbnailUrl: `${mine.cover}?width=300&height=300&crop=fill` }] });
    mine.product = file('images');
    post(ME, { contentType: 'product', customization: { product: { name: 'Saree', price: 100, images: [mine.product] } } });
    mine.oldReel = file('reels', 'mp4');
    db.Reel.add({ userId: ME, videoUrl: mine.oldReel, thumbnailUrl: `${mine.oldReel}?thumbnail=1&width=300&height=300` });
    mine.story = file('stories');
    story(ME, { mediaUrl: mine.story });
    mine.oldStory = video();
    story(ME, { mediaUrl: mine.oldStory, mediaType: 'video', isArchived: true });
    mine.binned = file();
    mine.binnedStory = file('stories');
    const inBin = { userId: ME, deletedAt: new Date(), purgeAfter: new Date(Date.now() + 15 * DAY) };
    db.BinItem.add({ ...inBin, kind: 'post', originalId: id(31), doc: { _id: id(31), media: [image(mine.binned)] } });
    db.BinItem.add({ ...inBin, kind: 'story', originalId: id(32), doc: { _id: id(32), mediaUrl: mine.binnedStory } });
    mine.draft = file();
    db.Draft.add({ userId: ME, type: 'Post', media: [{ url: mine.draft, type: 'image' }] });
    mine.unsavedDraft = file();
    redis.drafts = [mine.draft, mine.unsavedDraft];
    mine.edited = video();
    db.MediaEdit.add({ userId: ME, status: 'done', edl: {}, result: { url: mine.edited, thumbnailUrl: still(mine.edited) } });
    mine.ad = file('images');
    db.AdCampaign.add({ userId: ME, type: 'website', days: 3, dailyFee: 1, amount: 3, total: 3, status: 'running', creative: { headline: 'Sale', mediaUrl: mine.ad } });
    mine.payLink = file('images');
    db.PaymentLink.add({ linkId: 'l1', sellerId: ME, amount: 10, productDetails: { name: 'Saree', price: 10, images: [mine.payLink] } });

    // What they sent.
    const chat = id(40);
    db.Chat.add({ _id: chat, participants: [ME, RAVI], createdBy: ME });
    mine.voice = file('chat_audio', 'm4a');
    message(ME, chat, { messageType: 'audio', mediaUrl: mine.voice });
    mine.asText = file('chat_files', 'pdf');
    message(ME, chat, { message: `${mine.asText}\nmy price list` });
    mine.secret = file('chat_e2ee', 'bin');
    mine.secret2 = file('chat_e2ee', 'bin');
    message(ME, chat, { e2eeBlobUrls: [mine.secret, mine.secret2] });
    // A group nobody else is left in, with a picture of somebody who left it.
    mine.groupPhoto = file('chat_images');
    mine.leftBehind = file('images');
    const lonely = id(41);
    db.Chat.add({ _id: lonely, participants: [ME], chatType: 'group', createdBy: ME, groupName: 'x', groupImage: mine.groupPhoto });
    message(RAVI, lonely, { mediaUrl: mine.leftBehind });

    // The audio of a vibe nobody else used.
    mine.sound = file('sounds', 'm4a');
    db.Sound.add({ _id: id(50), source: 'original', title: 'Original audio', artist: '@asha', audioUrl: mine.sound, coverUrl: still(mine.vibe), ownerId: ME, sourcePostId: id(51) });

    // ── Used by somebody else ──
    kept.forwarded = file('images');
    message(ME, chat, { mediaUrl: kept.forwarded });
    message(RAVI, chat, { mediaUrl: kept.forwarded, isForwarded: true });
    kept.reposted = file();
    const reposted = post(ME, { media: [image(kept.reposted)] });
    story(RAVI, { mediaUrl: kept.reposted, sharedPost: { postId: reposted._id, authorId: ME }, isArchived: true });
    kept.sound = file('sounds', 'm4a');
    const sound = id(60);
    db.Sound.add({ _id: sound, source: 'original', title: 'Original audio', artist: '@asha', audioUrl: kept.sound, coverUrl: still(mine.vibe), ownerId: ME, sourcePostId: id(61) });
    const music = { soundId: sound, source: 'original', title: 'Original audio', artist: '@asha', audioUrl: kept.sound, coverUrl: still(mine.vibe) };
    kept.ravisPost = file();
    const ravisPost = post(RAVI, { media: [image(kept.ravisPost)], music });
    kept.sold = file();
    post(ME, { media: [image(kept.sold)] });
    order({ productDetails: { price: 100, images: [kept.sold] } });
    kept.packing = file('videos', 'mp4');
    message(ME, chat, { mediaUrl: kept.packing });
    order({ shippingInfo: { packingVideoUrl: kept.packing } });
    kept.reported = file('images');
    message(ME, chat, { mediaUrl: kept.reported });
    db.Report.add({ reporterId: RAVI, reportedUserId: ME, reason: 'harassment', attachedMessages: [{ mediaUrl: kept.reported }] });
    kept.groupPhoto = file('chat_images');
    db.Chat.add({ _id: id(42), participants: [ME, RAVI], chatType: 'group', createdBy: ME, groupName: 'Family', groupImage: kept.groupPhoto });

    // ── Not theirs, but they put the link in: that must not delete it ──
    kept.ravisFace = file('profiles');
    db.User.rows[1].profileImageUrl = kept.ravisFace;
    kept.ravisDocument = file('documents', 'pdf');
    db.Business.add({ userId: RAVI, businessName: 'Ravi', documents: [{ documentType: 'gst_certificate', documentUrl: kept.ravisDocument }] });
    kept.song = file('sounds', 'mp3');
    db.Sound.add({ source: 'library', title: 'Song', audioUrl: kept.song });
    kept.ravisVibe = video();
    post(RAVI, { postType: 'reel', media: [{ type: 'video', url: kept.ravisVibe }] });
    post(ME, {
        contentType: 'product',
        music: { audioUrl: kept.song },
        customization: { product: { images: [kept.ravisFace, kept.ravisDocument, kept.song, `${kept.ravisVibe}?x=1`, `${CDN}/posts/`, `${CDN}/`, `${CDN}/posts/../documents/`, `https://elsewhere.test/${nameOf(kept.song)}`] } },
    });
    message(ME, chat, { message: `look: ${kept.ravisDocument} and ${CDN}/documents/` });

    assert.equal(storage.size, Object.keys(mine).length + Object.keys(kept).length);
    // Each picture has its version for older phones, which no row knows about.
    for (const url of picturesIn({ ...mine, ...kept })) storage.add(nameOf(twinOf(url)));
    assert.ok(picturesIn(mine).length >= 15 && picturesIn(kept).length >= 6);
    const out = await deleteMe();
    assert.equal(out.status, 200, out.error?.message);
    assert.deepEqual(asked, [], 'nobody waits for the storage');
    assert.equal(db.User.rows.length, 1);
    // Nobody can go on with the deleted account.
    assert.ok(redis.deleted.includes(`auth:user:${ME}`));

    await workFor(6 * 60 * MINUTE);
    assert.deepEqual(Object.keys(mine).filter((what) => exists(mine[what])), []);
    assert.deepEqual(Object.keys(kept).filter((what) => !exists(kept[what])), []);
    assert.deepEqual(picturesIn(mine).filter((url) => exists(twinOf(url))), []);
    assert.deepEqual(picturesIn(kept).filter((url) => !exists(twinOf(url))), []);
    // Every request was for one file, never for a folder.
    for (const url of asked) assert.match(url, /^https:\/\/(storage\.test\/zone\/[\w-]+\/1790000000000-[\w-]{36}(\.compat)?\.\w+|video\.bunnycdn\.com\/library\/lib\/videos\/[\w-]{36})$/);

    // Ravi still has the sound, but no longer the name and the picture.
    const { artist, coverUrl, audioUrl } = db.Post.one({ _id: ravisPost._id }).music;
    assert.deepEqual([artist, coverUrl, audioUrl], ['', '', kept.sound]);
    const { status, artist: name, ownerId } = db.Sound.one({ _id: sound });
    assert.deepEqual([status, name, ownerId], ['removed', '', undefined]);
    assert.equal(db.Sound.rows.length, 2);
});

test('every place that can link to a file is respected', async () => {
    const put = (row, path, value) => {
        const [first, ...rest] = path.split('.');
        if (!rest.length) row[first] = /(images|blob|evidence)/i.test(first) ? [value] : value;
        else row[first] = put(row[first] || {}, rest.join('.'), value);
        return row;
    };
    const chat = id(40);
    db.Chat.add({ _id: chat, participants: [ME, RAVI], createdBy: ME });
    const uses = [];
    for (const { model, fields, borrowed = [], needs = {} } of LINKS) {
        for (const field of [...fields, ...borrowed]) {
            const url = file();
            message(ME, chat, { mediaUrl: url });
            const n = uses.length;
            const row = put({ _id: id(5000 + n), userId: id(6000 + n), email: `${n}`, username: `${n}`, linkId: `${n}`, orderNumber: `${n}`, originalId: id(7000 + n) }, field, `${url}?width=300`);
            if (needs.status) row.status = needs.status.$in?.[1] ?? needs.status;
            db[model.modelName].raw(row);
            uses.push([`${model.modelName} ${field}`, url]);
        }
    }
    assert.ok(uses.length > 35, `${uses.length}`);
    await deleteMe();
    const done = await workFor(2 * 60 * MINUTE);
    assert.deepEqual(uses.filter(([, url]) => !exists(url)).map(([place]) => place), []);
    assert.equal(done.stillUsed, uses.length);
    assert.deepEqual(asked, []);
});

test('the picture of a post they reposted is not on the list at all', async () => {
    const url = file();
    const his = post(RAVI, { media: [image(url)] });
    const repost = { mediaUrl: url, sharedPost: { postId: his._id, authorId: RAVI } };
    story(ME, repost);
    db.BinItem.add({ userId: ME, kind: 'story', originalId: id(33), deletedAt: new Date(), purgeAfter: new Date(Date.now() + DAY), doc: { _id: id(33), ...repost } });
    assert.equal((await deleteMe()).status, 200);
    assert.equal(db.FileRemoval.rows.length, 0);
});

test('a picture from before the conversion of July 2026 goes with its first version', async () => {
    const [old, now] = [`posts/1760000000000-${uuid()}`, `posts/1790000000000-${uuid()}`];
    for (const name of [`${old}.avif`, `${old}.png`, `${old}.compat.webp`, `${now}.avif`, `${now}.compat.webp`]) storage.add(name);
    post(ME, { media: [image(`${CDN}/${old}.avif`), image(`${CDN}/${now}.avif`)] });
    await deleteMe();
    assert.deepEqual(await workFor(60 * MINUTE), { removed: 2, stillUsed: 0, failed: 0 });
    assert.equal(storage.size, 0);
    // The picture, its version for older phones, and four endings the first one may have had.
    assert.equal(asked.filter((url) => url.includes(now)).length, 2);
    assert.equal(asked.filter((url) => url.includes(old)).length, 6);
});

test('a file whose name had no usual ending goes as well', async () => {
    // What a phone or a person calls a file is stored behind its last dot, or as a whole.
    mock.method(axios, 'put', async (url) => { storage.add(url.replace('https://storage.test/zone/', '')); return { status: 201 }; });
    const documents = [];
    for (const name of ['Aadhaar card', 'image:1000023', 'आधार', 'scan.pdf (1)', 'licence.pdf', 'printer.compat']) {
        const { secure_url: documentUrl } = await uploadBufferToBunny(Buffer.from('%PDF-1.4 x'), 'documents', name);
        documents.push({ documentType: 'gst_certificate', documentName: name, documentUrl });
    }
    db.Business.add({ userId: ME, businessName: 'Asha Sarees', documents });
    assert.equal(storage.size, 6);
    await deleteMe();
    await workFor(2 * 60 * MINUTE);
    assert.deepEqual([...storage], []);
});

test('a use under an old address of the same storage counts', async () => {
    const url = file();
    post(ME, { media: [image(url)] });
    order({ productDetails: { price: 1, images: [url.replace(CDN, 'https://old-cdn.test')] } });
    await deleteMe();
    await workFor(2 * 60 * MINUTE);
    assert.ok(exists(url));
});

test('a new field for a file has to be added to the list', () => {
    const NAME = /(url|urls|images?|photo|picture|avatar|logo|video|screenshot|evidence|qrcode|proof|media)$/i;
    const NOT_IN_THE_LIST = {
        'links to other sites, or to pages': [
            'AdCampaign cta.url', 'AdCampaign cta.playStoreUrl', 'AdCampaign cta.appStoreUrl', 'Business contact.socialMedia.url', 'Event eventUrl',
            'Message gif.url', 'Message gif.mp4Url', 'Message gif.previewUrl', 'Message linkPreview.url', 'Message linkPreview.image', 'Message checkoutDetails.paymentUrl',
            'PaymentLink paymentUrl', 'PaymentLink shortUrl', 'Post customization.business.contact.socialMedia.url', 'Reel music.url', 'Sound licence.url',
        ],
        'previews of something that has its own row': [
            'BinItem preview.thumbnailUrl', 'Chat productContext.productImage', 'Message productReference.productImage', 'Message productReference.productVideos.url',
            'Message productReference.productVideos.thumbnailUrl', 'Message storyReference.mediaUrl', 'Message sharedPost.authorProfileImageUrl', 'Message sharedPost.thumbnailUrl',
            'Message checkoutDetails.productImages', 'Message checkoutDetails.sellerAvatar', 'Post music.coverUrl', 'Story music.coverUrl', 'Story sharedPost.authorProfileImageUrl',
        ],
        'nothing writes them, or not about an account': ['Admin profileImageUrl', 'Advertisement mediaUrl', 'Badge iconUrl', 'Event media', 'FileRemoval url'],
    };
    const known = new Set([
        ...Object.values(NOT_IN_THE_LIST).flat(),
        ...LINKS.flatMap(({ model, fields, borrowed = [] }) => [...fields, ...borrowed].map((field) => `${model.modelName} ${field}`)),
    ]);
    const fieldsOf = (schema, prefix = '') => {
        const found = [];
        schema.eachPath((path, type) => {
            if (type.schema) found.push(...fieldsOf(type.schema, `${prefix}${path}.`));
            else if ((type.instance === 'String' || type.caster?.instance === 'String') && NAME.test(path)) found.push(prefix + path);
        });
        return found;
    };
    const missing = Object.values(mongoose.models)
        .flatMap((model) => fieldsOf(model.schema).map((field) => `${model.modelName} ${field}`))
        .filter((field) => !known.has(field));
    assert.deepEqual(missing, []);
});

test('only links to one file of ours are links to a file', () => {
    const name = '1790000000000-0a1b2c3d-0000-4000-8000-000000000001';
    const guid = '0a1b2c3d-0000-4000-8000-000000000002';
    const found = (value) => Object.fromEntries(storedFilesIn(value));
    assert.deepEqual(found(`${CDN}/posts/${name}.avif?width=300&height=300`), { [name]: `${CDN}/posts/${name}.avif` });
    assert.deepEqual(found({ a: [{ b: `see ${CDN}/chat_files/${name}.pdf, ok?` }] }), { [name]: `${CDN}/chat_files/${name}.pdf` });
    assert.deepEqual(found([`https://${STREAM}/${guid}/play_480p.mp4`, `https://${STREAM}/${guid}/thumbnail.jpg`]), { [guid]: `https://${STREAM}/${guid}` });
    for (const link of [`${CDN}/`, `${CDN}/posts`, `${CDN}/posts/`, `${CDN}/posts/logo.png`, `${CDN}/posts/../${name}.avif`, `${CDN}/${name}.avif`, `https://${STREAM}/`,
        `https://${STREAM}/index.html`, `https://cdnXtest/posts/${name}.avif`, `https://evil.test/${CDN.slice(8)}/posts/${name}.avif`, null, undefined, 5, {}]) {
        assert.deepEqual(found(link), {}, String(link));
    }
});

// ── Rows ────────────────────────────────────────────────────────────────────

test('nothing personal is left in the newer collections; orders and payments stay', async () => {
    const mine = {
        UserDevice: { userId: ME, token: 't', platform: 'ios' }, E2eeDevice: { userId: ME, deviceId: 'd', encPublicKey: 'a', signPublicKey: 'b' }, E2eeBackup: { userId: ME, ciphertext: 'c' },
        SaveCollection: { userId: ME, name: 'Ideas', nameKey: 'ideas' }, SavedSound: { userId: ME, soundId: id(9) }, NotInterested: { userId: ME, postId: id(8) },
        EnhanceUsage: { userId: ME, month: '2026-12' }, BusinessViewDaily: { businessUserId: ME, day: '2026-12-24' }, PostBoost: { userId: ME, postId: id(7), plan: 'corporate', startsAt: new Date(), endsAt: new Date() },
    };
    for (const [name, fields] of Object.entries(mine)) db[name].add(fields);
    db.ProfileVisit.add({ visitorId: ME, profileUserId: RAVI });
    db.ProfileVisit.add({ visitorId: RAVI, profileUserId: ME });
    db.StoryComment.add({ storyId: id(70), storyOwnerId: RAVI, userId: ME, content: 'Nice' });
    db.StoryComment.add({ storyId: id(71), storyOwnerId: ME, userId: RAVI, content: 'Nice' });
    db.StickerResponse.add({ storyId: id(70), storyOwnerId: RAVI, stickerId: 's', stickerType: 'question', userId: ME, text: 'Hi' });
    db.StickerResponse.add({ storyId: id(71), storyOwnerId: ME, stickerId: 's', stickerType: 'question', userId: RAVI, text: 'Hi' });

    // What stays.
    db.UserDevice.add({ userId: RAVI, token: 'r', platform: 'android' });
    order({ shippingAddress: { fullName: 'Ravi', city: 'Pune' } });
    db.PlatformPurchase.add({ userId: ME, kind: 'plus', amount: 100, total: 118, provider: 'cashfree', status: 'paid', invoiceNumber: 'FN-1' });
    db.EscrowWallet.add({ sellerId: ME, buyerId: RAVI });
    db.PaymentLink.add({ linkId: 'l1', sellerId: ME, amount: 10, productDetails: { name: 'Saree', price: 10 } });
    db.PaymentLink.add({ linkId: 'l2', sellerId: ME, amount: 10, productDetails: { name: 'Saree', price: 10 }, status: 'paid' });
    db.PaidListing.add({ userId: ME, postId: id(7), days: 30, amount: 1, total: 1, status: 'active' });
    db.AcceptanceLog.add({ userId: ME, docType: 'terms', version: '1', ipAddress: '10.0.0.1', userAgent: 'x' });

    assert.equal((await deleteMe()).status, 200);
    for (const name of [...Object.keys(mine), 'ProfileVisit', 'StoryComment', 'StickerResponse']) {
        // Of the phones Ravi's is left; everything else was about this account.
        assert.equal(db[name].rows.length, name === 'UserDevice' ? 1 : 0, name);
    }
    assert.deepEqual([db.Order, db.PlatformPurchase, db.EscrowWallet].map((store) => store.rows.length), [1, 1, 1]);
    assert.equal(db.Order.rows[0].shippingAddress.fullName, 'Ravi');
    // Nobody can pay a seller who is gone.
    assert.deepEqual(db.PaymentLink.rows.map((row) => row.status), ['cancelled', 'paid']);
    assert.equal(db.PaidListing.rows[0].status, 'cancelled');
    const { version, ipAddress, userAgent } = db.AcceptanceLog.rows[0];
    assert.deepEqual([version, ipAddress, userAgent], ['1', null, null]);
});

test('with a wrong password nothing happens', async () => {
    const url = file();
    post(ME, { media: [image(url)] });
    assert.equal((await deleteMe('wrong')).status, 401);
    assert.deepEqual([db.User.rows.length, db.Post.rows.length, db.FileRemoval.rows.length], [2, 1, 0]);
});

test('when the links cannot be written down, the account is not deleted', async () => {
    post(ME, { media: [image(file())] });
    db.FileRemoval.fail = () => true;
    assert.ok((await deleteMe()).error);
    assert.deepEqual([db.User.rows.length, db.Post.rows.length], [2, 1]);

    db.FileRemoval.fail = null;
    assert.equal((await deleteMe()).status, 200);
    assert.deepEqual([db.User.rows.length, db.Post.rows.length], [1, 0]);
});

test('rows that could not be deleted keep their files', async () => {
    const url = file();
    post(ME, { media: [image(url)] });
    db.Post.fail = (operation) => operation === 'deleteMany';
    assert.equal((await deleteMe()).status, 200);
    db.Post.fail = null;
    await workFor(2 * 60 * MINUTE);
    assert.ok(exists(url));
});

// ── The queue ───────────────────────────────────────────────────────────────

test('a large account: the answer is quick, and every file goes', async () => {
    const chat = id(40);
    db.Chat.add({ _id: chat, participants: [ME, RAVI], createdBy: ME });
    for (let i = 0; i < 500; i += 1) db.Post.raw({ _id: id(10_000 + i), userId: ME, media: [image(file()), image(file())] });
    for (let i = 0; i < 2000; i += 1) db.Message.raw({ _id: id(20_000 + i), chatId: chat, sender: ME, message: 'hello', ...(i % 4 ? {} : { mediaUrl: file('images') }) });
    for (let i = 0; i < 200; i += 1) db.Message.raw({ _id: id(30_000 + i), chatId: chat, sender: RAVI, message: 'hello', mediaUrl: file('images') });
    assert.equal(storage.size, 1700);

    const out = await deleteMe();
    assert.equal(out.status, 200);
    assert.equal(out.body.data.mediaCleanup.queued, 1500);
    assert.deepEqual(asked, []);
    const calls = Object.values(db).reduce((sum, store) => sum + store.calls.length, 0);
    assert.ok(calls < 150, `${calls} questions to the database, not one per file`);

    // At most 500 in one run, so one account does not keep the storage busy for long.
    mock.timers.tick(11 * MINUTE);
    assert.deepEqual(await removeDueFiles({ send }), { removed: 500, stillUsed: 0, failed: 0 });
    const rest = await workFor(3 * 60 * MINUTE);
    assert.deepEqual(rest, { removed: 1000, stillUsed: 0, failed: 0 });
    assert.equal(storage.size, 200);
    assert.equal(db.FileRemoval.rows.length, 0);
});

test('the storage does not answer: the account is gone, the files follow when it is back', async () => {
    down = true;
    for (let i = 0; i < 30; i += 1) post(ME, { media: [image(file())] });
    assert.equal((await deleteMe()).status, 200);
    assert.equal(db.User.rows.length, 1);

    // It stops after a few, instead of trying all of them.
    mock.timers.tick(11 * MINUTE);
    assert.deepEqual(await removeDueFiles({ send }), { removed: 0, stillUsed: 0, failed: 5 });
    assert.equal(asked.length, 5);
    assert.equal(db.FileRemoval.rows.length, 30);
    assert.match(db.FileRemoval.one({ failures: 1 }).lastError, /503/);

    down = false;
    const done = await workFor(4 * 60 * MINUTE);
    assert.deepEqual(done, { removed: 30, stillUsed: 0, failed: 0 });
    assert.equal(storage.size, 0);
    assert.equal(db.FileRemoval.rows.length, 0);
});

test('it goes on trying, once a day in the end, and tells the admin once a week', async () => {
    down = true;
    for (let i = 0; i < 3; i += 1) post(ME, { media: [image(file())] });
    await deleteMe();
    const mails = [];
    const options = { send: async (mail) => { mails.push(mail); return { success: true }; } };
    await workFor(2 * DAY, options);
    assert.equal(mails.length, 0);
    await workFor(4 * DAY, options);
    assert.equal(mails.length, 1);
    assert.deepEqual(mails[0].details, [['Files waiting', '3'], ['Last answer', 'Failed to delete from Bunny.net: Request failed with status code 503']]);
    assert.doesNotMatch(JSON.stringify(mails[0]), /cdn\.test|asha/);
    await workFor(8 * DAY, options);
    assert.equal(mails.length, 2);
    const before = asked.length;
    await workFor(10 * DAY, options);
    assert.equal(asked.length - before, 30, 'three files, once a day');

    down = false;
    await workFor(2 * DAY, options);
    assert.equal(storage.size, 0);
});

test('what somebody still uses is looked at again, and goes when they are done with it', async () => {
    const url = file();
    const mine = post(ME, { media: [image(url)] });
    const repost = story(RAVI, { mediaUrl: url, sharedPost: { postId: mine._id, authorId: ME } });
    await deleteMe();
    await workFor(2 * DAY);
    assert.ok(exists(url));

    // The story ran out; the job that removes stories leaves the file of a repost alone.
    db.Story.rows.splice(db.Story.rows.indexOf(db.Story.one({ _id: repost._id })), 1);
    await workFor(7 * DAY);
    assert.equal(exists(url), false);
});

test('what somebody uses for good is left to them after three months', async () => {
    const url = file('images');
    const chat = id(40);
    db.Chat.add({ _id: chat, participants: [ME, RAVI], createdBy: ME });
    message(ME, chat, { mediaUrl: url });
    message(RAVI, chat, { mediaUrl: url, isForwarded: true });
    await deleteMe();
    const done = await workFor(100 * DAY);
    assert.deepEqual(done, { removed: 0, stillUsed: 13, failed: 0 });
    assert.equal(db.FileRemoval.rows.length, 0);
    assert.ok(exists(url));
});

test('two servers at once, and one that is stopped half way', async () => {
    for (let i = 0; i < 120; i += 1) post(ME, { media: [image(file())] });
    await deleteMe();
    mock.timers.tick(11 * MINUTE);
    const both = await Promise.all([removeDueFiles({ send }), removeDueFiles({ send })]);
    assert.equal(both[0].removed + both[1].removed, 120);
    assert.equal(asked.length, 240, 'each picture and its version for older phones');
    assert.equal(new Set(asked).size, 240, 'no file is asked for twice');

    // Stopped after it took the file, before it removed it.
    const url = file();
    db.FileRemoval.add({ url, nextAttemptAt: new Date() });
    db.FileRemoval.fail = (operation) => operation === 'updateOne';
    await assert.rejects(removeDueFiles({ remove: async () => { throw new Error('stopped'); }, send }));
    db.FileRemoval.fail = null;
    assert.deepEqual(await removeDueFiles({ send }), { removed: 0, stillUsed: 0, failed: 0 });
    mock.timers.tick(61 * MINUTE);
    assert.deepEqual(await removeDueFiles({ send }), { removed: 1, stillUsed: 0, failed: 0 });
});

test('when nobody can tell whether a file is still used, it stays, and that counts as a failure', async () => {
    const url = file();
    db.FileRemoval.add({ url, nextAttemptAt: new Date() });
    db.Order.fail = () => true;
    assert.deepEqual(await removeDueFiles({ send }), { removed: 0, stillUsed: 0, failed: 1 });
    assert.deepEqual(asked, []);
    assert.match(db.FileRemoval.rows[0].lastError, /Order\.find/);
    db.Order.fail = null;
    mock.timers.tick(61 * MINUTE);
    assert.deepEqual(await removeDueFiles({ send }), { removed: 1, stillUsed: 0, failed: 0 });
});

test('a link that is no longer one of our storage is never sent to it', async () => {
    db.FileRemoval.add({ url: 'https://old-cdn.test/posts/1790000000000-0a1b2c3d-0000-4000-8000-000000000001.avif', nextAttemptAt: new Date() });
    db.FileRemoval.add({ url: `${CDN}/posts/`, nextAttemptAt: new Date() });
    assert.deepEqual(await removeDueFiles({ send }), { removed: 0, stillUsed: 0, failed: 2 });
    assert.deepEqual(asked, []);
});

test('an admin can stop it, and nothing is lost', async () => {
    const url = file();
    post(ME, { media: [image(url)] });
    await deleteMe();
    db.Setting.add({ key: 'ACCOUNT_FILE_REMOVAL_ENABLED', value: false });
    clearSettingCache();
    assert.deepEqual(await workFor(2 * DAY), { removed: 0, stillUsed: 0, failed: 0 });
    assert.ok(exists(url));

    db.Setting.rows.length = 0;
    clearSettingCache();
    assert.deepEqual(await workFor(2 * 60 * MINUTE), { removed: 1, stillUsed: 0, failed: 0 });
    assert.equal(exists(url), false);
});
