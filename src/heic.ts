import { extname } from 'node:path';
import { Worker } from 'node:worker_threads';

const TIMEOUT_MS = 20_000;

// This file is .ts in development and .js once built, and so is the worker.
const worker = new URL(`./heic-worker${extname(import.meta.url)}`, import.meta.url);

let last: Promise<unknown> = Promise.resolve();

/**
 * A JPEG of a HEIC photo, which browsers and Discord do not show. null if it cannot
 * be read. Decoding is heavy, so it happens off the main thread, one at a time.
 */
export function heicToJpeg(photo: Buffer): Promise<Buffer | null> {
  const job = last.then(() => convert(photo));
  last = job.catch(() => undefined);
  return job;
}

function convert(photo: Buffer): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    const thread = new Worker(worker, { workerData: photo });
    const timer = setTimeout(() => finish(null), TIMEOUT_MS);
    function finish(jpeg: Uint8Array | null) {
      clearTimeout(timer);
      resolve(jpeg && Buffer.from(jpeg));
      void thread.terminate();
    }
    thread.once('message', finish);
    thread.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}
