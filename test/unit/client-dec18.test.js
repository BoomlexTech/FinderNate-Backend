import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { markCollaboratorFollowState } from '../../src/utils/collabFollow.rules.js';

// Client, 18 Dec 2026.

// ── Profile photo: the new photo did not show after an upload ───────────────

const profileSource = readFileSync(new URL('../../src/controllers/user/profile.js', import.meta.url), 'utf8');

const body = (name) => {
    const start = profileSource.indexOf(`const ${name} = asyncHandler(`);
    assert.ok(start >= 0, `${name} not found`);
    const end = profileSource.indexOf('\n});\n', start);
    return profileSource.slice(start, end);
};

test('the photo upload drops the cached profile, as the profile edit does', () => {
    // GET /users/profile serves an hour-long snapshot; the upload never
    // cleared it, so the old photo came back on every reload.
    assert.match(body('uploadProfileImage'), /await forgetCachedProfile\(userId, user, true\)/);
    assert.match(body('updateUserProfile'), /await forgetCachedProfile\(/);
});

test('forgetting a profile clears the auth cache, the profile snapshot and the liked-by names', () => {
    const start = profileSource.indexOf('const forgetCachedProfile = async');
    assert.ok(start >= 0);
    const fn = profileSource.slice(start, profileSource.indexOf('\n};\n', start));
    assert.match(fn, /invalidateAuthCache\(userId\)/);
    assert.match(fn, /UserCacheManager\.invalidateUserProfile\(String\(userId\)\)/);
    assert.match(fn, /updateUserInLikedByHashes\(userId,/);
});

// ── Collab posts: each co-author gets their own Follow button ──────────────

test('co-authors carry the viewer\'s follow state', () => {
    const posts = [
        { _id: 'p1', collaborators: [{ _id: 'a' }, { _id: 'b' }, { _id: 'c' }] },
        { _id: 'p2', collaborators: [] },
        { _id: 'p3' },
    ];
    markCollaboratorFollowState(posts, new Set(['a']), new Set(['b', 'a']));
    assert.deepEqual(posts[0].collaborators, [
        { _id: 'a', isFollowing: true, isFollowRequested: false },
        { _id: 'b', isFollowing: false, isFollowRequested: true },
        { _id: 'c', isFollowing: false, isFollowRequested: false },
    ]);
    assert.deepEqual(posts[1].collaborators, []);
    assert.equal(posts[2].collaborators, undefined);
});

test('cached flags are overwritten for the next viewer', () => {
    const posts = [{ collaborators: [{ _id: 'a', isFollowing: true, isFollowRequested: false }] }];
    markCollaboratorFollowState(posts, new Set(), new Set());
    assert.equal(posts[0].collaborators[0].isFollowing, false);
});

test('odd input is left alone', () => {
    assert.equal(markCollaboratorFollowState(null, new Set(), new Set()), null);
    const posts = [{ collaborators: [null, 'x', { username: 'no-id' }] }];
    markCollaboratorFollowState(posts, undefined, undefined);
    assert.deepEqual(posts[0].collaborators, [null, 'x', { username: 'no-id' }]);
});

test('the home feed marks co-authors on both the live and the cached path', () => {
    const feed = readFileSync(new URL('../../src/controllers/homeFeed.controllers.js', import.meta.url), 'utf8');
    assert.match(feed, /markCollaboratorFollowState\(cached\.data\.feed, followingSet, requestedSet\)/);
    assert.match(feed, /markCollaboratorFollowState\(feedData, followingSet, requestedSet\)/);
});
