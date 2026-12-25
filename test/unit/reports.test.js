import test, { mock, before, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { fakeMongo } from './helpers/fakeMongo.js';
import { run, offline } from './helpers/handlers.js';
import { redisClient } from '../../src/config/redis.config.js';
import Report from '../../src/models/report.models.js';
import { reportContent } from '../../src/controllers/report.controllers.js';
import { getAllReports } from '../../src/controllers/admin/reports.controllers.js';
import { mailNewReports } from '../../src/jobs/reportMail.job.js';

// The apps can report posts, stories, comments and accounts. Everything else (a
// chat message, a review, a group, a sound ...) is a report about the account
// behind it, with a first line that names the thing and its id.

const hex = (n) => n.toString(16).padStart(24, '64b7f0c2a1d3e4f5a6b70000');
const BAD = hex(1);
const ANN = hex(2);
const BEN = hex(3);
const CEM = hex(4);
const CHAT = hex(10);
const M1 = hex(11);
const M2 = hex(12);
const REVIEW = hex(13);
const POST = hex(14);

let db;
let hour;

before(offline);
beforeEach(() => {
    for (const level of ['log', 'warn', 'error']) mock.method(console, level, () => {});
    db = fakeMongo(mock, Object.values(mongoose.models));
    for (const [_id, username] of [[BAD, 'loud'], [ANN, 'ann'], [BEN, 'ben'], [CEM, 'cem']]) {
        db.User.add({ _id, uid: username, username, fullName: username, email: `${username}@example.test`, password: 'x' });
    }
    db.Chat.add({ _id: CHAT, participants: [BAD, ANN], createdBy: ANN });
    db.Message.add({ _id: M1, chatId: CHAT, sender: BAD, message: 'one', timestamp: new Date() });
    db.Message.add({ _id: M2, chatId: CHAT, sender: BAD, message: 'two', timestamp: new Date() });
    db.Post.add({ _id: POST, userId: BAD, postType: 'photo', contentType: 'normal', caption: 'x', media: [] });
    // The hour of the e-mail, as Redis keeps it.
    hour = null;
    mock.method(redisClient, 'set', async (key, _value, _ex, seconds, nx) => {
        assert.deepEqual([key, seconds, nx], ['fn:report-mail', 3600, 'NX']);
        if (hour) return null;
        hour = 'taken';
        return 'OK';
    });
});
afterEach(() => mock.restoreAll());

const report = (who, body) => run(reportContent, { user: { _id: new mongoose.Types.ObjectId(who) }, body: { type: 'user', contentId: BAD, reason: 'harassment', ...body } });
const about = (thing, text = 'Please look at this.') => ({ description: `${thing}\n${text}` });

// ── The line that says what was meant ───────────────────────────────────────

test('the first line reaches the admin as it was sent', async () => {
    const description = `Review ${REVIEW} on the profile of user ${ANN}: "Very bad, ಕೆಟ್ಟ"\nThis is an insult.`;
    assert.equal((await report(ANN, { description })).status, 201);

    mock.method(Report, 'aggregate', async () => []);
    const list = await run(getAllReports, { query: { type: 'user', status: 'pending' } });
    const [shown] = list.body.data.reports;
    assert.equal(shown.description, description);
    assert.equal(shown.reportedUserId.username, 'loud');
    assert.equal(shown.reporterId.username, 'ann');
});

test('one person can report two different things of the same account, each once', async () => {
    for (const body of [about(`Message ${M1} in chat ${CHAT}`), about(`Message ${M2} in chat ${CHAT}`), about(`Review ${REVIEW} on the profile of user ${ANN}: "x"`), { description: 'He is a bot' }]) {
        assert.equal((await report(ANN, body)).status, 201);
    }
    assert.deepEqual(db.Report.rows.map((row) => row.aboutId && String(row.aboutId)), [M1, M2, REVIEW, null]);

    // Again, with another explanation or reason.
    for (const body of [about(`Message ${M1} in chat ${CHAT}`, 'Again!'), { ...about(`Review ${REVIEW.toUpperCase()}`), reason: 'spam' }, { description: 'Still a bot' }, {}]) {
        const again = await report(ANN, body);
        assert.equal(again.status, 409);
        assert.equal(again.error.message, 'You have already reported this user');
    }
    assert.equal(db.Report.rows.length, 4);
});

test('an app that only attaches the message can report two of them as well', async () => {
    const attached = (messageId) => ({ attachedMessages: [{ messageId, text: 'copy' }] });
    assert.equal((await report(ANN, attached(M1))).status, 201);
    assert.equal((await report(ANN, attached(M2))).status, 201);
    assert.equal((await report(ANN, attached(M1))).status, 409);
    assert.deepEqual(db.Report.rows.map((row) => String(row.aboutId)), [M1, M2]);
    // Somebody who is not in that chat cannot name its messages.
    assert.equal((await report(BEN, attached(M1))).status, 201);
    assert.equal(db.Report.rows[2].aboutId, null);
});

test('a report from before this change still counts', async () => {
    db.Report.raw({ reporterId: new mongoose.Types.ObjectId(ANN), reportedUserId: new mongoose.Types.ObjectId(BAD), reportedPostId: null, reportedCommentId: null, reportedStoryId: null, reason: 'spam', status: 'pending' });
    assert.equal((await report(ANN, { description: 'He is a bot' })).status, 409);
    assert.equal((await report(ANN, about(`Message ${M1} in chat ${CHAT}`))).status, 201);
});

test('two taps at the same moment are one report', async () => {
    const twice = await Promise.all([0, 1].map(() => report(ANN, about(`Message ${M1} in chat ${CHAT}`))));
    assert.deepEqual(twice.map((out) => out.status).sort(), [201, 409]);
    assert.equal(db.Report.rows.length, 1);
});

test('a very long text is cut at the end, and a strange one is no crash', async () => {
    const firstLine = `Story comment ${M1} on story ${M2}: "${'a'.repeat(1000)}"`;
    assert.equal((await report(ANN, about(firstLine, 'b'.repeat(20_000)))).status, 201);
    assert.equal(db.Report.rows[0].description.length, 5000);
    assert.ok(db.Report.rows[0].description.startsWith(`${firstLine}\nbbb`));
    for (const [who, description] of [[BEN, { $gt: '' }], [CEM, 42]]) {
        assert.equal((await report(who, { description })).status, 201);
        assert.equal(db.Report.rows.at(-1).description, '');
    }
});

test('posts: one report per person, whatever the text says', async () => {
    assert.equal((await report(ANN, { type: 'post', contentId: POST })).status, 201);
    assert.equal((await report(ANN, { type: 'post', contentId: POST, ...about(`Message ${M1}`) })).status, 409);
    assert.equal(db.Report.rows[0].aboutId, null);
});

// ── When an admin has to look ───────────────────────────────────────────────

const statuses = () => db.Report.rows.map((row) => row.status);

test('three people put an account in the queue, three reports of one person do not', async () => {
    for (const id of [M1, M2, REVIEW]) await report(ANN, about(`Message ${id} in chat ${CHAT}`));
    assert.deepEqual(statuses(), ['pending', 'pending', 'pending']);
    await report(BEN, {});
    assert.deepEqual(new Set(statuses()), new Set(['pending']));
    await report(CEM, {});
    assert.deepEqual(new Set(statuses()), new Set(['under_review']));
});

test('three people put a post in the queue and mark it, with the number of people', async () => {
    for (const who of [ANN, BEN, CEM]) await report(who, { type: 'post', contentId: POST });
    assert.deepEqual(new Set(statuses()), new Set(['under_review']));
    assert.deepEqual([db.Post.rows[0].isReported, db.Post.rows[0].reportCount], [true, 3]);
});

test('one report about child safety is enough, and an admin can list those', async () => {
    await report(BEN, {});
    await report(ANN, { ...about(`Message ${M1} in chat ${CHAT}`), reason: 'childSafety' });
    assert.deepEqual(statuses(), ['under_review', 'under_review']);

    mock.method(Report, 'aggregate', async () => []);
    const reasonsFor = async (reason) => (await run(getAllReports, { query: { reason } })).body.data.reports.map((row) => row.reason);
    assert.deepEqual(await reasonsFor('childSafety'), ['childSafety']);
    assert.deepEqual(await reasonsFor('harassment'), ['harassment']);
    assert.equal((await reasonsFor('nonsense')).length, 2);
});

// ── The e-mail to the admin ─────────────────────────────────────────────────

const outbox = () => {
    const mails = [];
    return { mails, send: async (mail) => { mails.push(mail); return { success: true }; } };
};
const numbers = (mail) => mail.details.map(([, value]) => Number(value));

test('new reports: one e-mail, numbers only', async () => {
    const { mails, send } = outbox();
    assert.deepEqual(await mailNewReports({ send }), { sent: false });
    assert.equal(mails.length, 0);

    await report(ANN, about(`Message ${M1} in chat ${CHAT}`, 'He wrote terrible things'));
    await report(BEN, {});
    assert.deepEqual(await mailNewReports({ send }), { sent: true, reports: 2 });
    assert.equal(mails.length, 1);
    assert.equal(mails[0].subject, '2 new reports to check');
    assert.deepEqual(numbers(mails[0]), [2, 0, 2]);
    assert.doesNotMatch(JSON.stringify(mails[0]), new RegExp(`loud|ann|ben|terrible|${M1}|${BAD}`));
});

test('at most one an hour; the next one is about what came since', async () => {
    const { mails, send } = outbox();
    await report(ANN, {});
    await mailNewReports({ send });
    await report(BEN, {});
    for (let i = 0; i < 5; i += 1) await mailNewReports({ send });
    assert.equal(mails.length, 1);

    hour = null; // an hour later
    await mailNewReports({ send });
    assert.equal(mails.length, 2);
    assert.equal(mails[1].subject, '1 new report to check');
    assert.deepEqual(numbers(mails[1]), [1, 0, 2]);

    hour = null; // nothing new after that
    await mailNewReports({ send });
    assert.equal(mails.length, 2);
    // ... and looking does not use up the hour.
    assert.equal(hour, null);
});

test('two servers send one e-mail', async () => {
    const { mails, send } = outbox();
    await report(ANN, {});
    await Promise.all([mailNewReports({ send }), mailNewReports({ send })]);
    assert.equal(mails.length, 1);
});

test('child safety is in the subject', async () => {
    const { mails, send } = outbox();
    await report(ANN, { reason: 'childSafety' });
    await report(BEN, {});
    await mailNewReports({ send });
    assert.equal(mails[0].subject, 'Child safety: please check 2 new reports now');
    assert.deepEqual(numbers(mails[0]), [2, 1, 2]);
});

test('an e-mail that did not go out is tried again an hour later, with everything in it', async () => {
    const { mails, send } = outbox();
    await report(ANN, {});
    assert.deepEqual(await mailNewReports({ send: async () => ({ success: false, error: 'no address' }) }), { sent: false });
    await report(BEN, {});
    hour = null;
    await mailNewReports({ send });
    assert.deepEqual(numbers(mails[0]), [2, 0, 2]);
});

test('what an admin has dealt with is not mailed', async () => {
    const { mails, send } = outbox();
    await report(ANN, {});
    db.Report.rows[0].status = 'resolved';
    await mailNewReports({ send });
    assert.equal(mails.length, 0);
});
