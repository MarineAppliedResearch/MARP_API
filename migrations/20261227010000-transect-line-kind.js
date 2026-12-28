'use strict';

/**
 * What kind of survey line a transect is, where a report or a survey plan tells us (#408).
 *
 * The North Coast 2017 report sorts its lines into index sites, rocky reef, soft bottom and
 * canyon, and analyses each kind apart. Isaac, 2026-12-27: where we know a line's kind for our
 * sites, keep it in MARP. Null means nobody has said, which is most cruises.
 *
 * The North Coast lines are filled in from their labels, read the way the report's Methods
 * describe the design: a plain number is one of the six lines in an index site; R is a rocky
 * reef characterization line and T one on the reef's edge ("transitional habitats found on the
 * edges of the rocky reef"), both rocky reef; S is soft bottom; C is canyon. That reading gives
 * the report's own counts, such as 18 rocky reef lines at Point St. George SMCA.
 *
 * `line_kind_source` says where each kind came from, so a later correction can tell a kind
 * read from labels from one a person set.
 */
const KINDS = ['index_site', 'rocky_reef', 'soft_bottom', 'canyon'];
const NORTH_COAST_SOURCE = 'North Coast 2017 ROV final report, read from the line labels';

module.exports = {
    KINDS,

    async up(queryInterface) {
        await queryInterface.sequelize.transaction(async (transaction) => {
            const run = (sql, replacements) => queryInterface.sequelize.query(sql, { transaction, replacements });
            await run(`ALTER TABLE transects
                         ADD COLUMN line_kind varchar(20) CHECK (line_kind IN (${KINDS.map((k) => `'${k}'`).join(', ')})),
                         ADD COLUMN line_kind_source text`);
            await run(`COMMENT ON COLUMN transects.line_kind IS
                         'The kind of survey line, as a report or survey plan gives it: index_site, rocky_reef, soft_bottom or canyon. Null when nobody has said.'`);
            await run(`COMMENT ON COLUMN transects.line_kind_source IS 'Where line_kind came from.'`);
            await run(`UPDATE transects t
                          SET line_kind = CASE WHEN t.label ~ '^[0-9]+$' THEN 'index_site'
                                               WHEN t.label ~ '^[RT][0-9]+$' THEN 'rocky_reef'
                                               WHEN t.label ~ '^S[0-9]+$' THEN 'soft_bottom'
                                               WHEN t.label ~ '^C[0-9]+$' THEN 'canyon' END,
                              line_kind_source = :source
                         FROM dives d JOIN projects p ON p.project_id = d.project_id
                        WHERE d.id = t.dive_id AND p.name IN ('NCMPA 2014', 'NCMPA 2015') AND t.kind = 'survey'
                          AND t.label ~ '^([0-9]+|[RTSC][0-9]+)$'`, { source: NORTH_COAST_SOURCE });
        });
    },

    async down(queryInterface) {
        await queryInterface.sequelize.query('ALTER TABLE transects DROP COLUMN line_kind, DROP COLUMN line_kind_source');
    },
};
