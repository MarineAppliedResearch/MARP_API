'use strict';

/**
 * Report templates: whole reports MARP draws from its report API (#408).
 *
 * A template is checked in; the text a template's prompts produced is not. That text quotes
 * the data it was written from, and survey data stays off GitHub, so it is read, when there is
 * any, from the git-ignored `.marp/local/report-text/<template>.json`:
 *
 *   { "sections": { "<section id>": { "text": "...", "promptVersion": 1, "writtenBy": "...", "at": "..." } } }
 *
 * Nothing here writes that file, and nothing in the database holds the text.
 *
 * @module service/report-templates
 */

const fs = require('fs');
const path = require('path');
const db = require('../../model');
const reports = require('../reports.service');

const { QueryTypes } = db.Sequelize;

const TEMPLATES = {
    'north-coast-2017': require('./north-coast-2017'),
    'campa-2026b-dive73': require('./campa-2026b-dive73'),
};

/** Where the written text lives: beside the repository's other local, git-ignored files. */
const TEXT_DIR = path.join(__dirname, '..', '..', '.marp', 'local', 'report-text');

/** The templates there are, by key and title. */
function list() {
    return Object.values(TEMPLATES).map((t) => ({ key: t.key, title: t.title, source: t.source, cruises: t.cruises }));
}

/** A preset of the report catalogue by its name, as `{report, body, view}`; null when there is none. */
function preset(name) {
    for (const [report, r] of Object.entries(reports.REPORTS)) {
        const found = (r.presets || []).find((p) => p.name === name);
        if (found) {
            const { name: _n, projects: _p, view, ...body } = found;
            return { report, body, view: view || null };
        }
    }
    return null;
}

/** The written text for a template, or an empty set when none has been written on this machine. */
function readText(key) {
    try {
        return JSON.parse(fs.readFileSync(path.join(TEXT_DIR, `${key}.json`), 'utf8')).sections || {};
    } catch {
        return {};
    }
}

/**
 * One template, ready for the page: its cruises as project ids, every block's query worked out
 * from its preset, and the text written for it on this machine.
 *
 * @param {string} key - The template.
 * @returns {Promise<Object>}
 */
async function get(key) {
    const t = TEMPLATES[key];
    if (!t) {
        const error = new reports.ReportError(`There is no report template called "${key}".`);
        error.status = 404;
        throw error;
    }

    const rows = await db.sequelize.query('SELECT project_id, name FROM projects WHERE name IN (:names)', {
        replacements: { names: t.cruises }, type: QueryTypes.SELECT,
    });
    const byName = new Map(rows.map((r) => [r.name, r.project_id]));
    const text = readText(key);

    const sections = t.sections.map((s) => ({
        ...s,
        text: text[s.id] || null,
        blocks: s.blocks.map((b) => {
            if (!b.preset) return b;
            const found = preset(b.preset);
            if (!found) throw new Error(`Template ${key}: no preset called "${b.preset}".`);
            return { ...b, report: found.report, body: found.body, view: b.view || found.view };
        }),
    }));

    return {
        ...t,
        projects: t.cruises.map((name) => byName.get(name)).filter(Boolean),
        missing: t.cruises.filter((name) => !byName.has(name)),
        sections,
    };
}

/**
 * Everything a writer needs for one section, in one answer: the brief, the section's prompt, and
 * each of its named inputs already run. This is what a person following the prompt by hand
 * reads, and what a model would be handed to write the section.
 *
 * Only the columns and rows of each result: the query echo and timing are not the writer's.
 *
 * @param {string} key - The template.
 * @param {string} id - The section.
 * @returns {Promise<{brief: string, section: Object, prompt: string, version: number, data: Object}>}
 */
async function promptFor(key, id) {
    const t = await get(key);
    const s = t.sections.find((one) => one.id === id);
    if (!s) {
        const error = new reports.ReportError(`Template ${key} has no section called "${id}".`);
        error.status = 404;
        throw error;
    }
    const data = {};
    for (const input of s.prose.inputs) {
        const out = await reports.run(input.report, { ...t.defaults, kinds: t.kinds, projects: t.projects, ...input.body });
        data[input.name] = { report: input.report, use: input.use || null, columns: out.columns, rows: out.rows };
    }
    return {
        template: key,
        cruises: t.cruises,
        brief: t.brief,
        section: { id: s.id, number: s.number, heading: s.heading, source: s.source,
            tables: s.blocks.map((b, i) => ({ id: b.id, kind: b.kind, caption: b.caption, order: i })) },
        prompt: s.prose.prompt,
        version: s.prose.version,
        data,
    };
}

module.exports = { list, get, promptFor, TEMPLATES, TEXT_DIR };
