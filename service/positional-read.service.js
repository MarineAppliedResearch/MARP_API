/**
 * Storing a raw file's readings (#405, R4).
 *
 * The read step of positional processing: a file's lines, read with its column mapping
 * (service/positional-read.js), become rows of `raw_readings`, and the file is marked read with
 * that mapping. Reading a file again replaces its readings -- that is how a wrong mapping is
 * fixed -- and nothing else about the file changes.
 *
 * Every later step works from these rows, so a redo never needs the file unless the read itself
 * has to change.
 *
 * @fileoverview The read step's database side.
 * @module service/positional-read.service
 */

'use strict';

const db = require('../model');
const { readText, readHypackText, readPowerText, readErrorText, readCtdText, fieldsOf, linesOf, smShape } = require('./positional-read');

const { sequelize } = db;

/** raw_readings' value columns and their Postgres types, in insert order. */
const COLUMNS = [
    ['raw_file_id', 'int'], ['line_number', 'int'], ['reading_kind', 'text'], ['stamped_at', 'timestamptz'], ['dive', 'text'],
    ['x', 'float8'], ['y', 'float8'], ['depth_m', 'float8'], ['heading', 'float8'], ['pitch', 'float8'], ['roll', 'float8'],
    ['camera_tilt', 'float8'], ['forward_range_m', 'float8'], ['altitude_m', 'float8'], ['temperature', 'float8'],
    ['conductivity', 'float8'], ['total_dissolved_solids', 'float8'], ['salinity', 'float8'], ['specific_gravity', 'float8'],
    ['dissolved_oxygen', 'float8'], ['o2_saturation', 'float8'],
    ['ship_x', 'float8'], ['ship_y', 'float8'], ['ship_heading', 'float8'], ['ship_satellites', 'float8'], ['ship_gps_mode', 'float8'],
    ['power_v', 'float8'], ['message', 'text'],
    ['hypack_line', 'text'], ['speed', 'float8'], ['pressure', 'float8'], ['oxygen_saturation', 'float8'],
];

/** Rows per insert: large enough to be quick, small enough to keep one statement modest. */
const BATCH = 5000;

/**
 * Read a file's text with a column layout and store the readings, replacing any earlier ones.
 *
 * @param {number} rawFileId - The raw_files row.
 * @param {string} text - The file as uploaded.
 * @param {number} columnLayoutId - The column_layouts row to read it with.
 * @param {{transaction?: object}} [options]
 * @returns {Promise<{stored: number, problems: string[], skipped: number}>} Nothing is stored when the
 *   mapping itself cannot be used; `problems` says why.
 */
async function readFile(rawFileId, text, columnLayoutId, { transaction } = {}) {
    const [file] = await sequelize.query(
        `SELECT f.kind, l.kind AS layout_kind, l.fields
           FROM raw_files f JOIN column_layouts l ON l.id = :layout
          WHERE f.id = :file`,
        { replacements: { file: rawFileId, layout: columnLayoutId }, type: db.Sequelize.QueryTypes.SELECT, transaction });
    if (!file) throw new Error(`raw file ${rawFileId} or column layout ${columnLayoutId} does not exist`);
    if (file.kind !== file.layout_kind) {
        const name = { osd: 'OSD', sm: 'SM', hypack: 'Hypack raw' };
        return { stored: 0, problems: [`This mapping is for ${name[file.layout_kind]} files; this file is ${name[file.kind]}.`], skipped: 0 };
    }
    // Said plainly, rather than every line having "1 field".
    const shape = file.kind === 'sm' ? smShape(text) : null;
    if (shape && file.fields?.separator && shape.separator !== file.fields.separator) {
        const by = (s) => (s === 'comma' ? 'commas' : 'spaces');
        return { stored: 0, problems: [`This mapping is for fields separated by ${by(file.fields.separator)}; this file's are separated by ${by(shape.separator)}.`], skipped: 0 };
    }
    const result = file.kind === 'hypack' ? readHypackText(text, file.fields)
        : file.kind === 'sm' ? await readSmMixed(rawFileId, text, file.fields, transaction) : readText(file.kind, text, file.fields);
    // A mapping that cannot be used reads nothing; keep whatever the file had rather than wiping it.
    if (!result.readings.length && result.problems.length) return { stored: 0, problems: result.problems, skipped: result.skipped };

    const work = async (t) => {
        await sequelize.query('DELETE FROM raw_readings WHERE raw_file_id = :file', { replacements: { file: rawFileId }, transaction: t });
        for (let i = 0; i < result.readings.length; i += BATCH) {
            const rows = result.readings.slice(i, i + BATCH).map((r) => ({ ...r, raw_file_id: rawFileId }));
            const bind = COLUMNS.map(([c]) => rows.map((r) => r[c] ?? null));
            await sequelize.query(
                `INSERT INTO raw_readings (${COLUMNS.map(([c]) => c).join(', ')})
                 SELECT * FROM unnest(${COLUMNS.map(([, type], k) => `$${k + 1}::${type}[]`).join(', ')})`,
                { bind, transaction: t });
        }
        await sequelize.query('UPDATE raw_files SET read_at = NOW(), column_layout_id = :layout WHERE id = :file',
            { replacements: { file: rawFileId, layout: columnLayoutId }, transaction: t });
    };
    if (transaction) await work(transaction);
    else await sequelize.transaction(work);
    return { stored: result.readings.length, problems: result.problems, skipped: result.skipped };
}

/**
 * An SM file read line by line with the mapping for that line's number of columns. A file can hold
 * two layouts -- CAMPA 2026-A's Dive01 and Dive02 start with a tracking test in 17 columns and
 * then the dive in 18 -- so lines of another width are read with the ROV's saved SM mapping for
 * that width, when it has one; every line keeps its own line number. CIMPA 2015's 529 also changes
 * from commas to spaces partway, so a line is matched by its separator as well.
 */
async function readSmMixed(rawFileId, text, layout, transaction) {
    const lines = linesOf(text);
    const separator = layout?.separator ?? 'spaces';
    const shape = (l) => { const s = separator === 'comma' && !l.includes(',') ? 'spaces' : separator; return `${s}|${fieldsOf(l, s).length}`; };
    const shapes = new Set(lines.filter((l) => l.trim()).map(shape));
    const own = Number(layout?.fieldCount) || null;
    if (!own || shapes.size < 2) return readText('sm', text, layout);
    const saved = await sequelize.query(
        `SELECT l.fields FROM column_layouts l JOIN raw_files f ON f.id = :file JOIN positional_setups s ON s.project_id = f.project_id
          WHERE l.vehicle_id = s.vehicle_id AND l.kind = 'sm' ORDER BY l.id DESC`,
        { replacements: { file: rawFileId }, type: db.Sequelize.QueryTypes.SELECT, transaction });
    const of = (f) => `${f?.separator ?? 'spaces'}|${Number(f?.fieldCount)}`;
    const forShape = (s) => (s === of(layout) ? layout : saved.find((x) => of(x.fields) === s)?.fields || layout);
    const out = { readings: [], problems: [], skipped: lines.filter((l) => !l.trim()).length };
    for (const s of shapes) {
        // Only this shape's lines; the rest left blank so the line numbers stay the file's.
        const part = readText('sm', lines.map((l) => (l.trim() && shape(l) === s ? l : '')).join('\n'), forShape(s));
        out.readings.push(...part.readings);
        out.problems.push(...part.problems);
    }
    out.readings.sort((a, b) => a.line_number - b.line_number);
    return out;
}

/**
 * A power or error log, or a CTD file, read as it is uploaded: its format is fixed, so it needs no mapping.
 * Its readings replace any it had, and it is marked read.
 *
 * @returns {Promise<{stored: number, problems: string[], skipped: number}>}
 */
async function readLog(rawFileId, text, kind, name, { transaction } = {}) {
    const result = kind === 'power' ? readPowerText(text) : kind === 'ctd' ? readCtdText(text) : readErrorText(text, name);
    // A CTD file that cannot be placed in time is left not read, so it is seen.
    if (kind === 'ctd' && !result.readings.length) return { stored: 0, problems: result.problems, skipped: result.skipped };
    const work = async (t) => {
        await sequelize.query('DELETE FROM raw_readings WHERE raw_file_id = :file', { replacements: { file: rawFileId }, transaction: t });
        for (let i = 0; i < result.readings.length; i += BATCH) {
            const rows = result.readings.slice(i, i + BATCH).map((r) => ({ ...r, raw_file_id: rawFileId }));
            await sequelize.query(
                `INSERT INTO raw_readings (${COLUMNS.map(([c]) => c).join(', ')})
                 SELECT * FROM unnest(${COLUMNS.map(([, type], k) => `$${k + 1}::${type}[]`).join(', ')})`,
                { bind: COLUMNS.map(([c]) => rows.map((r) => r[c] ?? null)), transaction: t });
        }
        await sequelize.query('UPDATE raw_files SET read_at = NOW() WHERE id = :file', { replacements: { file: rawFileId }, transaction: t });
    };
    if (transaction) await work(transaction); else await sequelize.transaction(work);
    return { stored: result.readings.length, problems: result.problems, skipped: result.skipped };
}

/**
 * A dive's CTD readings, one a second: the average of each second's scans, from the cruise's CTD files,
 * inside the dive's times. Whatever the dive had from CTD files is replaced; CTD readings that came
 * with an imported survey are left alone, and so is a dive no CTD file covers.
 *
 * @param {number[]} diveIds
 * @returns {Promise<number>} The seconds stored.
 */
async function fillCtd(diveIds, { transaction } = {}) {
    let seconds = 0;
    const work = async (t) => {
        for (const dive of diveIds) {
            const opts = { replacements: { dive }, type: db.Sequelize.QueryTypes.SELECT, transaction: t };
            const rows = await sequelize.query(
                `WITH scans AS (
                     SELECT date_trunc('second', r.stamped_at) AS at, r.*
                       FROM dives d JOIN raw_files f ON f.project_id = d.project_id AND f.kind = 'ctd' JOIN raw_readings r ON r.raw_file_id = f.id
                      WHERE d.id = :dive AND r.stamped_at >= d.start_utc AND r.stamped_at < d.end_utc + interval '1 second'
                        AND NOT EXISTS (SELECT 1 FROM ctd_samples c WHERE c.dive_id = d.id AND c.import_id IS NOT NULL)),
                 gone AS (DELETE FROM ctd_samples WHERE dive_id = :dive AND EXISTS (SELECT 1 FROM scans)
                             AND recorded_at NOT IN (SELECT at FROM scans))
                 INSERT INTO ctd_samples (dive_id, recorded_at, temperature, conductivity, pressure, depth_m, dissolved_oxygen, oxygen_saturation, oxygen_percent, salinity)
                 SELECT :dive, at, AVG(temperature), AVG(conductivity), AVG(pressure), AVG(depth_m), AVG(dissolved_oxygen), AVG(oxygen_saturation), AVG(o2_saturation), AVG(salinity)
                   FROM scans GROUP BY at
                 ON CONFLICT (dive_id, recorded_at) DO UPDATE SET temperature = EXCLUDED.temperature, conductivity = EXCLUDED.conductivity, pressure = EXCLUDED.pressure,
                     depth_m = EXCLUDED.depth_m, dissolved_oxygen = EXCLUDED.dissolved_oxygen, oxygen_saturation = EXCLUDED.oxygen_saturation,
                     oxygen_percent = EXCLUDED.oxygen_percent, salinity = EXCLUDED.salinity
                 RETURNING 1`, opts);
            seconds += rows.length;
        }
    };
    if (transaction) await work(transaction); else await sequelize.transaction(work);
    return seconds;
}

module.exports = { readFile, readLog, fillCtd };
