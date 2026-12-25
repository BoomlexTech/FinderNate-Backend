// Does this server hear Apple? Asks Apple to send a test message to the notification
// address, and says what became of it. Changes nothing.
//
// Run it where the server runs, because it needs the APPLE_ settings:
//
//   node scripts/apple-test-notification.mjs sandbox
//   node scripts/apple-test-notification.mjs production
//
// "production" is the one that finds a wrong APPLE_APP_ID: test purchases, and every
// message about them, work with a wrong number too. See APPLE_IN_APP_PURCHASE_SETUP.md.
import 'dotenv/config';
import { appStore, isAppStoreConfigured } from '../src/config/appStore.config.js';

const environment = { production: 'Production', sandbox: 'Sandbox' }[process.argv[2]];
if (!environment) {
    console.error('Usage: node scripts/apple-test-notification.mjs production|sandbox');
    process.exit(1);
}
if (!isAppStoreConfigured()) {
    console.error('The APPLE_ settings are not complete here. The line above says which one is missing; no line means none is set.');
    process.exit(1);
}

let result;
try {
    console.log(`Asking Apple for a ${environment.toLowerCase()} test message. This takes up to a minute.`);
    result = await appStore.sendTestNotification(environment);
} catch (error) {
    console.error(`Apple did not take the request: ${error.message}`);
    console.error('HTTP 401 means that the key, the key id or the issuer id is wrong. For production it can also mean that the app has not been released yet.');
    process.exit(1);
}

if (result === 'SUCCESS') {
    console.log('Works: Apple sent the message and this server accepted it.');
    process.exit(0);
}
if (result === 'UNSUCCESSFUL_HTTP_RESPONSE_CODE') {
    console.error('Apple reached the server, and the server refused the message. Most likely APPLE_APP_ID or APPLE_BUNDLE_ID is wrong; the server log says "INVALID_APP_IDENTIFIER" then.');
} else {
    console.error(`Apple could not deliver the message (${result || 'no result within a minute'}). Check the address in App Store Connect, under App Information, App Store Server Notifications.`);
}
process.exit(1);
