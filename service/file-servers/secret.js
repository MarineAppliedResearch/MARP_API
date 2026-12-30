/**
 * Seals the key MARP shares with a file server before it goes in the database.
 *
 * What opens it is a file on this computer, or FILE_SERVERS_SECRET. So a copy of the database
 * loaded somewhere else cannot reach the file servers, and a second MARP made from it cannot
 * delete the first one's files.
 *
 * @module service/file-servers/secret
 */

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const FILE = () => path.join(__dirname, '..', '..', 'storage', 'file-servers.secret');

function secret() {
    const given = String(process.env.FILE_SERVERS_SECRET || '').trim();
    if (given) return crypto.createHash('sha256').update(given).digest();
    const file = FILE();
    if (!fs.existsSync(file)) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        // Only the first of two started together makes it.
        try { fs.writeFileSync(file, crypto.randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    return Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'hex');
}

function seal(text) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', secret(), iv);
    const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
}

/** What was sealed, or null when it was sealed on another computer. */
function unseal(sealed) {
    if (!sealed) return null;
    try {
        const all = Buffer.from(sealed, 'base64');
        const decipher = crypto.createDecipheriv('aes-256-gcm', secret(), all.subarray(0, 12));
        decipher.setAuthTag(all.subarray(12, 28));
        return Buffer.concat([decipher.update(all.subarray(28)), decipher.final()]).toString('utf8');
    } catch (error) { return null; }
}

module.exports = { seal, unseal };
