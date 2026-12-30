/** Turns one HEIC photo into a JPEG, or null if it cannot be read. See heic.ts. */
import { parentPort, workerData } from 'node:worker_threads';
import decode from 'heic-decode';
import sharp from 'sharp';

/** Phones take up to 50 megapixels. Each one needs 4 bytes here. */
const MAX_PIXELS = 60_000_000;
/** The size the app also gives to other photos. */
const MAX_SIDE = 2048;

async function read(buffer: Uint8Array) {
  try {
    const [image] = await decode.all({ buffer });
    return image && image.width * image.height <= MAX_PIXELS ? await image.decode() : null;
  } catch {
    return null;
  }
}

const image = await read(workerData as Uint8Array);
const jpeg =
  image &&
  (await sharp(image.data, { raw: { width: image.width, height: image.height, channels: 4 } })
    .resize({ width: MAX_SIDE, height: MAX_SIDE, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 85 })
    .toBuffer());
parentPort!.postMessage(jpeg);
