import { ApiError } from './ApiError.js';
import { getSettingValue } from './appSettings.utils.js';
import { blockedPhrasesIn } from './contentFilter.rules.js';

/**
 * Refuses text that other people would be able to read when it contains words
 * that are not allowed (constants/blockedWords.js), before it is stored.
 *
 * Private messages are not checked. In admin: CONTENT_FILTER_ENABLED = false
 * switches the check off, CONTENT_FILTER_EXTRA_WORDS adds words, and
 * CONTENT_FILTER_ALLOWED_WORDS names words that are never a reason to refuse.
 */

export const NOT_ALLOWED_CODE = 'CONTENT_NOT_ALLOWED';
export const NOT_ALLOWED_MESSAGE = "This can't be posted because it contains words that are not allowed on Findernate. Please change the text.";

// Numbers only: the refused text is never written down anywhere.
const counts = { since: new Date().toISOString(), refused: 0, byPlace: {}, byKind: {}, failed: 0 };
const countOne = (group, name) => { group[name] = (group[name] || 0) + 1; };

/** What the check has done since this server started (admin > monitoring > metrics). */
export const contentFilterCounts = () => structuredClone(counts);

const wordLists = async () => {
    const [extra, allowed] = await Promise.all([
        getSettingValue('CONTENT_FILTER_EXTRA_WORDS', []),
        getSettingValue('CONTENT_FILTER_ALLOWED_WORDS', []),
    ]);
    return { extra, allowed };
};
const isOn = async () => (await getSettingValue('CONTENT_FILTER_ENABLED', true)) !== false;

/** The first field of [texts] with a phrase that is not allowed and was not in [before]. */
const refusalFor = async (texts, before) => {
    if (!await isOn()) return null;
    const lists = await wordLists();
    let already = null;
    for (const [field, text] of Object.entries(texts)) {
        const found = blockedPhrasesIn(text, lists);
        if (!found.size) continue;
        already ??= before ? blockedPhrasesIn(before, lists) : new Map();
        for (const [phrase, kind] of found) if (!already.has(phrase)) return { field, kind };
    }
    return null;
};

/**
 * Throws a 400 with errors.errorCode CONTENT_NOT_ALLOWED when one of [texts] may
 * not be posted. The clients show the sentence and keep what was typed.
 *
 * @param {string} place   what is being posted, for the counter: 'comment', 'profile', ...
 * @param {object} texts   the new texts by field name; a value may be a list or an object with texts in it
 * @param {object} [before] on an edit, what is stored now. Only what the edit adds counts, so that a
 *                         word from before a rule existed does not stop somebody from fixing a typo.
 */
export const assertTextAllowed = async (place, texts, before = null) => {
    let refusal;
    try {
        refusal = await refusalFor(texts, before);
    } catch (err) {
        // A fault in the check is ours, not the person's: the text goes through.
        counts.failed += 1;
        console.error(`[content-filter] the check of a ${place} failed, so it was let through: ${err?.message}`);
        return;
    }
    if (!refusal) return;

    counts.refused += 1;
    countOne(counts.byPlace, place);
    countOne(counts.byKind, refusal.kind);
    console.warn(`[content-filter] ${place} refused (${refusal.kind}), ${counts.refused} since ${counts.since}`);
    throw new ApiError(400, NOT_ALLOWED_MESSAGE, { errorCode: NOT_ALLOWED_CODE, field: refusal.field });
};

/** The [texts] that may be shown to everybody, e.g. what people searched for. Never throws. */
export const allowedTextsOf = async (texts) => {
    try {
        if (!await isOn()) return texts;
        const lists = await wordLists();
        return texts.filter((text) => !blockedPhrasesIn(text, lists).size);
    } catch (err) {
        console.error(`[content-filter] the check of a list failed: ${err?.message}`);
        return texts;
    }
};
