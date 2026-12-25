import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { convertForOlderPhones, convertImageForWeb } from '../../src/utils/bunny.js';
import { enhanceLocally, prepareForCutout } from '../../src/utils/photoEnhance.utils.js';

const photo = (width, height) =>
    sharp({ create: { width, height, channels: 3, background: { r: 200, g: 120, b: 40 } }, limitInputPixels: false });

test('a drawing that is sent as a photo is not opened anywhere', async () => {
    const drawing = '<svg xmlns="http://www.w3.org/2000/svg" width="30" height="20"><rect width="30" height="20" fill="#0f0"/></svg>';
    for (const body of [drawing, `<?xml version="1.0"?>${drawing}`, `<!--ftypavif-->${drawing}`].map((text) => Buffer.from(text))) {
        assert.equal(await convertImageForWeb(body), null);
        await assert.rejects(enhanceLocally(body), /unsupported image format/);
        await assert.rejects(prepareForCutout(body), /unsupported image format/);
    }
});

test('a small file that says it is a huge picture is refused before it is read', async () => {
    const files = {
        avif: await photo(5100, 5000).avif({ effort: 0 }).toBuffer(),
        png: await photo(10100, 10000).png({ compressionLevel: 1 }).toBuffer(),
        progressive: await photo(10100, 10000).jpeg({ progressive: true }).toBuffer(),
    };
    for (const [kind, body] of Object.entries(files)) {
        await assert.rejects(enhanceLocally(body), /Picture too large/, kind);
        await assert.rejects(prepareForCutout(body), /Picture too large/, kind);
    }
    assert.equal(await convertImageForWeb(files.png), null);
});

// The AVIF as sharp writes it, plus the box that says: show only 100 x 100 points of it.
const cutOut = (avif) => {
    const clap = Buffer.from(`00000028636c6170${'0000006400000001'.repeat(2)}${'0000000000000001'.repeat(2)}`, 'hex');
    const at = (box) => avif.indexOf(box) - 4;
    const longer = (box, by) => avif.writeUInt32BE(avif.readUInt32BE(at(box)) + by, at(box));
    const [ipma, mdat] = [at('ipma'), at('mdat')];
    longer('ipco', 40); longer('iprp', 41); longer('meta', 41); longer('ipma', 1);
    avif.writeUInt32BE(mdat + 8 + 41, at('iloc') + 20);
    avif[ipma + 18] += 1;
    return Buffer.concat([avif.subarray(0, ipma), clap, avif.subarray(ipma, mdat), Buffer.from([0x84]), avif.subarray(mdat)]);
};

test('a small part of a huge picture is refused, and so is a picture of very long lines', async () => {
    const small = cutOut(await photo(400, 300).avif({ effort: 0 }).toBuffer());
    assert.equal((await enhanceLocally(small)).width, 100);
    const part = cutOut(await photo(5100, 5000).avif({ effort: 0 }).toBuffer());
    const { width, height } = await sharp(part).metadata();
    assert.deepEqual([width, height], [100, 100]);
    await assert.rejects(enhanceLocally(part), /Picture too large/);
    await assert.rejects(convertForOlderPhones(part), /Picture too large/);
    await assert.rejects(enhanceLocally(await photo(70_000, 10).png().toBuffer()), /Picture too large/);
});

test('the kinds and sizes that phones really send are opened', async () => {
    for (const kind of ['jpeg', 'png', 'webp', 'avif', 'gif', 'tiff']) {
        const body = await photo(400, 300)[kind]().toBuffer();
        assert.ok(await convertImageForWeb(body), kind);
        assert.equal((await enhanceLocally(body)).width, 400, kind);
    }
    // 200 million points: the largest camera in a phone.
    const huge = await photo(16320, 12240).jpeg().toBuffer();
    const { width, height } = await sharp(await convertImageForWeb(huge)).metadata();
    assert.deepEqual([width, height], [1920, 1440]);
});
