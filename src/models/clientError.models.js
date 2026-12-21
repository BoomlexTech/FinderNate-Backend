import mongoose from 'mongoose';

// Errors the website hit in someone's browser (device audit, 21 Dec 2026).
//
// The app reports its errors to Firebase Crashlytics; the website had nothing,
// so a page that broke only on one browser or one screen size was found by a
// client, not by us. Reports are grouped: one document per error per day,
// counting how often it happened and keeping the last few browsers it
// happened on. Each group is deleted 30 days after it was last seen.
const SampleSchema = new mongoose.Schema({
    userAgent: { type: String, maxlength: 300 },
    viewport: { type: String, maxlength: 20 },
    dpr: { type: Number },
    release: { type: String, maxlength: 60 },
    path: { type: String, maxlength: 200 },
    at: { type: Date, default: Date.now }
}, { _id: false });

const ClientErrorSchema = new mongoose.Schema({
    // sha1 of source + message + first stack line: the same error groups.
    fingerprint: { type: String, required: true, maxlength: 64 },
    // "2026-12-21" (UTC): one group per error per day.
    day: { type: String, required: true, maxlength: 10 },
    source: { type: String, enum: ['web'], default: 'web' },
    kind: { type: String, maxlength: 30 },
    message: { type: String, required: true, maxlength: 500 },
    stack: { type: String, maxlength: 4000 },
    count: { type: Number, default: 0 },
    firstSeen: { type: Date, default: Date.now },
    lastSeen: { type: Date, default: Date.now, index: true },
    samples: { type: [SampleSchema], default: [] },
    expireAt: { type: Date, required: true }
}, { versionKey: false });

ClientErrorSchema.index({ fingerprint: 1, day: 1 }, { unique: true });
ClientErrorSchema.index({ expireAt: 1 }, { expireAfterSeconds: 0 });

export const CLIENT_ERROR_KEEP_DAYS = 30;
export const CLIENT_ERROR_SAMPLES = 5;

export default mongoose.model('ClientError', ClientErrorSchema);
