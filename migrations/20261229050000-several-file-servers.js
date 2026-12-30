/**
 * MARP can use several file servers (MARP#40).
 *
 * - `file_servers`: every one it knows. The one in .env has a row too, with `from_env` set, and its
 *   address and key stay in .env. MARP's own has `built_in` set, and is used when there is no other,
 *   or beside others when an administrator has `chosen` it. `emptied` is one being taken away.
 * - `file_server_groups` and `file_server_members`: which servers keep which files, and whether
 *   each file is on one of them (spread) or on all of them (mirror). `task` is what a server
 *   still has to do to fit that: take files in, hand them over, or drop what another also has.
 * - `file_server_missed`: files that were stored or deleted while a server was away.
 *
 * `file_server_settings` held one row about the one file server. What it says moves to that
 * server's own row, and the table goes.
 */

'use strict';

const GROUPS = ['map-tiles', 'review-pictures', 'species-pictures', 'raw-files', 'models', 'gpu-files', 'datasets', 'worker-files'];

module.exports = {
    async up(queryInterface) {
        const { sequelize } = queryInterface;
        await sequelize.transaction(async (transaction) => {
            const run = (sql) => sequelize.query(sql, { transaction });
            await run(`CREATE TABLE file_servers (
                id SERIAL PRIMARY KEY,
                server_uid TEXT,
                area TEXT,
                from_env BOOLEAN NOT NULL DEFAULT FALSE,
                built_in BOOLEAN NOT NULL DEFAULT FALSE,
                chosen BOOLEAN NOT NULL DEFAULT FALSE,
                emptied BOOLEAN NOT NULL DEFAULT FALSE,
                name TEXT NOT NULL,
                name_is_set BOOLEAN NOT NULL DEFAULT FALSE,
                state TEXT NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting', 'used', 'removed')),
                address TEXT,
                address_is_set BOOLEAN NOT NULL DEFAULT FALSE,
                sealed_key TEXT,
                certificate TEXT,
                public_url TEXT,
                service_token_id INTEGER UNIQUE REFERENCES service_tokens (service_token_id) ON UPDATE CASCADE ON DELETE SET NULL,
                version TEXT,
                storage_state TEXT,
                disk_total_bytes BIGINT,
                disk_free_bytes BIGINT,
                disk_keep_free_bytes BIGINT,
                last_seen_at TIMESTAMPTZ,
                removals_server TEXT,
                removals_after BIGINT,
                joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                changed_by_user_id INTEGER REFERENCES users (user_id) ON UPDATE CASCADE ON DELETE SET NULL,
                changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                UNIQUE (server_uid, area)
            )`);
            await run('CREATE UNIQUE INDEX file_servers_one_from_env ON file_servers (from_env) WHERE from_env');
            await run('CREATE UNIQUE INDEX file_servers_one_built_in ON file_servers (built_in) WHERE built_in');
            await run(`CREATE TABLE file_server_groups (
                name TEXT PRIMARY KEY,
                mode TEXT NOT NULL DEFAULT 'spread' CHECK (mode IN ('spread', 'mirror')),
                changed_by_user_id INTEGER REFERENCES users (user_id) ON UPDATE CASCADE ON DELETE SET NULL,
                changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            )`);
            await run(`CREATE TABLE file_server_members (
                group_name TEXT NOT NULL REFERENCES file_server_groups (name) ON DELETE CASCADE,
                file_server_id INTEGER NOT NULL REFERENCES file_servers (id) ON DELETE CASCADE,
                task TEXT CHECK (task IN ('fill', 'leave', 'thin')),
                task_at TEXT,
                task_done BIGINT NOT NULL DEFAULT 0,
                PRIMARY KEY (group_name, file_server_id)
            )`);
            await run(`CREATE TABLE file_server_missed (
                number BIGSERIAL,
                file_server_id INTEGER NOT NULL REFERENCES file_servers (id) ON DELETE CASCADE,
                kind TEXT NOT NULL,
                path TEXT NOT NULL,
                action TEXT NOT NULL CHECK (action IN ('store', 'delete')),
                PRIMARY KEY (file_server_id, kind, path)
            )`);
            await run('CREATE INDEX file_server_missed_in_order ON file_server_missed (file_server_id, number)');
            await run(`INSERT INTO file_servers (from_env, name, state, public_url, removals_server, removals_after)
                SELECT TRUE, 'File server', 'used', public_url, removals_server, removals_after FROM file_server_settings WHERE id = 1`);
            await run(`INSERT INTO file_server_groups (name) VALUES ${GROUPS.map((g) => `('${g}')`).join(', ')}`);
            await run('INSERT INTO file_server_members (group_name, file_server_id) SELECT g.name, s.id FROM file_server_groups g CROSS JOIN file_servers s');
            await run('DROP TABLE file_server_settings');
        });
    },

    async down(queryInterface) {
        const { sequelize } = queryInterface;
        await sequelize.transaction(async (transaction) => {
            const run = (sql) => sequelize.query(sql, { transaction });
            await run(`CREATE TABLE file_server_settings (
                id INTEGER PRIMARY KEY DEFAULT 1 CONSTRAINT file_server_settings_one_row CHECK (id = 1),
                public_url TEXT,
                changed_by_user_id INTEGER REFERENCES users (user_id) ON UPDATE CASCADE ON DELETE SET NULL,
                changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                removals_server TEXT,
                removals_after BIGINT
            )`);
            await run(`INSERT INTO file_server_settings (id, public_url, removals_server, removals_after)
                SELECT 1, MAX(public_url), MAX(removals_server), MAX(removals_after) FROM file_servers WHERE from_env`);
            for (const table of ['file_server_missed', 'file_server_members', 'file_server_groups', 'file_servers']) await run(`DROP TABLE ${table}`);
        });
    },
};
