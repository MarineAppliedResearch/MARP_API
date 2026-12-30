/**
 * Puts another version of the storage engine in this repository, for both systems:
 *
 *   npm run engine:pack -- <version> <weed.exe for Windows> <weed for Linux>
 *
 * Only for changing the version, with programs already checked against SeaweedFS's own release.
 * They are packed as small as they go, which takes several minutes. Run the engine tests after.
 */

import { createReadStream, createWriteStream, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { constants, createBrotliCompress } from 'node:zlib';
import { PACKED, sha256File } from '../src/engine/release.js';

const [version, windows, linux] = process.argv.slice(2);
if (!/^\d+\.\d+$/.test(version || '') || !windows || !linux) {
  console.error('Say which version, then the Windows program and the Linux one.');
  process.exit(1);
}

mkdirSync(PACKED, { recursive: true });
for (const file of readdirSync(PACKED)) if (file.endsWith('.br')) rmSync(join(PACKED, file));

const pack = async (from, packed) => {
  const size = statSync(from).size;
  const params = { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_LGWIN]: 24, [constants.BROTLI_PARAM_SIZE_HINT]: size };
  await pipeline(createReadStream(from), createBrotliCompress({ params }), createWriteStream(join(PACKED, packed)));
  console.log(`${packed}: ${(statSync(join(PACKED, packed)).size / 1024 ** 2).toFixed(1)} MB, from ${(size / 1024 ** 2).toFixed(1)} MB`);
  return { packed, size, sha256: await sha256File(from) };
};
const [win, lin] = await Promise.all([pack(windows, 'weed-windows-x64.br'), pack(linux, 'weed-linux-x64.br')]);
writeFileSync(join(PACKED, 'release.json'), `${JSON.stringify({ version, programs: { 'win32-x64': win, 'linux-x64': lin } }, null, 2)}\n`);
