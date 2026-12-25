import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { convertImageForWeb } from '../../src/utils/bunny.js';

const photo = (width, height, extra = {}) =>
    sharp({ create: { width, height, channels: 3, background: { r: 200, g: 120, b: 40 }, ...extra } });

test('a photo is stored as AVIF, turned the right way up and at most 1920 wide', async () => {
    const upright = await convertImageForWeb(await photo(2400, 1200).jpeg().toBuffer());
    const info = await sharp(upright).metadata();
    assert.equal(info.format, 'heif');
    assert.equal(info.compression, 'av1');
    assert.deepEqual([info.width, info.height], [1920, 960]);
    assert.equal(info.exif, undefined, 'the place and the phone of a photo are not kept');

    const lying = await photo(800, 400).withMetadata({ orientation: 6 }).jpeg().toBuffer();
    const turned = await sharp(await convertImageForWeb(lying)).metadata();
    assert.deepEqual([turned.width, turned.height], [400, 800]);
});

test('see-through pictures stay see-through; animations and other files are left alone', async () => {
    const clear = await sharp({ create: { width: 40, height: 30, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).png().toBuffer();
    assert.equal((await sharp(await convertImageForWeb(clear)).metadata()).hasAlpha, true);

    const frames = await Promise.all([10, 200].map((r) => sharp({ create: { width: 20, height: 20, channels: 3, background: { r, g: 0, b: 0 } } }).png().toBuffer()));
    const animated = await sharp(frames, { join: { animated: true } }).webp().toBuffer();
    assert.equal(await convertImageForWeb(animated), null);
    assert.equal(await convertImageForWeb(Buffer.from('not a picture')), null);
});
