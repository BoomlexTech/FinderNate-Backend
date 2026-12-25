import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { userIdToAppAccountToken } from '../../../src/utils/appStore.rules.js';

/**
 * Apple, for tests: made-up purchases, and a certificate chain of our own so that
 * Apple's library can run its real checks on them. Every key is generated when
 * the tests run and thrown away; nothing here can sign anything real.
 */

export const BUNDLE_ID = 'com.findernate.app';
export const APP_ID = 1234567890;

// Made-up accounts. The first is the shared test vector of the contract.
export const ALICE = '64b7f0c2a1d3e4f5a6b7c8d9';
export const BOB = '64b7f0c2a1d3e4f5a6b7c8da';

export const PRODUCT = {
    basic: 'com.findernate.app.plan.basic',
    pro: 'com.findernate.app.plan.pro',
    premium: 'com.findernate.app.plan.premium',
    ad1: 'com.findernate.app.ad.1day',
    ad7: 'com.findernate.app.ad.7days',
    ad30: 'com.findernate.app.ad.30days',
    listing30: 'com.findernate.app.listing.30days',
    listing60: 'com.findernate.app.listing.60days',
    plus: 'com.findernate.app.plus.30days',
    rekyc: 'com.findernate.app.rekyc',
};

const DAY = 24 * 60 * 60 * 1000;
export const daysFromNow = (days) => Date.now() + days * DAY;

/** A decoded transaction, as Apple's library returns it. */
export const transaction = (over = {}) => ({
    transactionId: '100000000000001',
    originalTransactionId: '100000000000001',
    bundleId: BUNDLE_ID,
    productId: PRODUCT.pro,
    purchaseDate: daysFromNow(-1),
    originalPurchaseDate: daysFromNow(-1),
    expiresDate: daysFromNow(29),
    quantity: 1,
    type: 'Auto-Renewable Subscription',
    appAccountToken: userIdToAppAccountToken(ALICE),
    inAppOwnershipType: 'PURCHASED',
    signedDate: Date.now(),
    environment: 'Production',
    storefront: 'IND',
    price: 19000,
    currency: 'INR',
    ...over,
});

/** Decoded renewal info. */
export const renewalInfo = (over = {}) => ({
    originalTransactionId: '100000000000001',
    productId: PRODUCT.pro,
    autoRenewProductId: PRODUCT.pro,
    autoRenewStatus: 1,
    isInBillingRetryPeriod: false,
    signedDate: Date.now(),
    environment: 'Production',
    ...over,
});

/** One subscription in Apple's answer: { status, transaction, renewal }. */
export const subscription = ({ status = 1, tx = {}, renewal = {} } = {}) => ({
    status,
    transaction: transaction(tx),
    renewal: renewal === null ? null : renewalInfo({ autoRenewProductId: tx.productId || PRODUCT.pro, ...renewal }),
});

// ─── A certificate chain shaped like Apple's ────────────────────────────────

/**
 * Root, intermediate and leaf, with the two markers Apple's library looks for.
 * `sign(payload)` gives a JWS as Apple would, `roots` is what to trust. [ocsp] is
 * the address the certificates name for "are you still good?".
 */
export const fakeAppleSigner = ({ ocsp } = {}) => {
    const require = createRequire(import.meta.url);
    // jsrsasign and jsonwebtoken as Apple's own library uses them.
    const fromLibrary = createRequire(require.resolve('@apple/app-store-server-library'));
    const { KJUR, KEYUTIL } = fromLibrary('jsrsasign');
    const jsonwebtoken = fromLibrary('jsonwebtoken');

    const keyPair = () => KEYUTIL.generateKeypair('EC', 'secp256r1');
    const certificate = ({ subject, issuer, key, by, serial, ext, until = '20491231235959Z' }) => new KJUR.asn1.x509.Certificate({
        version: 3,
        serial: { int: serial },
        issuer: { str: `/CN=${issuer}` },
        subject: { str: `/CN=${subject}` },
        notbefore: '20200101000000Z',
        notafter: until,
        sbjpubkey: key.pubKeyObj,
        ext,
        sigalg: 'SHA256withECDSA',
        cakey: by.prvKeyObj,
    });
    const isCa = { extname: 'basicConstraints', cA: true, critical: true };
    const askHere = ocsp ? [{ extname: 'authorityInfoAccess', array: [{ ocsp }] }] : [];

    const root = keyPair();
    const middle = keyPair();
    const leaf = keyPair();
    const rootCertificate = certificate({ subject: 'Test Root', issuer: 'Test Root', key: root, by: root, serial: 1, ext: [isCa] });
    const middleCertificate = certificate({
        subject: 'Test Intermediate', issuer: 'Test Root', key: middle, by: root, serial: 2,
        ext: [isCa, ...askHere, { extname: '1.2.840.113635.100.6.2.1', extn: { null: '' } }],
    });
    const leafCertificate = certificate({
        subject: 'Test Leaf', issuer: 'Test Intermediate', key: leaf, by: middle, serial: 3,
        ext: [...askHere, { extname: '1.2.840.113635.100.6.11.1', extn: { null: '' } }],
    });

    const der = (cert) => Buffer.from(cert.tohex(), 'hex');
    const x5c = [leafCertificate, middleCertificate, rootCertificate].map((cert) => der(cert).toString('base64'));
    const privateKey = KEYUTIL.getPEM(leaf.prvKeyObj, 'PKCS8PRV');

    return {
        roots: [der(rootCertificate)],
        sign: (payload) => jsonwebtoken.sign(payload, privateKey, { algorithm: 'ES256', header: { x5c }, noTimestamp: true }),
        /** As Xcode does it: a genuine-looking token signed by nobody Apple knows. */
        signWithoutApple: (payload) => {
            const own = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
            return jsonwebtoken.sign(payload, own.privateKey.export({ type: 'pkcs8', format: 'pem' }), {
                algorithm: 'ES256', header: { x5c: [x5c[0]] }, noTimestamp: true,
            });
        },
    };
};

// ─── Settings ────────────────────────────────────────────────────────────────

const APPLE_VARIABLES = [
    'APPLE_BUNDLE_ID', 'APPLE_APP_ID', 'APPLE_IAP_ISSUER_ID', 'APPLE_IAP_KEY_ID', 'APPLE_IAP_PRIVATE_KEY',
    'APPLE_SANDBOX_MODE', 'APPLE_SANDBOX_TESTERS', 'APPLE_ALLOW_XCODE_ENV', 'NODE_ENV',
];

export const throwawayKey = () =>
    crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' });

/** Sets the Apple variables (undefined removes one) and returns a function that puts all of them back. */
export const setAppleEnv = (values = {}) => {
    const before = Object.fromEntries(APPLE_VARIABLES.map((name) => [name, process.env[name]]));
    const put = (all) => {
        for (const [name, value] of Object.entries(all)) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
        }
    };
    put({ ...Object.fromEntries(APPLE_VARIABLES.map((name) => [name, undefined])), ...values });
    return () => put(before);
};

/** A complete, made-up configuration. */
export const configured = (over = {}) => ({
    APPLE_APP_ID: String(APP_ID),
    APPLE_IAP_ISSUER_ID: '00000000-0000-0000-0000-000000000000',
    APPLE_IAP_KEY_ID: 'TESTKEY123',
    APPLE_IAP_PRIVATE_KEY: throwawayKey(),
    ...over,
});

// ─── Calling a handler ───────────────────────────────────────────────────────

/** Runs an Express handler. Resolves to { status, body, data } or { error } when it threw. */
export const call = (handler, { user, body, params, query } = {}) => new Promise((resolve) => {
    const res = {
        statusCode: 200,
        status(code) { this.statusCode = code; return this; },
        json(payload) { resolve({ status: this.statusCode, body: payload, data: payload?.data }); return this; },
        end() { resolve({ status: this.statusCode, body: null, data: null }); return this; },
    };
    handler(
        { user, body: body || {}, params: params || {}, query: query || {}, get: () => undefined },
        res,
        (error) => resolve({ error, status: error?.statusCode ?? null })
    );
});
