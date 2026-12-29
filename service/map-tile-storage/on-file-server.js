/**
 * Map tiles kept on the MARP File Server (MARP#40). It removes the oldest past the limit;
 * MARP only tells it what the limit is.
 *
 * @module service/map-tile-storage/on-file-server
 */

'use strict';

const fileServer = require('../file-server.service');

const KIND = 'map-tiles';

/** @param {() => Promise<number>} maxBytes - The limit set on the admin page. */
module.exports = function onFileServer(maxBytes) {
    let told = null;                 // the limit it was last given, by this MARP

    async function tellLimit() {
        const limit = await maxBytes();
        if (told === limit) return null;
        const answer = await fileServer.setKind(KIND, { workersMayWrite: false, maxBytes: limit });
        told = limit;
        return answer;
    }

    return {
        find: (name) => fileServer.find(KIND, name),
        storedAt: async (name) => { const found = await fileServer.find(KIND, name, { bytes: false }); return found && found.storedAt; },
        directAddress: (name) => fileServer.directAddress(KIND, name),

        async keep(name, bytes, type) {
            await tellLimit();
            try {
                await fileServer.put(KIND, name, bytes, type);
            } catch (error) {
                // It has been set up afresh since it was last told.
                if (error.code !== 'NO_SUCH_KIND') throw error;
                told = null;
                await tellLimit();
                await fileServer.put(KIND, name, bytes, type);
            }
            return { bytes };
        },

        async enforce() {
            told = null;
            const { removed } = await tellLimit();
            return { evicted: removed.files, bytesFreed: removed.bytes };
        },

        async usage() {
            await tellLimit();
            const kind = (await fileServer.kinds()).find((k) => k.name === KIND);
            return { bytes: kind ? kind.bytes : 0, tiles: kind ? kind.files : 0 };
        },

        location: () => 'File server',
    };
};
