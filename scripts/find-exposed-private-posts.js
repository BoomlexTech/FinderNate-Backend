/**
 * Finds posts whose author chose "Private" on the website, and which were published to
 * everybody because of a fault (fixed 27 Dec 2026). They are stored with
 * settings.visibility "private" and settings.privacy "public".
 *
 *   node scripts/find-exposed-private-posts.js                 only lists them, changes nothing
 *   node scripts/find-exposed-private-posts.js --apply         makes them private
 *   node scripts/find-exposed-private-posts.js --undo=FILE     makes the ones in FILE public again
 *
 * A post that its author made public LATER, on purpose, looks the same: until that date
 * such a change did not touch `visibility`. So look at the list before using --apply.
 * --apply first writes the ids to a file for --undo. Authors can change it back as well.
 */

import 'dotenv/config';
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import mongoose from 'mongoose';

export const EXPOSED = { 'settings.visibility': 'private', 'settings.privacy': { $ne: 'private' } };

export const listExposed = (posts) => posts
    .find(EXPOSED, { projection: { userId: 1, contentType: 1, postType: 1, status: 1, createdAt: 1 }, sort: { createdAt: -1 } })
    .toArray();

export const setPrivacy = async (posts, ids, privacy) => {
    const { modifiedCount } = await posts.updateMany(
        { _id: { $in: ids }, 'settings.visibility': 'private' },
        { $set: { 'settings.privacy': privacy, 'settings.isPrivacyTouched': true } }
    );
    return modifiedCount;
};

const main = async () => {
    if (!process.env.MONGODB_URI) throw new Error("MONGODB_URI is not set. Run this where the server's .env is.");
    const undo = process.argv.find((arg) => arg.startsWith('--undo='))?.slice(7);
    const client = new mongoose.mongo.MongoClient(process.env.MONGODB_URI);
    try {
        await client.connect();
        const posts = client.db().collection('posts');
        if (undo) {
            const ids = JSON.parse(readFileSync(undo, 'utf8')).map((id) => new mongoose.Types.ObjectId(id));
            console.log(`Public again: ${await setPrivacy(posts, ids, 'public')}`);
            return;
        }
        const rows = await listExposed(posts);
        console.table(rows.map((row) => ({
            post: String(row._id), author: String(row.userId), type: `${row.contentType}/${row.postType}`, status: row.status, date: row.createdAt?.toISOString().slice(0, 10),
        })));
        console.log(`${rows.length} posts by ${new Set(rows.map((row) => String(row.userId))).size} people.`);
        if (!process.argv.includes('--apply') || !rows.length) {
            console.log('Nothing was changed.');
            return;
        }
        const file = `exposed-private-posts-${Date.now()}.json`;
        writeFileSync(file, JSON.stringify(rows.map((row) => String(row._id))));
        console.log(`Made private: ${await setPrivacy(posts, rows.map((row) => row._id), 'private')}. To undo: --undo=${file}`);
    } finally {
        await client.close();
    }
};

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
    main().catch((error) => {
        console.error(error?.message || error);
        process.exitCode = 1;
    });
}
