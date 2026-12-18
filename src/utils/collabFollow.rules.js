/**
 * Follow state of a collab post's co-authors, for the viewer (client,
 * 18 Dec 2026).
 *
 * A collab post now lists every account on a line of its own, each with its
 * own Follow button. The author's button is seeded from the post's
 * isFollowing / isFollowRequested; this gives each co-author the same two
 * flags, so their buttons read "Following" / "Requested" straight away
 * instead of inviting a follow the server would refuse.
 *
 * Pure: the caller passes the viewer's following and pending-request id sets
 * (getFollowingIdSet / getPendingFollowRequestIdSet), which the feeds already
 * hold. Co-authors are the small user objects attachCollaborators() puts on
 * the post; anything else in the list is left alone.
 *
 * @param {Array<object>} posts posts whose `collaborators` were attached
 * @param {Set<string>} followingIds ids the viewer follows
 * @param {Set<string>} requestedIds ids with a pending follow request from the viewer
 * @returns {Array<object>} the same posts
 */
export const markCollaboratorFollowState = (posts, followingIds, requestedIds) => {
    if (!Array.isArray(posts)) return posts;
    const following = followingIds instanceof Set ? followingIds : new Set();
    const requested = requestedIds instanceof Set ? requestedIds : new Set();
    for (const post of posts) {
        const collaborators = Array.isArray(post?.collaborators) ? post.collaborators : [];
        for (const collaborator of collaborators) {
            if (!collaborator || typeof collaborator !== 'object' || !collaborator._id) continue;
            const id = String(collaborator._id);
            collaborator.isFollowing = following.has(id);
            collaborator.isFollowRequested = !collaborator.isFollowing && requested.has(id);
        }
    }
    return posts;
};
