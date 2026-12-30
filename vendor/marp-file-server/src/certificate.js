/**
 * Makes this server's own certificate, for when it listens to other computers and nobody has
 * given it one. A MARP remembers it when the two first meet, so nobody has to vouch for it.
 *
 * Node can sign one but has no way to write one, so the few fields it needs are written here.
 *
 * @module certificate
 */

import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { toPem } from './trust.js';

const YEARS = 20;

const der = (tag, ...parts) => {
  const body = Buffer.concat(parts);
  const size = [];
  for (let n = body.length; n > 0; n >>>= 8) size.unshift(n & 0xff);
  return Buffer.concat([Buffer.from(body.length < 128 ? [tag, body.length] : [tag, 0x80 | size.length, ...size]), body]);
};
const sequence = (...parts) => der(0x30, ...parts);
const ECDSA_SHA256 = sequence(der(0x06, Buffer.from('2a8648ce3d040302', 'hex')));
const COMMON_NAME = der(0x06, Buffer.from('550403', 'hex'));
const ALT_NAMES = der(0x06, Buffer.from('551d11', 'hex'));
const day = (date) => der(0x18, Buffer.from(`${date.toISOString().replace(/[-:T]/g, '').slice(0, 14)}Z`));

/** A certificate and its private key, both as text. */
export function makeCertificate(name = hostname()) {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const who = sequence(der(0x31, sequence(COMMON_NAME, der(0x0c, Buffer.from(`MARP File Server ${name}`.slice(0, 64))))));
  const from = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const to = new Date(from);
  to.setFullYear(to.getFullYear() + YEARS);
  const serial = randomBytes(16);
  serial[0] = (serial[0] & 0x7f) | 0x40; // a positive number, with no zero in front
  const names = sequence(der(0x82, Buffer.from(name.replace(/[^\x21-\x7e]/g, '-'))));
  const facts = sequence(
    der(0xa0, der(0x02, Buffer.from([2]))), der(0x02, serial), ECDSA_SHA256, who, sequence(day(from), day(to)), who,
    publicKey.export({ type: 'spki', format: 'der' }), der(0xa3, sequence(sequence(ALT_NAMES, der(0x04, names)))),
  );
  const whole = sequence(facts, ECDSA_SHA256, der(0x03, Buffer.from([0]), sign('sha256', facts, privateKey)));
  return { cert: toPem(whole), key: privateKey.export({ type: 'pkcs8', format: 'pem' }) };
}

/** The files of this server's own certificate, made the first time. */
export function ownCertificate(configDir) {
  const files = { cert: join(configDir, 'certificate.pem'), key: join(configDir, 'certificate-key.pem') };
  if (!existsSync(files.cert) || !existsSync(files.key)) {
    const made = makeCertificate();
    writeFileSync(files.key, made.key, { mode: 0o600 });
    writeFileSync(files.cert, made.cert);
  }
  return files;
}
