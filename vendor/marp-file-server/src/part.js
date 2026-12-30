/**
 * This file server as part of another program: MARP, when it has no file server of its own.
 *
 * It is the same server, started with `fork`. The parent sends its settings, named as in `.env`,
 * and is told when it is ready. **It stops when its parent does,** however the parent ends.
 *
 * Messages in: `{ settings, engineDir }`, once, where `engineDir` is a folder to unpack its
 * storage engine into. Messages out: `{ state: 'ready', port }`, or `{ state: 'failed', message }`.
 *
 * @module part
 */

import { fileURLToPath } from 'node:url';
import { readConfig } from './config.js';
import { start } from './main.js';

const tell = (message) => { if (process.connected) process.send(message); };

export const serve = ({ settings, engineDir }, { say = console.log } = {}) => start({ ...readConfig(settings), engineDir }, { say });

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let running = null;
  let ending = false;
  const end = async (code = 0) => {
    if (ending) return;
    ending = true;
    await running?.stop().catch(() => {});
    process.exit(code);
  };
  process.on('disconnect', () => end());
  // Ctrl+C reaches it as well as its parent, which says when to stop by ending.
  for (const signal of ['SIGINT', 'SIGBREAK']) process.on(signal, () => {});
  process.on('SIGTERM', () => end());
  process.once('message', async (message) => {
    try {
      running = await serve(message);
      if (ending) { await running.stop(); process.exit(0); }
      tell({ state: 'ready', port: running.port });
    } catch (error) {
      tell({ state: 'failed', message: error.message });
      setTimeout(() => end(1), 100);
    }
  });
}
