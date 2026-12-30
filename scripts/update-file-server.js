/**
 * Refreshes the copy of the MARP File Server that MARP runs itself when it has no other (MARP#40):
 *
 *   node scripts/update-file-server.js <a checkout of marp-file-server>
 *
 * The copy is committed, storage engine and all, so that MARP needs nothing from anywhere else to
 * run it. **File servers on other computers update themselves from it.** It is never edited here: change marp-file-server, then run this.
 * `vendor/marp-file-server.json` says which commit it is, and what each file adds up to.
 */

'use strict';

const { execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const VENDOR = path.join(__dirname, '..', 'vendor');
const COPY = path.join(VENDOR, 'marp-file-server');
const LIST = path.join(VENDOR, 'marp-file-server.json');
// What it takes to run, and to describe itself. Its tests stay with it.
const PARTS = ['src', 'scripts', 'assets', 'vendor', '.env.example', 'LICENSE', 'NOTICE', 'README.md', 'package.json'];

const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/** Every file under a folder, named from it, with `/`. */
const filesIn = (dir, under = '') => fs.readdirSync(path.join(dir, under), { withFileTypes: true })
    .flatMap((entry) => (entry.isDirectory() ? filesIn(dir, `${under}${entry.name}/`) : [`${under}${entry.name}`])).sort();

function update(from) {
    const git = (...args) => execFileSync('git', ['-C', from, ...args], { encoding: 'utf8' });
    if (JSON.parse(fs.readFileSync(path.join(from, 'package.json'), 'utf8')).name !== 'marp-file-server') throw new Error(`${from} is not marp-file-server.`);
    if (git('status', '--porcelain').trim()) throw new Error('It has changes that are not committed, so the copy could not be traced. Commit them first.');
    const names = git('ls-files', '-z', '--', ...PARTS).split('\0').filter(Boolean).sort();

    fs.rmSync(COPY, { recursive: true, force: true });
    const files = {};
    for (const name of names) {
        fs.mkdirSync(path.dirname(path.join(COPY, name)), { recursive: true });
        fs.copyFileSync(path.join(from, name), path.join(COPY, name));
        files[name] = sha256(path.join(COPY, name));
    }
    const commit = git('rev-parse', 'HEAD').trim();
    // When it was made, by which a file server knows whether it is newer than its own.
    const release = Number(git('log', '-1', '--format=%ct').trim());
    fs.writeFileSync(LIST, `${JSON.stringify({ commit, release, files }, null, 2)}\n`);
    return { commit, count: names.length };
}

module.exports = { COPY, LIST, filesIn, sha256 };

if (require.main === module) {
    try {
        if (!process.argv[2]) throw new Error('Say where a checkout of marp-file-server is.');
        const { commit, count } = update(path.resolve(process.argv[2]));
        console.log(`Copied ${count} files of marp-file-server ${commit.slice(0, 9)}.`);
    } catch (error) { console.error(error.message); process.exitCode = 1; }
}
