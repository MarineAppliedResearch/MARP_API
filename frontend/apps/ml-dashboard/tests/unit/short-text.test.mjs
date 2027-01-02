/**
 * No paragraphs on the screens: a few words in view, the explanation in a hover.
 *
 * Isaac has asked for this more than once, so it is a check rather than a note. It reads what
 * the pages and `screens.js` are written with; a `title` may say as much as it needs to.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

const app = new URL('../../', import.meta.url);
const MOST = 60;
const read = (name) => readFileSync(new URL(name, app), 'utf8');

for (const page of readdirSync(app).filter((name) => name.endsWith('.html'))) {
  test(`${page} shows no paragraphs`, () => {
    const html = read(page).replace(/<!--[^]*?-->|<(script|style|option)\b[^]*?<\/\1>/g, '');
    const long = [...html.matchAll(/>([^<>]+)</g)]
      .map(([, text]) => text.replace(/&\w+;/g, '-').replace(/\s+/g, ' ').trim()).filter((text) => text.length > MOST);
    assert.deepEqual(long, [], 'put the explanation in a title');
  });
}

test('the hints screens.js draws are a few words', () => {
  const long = [...read('screens.js').matchAll(/class="hint"[^>]*>([^<>`$]+)/g)]
    .map(([, text]) => text.trim()).filter((text) => text.length > MOST);
  assert.deepEqual(long, [], 'put the explanation in a title');
});
