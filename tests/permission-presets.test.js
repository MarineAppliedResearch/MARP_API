/**
 * The admin page's permission presets (#418) name only keys the catalogue has: a preset with a
 * misspelt or retired key would tick nothing for it, and the person given the preset would find
 * a screen refusing them. That a preset is *enough* is the annotation browser tests' job: they
 * sign in holding exactly the Biologist preset.
 */

'use strict';

const db = require('../model');
const { PRESETS } = require('../frontend/apps/dashboard/permission-presets');

test.each(PRESETS.map((p) => [p.name, p]))('the %s preset names only catalogued permissions', async (_, preset) => {
    const rows = await db.sequelize.query('SELECT key FROM permissions', { type: db.Sequelize.QueryTypes.SELECT });
    const catalogue = new Set(rows.map((r) => r.key));
    expect(preset.keys.filter((k) => !catalogue.has(k))).toEqual([]);
    expect(new Set(preset.keys).size).toBe(preset.keys.length);
});

test('a preset never grants admin', () => {
    for (const p of PRESETS) expect(p.keys).not.toContain('admin');
});
