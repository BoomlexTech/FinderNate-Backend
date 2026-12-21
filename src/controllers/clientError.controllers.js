import crypto from "crypto";
import { asyncHandler } from "../utils/asyncHandler.js";
import { ApiResponse } from "../utils/ApiResponse.js";
import ClientError, { CLIENT_ERROR_KEEP_DAYS, CLIENT_ERROR_SAMPLES } from "../models/clientError.models.js";

// Website error reports (device audit, 21 Dec 2026). See clientError.models.js.

const cut = (v, n) => (typeof v === "string" ? v.slice(0, n) : undefined);

// Errors that say nothing about our code: browser extensions, the opaque
// "Script error." a cross-origin script gives, and Chrome's harmless
// ResizeObserver notice.
const NOISE = [
    /^Script error\.?$/i,
    /ResizeObserver loop/i,
    /chrome-extension:\/\//i,
    /moz-extension:\/\//i,
    /safari-(web-)?extension:\/\//i,
];

export const isNoise = (message, stack) =>
    NOISE.some((re) => re.test(message) || (stack ? re.test(stack) : false));

export const fingerprintOf = (source, message, stack) => {
    const firstFrame = (stack || "").split("\n").map((l) => l.trim()).find((l) => l.startsWith("at ") || l.includes("@")) || "";
    // Numbers in messages (ids, sizes) would split one error into many groups.
    const normalised = message.replace(/\d+/g, "#");
    return crypto.createHash("sha1").update(`${source}|${normalised}|${firstFrame}`).digest("hex");
};

// POST /api/v1/client-errors — public (errors happen before sign-in too).
// Always answers 204, even when the report is dropped: the page that sent it
// must never get an error back from its own error report.
export const reportClientError = asyncHandler(async (req, res) => {
    try {
        let b = req.body || {};
        if (typeof b === "string") {
            try { b = JSON.parse(b); } catch { b = {}; }
        }
        if (typeof b !== "object" || b === null) b = {};
        const message = cut(b.message, 500)?.trim();
        const stack = cut(b.stack, 4000);
        if (message && !isNoise(message, stack)) {
            const now = new Date();
            const day = now.toISOString().slice(0, 10);
            const source = "web";
            const sample = {
                userAgent: cut(req.get("user-agent"), 300),
                viewport: cut(b.viewport, 20),
                dpr: typeof b.dpr === "number" && isFinite(b.dpr) ? Math.round(b.dpr * 100) / 100 : undefined,
                release: cut(b.release, 60),
                // The path only: a query string can carry tokens or search terms.
                path: cut(typeof b.path === "string" ? b.path.split("?")[0] : undefined, 200),
                at: now,
            };
            await ClientError.updateOne(
                { fingerprint: fingerprintOf(source, message, stack), day },
                {
                    $setOnInsert: { source, message, stack, kind: cut(b.kind, 30), firstSeen: now },
                    $set: { lastSeen: now, expireAt: new Date(now.getTime() + CLIENT_ERROR_KEEP_DAYS * 86400000) },
                    $inc: { count: 1 },
                    $push: { samples: { $each: [sample], $slice: -CLIENT_ERROR_SAMPLES } },
                },
                { upsert: true }
            );
        }
    } catch (e) {
        // Best effort only.
    }
    return res.status(204).end();
});

// GET /api/v1/client-errors/admin?days=7 — the most frequent website errors,
// grouped across days, with the browsers they happened on.
export const listClientErrors = asyncHandler(async (req, res) => {
    const days = Math.min(Math.max(parseInt(req.query.days, 10) || 7, 1), CLIENT_ERROR_KEEP_DAYS);
    const since = new Date(Date.now() - days * 86400000);
    const rows = await ClientError.aggregate([
        { $match: { lastSeen: { $gte: since } } },
        { $sort: { lastSeen: -1 } },
        {
            $group: {
                _id: "$fingerprint",
                message: { $first: "$message" },
                stack: { $first: "$stack" },
                kind: { $first: "$kind" },
                source: { $first: "$source" },
                count: { $sum: "$count" },
                firstSeen: { $min: "$firstSeen" },
                lastSeen: { $max: "$lastSeen" },
                samples: { $first: "$samples" },
            },
        },
        { $sort: { count: -1 } },
        { $limit: 100 },
    ]);
    return res.status(200).json(new ApiResponse(200, { days, errors: rows }, "Website errors"));
});
