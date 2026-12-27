import test, { mock, before, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { fakeMongo } from './helpers/fakeMongo.js';
import { run, offline } from './helpers/handlers.js';
import '../../src/models/business.models.js';
import { listExposed, setPrivacy } from '../../scripts/find-exposed-private-posts.js';

// A post its author called private is never shown to everybody.

const ME = '64b7f0c2a1d3e4f5a6b70001';
let db;
let create;
let update;
let postSettingsOf;
before(async () => {
    await offline();
    create = await import('../../src/controllers/post/create.controllers.js');
    update = await import('../../src/controllers/post/update.controllers.js');
    ({ postSettingsOf } = await import('../../src/controllers/post/helpers.js'));
});
beforeEach(() => {
    for (const level of ['log', 'warn', 'error']) mock.method(console, level, () => {});
    db = fakeMongo(mock, Object.values(mongoose.models));
    db.User.add({ _id: ME, uid: 'me', username: 'me', fullName: 'Me', email: 'me@example.test', password: 'x' });
});
afterEach(async () => {
    await new Promise((resolve) => { setTimeout(resolve, 50); });
    mock.restoreAll();
});
const me = { _id: new mongoose.Types.ObjectId(ME), privacy: 'public' };

test('either field saying private is enough', () => {
    const cases = [
        [{ visibility: 'private', privacy: 'public' }, 'public', 'private', true],
        [{ visibility: 'private' }, 'public', 'private', true],
        [{ privacy: 'private', visibility: 'public' }, 'public', 'private', true],
        [{ visibility: 'public', privacy: 'public' }, 'private', 'public', true],
        [{ visibility: 'public' }, 'private', 'private', false],
        [undefined, 'private', 'private', false],
        [null, undefined, 'public', false],
    ];
    for (const [sent, account, privacy, touched] of cases) {
        const got = postSettingsOf(sent, { privacy: account });
        assert.deepEqual([got.privacy, got.isPrivacyTouched], [privacy, touched], JSON.stringify(sent));
    }
    assert.equal(postSettingsOf({ allowLikes: false }, me).allowLikes, false);
});

test('a post sent the way the old website did is stored as private', async () => {
    const answer = await run(create.createTweetPost, {
        user: me, files: {}, body: { caption: 'only for me', settings: JSON.stringify({ visibility: 'private', privacy: 'public' }) },
    });
    assert.equal(answer.error, undefined);
    assert.equal(db.Post.rows[0].settings.privacy, 'private');
});

test('the script finds and repairs exactly those posts, and a change on purpose is not one of them', async () => {
    const row = (visibility, privacy) => db.Post.raw({ userId: me._id, contentType: 'normal', postType: 'photo', createdAt: new Date(), settings: { visibility, privacy } });
    const [bad, open, hidden, changed] = [row('private', 'public'), row('public', 'public'), row('private', 'private'), row('private', 'private')];
    const answer = await run(update.togglePostPrivacy, { user: me, params: { postId: String(changed._id) }, body: { privacy: 'public' } });
    const posts = mongoose.models.Post.collection;
    const found = await listExposed(posts);
    assert.deepEqual(found.map((post) => String(post._id)), [String(bad._id)], answer.error?.message);
    const privacy = () => [bad, open, hidden, changed].map((post) => db.Post.one({ _id: post._id }).settings.privacy);
    assert.equal(await setPrivacy(posts, found.map((post) => post._id), 'private'), 1);
    assert.deepEqual(privacy(), ['private', 'public', 'private', 'public']);
    assert.equal((await listExposed(posts)).length, 0);
    await setPrivacy(posts, found.map((post) => post._id), 'public');
    assert.deepEqual(privacy(), ['public', 'public', 'private', 'public']);
});
