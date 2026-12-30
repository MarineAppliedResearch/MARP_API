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
    let told = { limit: null, servers: null, until: 0 };  // what they were last given, by this MARP

    async function tellLimit() {
        const limit = await maxBytes();
        await fileServer.ready();
        const servers = fileServer.arrangement(KIND);
        if (told.limit === limit && told.servers === servers && Date.now() < told.until) return null;
        const answer = await fileServer.setKind(KIND, { workersMayWrite: false, maxBytes: limit });
        // One of several that was away is told a little later.
        told = { limit, servers, until: answer.all ? Infinity : Date.now() + 30000 };
        return answer;
    }

    return {
        find: (name) => fileServer.find(KIND, name),
        direct: (name) => fileServer.direct(KIND, name),
        tell: tellLimit,

        async keep(name, bytes, type) {
            await tellLimit();
            try {
                await fileServer.put(KIND, name, bytes, type);
            } catch (error) {
                // It has been set up afresh since it was last told.
                if (error.code !== 'NO_SUCH_KIND') throw error;
                told.limit = null;
                await tellLimit();
                await fileServer.put(KIND, name, bytes, type);
            }
            return { bytes };
        },

        async enforce() {
            told.limit = null;
            const { removed } = await tellLimit();
            return { evicted: removed.files, bytesFreed: removed.bytes };
        },

        async usage() {
            await tellLimit();
            const { files, bytes } = await fileServer.usage(KIND);
            return { bytes, tiles: files };
        },

        location: () => fileServer.placeOf(KIND),
    };
};
