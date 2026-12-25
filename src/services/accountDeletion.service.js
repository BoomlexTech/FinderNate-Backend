import { AcceptanceLog } from '../models/acceptanceLog.models.js';
import AdCampaign from '../models/adCampaign.models.js';
import BinItem from '../models/binItem.models.js';
import Business from '../models/business.models.js';
import BusinessViewDaily from '../models/businessViewDaily.models.js';
import Chat from '../models/chat.models.js';
import Draft from '../models/draft.models.js';
import E2eeBackup from '../models/e2eeBackup.models.js';
import E2eeDevice from '../models/e2eeDevice.models.js';
import EnhanceUsage from '../models/enhanceUsage.models.js';
import FileRemoval from '../models/fileRemoval.models.js';
import Media from '../models/mediaUser.models.js';
import MediaEdit from '../models/mediaEdit.models.js';
import Message from '../models/message.models.js';
import NotInterested from '../models/notInterested.models.js';
import Order from '../models/order.models.js';
import PaidListing from '../models/paidListing.models.js';
import PaymentLink from '../models/paymentLink.models.js';
import Post from '../models/userPost.models.js';
import PostBoost from '../models/postBoost.models.js';
import ProfileVisit from '../models/profileVisit.models.js';
import Reel from '../models/reels.models.js';
import Report from '../models/report.models.js';
import SaveCollection from '../models/saveCollection.models.js';
import SavedSound from '../models/savedSound.models.js';
import Sound from '../models/sound.models.js';
import StickerResponse from '../models/stickerResponse.models.js';
import Story from '../models/story.models.js';
import StoryComment from '../models/storyComment.models.js';
import { User } from '../models/user.models.js';
import UserDevice from '../models/userDevice.models.js';
import { redisClient } from '../config/redis.config.js';
import { issuedKey } from '../controllers/draft.controllers.js';
import { sendAdminAlert } from '../utils/adminAlert.utils.js';
import { getSettingValue } from '../utils/appSettings.utils.js';
import { deleteFromBunny, isTwinLeftBehind, storedFilesIn } from '../utils/bunny.js';

/**
 * What goes with an account besides the rows deleteAccount lists itself
 * (controllers/user/profile.js): the person's files, and the rows of newer
 * features.
 *
 * Files are not removed while the person waits. The links are written to a queue
 * before the rows that hold them are deleted, and removeDueFiles works through it
 * (jobs/fileRemoval.job.js), again and again if the storage does not answer. The
 * version of a picture for older phones is not on the list: deleteFromBunny removes
 * it together with the picture.
 *
 * One rule decides about every file: it is only removed when nothing links to it
 * any more. So whatever somebody else still uses stays, without anybody having to
 * work out whose it is: a photo they forwarded, a post in their story, a sound
 * under their vibe, the pictures and proofs of an order, a message they reported.
 *
 * The small pictures on cards in chats (a shared post, a product, a story that was
 * answered) are previews of the thing itself and do not count, as when a single
 * post is deleted.
 */

const mediaIn = (list) => ['url', 'thumbnailUrl', 'additionalMedia.url', 'additionalMedia.thumbnailUrl'].map((field) => `${list}.${field}`);
const IN_MESSAGES = ['mediaUrl', 'message', 'e2eeBlobUrls'];

/**
 * Every place that links to a stored file.
 *
 *  - owner     the field that says whose row it is; without one it is nobody's
 *              own and stays when an account goes
 *  - own       which of the owner's rows brought their files along
 *  - fields    the files of the row
 *  - borrowed  files of something else that the row still needs
 *  - needs     which rows still need their files; all of them if left out
 *
 * A new field for a file belongs in here: test/unit/account-deletion.test.js
 * looks through the models and fails when one is missing.
 */
export const LINKS = [
    { model: User, owner: '_id', fields: ['profileImageUrl'] },
    { model: Business, owner: 'userId', fields: ['logoUrl', 'documents.documentUrl', 'bankDetails.paymentQRCode'] },
    { model: Post, owner: 'userId', fields: [...mediaIn('media'), 'customization.product.images'], borrowed: ['music.audioUrl'] },
    { model: Reel, owner: 'userId', fields: ['videoUrl', 'thumbnailUrl'] },
    // A story that reposts a post shows that post's file, not one of its own.
    { model: Story, owner: 'userId', own: { 'sharedPost.postId': null }, fields: ['mediaUrl'], borrowed: ['sharedPost.thumbnailUrl', 'music.audioUrl'] },
    {
        model: BinItem,
        owner: 'userId',
        own: { 'doc.sharedPost.postId': null },
        fields: [...mediaIn('doc.media'), 'doc.customization.product.images', 'doc.mediaUrl'],
        borrowed: ['doc.sharedPost.thumbnailUrl', 'doc.music.audioUrl'],
    },
    { model: Draft, owner: 'userId', fields: ['media.url', 'media.thumbnailUrl'] },
    { model: MediaEdit, owner: 'userId', fields: ['result.url', 'result.thumbnailUrl', 'result.coverUrl'] },
    // The apps send some files as a link in the text.
    { model: Message, owner: 'sender', fields: IN_MESSAGES },
    { model: AdCampaign, owner: 'userId', fields: ['creative.mediaUrl'] },
    { model: PaymentLink, owner: 'sellerId', fields: ['productDetails.images'], needs: { status: 'active' } },
    { model: Sound, owner: 'ownerId', fields: ['audioUrl', 'coverUrl'] },
    { model: Media, owner: 'uploadedBy', fields: ['url', 'thumbnailUrl'] },
    { model: Chat, fields: ['groupImage'] },
    {
        model: Order,
        fields: [
            'productDetails.images', 'shippingInfo.packingVideoUrl', 'shippingInfo.packingImages', 'buyerProof.paymentScreenshot',
            'buyerProof.openingVideoUrl', 'dispute.evidence', 'dispute.disputeVideoUrl',
        ],
    },
    { model: Report, fields: ['attachedMessages.mediaUrl'], needs: { status: { $in: ['pending', 'under_review'] } } },
];

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Until then the rows of the account are gone, so they no longer count as a use. */
const FIRST_LOOK_AFTER = 10 * MINUTE;

/**
 * Writes down every file of an account. Must run before its rows are deleted, and
 * if it fails the account must not be deleted. Returns how many there are.
 */
export const queueFilesOfAccount = async (userId) => {
    const files = new Map();
    // Only `message` of a chat message is a text with a link in it.
    const take = ({ message, ...links }) => {
        for (const [name, link] of [...storedFilesIn(message), ...storedFilesIn(links, { alone: true })]) files.set(name, link);
    };
    const takeFrom = async (model, filter, fields) => {
        for await (const row of model.find(filter).select(fields).lean().cursor()) take(row);
    };

    for (const { model, owner, own, fields } of LINKS) {
        if (owner) await takeFrom(model, { [owner]: userId, ...own }, fields);
    }
    // Chats nobody else is left in are deleted too, with what others sent there.
    const alone = await Chat.find({ participants: [userId] }).select('groupImage').lean();
    take(alone);
    await takeFrom(Message, { chatId: { $in: alone.map((chat) => chat._id) } }, IN_MESSAGES);
    // Uploaded for a draft that was not saved in the end.
    try { take(await redisClient.smembers(issuedKey(userId))); } catch { /* those can not be found then */ }

    const nextAttemptAt = new Date(Date.now() + FIRST_LOOK_AFTER);
    if (files.size) await FileRemoval.insertMany([...files.values()].map((url) => ({ url, nextAttemptAt })));
    return files.size;
};

/** Rows that are only about this person, or about their stories and profile. */
const OWN_ROWS = [
    [BinItem, 'userId'], [MediaEdit, 'userId'], [Media, 'uploadedBy'],
    [AdCampaign, 'userId'], [PostBoost, 'userId'], [BusinessViewDaily, 'businessUserId'],
    [UserDevice, 'userId'], [E2eeDevice, 'userId'], [E2eeBackup, 'userId'],
    [SaveCollection, 'userId'], [SavedSound, 'userId'], [NotInterested, 'userId'], [EnhanceUsage, 'userId'],
    [ProfileVisit, 'visitorId'], [ProfileVisit, 'profileUserId'],
    [StoryComment, 'userId'], [StoryComment, 'storyOwnerId'], [StickerResponse, 'userId'], [StickerResponse, 'storyOwnerId'],
];

/**
 * The audio of their vibes. Where somebody else plays it, it stays for them, but
 * without the name and the cover; the sound maintenance (jobs/phase5.job.js)
 * deletes it once nobody does.
 */
const letGoOfSounds = async (userId) => {
    const sounds = await Sound.distinct('_id', { ownerId: userId });
    if (!sounds.length) return;
    const playing = { 'music.soundId': { $in: sounds } };
    const played = [...await Post.distinct('music.soundId', playing), ...await Story.distinct('music.soundId', playing)];
    const nameless = { $set: { 'music.artist': '', 'music.coverUrl': '' } };
    await Promise.all([
        Sound.deleteMany({ _id: { $in: sounds, $nin: played } }),
        SavedSound.deleteMany({ soundId: { $in: sounds, $nin: played } }),
        Sound.updateMany({ _id: { $in: played } }, { $set: { status: 'removed', artist: '', coverUrl: '' }, $unset: { ownerId: 1 } }),
        Post.updateMany(playing, nameless),
        Story.updateMany(playing, nameless),
    ]);
};

/** Runs after the account's posts and stories are gone. Never throws. */
export const deleteRemainingRows = async (userId) => {
    const results = await Promise.allSettled([
        ...OWN_ROWS.map(([model, field]) => model.deleteMany({ [field]: userId })),
        // These stay with the payments they belong to, but nobody can pay any more.
        PaymentLink.updateMany({ sellerId: userId, status: 'active' }, { $set: { status: 'cancelled' } }),
        PaidListing.updateMany({ userId, status: { $in: ['flagged', 'awaiting_payment', 'active'] } }, { $set: { status: 'cancelled' } }),
        // Which terms were accepted, and when, belongs to the orders. From where does not.
        AcceptanceLog.updateMany({ userId }, { $set: { ipAddress: null, userAgent: null } }),
        letGoOfSounds(userId),
    ]);
    for (const { reason } of results) if (reason) console.error('[deleteAccount] some rows are left:', reason.message);
};

// ── Removing the files ──────────────────────────────────────────────────────

const BATCH = 50;
const MAX_PER_RUN = 500;
const STORAGE_IS_DOWN_AFTER = 5; // failures one after the other
// A file somebody still uses is looked at again every week for three months:
// longer than a story, a disappearing message or the Bin lasts.
const LOOK_AGAIN_AFTER = 7 * DAY;
const LOOKS = 13;
const TELL_ADMIN_AFTER = 8; // failures of the same file, about three days
const MAIL_KEY = 'fn:file-removal-mail';

/** The names of the files among [links] that something still links to. */
const namesInUse = async (links) => {
    const names = [...storedFilesIn(links).keys()];
    const used = new Set();
    if (!names.length) return used;
    // By name alone: an old row may have the same file under another address.
    const anyOfThem = { $regex: names.join('|') };
    for (const { model, fields, borrowed = [], needs = {} } of LINKS) {
        const all = [...fields, ...borrowed];
        const rows = await model.find({ ...needs, $or: all.map((field) => ({ [field]: anyOfThem })) }).select(all).lean();
        const text = JSON.stringify(rows);
        for (const name of names) if (text.includes(name)) used.add(name);
    }
    return used;
};

/**
 * The next files that are due. Taking one also puts it off by an hour, so a
 * second server does not take it as well, and if this one is stopped half way the
 * file simply comes up again.
 */
const takeDue = async () => {
    const rows = [];
    while (rows.length < BATCH) {
        const now = Date.now();
        const row = await FileRemoval.findOneAndUpdate(
            { nextAttemptAt: { $lte: new Date(now) } },
            { $set: { nextAttemptAt: new Date(now + HOUR) } },
            { sort: { nextAttemptAt: 1 }, new: true }
        ).lean();
        if (!row) break;
        rows.push(row);
    }
    return rows;
};

const lookAgainLater = (row) => (row.timesInUse + 1 >= LOOKS
    ? FileRemoval.deleteOne({ _id: row._id })
    : FileRemoval.updateOne({ _id: row._id }, { $inc: { timesInUse: 1 }, $set: { nextAttemptAt: new Date(Date.now() + LOOK_AGAIN_AFTER) } }));

// On 20 July 2026 the pictures there were converted to AVIF. Their first versions
// stayed in storage under the same name (tools/migrate-images-to-avif.mjs), and
// nothing links to them any more.
const CONVERTED_ON = Date.parse('2026-07-20');
const withFirstVersion = (link, name) => (link.endsWith('.avif') && Number(name.slice(0, 13)) < CONVERTED_ON
    ? [link, ...['jpg', 'jpeg', 'png', 'webp'].map((ending) => link.replace(/avif$/, ending))]
    : [link]);

const tryAgainLater = (row, error) => FileRemoval.updateOne({ _id: row._id }, {
    $inc: { failures: 1 },
    $set: { lastError: String(error?.message).slice(0, 300), nextAttemptAt: new Date(Date.now() + Math.min(HOUR * 2 ** row.failures, DAY)) },
});

/** At most one e-mail a week, however many files are stuck. */
const tellAdminAboutStuckFiles = async (send) => {
    const stuck = await FileRemoval.findOne({ failures: { $gte: TELL_ADMIN_AFTER } }).lean();
    if (!stuck || (await redisClient.set(MAIL_KEY, '1', 'EX', (7 * DAY) / 1000, 'NX')) !== 'OK') return;
    await send({
        subject: 'Files of deleted accounts could not be removed',
        title: 'Files of deleted accounts could not be removed',
        intro: 'People who deleted their account were promised that their files go too. The server has tried for about three days and goes on once a day.',
        details: [
            ['Files waiting', String(await FileRemoval.countDocuments({ failures: { $gte: TELL_ADMIN_AFTER } }))],
            ['Last answer', stuck.lastError],
        ],
        footer: 'If the last answer has a 401 in it, the key of the file storage is no longer valid. The files go by themselves once the storage answers again.',
    });
};

/**
 * One run through the files that are due. Off while ACCOUNT_FILE_REMOVAL_ENABLED
 * is false in admin; the files then wait.
 */
export const removeDueFiles = async ({ remove = deleteFromBunny, send = sendAdminAlert } = {}) => {
    const done = { removed: 0, stillUsed: 0, failed: 0 };
    if ((await getSettingValue('ACCOUNT_FILE_REMOVAL_ENABLED', true)) === false) return done;

    let failedInARow = 0;
    for (let seen = 0; seen < MAX_PER_RUN && failedInARow < STORAGE_IS_DOWN_AFTER; seen += BATCH) {
        const batch = await takeDue();
        if (!batch.length) break;
        let used;
        try {
            used = await namesInUse(batch.map((row) => row.url));
        } catch (error) {
            // Not knowing whether a file is used is not the same as unused.
            for (const row of batch) await tryAgainLater(row, error);
            done.failed += batch.length;
            break;
        }
        for (const row of batch) {
            const [name] = storedFilesIn(row.url).keys();
            try {
                // A version for older phones never outlives its picture, whatever still links to that.
                if (used.has(name) && !(await isTwinLeftBehind(row.url))) {
                    await lookAgainLater(row);
                    done.stillUsed += 1;
                    continue;
                }
                // Without its name nobody can tell whether it is still used.
                if (!name) throw new Error('The address of the storage has changed since');
                for (const link of withFirstVersion(row.url, name)) await remove(link);
                await FileRemoval.deleteOne({ _id: row._id });
                done.removed += 1;
                failedInARow = 0;
            } catch (error) {
                await tryAgainLater(row, error);
                done.failed += 1;
                failedInARow += 1;
                if (failedInARow === STORAGE_IS_DOWN_AFTER) break;
            }
        }
    }
    if (done.failed) await tellAdminAboutStuckFiles(send);
    return done;
};
