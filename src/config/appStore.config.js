import crypto from 'node:crypto';
import fs from 'node:fs';
import {
    AppStoreServerAPIClient,
    Environment,
    SignedDataVerifier,
    VerificationStatus
} from '@apple/app-store-server-library';
import { ApiError } from '../utils/ApiError.js';
import { AppStoreError, appStoreApiError, sandboxAccepts } from '../utils/appStore.rules.js';
import { ErrorLogger } from '../utils/monitoring.utils.js';

// ─────────────────────────────────────────────────────────────────────────────
// Apple In-App Purchase — checking signatures and asking the App Store.
//
// Two different things happen here, and only the second one decides anything:
//
//  1. Checking what we are sent. The app posts the transaction StoreKit gave it,
//     and Apple posts notifications. Both are signed by Apple (a JWS), and
//     Apple's own library checks the chain up to Apple's root certificates, the
//     bundle id and the environment. That proves the thing is genuine. It does
//     not prove it is still true: a genuine transaction may be a year old,
//     upgraded away from, or refunded since.
//
//  2. Asking Apple what is true now (App Store Server API). Whether a plan runs,
//     until when, and whether a purchase was refunded always comes from here,
//     the same rule the Google Play and Cashfree paths follow.
//
// The library is pinned to exactly 3.1.0 in package.json. It is Apple's code for
// Apple's formats; none of this is reimplemented by hand.
// ─────────────────────────────────────────────────────────────────────────────

const env = (name) => (process.env[name] || '').trim();

export const DEFAULT_APPLE_BUNDLE_ID = 'com.findernate.app';
export const appleBundleId = () => env('APPLE_BUNDLE_ID') || DEFAULT_APPLE_BUNDLE_ID;

/** How long a purchase waits for Apple before we say "try again". */
export const APPLE_TIMEOUT_MS = 15000;

// ─── Apple's root certificates ───────────────────────────────────────────────

/**
 * The two roots Apple signs App Store data under, from
 * https://www.apple.com/certificateauthority/ (public files, valid to 2039).
 *
 * They are the entire basis for believing a signature, so each file is checked
 * against its SHA-256 when it is loaded. The hashes were taken from the copies
 * inside macOS's own system roots, not from the download.
 */
export const APPLE_ROOT_CERTIFICATES = Object.freeze({
    'AppleRootCA-G2.cer': 'c2b9b042dd57830e7d117dac55ac8ae19407d38e41d88f3215bc3a890444a050',
    'AppleRootCA-G3.cer': '63343abfb89a6a03ebb57e9b3f5fa7be7c4f5c756f3017b3a8c488c3653e9179'
});

const loadRootCertificates = () => {
    try {
        return Object.entries(APPLE_ROOT_CERTIFICATES).map(([file, sha256]) => {
            const der = fs.readFileSync(new URL(`./apple/${file}`, import.meta.url));
            if (crypto.createHash('sha256').update(der).digest('hex') !== sha256) {
                throw new Error(`${file} is not the certificate Apple publishes`);
            }
            return der;
        });
    } catch (error) {
        // Not a reason to keep the whole server from starting. Without them
        // nothing can be verified, so Apple purchases count as not set up.
        console.error('❌ [Apple] Root certificates could not be loaded:', error.message);
        return [];
    }
};

const rootCertificates = loadRootCertificates();

// ─── Settings ────────────────────────────────────────────────────────────────

/**
 * The In-App Purchase key (.p8) as PEM text, or null.
 *
 * Accepts the file's contents as they are, or base64 of them: a single base64
 * line survives .env files and hosting panels that mangle the line breaks inside
 * a key, the same trick as GOOGLE_PLAY_SERVICE_ACCOUNT_JSON. Line breaks written
 * as \n are put back too.
 */
const readPrivateKey = () => {
    const raw = env('APPLE_IAP_PRIVATE_KEY');
    if (!raw) return null;
    const pem = (raw.includes('-----BEGIN') ? raw : Buffer.from(raw, 'base64').toString('utf8'))
        .replace(/\\n/g, '\n');
    try {
        const key = crypto.createPrivateKey(pem);
        return key.asymmetricKeyType === 'ec' ? pem : null;
    } catch {
        return null;
    }
};

const SETTING_NAMES = ['APPLE_APP_ID', 'APPLE_IAP_ISSUER_ID', 'APPLE_IAP_KEY_ID', 'APPLE_IAP_PRIVATE_KEY'];

// Reading the key is not free and isAppStoreConfigured() is asked on every
// config request, so the result is kept until one of the variables changes
// (which only happens in tests).
let known = { signature: null, settings: null };

/** Everything needed to talk to Apple, or null when anything is missing. */
const appStoreSettings = () => {
    const signature = JSON.stringify([appleBundleId(), ...SETTING_NAMES.map(env)]);
    if (known.signature === signature) return known.settings;

    const appAppleId = /^\d+$/.test(env('APPLE_APP_ID')) ? Number(env('APPLE_APP_ID')) : null;
    const settings = {
        bundleId: appleBundleId(),
        appAppleId,
        issuerId: env('APPLE_IAP_ISSUER_ID'),
        keyId: env('APPLE_IAP_KEY_ID'),
        privateKey: readPrivateKey()
    };
    const missing = [
        !settings.appAppleId && 'APPLE_APP_ID',
        !settings.issuerId && 'APPLE_IAP_ISSUER_ID',
        !settings.keyId && 'APPLE_IAP_KEY_ID',
        !settings.privateKey && 'APPLE_IAP_PRIVATE_KEY'
    ].filter(Boolean);
    const complete = missing.length === 0 && rootCertificates.length > 0;

    // Nothing set at all is a server that does not sell on iPhone: say nothing.
    // Half set is somebody's mistake, and without this line it would look like
    // the switch in admin does not work. Names only, never values.
    if (missing.length > 0 && missing.length < SETTING_NAMES.length) {
        console.warn(`⚠️ [Apple] In-App Purchase is not set up: ${missing.join(', ')} missing or not valid`);
    }

    known = { signature, settings: complete ? settings : null };
    return known.settings;
};

/** True when the server can check purchases with Apple at all. */
export const isAppStoreConfigured = () => Boolean(appStoreSettings());

const requireSettings = () => {
    const settings = appStoreSettings();
    if (!settings) throw new AppStoreError('App Store credentials are not configured', { temporary: true });
    return settings;
};

// ─── Environments ────────────────────────────────────────────────────────────

const SANDBOX_MODES = new Set(['all', 'testers', 'off']);
let warnedSandboxMode = null;

/** May this account use test purchases (TestFlight, App Review)? See sandboxAccepts. */
export const sandboxAllowedFor = (userId) => {
    const mode = (env('APPLE_SANDBOX_MODE') || 'all').toLowerCase();
    if (!SANDBOX_MODES.has(mode) && warnedSandboxMode !== mode) {
        warnedSandboxMode = mode;
        console.warn('⚠️ [Apple] APPLE_SANDBOX_MODE must be all, testers or off. Test purchases are refused until it is.');
    }
    const testers = env('APPLE_SANDBOX_TESTERS').split(',').map((id) => id.trim().toLowerCase()).filter(Boolean);
    return sandboxAccepts({ mode, testers }, userId);
};

/** Purchases made on a developer's Mac, which Apple's servers know nothing about. */
const LOCAL_ENVIRONMENTS = [Environment.XCODE, Environment.LOCAL_TESTING];
export const isLocalEnvironment = (environment) => LOCAL_ENVIRONMENTS.includes(environment);

/**
 * Xcode and LocalTesting transactions are signed by whoever runs Xcode, and the
 * library therefore does not check their signature AT ALL. Accepting one on the
 * real server would let anybody grant themselves any plan. Two separate things
 * have to say yes, so that one mistyped variable cannot open the door.
 */
export const localPurchasesAllowed = () =>
    process.env.NODE_ENV !== 'production' && process.env.APPLE_ALLOW_XCODE_ENV === 'true';

/** Which environments' purchases may this account use? */
export const isEnvironmentAllowed = (environment, userId) => {
    if (environment === Environment.PRODUCTION) return true;
    if (environment === Environment.SANDBOX) return sandboxAllowedFor(userId);
    return isLocalEnvironment(environment) && localPurchasesAllowed();
};

// ─── Verifying what we are sent ──────────────────────────────────────────────

/**
 * Is this failure ours (or Apple's) rather than the signature's?
 *
 * The library also asks Apple whether its certificates have been revoked, over
 * the network, and an answer that never came or made no sense is reported
 * through the same exception as a forged signature. So is a certificate that has
 * run out since the transaction was signed. An honest customer can hit any of
 * these; only what is left over means the thing was not signed by Apple for us.
 * (INVALID_CERTIFICATE with a cause is a certificate that could not be read. An
 * answer about the certificates that the library trips over looks exactly like a
 * forgery; signedByApple below tells the two apart.)
 */
const isTemporaryVerificationFailure = (error) =>
    error?.status === VerificationStatus.RETRYABLE_VERIFICATION_FAILURE ||
    error?.status === VerificationStatus.FAILURE ||
    (error?.status === VerificationStatus.INVALID_CERTIFICATE && !error.cause);

const verificationError = (error, { temporary, wrongAppId }) => {
    if (error?.name === 'AppStoreError') return error;
    const reason = VerificationStatus[error?.status] || error?.name || 'unknown';
    let hint = '';
    if (error?.status === VerificationStatus.INVALID_APP_IDENTIFIER) hint = ' (not signed for this app; if it should be, check APPLE_BUNDLE_ID and APPLE_APP_ID)';
    else if (temporary && error?.cause) hint = ' (signed by Apple, but its certificate check did not give a usable answer)';
    return new AppStoreError(`Apple signature check: ${reason}${hint}`, { temporary, wrongAppId });
};

/** Gives up waiting after [ms]. The library sets no limit of its own on API calls. */
const withinTime = async (work, ms = APPLE_TIMEOUT_MS) => {
    let timer;
    const limit = new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new AppStoreError(`Apple did not answer in ${ms} ms`, { temporary: true })), ms);
    });
    try {
        return await Promise.race([work, limit]);
    } finally {
        clearTimeout(timer);
    }
};

/**
 * One verifier per environment, for one app. A separate function so the tests
 * can run the library's real checks against a certificate chain of their own.
 *
 * `onlineChecks` is Apple's recommended setting: certificates are checked for
 * revocation and against today's date. It needs plain http to ocsp.apple.com.
 */
export const createAppStoreVerifier = ({ roots, bundleId, appAppleId, onlineChecks = true, allowLocal = () => false }) => {
    const verifiers = new Map();
    const verifierFor = (environment, online = onlineChecks) => {
        const key = `${environment}:${online}`;
        if (!verifiers.has(key)) {
            verifiers.set(key, new SignedDataVerifier(
                roots, online, environment, bundleId,
                environment === Environment.PRODUCTION ? appAppleId : undefined
            ));
        }
        return verifiers.get(key);
    };

    /**
     * Is it genuine, leaving out only the question whether Apple has revoked its own
     * certificates since? Everything else is checked as always: the chain up to
     * Apple's roots, the signature, the app and the environment.
     *
     * Asked when the full check failed with an error somebody threw on the way. If
     * this passes, it was Apple's certificate server that gave an answer the library
     * cannot read ("try later", nothing at all, the web page of a proxy), and
     * calling the purchase forged would cost an honest customer their money.
     */
    const signedByApple = async (decode) => {
        for (const environment of [Environment.PRODUCTION, Environment.SANDBOX]) {
            try {
                await decode(verifierFor(environment, false));
                return true;
            } catch { /* not from this one */ }
        }
        return false;
    };

    /**
     * Production first, and the sandbox only when the library says the thing is
     * genuine but not from production. [wrongEnvironment] is which of its
     * verdicts mean that, because it depends on what is being checked.
     *
     * Resolves to { payload, environment }: which environment accepted it is part
     * of the answer, and it is recorded on everything bought.
     */
    const verify = async (decode, wrongEnvironment) => {
        let failure;
        let wrongAppId = false;
        try {
            return { payload: await decode(verifierFor(Environment.PRODUCTION)), environment: Environment.PRODUCTION };
        } catch (error) {
            failure = error;
        }
        if (wrongEnvironment.includes(failure?.status)) {
            try {
                return { payload: await decode(verifierFor(Environment.SANDBOX)), environment: Environment.SANDBOX };
            } catch (error) {
                // "Wrong app" from the first and "wrong environment" from the second:
                // Apple signed it for our bundle id, in production, and only the app's
                // number differs. Then the first verdict says what to put right.
                wrongAppId = failure.status === VerificationStatus.INVALID_APP_IDENTIFIER &&
                    error?.status === VerificationStatus.INVALID_ENVIRONMENT;
                if (!wrongAppId) failure = error;
            }
        }
        const temporary = isTemporaryVerificationFailure(failure) ||
            (failure?.status === VerificationStatus.VERIFICATION_FAILURE && Boolean(failure.cause) && await signedByApple(decode));
        // A developer's Mac, and only where that was switched on on purpose.
        if (allowLocal() && !temporary) {
            for (const environment of LOCAL_ENVIRONMENTS) {
                try {
                    return { payload: await decode(verifierFor(environment)), environment };
                } catch { /* not this one either: the real reason is reported below */ }
            }
        }
        throw verificationError(failure, { temporary, wrongAppId });
    };

    return {
        verifierFor,

        /** A transaction from the app (StoreKit's signed transaction). */
        verifyTransaction: (signedTransaction) => verify(
            (verifier) => verifier.verifyAndDecodeTransaction(signedTransaction),
            [VerificationStatus.INVALID_ENVIRONMENT]
        ),

        /**
         * An App Store Server Notification.
         *
         * INVALID_APP_IDENTIFIER counts as "maybe the sandbox" here: Apple leaves
         * the app's numeric id out of sandbox notifications, and the library
         * compares that id BEFORE it looks at the environment, so every sandbox
         * notification fails the production check with that verdict. Nothing is
         * loosened by trying: the sandbox check still wants Apple's signature, our
         * bundle id and the sandbox environment.
         */
        verifyNotification: (signedPayload) => verify(
            (verifier) => verifier.verifyAndDecodeNotification(signedPayload),
            [VerificationStatus.INVALID_ENVIRONMENT, VerificationStatus.INVALID_APP_IDENTIFIER]
        )
    };
};

let builtFor = null;
let builtVerifier = null;
let builtClients = new Map();

// The verifier keeps what it learned about Apple's certificates for 15 minutes,
// so it has to live between requests. Rebuilt only if the settings change.
const verifierNow = () => {
    const settings = requireSettings();
    if (builtFor !== settings) {
        builtFor = settings;
        builtClients = new Map();
        builtVerifier = createAppStoreVerifier({
            roots: rootCertificates,
            bundleId: settings.bundleId,
            appAppleId: settings.appAppleId,
            allowLocal: localPurchasesAllowed
        });
    }
    return builtVerifier;
};

// ─── Asking Apple ────────────────────────────────────────────────────────────

const clientFor = (environment) => {
    const settings = requireSettings();
    verifierNow();
    if (!builtClients.has(environment)) {
        builtClients.set(environment, new AppStoreServerAPIClient(
            settings.privateKey, settings.keyId, settings.issuerId, settings.bundleId, environment
        ));
    }
    return builtClients.get(environment);
};

/**
 * Whatever goes wrong while asking is temporary. That includes "not found": we
 * only ever ask about ids Apple itself signed, so a 404 means Apple's servers
 * have not caught up, and a 401 means our key is wrong. Neither says anything
 * about the customer's purchase.
 */
const askingError = (error) => {
    if (error?.name === 'AppStoreError') return error;
    // The library's own errors carry codes instead of a message. A network error
    // repeats the whole address, and that ends in Apple's id of the subscription,
    // which must not reach a log file.
    let reason = String(error?.message || error?.name || 'unknown error').replace(/https?:\/\/\S+/g, "Apple's server");
    if (error?.httpStatusCode) {
        reason = ['HTTP', error.httpStatusCode, error.apiError, error.errorMessage].filter(Boolean).join(' ');
    } else if (VerificationStatus[error?.status]) {
        reason = `answer not verified, ${VerificationStatus[error.status]}`;
    }
    return new AppStoreError(`App Store Server API: ${reason}`, { temporary: true });
};

// Apple's ids are digits, and they go straight into a URL.
const cleanId = (id) => {
    const text = String(id ?? '');
    if (!/^\d+$/.test(text)) throw new AppStoreError('That is not an App Store transaction id');
    return text;
};

/** Apple has two servers, and an id from one is unknown to the other. */
const askedEnvironment = (environment) => {
    if (environment === Environment.PRODUCTION || environment === Environment.SANDBOX) return environment;
    throw new AppStoreError(`Apple cannot be asked about ${environment || 'an unknown environment'}`, { temporary: true });
};

const ask = async (work) => {
    try {
        return await withinTime(work());
    } catch (error) {
        throw askingError(error);
    }
};

/**
 * The part of Apple's answer about one subscription. The answer covers every
 * subscription of that customer in our app, so the right one is picked by its
 * original transaction id.
 */
export const findSubscriptionInStatuses = (response, originalTransactionId) =>
    (response?.data || [])
        .flatMap((group) => group?.lastTransactions || [])
        .find((item) => String(item?.originalTransactionId) === String(originalTransactionId)) || null;

/**
 * Everything that talks to Apple, on one object: the callers go through it, and
 * the tests replace its methods.
 */
export const appStore = {
    /** Signed transaction from the app -> { transaction, environment }. */
    verifyTransaction: async (signedTransaction) => {
        const { payload, environment } = await withinTime(verifierNow().verifyTransaction(signedTransaction));
        return { transaction: payload, environment };
    },

    /** Signed notification from Apple -> { notification, environment }. */
    verifyNotification: async (signedPayload) => {
        const { payload, environment } = await withinTime(verifierNow().verifyNotification(signedPayload));
        return { notification: payload, environment };
    },

    /** The transaction inside a notification that has already been verified. */
    readTransaction: (signedTransactionInfo, environment) => ask(() =>
        verifierNow().verifierFor(environment).verifyAndDecodeTransaction(signedTransactionInfo)),

    /**
     * What one subscription looks like right now: { status, transaction, renewal },
     * for readAppleSubscription. The transaction and the renewal info come signed
     * and are verified like everything else.
     */
    getSubscription: (originalTransactionId, environment) => ask(async () => {
        const id = cleanId(originalTransactionId);
        const where = askedEnvironment(environment);
        const item = findSubscriptionInStatuses(await clientFor(where).getAllSubscriptionStatuses(id), id);
        if (!item?.signedTransactionInfo) {
            throw new AppStoreError('Apple returned no subscription with that id', { temporary: true });
        }
        const verifier = verifierNow().verifierFor(where);
        const [transaction, renewal] = await Promise.all([
            verifier.verifyAndDecodeTransaction(item.signedTransactionInfo),
            item.signedRenewalInfo ? verifier.verifyAndDecodeRenewalInfo(item.signedRenewalInfo) : null
        ]);
        return { status: item.status, transaction, renewal };
    }),

    /** One transaction as it is right now, so a refund since the purchase shows. */
    getTransaction: (transactionId, environment) => ask(async () => {
        const where = askedEnvironment(environment);
        const { signedTransactionInfo } = await clientFor(where).getTransactionInfo(cleanId(transactionId));
        if (!signedTransactionInfo) {
            throw new AppStoreError('Apple returned no transaction with that id', { temporary: true });
        }
        return verifierNow().verifierFor(where).verifyAndDecodeTransaction(signedTransactionInfo);
    }),

    /**
     * Asks Apple to send a test message to our notification address, and what became of
     * it: 'SUCCESS' when this server accepted it, one of Apple's other words when not
     * (sendAttemptResult), null when Apple has not said within about a minute. For
     * scripts/apple-test-notification.mjs: it is the only way to notice a wrong
     * APPLE_APP_ID before the first real renewal or refund is missed.
     */
    sendTestNotification: async (environment, wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); })) => {
        const client = clientFor(askedEnvironment(environment));
        const { testNotificationToken } = await ask(() => client.requestTestNotification());
        for (let look = 0; look < 20; look++) {
            await wait(3000);
            try {
                const { sendAttempts } = await ask(() => client.getTestNotificationStatus(testNotificationToken));
                const result = sendAttempts?.at(-1)?.sendAttemptResult;
                if (result) return result;
            } catch { /* not sent yet */ }
        }
        return null;
    }
};

/**
 * Runs a question to Apple for a request from the app, and turns a failure into
 * the answer the app needs: "try again" (502), unless the signature itself was no
 * good (400). What went wrong goes to the log under [who], never to the client,
 * and never with the signed transaction in it.
 */
export const fromApple = async (who, work) => {
    try {
        return await work();
    } catch (error) {
        if (!(error instanceof ApiError)) ErrorLogger.logPaymentGatewayError(who, null, error);
        throw appStoreApiError(error);
    }
};
