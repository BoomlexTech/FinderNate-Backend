/**
 * Delete the QA test accounts listed in qa-test-accounts.json (project folder).
 *
 *   node scripts/remove-test-accounts.mjs            # dry run: shows which still exist
 *   node scripts/remove-test-accounts.mjs --confirm  # deletes them
 *
 * Works only through the live API, the way a real user deletes their account:
 * sign in, then DELETE /api/v1/users/profile. That runs the app's own erasure
 * (deleteAccount in controllers/user/profile.js) — posts, reels, stories,
 * likes, comments, follows, chats, notifications, Bunny media — so nothing the
 * testers created is left behind. No database access is needed (the live
 * database is only reachable from the server; the .env here points at a stale
 * copy).
 *
 * Afterwards each account is signed in again to prove it is gone. When all are
 * gone the credentials file is deleted too.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CREDS_FILE = path.resolve(__dirname, '..', '..', '..', 'qa-test-accounts.json');
// Not BACKEND_URL: on 2026-12-17 api. served Traefik's self-signed default
// cert; the apps call apis.findernate.com.
const API = (process.env.QA_API_URL || 'https://apis.findernate.com').replace(/\/$/, '');
const confirm = process.argv.includes('--confirm');

if (!fs.existsSync(CREDS_FILE)) {
  console.error(`No ${CREDS_FILE} — nothing to remove.`);
  process.exit(1);
}
const { accounts } = JSON.parse(fs.readFileSync(CREDS_FILE, 'utf8'));

async function signIn(a) {
  const r = await fetch(`${API}/api/v1/users/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: a.username, password: a.password }),
  });
  const j = await r.json().catch(() => ({}));
  if (r.status === 404) return { gone: true };
  if (!r.ok || !j?.data?.accessToken) throw new Error(`sign-in ${r.status}: ${j?.message || j?.error || ''}`);
  // Only touch the account this file recorded, never a namesake.
  if (a._id && String(j.data.user?._id) !== String(a._id)) throw new Error('id does not match the recorded account; skipped');
  return { token: j.data.accessToken };
}

let remaining = 0;
for (const a of accounts) {
  try {
    const s = await signIn(a);
    if (s.gone) { console.log(`- ${a.username}: already gone`); continue; }
    if (!confirm) { console.log(`  ${a.username}: exists, would delete`); remaining++; continue; }

    const del = await fetch(`${API}/api/v1/users/profile`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${s.token}` },
      body: JSON.stringify({ password: a.password }),
    });
    const dj = await del.json().catch(() => ({}));
    if (!del.ok) throw new Error(`delete ${del.status}: ${dj?.message || ''}`);

    const check = await signIn(a);
    if (!check.gone) throw new Error('still signs in after delete');
    console.log(`✓ ${a.username} deleted`);
  } catch (e) {
    console.log(`✗ ${a.username}: ${e.message}`);
    remaining++;
  }
}

if (!confirm) {
  console.log(`${remaining} account(s) still exist. Dry run — re-run with --confirm to delete.`);
} else if (remaining === 0) {
  fs.unlinkSync(CREDS_FILE);
  console.log(`All gone. Removed ${CREDS_FILE}.`);
} else {
  console.log(`${remaining} account(s) not deleted; kept ${CREDS_FILE}.`);
}
