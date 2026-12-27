import { asyncHandler } from "../../utils/asyncHandler.js";
import { ApiError } from "../../utils/ApiError.js";
import { ApiResponse } from "../../utils/ApiResponse.js";
import Post, { deriveHashtags } from "../../models/userPost.models.js";
import { getCoordinates } from "../../utils/getCoordinates.js";
import { FeedCacheManager } from "../../utils/cache.utils.js";
import { redisClient } from "../../config/redis.config.js";
import mongoose from "mongoose";
import { interactionSettingsOf } from "./visibility.js";
import { resolveMentions, notifyMentions } from "../../utils/mentions.utils.js";
import { normalizeSubcategories } from "../../utils/postExtras.utils.js";
import { assertTextAllowed } from "../../utils/contentFilter.utils.js";
import { postTextsOf } from "./postText.js";
import {
    readHideAddress,
    splitServiceAddress,
    withoutStreetAddress,
    savePrivateServiceAddress,
    getPrivateServiceAddress,
    deletePrivateServiceAddress,
} from "../../utils/serviceAddress.utils.js";

export const editPost = asyncHandler(async (req, res) => {
    const { postId } = req.params;
    const userId = req.user?._id;

    if (!userId) throw new ApiError(401, "User authentication required");

    const {
        caption,
        description,
        mentions,
        tags,
        location,
        privacy,
        product,
        service,
        business
    } = req.body;

    const post = await Post.findById(postId);
    if (!post) throw new ApiError(404, "Post not found");

    if (post.userId.toString() !== userId.toString()) {
        throw new ApiError(403, "You can only edit your own posts");
    }

    await assertTextAllowed("post", postTextsOf(req.body), post.toObject());

    const parsedMentions = typeof mentions === "string" ? JSON.parse(mentions) : mentions;
    const parsedTags = typeof tags === "string" ? JSON.parse(tags) : tags;
    const parsedLocation = typeof location === "string" ? JSON.parse(location) : location;
    const parsedProduct = typeof product === "string" ? JSON.parse(product) : product;
    const parsedService = typeof service === "string" ? JSON.parse(service) : service;
    const parsedBusiness = typeof business === "string" ? JSON.parse(business) : business;

    // ── "Hide address" on a service post (utils/serviceAddress.utils.js) ─────
    // A hidden street address is never stored on the post: this edit's copy of
    // it is taken out of the location before anything below uses it, and kept
    // privately once the post has been saved.
    const isService = post.contentType === "service";
    const storedCustomization = post.customization?.toObject?.() || {};
    const addressWasHidden = isService && storedCustomization.service?.hideAddress === true;
    const addressHiddenNow = isService && (
        parsedService && parsedService.hideAddress !== undefined
            ? readHideAddress(parsedService)
            : addressWasHidden
    );
    let privateAddressToSave = '';
    let effectiveLocation = parsedLocation;
    let effectiveService = parsedService;

    if (addressHiddenNow) {
        // Hiding now may be the first time: an address already on the post
        // moves to the private store with it.
        const storedAddress = storedCustomization.service?.location?.address
            || storedCustomization.normal?.location?.address
            || '';
        const split = splitServiceAddress({ ...(parsedService || {}), hideAddress: true }, parsedLocation);
        effectiveLocation = split.location;
        if (parsedService) effectiveService = split.service;
        privateAddressToSave = split.privateAddress || String(storedAddress).trim();
    } else if (addressWasHidden) {
        // The owner is showing the address again. If this edit did not send
        // one, the one that was kept privately comes back.
        const sentAddress = String(parsedLocation?.address || parsedService?.location?.address || '').trim();
        if (!sentAddress) {
            const savedAddress = await getPrivateServiceAddress(postId, userId);
            if (savedAddress) {
                effectiveLocation = {
                    ...(parsedLocation || storedCustomization.normal?.location || {}),
                    address: savedAddress
                };
                // Placed again below, now from the full address.
                delete effectiveLocation.coordinates;
            }
        }
    }

    // The stored location as a plain object (not the Mongoose subdocument), so
    // it can be copied and have fields taken out below.
    let resolvedLocation = effectiveLocation || storedCustomization.normal?.location;
    if (effectiveLocation && (effectiveLocation.name || effectiveLocation.address) && !effectiveLocation.coordinates) {
        try {
            const coords = await getCoordinates(effectiveLocation);
            if (coords?.latitude && coords?.longitude) {
                resolvedLocation.coordinates = {
                    type: "Point",
                    coordinates: [coords.longitude, coords.latitude]
                };
            }
        } catch (error) {
            console.error('Error resolving location coordinates during edit:', error.message);
        }
    }

    const updateData = { updatedAt: new Date() };

    if (caption !== undefined) updateData.caption = caption;
    if (description !== undefined) updateData.description = description;

    // Mentions follow the text (#64): recomputed whenever the caption or
    // description changes, with the same privacy rules as on create. Only the
    // accounts that weren't mentioned before are notified.
    const previousMentionIds = (post.mentions || []).map(String);
    let newMentionIds = null;
    if (caption !== undefined || description !== undefined || parsedMentions) {
        newMentionIds = await resolveMentions({
            texts: [caption !== undefined ? caption : post.caption, description !== undefined ? description : post.description],
            explicitIds: parsedMentions || [],
            authorId: userId,
        });
        updateData.mentions = newMentionIds;
    }

    const subcategories = normalizeSubcategories(req.body.subcategories);
    if (subcategories !== undefined) updateData.subcategories = subcategories;

    const customization = post.customization?.toObject?.() || { ...post.customization } || {};

    /**
     * Re-geocodes a nested location when its text has changed.
     *
     * editPost geocoded ONLY the top-level `location` body field. The location
     * objects nested inside product/service/business were written straight
     * through, so moving a shop to a new address saved the new text against the
     * OLD coordinates — and every distance search, map pin and "near me" result
     * went on pointing at the previous address indefinitely.
     */
    const regeocodeNested = async (incoming, existing) => {
        if (!incoming) return incoming;
        const textChanged =
            (incoming.address && incoming.address !== existing?.address) ||
            (incoming.name && incoming.name !== existing?.name) ||
            (incoming.city && incoming.city !== existing?.city);
        if (!textChanged || incoming.coordinates) return incoming;
        try {
            const coords = await getCoordinates(incoming);
            if (coords?.latitude && coords?.longitude) {
                return {
                    ...incoming,
                    coordinates: {
                        type: "Point",
                        coordinates: [coords.longitude, coords.latitude],
                    },
                };
            }
        } catch (error) {
            console.error('Error re-geocoding nested location during edit:', error.message);
        }
        return incoming;
    };

    // Type-specific details, merged so anything the client did not send is kept.
    if (post.contentType === "product" && parsedProduct) {
        if (parsedProduct.location) {
            parsedProduct.location = await regeocodeNested(
                parsedProduct.location, customization.product?.location);
        }
        customization.product = { ...(customization.product || {}), ...parsedProduct };
    } else if (post.contentType === "service" && effectiveService) {
        if (effectiveService.location) {
            effectiveService.location = await regeocodeNested(
                effectiveService.location, customization.service?.location);
        }
        customization.service = { ...(customization.service || {}), ...effectiveService };
    } else if (post.contentType === "business" && parsedBusiness) {
        if (parsedBusiness.location) {
            parsedBusiness.location = await regeocodeNested(
                parsedBusiness.location, customization.business?.location);
        }
        customization.business = { ...(customization.business || {}), ...parsedBusiness };
    }

    // Tags and location are shared by every contentType and are applied
    // UNCONDITIONALLY.
    //
    // This block used to sit inside each branch above, gated on the
    // type-specific object being present — so editing only the tags or only the
    // location of a product post did nothing at all, silently, because
    // `parsedProduct` was undefined and the whole branch was skipped. The
    // request returned 200 and the change simply evaporated.
    customization.normal = {
        ...(customization.normal || {}),
        tags: parsedTags || customization.normal?.tags || [],
        location: resolvedLocation || customization.normal?.location
    };

    // "Hide address", applied to what is about to be stored. This covers the
    // address that was ALREADY on the post when the owner turns hiding on
    // without sending the location again.
    if (isService && (addressHiddenNow || addressWasHidden)) {
        customization.service = { ...(customization.service || {}), hideAddress: addressHiddenNow };
        if (addressHiddenNow) {
            if (customization.service.location) {
                customization.service.location = withoutStreetAddress(customization.service.location);
            }
            if (customization.normal.location) {
                customization.normal.location = withoutStreetAddress(customization.normal.location);
            }
        } else if (effectiveLocation?.address) {
            // Shown again: the service's own location follows the post's.
            customization.service.location = { ...(customization.service.location || {}), ...resolvedLocation };
        }
    }

    updateData.customization = customization;

    // Recompute the hashtag index.
    //
    // `hashtags` is derived by a pre('save') hook on the model, and this
    // controller uses findByIdAndUpdate — which does NOT fire it. So editing a
    // caption changed the visible text while the search index kept the old
    // words forever: a hashtag removed in an edit still matched, and one added
    // never did. Mirrors the hook rather than calling it, because there is no
    // document to save here.
    updateData.hashtags = deriveHashtags({
        caption: caption !== undefined ? caption : post.caption,
        description: description !== undefined ? description : post.description,
        customization,
    });

    const oldPrivacy = post.settings?.privacy || 'public';
    const isPrivacyChangingToPublic = privacy && privacy === 'public' && oldPrivacy === 'private';

    if (privacy && ['public', 'private'].includes(privacy)) {
        updateData["settings.privacy"] = privacy;
        updateData["settings.visibility"] = privacy;
        updateData["settings.isPrivacyTouched"] = true;
    }

    const updatedPost = await Post.findByIdAndUpdate(
        postId,
        { $set: updateData },
        { new: true, runValidators: true }
    ).populate('userId', 'username fullName profileImageUrl');

    if (isService) {
        if (addressHiddenNow && privateAddressToSave) {
            await savePrivateServiceAddress(postId, userId, privateAddressToSave);
        } else if (!addressHiddenNow && addressWasHidden) {
            await deletePrivateServiceAddress(postId);
        }
    }

    await FeedCacheManager.invalidateUserFeed(userId);

    if (isPrivacyChangingToPublic) {
        await FeedCacheManager.invalidateExploreFeed();
        await FeedCacheManager.invalidateTrendingFeed();
    }

    if (newMentionIds) {
        notifyMentions({ mentionIds: newMentionIds, previousIds: previousMentionIds, authorId: userId, postId }).catch(() => {});
    }

    return res.status(200).json(new ApiResponse(200, updatedPost, "Post updated successfully"));
});

export const togglePostPrivacy = asyncHandler(async (req, res) => {
    const { postId } = req.params;
    const userId = req.user?._id;
    const { privacy } = req.body;

    if (!userId) throw new ApiError(401, "User authentication required");

    if (!privacy || !['public', 'private'].includes(privacy)) {
        throw new ApiError(400, "Invalid privacy value. Must be 'public' or 'private'");
    }

    const post = await Post.findById(postId);
    if (!post) throw new ApiError(404, "Post not found");

    if (post.userId.toString() !== userId.toString()) {
        throw new ApiError(403, "You can only modify your own posts");
    }

    const oldPrivacy = post.settings?.privacy || 'public';
    const isPrivacyChangingToPublic = privacy === 'public' && oldPrivacy === 'private';

    const updatedPost = await Post.findByIdAndUpdate(
        postId,
        {
            $set: {
                "settings.privacy": privacy,
                "settings.visibility": privacy,
                "settings.isPrivacyTouched": true,
                updatedAt: new Date()
            }
        },
        { new: true, runValidators: true }
    ).populate('userId', 'username fullName profileImageUrl');

    if (isPrivacyChangingToPublic) {
        await FeedCacheManager.invalidateExploreFeed();
        await FeedCacheManager.invalidateTrendingFeed();
        await FeedCacheManager.invalidateUserFeed(userId);
    }

    if (privacy === 'private') {
        await redisClient.del(`fn:share:post:${postId}`);
        await redisClient.del(`fn:share:reel:${postId}`);
        await redisClient.del(`fn:share:preview:${postId}`);
        await redisClient.del(`fn:share:preview:reel:${postId}`);
    }

    return res.status(200).json(new ApiResponse(200, {
        postId: updatedPost._id,
        privacy: updatedPost.settings.privacy,
        post: updatedPost
    }, `Post privacy updated to ${privacy}`));
});

/**
 * PATCH /posts/:postId/interaction-settings   (Phase 2 #18)
 *
 * Lets the author switch likes, comments and sharing on or off for one post or
 * vibe. Body: any of { allowLikes, allowComments, allowShares, allowDuets } as booleans;
 * fields left out are unchanged. The switches are enforced by likePost,
 * createComment and the share endpoints, not just hidden in the UI.
 */
export const updatePostInteractionSettings = asyncHandler(async (req, res) => {
    const { postId } = req.params;
    const userId = req.user?._id;

    if (!userId) throw new ApiError(401, "User authentication required");
    if (!mongoose.isValidObjectId(postId)) throw new ApiError(404, "Post not found");

    const update = {};
    for (const key of ['allowLikes', 'allowComments', 'allowShares', 'allowDuets']) {
        const value = req.body?.[key];
        if (value === undefined) continue;
        if (typeof value !== 'boolean') throw new ApiError(400, `${key} must be true or false`);
        update[`settings.${key}`] = value;
    }
    if (Object.keys(update).length === 0) {
        throw new ApiError(400, "Send at least one of allowLikes, allowComments, allowShares or allowDuets");
    }

    const post = await Post.findById(postId).select('userId').lean();
    if (!post) throw new ApiError(404, "Post not found");
    if (post.userId.toString() !== userId.toString()) {
        throw new ApiError(403, "You can only change your own posts");
    }

    const updated = await Post.findByIdAndUpdate(
        postId,
        { $set: { ...update, updatedAt: new Date() } },
        { new: true }
    ).select('settings').lean();

    await FeedCacheManager.invalidateUserFeed(userId);
    if ('settings.allowShares' in update) {
        // The public share pages cache the post, including whether it may be shared.
        await Promise.allSettled([
            redisClient.del(`fn:share:post:${postId}`),
            redisClient.del(`fn:share:reel:${postId}`),
        ]);
    }

    return res.status(200).json(new ApiResponse(200, {
        postId,
        ...interactionSettingsOf(updated),
        // Phase 5 #49: whether others may make a duet with this video.
        allowDuets: updated?.settings?.allowDuets !== false,
    }, "Post settings updated"));
});

/*
 * REMOVED — updatePost.
 *
 * It passed req.body straight into findByIdAndUpdate with no authentication,
 * no req.user read and no ownership comparison, so anyone who could reach it
 * could rewrite any field of any post by id — including userId, engagement
 * counts and settings.privacy.
 *
 * It was never routed, so nothing broke by deleting it. Left in place it was a
 * loaded gun: the next person wiring up a route by name would have shipped an
 * unauthenticated write over the whole collection. editPost above is the real
 * update path and checks ownership on entry.
 */

// saveDraft and schedulePost are not routed today. Both create or publish a Post,
// so any route that exposes either must carry requirePostQuota() (see
// middlewares/subscription.middleware.js) or it bypasses the Free monthly cap.
export const saveDraft = asyncHandler(async (req, res) => {
    const userId = req.user?._id || req.body.userId;
    const postData = req.body;

    const post = await Post.create({
        ...postData,
        userId,
        status: "draft"
    });

    return res.status(201).json(new ApiResponse(201, post, "Post saved as draft"));
});

export const schedulePost = asyncHandler(async (req, res) => {
    const { id } = req.params;
    const { scheduledAt } = req.body;
    if (!scheduledAt) throw new ApiError(400, "scheduledAt time is required");

    const post = await Post.findByIdAndUpdate(id, {
        status: "scheduled",
        scheduledAt
    }, { new: true });

    return res.status(200).json(new ApiResponse(200, post, "Post scheduled successfully"));
});

/**
 * PATCH /posts/:postId/cover (multipart "thumbnail") — choose a vibe's cover
 * after posting (Phase 2 #71). The clients pick a frame from the video or an
 * image; either arrives as an image file. On create, the same "thumbnail"
 * field already sets the cover.
 */
export const updatePostCover = asyncHandler(async (req, res) => {
    const { postId } = req.params;
    const userId = req.user?._id;
    const file = req.files?.thumbnail?.[0] || req.file;
    if (!file?.buffer) throw new ApiError(400, "Attach the cover image");
    if (!file.mimetype?.startsWith("image/")) throw new ApiError(400, "The cover must be an image");
    if (file.size > 10 * 1024 * 1024) throw new ApiError(400, "The cover image can be up to 10 MB");
    if (!mongoose.Types.ObjectId.isValid(postId)) throw new ApiError(404, "Post not found");

    const post = await Post.findById(postId).select("userId media").lean();
    if (!post) throw new ApiError(404, "Post not found");
    if (post.userId.toString() !== userId.toString()) throw new ApiError(403, "You can only change your own post's cover");
    const index = (post.media || []).findIndex((m) => m.type === "video");
    if (index < 0) throw new ApiError(400, "Only a video or vibe has a cover");

    const { uploadBufferToBunny, generateOptimizedImageUrl } = await import("../../utils/bunny.js");
    const result = await uploadBufferToBunny(file.buffer, "posts");
    const coverUrl = generateOptimizedImageUrl(result.secure_url, { width: 300, height: 300, crop: 'fill' });

    await Post.updateOne({ _id: postId }, { $set: { [`media.${index}.thumbnailUrl`]: coverUrl, updatedAt: new Date() } });
    const { invalidatePostCaches } = await import("./helpers.js");
    await invalidatePostCaches(postId, userId);
    return res.status(200).json(new ApiResponse(200, { postId, thumbnailUrl: coverUrl }, "Cover updated"));
});
