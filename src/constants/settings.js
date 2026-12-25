// Allowed setting keys — only keys listed here can be stored via the settings API
export const SETTING_KEYS = {
    GATEWAY_FEE: 'GATEWAY_FEE',       // Payment gateway fee percentage (e.g. 0.02 = 2%)
    PLATFORM_FEE: 'PLATFORM_FEE',     // Platform fee percentage (e.g. 0.025 = 2.5%)
    // Phase 2
    CONTENT_CATEGORIES: 'CONTENT_CATEGORIES', // ["Comedy", "Technology", ...] for the category picker (#26)
    VIEW_MILESTONES: 'VIEW_MILESTONES',       // [50, 100, 500] listing view thresholds (#46)
    BIN_RETENTION_DAYS: 'BIN_RETENTION_DAYS', // 15 (#15)
    // Prices the code already reads but admins could not set (the settings API
    // refused every key not listed here).
    LISTING_FEE_30: 'LISTING_FEE_30',   // ₹ before GST, one-time product listing for 30 days (#80)
    LISTING_FEE_60: 'LISTING_FEE_60',   // ₹ before GST, 60 days
    PLUS_PLAN_PRICE: 'PLUS_PLAN_PRICE', // ₹ before GST, plan for regular users (#77)
    AD_DAILY_FEE: 'AD_DAILY_FEE',       // ₹ per day before GST (#29)
    ADS_ENABLED: 'ADS_ENABLED',         // true / false
    // Everything sold in the iPhone app through Apple. Off hides all of it there.
    // Before switching it on, see APPLE_IN_APP_PURCHASE_SETUP.md.
    IOS_PURCHASES_ENABLED: 'IOS_PURCHASES_ENABLED', // true / false
    // Lock "End-to-end encrypted" shown in one-to-one chats (client item #14).
    E2EE_INDICATOR: 'E2EE_INDICATOR',   // false hides it; it only ever shows in a chat that really is encrypted
    // The check on text other people can read (utils/contentFilter.utils.js).
    CONTENT_FILTER_ENABLED: 'CONTENT_FILTER_ENABLED',             // true / false
    CONTENT_FILTER_EXTRA_WORDS: 'CONTENT_FILTER_EXTRA_WORDS',     // ["word", "two words"], refused as well
    CONTENT_FILTER_ALLOWED_WORDS: 'CONTENT_FILTER_ALLOWED_WORDS', // ["word", "two words"], never a reason to refuse
    // Removing the files of deleted accounts (services/accountDeletion.service.js).
    ACCOUNT_FILE_REMOVAL_ENABLED: 'ACCOUNT_FILE_REMOVAL_ENABLED', // false: they wait until it is true again
    // Pictures for phones that cannot show AVIF (utils/bunny.js).
    COMPAT_PICTURES_ENABLED: 'COMPAT_PICTURES_ENABLED', // false: no new ones are made
};

export const ALLOWED_SETTING_KEYS = Object.values(SETTING_KEYS);

// Expected JS typeof for each key's value
export const SETTING_KEY_TYPES = {
    GATEWAY_FEE:  'number',
    PLATFORM_FEE: 'number',
    CONTENT_CATEGORIES: 'string[]',
    VIEW_MILESTONES: 'number[]',
    BIN_RETENTION_DAYS: 'number',
    LISTING_FEE_30: 'number',
    LISTING_FEE_60: 'number',
    PLUS_PLAN_PRICE: 'number',
    AD_DAILY_FEE: 'number',
    ADS_ENABLED: 'boolean',
    IOS_PURCHASES_ENABLED: 'boolean',
    E2EE_INDICATOR: 'boolean',
    CONTENT_FILTER_ENABLED: 'boolean',
    CONTENT_FILTER_EXTRA_WORDS: 'string[]',
    CONTENT_FILTER_ALLOWED_WORDS: 'string[]',
    ACCOUNT_FILE_REMOVAL_ENABLED: 'boolean',
    COMPAT_PICTURES_ENABLED: 'boolean',
};

/** Lists that may be saved empty, so that the last word can be taken off again. */
export const LISTS_THAT_MAY_BE_EMPTY = Object.freeze(['CONTENT_FILTER_EXTRA_WORDS', 'CONTENT_FILTER_ALLOWED_WORDS']);

/**
 * Used when a setting has never been saved. Listings were switched off until
 * someone set the fees, which the admin panel could not do; these switch them
 * on (client item #21). Saving a value in admin overrides them.
 */
export const DEFAULT_LISTING_FEES = Object.freeze({ 30: 99, 60: 149 });
export const DEFAULT_E2EE_INDICATOR = true;
// Off until the products exist in App Store Connect and somebody has bought each
// one in TestFlight: a Subscribe button that cannot work gets the app rejected.
export const DEFAULT_IOS_PURCHASES = false;
