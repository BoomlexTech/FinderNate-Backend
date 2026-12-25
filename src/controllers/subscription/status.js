import { asyncHandler } from '../../utils/asyncHandler.js';
import { ApiResponse } from '../../utils/ApiResponse.js';
import { ApiError } from '../../utils/ApiError.js';
import Subscription from '../../models/subscription.models.js';
import Business from '../../models/business.models.js';
import { User } from '../../models/user.models.js';
import {
    PAID_TIERS,
    PLAN_LIMITS,
    getPostQuota,
    getProductCatalogUsage,
    tierHasCalling,
    tierRank
} from '../../utils/planLimits.js';
import { PLAY_PACKAGE_NAME } from '../../config/googlePlay.config.js';
import { renewsByItself } from '../../constants/subscriptionSources.js';
import { periodEnd, toPublicSubscription } from './activation.js';

const toIso = (date) => (date ? new Date(date).toISOString() : null);

/**
 * Where to send a Google Play subscriber to manage (cancel, change payment) the
 * plan they hold. The sku puts them on that subscription's own page rather than
 * the list of everything they pay for.
 */
const buildPlayManageUrl = (productId) => {
    const sku = productId ? `sku=${encodeURIComponent(productId)}&` : '';
    return `https://play.google.com/store/account/subscriptions?${sku}package=${encodeURIComponent(PLAY_PACKAGE_NAME)}`;
};

/**
 * Apple's own page for changing or cancelling a subscription. The same address
 * for everybody: it opens the settings of the Apple Account on that phone.
 */
export const APPLE_MANAGE_URL = 'https://apps.apple.com/account/subscriptions';

const manageUrlFor = (subscription) => {
    if (subscription.source === 'google_play') return buildPlayManageUrl(subscription.playProductId);
    if (subscription.source === 'app_store') return APPLE_MANAGE_URL;
    return null;
};

/**
 * Everything a client needs to say what happens to the plan at the end of the
 * period, without re-deriving it from `source` and `autoRenew` (which together
 * hide two traps: legacy website rows default `autoRenew` to true although a
 * website plan never renews, and a store row is only "ending" once the store has
 * said so). Null when there is no active subscription.
 *
 *   autoRenew          true ONLY when the store (Google Play or the App Store)
 *                      will charge again. Always false for a website (Cashfree)
 *                      plan, whatever the stored flag says.
 *   endsWithoutRenewal the plan is active and will not be renewed: always true
 *                      for Cashfree, true for a store plan once renewal is
 *                      switched off.
 *   pendingPlan/At     a downgrade the store has scheduled for the end of the period.
 *   manageUrl          store subscriptions only: where to cancel or change it.
 */
export const buildRenewalInfo = (subscription) => {
    if (!subscription) return null;

    const autoRenew = renewsByItself(subscription.source) && subscription.autoRenew === true;

    return {
        source: subscription.source,
        autoRenew,
        endsOn: toIso(periodEnd(subscription)),
        endsWithoutRenewal: !autoRenew,
        pendingPlan: subscription.pendingPlan || null,
        pendingPlanAt: toIso(subscription.pendingPlanAt),
        manageUrl: manageUrlFor(subscription)
    };
};

/**
 * The Corporate account-manager contact card, for the business to see.
 * Returns nothing for any other tier. An unassigned Corporate account gets
 * `pending: true` so clients can say "being assigned" rather than show a blank.
 */
const loadAccountManager = async (tier, businessProfileId) => {
    if (tier !== 'corporate' || !businessProfileId) return null;

    const business = await Business.findById(businessProfileId).select('accountManager').lean();
    const manager = business?.accountManager;

    if (manager?.name || manager?.email) {
        return {
            pending: false,
            name: manager.name || null,
            email: manager.email || null,
            phone: manager.phone || null,
            hours: manager.hours || null
        };
    }
    return { pending: true, name: null, email: null, phone: null, hours: null };
};

export const getSubscriptionStatus = asyncHandler(async (req, res) => {
    const userId = req.user._id;

    const user = await User.findById(userId);
    const isBusinessProfile = user.isBusinessProfile && user.businessProfileId ? true : false;

    const subscription = await Subscription.findOne({
        userId,
        status: 'active',
        endDate: { $gt: new Date() }
    });

    const subscriptionTier = subscription ? subscription.plan : 'free';
    // Calling comes with Pro and Premium, not with Basic.
    const hasCallingAccess = !!subscription && tierHasCalling(subscription.plan);

    const [postQuota, productCatalog, accountManager] = await Promise.all([
        getPostQuota(userId),
        isBusinessProfile ? getProductCatalogUsage(userId) : Promise.resolve(null),
        loadAccountManager(subscriptionTier, user.businessProfileId)
    ]);

    const boostLimits = PLAN_LIMITS[subscriptionTier].boost;

    res.status(200).json(
        new ApiResponse(200, {
            // Without playPurchaseToken (a payment credential), Apple's id for the
            // subscription, the replay-guard history and the retired tokens: no
            // client needs them.
            subscription: toPublicSubscription(subscription),
            renewal: buildRenewalInfo(subscription),
            tier: subscriptionTier,
            isBusinessProfile,
            features: {
                calling: {
                    hasAccess: hasCallingAccess,
                    audioCall: hasCallingAccess,
                    videoCall: hasCallingAccess,
                    unlimited: hasCallingAccess
                },
                posts: {
                    applies: postQuota.applies,
                    unlimited: postQuota.unlimited,
                    limit: postQuota.limit,
                    used: postQuota.used,
                    remaining: postQuota.remaining,
                    resetsAt: toIso(postQuota.resetsAt)
                },
                productCatalog: productCatalog
                    ? {
                        unlimited: productCatalog.unlimited,
                        limit: productCatalog.limit,
                        used: productCatalog.used,
                        remaining: productCatalog.remaining
                    }
                    : null,
                insights: {
                    maxDays: PLAN_LIMITS[subscriptionTier].insightsMaxDays,
                    advanced: tierRank(subscriptionTier) >= tierRank('small_business'),
                    comparisons: subscriptionTier === 'corporate',
                    export: subscriptionTier === 'corporate'
                },
                boost: {
                    hasAccess: !!boostLimits,
                    ...(boostLimits || {})
                },
                support: {
                    priority: subscriptionTier === 'corporate' ? 'dedicated' : subscriptionTier === 'small_business' ? 'priority' : 'standard'
                },
                accountManager
            }
        }, 'Subscription status fetched successfully')
    );
});

export const checkFeatureAccess = asyncHandler(async (req, res) => {
    const userId = req.user._id;
    const { feature } = req.params;

    const user = await User.findById(userId);
    const isBusinessProfile = user.isBusinessProfile && user.businessProfileId ? true : false;

    const subscription = await Subscription.findOne({
        userId,
        status: 'active',
        endDate: { $gt: new Date() }
    });

    const subscriptionTier = subscription ? subscription.plan : 'free';
    // Every feature asked about below starts at Pro (small_business); Basic
    // gives the badge and public posts, which are not asked about here.
    const isProOrAbove = !!subscription && tierRank(subscription.plan) >= tierRank('small_business');

    let hasAccess = false;
    let requiredTier = null;
    let extra = {};

    switch (feature) {
        case 'calling':
        case 'audio_call':
        case 'video_call':
        case 'unlimited_posts':
        case 'advanced_analytics':
        case 'boost':
        case 'priority_support':
            hasAccess = isProOrAbove;
            requiredTier = hasAccess ? null : 'small_business';
            break;

        // "May I post right now?" — true while the Free monthly allowance lasts.
        case 'post_quota': {
            const quota = await getPostQuota(userId);
            hasAccess = !quota.applies || quota.remaining > 0;
            requiredTier = hasAccess ? null : 'small_business';
            extra = {
                limit: quota.limit,
                used: quota.used,
                remaining: quota.remaining,
                resetsAt: toIso(quota.resetsAt)
            };
            break;
        }

        // "May I add another product?" — true while the plan's catalogue has room.
        case 'product_catalog': {
            const usage = await getProductCatalogUsage(userId);
            hasAccess = usage.unlimited || usage.remaining > 0;
            // The next plan up from the one that is full.
            requiredTier = hasAccess ? null : (PAID_TIERS.find((plan) => tierRank(plan) > tierRank(usage.tier)) || 'corporate');
            extra = { limit: usage.limit, used: usage.used, remaining: usage.remaining };
            break;
        }

        case 'dedicated_manager':
            hasAccess = !!subscription && subscription.plan === 'corporate';
            requiredTier = hasAccess ? null : 'corporate';
            break;

        default:
            throw new ApiError(400, 'Invalid feature specified');
    }

    res.status(200).json(
        new ApiResponse(200, {
            feature,
            hasAccess,
            currentTier: subscriptionTier,
            requiredTier,
            isBusinessProfile,
            requiresUpgrade: !hasAccess,
            ...extra
        }, 'Feature access checked successfully')
    );
});
