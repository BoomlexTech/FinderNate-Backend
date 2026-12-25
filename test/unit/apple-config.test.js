import test, { mock, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'fs';
import {
    AppStoreServerAPIClient, APIException, SignedDataVerifier, VerificationException, VerificationStatus,
} from '@apple/app-store-server-library';
import {
    APPLE_ROOT_CERTIFICATES, APPLE_TIMEOUT_MS, appStore, createAppStoreVerifier, findSubscriptionInStatuses, fromApple,
    isAppStoreConfigured, isEnvironmentAllowed, localPurchasesAllowed, sandboxAllowedFor,
} from '../../src/config/appStore.config.js';
import { iosPurchasesOn } from '../../src/utils/iosPurchases.utils.js';
import { clearSettingCache } from '../../src/utils/appSettings.utils.js';
import Setting from '../../src/models/settings.models.js';
import { ALICE, APP_ID, BOB, BUNDLE_ID, configured, fakeAppleSigner, setAppleEnv, throwawayKey, transaction, renewalInfo } from './helpers/apple.js';

// Apple In-App Purchase: settings, signatures and environments. Apple's own
// library does the checking here; only the certificates are made up.

let restoreEnv = () => {};
const env = (values) => { restoreEnv(); restoreEnv = setAppleEnv(values); };
afterEach(() => { mock.restoreAll(); mock.timers.reset(); clearSettingCache(); restoreEnv(); restoreEnv = () => {}; });

const quiet = () => {
    const lines = [];
    mock.method(fs, 'appendFileSync', (file, entry) => { lines.push(entry); });
    for (const level of ['log', 'warn', 'error']) mock.method(console, level, (...args) => { lines.push(args.map(String).join(' ')); });
    return lines;
};

const apple = fakeAppleSigner();
const verifier = (over = {}) => createAppStoreVerifier({
    roots: apple.roots, bundleId: BUNDLE_ID, appAppleId: APP_ID, onlineChecks: false, ...over,
});
const refusal = async (promise) => {
    try { await promise; } catch (error) { return error; }
    return assert.fail('should have been refused');
};

// ── Settings ────────────────────────────────────────────────────────────────

test('nothing set: not configured, silent, and nothing throws', async () => {
    env({});
    const lines = quiet();
    assert.equal(isAppStoreConfigured(), false);
    assert.deepEqual(lines, []);
    // Used anyway, it is a temporary failure and not "this purchase is no good".
    const error = await refusal(appStore.verifyTransaction('anything'));
    assert.equal(error.name, 'AppStoreError');
    assert.equal(error.temporary, true);
});

test('all four settings are needed, and a half-finished set-up says which one is missing', () => {
    const lines = quiet();
    env(configured());
    assert.equal(isAppStoreConfigured(), true);

    for (const name of ['APPLE_APP_ID', 'APPLE_IAP_ISSUER_ID', 'APPLE_IAP_KEY_ID', 'APPLE_IAP_PRIVATE_KEY']) {
        env(configured({ [name]: undefined }));
        lines.length = 0;
        assert.equal(isAppStoreConfigured(), false, name);
        assert.equal(lines.length, 1);
        assert.match(lines[0], new RegExp(name));
    }
    env(configured({ APPLE_APP_ID: 'com.findernate.app' }));
    assert.equal(isAppStoreConfigured(), false, 'the app id is a number');
});

test('the key is taken as the file, as base64 of it, or with \\n written out', () => {
    quiet();
    const pem = throwawayKey();
    for (const value of [pem, Buffer.from(pem).toString('base64'), pem.replace(/\n/g, '\\n')]) {
        env(configured({ APPLE_IAP_PRIVATE_KEY: value }));
        assert.equal(isAppStoreConfigured(), true, value.slice(0, 12));
    }
});

test('something that is not an App Store key is not a set-up, and is never printed', () => {
    const lines = quiet();
    const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
    for (const value of ['not a key', rsa, '-----BEGIN PRIVATE KEY-----\nQUJD\n-----END PRIVATE KEY-----']) {
        env(configured({ APPLE_IAP_PRIVATE_KEY: value, APPLE_IAP_KEY_ID: 'SECRETISH1' }));
        assert.equal(isAppStoreConfigured(), false);
    }
    assert.ok(lines.length > 0);
    for (const line of lines) {
        assert.match(line, /APPLE_IAP_PRIVATE_KEY/);
        assert.doesNotMatch(line, /BEGIN|QUJD|not a key|SECRETISH1/);
    }
});

test('the root certificates in the repository are the ones Apple publishes', () => {
    assert.deepEqual(Object.keys(APPLE_ROOT_CERTIFICATES), ['AppleRootCA-G2.cer', 'AppleRootCA-G3.cer']);
    for (const [file, sha256] of Object.entries(APPLE_ROOT_CERTIFICATES)) {
        const der = fs.readFileSync(new URL(`../../src/config/apple/${file}`, import.meta.url));
        assert.equal(crypto.createHash('sha256').update(der).digest('hex'), sha256, file);
        const certificate = new crypto.X509Certificate(der);
        assert.match(certificate.subject, new RegExp(`CN=Apple Root CA - ${file.slice(12, 14)}`));
        assert.equal(certificate.subject, certificate.issuer);
        assert.equal(certificate.ca, true);
        assert.ok(new Date(certificate.validTo) > new Date('2039-01-01'));
    }
});

// ── The admin switch ────────────────────────────────────────────────────────

test('iPhone purchases are on only when Apple is set up AND an admin switched them on', async () => {
    quiet();
    const admin = (value) => {
        clearSettingCache();
        mock.method(Setting, 'findOne', () => ({ select: () => ({ lean: async () => (value === undefined ? null : { value }) }) }));
    };
    env(configured());
    admin(undefined);
    assert.equal(await iosPurchasesOn(), false, 'off until somebody switches it on');
    admin(true);
    assert.equal(await iosPurchasesOn(), true);
    admin('true');
    assert.equal(await iosPurchasesOn(), false, 'only true is on');
    admin(false);
    assert.equal(await iosPurchasesOn(), false);

    env({});
    admin(true);
    assert.equal(await iosPurchasesOn(), false, 'the switch alone is not enough');
});

// ── Environments: which signatures count ────────────────────────────────────

test('a production purchase is accepted as production', async () => {
    const { payload, environment } = await verifier().verifyTransaction(apple.sign(transaction()));
    assert.equal(environment, 'Production');
    assert.equal(payload.transactionId, transaction().transactionId);
});

test('a TestFlight or App Review purchase falls back to the sandbox, and says so', async () => {
    const { environment } = await verifier().verifyTransaction(apple.sign(transaction({ environment: 'Sandbox' })));
    assert.equal(environment, 'Sandbox');
});

test('the sandbox is only tried when the library says the environment differs', async () => {
    const tried = [];
    const decode = SignedDataVerifier.prototype.verifyAndDecodeTransaction;
    mock.method(SignedDataVerifier.prototype, 'verifyAndDecodeTransaction', function (jws) { tried.push(this.environment); return decode.call(this, jws); });

    await verifier().verifyTransaction(apple.sign(transaction()));
    assert.deepEqual(tried, ['Production']);

    tried.length = 0;
    await refusal(verifier().verifyTransaction(apple.sign(transaction({ bundleId: 'com.somebody.else' }))));
    assert.deepEqual(tried, ['Production'], 'another app\'s purchase is not looked at twice');

    tried.length = 0;
    await verifier().verifyTransaction(apple.sign(transaction({ environment: 'Sandbox' })));
    assert.deepEqual(tried, ['Production', 'Sandbox']);
});

test('signed by somebody else, for another app, or not signed at all: refused for good', async () => {
    const stranger = fakeAppleSigner();
    const [header, payload, signature] = apple.sign(transaction()).split('.');
    const richer = Buffer.from(JSON.stringify(transaction({ productId: 'com.findernate.app.plan.premium' }))).toString('base64url');
    for (const jws of [
        stranger.sign(transaction()),
        apple.sign(transaction({ bundleId: 'com.somebody.else' })),
        `${header}.${richer}.${signature}`, // changed after signing
        `${header}.${payload}.`,
        'garbage', 'a.b.c', '',
    ]) {
        const error = await refusal(verifier().verifyTransaction(jws));
        assert.equal(error.name, 'AppStoreError', jws.slice(0, 20));
        assert.equal(error.temporary, false, error.message);
        assert.ok(!jws || !error.message.includes(jws), 'the signed transaction is never in the message');
    }
});

test('Apple\'s real root certificates do not accept our made-up ones', async () => {
    quiet();
    env(configured());
    const error = await refusal(appStore.verifyTransaction(apple.sign(transaction())));
    assert.equal(error.temporary, false);
});

test('Xcode purchases are signed by anybody\'s Mac: never accepted by default', async () => {
    env({});
    assert.equal(localPurchasesAllowed(), false);
    for (const environment of ['Xcode', 'LocalTesting']) {
        for (const jws of [apple.signWithoutApple(transaction({ environment })), apple.sign(transaction({ environment }))]) {
            const error = await refusal(verifier({ allowLocal: localPurchasesAllowed }).verifyTransaction(jws));
            assert.equal(error.temporary, false);
        }
        assert.equal(isEnvironmentAllowed(environment, ALICE), false);
    }
});

test('Xcode purchases need BOTH a server that is not production and the switch', async () => {
    const jws = apple.signWithoutApple(transaction({ environment: 'Xcode' }));
    const attempt = () => verifier({ allowLocal: localPurchasesAllowed }).verifyTransaction(jws);

    env({ NODE_ENV: 'production', APPLE_ALLOW_XCODE_ENV: 'true' });
    await refusal(attempt());
    assert.equal(isEnvironmentAllowed('Xcode', ALICE), false);

    env({ NODE_ENV: 'development', APPLE_ALLOW_XCODE_ENV: 'yes' });
    await refusal(attempt());

    env({ NODE_ENV: 'development', APPLE_ALLOW_XCODE_ENV: 'true' });
    assert.equal((await attempt()).environment, 'Xcode');
    assert.equal(isEnvironmentAllowed('Xcode', ALICE), true);

    // Even then it cannot pass itself off as a real one: an unsigned token that
    // claims to be from production is still refused.
    await refusal(verifier({ allowLocal: localPurchasesAllowed }).verifyTransaction(apple.signWithoutApple(transaction())));
    await refusal(verifier({ allowLocal: localPurchasesAllowed }).verifyTransaction(apple.signWithoutApple(transaction({ environment: 'Sandbox' }))));
});

test('who may use sandbox purchases: APPLE_SANDBOX_MODE', () => {
    const lines = quiet();
    env({});
    assert.equal(sandboxAllowedFor(ALICE), true, 'all is the default: App Review buys in the sandbox');
    env({ APPLE_SANDBOX_MODE: ' ALL ' });
    assert.equal(sandboxAllowedFor(ALICE), true);
    env({ APPLE_SANDBOX_MODE: 'testers', APPLE_SANDBOX_TESTERS: `${BOB}, ${ALICE.toUpperCase()} ` });
    assert.equal(sandboxAllowedFor(ALICE), true);
    assert.equal(sandboxAllowedFor(BOB), true);
    assert.equal(sandboxAllowedFor('64b7f0c2a1d3e4f5a6b7c8ff'), false);
    env({ APPLE_SANDBOX_MODE: 'testers' });
    assert.equal(sandboxAllowedFor(ALICE), false);
    env({ APPLE_SANDBOX_MODE: 'off', APPLE_SANDBOX_TESTERS: ALICE });
    assert.equal(sandboxAllowedFor(ALICE), false);
    assert.equal(isEnvironmentAllowed('Sandbox', ALICE), false);
    assert.equal(isEnvironmentAllowed('Production', ALICE), true, 'real purchases are not affected');
    assert.equal(lines.length, 0);

    env({ APPLE_SANDBOX_MODE: 'of' });
    assert.equal(sandboxAllowedFor(ALICE), false);
    assert.equal(sandboxAllowedFor(ALICE), false);
    assert.equal(lines.length, 1, 'a typing mistake is said once, not on every purchase');
});

// ── Notifications ───────────────────────────────────────────────────────────

const notification = (data = {}, over = {}) => ({
    notificationType: 'DID_RENEW', notificationUUID: 'n-1', version: '2.0', signedDate: Date.now(),
    data: { environment: 'Production', bundleId: BUNDLE_ID, appAppleId: APP_ID, ...data }, ...over,
});

test('a production notification is accepted for our app only', async () => {
    const { environment } = await verifier().verifyNotification(apple.sign(notification()));
    assert.equal(environment, 'Production');
    for (const data of [{ appAppleId: 99 }, { bundleId: 'com.somebody.else' }, { appAppleId: undefined }]) {
        const error = await refusal(verifier().verifyNotification(apple.sign(notification(data))));
        assert.equal(error.temporary, false, JSON.stringify(data));
    }
});

test('a wrong APPLE_APP_ID only shows in real notifications, so the refusal says what is wrong', async () => {
    const wrong = verifier({ appAppleId: 999 });
    await wrong.verifyTransaction(apple.sign(transaction()));
    await wrong.verifyNotification(apple.sign(notification({ environment: 'Sandbox', appAppleId: undefined })));
    const error = await refusal(wrong.verifyNotification(apple.sign(notification())));
    assert.match(error.message, /INVALID_APP_IDENTIFIER.*check APPLE_BUNDLE_ID and APPLE_APP_ID/);
    assert.deepEqual([error.temporary, error.wrongAppId], [false, true]);
    // Another app's notification, or a forged one, says nothing about our settings.
    for (const jws of [apple.sign(notification({ bundleId: 'com.somebody.else' })), fakeAppleSigner().sign(notification()), 'garbage']) {
        assert.equal((await refusal(verifier().verifyNotification(jws))).wrongAppId, false);
    }
});

test('a sandbox notification is accepted: Apple leaves the app id out of those', async () => {
    // The library compares the app id before the environment, so for a sandbox
    // notification its verdict is "wrong app". Falling back only on "wrong
    // environment" would refuse every notification TestFlight ever sends.
    const jws = apple.sign(notification({ environment: 'Sandbox', appAppleId: undefined }));
    const production = verifier().verifierFor('Production');
    assert.equal((await refusal(production.verifyAndDecodeNotification(jws))).status, VerificationStatus.INVALID_APP_IDENTIFIER);
    assert.equal((await verifier().verifyNotification(jws)).environment, 'Sandbox');

    // Nothing is loosened by it: another app's sandbox notification is refused.
    await refusal(verifier().verifyNotification(apple.sign(notification({ environment: 'Sandbox', appAppleId: undefined, bundleId: 'com.somebody.else' }))));
    await refusal(verifier().verifyNotification(fakeAppleSigner().sign(notification({ environment: 'Sandbox', appAppleId: undefined }))));
});

test('an Xcode notification is refused, also with the switch on for another environment', async () => {
    env({ NODE_ENV: 'production', APPLE_ALLOW_XCODE_ENV: 'true' });
    await refusal(verifier({ allowLocal: localPurchasesAllowed }).verifyNotification(apple.signWithoutApple(notification({ environment: 'Xcode' }))));
});

// ── When the check itself fails ─────────────────────────────────────────────

test('a check that could not be finished is temporary, not "forged"', async () => {
    const online = () => verifier({ onlineChecks: true }).verifyTransaction(apple.sign(transaction()));

    // Apple's certificate server does not answer.
    mock.method(SignedDataVerifier.prototype, 'checkOCSPStatus', async () => { throw new VerificationException(VerificationStatus.RETRYABLE_VERIFICATION_FAILURE); });
    assert.equal((await refusal(online())).temporary, true);

    // It answers with something the library cannot read.
    mock.method(SignedDataVerifier.prototype, 'checkOCSPStatus', async () => { throw new VerificationException(VerificationStatus.FAILURE); });
    assert.equal((await refusal(online())).temporary, true);

    // The connection breaks in the middle of the answer.
    mock.method(SignedDataVerifier.prototype, 'checkOCSPStatus', async () => { throw Object.assign(new Error('Premature close'), { name: 'FetchError' }); });
    assert.equal((await refusal(online())).temporary, true);

    // The certificate has run out since the purchase was signed.
    mock.method(SignedDataVerifier.prototype, 'checkOCSPStatus', async () => {});
    mock.method(SignedDataVerifier.prototype, 'checkDates', () => { throw new VerificationException(VerificationStatus.INVALID_CERTIFICATE); });
    assert.equal((await refusal(online())).temporary, true);
});

test('Apple\'s certificate server answers nonsense: an honest purchase is "try again", a forged one still "no"', async () => {
    // A server on this machine in the place of ocsp.apple.com, and Apple's real library.
    let answer;
    const server = http.createServer((request, response) => { request.resume(); request.on('end', () => answer(response)); });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        const signer = fakeAppleSigner({ ocsp: `http://127.0.0.1:${server.address().port}/ocsp` });
        const check = (jws) => refusal(createAppStoreVerifier({ roots: signer.roots, bundleId: BUNDLE_ID, appAppleId: APP_ID }).verifyTransaction(jws));
        const good = signer.sign(transaction());
        const [header, , signature] = good.split('.');
        const richer = Buffer.from(JSON.stringify(transaction({ productId: 'com.findernate.app.plan.premium' }))).toString('base64url');

        const answers = {
            'not available': (response) => { response.statusCode = 503; response.end(); },
            // Two proper OCSP answers that say nothing: tryLater and internalError.
            'try later': (response) => response.end(Buffer.from('30030a0103', 'hex')),
            'internal error': (response) => response.end(Buffer.from('30030a0102', 'hex')),
            'the web page of a proxy': (response) => response.end('<html>blocked</html>'),
            'nothing': (response) => response.end(),
        };
        for (const [name, give] of Object.entries(answers)) {
            answer = give;
            assert.equal((await check(good)).temporary, true, name);
            assert.equal((await check(signer.sign(transaction({ environment: 'Sandbox' })))).temporary, true, `${name}, TestFlight`);
        }
        answer = answers['try later'];
        for (const jws of [`${header}.${richer}.${signature}`, fakeAppleSigner().sign(transaction()), signer.sign(transaction({ bundleId: 'com.somebody.else' })), 'garbage']) {
            assert.equal((await check(jws)).temporary, false, 'and that must not open a door');
        }
    } finally {
        server.close();
        server.closeAllConnections();
    }
});

test('fromApple: temporary failures answer 502, a bad signature 400, and the log has no transaction in it', async () => {
    const lines = quiet();
    env(configured());
    const jws = apple.sign(transaction());
    const bad = await refusal(fromApple(ALICE, () => appStore.verifyTransaction(jws)));
    assert.equal(bad.statusCode, 400);
    env({});
    const unset = await refusal(fromApple(ALICE, () => appStore.verifyTransaction(jws)));
    assert.equal(unset.statusCode, 502);
    assert.ok(lines.length > 0);
    for (const line of lines) assert.ok(!line.includes(jws) && !line.includes(jws.split('.')[1]));
});

// ── Asking Apple ────────────────────────────────────────────────────────────

/** Apple's server library with the network and the certificates taken out. */
const fakeServer = (answer) => {
    const asked = [];
    for (const name of ['getAllSubscriptionStatuses', 'getTransactionInfo']) {
        mock.method(AppStoreServerAPIClient.prototype, name, async function (id) {
            asked.push([name, id, this.urlBase]);
            return answer(name, id, this.urlBase);
        });
    }
    const decode = async (jws) => JSON.parse(Buffer.from(jws.split('.')[1], 'base64url').toString());
    mock.method(SignedDataVerifier.prototype, 'verifyAndDecodeTransaction', decode);
    mock.method(SignedDataVerifier.prototype, 'verifyAndDecodeRenewalInfo', decode);
    return asked;
};
const statuses = (...items) => ({ data: [{ subscriptionGroupIdentifier: '1', lastTransactions: items }] });
const item = (originalTransactionId, status, productId) => ({
    originalTransactionId, status,
    signedTransactionInfo: apple.sign(transaction({ originalTransactionId, productId })),
    signedRenewalInfo: apple.sign(renewalInfo({ originalTransactionId, autoRenewProductId: productId })),
});

test('the current state is asked for by id, on the server the purchase came from', async () => {
    env(configured());
    const asked = fakeServer(() => statuses(item('999', 2, 'com.findernate.app.plan.basic'), item('100000000000001', 1, 'com.findernate.app.plan.pro')));
    const answer = await appStore.getSubscription('100000000000001', 'Production');
    assert.equal(answer.status, 1);
    assert.equal(answer.transaction.productId, 'com.findernate.app.plan.pro', 'ours is picked, not the first one');
    assert.equal(answer.renewal.autoRenewStatus, 1);

    await appStore.getSubscription('100000000000001', 'Sandbox');
    assert.equal(new URL(asked[0][2]).hostname, 'api.storekit.apple.com');
    assert.equal(new URL(asked[1][2]).hostname, 'api.storekit-sandbox.apple.com');
});

test('one transaction is read again from Apple, so a refund since the purchase shows', async () => {
    env(configured());
    const asked = fakeServer(() => ({ signedTransactionInfo: apple.sign(transaction({ revocationDate: 5 })) }));
    const answer = await appStore.getTransaction('100000000000001', 'Production');
    assert.equal(answer.revocationDate, 5);
    assert.deepEqual(asked[0].slice(0, 2), ['getTransactionInfo', '100000000000001']);
});

test('whatever goes wrong while asking is temporary: the purchase itself was genuine', async () => {
    env(configured());
    const failures = [
        () => { throw new APIException(404, 4040010, 'Transaction id not found.'); },
        () => { throw new APIException(401); },
        () => { throw new APIException(429, 4290000, 'Rate limit exceeded.'); },
        () => { throw new APIException(500, 5000000, 'An unknown error occurred.'); },
        () => { throw new TypeError('fetch failed'); },
        () => ({}),
        () => statuses(item('999', 1, 'com.findernate.app.plan.pro')), // only somebody else's id
    ];
    for (const fail of failures) {
        fakeServer(fail);
        const error = await refusal(appStore.getSubscription('100000000000001', 'Production'));
        assert.equal(error.name, 'AppStoreError');
        assert.equal(error.temporary, true, error.message);
        assert.ok(error.message.length > 10, 'the log says what happened');
    }
    fakeServer(failures[0]);
    assert.match((await refusal(appStore.getTransaction('1', 'Production'))).message, /HTTP 404 4040010 Transaction id not found/);
});

test('a network error is logged without the address, which ends in Apple\'s id of the subscription', async () => {
    env(configured());
    fakeServer((name, id, base) => {
        throw Object.assign(new Error(`request to ${base}/inApps/v1/subscriptions/${id}? failed, reason: connect ECONNREFUSED 127.0.0.1:9`), { name: 'FetchError', code: 'ECONNREFUSED' });
    });
    const error = await refusal(appStore.getSubscription('100000000000001', 'Production'));
    assert.doesNotMatch(error.message, /100000000000001|https?:/);
    assert.match(error.message, /failed, reason: connect ECONNREFUSED/, 'what happened is still there');
});

test('only digits go into a request to Apple, and only to one of its two servers', async () => {
    env(configured());
    const asked = fakeServer(() => statuses());
    for (const id of ['1/../../x', '', null, 'abc', '1?status=1']) await refusal(appStore.getSubscription(id, 'Production'));
    for (const environment of ['Xcode', 'LocalTesting', undefined, 'production']) await refusal(appStore.getTransaction('1', environment));
    assert.equal(asked.length, 0);
});

test('a test message can be asked for, and what became of it is Apple\'s word', async () => {
    env(configured());
    const results = [undefined, 'UNSUCCESSFUL_HTTP_RESPONSE_CODE'];
    const asked = [];
    mock.method(AppStoreServerAPIClient.prototype, 'requestTestNotification', async function () {
        asked.push(new URL(this.urlBase).hostname);
        return { testNotificationToken: 'test-token' };
    });
    mock.method(AppStoreServerAPIClient.prototype, 'getTestNotificationStatus', async (token) => {
        assert.equal(token, 'test-token');
        if (results.length === 2) { results.shift(); throw new APIException(404, 4040008, 'Test notification not found.'); }
        return { sendAttempts: [{ sendAttemptResult: results[0] }] };
    });
    const noWait = async () => {};
    assert.equal(await appStore.sendTestNotification('Production', noWait), 'UNSUCCESSFUL_HTTP_RESPONSE_CODE');
    results[0] = 'SUCCESS';
    assert.equal(await appStore.sendTestNotification('Sandbox', noWait), 'SUCCESS');
    assert.deepEqual(asked, ['api.storekit.apple.com', 'api.storekit-sandbox.apple.com']);
    results[0] = undefined;
    assert.equal(await appStore.sendTestNotification('Sandbox', noWait), null);
    // Apple takes no question with a wrong key, and that is said.
    mock.method(AppStoreServerAPIClient.prototype, 'requestTestNotification', async () => { throw new APIException(401); });
    assert.match((await refusal(appStore.sendTestNotification('Production', noWait))).message, /HTTP 401/);
});

test('Apple is given a limited time to answer', async () => {
    env(configured());
    fakeServer(() => new Promise(() => {}));
    mock.timers.enable({ apis: ['setTimeout'] });
    const waiting = refusal(appStore.getSubscription('1', 'Production'));
    await new Promise((resolve) => setImmediate(resolve));
    mock.timers.tick(APPLE_TIMEOUT_MS + 1);
    const error = await waiting;
    assert.equal(error.temporary, true);
    assert.match(error.message, /did not answer/);
});

test('findSubscriptionInStatuses copes with empty and odd answers', () => {
    assert.equal(findSubscriptionInStatuses(null, '1'), null);
    assert.equal(findSubscriptionInStatuses({}, '1'), null);
    assert.equal(findSubscriptionInStatuses({ data: [{}, { lastTransactions: [null, { originalTransactionId: '2' }] }] }, '1'), null);
    assert.deepEqual(findSubscriptionInStatuses({ data: [{ lastTransactions: [{ originalTransactionId: '1' }] }] }, 1), { originalTransactionId: '1' });
});
