/* global AbortSignal */
import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import path from 'node:path';

export const watchRecordFile = 'hot-reload.json';
export const watchStopFailure =
  'Hot reload shutdown was not confirmed. Check for remaining troutline workers before restarting.';

/** @param {string} dir @param {number} port @param {string} storeId */
export async function requestWatch(dir, port, storeId, stop = false) {
  if (!storeId) return false;
  let record;
  try {
    record = JSON.parse(readFileSync(path.join(dir, watchRecordFile), 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
  const { socketPath, nonce } = record ?? {};
  if (
    record?.port !== port ||
    record.storeId !== storeId ||
    typeof socketPath !== 'string' ||
    !/^\/tmp\/pi-troutline-[a-z0-9]{6}\/control\.sock$/i.test(socketPath) ||
    typeof nonce !== 'string' ||
    !/^[a-f0-9-]{36}$/.test(nonce)
  )
    return false;

  // This never contacts the board port (which could be vacant or now belong to another app).
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath,
        path: stop ? '/stop' : '/status',
        method: stop ? 'POST' : 'GET',
        headers: {
          'X-Troutline-Watch': nonce,
          'X-Troutline-Store': storeId,
          'X-Troutline-Port': port,
        },
        signal: AbortSignal.timeout(stop ? 6500 : 1000),
      },
      (res) => {
        res.resume();
        res.once('error', reject);
        res.once('end', () => {
          if (res.headers['x-troutline-watch'] === nonce) {
            if (res.statusCode === 204) return resolve(true);
            if (stop && res.statusCode === 503) return reject(new Error(watchStopFailure));
          }
          reject(new Error('Invalid troutline hot reload owner response.'));
        });
      },
    );
    req.once('error', (err) => {
      if (err.code === 'ENOENT' || err.code === 'ECONNREFUSED') resolve(false);
      else reject(err);
    });
    req.end();
  });
}
