import mongoose from "mongoose";
import Post from "../models/userPost.models.js";
import MediaEdit from "../models/mediaEdit.models.js";
import { settleEncodingEdit } from "../services/mediaRender.service.js";
import {
    STREAM_STATUS,
    applyStreamStatus,
    checkStreamVideo,
    encodingVideoOf,
} from "../services/streamEncoding.service.js";
import { ApiError } from "../utils/ApiError.js";
import { ApiResponse } from "../utils/ApiResponse.js";
import { asyncHandler } from "../utils/asyncHandler.js";
import { isStreamEnabled, streamGuidFromUrl } from "../utils/bunny.js";

/**
 * Bunny Stream encoding webhook.
 *
 * Upload returns a GUID and a playable-looking URL immediately, but the
 * renditions take roughly 10-30s for a short clip. Media is written with
 * `processing: true` and this clears it, so the feeds can show the thumbnail
 * rather than a player that fails.
 *
 * This is the fast path, not the only one: if Bunny never calls (no webhook
 * URL set on the library, or the call fails), the status endpoint below and
 * the sweep in jobs/streamEncoding.job.js ask Bunny themselves. All three end
 * in applyStreamStatus (services/streamEncoding.service.js).
 *
 * Bunny POSTs { VideoLibraryId, VideoGuid, Status }. The statuses that matter:
 *   4 = Finished        -> playable, clear the flag
 *   5 = Error
 *   6 = UploadFailed    -> it will never play; clear it anyway so the client
 *                          stops waiting and shows its normal error state
 *                          instead of a spinner that never resolves.
 *
 * Bunny does not sign these, so the payload is treated as untrusted: the only
 * thing acted on is "a video with this GUID finished", and the GUID has to
 * already be stored against a post. An attacker who guesses one can at worst
 * clear a flag that was about to clear itself.
 */
export const handleStreamWebhook = asyncHandler(async (req, res) => {
    // Always 200. A webhook that errors gets retried, and there is nothing
    // here worth retrying — the next status change will arrive regardless.
    const respond = (note) =>
        res.status(200).json(new ApiResponse(200, { note }, "ok"));

    if (!isStreamEnabled()) return respond("stream not configured");

    const guid = req.body?.VideoGuid;
    const status = Number(req.body?.Status);
    if (!guid) return respond("no VideoGuid");

    const { FINISHED, ERROR, UPLOAD_FAILED } = STREAM_STATUS;
    if (![FINISHED, ERROR, UPLOAD_FAILED].includes(status)) {
        return respond(`status ${status} ignored`);
    }

    // An editor result (vibe edit or duet) waiting for this video: finish it,
    // so the editor's preview can play it.
    const safeGuid = String(guid).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const waitingEdits = await MediaEdit.find({
        status: 'processing',
        encodingSince: { $exists: true },
        'result.url': { $regex: `/${safeGuid}/` },
    }).lean();
    for (const edit of waitingEdits) {
        await settleEncodingEdit(edit, { force: true }).catch(() => {});
    }

    const { affected, modified } = await applyStreamStatus(String(guid), status);
    if (affected === 0) return respond(waitingEdits.length ? `settled ${waitingEdits.length} edit(s)` : 'no matching post');

    return respond(`cleared ${modified}`);
});

/**
 * GET /api/v1/posts/:postId/video-status
 *
 * Where a post's video stands, asked of Bunny itself rather than read from a
 * flag that only the webhook used to clear. The apps poll this while they
 * show "Processing your video", and swap to the player as soon as it says
 * ready, the same moment the file starts to play on the profile.
 *
 * {
 *   state:      'ready' | 'encoding' | 'failed' | 'unknown',
 *   processing: still not playable,
 *   progress:   Bunny's own encoding progress 0-100 while encoding, else null,
 *   url, availableResolutions, thumbnailUrl   (the author only)
 * }
 *
 * 'unknown' means Bunny could not be reached this time; ask again.
 *
 * The URL goes to the author only. They are the one the feeds show an
 * encoding post to, and a post id alone must not hand anyone the video of a
 * private account.
 */
export const getPostVideoStatus = asyncHandler(async (req, res) => {
    const { postId } = req.params;
    if (!mongoose.isValidObjectId(postId)) throw new ApiError(400, "Invalid post id");

    const load = () => Post.findById(postId).select('userId media').lean();
    let post = await load();
    if (!post) throw new ApiError(404, "Post not found");

    const isAuthor = Boolean(req.user?._id) && String(req.user._id) === String(post.userId);
    const send = (body) => {
        const video = (post.media || []).find((m) => m?.type === 'video');
        const extra = isAuthor && video
            ? {
                url: video.url || null,
                availableResolutions: video.availableResolutions || null,
                thumbnailUrl: video.thumbnailUrl || null,
            }
            : {};
        return res.status(200).json(new ApiResponse(200, { ...body, ...extra }, "ok"));
    };

    const encoding = encodingVideoOf(post);
    if (!encoding) {
        // Nothing waiting: either it has no video, the flag is already clear,
        // or it is not a Stream video (those are playable at once).
        return send({ state: 'ready', processing: false, progress: null });
    }

    const guid = streamGuidFromUrl(encoding.url);
    if (!guid || !isStreamEnabled()) {
        return send({ state: 'unknown', processing: true, progress: null });
    }

    const outcome = await checkStreamVideo(guid);
    if (outcome.state === 'ready' || outcome.state === 'failed') {
        // applyStreamStatus has just switched the URL to the size Bunny made.
        post = (await load()) || post;
        return send({ state: outcome.state, processing: false, progress: outcome.state === 'ready' ? 100 : null });
    }
    return send({ state: outcome.state, processing: true, progress: outcome.progress });
});
