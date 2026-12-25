/**
 * Everything Findernate sells through Apple In-App Purchase, by Apple's product id.
 *
 * The ids are typed into App Store Connect once and can never be reused or
 * renamed there, so they are written out here in full and not built from the
 * plan names. APPLE_IN_APP_PURCHASE_SETUP.md lists the same table with the type
 * to choose for each one; the test in test/unit/apple-rules.test.js pins it.
 */

/**
 * The plans: one subscription group, so a person holds one at a time and Apple
 * does the upgrades (at once, with a refund for the unused days) and the
 * downgrades (at the next renewal). `small_business` and `corporate` are the
 * original ids of Pro and Premium, see utils/planLimits.js.
 */
export const APPLE_PRODUCT_TO_PLAN = Object.freeze({
    'com.findernate.app.plan.basic': 'basic',
    'com.findernate.app.plan.pro': 'small_business',
    'com.findernate.app.plan.premium': 'corporate'
});

/** The inverse, for telling the app which product to buy. */
export const PLAN_TO_APPLE_PRODUCT = Object.freeze(Object.fromEntries(
    Object.entries(APPLE_PRODUCT_TO_PLAN).map(([productId, plan]) => [plan, productId])
));

/** One-time purchases, keyed like DEFAULT_PLAY_PRODUCTS so clients read both the same way. */
export const APPLE_ONE_TIME_PRODUCTS = Object.freeze({
    re_kyc: 'com.findernate.app.rekyc',
    listing_30: 'com.findernate.app.listing.30days',
    listing_60: 'com.findernate.app.listing.60days',
    plus: 'com.findernate.app.plus.30days',
    ad: Object.freeze({
        1: 'com.findernate.app.ad.1day',
        3: 'com.findernate.app.ad.3days',
        7: 'com.findernate.app.ad.7days',
        15: 'com.findernate.app.ad.15days',
        30: 'com.findernate.app.ad.30days'
    })
});

/** What GET /platform-payments/config sends as `appleProducts`. */
export const appleProductCatalog = () => ({
    plans: {
        basic: PLAN_TO_APPLE_PRODUCT.basic,
        small_business: PLAN_TO_APPLE_PRODUCT.small_business,
        corporate: PLAN_TO_APPLE_PRODUCT.corporate
    },
    ...APPLE_ONE_TIME_PRODUCTS,
    ad: { ...APPLE_ONE_TIME_PRODUCTS.ad }
});

// Product id -> what one purchase of it pays for. `days` only where the length
// is part of what was bought and has to match the ad or listing.
const ONE_TIME_ITEMS = new Map([
    [APPLE_ONE_TIME_PRODUCTS.re_kyc, { kind: 're_kyc', days: null }],
    [APPLE_ONE_TIME_PRODUCTS.plus, { kind: 'plus', days: null }],
    [APPLE_ONE_TIME_PRODUCTS.listing_30, { kind: 'listing', days: 30 }],
    [APPLE_ONE_TIME_PRODUCTS.listing_60, { kind: 'listing', days: 60 }],
    ...Object.entries(APPLE_ONE_TIME_PRODUCTS.ad).map(([days, productId]) => [productId, { kind: 'ad', days: Number(days) }])
]);

/** `{ kind, days }` for a one-time product id, or null when it is not one of ours. */
export const appleOneTimeItem = (productId) => ONE_TIME_ITEMS.get(productId) || null;

/** The product id that pays for [kind] (and [days], for ads and listings), or null. */
export const appleOneTimeProduct = (kind, days = null) => {
    for (const [productId, item] of ONE_TIME_ITEMS) {
        if (item.kind === kind && item.days === (days === null ? null : Number(days))) return productId;
    }
    return null;
};
