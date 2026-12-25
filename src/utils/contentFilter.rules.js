import { BLOCKED_WORDS, HARMLESS_PHRASES } from '../constants/blockedWords.js';

/**
 * Finds words and phrases that may not be posted (constants/blockedWords.js).
 * No database and no settings here, so it can be tested on its own; the settings
 * and the refusal are in utils/contentFilter.utils.js.
 *
 * The text is cut into words and those are looked up, one by one and as phrases.
 * Only whole words count: "Sussex", "Pornima" and "poorn" are nobody's business.
 * The same text is read a few times, once for each trick people use to get a word
 * past a filter: digits for letters, stars, spaces between the letters, letters
 * repeated or borrowed from another alphabet.
 */

// Nobody writes captions this long, or so many texts for one field. It keeps one
// request from holding up all the others: a request may have 10 MB, and a list of
// texts that fills them takes a minute to read.
const MAX_TEXT = 20_000;
const MAX_IN_ALL = 50_000;

// Letters of other alphabets that look like ours.
const LOOKALIKES = {
    а: 'a', в: 'b', е: 'e', і: 'i', ј: 'j', к: 'k', м: 'm', н: 'h', о: 'o', р: 'p', с: 'c', ѕ: 's', т: 't', у: 'y', х: 'x',
    α: 'a', β: 'b', ε: 'e', ι: 'i', κ: 'k', ν: 'v', ο: 'o', ρ: 'p', τ: 't', υ: 'u', χ: 'x', ø: 'o', ı: 'i', ł: 'l', đ: 'd', ß: 'ss',
};
const LOOKALIKE = new RegExp(`[${Object.keys(LOOKALIKES).join('')}]`, 'gu');

// Digits and signs that stand for a letter inside a word.
const DIGIT_LETTERS = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't', 8: 'b', '@': 'a', $: 's', '!': 'i' };

/** The same spelling for everything a reader cannot tell apart. */
export const plainText = (text) => String(text ?? '').slice(0, MAX_TEXT)
    .normalize('NFKD')
    // One sign can stand for a whole sentence (ﷺ).
    .slice(0, MAX_TEXT)
    .toLowerCase()
    // Accents (é), the dot under Devanagari letters (ज़), invisible characters.
    .replace(/[\u0300-\u036f\u093c\u00ad\u200b-\u200f\u2060\ufe00-\ufe0f\ufeff]/g, '')
    // दूँगा and दूंगा, पॉर्न and पोर्न, रण्डी and रंडी are the same words.
    .replace(/\u0901/g, '\u0902')
    .replace(/\u0949/g, '\u094b')
    .replace(/[ङञणनम]\u094d(?=[क-म])/g, '\u0902')
    .replace(LOOKALIKE, (letter) => LOOKALIKES[letter]);

/**
 * Words with a break (null) wherever a phrase cannot go on: at the end of a
 * sentence, a line, after a comma or a number. "Let's talk about sex. Videos
 * every Monday" has no "sex videos" in it.
 */
const wordsOf = (text) => {
    const words = [];
    let end = 0;
    for (const match of text.matchAll(/[\p{L}\p{M}](?:[\p{L}\p{M}]|\*(?=[\p{L}\p{M}]))*/gu)) {
        const gap = text.slice(end, match.index);
        if (end && !/^(?:[ \t]*|[-_./'’~+·•|\\]{1,2})$/.test(gap)) words.push(null);
        words.push(match[0]);
        end = match.index + match[0].length;
    }
    return words;
};

/** "p o r n" and "p.o.r.n" as one word. */
const joinSpelledOut = (words) => {
    const out = [];
    let letters = [];
    const flush = () => {
        if (letters.length >= 3) out.push(letters.join(''));
        else out.push(...letters);
        letters = [];
    };
    for (const word of words) {
        if (word !== null && /^[a-z]$/.test(word)) letters.push(word);
        else { flush(); out.push(word); }
    }
    flush();
    return out;
};

const shortenRepeats = (words, times) => words.map((word) => word?.replace(/(\p{L})\1{2,}/gu, (_, letter) => letter.repeat(times)) ?? null);

const readDigits = (text, one) => text.replace(/[\p{L}\d@$!]+/gu, (run) => (/\p{L}/u.test(run)
    ? run.replace(/[\d@$!]/g, (sign, at) => {
        // A sign at the end of a word is punctuation: "hi!".
        if (sign === '!' && at === run.length - 1) return sign;
        return sign === '1' ? one : DIGIT_LETTERS[sign] ?? sign;
    })
    : run));

/** The ways to read one text, as lists of words. */
const readingsOf = (text) => {
    const plain = plainText(text);
    const readings = [wordsOf(plain)];
    if (/\p{L}[\d@$!]|[\d@$!]\p{L}/u.test(plain)) {
        readings.push(wordsOf(readDigits(plain, 'i')));
        if (plain.includes('1')) readings.push(wordsOf(readDigits(plain, 'l')));
    }
    for (const words of [...readings]) {
        const joined = joinSpelledOut(words);
        if (joined.length !== words.length) readings.push(joined);
    }
    if (/(\p{L})\1\1/u.test(plain)) {
        for (const words of [...readings]) readings.push(shortenRepeats(words, 1), shortenRepeats(words, 2));
    }
    return readings;
};

/** "video(s)" stands for "video" and "videos". */
const bothForms = (phrase) => {
    const at = phrase.indexOf('(s)');
    if (at < 0) return [phrase];
    const [before, after] = [phrase.slice(0, at), phrase.slice(at + 3)];
    return [...bothForms(before + after), ...bothForms(`${before}s${after}`)];
};

/** A word list as a Map from each phrase, in plain spelling, to its kind. */
export const phraseMap = (list, kind = '') => {
    const map = new Map();
    const phrases = Array.isArray(list) ? list : String(list).split(/[,\n]/);
    for (const phrase of phrases.flatMap((entry) => bothForms(String(entry)))) {
        const words = wordsOf(plainText(phrase)).filter(Boolean);
        if (!words.length) continue;
        map.set(words.join(' '), kind);
        // Written as one word, as in a hashtag or a user name.
        if (words.length > 1) map.set(words.join(''), kind);
    }
    return map;
};

/** A list ready to be looked up: its phrases, and how many words the longest has. */
const lookup = (map) => ({ map, longest: Math.max(0, ...[...map.keys()].map((phrase) => phrase.split(' ').length)) });

const HARMLESS = lookup(phraseMap(HARMLESS_PHRASES));
const MINORS = lookup(phraseMap(BLOCKED_WORDS.minors, 'minors'));
const OTHERS = lookup(new Map(Object.entries(BLOCKED_WORDS)
    .filter(([kind]) => kind !== 'minors')
    .flatMap(([kind, list]) => [...phraseMap(list, kind)])));

// "p*rn", "s*x": a star stands for a vowel of a word that is in the lists.
const STARRED = new Map();
for (const phrase of [...MINORS.map.keys(), ...OTHERS.map.keys()]) {
    for (const word of phrase.split(' ')) {
        if (!/^[a-z]{3,}$/.test(word)) continue;
        for (let i = 1; i < word.length - 1; i += 1) {
            if ('aeiou'.includes(word[i])) STARRED.set(`${word.slice(0, i)}*${word.slice(i + 1)}`, word);
        }
    }
}
const readStars = (words) => words.flatMap((word) => {
    if (!word?.includes('*')) return [word];
    return [STARRED.get(word) || word.replaceAll('*', '')];
});

/** Calls [visit](phrase, from, to) for every phrase of [words] that is in [list]. */
const eachMatch = (words, list, visit) => {
    for (let from = 0; from < words.length; from += 1) {
        if (words[from] === null) continue;
        let phrase = '';
        for (let to = from; to < words.length && to < from + list.longest && words[to] !== null; to += 1) {
            phrase = phrase ? `${phrase} ${words[to]}` : words[to];
            if (list.map.has(phrase)) visit(phrase, from, to);
        }
    }
};

/** The words without the phrases of [list]. */
const without = (words, list) => {
    const out = [...words];
    eachMatch(words, list, (_, from, to) => out.fill(null, from, to + 1));
    return out;
};

/** Every string in [value]: the details of a product, a poll, a list of tags. */
export const everyTextIn = (value, depth = 0) => {
    if (typeof value === 'string') return [value];
    if (!value || typeof value !== 'object' || depth > 8) return [];
    return Object.values(value).flatMap((inner) => everyTextIn(inner, depth + 1));
};

/**
 * The phrases in [texts] that may not be posted: a Map from phrase to kind
 * ('minors', 'sexual', 'hate', 'threat', 'self_harm' or 'extra').
 *
 * [extra] and [allowed] are the words an admin added and the ones an admin says
 * are never a reason to refuse. Nothing allows sexual content about minors.
 */
export const blockedPhrasesIn = (texts, { extra = [], allowed = [] } = {}) => {
    const found = new Map();
    const extraList = lookup(phraseMap(extra, 'extra'));
    const allowedList = lookup(phraseMap(allowed));
    const search = (words, list) => eachMatch(words, list, (phrase) => found.set(phrase, list.map.get(phrase)));

    let left = MAX_IN_ALL;
    for (const text of everyTextIn(texts)) {
        if (left <= 0) break;
        left -= Math.min(text.length, MAX_TEXT) + 10;
        for (const reading of readingsOf(text)) {
            const words = without(readStars(reading), HARMLESS);
            search(words, MINORS);
            const others = without(words, allowedList);
            search(others, OTHERS);
            search(others, extraList);
        }
    }
    return found;
};
