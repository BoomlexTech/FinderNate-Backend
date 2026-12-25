import test, { mock, before, after } from 'node:test';
import assert from 'node:assert/strict';
import nodemailer from 'nodemailer';

process.env.EMAIL_USER = 'box@findernate.com';
const { sendEmail } = await import('../../src/utils/sendEmail.js');

// The real mail package builds the message; it is handed back instead of sent.
let sent;
const createTransport = nodemailer.createTransport;
before(() => {
    mock.method(nodemailer, 'createTransport', () => {
        const transport = createTransport.call(nodemailer, { jsonTransport: true });
        return { sendMail: async (mail) => { const info = await transport.sendMail(mail); sent = { ...JSON.parse(info.message), envelope: info.envelope }; return info; } };
    });
    mock.method(console, 'error', () => {});
    mock.method(console, 'log', () => {});
});
after(() => mock.restoreAll());

const send = (to, more = {}) => { sent = null; return sendEmail({ to, subject: 'Your code', html: '<p>123456</p>', text: '123456', ...more }); };

test('an email goes to the address given, from the mailbox of the server', async () => {
    const headers = { 'List-Unsubscribe': '<https://findernate.com/off>', 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' };
    assert.equal((await send('asha@example.com', { headers })).success, true);
    assert.deepEqual(sent.envelope, { from: 'box@findernate.com', to: ['asha@example.com'] });
    assert.deepEqual([sent.text, sent.html], ['123456', '<p>123456</p>']);
    assert.deepEqual(sent.headers, headers);

    // ADMIN_ALERT_EMAIL may name several people.
    assert.equal((await send('a@example.com, b@example.com')).success, true);
    assert.deepEqual(sent.envelope.to, ['a@example.com', 'b@example.com']);
});

test('no address in it: it goes to nobody', async () => {
    // A mail server then refuses it ("No recipients defined"); this stand-in does not.
    await send('asha');
    assert.deepEqual(sent?.envelope.to ?? [], []);
});

test('an address hidden inside another one gets nothing', async () => {
    // The old mail package sent this to a@evil.example.
    await send('<"a@evil.example>"@good.example>');
    for (const to of sent?.envelope.to ?? []) assert.match(to, /@good\.example$/);
});

test('a huge made-up address does not hold up the server', async () => {
    const started = performance.now();
    await send('[x]'.repeat(10000));
    await send('a@b.com,'.repeat(4000));
    assert.ok(performance.now() - started < 1000);
});

test('a sender setting that was typed badly does not stop the emails', async () => {
    const before = { from: process.env.EMAIL_FROM, name: process.env.EMAIL_FROM_NAME };
    try {
        let n = 0;
        for (const [from, name] of [
            ['"hello@findernate.com"', 'FinderNate'],
            ['hello@findernate.com;', 'Finder"Nate'],
            ['hello@findernate.com, box@findernate.com', 'FinderNate\\'],
            ['FinderNate <hello@findernate.com>', ''],
            ['FinderNate', 'FinderNate'], // no address in it: the mailbox itself
        ]) {
            process.env.EMAIL_FROM = from;
            process.env.EMAIL_FROM_NAME = name;
            const { sendEmail: again } = await import(`../../src/utils/sendEmail.js?setting=${n++}`);
            sent = null;
            const result = await again({ to: 'asha@example.com', subject: 'Your code', html: '<p>1</p>' });
            assert.equal(result.success, true, from);
            assert.deepEqual(sent.from, { address: n === 5 ? 'box@findernate.com' : 'hello@findernate.com', name: 'FinderNate' }, from);
        }
    } finally {
        for (const [key, value] of [['EMAIL_FROM', before.from], ['EMAIL_FROM_NAME', before.name]]) {
            if (value === undefined) delete process.env[key]; else process.env[key] = value;
        }
    }
});
