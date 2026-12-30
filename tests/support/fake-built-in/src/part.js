/** Stands in for the file server's own `part.js`: the same messages, and nothing kept. */
const http = require('http');
const fs = require('fs');
process.on('disconnect', () => process.exit(0));
process.on('message', ({ settings }) => {
    const tries = 'tries.txt';
    fs.appendFileSync(tries, 'x');
    // Told to fail so many times first, as when an earlier one is still stopping.
    const fail = fs.existsSync('fail.txt') ? Number(fs.readFileSync('fail.txt', 'utf8')) : 0;
    if (fs.readFileSync(tries, 'utf8').length <= fail) { process.send({ state: 'failed', message: 'not yet' }); setTimeout(() => process.exit(1), 20); return; }
    http.createServer((req, res) => {
        if (req.url === '/crash') process.exit(3);
        res.end(JSON.stringify({ key: req.headers['x-marp-files-key'] === settings.MARP_FILES_KEY, settings: { ...settings, MARP_FILES_KEY: undefined } }));
    }).listen(Number(settings.MARP_FILES_PORT), '127.0.0.1', () => process.send({ state: 'ready', port: Number(settings.MARP_FILES_PORT) }));
});
