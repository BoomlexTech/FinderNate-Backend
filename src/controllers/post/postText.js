import { asyncHandler } from "../../utils/asyncHandler.js";
import { assertTextAllowed } from "../../utils/contentFilter.utils.js";
import { parseField } from "./helpers.js";

const TEXT_FIELDS = ["caption", "description", "category", "customCategory", "mood", "activity"];
// Multipart forms send these as JSON text.
const JSON_FIELDS = ["subcategories", "tags", "location", "product", "service", "business", "poll"];

/** Everything other people will read in the post a request creates or edits. */
export const postTextsOf = (body) => Object.fromEntries([
    ...TEXT_FIELDS.map((field) => [field, body?.[field]]),
    ...JSON_FIELDS.map((field) => [field, parseField(body?.[field])]),
]);

/**
 * Middleware of the create routes: a post with words that are not allowed is
 * refused before any of its files is uploaded (utils/contentFilter.utils.js).
 */
export const checkPostText = asyncHandler(async (req, _res, next) => {
    // The batch route has its posts in a list. It takes at most 6 and refuses
    // more itself.
    const batch = parseField(req.body?.posts);
    for (const post of [req.body, ...(Array.isArray(batch) ? batch.slice(0, 6) : [])]) {
        await assertTextAllowed("post", postTextsOf(post));
    }
    next();
});
