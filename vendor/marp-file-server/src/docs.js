/**
 * The documentation this server gives about itself.
 *
 * - `/api-docs` is the API reference, and `/openapi.json` the same for programs. Both come
 *   from the table in `api.js`.
 * - `/developer-docs` describes the code, from the comments in it.
 *
 * Nothing here is written by hand or built beforehand, so it is always about the version
 * that is running. It says nothing private, and needs no sign-in.
 *
 * @module docs
 */

import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const here = (path) => fileURLToPath(new URL(`../${path}`, import.meta.url));
const escape = (text) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const WHO = {
  anyone: 'Anyone.',
  signedIn: 'Anybody signed in to MARP, GPU workers, and MARP itself.',
  marp: 'Only a MARP itself, with its key.',
  manager: 'Only the MARP that manages this file server: the first it worked for, unless it was handed over.',
  writer: 'MARP itself, and GPU workers for the kinds that allow it.',
};
const TAGS = {
  Files: 'Storing and fetching. Files are grouped into kinds, such as `map-tiles`, that MARP sets up.',
  Uploads: 'Sending a large file in as many goes as it takes.',
  'Kinds and limits': 'What is kept for good, what has a size limit, and what has been removed to stay within one.',
  Backups: 'Copies of the files on other drives of this computer. Each MARP says which of its files go where.',
  MARPs: 'One file server can work for several MARPs. Each has an area of its own, and none can see another\'s files. It phones each of them to say how it is.',
  'The server': 'How it is doing.',
};

/** The API as an OpenAPI document. */
export function openApi(routes, version) {
  const paths = {};
  for (const route of routes) {
    const operation = (method) => ({
      tags: [route.tag], summary: method === 'HEAD' ? 'Size, type and sha256, without the file' : route.summary, description: `${route.description}\n\n**Who may:** ${WHO[route.who]}`,
      operationId: `${method.toLowerCase()} ${route.path}`.replace(/[^a-z]+(.)?/gi, (_, c) => (c || '').toUpperCase()),
      ...(route.params ? { parameters: route.params.map((p) => (p.in === 'path' ? { ...p, required: true } : p)) } : {}),
      ...(route.body ? { requestBody: { required: true, content: route.body.file ? { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } } : { 'application/json': { schema: route.body.schema } } } } : {}),
      responses: {
        ...Object.fromEntries(Object.entries(route.replies).map(([status, { description, schema, file }]) => [status, {
          description,
          ...(method === 'HEAD' || (!schema && !file) ? {} : { content: file ? { '*/*': { schema: { type: 'string', format: 'binary' } } } : { 'application/json': { schema } } }),
        }])),
        ...(route.who === 'anyone' ? {} : { 401: { description: 'Not signed in to MARP.' } }),
        default: { description: 'Refused, with the reason.', content: { 'application/json': { schema: { $ref: '#/components/schemas/Refusal' } } } },
      },
      security: route.who === 'anyone' ? [] : ['marp', 'manager'].includes(route.who) ? [{ marpKey: [] }] : [{ marpKey: [] }, { marpSignIn: [] }, { marpToken: [] }],
    });
    paths[route.path] ??= {};
    paths[route.path][route.method.toLowerCase()] = operation(route.method);
    if (route.head) paths[route.path].head = operation('HEAD');
  }
  return {
    openapi: '3.0.3',
    info: { title: 'MARP File Server', version, description: 'Stores MARP\'s files on their own server, controlled by MARP.\n\nSigning in to MARP is signing in here. There are no separate accounts, and links do not expire. When this server works for several MARPs, a person or a GPU worker adds `?marp=` and the id of theirs. A refusal always has the form `{"error": {"code", "message"}}`.', license: { name: 'Apache 2.0', url: 'https://www.apache.org/licenses/LICENSE-2.0' } },
    servers: [{ url: '/', description: 'This server' }],
    tags: Object.entries(TAGS).map(([name, description]) => ({ name, description })),
    paths,
    components: {
      schemas: { Refusal: { type: 'object', properties: { error: { type: 'object', properties: { code: { type: 'string', description: 'For programs. It does not change.' }, message: { type: 'string', description: 'For people.' } } } } } },
      securitySchemes: {
        marpSignIn: { type: 'apiKey', in: 'cookie', name: 'connect.sid', description: 'A browser signed in to MARP, when both have the same host name.' },
        marpToken: { type: 'http', scheme: 'bearer', description: 'The token a GPU worker or application already uses with MARP.' },
        marpKey: { type: 'apiKey', in: 'header', name: 'x-marp-files-key', description: 'The key MARP and this server share. Only MARP has it.' },
      },
    },
  };
}

// ---- developer documentation

const inline = (text) => escape(text)
  .replace(/`([^`]+)`/g, (_, code) => `<code>${code}</code>`)
  .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
  .replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (_, alt, src) => (/^https?:/.test(src) ? '' : `<img src="/${src}" alt="${alt}">`))
  .replace(/\[([^\]]*)\]\(([^)\s]+)\)/g, (_, words, to) => (words ? `<a href="${/^(https?:|#)/.test(to) ? to : `https://github.com/MarineAppliedResearch/marp-file-server/blob/master/${to}`}">${words}</a>` : ''));

/** Enough Markdown for this repository's own README and comments. */
export function markdown(text) {
  const out = [];
  const blocks = text.replace(/\r/g, '').replace(/<!--[\s\S]*?-->/g, '').split(/\n{2,}|(?=^```)/m);
  for (let i = 0; i < blocks.length; i += 1) {
    let block = blocks[i].trimEnd();
    if (!block.trim()) continue;
    if (block.startsWith('```')) {
      while (!/\n```\s*$/.test(block) && i + 1 < blocks.length) block += `\n\n${blocks[i += 1].trimEnd()}`;
      out.push(`<pre><code>${escape(block.replace(/^```.*\n/, '').replace(/\n+```\s*$/, ''))}</code></pre>`);
      continue;
    }
    const lines = block.trim().split('\n');
    const heading = /^(#{1,4}) (.*)/.exec(lines[0]);
    if (heading) {
      const id = heading[2].toLowerCase().replace(/[^a-z0-9]+/g, '-');
      out.push(`<h${heading[1].length} id="${id}">${inline(heading[2])}</h${heading[1].length}>`);
      if (lines.length > 1) out.push(markdown(lines.slice(1).join('\n')));
    } else if (/^\|/.test(lines[0]) && lines.length > 1) {
      const cells = (line) => line.replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((c) => inline(c.trim()));
      out.push(`<table><thead><tr>${cells(lines[0]).map((c) => `<th>${c}</th>`).join('')}</tr></thead><tbody>${lines.slice(2).map((l) => `<tr>${cells(l).map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table>`);
    } else if (/^\s*[-*] /.test(lines[0])) {
      const items = [];
      for (const line of lines) if (/^\s*[-*] /.test(line)) items.push(line.replace(/^\s*[-*] /, '')); else items.push(`${items.pop()} ${line.trim()}`);
      out.push(`<ul>${items.map((item) => `<li>${inline(item)}</li>`).join('')}</ul>`);
    } else if (/^</.test(lines[0])) {
      const words = [...block.matchAll(/<img[^>]*src="([^":]+)"[^>]*>/g)].map(([, src]) => `<img class="logo" src="/${src}" alt="">`);
      if (words.length) out.push(`<p>${words.join('')}</p>`);
    } else out.push(`<p>${inline(lines.join(' '))}</p>`);
  }
  return out.join('\n');
}

/** What the comments in a file say: the file itself, then each thing described in it. */
export function describeCode(source) {
  const items = [];
  let about = '';
  for (const [, comment, after] of source.replace(/\r/g, '').matchAll(/\/\*\*([\s\S]*?)\*\/[ \t]*\n?([^\n]*)/g)) {
    const words = comment.split('\n').map((l) => l.replace(/^\s*\* ?/, '').trimEnd()).join('\n').trim();
    const [description] = words.split(/(?:^|\n)(?=@|[^\n]*\s@module )/);
    const tags = [...words.matchAll(/^@(param|returns)\s+(?:\{((?:[^{}]|\{[^}]*\})*)\}\s*)?([^@]*)/gm)].map(([, tag, type, rest]) => ({ tag, type, rest: rest.replace(/\n+/g, ' ').trim() }));
    if (/@module/.test(words)) { about = words.replace(/\s*@module.*/, '').trim(); continue; }
    const name = /^\s*(?:export )?(?:default )?(?:(?:async )?function\*? (\w+)|class (\w+)|const (\w+)|(?:static |async |\* ?)*(#?\w+)\s*\()/.exec(after);
    if (!name) { if (!about) about = words; continue; }
    const what = name[2] ? 'class' : name[3] ? 'value' : name[4] ? 'method' : 'function';
    if (name[4]?.startsWith('#')) continue; // for the inside of the class only
    items.push({ name: name[1] || name[2] || name[3] || name[4], what, line: after.trim().replace(/\s*\{$/, ''), description: description.startsWith('@') ? '' : description.trim(), tags });
  }
  return { about, items };
}

const codeFiles = () => [...readdirSync(here('src')).filter((f) => f.endsWith('.js')).map((f) => `src/${f}`), ...readdirSync(here('src/engine')).map((f) => `src/engine/${f}`), ...readdirSync(here('scripts')).map((f) => `scripts/${f}`)];

const page = (title, body, head = '') => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escape(title)}</title>
<link rel="icon" href="/docs-assets/marp-mark.png">${head}</head><body>${body}</body></html>`;
const bar = (here_, other) => `<header class="marp-bar"><a class="marp-bar__brand" href="/developer-docs"><img src="/docs-assets/marp-logo-compact.png" alt="MARP" height="26"></a><span class="marp-bar__here">File Server ${here_}</span><div class="marp-bar__links">${other}</div></header>`;

function developerPage(wanted) {
  const files = codeFiles();
  if (wanted && !files.includes(wanted)) return null;
  const link = (file) => `<a href="/developer-docs/${file}"${file === wanted ? ' class="here"' : ''}>${file.replace(/^src\//, '')}</a>`;
  let content;
  if (!wanted) content = markdown(readFileSync(here('README.md'), 'utf8'));
  else {
    const source = readFileSync(here(wanted), 'utf8');
    const { about, items } = describeCode(source);
    content = `<h1>${wanted}</h1>${markdown(about)}${items.map(({ name, what, line, description, tags }) => `<section><h3 id="${escape(name)}">${escape(name)} <small>${what}</small></h3><pre class="line"><code>${escape(line)}</code></pre>${markdown(description)}${tags.length ? `<table><tbody>${tags.map((t) => { const [first, ...rest] = t.tag === 'returns' ? ['gives', t.rest] : t.rest.split(/\s+/); return `<tr><td><code>${escape(first)}</code></td><td>${t.type ? `<code>${escape(t.type)}</code>` : ''}</td><td>${inline(rest.join(' '))}</td></tr>`; }).join('')}</tbody></table>` : ''}</section>`).join('')}<details><summary>The code</summary><pre><code>${escape(source)}</code></pre></details>`;
  }
  return page(wanted ? `${wanted} - MARP File Server` : 'MARP File Server developer documentation', `${bar('developer documentation', '<a href="/api-docs">API reference</a>')}
<div class="docs"><nav><a href="/developer-docs"${wanted ? '' : ' class="here"'}>Read me</a><h2>Server</h2>${files.filter((f) => /^src\/[^/]+$/.test(f)).map(link).join('')}<h2>Storage engine</h2>${files.filter((f) => f.startsWith('src/engine')).map(link).join('')}<h2>Scripts</h2>${files.filter((f) => f.startsWith('scripts')).map(link).join('')}</nav><main>${content}</main></div>`, '<link rel="stylesheet" href="/docs-assets/developer-docs.css">');
}

const ASSETS = {
  '/docs-assets/marp-logo-compact.png': ['image/png', 'assets/docs/marp-logo-compact.png'],
  '/docs-assets/marp-mark.png': ['image/png', 'assets/docs/marp-mark.png'],
  '/assets/readme/marp-logo.png': ['image/png', 'assets/readme/marp-logo.png'],
  '/docs-assets/api-docs.css': ['text/css', 'assets/docs/api-docs.css'],
  '/docs-assets/developer-docs.css': ['text/css', 'assets/docs/developer-docs.css'],
  '/docs-assets/swagger-ui.css': ['text/css', 'assets/docs/swagger-ui/swagger-ui.css'],
  '/docs-assets/swagger-ui.js': ['text/javascript', 'assets/docs/swagger-ui/swagger-ui-bundle.js'],
  '/docs-assets/api-docs.js': ['text/javascript', 'assets/docs/api-docs.js'],
};

/** Answers the documentation's addresses. The function it gives back says whether it did. */
export function docsPages(routes, version) {
  const send = (res, type, body, headers = {}) => {
    res.writeHead(200, { 'content-type': type.startsWith('image/') ? type : `${type}; charset=utf-8`, 'content-length': Buffer.byteLength(body), 'x-content-type-options': 'nosniff', ...headers }).end(body);
    return true;
  };
  // Nothing from anywhere else, and never inside another page.
  const html = { 'cache-control': 'no-cache', 'content-security-policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'" };
  return async function docs(pathname, res) {
    if (pathname === '/openapi.json') return send(res, 'application/json', JSON.stringify(openApi(routes, version), null, 2), { 'cache-control': 'no-cache' });
    if (pathname === '/api-docs' || pathname === '/api-docs/') return send(res, 'text/html', page('MARP File Server API reference', `${bar('API reference', '<a href="/openapi.json">OpenAPI</a><a href="/developer-docs">Developer documentation</a>')}<div id="swagger-ui"></div><script src="/docs-assets/swagger-ui.js"></script><script src="/docs-assets/api-docs.js"></script>`, '<link rel="stylesheet" href="/docs-assets/swagger-ui.css"><link rel="stylesheet" href="/docs-assets/api-docs.css">'), html);
    if (pathname === '/developer-docs' || pathname.startsWith('/developer-docs/')) {
      const found = developerPage(pathname.slice('/developer-docs/'.length));
      return found ? send(res, 'text/html', found, html) : false;
    }
    if (Object.hasOwn(ASSETS, pathname)) return send(res, ASSETS[pathname][0], readFileSync(here(ASSETS[pathname][1])), { 'cache-control': 'max-age=3600' });
    if (pathname === '/') { res.writeHead(302, { location: '/developer-docs' }).end(); return true; }
    return false;
  };
}
