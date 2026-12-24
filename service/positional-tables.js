/**
 * A cruise's dive, line and stop/pull/off tables, pasted or uploaded as CSV (#405, R9a).
 *
 * Biologists paste rows copied from a spreadsheet (tab-separated) or upload a CSV (comma-
 * separated), with the columns they already use. Column names are matched loosely -- case,
 * spaces and punctuation ignored -- so an export of the old Line TCs tables goes in as it is.
 * Times are a date and a time of day (UTC), or 5.8's Sec. A row that cannot be read is reported
 * with its row number and not used; nothing is guessed.
 *
 * Pure functions only; saving the rows is positional.service.js.
 *
 * @fileoverview Parsing dive, line and stop tables.
 * @module service/positional-tables
 */

'use strict';

const { stamp } = require('./positional-read');
const { segmentTypes } = require('../scripts/load-position-data');

const EPOCH_2000_MS = Date.UTC(2000, 0, 1);

/** The segment types transect_segments accepts. */
const SEGMENT_TYPES = ['stop', 'pull', 'off', 'sample', 'snag'];

/** A column name with case, spaces and punctuation removed: `Line ID` and `line_id` are `lineid`. */
const key = (name) => String(name ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * Rows of pasted or uploaded text. Tab-separated when the header has a tab (a spreadsheet paste),
 * otherwise comma-separated with quotes as CSV writes them.
 *
 * @param {string} text
 * @returns {{header: string[], rows: string[][]}}
 */
function parseDelimited(text) {
    const lines = String(text ?? '').replace(/^\uFEFF/, '').split(/\r?\n/).filter((l) => l.trim());
    if (!lines.length) return { header: [], rows: [] };
    const tab = lines[0].includes('\t');
    const split = (line) => {
        if (tab) return line.split('\t').map((v) => v.trim());
        const out = [];
        let cur = '';
        let quoted = false;
        for (let i = 0; i < line.length; i++) {
            const c = line[i];
            if (quoted && c === '"' && line[i + 1] === '"') { cur += '"'; i += 1; }
            else if (c === '"') quoted = !quoted;
            else if (c === ',' && !quoted) { out.push(cur.trim()); cur = ''; }
            else cur += c;
        }
        out.push(cur.trim());
        return out;
    };
    return { header: split(lines[0]), rows: lines.slice(1).map(split) };
}

/** The first of several possible column names a header has, as an index; -1 when none. */
function column(header, ...names) {
    const keys = header.map(key);
    for (const n of names) { const i = keys.indexOf(key(n)); if (i >= 0) return i; }
    return -1;
}

/** A date cell, dropping an Access time-of-day suffix (`10/7/2025 0:00:00`); ISO dates too. */
function dateOnly(v) {
    const s = String(v ?? '').trim().split(/\s+/)[0];
    const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s);
    return iso ? `${iso[1]}/${iso[2]}/${iso[3]}` : s;
}

/**
 * A moment from a row: 5.8's Sec when the table has it, otherwise a date and a time of day.
 *
 * @returns {Date|null|undefined} undefined when the table has neither kind of column.
 */
function momentFrom(row, cols, which) {
    const sec = cols[`${which}Sec`];
    if (sec >= 0 && row[sec] !== undefined && row[sec] !== '') {
        const n = Number(row[sec]);
        return Number.isFinite(n) ? new Date(EPOCH_2000_MS + Math.round(n) * 1000) : null;
    }
    const d = cols[`${which}Date`];
    const t = cols[`${which}Time`];
    if (d < 0 || t < 0) return undefined;
    return stamp(dateOnly(row[d]), row[t]);
}

/** The time columns a table can use, by the names the old tables and spreadsheets use. */
function timeColumns(header) {
    return {
        startSec: column(header, 'Bsec', 'Start Sec', 'Begin Sec'),
        endSec: column(header, 'Esec', 'End Sec'),
        startDate: column(header, 'BDate', 'Start Date', 'Begin Date', 'Date', 'Local Date'),
        startTime: column(header, 'BTC', 'Start Time', 'Begin Time', 'Start TC'),
        endDate: column(header, 'EDate', 'End Date', 'Date', 'Local Date'),
        endTime: column(header, 'ETC', 'End Time', 'End TC'),
    };
}

const yes = (v) => ['1', 'true', 'yes', 'y', '-1'].includes(String(v ?? '').trim().toLowerCase());

/**
 * One of the three tables, read into rows.
 *
 * @param {'dives'|'lines'|'stops'} kind
 * @param {string} text - Pasted or uploaded.
 * @param {{pastMidnight?: boolean}} [options] - pastMidnight: a row ending before it starts on the same
 *   date is taken to have run past midnight, its end moved to the next day and the move noted on it.
 * @returns {{rows: object[], problems: string[], pastMidnight: number[]}} Rows: {dive, line?, type?, types?,
 *   start, end, notes, doNotProcess?}. Each problem names the row (counting the header as row 1, as a
 *   spreadsheet does); pastMidnight lists the rows that end before they start on the same date.
 */
function parseTable(kind, text, options = {}) {
    const { header, rows } = parseDelimited(text);
    const problems = [];
    if (!header.length) return { rows: [], problems: ['There is nothing to read.'], pastMidnight: [] };
    const cols = {
        dive: column(header, 'Dive', 'Dive Number', 'Dive No'),
        line: column(header, 'Line', 'Transect', 'Line Number', 'Label'),
        lineId: column(header, 'Line ID', 'LineID'),
        type: column(header, 'Type', 'Stop Type', 'Event'),
        notes: column(header, 'Note', 'Notes', 'Comment', 'Comments'),
        site: column(header, 'Site', 'Survey Site', 'Site Code'),
        dnp: column(header, 'Do Not Process', 'DoNotProcess'),
        ...timeColumns(header),
    };
    const needs = { dives: ['dive'], lines: ['dive', 'line'], stops: ['type'] }[kind];
    for (const n of needs) if (cols[n] < 0) problems.push(`The table needs a "${n === 'dive' ? 'Dive' : n === 'line' ? 'Line' : 'Type'}" column.`);
    if (kind === 'stops' && cols.dive < 0 && cols.lineId < 0) problems.push('The table needs a "Dive" and "Line" column, or a "Line ID" column like 1_940.');
    const hasTimes = (cols.startSec >= 0 || (cols.startDate >= 0 && cols.startTime >= 0)) && (cols.endSec >= 0 || (cols.endDate >= 0 && cols.endTime >= 0));
    if (!hasTimes) problems.push('The table needs start and end times: Bsec and Esec, or a start date and time and an end date and time (for example BDate, BTC, EDate, ETC).');
    if (problems.length) return { rows: [], problems, pastMidnight: [] };

    const out = [];
    const pastMidnight = [];
    const hhmm = (d) => d.toISOString().slice(11, 16);
    rows.forEach((r, i) => {
        const n = i + 2;
        const start = momentFrom(r, cols, 'start');
        let end = momentFrom(r, cols, 'end');
        if (!start || !end) { problems.push(`Row ${n}: the start or end time cannot be read.`); return; }
        // An end earlier than its start crossed midnight in a table with one date column.
        if (end < start && cols.endSec < 0 && cols.endDate === cols.startDate) end = new Date(end.getTime() + 86400000);
        // A dive past midnight whose end was written with the start's date (Isaac, 2026-12-22): asked
        // about, never moved silently; moved to the next day only when the person says so.
        let moved = false;
        if (end < start && start.toISOString().slice(0, 10) === end.toISOString().slice(0, 10)) {
            if (options.pastMidnight) { end = new Date(end.getTime() + 86400000); moved = true; }
            else { pastMidnight.push(n); problems.push(`Row ${n}: ends ${hhmm(end)} before it starts ${hhmm(start)} on the same date. Past midnight?`); return; }
        }
        if (end < start) { problems.push(`Row ${n}: ends before it starts.`); return; }
        let dive = cols.dive >= 0 ? String(r[cols.dive] ?? '').trim() : '';
        let line = cols.line >= 0 ? String(r[cols.line] ?? '').trim() : '';
        if (kind === 'stops' && (!dive || !line) && cols.lineId >= 0) {
            const m = /^([^_]+)_(.+)$/.exec(String(r[cols.lineId] ?? '').trim());
            if (m) { dive = dive || m[1]; line = line || m[2]; }
        }
        // 1.00 in an Access export is dive 1.
        if (/^\d+\.0+$/.test(dive)) dive = String(parseInt(dive, 10));
        if (!dive) { problems.push(`Row ${n}: has no dive.`); return; }
        const given = cols.notes >= 0 ? (String(r[cols.notes] ?? '').trim() || null) : null;
        const note = moved ? 'End moved to the next day: ran past midnight.' : null;
        const row = { dive, start, end, notes: [given, note].filter(Boolean).join(' ') || null };
        // The site as the dive log writes it (PSG-2); matched to a site code when saved.
        if (cols.site >= 0) row.site = String(r[cols.site] ?? '').trim() || null;
        if (kind !== 'dives') {
            if (!line) { problems.push(`Row ${n}: has no line.`); return; }
            row.line = line;
        }
        if (kind === 'lines') row.doNotProcess = cols.dnp >= 0 && yes(r[cols.dnp]);
        if (kind === 'stops') {
            const types = segmentTypes(r[cols.type]);
            if (!types.length || types.some((t) => !SEGMENT_TYPES.includes(t))) {
                problems.push(`Row ${n}: "${r[cols.type] ?? ''}" is not a stop, pull, off transect, sample or snag.`);
                return;
            }
            row.types = types;
        }
        out.push(row);
    });
    return { rows: out, problems, pastMidnight };
}

module.exports = { SEGMENT_TYPES, key, parseDelimited, parseTable };
