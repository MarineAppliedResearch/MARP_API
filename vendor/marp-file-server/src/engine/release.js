/**
 * The storage engine that comes with this server, packed, for each system it runs on.
 *
 * Nothing is ever downloaded. The programs are in `vendor/seaweedfs`, too large for a repository
 * unless packed, and are unpacked the first time the server starts. `release.json` beside them
 * has the version and what each must add up to. `npm run engine:pack` changes the version.
 *
 * @module engine/release
 */

import { createHash } from 'node:crypto';
import { chmodSync, createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { createBrotliDecompress } from 'node:zlib';

export const PACKED = fileURLToPath(new URL('../../vendor/seaweedfs', import.meta.url));

/** Unpacking takes seconds. One this old was cut short. */
const ABANDONED_MS = 60 * 60 * 1000;

const release = () => JSON.parse(readFileSync(join(PACKED, 'release.json'), 'utf8'));

/** The program for a machine, or a plain error naming what is supported. */
export function buildFor(platform = process.platform, arch = process.arch) {
  const { version, programs } = release();
  const build = programs[`${platform}-${arch}`];
  if (!build) throw new Error(`No storage engine for ${platform}-${arch}. Supported: ${Object.keys(programs).join(', ')}.`);
  // The version is in its name, so one that is there is whole and the right one.
  return { ...build, version, program: `weed-${version}${platform === 'win32' ? '.exe' : ''}` };
}

/** The sha256 of a file on disk. */
export async function sha256File(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

/** Unpacks one, and refuses it unless it is exactly the program that was tested. */
export async function unpack(from, to, { sha256 }) {
  const hash = createHash('sha256');
  const seen = async function* seen(chunks) { for await (const chunk of chunks) { hash.update(chunk); yield chunk; } };
  try {
    await pipeline(createReadStream(from), createBrotliDecompress(), seen, createWriteStream(to));
    if (hash.digest('hex') !== sha256) throw new Error('it is not the expected program');
  } catch (error) {
    rmSync(to, { force: true });
    throw new Error(`The storage engine in ${from} could not be unpacked: ${error.message}.`);
  }
}

/** Where the engine program is, unpacked into `dir` first when it is not there yet. */
export async function engineProgram(dir, say = () => {}) {
  const build = buildFor();
  const program = join(dir, build.program);
  if (existsSync(program)) return program;

  say(`Unpacking storage engine ${build.version}.`);
  mkdirSync(dir, { recursive: true });
  const work = `${program}.${process.pid}.new`;
  await unpack(join(PACKED, build.packed), work, build);
  // Two servers may start at once, and the first to finish is the one that counts. Windows refuses
  // to replace the program once one is running.
  try {
    chmodSync(work, 0o755);
    if (existsSync(program)) rmSync(work);
    else renameSync(work, program);
  } catch (error) { rmSync(work, { force: true }); if (!existsSync(program)) throw error; }
  for (const old of readdirSync(dir)) {
    if (!/^(weed|VERSION$)/.test(old) || old === build.program) continue;
    try {
      // Another server may be about to rename this into place. Deleting it then deletes the program.
      if (old.endsWith('.new') && Date.now() - statSync(join(dir, old)).mtimeMs < ABANDONED_MS) continue;
      rmSync(join(dir, old));
    } catch { /* still in use */ }
  }
  return program;
}
