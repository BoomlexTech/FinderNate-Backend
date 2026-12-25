import sharp from 'sharp';

// The picture library looks at what a file is, whatever its name or type says, and
// can open far more than photos. A drawing (SVG) is a small program: one of 40 KB can
// take gigabytes of memory, and no limit below holds for it. So only the kinds that
// photos come in are opened. This counts for the whole server, wherever sharp is used.
sharp.block({ operation: ['VipsForeignLoad'] });
sharp.unblock({
    operation: ['Jpeg', 'Png', 'Webp', 'Heif', 'Nsgif', 'Tiff'].map((kind) => `VipsForeignLoad${kind}`),
});

// A file of 3 KB can say that it is a picture of 16000 x 16000 points, and while it is
// read it takes all the memory that needs. Measured per million points: 15 MB for AVIF,
// up to 6 MB for a JPEG stored in several passes, 4 MB for a PNG. An ordinary JPEG is
// made smaller while it is read, so the largest phone photos (200 million) are fine.
const MILLION = 1000 * 1000;
const maxPixelsOf = ({ format, isProgressive }) => {
    // An interlaced PNG is kept whole in memory: 11 MB per million points with 16 bits.
    if (format === 'heif' || (format === 'png' && isProgressive)) return 25 * MILLION;
    return format === 'jpeg' && !isProgressive ? 268 * MILLION : 100 * MILLION;
};

// A picture is read line by line, and a PNG of 65 bytes can have lines of a million
// points. This is the longest side a JPEG can have.
const MAX_SIDE = 65500;

/**
 * The points of the largest picture inside an AVIF. Its width and height can be those
 * of a small part (cut out, a tile, a layer), while all of the large one is read. Every
 * picture inside has its size in a box "ispe", and the decoder refuses a larger one.
 * The byte after that name is its version, which is always 0: so the same four letters
 * somewhere in the points of an ordinary photo do not count.
 */
export const largestInsideHeif = (buffer) => {
    let largest = 0;
    for (let at = buffer.indexOf('ispe'); at !== -1 && at + 16 <= buffer.length; at = buffer.indexOf('ispe', at + 4)) {
        if (buffer[at + 4] === 0) largest = Math.max(largest, buffer.readUInt32BE(at + 8) * buffer.readUInt32BE(at + 12));
    }
    return largest;
};

/** A photo somebody sent, ready to be worked on. Throws when it is none, or too large to be safe. */
export const openUploadedPicture = async (buffer) => {
    const info = await sharp(buffer, { failOn: 'none', limitInputPixels: false }).metadata();
    const pixels = Math.max(info.width * info.height, info.format === 'heif' ? largestInsideHeif(buffer) : 0);
    if (pixels > maxPixelsOf(info) || Math.max(info.width, info.height) > MAX_SIDE) throw new Error(`Picture too large: ${info.width} x ${info.height}`);
    return { image: sharp(buffer, { failOn: 'none' }), info };
};
