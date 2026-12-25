/**
 * Who sold the plan a user is on (Subscription.source).
 *
 *   cashfree     the website. One paid month; it never renews by itself.
 *   google_play  the Android app. Google charges again by itself.
 *   app_store    the iPhone app. Apple charges again by itself.
 *
 * The difference that matters everywhere is the second column: a plan sold by a
 * store may have been renewed without us hearing yet, and its owner is told
 * about renewals by the store, not by us.
 */
export const SUBSCRIPTION_SOURCES = Object.freeze(['cashfree', 'google_play', 'app_store']);

/** The two that charge again without the user coming back. */
export const RENEWING_SOURCES = Object.freeze(['google_play', 'app_store']);

export const renewsByItself = (source) => RENEWING_SOURCES.includes(source);
