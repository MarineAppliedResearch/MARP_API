/**
 * The versions of this program there are here, and which one to run.
 *
 * One is where it was installed. Others came from MARP, each in a folder of its own in
 * `programs/` in the data folder, and the installed one is never changed. The newest runs,
 * unless it was tried and did not work.
 *
 * `programs/state.json` says which came last (`use`), what ran before it (`before`), whether it
 * has still to prove itself (`trying`), and which did not work (`failed`).
 *
 * @module programs
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { writeWhole } from './kinds.js';

/** One that did not work is tried again after this, as the fault may have been elsewhere. */
export const AGAIN_MS = 24 * 60 * 60 * 1000;

export const programsDir = (dataDir) => join(dataDir, 'programs');
export const folderOf = (dataDir, commit) => join(programsDir(dataDir), commit);

/**
 * Which version is in a folder. `release` is when its commit was made, so a larger one is newer.
 *
 * @returns {{commit: string|null, release: number}}
 */
export function releaseOf(folder) {
  try {
    const { commit, release } = JSON.parse(readFileSync(join(folder, 'release.json'), 'utf8'));
    return { commit, release };
  } catch { /* not one that came from MARP */ }
  try {
    if (!existsSync(join(folder, '.git'))) return { commit: null, release: 0 };
    const [commit, release] = execFileSync('git', ['-C', folder, 'log', '-1', '--format=%H %ct'], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim().split(' ');
    return { commit, release: Number(release) };
  } catch { return { commit: null, release: 0 }; }
}

export function readState(dataDir) {
  try { return { use: null, before: null, trying: false, failed: [], ...JSON.parse(readFileSync(join(programsDir(dataDir), 'state.json'), 'utf8')) }; } catch { return { use: null, before: null, trying: false, failed: [] }; }
}
function writeState(dataDir, state) {
  mkdirSync(programsDir(dataDir), { recursive: true });
  writeWhole(join(programsDir(dataDir), 'state.json'), state);
}

/** Why a version did not work, if it was tried lately. */
export const failureOf = (dataDir, commit) => readState(dataDir).failed.find((f) => f.commit === commit && Date.now() - Date.parse(f.at) < AGAIN_MS) ?? null;

/** The program to run now. */
export function choose({ root, dataDir }) {
  const installed = { folder: root, ...releaseOf(root), trying: false };
  const { use, trying } = readState(dataDir);
  if (!use || !existsSync(join(folderOf(dataDir, use), 'release.json'))) return installed;
  const latest = { folder: folderOf(dataDir, use), ...releaseOf(folderOf(dataDir, use)), trying };
  return latest.release > installed.release ? latest : installed;
}

/** Run this one next, on trial. */
export function tryNext(dataDir, commit) {
  const { use, failed } = readState(dataDir);
  writeState(dataDir, { use: commit, before: use === commit ? null : use, trying: true, failed: failed.filter((f) => f.commit !== commit) });
}

/** It works. What came before the one before it can go. */
export function keep(dataDir) {
  const state = readState(dataDir);
  writeState(dataDir, { ...state, trying: false });
  const needed = new Set([state.use, state.before]);
  for (const entry of readdirSync(programsDir(dataDir), { withFileTypes: true })) {
    if (entry.isDirectory() && /^[0-9a-f]{40}$/.test(entry.name) && !needed.has(entry.name)) try { rmSync(join(programsDir(dataDir), entry.name), { recursive: true, force: true }); } catch { /* still open somewhere */ }
  }
}

/** It does not work, so go back to what ran before it. */
export function goBack(dataDir, reason) {
  const { use, before, failed } = readState(dataDir);
  writeState(dataDir, { use: before, before: null, trying: false, failed: [...failed.filter((f) => f.commit !== use), { commit: use, reason, at: new Date().toISOString() }].slice(-5) });
}
