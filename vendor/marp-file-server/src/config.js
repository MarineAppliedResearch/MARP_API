/**
 * Reads and checks the settings. Everything wrong is reported at once, before anything starts.
 *
 * @module config
 */

import { existsSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

export function readConfig(env = process.env) {
  const problems = [];
  const number = (name, fallback, min, max) => {
    const value = env[name] ? Number(env[name]) : fallback;
    if (!Number.isInteger(value) || value < min || value > max) problems.push(`${name} must be a whole number from ${min} to ${max}.`);
    return value;
  };

  // With neither, MARPs are added while it runs: npm run marps -- add https://...
  let marpUrl = null;
  if (env.MARP_URL) try { marpUrl = new URL(env.MARP_URL); } catch { problems.push('MARP_URL must be the address of MARP, such as https://marp.example.org.'); }
  if (marpUrl && !['http:', 'https:'].includes(marpUrl.protocol)) problems.push('MARP_URL must start with http:// or https://.');

  // Without one, it makes its own and hands it over when it joins.
  const key = env.MARP_FILES_KEY || null;
  if (key && key.length < 32) problems.push('MARP_FILES_KEY must be at least 32 characters.');
  if (key && !env.MARP_URL) problems.push('MARP_FILES_KEY is set, so MARP_URL must say which MARP it is shared with.');

  const host = env.MARP_FILES_HOST || '127.0.0.1';
  const cert = env.MARP_FILES_TLS_CERT || null;
  const certKey = env.MARP_FILES_TLS_KEY || null;
  if (Boolean(cert) !== Boolean(certKey)) problems.push('Set both MARP_FILES_TLS_CERT and MARP_FILES_TLS_KEY, or neither.');
  for (const file of [cert, certKey]) if (file && !existsSync(file)) problems.push(`There is no file at ${file}.`);

  const dataDir = resolve(env.MARP_FILES_DATA || './data');
  const copyDir = env.MARP_FILES_COPY_DIR ? resolve(env.MARP_FILES_COPY_DIR) : null;
  const inside = (a, b) => !relative(b, a).startsWith('..') && !isAbsolute(relative(b, a));
  if (copyDir && (inside(copyDir, dataDir) || inside(dataDir, copyDir))) problems.push('MARP_FILES_COPY_DIR and MARP_FILES_DATA must not be inside one another. The copies belong on another disk.');

  const config = {
    host,
    port: number('MARP_FILES_PORT', 3100, 1, 65535),
    // The key and everybody's sign-in must not cross a network in the open. 'own' is one it makes.
    tls: cert ? { cert, key: certKey } : LOOPBACK.has(host) ? null : 'own',
    name: env.MARP_FILES_NAME || null,
    address: env.MARP_FILES_ADDRESS || (LOOPBACK.has(host) ? host : null),
    dataDir,
    copyDir,
    key,
    marpUrl,
    allowUntrustedCert: env.MARP_ALLOW_UNTRUSTED_CERT === 'yes',
    minFreeBytes: number('MARP_FILES_MIN_FREE_GB', 20, 0, 1_000_000) * 1024 ** 3,
    // Set by the keeper, for a version that came from MARP.
    engineDir: env.MARP_FILES_ENGINE_DIR || null,
    updates: env.MARP_FILES_UPDATES !== 'no',
    enginePort: number('MARP_FILES_ENGINE_PORT', 21330, 1024, 65527),
  };
  if (problems.length) throw new Error(`The settings need fixing:\n  - ${problems.join('\n  - ')}`);
  return config;
}
