// Website error reports (device audit, 21 Dec 2026).
import { test } from "node:test";
import assert from "node:assert/strict";
import { isNoise, fingerprintOf } from "../../src/controllers/clientError.controllers.js";

test("browser noise and extension errors are dropped", () => {
    assert.equal(isNoise("Script error.", ""), true);
    assert.equal(isNoise("ResizeObserver loop completed with undelivered notifications.", ""), true);
    assert.equal(isNoise("TypeError: x is undefined", "at foo (chrome-extension://abc/content.js:1:2)"), true);
    assert.equal(isNoise("TypeError: Cannot read properties of undefined (reading 'media')", "at PostCard (https://findernate.com/_next/static/chunks/1.js:2:3)"), false);
});

test("the same error groups together; numbers in the message do not split it", () => {
    const stack = "TypeError: boom\n    at PostCard (https://findernate.com/_next/static/chunks/1.js:2:3)";
    const a = fingerprintOf("web", "Failed to load post 123", stack);
    const b = fingerprintOf("web", "Failed to load post 456", stack);
    const c = fingerprintOf("web", "Failed to load comments", stack);
    assert.equal(a, b);
    assert.notEqual(a, c);
});

// The endpoint itself, with the database write replaced by a recorder.
import ClientError from "../../src/models/clientError.models.js";
import { reportClientError } from "../../src/controllers/clientError.controllers.js";

const call = async (body, ua = "Mozilla/5.0 (Linux; Android 10; SM-A105F)") => {
    const writes = [];
    const original = ClientError.updateOne;
    ClientError.updateOne = async (filter, update, options) => { writes.push({ filter, update, options }); return {}; };
    let status = null;
    let answered;
    const done = new Promise((r) => { answered = r; });
    const res = { status(code) { status = code; return this; }, end() { answered(); return this; }, json() { answered(); return this; } };
    const req = { body, get: (h) => (h.toLowerCase() === "user-agent" ? ua : undefined) };
    try {
        // asyncHandler does not return its promise: wait for the reply itself.
        reportClientError(req, res, (e) => answered(e));
        await done;
    } finally {
        ClientError.updateOne = original;
    }
    return { status, writes };
};

test("a plain-text report from the website is stored, grouped by day", async () => {
    const { status, writes } = await call(JSON.stringify({
        kind: "error",
        message: "TypeError: Cannot read properties of undefined (reading 'media')",
        stack: "TypeError: x\n    at PostCard (https://findernate.com/_next/static/chunks/1.js:2:3)",
        path: "/post/abc?token=secret",
        viewport: "1024x768",
        dpr: 2,
    }));
    assert.equal(status, 204);
    assert.equal(writes.length, 1);
    const w = writes[0];
    assert.match(w.filter.day, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(w.options.upsert, true);
    assert.equal(w.update.$inc.count, 1);
    const sample = w.update.$push.samples.$each[0];
    assert.equal(sample.path, "/post/abc"); // query string dropped
    assert.equal(sample.viewport, "1024x768");
    assert.match(sample.userAgent, /SM-A105F/);
    assert.equal(w.update.$push.samples.$slice, -5);
});

test("noise, junk and empty reports are dropped but still answered 204", async () => {
    for (const body of [JSON.stringify({ message: "Script error." }), "not json", "", JSON.stringify({}), JSON.stringify({ message: 42 })]) {
        const { status, writes } = await call(body);
        assert.equal(status, 204, String(body));
        assert.equal(writes.length, 0, String(body));
    }
});

test("very long fields are cut", async () => {
    const { writes } = await call(JSON.stringify({ message: "x".repeat(5000), stack: "y".repeat(20000), path: "/" + "p".repeat(500) }));
    assert.equal(writes[0].update.$setOnInsert.message.length, 500);
    assert.equal(writes[0].update.$setOnInsert.stack.length, 4000);
    assert.equal(writes[0].update.$push.samples.$each[0].path.length, 200);
});
