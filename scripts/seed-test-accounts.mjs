/**
 * Seed 15 throwaway QA accounts into the database in .env (production).
 *
 *   node scripts/seed-test-accounts.mjs
 *
 * Writes the same document shape verifyRegistrationOTP (controllers/user/auth.js)
 * inserts, through the raw driver, with a bcrypt-hashed password. No OTP, SMS or
 * email is sent.
 *
 * Every account is recognisable and unreachable by design:
 *   username  qa_test_01 … qa_test_15
 *   email     qa.test01@example.com …   (example.com is reserved; mail never lands)
 *   phone     +915000000001 …           (Indian mobiles start 6-9; a 5-number can
 *                                         never receive an SMS, so no real person
 *                                         is ever contacted)
 *   qaSeedBatch field on the document, for the cleanup script.
 *
 * Legal consent is left UNACCEPTED on purpose: the tester accepts in the app, so
 * no consent is recorded that nobody gave.
 *
 * Credentials are written to ../../../qa-test-accounts.json (the project folder,
 * outside the deployable backend). remove-test-accounts.mjs reads that file.
 *
 * Refuses to run if any of the usernames/emails/phones already exist.
 *
 * NOTE (2026-12-17): the live database is reachable only from the server, and
 * the .env MONGODB_URI here is a stale copy (the guard below catches that). The
 * current QA batch was created by running this same insert from the backend's
 * terminal in Coolify, where MONGODB_URI is set. Remove it with
 * remove-test-accounts.mjs, which needs no database access.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { v4 as uuidv4 } from 'uuid';
import bcrypt from 'bcrypt';
import mongoose from 'mongoose';
import dotenv from 'dotenv';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const backendRoot = path.resolve(__dirname, '..');
dotenv.config({ path: path.join(backendRoot, '.env') });

export const QA_BATCH = 'qa-seed-2026-12-17';
export const CREDS_FILE = path.resolve(backendRoot, '..', '..', 'qa-test-accounts.json');
const COUNT = 15;

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
function makePassword() {
  // 14 chars (app allows 8-20): "Qa!" + 11 random, unambiguous characters.
  const bytes = crypto.randomBytes(11);
  let s = 'Qa!';
  for (const b of bytes) s += ALPHABET[b % ALPHABET.length];
  return s;
}

const accounts = Array.from({ length: COUNT }, (_, i) => {
  const n = String(i + 1).padStart(2, '0');
  return {
    username: `qa_test_${n}`,
    email: `qa.test${n}@example.com`,
    phoneNumber: `+9150000000${n}`,
    fullName: `QA Tester ${n}`,
    password: makePassword(),
  };
});

if (fs.existsSync(CREDS_FILE)) {
  console.error(`Refusing to run: ${CREDS_FILE} already exists (seeded before?). Run the cleanup first.`);
  process.exit(1);
}

// The live database: QA_MONGODB_URI, else live-db.txt in the project folder
// (the MONGODB_URI value copied from Coolify), else .env. The value is never printed.
export const LIVE_DB_FILE = path.resolve(backendRoot, '..', '..', 'live-db.txt');
const MONGO_URI = process.env.QA_MONGODB_URI
  || (fs.existsSync(LIVE_DB_FILE) ? fs.readFileSync(LIVE_DB_FILE, 'utf8').replace(/^﻿/, '').trim() : '')
  || process.env.MONGODB_URI;
console.log(`Database setting from: ${process.env.QA_MONGODB_URI ? 'QA_MONGODB_URI' : fs.existsSync(LIVE_DB_FILE) ? 'live-db.txt' : '.env'}`);
const LIVE_API = (process.env.QA_API_URL || 'https://apis.findernate.com').replace(/\/$/, '');

await mongoose.connect(MONGO_URI, { serverSelectionTimeoutMS: 30000 });
const users = mongoose.connection.db.collection('users');
console.log(`Connected to database "${mongoose.connection.db.databaseName}"`);

// GUARD: is this the database the live app reads? Every username sampled from
// it must be reported as taken by the live API. On 2026-12-17 the .env URI
// turned out to be a stale copy, and a seed there was invisible to the app.
const sample = await users.aggregate([
  { $match: { qaSeedBatch: { $exists: false }, isDeleted: { $ne: true } } },
  { $sample: { size: 8 } },
  { $project: { username: 1 } },
]).toArray();
const unseen = [];
for (const s of sample) {
  const r = await fetch(`${LIVE_API}/api/v1/users/check-username?username=${encodeURIComponent(s.username)}`);
  const j = await r.json().catch(() => ({}));
  if (j?.data?.isAvailable !== false) unseen.push(s.username);
}
if (!sample.length || unseen.length) {
  console.error(`Refusing to run: ${unseen.length}/${sample.length} sampled users in this DB are unknown to ${LIVE_API}.`
    + ' This is not the database the live app uses. Set QA_MONGODB_URI to the live one.');
  await mongoose.disconnect();
  process.exit(1);
}
console.log(`Guard passed: ${sample.length}/${sample.length} sampled users are live on ${LIVE_API}.`);

const clash = await users.find({
  $or: [
    { username: { $in: accounts.map((a) => a.username) } },
    { email: { $in: accounts.map((a) => a.email) } },
    { phoneNumber: { $in: accounts.map((a) => a.phoneNumber) } },
  ],
}).project({ username: 1, email: 1, phoneNumber: 1 }).toArray();

if (clash.length) {
  console.error('Refusing to run: these already exist:', clash);
  await mongoose.disconnect();
  process.exit(1);
}

const now = new Date();
const docs = await Promise.all(accounts.map(async (a) => ({
  uid: uuidv4(),
  fullName: a.fullName,
  fullNameLower: a.fullName.toLowerCase(),
  username: a.username,
  email: a.email,
  password: await bcrypt.hash(a.password, 10),
  phoneNumber: a.phoneNumber,
  dateOfBirth: '2000-01-01',
  gender: 'prefer-not-to-say',
  bio: 'QA test account — will be deleted',
  isEmailVerified: true,
  isPhoneVerified: true,
  accountStatus: 'active',
  isDeleted: false,
  deletedAt: null,
  adminActionReason: null,
  privacy: 'public',
  isFullPrivate: false,
  isPhoneNumberHidden: true,
  isAddressHidden: false,
  isBusinessProfile: false,
  isBlueTickVerified: false,
  messagingPrivacy: { onlineStatus: 'everyone', lastSeen: 'everyone' },
  legalAcceptance: {
    termsAccepted: false, termsAcceptedAt: null, termsVersion: null,
    privacyAccepted: false, privacyAcceptedAt: null, privacyVersion: null,
    sellerTermsAccepted: false, sellerTermsAcceptedAt: null, sellerTermsVersion: null,
    communityAccepted: false, communityAcceptedAt: null, communityVersion: null,
    acceptanceIP: null, acceptanceUserAgent: null,
  },
  servicePostPreferences: { enableAutoFill: true },
  productPostPreferences: { enableAutoFill: true },
  followers: [],
  following: [],
  posts: [],
  fcmToken: null,
  fcmTokenUpdatedAt: null,
  lastSeenAt: now,
  createdAt: now,
  updatedAt: now,
  qaSeedBatch: QA_BATCH,
})));

const result = await users.insertMany(docs);
const ids = Object.values(result.insertedIds).map(String);

fs.writeFileSync(CREDS_FILE, JSON.stringify({
  batch: QA_BATCH,
  createdAt: now.toISOString(),
  note: 'Throwaway QA accounts in PRODUCTION. Delete with: node scripts/remove-test-accounts.mjs',
  accounts: accounts.map((a, i) => ({ _id: ids[i], ...a })),
}, null, 2));

console.log(`Inserted ${ids.length} accounts. Credentials: ${CREDS_FILE}`);
await mongoose.disconnect();
