/**
 * The MARPs this file server works for:
 *
 *   npm run marps                           lists them, and how the last call to each went
 *   npm run marps -- add https://...:3000   works for one more; an administrator there accepts it
 *   npm run marps -- phone <id> on|off      phones it every few seconds, or does not
 *   npm run marps -- moved <id> https://... the same MARP, at a new address
 *   npm run marps -- trust <id>             its certificate was changed on purpose
 *   npm run marps -- manage <id>            it manages this server from now on, instead of the one that does
 *   npm run marps -- remove <id>            stops working for it, once it has no files here
 *
 * The file server must be running.
 */

import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readConfig } from '../src/config.js';

const env = fileURLToPath(new URL('../.env', import.meta.url));

function ask({ host, port, tls, dataDir }, method, path, body) {
  const { key } = JSON.parse(readFileSync(join(dataDir, 'config', 'local-key.json'), 'utf8'));
  const text = body ? Buffer.from(JSON.stringify(body)) : null;
  return new Promise((done, failed) => {
    // Only ever sent to this computer, so the name in its certificate does not matter.
    const req = (tls ? https : http).request({ host: ['0.0.0.0', '::'].includes(host) ? '127.0.0.1' : host, port, method, path: `/v1/marps${path}`, rejectUnauthorized: false, headers: { 'x-marp-files-key': key, ...(text ? { 'content-type': 'application/json', 'content-length': text.length } : {}) } }, async (res) => {
      const chunks = [];
      for await (const chunk of res) chunks.push(chunk);
      const answer = JSON.parse(Buffer.concat(chunks).toString() || 'null');
      if (res.statusCode >= 300) failed(new Error(answer?.error?.message || `The file server answered ${res.statusCode}.`)); else done(answer);
    });
    req.once('error', (error) => failed(new Error(`The file server is not answering (${error.code || error.message}).`)));
    req.end(text);
  });
}

const line = (m) => `${m.id.padEnd(9)} ${m.address}${m.name ? ` (${m.name})` : ''}${m.manages ? ', manages this server' : ''}\n          ${m.home.state}${m.home.reason ? `: ${m.home.reason}` : ''}. ${m.files} files, ${(m.bytes / 1024 ** 3).toFixed(1)} GB.`;

export async function run(config, [command = 'list', first, second], say = console.log) {
  const at = `/${encodeURIComponent(first || '')}`;
  if (command === 'list') {
    const { marps } = await ask(config, 'GET', '');
    say(marps.length ? marps.map(line).join('\n') : 'None yet. Add one with: npm run marps -- add https://address:port');
  } else if (command === 'add' && first) say(line(await ask(config, 'POST', '', { url: first })));
  else if (command === 'phone' && ['on', 'off'].includes(second)) say(line(await ask(config, 'PUT', at, { phoneHome: second === 'on' })));
  else if (command === 'moved' && second) say(line(await ask(config, 'PUT', at, { url: second })));
  else if (command === 'trust' && first) say(line(await ask(config, 'PUT', at, { trustAgain: true })));
  else if (command === 'manage' && first) say(line(await ask(config, 'PUT', at, { manages: true })));
  else if (command === 'remove' && first) { await ask(config, 'DELETE', at); say('It is gone.'); } else throw new Error('Use one of: list, add <address>, phone <id> on|off, moved <id> <address>, trust <id>, manage <id>, remove <id>');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    if (existsSync(env)) process.loadEnvFile(env);
    await run(readConfig(), process.argv.slice(2));
  } catch (error) { console.error(error.message); process.exit(1); }
}
