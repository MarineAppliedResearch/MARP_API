/**
 * Reading a cruise's raw ROV files into readings (#405).
 *
 * A biologist sets a column mapping on the positional processing dashboard -- "time is field 2,
 * X is field 5" -- by looking at a sample line, and these functions read every line of a file
 * with it. There is no AI to fall back on, so nothing here guesses: a line that does not fit
 * the mapping is reported with its line number and a plain sentence, and is not stored.
 *
 * Three Beagle files:
 * - **OSD**: comma-separated `$PDOEC` lines, one a second, one file a day.
 * - **SM**: Hypack's shared-memory log, one file a dive. Its layout changes between cruises and
 *   even between dives (an empty field makes a line one field shorter). Older cruises separate
 *   the fields with commas, or put the line number before the date (smShape says which).
 * - **Hypack raw**: only used when SM or OSD was not recorded. The ROV's fixes are `POS <n>`
 *   lines (n is the ROV's device number in that cruise's Hypack setup) timed in seconds since
 *   the midnight of the file's `TND` date; the OSD sentences ride along as `MSG` lines.
 *
 * Readings are stored as recorded: the time as stamped (to the millisecond), the values as
 * written. Corrections, rounding to the second and everything else happen when processing runs.
 *
 * Pure functions only; storing the readings is positional-read.service.js.
 *
 * @fileoverview Raw-file readers for positional processing.
 * @module service/positional-read
 */

'use strict';

/** Every value a mapping can name, as raw_readings stores it, with the words the dashboard uses. */
const READINGS = {
    dive: 'Dive',
    x: 'X (easting)',
    y: 'Y (northing)',
    depth_m: 'Depth',
    heading: 'Heading',
    pitch: 'Pitch',
    roll: 'Roll',
    camera_tilt: 'Camera tilt',
    forward_range_m: 'Forward range',
    altitude_m: 'Down range (altitude)',
    temperature: 'Temperature',
    conductivity: 'Conductivity',
    total_dissolved_solids: 'TDS',
    salinity: 'Salinity',
    specific_gravity: 'Specific gravity',
    dissolved_oxygen: 'Dissolved oxygen',
    o2_saturation: 'O2 saturation',
    // The ship's GPS, which the SM logs carry beside the ROV's fix (R10a): kept, never processed.
    ship_x: 'Ship X (easting)',
    ship_y: 'Ship Y (northing)',
    ship_heading: 'Ship heading',
    ship_satellites: 'Ship GPS satellites',
    ship_gps_mode: 'Ship GPS mode',
    // Hypack's own: which line it was set to, and the ROV's speed as it worked it out.
    hypack_line: 'Hypack line',
    speed: 'Speed (Hypack)',
};

/** The readings that are words, not numbers: a line can be "S1". */
const TEXT_READINGS = ['dive', 'hypack_line'];

/** What each kind of line has to carry to be any use. */
const REQUIRED = {
    position: ['date', 'time', 'x', 'y'],
    sensors: ['date', 'time'],
};

/** A day-rollover is assumed when Hypack's clock drops from late evening to early morning. */
const LATE_SECONDS = 50000;
const EARLY_SECONDS = 10000;

/**
 * A date and a time of day, as the ROV's computers write them, to a moment (UTC, to the
 * millisecond). Month/day/year or year/month/day, as 5.8 accepted; the four-digit year says
 * which. Access's `12/30/1899` prefix on a time is dropped, as 5.8 did.
 *
 * @param {string} date - `10/15/2025`, `2025/10/15`.
 * @param {string} time - `16:47:14`, `16:47:14.746`.
 * @returns {Date|null}
 */
function stamp(date, time) {
    const t = /^(?:12\/30\/1899\s+)?(\d{1,2}):(\d{2}):(\d{2})(?:\.(\d+))?$/.exec(String(time ?? '').trim());
    const ds = String(date ?? '').trim();
    const mdy = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(ds);
    const ymd = /^(\d{4})\/(\d{1,2})\/(\d{1,2})$/.exec(ds);
    if (!t || !(mdy || ymd)) return null;
    const [y, m, d] = mdy ? [+mdy[3], +mdy[1], +mdy[2]] : [+ymd[1], +ymd[2], +ymd[3]];
    const ms = t[4] ? Math.round(Number(`0.${t[4]}`) * 1000) : 0;
    const at = new Date(Date.UTC(y, m - 1, d, +t[1], +t[2], +t[3], ms));
    // Reject 2/30 and 25:00 rather than letting Date roll them over.
    return at.getUTCMonth() === m - 1 && at.getUTCDate() === d && +t[1] < 24 && +t[2] < 60 && +t[3] < 60 ? at : null;
}

/** A file's lines, whatever ends them: PGE 2012's SM files have old Mac-style \r alone. */
const linesOf = (text) => String(text ?? '').split(/\r\n|\r|\n/);

/** A line's fields, by the mapping's separator. */
function fieldsOf(line, separator) {
    // A stray "." before a line's first digit (CAMPA 2026-A's SM files for dives 6-19) is not data.
    const s = String(line).trim().replace(separator === 'comma' ? /^$/ : /^\.(?=\d)/, '');
    if (!s) return [];
    return separator === 'comma' ? s.split(',').map((f) => f.trim()) : s.split(/\s+/);
}

/**
 * What is wrong with a mapping, in the dashboard's words. Empty when it can be used.
 *
 * @param {object} layout - {separator, lineStartsWith?, fieldCount?, fields}
 * @param {'position'|'sensors'} kind - What its lines carry.
 * @returns {string[]}
 */
function layoutProblems(layout, kind) {
    const out = [];
    if (!layout || typeof layout !== 'object') return ['There is no column mapping.'];
    if (!['comma', 'spaces'].includes(layout.separator)) out.push('Choose whether fields are separated by commas or by spaces.');
    const fields = layout.fields ?? {};
    for (const name of REQUIRED[kind]) {
        if (!fields[name]) out.push(`Say which field is the ${name === 'x' || name === 'y' ? READINGS[name] : name}.`);
    }
    const used = new Map();
    for (const [name, n] of Object.entries(fields)) {
        if (name !== 'date' && name !== 'time' && !READINGS[name]) { out.push(`"${name}" is not a reading MARP keeps.`); continue; }
        if (!Number.isInteger(n) || n < 1) { out.push(`The field number for ${READINGS[name] ?? name} must be 1 or more.`); continue; }
        if (layout.fieldCount && n > layout.fieldCount) {
            out.push(`${READINGS[name] ?? name} is field ${n}, but lines have only ${layout.fieldCount} fields.`);
        }
        if (used.has(n)) out.push(`Field ${n} is used for both ${used.get(n)} and ${READINGS[name] ?? name}.`);
        used.set(n, READINGS[name] ?? name);
    }
    return out;
}

/**
 * One line read with a mapping.
 *
 * @param {string} line
 * @param {object} layout
 * @param {'position'|'sensors'} kind
 * @returns {{reading: object}|{problem: string}|null} null for a line that is not data
 *   (blank, or not starting with the mapping's marker).
 */
function readLine(line, layout, kind) {
    const f = fieldsOf(line, layout.separator);
    if (!f.length) return null;
    if (layout.lineStartsWith && f[0] !== layout.lineStartsWith) return null;
    if (layout.fieldCount && f.length !== layout.fieldCount) {
        return { problem: `has ${f.length} fields; this mapping expects ${layout.fieldCount}` };
    }
    const at = (name) => f[layout.fields[name] - 1];
    const stampedAt = stamp(at('date'), at('time'));
    if (!stampedAt) return { problem: `has a date or time that cannot be read ("${at('date') ?? ''}" "${at('time') ?? ''}")` };
    const reading = { reading_kind: kind, stamped_at: stampedAt };
    for (const name of Object.keys(READINGS)) {
        if (!layout.fields[name]) continue;
        const raw = at(name);
        if (TEXT_READINGS.includes(name)) { reading[name] = raw === undefined || raw === '' ? null : raw; continue; }
        if (raw === undefined || raw === '') { reading[name] = null; continue; }
        const n = Number(raw);
        if (!Number.isFinite(n)) return { problem: `has "${raw}" where ${READINGS[name]} should be a number` };
        reading[name] = n;
    }
    if (kind === 'position' && (reading.x == null || reading.y == null)) return { problem: 'has no X or Y' };
    return { reading };
}

/**
 * Problems gathered into a short list a person can act on: each kind of problem once, with how
 * many lines had it and the first few line numbers.
 */
function summarise(problems) {
    const by = new Map();
    for (const { line, problem } of problems) {
        const key = problem.replace(/"[^"]*"/g, '"…"');
        if (!by.has(key)) by.set(key, { problem: key, count: 0, lines: [] });
        const e = by.get(key);
        e.count += 1;
        if (e.lines.length < 5) e.lines.push(line);
    }
    return [...by.values()].sort((a, b) => b.count - a.count)
        // "2 lines have", not "2 lines has": the problems are written for one line.
        .map((e) => `${e.count} line${e.count === 1 ? '' : 's'} ${e.count === 1 ? e.problem : e.problem.replace(/^has /, 'have ').replace(/^comes /, 'come ')} (line${e.lines.length === 1 ? '' : 's'} ${e.lines.join(', ')}${e.count > e.lines.length ? ', …' : ''}).`);
}

/**
 * An SM or OSD file's text, read with its mapping.
 *
 * @param {'sm'|'osd'} fileKind
 * @param {string} text
 * @param {object} layout
 * @returns {{readings: object[], problems: string[], skipped: number}} Each reading carries its
 *   1-based line_number. `skipped` counts lines that are not data at all.
 */
function readText(fileKind, text, layout) {
    const kind = fileKind === 'sm' ? 'position' : 'sensors';
    const bad = layoutProblems(layout, kind);
    if (bad.length) return { readings: [], problems: bad, skipped: 0 };
    const readings = [];
    const problems = [];
    let skipped = 0;
    linesOf(text).forEach((line, i) => {
        const r = readLine(line, layout, kind);
        if (r === null) skipped += 1;
        else if (r.problem) problems.push({ line: i + 1, problem: r.problem });
        else readings.push({ ...r.reading, line_number: i + 1 });
    });
    return { readings, problems: summarise(problems), skipped };
}

/**
 * A Hypack raw file's text: the ROV's fixes and the OSD sentences in it.
 *
 * The mapping is `{rovDevice, osd}`: the device number of the ROV's tracking system in this
 * cruise's Hypack setup, and the OSD mapping for the `$PDOEC` sentences (numbered from
 * `$PDOEC` as field 1, as in an OSD file). Fixes are timed by Hypack's clock: seconds since
 * the midnight of the file's `TND` date, moving to the next day when the clock wraps.
 *
 * @param {string} text
 * @param {{rovDevice: number, osd?: object}} layout
 * @returns {{readings: object[], problems: string[], skipped: number}}
 */
function readHypackText(text, layout) {
    const problems = [];
    if (!Number.isInteger(layout?.rovDevice) || layout.rovDevice < 0) {
        return { readings: [], problems: ["Say which Hypack device number is the ROV's tracking system."], skipped: 0 };
    }
    const osdLayout = layout.osd ? { separator: 'comma', lineStartsWith: '$PDOEC', ...layout.osd } : null;
    if (osdLayout) {
        const bad = layoutProblems(osdLayout, 'sensors');
        if (bad.length) return { readings: [], problems: bad.map((p) => `OSD sentences: ${p}`), skipped: 0 };
    }
    const readings = [];
    let day = null; // midnight of the current day, ms
    let lastSeconds = null;
    let skipped = 0;
    const pos = `POS ${layout.rovDevice} `;
    String(text).split(/\r?\n/).forEach((line, i) => {
        const n = i + 1;
        if (line.startsWith('TND ')) {
            const [, , date] = line.trim().split(/\s+/);
            const midnight = stamp(date, '00:00:00');
            if (!midnight) problems.push({ line: n, problem: `has a file date that cannot be read ("${date ?? ''}")` });
            else { day = midnight.getTime(); lastSeconds = null; }
            return;
        }
        if (line.startsWith(pos)) {
            const f = line.trim().split(/\s+/);
            const seconds = Number(f[2]);
            const x = Number(f[3]);
            const y = Number(f[4]);
            if (day === null) { problems.push({ line: n, problem: 'comes before the file\'s date line (TND)' }); return; }
            if (![seconds, x, y].every(Number.isFinite)) { problems.push({ line: n, problem: 'has a time or position that is not a number' }); return; }
            if (lastSeconds !== null && lastSeconds > LATE_SECONDS && seconds < EARLY_SECONDS) day += 86400000;
            lastSeconds = seconds;
            readings.push({ reading_kind: 'position', stamped_at: new Date(day + Math.round(seconds * 1000)), x, y, line_number: n });
            return;
        }
        const sentence = osdLayout && /^MSG \d+ \S+ (\$PDOEC,.*)$/.exec(line.trim());
        if (sentence) {
            const r = readLine(sentence[1], osdLayout, 'sensors');
            if (r?.problem) problems.push({ line: n, problem: `(an OSD sentence) ${r.problem}` });
            else if (r) readings.push({ ...r.reading, line_number: n });
            return;
        }
        skipped += 1;
    });
    return { readings, problems: summarise(problems), skipped };
}

/**
 * A sample line split into numbered fields, for the dashboard's mapping screen: the biologist
 * sees "1: 10/15/2025, 2: 11, 3: 16:47:14.746, ..." and picks numbers from it.
 *
 * @param {string} line
 * @param {'comma'|'spaces'} separator
 * @returns {{number: number, value: string}[]}
 */
function numberedFields(line, separator) {
    return fieldsOf(line, separator).map((value, i) => ({ number: i + 1, value }));
}

/**
 * The header config files of PositionalProcessingScript 5.8, as it ships them
 * (CONFIG/OSD_HEADER_CONFIG.txt and CONFIG/SM_HEADER_CONFIG.txt). The dashboard offers these as
 * the starting mapping when a biologist has no header file of the cruise's own.
 */
const DEFAULT_HEADER_CONFIG = {
    osd: 'NA1,TC,Depth,Heading,Temperature,Forward_Range,Pitch,Roll,Tilt,NA2,NA3,NA4,Down_Range,Date',
    sm: 'Date NA1 Dive Time NA2 NA3 X Y NA4 NA5 NA6 NA7 NA8 NA9 NA10 NA11 NA12 NA13 NA14 NA15 NA16',
};

/**
 * The starting mappings for Hypack's 21-column SM log, every column whose meaning is known (checked
 * against CIAP 2014B's OSD, 2026-12-31). Not used: the project and raw file names, the position again
 * as degrees and minutes, and the last two, which are 0. Space-separated logs differ after the
 * satellites (CIAP 2015D has one more column before the GPS mode), so that is left to choose.
 */
const SM_HEADERS = {
    comma: 'Date NA1 Dive Time NA2 Hypack_Line X Y Heading Depth Forward_Range Speed NA3 NA4 Ship_X Ship_Y Ship_Heading Ship_Satellites Ship_GPS_Mode NA5 NA6',
    spaces: 'Date NA1 Dive Time NA2 Hypack_Line X Y Heading Depth Forward_Range Speed NA3 NA4 Ship_X Ship_Y Ship_Heading Ship_Satellites NA5 NA6 NA7',
    // The line number before the date (2009, 2011 and 2012): the GPS mode comes before the satellites.
    lineFirst: 'Hypack_Line Date NA1 Dive Time NA2 X Y Heading Depth Forward_Range Speed NA3 NA4 Ship_X Ship_Y Ship_Heading Ship_GPS_Mode Ship_Satellites NA5 NA6',
};

/** Header-config names (case ignored) and the reading each one is. */
const HEADER_NAMES = {
    date: 'date', tc: 'time', time: 'time', dive: 'dive', x: 'x', y: 'y', depth: 'depth_m', heading: 'heading',
    temperature: 'temperature', forward_range: 'forward_range_m', pitch: 'pitch', roll: 'roll', tilt: 'camera_tilt',
    down_range: 'altitude_m', conductivity: 'conductivity', tds: 'total_dissolved_solids', salinity: 'salinity',
    specificgravity: 'specific_gravity', specific_gravity: 'specific_gravity', do: 'dissolved_oxygen',
    o2saturation: 'o2_saturation', o2_saturation: 'o2_saturation', hypack_line: 'hypack_line', speed: 'speed',
    ship_x: 'ship_x', ship_y: 'ship_y', ship_heading: 'ship_heading', ship_satellites: 'ship_satellites', ship_gps_mode: 'ship_gps_mode',
};

/**
 * A 5.8 header config file as a column mapping: each name's position is its field number, and
 * names of the form NA1, NA2... are fields not used, as in 5.8. OSD headers are comma-separated
 * and SM headers space-separated, as 5.8 reads them.
 *
 * Unlike 5.8, a line with a different number of fields than the header names is reported rather
 * than read into shifted columns.
 *
 * @param {string} text - The header file's contents.
 * @param {'osd'|'sm'} fileKind
 * @returns {{layout: object, notes: string[]}} `notes` names any header name MARP does not keep.
 */
function layoutFromHeaderConfig(text, fileKind) {
    const separator = fileKind === 'osd' ? 'comma' : 'spaces';
    const names = fieldsOf(String(text).split(/\r?\n/).find((l) => l.trim()) ?? '', separator);
    const fields = {};
    const notes = [];
    names.forEach((name, i) => {
        if (/^NA\d*$/i.test(name)) return;
        const reading = HEADER_NAMES[name.toLowerCase()];
        if (!reading) { notes.push(`"${name}" (field ${i + 1}) is not a reading MARP keeps, so it is left out.`); return; }
        if (fields[reading]) { notes.push(`"${name}" (field ${i + 1}) repeats field ${fields[reading]}, so it is left out.`); return; }
        fields[reading] = i + 1;
    });
    const layout = { separator, fieldCount: names.length, fields };
    if (fileKind === 'osd') layout.lineStartsWith = '$PDOEC';
    return { layout, notes };
}

/**
 * The UTM zone a Hypack raw file's own header states, or null when it states none (#405, 2026-12-23).
 *
 * Hypack writes its project's map projection near the top of every raw file: `PRO TME <central
 * meridian> <scale> <lat of origin> ... <false easting> <false northing>`. A transverse Mercator
 * with UTM's scale (0.9996) and false easting (500 000 m) is a UTM zone: the zone whose central
 * meridian it is. A false northing of 10 000 000 m is the southern hemisphere.
 *
 * @param {string} text - The file, or at least its first lines.
 * @returns {{zone: number, south: boolean, centralMeridian: number}|null}
 */
function zoneFromHypackHeader(text) {
    const m = /^PRO\s+TME\s+(\S+)\s+(\S+)\s+\S+\s+\S+\s+\S+\s+(\S+)\s+(\S+)/m.exec(String(text ?? '').slice(0, 20000));
    if (!m) return null;
    const [cm, scale, falseE, falseN] = m.slice(1).map(Number);
    if (![cm, scale, falseE, falseN].every(Number.isFinite) || Math.abs(scale - 0.9996) > 1e-6 || falseE !== 500000) return null;
    const zone = (cm + 183) / 6;
    if (!Number.isInteger(zone) || zone < 1 || zone > 60) return null;
    return { zone, south: falseN === 10000000, centralMeridian: cm };
}

/**
 * Which kind of raw file this is, from what is in it rather than its name (2026-12-23), so a whole
 * folder can be dropped in and anything else left out. The page uses the same rules (KIND_RULES)
 * on the first part of each file before uploading it.
 *
 * - Hypack raw: its header starts `FTP`, with `VER`, `DEV` or `POS` records.
 * - OSD: lines starting `$PDOEC,`.
 * - SM: lines with a date (M/D/YYYY or YYYY/M/D), then a time and many fields: see smShape.
 * - Power log: lines of `YYYY/MM/DD hh:mm:ss : volts`.
 * - CTD: a file Sea-Bird's software has converted to units: see readCtdText.
 * - Bridge: a SQLite file, which MARE Bridge's project files are: see bridge-file.js.
 * - Error log: lines of `hh:mm:ss message`, in a file named Error_M_D_YYYY. An empty error log
 *   (no errors that day) is kept; so is an empty power log or `.out` file. Any other empty file is nothing.
 *
 * @param {string} name - The file name.
 * @param {string} head - The start of the file (a few tens of kilobytes is plenty).
 * @returns {'sm'|'osd'|'hypack'|'power'|'errors'|'ctd'|'bridge'|null} null for a file that is none of them.
 */
// One power record: `YYYY/MM/DD hh:mm:ss : volts`. The ROV writes them with no line breaks at all, each
// running into the next date, so a record is found by where the next date starts, not by lines.
const POWER_RECORD = /(\d{4})\/(\d{1,2})\/(\d{1,2})\s+(\d{1,2}):(\d{2}):(\d{2}(?:\.\d+)?)\s*:\s*(-?\d+?(?:\.\d+)?)(?=\d{4}\/\d{1,2}\/\d{1,2}\s|\s|$)/g;
const powerRecords = (text) => [...String(text ?? '').matchAll(POWER_RECORD)];
const ERROR_LINE = /^\s*(\d{1,2}):(\d{2}):(\d{2})\s+(\S.*?)\s*$/;

const DATE = String.raw`(?:\d{1,2}\/\d{1,2}\/\d{4}|\d{4}\/\d{1,2}\/\d{1,2})`;
/**
 * The ways Hypack's shared-memory log has been written, told apart by what a line starts with. The
 * page has the same table (SM_SHAPES). The two older ones ask for more fields, because a line of
 * a table or of notes can start much like them.
 */
const SM_SHAPES = [
    { separator: 'spaces', dateField: 1, starts: new RegExp(String.raw`^\s*\.?${DATE}\s`), least: 8 },
    // CIMPA 2005, 2008, 2014 and 2015, CCMPA 2008, CIAP 2014, NCMPA 2014.
    { separator: 'comma', dateField: 1, starts: new RegExp(String.raw`^\s*${DATE}\s*,`), least: 18 },
    // CIMPA and CCMPA 2009, NCCMPA 2011, PGE 2012: the line number, then the date.
    { separator: 'spaces', dateField: 2, starts: new RegExp(String.raw`^\s*[^\s,]+\s+${DATE}\s`), least: 18 },
];

/**
 * How an SM file's lines are written, from its first lines that are not blank: the separator, and
 * which field the date is. Worked out for each file, because one cruise can hold two (CIMPA 2015).
 *
 * @param {string} text - The file, or its first part.
 * @returns {{separator: 'comma'|'spaces', dateField: number}|null} null when it is not an SM file.
 */
function smShape(text) {
    const lines = linesOf(text).filter((l) => l.trim()).slice(0, 20);
    for (const { separator, dateField, starts, least } of SM_SHAPES) {
        const fits = (l) => { const n = fieldsOf(l, separator).length; return starts.test(l) && /\d{1,2}:\d{2}:\d{2}/.test(l) && n >= least && n <= 60; };
        // A raw comma file has no heading line; a spreadsheet's CSV of positions does.
        if (lines.length && lines.filter(fits).length >= Math.ceil(lines.length / 2) && (separator !== 'comma' || fits(lines[0]))) return { separator, dateField };
    }
    return null;
}

/** The starting mapping's header for an SM file's own shape, or null when only 5.8's own is known to fit. */
function smHeaderFor(text, fieldCount) {
    const s = smShape(text);
    if (!s || fieldCount < 20 || fieldCount > 21) return null;
    const first = fieldsOf(linesOf(text).find((l) => l.trim()), s.separator);
    if (!/^\d{1,2}:\d{2}:\d{2}/.test(first[s.dateField === 2 ? 4 : 3] ?? '')) return null;
    return s.dateField === 2 ? SM_HEADERS.lineFirst : SM_HEADERS[s.separator];
}

/** How a file's fields are separated: always commas in an OSD file, whatever the file uses in an SM one. */
const separatorOf = (kind, text) => (kind === 'osd' ? 'comma' : smShape(text)?.separator ?? 'spaces');

function kindOf(name, head) {
    const text = String(head ?? '');
    if (text.startsWith('SQLite format 3\0')) return 'bridge';
    if (/^FTP\s/.test(text) && /^(VER|DEV|POS|INF)\s/m.test(text)) return 'hypack';
    if (/^\$PDOEC,/m.test(text)) return 'osd';
    if (CTD_HEADER.test(text) || CTD_TABLE.test(text)) return 'ctd';
    const n = String(name ?? '');
    // Any line ending, old Mac-style \r too: a log with those is otherwise one enormous "line".
    const first = linesOf(text).filter((l) => l.trim()).slice(0, 20);
    if (first.length && powerRecords(text.slice(0, 2000)).some((m) => m.index === text.search(/\S/))) return 'power';
    if (/^error/i.test(n) && first.every((l) => ERROR_LINE.test(l))) return 'errors';
    if (!first.length && /^power/i.test(n)) return 'power';
    if (smShape(text)) return 'sm';
    if (!first.length && /\.out$/i.test(String(name ?? ''))) return 'sm';
    return null;
}

/**
 * A power log's lines: the power system's volts at each time (UTC, the ROV's clock, as the OSD).
 *
 * @returns {{readings: object[], problems: string[], skipped: number}}
 */
function readPowerText(text) {
    // Each record is numbered in order, as a line would be: there are no lines to number.
    const readings = powerRecords(text).map((m, i) => ({ reading_kind: 'power', line_number: i + 1, power_v: Number(m[7]),
        stamped_at: new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], 0) + Number(m[6]) * 1000) }));
    const problems = readings.length || !String(text ?? '').trim() ? [] : ['No "date time : volts" records in the file.'];
    return { readings, problems, skipped: 0 };
}

/**
 * An error log's lines: what the ROV logged, at each time of day. The day is the file's own,
 * from its name (Error_9_10_2026.txt); a time earlier than the one before is the next day.
 *
 * @returns {{readings: object[], problems: string[], skipped: number}}
 */
function readErrorText(text, name) {
    const day = /(\d{1,2})_(\d{1,2})_(\d{4})/.exec(String(name ?? ''));
    if (!day) return { readings: [], problems: [`${name}: the day is not in its name (like Error_9_10_2026.txt).`], skipped: 0 };
    let base = Date.UTC(+day[3], +day[1] - 1, +day[2]);
    const readings = []; const problems = []; let skipped = 0; let last = -1;
    String(text ?? '').split(/\r\n|\r|\n/).forEach((line, i) => {
        if (!line.trim()) { skipped += 1; return; }
        const m = ERROR_LINE.exec(line);
        if (!m) { problems.push({ line: i + 1, problem: 'is not "time message"' }); return; }
        const ofDay = ((+m[1] * 60) + +m[2]) * 60 + +m[3];
        if (ofDay < last) base += 86400000;
        last = ofDay;
        readings.push({ reading_kind: 'error', stamped_at: new Date(base + ofDay * 1000), message: m[4], line_number: i + 1 });
    });
    return { readings, problems: summarise(problems), skipped };
}

// A converted file with Sea-Bird's own header, and the tables some cruises saved instead, which carry the
// computer's clock. A table without the clock cannot be placed in time, and a .hex file is not in units.
const CTD_HEADER = /^\* Sea-Bird[\s\S]*^# name 0 = [\s\S]*^# start_time = /m;
const CTD_TABLE = /^\s*Time, System \[seconds\]\t.*Temperature \[/;

/** Sea-Bird's names for what MARP keeps, units included: a column in other units is left out. */
const CTD_COLUMNS = [
    [/^Temperature \[ITS-90, deg C\]/, 'temperature'], [/^Conductivity \[S\/m\]/, 'conductivity'], [/^Pressure, .*\[db\]/, 'pressure'],
    [/^Depth \[salt water, m\]/, 'depth_m'], [/^Oxygen, SBE 43 \[ml\/l\]/, 'dissolved_oxygen'], [/^Oxygen, SBE 43 \[% saturation\]/, 'o2_saturation'],
    [/^Oxygen Saturation, Weiss \[ml\/l\]/, 'oxygen_saturation'], [/^Salinity, Practical \[PSU\]/, 'salinity'],
    [/^Time, Elapsed \[seconds\]/, 'elapsed'], [/^Time, System \[seconds\]/, 'clock'],
];
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/**
 * A CTD file Sea-Bird's software has converted: it names its own columns, so nothing is mapped. Each
 * scan's time is the file's start time (UTC) and the seconds since, or the computer's clock.
 *
 * @returns {{readings: object[], problems: string[], skipped: number}}
 */
function readCtdText(text) {
    const lines = linesOf(text);
    const none = (problem) => ({ readings: [], problems: [problem], skipped: 0 });
    const table = CTD_TABLE.test(text);
    const names = [];
    let start = null; let interval = null; let bad = null; let from = 0;
    if (table) names.push(...lines.find((l) => l.trim()).split('\t').map((x) => x.trim()));
    else {
        for (let i = 0; i < lines.length; i++) {
            const l = lines[i]; let m;
            if (/^\*END\*/.test(l)) { from = i + 1; break; }
            if ((m = /^# name (\d+) = [^:]*:\s*(.*)$/.exec(l))) names[+m[1]] = m[2].trim();
            else if ((m = /^# interval = seconds:\s*([\d.]+)/.exec(l))) interval = Number(m[1]);
            else if ((m = /^# bad_flag = (\S+)/.exec(l))) bad = Number(m[1]);
            else if ((m = /^# start_time = (\w{3}) (\d{1,2}) (\d{4}) (\d{1,2}):(\d{2}):(\d{2})(.*)$/.exec(l))) {
                if (!/UTC/.test(m[7])) return none(`The start time does not say it is UTC (${l.replace(/^# /, '').trim()}).`);
                start = Date.UTC(+m[3], MONTHS.indexOf(m[1].toLowerCase()), +m[2], +m[4], +m[5], +m[6]);
            }
        }
        if (!from) return none('The header has no *END* line.');
        if (start === null) return none('The header has no start time.');
    }
    const at = {};
    names.forEach((n, i) => { const c = CTD_COLUMNS.find(([re]) => re.test(n ?? '')); if (c && at[c[1]] === undefined) at[c[1]] = i; });
    const kept = Object.keys(at).filter((n) => n !== 'elapsed' && n !== 'clock');
    if (!kept.length) return none('None of its columns is a CTD reading MARP keeps.');
    const readings = []; const problems = []; let skipped = 0; let scan = 0;
    lines.forEach((line, i) => {
        // Another file's header pasted in (CIAP 2014B's Heading23.txt is nothing else) is not data.
        if (i < from || !line.trim() || /^[*#]/.test(line) || (table && !readings.length && CTD_TABLE.test(line))) { skipped += 1; return; }
        const f = table ? line.split('\t') : line.trim().split(/\s+/);
        if (f.length < names.filter(Boolean).length) { problems.push({ line: i + 1, problem: `has ${f.length} fields; the header names ${names.length}` }); return; }
        const n = f.map(Number);
        const ms = start !== null && at.elapsed !== undefined ? start + n[at.elapsed] * 1000
            : at.clock !== undefined ? n[at.clock] * 1000 : interval ? start + scan * interval * 1000 : NaN;
        scan += 1;
        if (!Number.isFinite(ms)) { problems.push({ line: i + 1, problem: 'has no time' }); return; }
        const reading = { reading_kind: 'ctd', stamped_at: new Date(Math.round(ms)), line_number: i + 1 };
        for (const k of kept) reading[k] = Number.isFinite(n[at[k]]) && n[at[k]] !== bad ? n[at[k]] : null;
        readings.push(reading);
    });
    if (!readings.length && !problems.length) return none('It has a header but no readings.');
    return { readings, problems: summarise(problems), skipped };
}

module.exports = {
    readCtdText,
    TEXT_READINGS,
    smHeaderFor,
    powerRecords,
    readPowerText,
    readErrorText,
    kindOf,
    linesOf,
    smShape,
    separatorOf,
    zoneFromHypackHeader,
    READINGS, DEFAULT_HEADER_CONFIG, layoutFromHeaderConfig, stamp, fieldsOf, layoutProblems, readLine, readText, readHypackText, numberedFields, summarise };
