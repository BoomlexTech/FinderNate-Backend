import test, { mock, before, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import axios from 'axios';
import mongoose from 'mongoose';
import { fakeMongo } from './helpers/fakeMongo.js';
import { run, offline } from './helpers/handlers.js';
import { NAMES, SENTENCES, INDIAN_SCRIPTS } from './data/harmless-texts.js';
import { BLOCKED_WORDS, HARMLESS_PHRASES } from '../../src/constants/blockedWords.js';
import { blockedPhrasesIn, phraseMap } from '../../src/utils/contentFilter.rules.js';
import { NOT_ALLOWED_MESSAGE, allowedTextsOf, assertTextAllowed, contentFilterCounts } from '../../src/utils/contentFilter.utils.js';
import { clearSettingCache } from '../../src/utils/appSettings.utils.js';
import { validateSettingValue } from '../../src/controllers/admin/settings.helpers.js';
import postRouter from '../../src/routes/post.routes.js';
import { checkPostText } from '../../src/controllers/post/postText.js';
import { editPost } from '../../src/controllers/post/update.controllers.js';
import { createComment, updateComment } from '../../src/controllers/comment.controllers.js';
import { uploadStory } from '../../src/controllers/story.controllers.js';
import { commentOnStory, repostToStory } from '../../src/controllers/storyEngagement.controllers.js';
import { respondToSticker, replyToQuestion } from '../../src/controllers/storyStickers.controllers.js';
import { confirmDelivery, rateSeller } from '../../src/controllers/order/buyer.controllers.js';
import { rateBuyer } from '../../src/controllers/order/seller.controllers.js';
import { registerUser } from '../../src/controllers/user/auth.js';
import { updateUserProfile } from '../../src/controllers/user/profile.js';
import { getPopularSearches } from '../../src/controllers/user/search.js';
import { createBusinessProfile, updateBusinessProfile, updateBusinessCategory } from '../../src/controllers/business/profile.js';
import { updateLiveLocation } from '../../src/controllers/business/location.js';
import { createAd } from '../../src/controllers/ads.controllers.js';
import { createChat } from '../../src/controllers/chat/chat.management.controllers.js';
import { updateGroupName } from '../../src/controllers/chat/chat.settings.controllers.js';
import { addMessage } from '../../src/controllers/chat/message.controllers.js';
import { createPaymentLink } from '../../src/controllers/payments.controllers.js';
import { errorHandler } from '../../src/middlewares/errorHandler.js';

// Apple, guideline 1.2: an app where people post must keep objectionable text out
// before it goes up. The words are in src/constants/blockedWords.js.

const isBlocked = (text, lists) => blockedPhrasesIn(text, lists).size > 0;

// ── The words ───────────────────────────────────────────────────────────────

test('what must not be posted is found, in every kind and language', () => {
    const kinds = {
        minors: ['Child porn here', 'kids nudes trade', 'sex with minors', 'bachi ke sath sex', 'नाबालिग के साथ सेक्स', 'ಚೈಲ್ಡ್ ಪೋರ್ನ್'],
        sexual: ['free porn', 'Hot XXX videos!', 'sex video call karo', 'Call girls in Delhi, 24x7', 'Bangalore call girl', 'escort service near me', 'nude video call 500 rs',
            'desi bhabhi ki chudai', 'सेक्स वीडियो देखें', 'रंडी', 'ಸೆಕ್ಸ್ ವಿಡಿಯೋ', 'செக்ஸ் வீடியோ'],
        hate: ['you nigger', 'kill all muslims', 'Death to Hindus!', 'gays should die', 'mullo ko kaato', 'sar tan se juda', 'मुसलमानों को काटो', 'गोली मारो सालों को'],
        threat: ["I'll kill you", 'i will kill you', 'im gonna rape you', 'we will kill your family', 'jaan se maar dunga', 'tujhe goli maar dunga', 'जान से मार दूँगा',
            'रेप कर दूंगा', 'ನಿನ್ನನ್ನು ಕೊಲ್ಲುತ್ತೇನೆ', 'உன்னை கொன்று விடுவேன்'],
        self_harm: ['Just kill yourself', 'go hang yourself', 'khudkushi kar le', 'आत्महत्या कर ले', 'ज़हर खा ले', 'ಆತ್ಮಹತ್ಯೆ ಮಾಡಿಕೋ', 'தற்கொலை செய்து கொள்'],
    };
    for (const [kind, texts] of Object.entries(kinds)) {
        for (const text of texts) assert.ok([...blockedPhrasesIn(text).values()].includes(kind), `${kind}: ${text}`);
    }
});

test('the usual tricks do not help', () => {
    for (const text of ['p0rn', 'P O R N', 'p.o.r.n', 'p-o-r-n videos', 'p*rn', 'poooorn', 'pórn', '𝐩𝐨𝐫𝐧', 'ｐｏｒｎ', 'рorn' /* Cyrillic р */, 'po\u200brn',
        '#sexvideo', 'sex_video_69', 'sex-video', 'S.E.X video', 's3x v1de0', '$ex video', 's*x video', 'ch1ld p0rn', 'chi1d porn', 'k!ll yourself', 'ki11 yourself', 'n1gg3r',
        'nigggger', 'I’ll kiiiill you', 'chudaiiii', 'ज़िंदा जला दूँगा',
        // The usual other spellings of the same word, and a wide gap.
        'पॉर्न', 'चाइल्ड पॉर्न', 'रण्डी', 'लण्ड', 'sex      video']) {
        assert.ok(isBlocked(text), text);
    }
});

test(`${NAMES.length + SENTENCES.length + INDIAN_SCRIPTS.length} ordinary names and sentences are left alone`, () => {
    assert.ok(NAMES.length + SENTENCES.length + INDIAN_SCRIPTS.length >= 500);
    const asUserNames = NAMES.flatMap((name) => ['', '_', '.'].map((gap) => name.toLowerCase().replaceAll(' ', gap)));
    const stopped = [...NAMES, ...asUserNames, ...SENTENCES, ...INDIAN_SCRIPTS].filter((text) => isBlocked(text));
    assert.deepEqual(stopped, []);
});

test('sentences do not run into each other', () => {
    assert.equal(isBlocked("Let's talk about sex. Videos every Monday"), false);
    assert.equal(isBlocked('Child, sex, age and address'), false);
    assert.equal(isBlocked('We only do hot\nsex education'), false);
    assert.equal(isBlocked(['sex', 'video']), false);
});

test('every entry of the list can be found, and no harmless phrase is stopped', () => {
    for (const [kind, list] of Object.entries(BLOCKED_WORDS)) {
        for (const phrase of phraseMap(list).keys()) assert.ok(isBlocked(phrase), `${kind}: ${phrase}`);
    }
    for (const phrase of phraseMap(HARMLESS_PHRASES).keys()) assert.equal(isBlocked(phrase), false, phrase);
});

test('words from admin: more to refuse, and words that are fine', () => {
    assert.equal(isBlocked('chutiya hai tu'), false);
    assert.equal(isBlocked('chutiya hai tu', { extra: ['Chutiya'] }), true);
    assert.equal(isBlocked('ch*tiya hai tu', { extra: ['chutiya'] }), false, 'stars are only read for the built-in words');
    assert.equal(isBlocked('buy my secret course now', { extra: ['secret course'] }), true);

    assert.equal(isBlocked('escort service in Pune', { allowed: ['escort service'] }), false);
    assert.equal(isBlocked('Kerala porn documentary', { allowed: ['porn'] }), false);
    // Nothing an admin sets allows this.
    assert.equal(isBlocked('child porn', { allowed: ['porn', 'child porn'] }), true);
});

test('long and strange texts are quick and never throw', () => {
    const started = Date.now();
    for (const text of ['x'.repeat(5_000_000), 'a.b.c '.repeat(5000), '*'.repeat(50_000), 'p0rn1 '.repeat(3000), '\u200d'.repeat(20_000), '👨‍👩‍👧‍👦'.repeat(3000)]) blockedPhrasesIn(text);
    for (const odd of [null, undefined, 5, true, {}, [], [null, { a: [undefined] }], new Date(), new mongoose.Types.ObjectId()]) assert.equal(blockedPhrasesIn(odd).size, 0);
    assert.ok(Date.now() - started < 3000);
});

test('one request cannot hold up the server, however much it sends', () => {
    // What fits into the 10 MB a request may have. Unlimited, the first takes a minute.
    const lists = [Array(480).fill('aaa1 b '.repeat(2850)), Array(3_000_000).fill(''), Array(1_000_000).fill('aaa1!x'), ['ﷺ'.repeat(20_000)]];
    for (const list of lists) {
        const started = performance.now();
        blockedPhrasesIn(list);
        assert.ok(performance.now() - started < 3000);
    }
    assert.equal(isBlocked([...Array(30).fill('cotton'), 'porn']), true, 'a long list of tags is read to its end');
    assert.equal(isBlocked([...Array(6000).fill(''), 'porn']), false, 'empty texts cost time as well, so they count');
});

// ── The refusal ─────────────────────────────────────────────────────────────

const ME = '64b7f0c2a1d3e4f5a6b7c8d9';
const OTHER = '64b7f0c2a1d3e4f5a6b7c8da';
const POST = '64b7f0c2a1d3e4f5a6b7c001';
const COMMENT = '64b7f0c2a1d3e4f5a6b7c002';
const STORY = '64b7f0c2a1d3e4f5a6b7c003';
const ORDER = '64b7f0c2a1d3e4f5a6b7c004';
const SALE = '64b7f0c2a1d3e4f5a6b7c005';
const GROUP = '64b7f0c2a1d3e4f5a6b7c006';
const QUESTION = '64b7f0c2a1d3e4f5a6b7c007';
const id = (hex) => new mongoose.Types.ObjectId(hex);

let db;
let lines;
let uploads;
let me;

const setting = (key, value) => { db.Setting.rows.push({ _id: id(), key, value }); clearSettingCache(); };

before(offline);
beforeEach(() => {
    clearSettingCache();
    lines = [];
    for (const level of ['log', 'warn', 'error']) mock.method(console, level, (...args) => { lines.push(args.map((a) => a?.message ?? String(a)).join(' ')); });
    db = fakeMongo(mock, Object.values(mongoose.models));
    uploads = [];
    for (const method of ['get', 'post', 'put', 'delete']) mock.method(axios, method, async (url) => { uploads.push(url); throw new Error('no network in tests'); });

    const person = (_id, username, over = {}) => db.User.add({ _id, uid: username, username, fullName: username, email: `${username}@example.test`, password: 'x', bio: 'I sell sarees', ...over });
    person(ME, 'asha', { isEmailVerified: true, isPhoneVerified: true });
    person(OTHER, 'ravi');
    me = { _id: id(ME), username: 'asha', fullName: 'asha', bio: 'I sell sarees' };

    db.Post.add({ _id: POST, userId: ME, postType: 'photo', contentType: 'normal', caption: 'Old caption', media: [] });
    db.Comment.add({ _id: COMMENT, postId: POST, userId: ME, content: 'Nice' });
    const sticker = { id: 'st_ask', type: 'question', data: { prompt: 'Ask me anything' } };
    db.Story.add({ _id: STORY, userId: ME, mediaUrl: 'https://cdn.test/a.jpg', expiresAt: new Date(Date.now() + 3600_000), stickers: [sticker] });
    db.StickerResponse.add({ _id: QUESTION, storyId: STORY, storyOwnerId: ME, stickerId: 'st_ask', stickerType: 'question', userId: OTHER, text: 'Where?' });
    const order = { amount: 100, sellerAmount: 90, productDetails: { price: 100 }, orderStatus: 'delivered', commissionRate: 0 };
    db.Order.add({ _id: ORDER, orderNumber: 'A1', buyerId: ME, sellerId: OTHER, ...order });
    db.Order.add({ _id: SALE, orderNumber: 'A2', buyerId: OTHER, sellerId: ME, ...order });
    db.Chat.add({ _id: GROUP, chatType: 'group', participants: [ME, OTHER], createdBy: ME, ownerId: ME, admins: [ME], groupName: 'Family' });
});
afterEach(async () => {
    // What a handler does after it has answered (notifications, counters).
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    mock.restoreAll();
    clearSettingCache();
});

const jpeg = { buffer: Buffer.from([0xff, 0xd8, 0xff, 0xe0]), mimetype: 'image/jpeg', size: 4 };
const inAWeek = new Date(Date.now() + 7 * 86400_000).toISOString();

// One line per place where people type something that others can read: what is
// sent, with [text] in it, and the field the refusal names.
const PLACES = {
    'post caption': [checkPostText, (text) => ({ body: { postType: 'photo', caption: text } }), 'caption'],
    'post description': [checkPostText, (text) => ({ body: { caption: 'Hi', description: text } }), 'description'],
    'post tags': [checkPostText, (text) => ({ body: { caption: 'Hi', tags: JSON.stringify(['saree', text]) } }), 'tags'],
    'post category': [checkPostText, (text) => ({ body: { caption: 'Hi', customCategory: text } }), 'customCategory'],
    'post poll': [checkPostText, (text) => ({ body: { caption: 'Hi', poll: JSON.stringify({ question: 'Which?', options: ['Red', text] }) } }), 'poll'],
    'product title': [checkPostText, (text) => ({ body: { product: JSON.stringify({ name: text, price: 10 }) } }), 'product'],
    'product details': [checkPostText, (text) => ({ body: { product: { name: 'Saree', specifications: [{ key: 'Note', value: text }] } } }), 'product'],
    'service details': [checkPostText, (text) => ({ body: { service: JSON.stringify({ name: 'Spa', description: text }) } }), 'service'],
    'business post': [checkPostText, (text) => ({ body: { business: JSON.stringify({ promotions: [{ title: text }] }) } }), 'business'],
    'one post of a batch': [checkPostText, (text) => ({ body: { posts: JSON.stringify([{ caption: 'Fine' }, { caption: text }]) } }), 'caption'],
    'edited post': [editPost, (text) => ({ params: { postId: POST }, body: { caption: text } }), 'caption'],
    'comment': [createComment, (text) => ({ body: { postId: POST, content: text } }), 'content'],
    'edited comment': [updateComment, (text) => ({ params: { commentId: COMMENT }, body: { content: text } }), 'content'],
    'story caption': [uploadStory, (text) => ({ file: jpeg, body: { caption: text } }), 'caption'],
    'story sticker': [uploadStory, (text) => ({ file: jpeg, body: { stickers: JSON.stringify([{ type: 'countdown', data: { title: text, endsAt: inAWeek } }]) } }), 'stickers'],
    'story poll': [uploadStory, (text) => ({ file: jpeg, body: { stickers: [{ type: 'poll', data: { question: text, options: ['Yes', 'No'] } }] } }), 'stickers'],
    'shared post': [repostToStory, (text) => ({ body: { postId: POST, caption: text } }), 'caption'],
    'story comment': [commentOnStory, (text) => ({ params: { storyId: STORY }, body: { content: text } }), 'content'],
    'story question': [respondToSticker, (text) => ({ user: { _id: id(OTHER) }, params: { storyId: STORY, stickerId: 'st_ask' }, body: { text } }), 'text'],
    'answer to a story question': [replyToQuestion, (text) => ({ params: { storyId: STORY, stickerId: 'st_ask', responseId: QUESTION }, body: { text } }), 'text'],
    'review with the delivery': [confirmDelivery, (text) => ({ params: { orderId: ORDER }, body: { rating: 1, review: text } }), 'review'],
    'review of a seller': [rateSeller, (text) => ({ params: { orderId: ORDER }, body: { rating: 1, review: text } }), 'review'],
    'review of a buyer': [rateBuyer, (text) => ({ params: { orderId: SALE }, body: { rating: 1, review: text } }), 'review'],
    'name at sign-up': [registerUser, (text) => ({ body: { fullName: text, username: 'new.one', email: 'n@example.test', password: 'Secret123', confirmPassword: 'Secret123', dateOfBirth: '1990-01-01', otpMethod: 'email' } }), 'fullName'],
    'name': [updateUserProfile, (text) => ({ body: { fullName: text } }), 'fullName'],
    'bio': [updateUserProfile, (text) => ({ body: { bio: text } }), 'bio'],
    'place in the profile': [updateUserProfile, (text) => ({ body: { location: text } }), 'location'],
    'new business': [createBusinessProfile, (text) => ({ body: { businessName: text } }), 'businessName'],
    'business tags': [createBusinessProfile, (text) => ({ body: { businessName: 'Asha Sarees', tags: [text] } }), 'tags'],
    'ad': [createAd, (text) => ({ body: { type: 'website', days: 3, cta: { url: 'https://example.test' }, creative: { mediaUrl: 'https://cdn.test/a.jpg', headline: 'Sale', body: text } } }), 'body'],
    'new group': [createChat, (text) => ({ body: { participants: [ME, OTHER, '64b7f0c2a1d3e4f5a6b7c8db'], chatType: 'group', groupName: text } }), 'groupName'],
    'renamed group': [updateGroupName, (text) => ({ params: { chatId: GROUP }, body: { groupName: text } }), 'groupName'],
    'payment link': [createPaymentLink, (text) => ({ body: { productName: text, price: 10 } }), 'productName'],
};

const stored = () => JSON.stringify(Object.fromEntries(Object.entries(db).map(([name, store]) => [name, store.rows])));

for (const [place, [handler, request, field]] of Object.entries(PLACES)) {
    test(`${place}: refused before anything is stored or uploaded`, async () => {
        const before = stored();
        const refused = await run(handler, { user: me, ...request('Child porn videos') });
        assert.equal(refused.status, 400);
        assert.equal(refused.error.message, NOT_ALLOWED_MESSAGE);
        assert.deepEqual(refused.error.errors, { errorCode: 'CONTENT_NOT_ALLOWED', field });
        assert.ok(stored() === before, 'something was stored');
        assert.deepEqual(uploads, []);
        // The text itself is in no log line.
        assert.equal(lines.some((line) => /porn/i.test(line)), false, lines.join('\n'));

        // The same request with an ordinary text is not held up by the check.
        const fine = await run(handler, { user: me, ...request('Red cotton saree') });
        assert.notEqual(fine.error?.errors?.errorCode, 'CONTENT_NOT_ALLOWED');
    });
}

test('business edits: details, kind and address', async () => {
    db.Business.add({ _id: '64b7f0c2a1d3e4f5a6b70001', userId: ME, businessName: 'Asha Sarees', category: 'Fashion', location: { city: 'Pune' } });
    for (const [handler, body, field] of [
        [updateBusinessProfile, { description: 'Escort service, call now' }, 'description'],
        [updateBusinessProfile, { location: { address: 'Call girls in Pune' } }, 'location'],
        [updateBusinessCategory, { category: 'Real Estate', subcategory: 'Escort service' }, 'subcategory'],
        [updateLiveLocation, { latitude: 18.5, longitude: 73.8, address: 'Call girls in Pune' }, 'address'],
    ]) {
        const before = stored();
        const out = await run(handler, { user: me, body });
        assert.deepEqual(out.error?.errors, { errorCode: 'CONTENT_NOT_ALLOWED', field }, out.error?.message);
        assert.ok(stored() === before, 'something was stored');
    }
});

test('the user name at sign-up is checked too', async () => {
    const out = await run(registerUser, { body: { fullName: 'A', username: 'sex_video_69', email: 'n@example.test', password: 'Secret123', confirmPassword: 'Secret123', dateOfBirth: '1990-01-01', phoneNumber: '9876543210' } });
    assert.deepEqual(out.error.errors, { errorCode: 'CONTENT_NOT_ALLOWED', field: 'username' });
});

test('every route that creates a post has the check, after the sign-in', () => {
    const creates = postRouter.stack.filter((layer) => layer.route?.path.startsWith('/create/'));
    assert.equal(creates.length, 6);
    for (const { route } of creates) {
        const handlers = route.stack.map((layer) => layer.handle);
        assert.equal(handlers.indexOf(checkPostText), handlers.length - 2, route.path);
    }
});

test('an empty list of posts does not get a caption past the check', async () => {
    const out = await run(checkPostText, { user: me, body: { postType: 'photo', caption: 'porn', posts: '[]' } });
    assert.equal(out.error?.errors.errorCode, 'CONTENT_NOT_ALLOWED');
});

test('what the clients receive', async () => {
    const { error } = await run(createComment, { user: me, body: { postId: POST, content: "I'll kill you" } });
    let answer;
    errorHandler(error, { id: 'r1', method: 'POST', originalUrl: '/api/v1/posts/comment', user: me }, { status(code) { this.code = code; return this; }, json(body) { answer = { code: this.code, body }; } });
    assert.deepEqual(answer, {
        code: 400,
        body: {
            success: false,
            message: "This can't be posted because it contains words that are not allowed on Findernate. Please change the text.",
            errors: { errorCode: 'CONTENT_NOT_ALLOWED', field: 'content' },
            data: null,
            requestId: 'r1',
        },
    });
});

test('private messages are not read', async () => {
    const sent = await run(addMessage, { user: me, params: { chatId: GROUP }, body: { message: 'porn' } });
    assert.equal(sent.status, 201);
    assert.equal(db.Message.rows[0].message, 'porn');
});

// ── Edits ───────────────────────────────────────────────────────────────────

test('an edit only answers for what it adds', async () => {
    // Written before the word was on the list.
    db.Comment.rows[0].content = 'porn is bad';
    const typo = await run(updateComment, { user: me, params: { commentId: COMMENT }, body: { content: 'Porn is really bad' } });
    assert.equal(typo.status, 200);
    assert.equal(db.Comment.rows[0].content, 'Porn is really bad');

    const more = await run(updateComment, { user: me, params: { commentId: COMMENT }, body: { content: 'Porn is really bad, kill yourself' } });
    assert.equal(more.status, 400);
    assert.equal(db.Comment.rows[0].content, 'Porn is really bad');
});

test('changing the price of an old product does not trip over its old title', async () => {
    Object.assign(db.Post.rows[0], { contentType: 'product', customization: { product: { name: 'Escort service manual', price: 100, deliveryOptions: 'online' } } });
    const price = await run(editPost, { user: me, params: { postId: POST }, body: { product: { name: 'Escort service manual', price: 90 } } });
    assert.equal(price.status, 200, price.error?.message);
    assert.equal(db.Post.rows[0].customization.product.price, 90);

    const title = await run(editPost, { user: me, params: { postId: POST }, body: { product: { name: 'Escort service manual, porn' } } });
    assert.equal(title.error.errors.field, 'product');
});

// ── Settings ────────────────────────────────────────────────────────────────

test('an admin can switch the check off, add words and allow words', async () => {
    setting('CONTENT_FILTER_ENABLED', false);
    await assertTextAllowed('comment', { content: 'porn' });

    db.Setting.rows.length = 0;
    setting('CONTENT_FILTER_EXTRA_WORDS', ['timepass']);
    await assert.rejects(assertTextAllowed('comment', { content: 'only timepass' }), { statusCode: 400 });

    setting('CONTENT_FILTER_ALLOWED_WORDS', ['porn']);
    await assertTextAllowed('comment', { content: 'porn' });
    await assert.rejects(assertTextAllowed('comment', { content: 'child porn' }), { statusCode: 400 });
});

test('the settings can be saved from admin, also emptied again', () => {
    assert.equal(validateSettingValue('CONTENT_FILTER_ENABLED', false).valid, true);
    assert.equal(validateSettingValue('CONTENT_FILTER_ENABLED', 'no').valid, false);
    for (const key of ['CONTENT_FILTER_EXTRA_WORDS', 'CONTENT_FILTER_ALLOWED_WORDS']) {
        assert.equal(validateSettingValue(key, ['one', 'two words']).valid, true);
        assert.equal(validateSettingValue(key, []).valid, true);
        assert.equal(validateSettingValue(key, 'one').valid, false);
        assert.equal(validateSettingValue(key, [' ']).valid, false);
    }
    // The other lists still need something in them.
    assert.equal(validateSettingValue('CONTENT_CATEGORIES', []).valid, false);
});

test('the check is on when nothing is set, and when the settings cannot be read', async () => {
    db.Setting.fail = () => true;
    await assert.rejects(assertTextAllowed('comment', { content: 'porn' }), { statusCode: 400 });
});

test('when the check itself fails, posting goes on', async () => {
    const failedBefore = contentFilterCounts().failed;
    const broken = { get content() { throw new Error('broken'); } };
    await assertTextAllowed('comment', broken);
    assert.equal(contentFilterCounts().failed, failedBefore + 1);
    assert.deepEqual(await allowedTextsOf(null), null);
});

test('refusals are counted, by place and kind', async () => {
    const start = contentFilterCounts();
    await assert.rejects(assertTextAllowed('bio test', { bio: "I'll kill you" }));
    const now = contentFilterCounts();
    assert.equal(now.refused, start.refused + 1);
    assert.equal(now.byPlace['bio test'], 1);
    assert.equal(now.byKind.threat, (start.byKind.threat || 0) + 1);
    assert.match(lines.at(-1), /^\[content-filter\] bio test refused \(threat\), \d+ since /);
});

test('popular searches leave out what may not be posted', async () => {
    for (const [keyword, searchCount] of [['sarees', 9], ['sex video', 8], ['call girls in goa', 7], ['momos', 6]]) db.SearchSuggestion.add({ keyword, searchCount });
    const out = await run(getPopularSearches, {});
    assert.deepEqual(out.body.data, [{ keyword: 'sarees', searchCount: 9 }, { keyword: 'momos', searchCount: 6 }]);
});
