import test, { mock, before, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import axios from 'axios';
import nodemailer from 'nodemailer';
import jwt from 'jsonwebtoken';
import { fakeMongo } from './helpers/fakeMongo.js';
import { run, offline } from './helpers/handlers.js';
import { User } from '../../src/models/user.models.js';
import { TempUser } from '../../src/models/tempUser.models.js';
import { AuthOtp } from '../../src/models/authOtp.models.js';
import { AcceptanceLog } from '../../src/models/acceptanceLog.models.js';
import { LegalVersion } from '../../src/models/legalVersion.models.js';
import Setting from '../../src/models/settings.models.js';
import { registerUser, verifyRegistrationOTP, resendRegistrationOTP } from '../../src/controllers/user/auth.js';
import { sendPasswordResetOTP } from '../../src/controllers/user/otp.js';
import { normalizePhone, resolveAllUsersByIdentifier, resolveUserByIdentifier, signupPhoneOf } from '../../src/controllers/user/_helpers.js';
import { SERVER_CAPABILITIES } from '../../src/constants/serverCapabilities.js';

// Apple: a phone number may not be asked for when it is not needed, and may not
// be shown to others without the person knowing.

let db;
let mails;
let sms;

before(async () => {
    await offline();
    Object.assign(process.env, {
        ACCESS_TOKEN_SECRET: 'test', ACCESS_TOKEN_EXPIRY: '1h', REFRESH_TOKEN_SECRET: 'test', REFRESH_TOKEN_EXPIRY: '1h',
    });
});

beforeEach(() => {
    for (const level of ['log', 'warn', 'error']) mock.method(console, level, () => {});
    db = fakeMongo(mock, [User, TempUser, AuthOtp, AcceptanceLog, LegalVersion, Setting]);
    mails = [];
    mock.method(nodemailer, 'createTransport', () => ({ sendMail: async (mail) => { mails.push(mail); return { messageId: 'test' }; } }));
    sms = [];
    mock.method(axios, 'get', async (url, { params }) => { sms.push(params); return { data: { return: true } }; });
});
afterEach(() => mock.restoreAll());

const form = (over = {}) => ({
    fullName: 'Asha Rao', username: 'asha.rao', email: 'asha@example.test',
    password: 'Secret123', confirmPassword: 'Secret123', dateOfBirth: '1995-04-02',
    termsAccepted: true, otpMethod: 'email', ...over,
});
const codeIn = (mail) => mail.text.match(/Your code: (\d{6})/)[1];
/** The minute between two codes has passed. */
const aMinuteLater = () => { for (const row of db.AuthOtp.rows) row.retryAfter = new Date(Date.now() - 1000); };

test('email sign-up without a phone number: the account has none, not an empty one', async () => {
    const started = await run(registerUser, { body: form() });
    assert.equal(started.status, 200);
    assert.deepEqual(started.body.data, { phone: '', email: 'asha@example.test', otpMethod: 'email' });
    assert.equal(sms.length, 0);

    const done = await run(verifyRegistrationOTP, { body: { email: 'asha@example.test', otp: codeIn(mails[0]), otpMethod: 'email' } });
    assert.equal(done.status, 201);

    const [account] = db.User.rows;
    assert.equal('phoneNumber' in account, false);
    assert.equal(account.isPhoneNumberHidden, true);
    assert.equal(account.isEmailVerified, true);
    assert.equal(account.isPhoneVerified, false);
    assert.equal(db.TempUser.rows.length, 0);

    // The token is a normal one, without a number in it.
    const claims = jwt.verify(done.body.data.accessToken, 'test');
    assert.equal(claims.username, 'asha.rao');
    assert.equal('phoneNumber' in claims, false);
});

test('the country code alone, an empty text and no field at all are all "no number"', async () => {
    for (const phone of ['', '   ', '+91', '91', '+1', '+1684', null, undefined]) assert.equal(signupPhoneOf(phone), '', String(phone));
    for (const phone of ['9876543210', '+919876543210', '+91 98765 43210', '+14155552671']) assert.equal(signupPhoneOf(phone), normalizePhone(phone));

    const started = await run(registerUser, { body: form({ phoneNumber: '+91' }) });
    assert.equal(started.status, 200);
    assert.equal(db.TempUser.rows[0].phoneNumber ?? null, null);
    // What the app's code screen would send back.
    const done = await run(verifyRegistrationOTP, { body: { phone: '+91', email: 'asha@example.test', otp: codeIn(mails[0]), otpMethod: 'email' } });
    assert.equal(done.status, 201);
    assert.equal('phoneNumber' in db.User.rows[0], false);
});

test('two people without a number do not share a sign-up', async () => {
    await run(registerUser, { body: form() });
    await run(registerUser, { body: form({ fullName: 'Ravi Kumar', username: 'ravi', email: 'ravi@example.test' }) });
    assert.equal(db.TempUser.rows.length, 2);

    const first = await run(verifyRegistrationOTP, { body: { phone: '', email: 'asha@example.test', otp: codeIn(mails[0]), otpMethod: 'email' } });
    const second = await run(verifyRegistrationOTP, { body: { phone: '', email: 'ravi@example.test', otp: codeIn(mails[1]), otpMethod: 'email' } });
    assert.equal(first.status, 201);
    assert.equal(second.status, 201);
    assert.deepEqual(db.User.rows.map((row) => [row.username, row.fullName]), [['asha.rao', 'Asha Rao'], ['ravi', 'Ravi Kumar']]);
});

test('signing up again without a number replaces the earlier attempt', async () => {
    await run(registerUser, { body: form() });
    aMinuteLater();
    await run(registerUser, { body: form({ username: 'asha_rao' }) });
    assert.equal(db.TempUser.rows.length, 1);
    await run(verifyRegistrationOTP, { body: { email: 'asha@example.test', otp: codeIn(mails[1]), otpMethod: 'email' } });
    assert.equal(db.User.rows[0].username, 'asha_rao');
});

test('nobody else can put their password behind a code that is already on its way', async () => {
    await run(registerUser, { body: form() });
    // Somebody who knows the address: at once, without a number ...
    const refused = await run(registerUser, { body: form({ username: 'intruder', password: 'Intruder1', confirmPassword: 'Intruder1' }) });
    assert.equal(refused.status, 429);
    // ... or with a number of their own.
    await run(registerUser, { body: form({ username: 'intruder', password: 'Intruder1', confirmPassword: 'Intruder1', phoneNumber: '+919876500000', otpMethod: 'phone' }) });

    await run(verifyRegistrationOTP, { body: { email: 'asha@example.test', otp: codeIn(mails[0]), otpMethod: 'email' } });
    const account = await User.findOne({ email: 'asha@example.test' });
    assert.equal(account.username, 'asha.rao');
    assert.equal(await account.isPasswordCorrect('Secret123'), true);
});

test('the code goes to one address, never to a list', async () => {
    for (const email of ['a@example.test,b@example.test', 'a@example.test; b@example.test', 'a@example.test b@example.test',
        '"A" <a@example.test>', 'asha', 'asha@example', `${'a'.repeat(250)}@example.test`, `a@${'.'.repeat(200000)}@`]) {
        const refused = await run(registerUser, { body: form({ email }) });
        assert.equal(refused.error?.statusCode ?? refused.status, 400, email.slice(0, 40));
    }
    assert.equal(mails.length, 0);
    assert.equal(db.TempUser.rows.length, 0);

    await run(registerUser, { body: form({ email: ' Asha.Rao+shop@mail.example.co.in ' }) });
    assert.deepEqual(mails.map((m) => m.to), ['asha.rao+shop@mail.example.co.in']);
});

test('a code by SMS still needs a number', async () => {
    const without = await run(registerUser, { body: form({ otpMethod: 'phone' }) });
    assert.equal(without.status, 400);
    assert.equal(without.error.message, 'All fields are required');
    // Apps from before the choice name no method at all.
    const old = await run(registerUser, { body: form({ otpMethod: undefined }) });
    assert.equal(old.status, 400);
    assert.equal(db.TempUser.rows.length, 0);
    assert.equal(db.AuthOtp.rows.length, 0);
});

test('with a number everything works as before, and the number starts hidden', async () => {
    const started = await run(registerUser, { body: form({ otpMethod: 'phone', phoneNumber: '9876543210' }) });
    assert.equal(started.status, 200);
    assert.equal(started.body.data.phone, '+919876543210');
    assert.equal(sms.length, 1);
    assert.equal(sms[0].numbers, '9876543210');
    assert.equal(db.TempUser.rows[0].phoneNumber, '+919876543210');

    const otp = sms[0].variables_values.replace('|', '');
    const done = await run(verifyRegistrationOTP, { body: { phone: '+919876543210', otp } });
    assert.equal(done.status, 201);
    const [account] = db.User.rows;
    assert.equal(account.phoneNumber, '+919876543210');
    assert.equal(account.isPhoneVerified, true);
    assert.equal(account.isPhoneNumberHidden, true);
    assert.equal(done.body.data.user.isPhoneNumberHidden, true);
});

test('email code with a number: the number is kept, and is the key as before', async () => {
    await run(registerUser, { body: form({ phoneNumber: '+919876543210' }) });
    assert.equal(db.TempUser.rows[0].phoneNumber, '+919876543210');
    const done = await run(verifyRegistrationOTP, { body: { phone: '+919876543210', email: 'asha@example.test', otp: codeIn(mails[0]), otpMethod: 'email' } });
    assert.equal(done.status, 201);
    assert.equal(db.User.rows[0].phoneNumber, '+919876543210');
    assert.equal(db.User.rows[0].isEmailVerified, true);
});

test('sending the code again without a number: by email, never by SMS', async () => {
    await run(registerUser, { body: form() });
    aMinuteLater();
    const again = await run(resendRegistrationOTP, { body: { phone: '+91', email: 'asha@example.test' } });
    assert.equal(again.status, 200);
    assert.deepEqual([again.body.data.otpMethod, again.body.data.phone], ['email', '']);
    assert.equal(mails.length, 2);

    aMinuteLater();
    const bySms = await run(resendRegistrationOTP, { body: { email: 'asha@example.test', otpMethod: 'phone' } });
    assert.equal(bySms.status, 400);
    assert.match(bySms.error.message, /no phone number on this sign-up/);
    assert.equal(sms.length, 0);
    assert.equal(db.AuthOtp.rows.filter((row) => row.type === 'phone').length, 0);

    const done = await run(verifyRegistrationOTP, { body: { email: 'asha@example.test', otp: codeIn(mails[1]), otpMethod: 'email' } });
    assert.equal(done.status, 201);
});

test('a lost code cannot be asked for without an address or a number', async () => {
    assert.equal((await run(resendRegistrationOTP, { body: {} })).status, 400);
    assert.equal((await run(resendRegistrationOTP, { body: { phone: '+91' } })).status, 400);
    assert.equal((await run(verifyRegistrationOTP, { body: { phone: '+91', otp: '123456', otpMethod: 'email' } })).status, 400);
    assert.equal((await run(verifyRegistrationOTP, { body: { phone: '+91', otp: '123456' } })).status, 404);
});

test('accounts without a number are never found by one', async () => {
    db.User.raw({ uid: '1', username: 'no.number', email: 'a@example.test', password: 'x', fullName: 'A' });
    db.User.raw({ uid: '2', username: 'empty', email: 'b@example.test', password: 'x', fullName: 'B', phoneNumber: '' });
    db.User.raw({ uid: '3', username: 'ravi', email: 'c@example.test', password: 'x', fullName: 'C', phoneNumber: '9876543210' });
    for (const typed of ['9876543210', '+919876543210', '919876543210']) {
        assert.deepEqual((await resolveAllUsersByIdentifier(typed)).map((user) => user.username), ['ravi']);
        assert.equal((await resolveUserByIdentifier(typed)).username, 'ravi');
    }
    for (const typed of ['', '+91', '0', '0000000000']) {
        assert.deepEqual(await resolveAllUsersByIdentifier(typed), [], typed);
        assert.equal(await resolveUserByIdentifier(typed), null, typed);
    }
    // Asking for a new password goes by email for them.
    const reset = await run(sendPasswordResetOTP, { body: { email: 'no.number' } });
    assert.equal(reset.status, 200);
    assert.equal(mails[0].to, 'a@example.test');
});

test('older accounts keep showing their number: only sign-up stores the new choice', () => {
    assert.equal(User.hydrate({ _id: '64b7f0c2a1d3e4f5a6b7c8d9', username: 'old' }).isPhoneNumberHidden, false);
    assert.equal(new User({}).isPhoneNumberHidden, false);
});

test('the app can ask whether this server takes a sign-up without a number', () => {
    assert.ok(SERVER_CAPABILITIES.includes('signup-phone-optional'));
});
