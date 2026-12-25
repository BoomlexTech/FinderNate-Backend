import { ApiError } from '../utils/ApiError.js';
import {
    compatPathOf,
    compatPicturesAreMade,
    convertForOlderPhones,
    isStored,
    readStoredPicture,
    storeCompatPicture,
} from '../utils/bunny.js';

/**
 * The twin of an AVIF picture, for a phone that cannot show AVIF and did not find
 * one on the CDN (see "Pictures for older phones" in utils/bunny.js).
 *
 * Anybody may ask, because guests see the feed too. So that nobody can keep the
 * server busy with it:
 *  - a picture is converted once. After that its twin is in storage, and phones
 *    get it from the CDN without asking here;
 *  - no more than two are read and converted at the same time. Whoever has waited
 *    for a few seconds is told to come back later;
 *  - a picture that is not there, or cannot be converted, is not looked at again
 *    for a while.
 */
const AT_ONCE = 2;
const PATIENCE_MS = 5 * 1000;
const NO_USE_FOR_MS = 10 * 60 * 1000;
const NO_USE_MAX = 10 * 1000;

const tryLater = () => new ApiError(503, 'This picture is not ready yet. Please try again in a moment.');
const notFound = () => new ApiError(404, 'This picture does not exist.');

let running = 0;
const waiting = [];

/** Does [work] when it is its turn, or throws a 503 when that takes too long. */
const inTurn = async (work) => {
    if (running < AT_ONCE) {
        running += 1;
    } else {
        await new Promise((resolve, reject) => {
            const start = () => { clearTimeout(timer); resolve(); };
            const timer = setTimeout(() => {
                waiting.splice(waiting.indexOf(start), 1);
                reject(tryLater());
            }, PATIENCE_MS);
            waiting.push(start);
        });
    }
    try {
        return await work();
    } finally {
        const startNext = waiting.shift();
        if (startNext) startNext();
        else running -= 1;
    }
};

/** Path → until when there is no use in looking at the picture again. */
const noUse = new Map();

const giveUpOn = (filePath) => {
    if (noUse.size >= NO_USE_MAX) noUse.delete(noUse.keys().next().value);
    noUse.set(filePath, Date.now() + NO_USE_FOR_MS);
    return notFound();
};

const make = async (filePath) => {
    const avif = await readStoredPicture(filePath);
    if (!avif) throw giveUpOn(filePath);
    try {
        return await convertForOlderPhones(avif);
    } catch (error) {
        console.warn(`[compat-picture] ${filePath} cannot be converted: ${error.message}`);
        throw giveUpOn(filePath);
    }
};

const findOrMake = async (filePath) => {
    try {
        // Whether it is there at all is asked before it takes a turn. Otherwise somebody
        // who asks for made-up names would keep everybody else waiting.
        const [exists, stored] = await Promise.all([isStored(filePath), readStoredPicture(compatPathOf(filePath))]);
        if (!exists) throw giveUpOn(filePath);
        if (stored) return { webp: stored, isNew: false };
        if (!(await compatPicturesAreMade())) throw tryLater();
        return { webp: await inTurn(() => make(filePath)), isNew: true };
    } catch (error) {
        if (error instanceof ApiError) throw error;
        console.warn(`[compat-picture] ${filePath} could not be read from storage: ${error.message}`);
        throw tryLater();
    }
};

const store = async (filePath, { webp, isNew }) => {
    if (!isNew) return;
    try {
        await storeCompatPicture(filePath, webp);
    } catch (error) {
        console.warn(`[compat-picture] the one for ${filePath} was not stored: ${error.message}`);
    }
};

/** Path → the work on its twin, until the twin is stored. */
const underway = new Map();

/** The twin of the picture at [filePath] in storage, as a buffer with a WebP. */
export const compatPicture = async (filePath) => {
    if (noUse.get(filePath) > Date.now()) throw notFound();
    if (!underway.has(filePath)) {
        const work = findOrMake(filePath);
        underway.set(filePath, work);
        // The phone does not wait for the storage. Until the twin is there, whoever
        // asks for the same picture gets this one.
        work.then((found) => store(filePath, found), () => {}).finally(() => underway.delete(filePath));
    }
    return (await underway.get(filePath)).webp;
};
