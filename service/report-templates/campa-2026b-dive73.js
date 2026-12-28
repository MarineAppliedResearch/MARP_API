'use strict';

/**
 * A short MARP report on one CAMPA 2026-B dive: dive 73, at site FI5 (the only dive there), made
 * for the 2026-12-28 demonstration of the report generator (#408).
 *
 * Same shape as `north-coast-2017.js`: every table and figure from MARP's report API, every
 * paragraph from a prompt fed with named API results. The written text stays in the git-ignored
 * `.marp/local/report-text/`.
 *
 * @module service/report-templates/campa-2026b-dive73
 */

const BRIEF = `You are writing one section of a short survey report produced by MARP, the Marine Applied Research Platform, on a single ROV dive.

Rules:
1. Every number you write must come from the data you are given: the named MARP API results under "Data". Never use a number from memory or general knowledge. You may add, subtract, divide and round values that are in the data.
2. Plain scientific prose: past tense for what was done, present tense for what a table or figure shows, metric units, species by common name exactly as the data names them.
3. Refer to tables and figures only by the numbers given in the section's prompt.
4. Report what the data show. Do not explain causes.
5. The records were made by MARP's machine-learning models and have not yet been reviewed by a biologist: say so once in the section.
6. Plain paragraphs only: no headings, no bullet points. Keep to the length the prompt asks for.
7. If something the prompt asks for is not in the data, leave it out without comment.`;

module.exports = {
    key: 'campa-2026b-dive73',
    title: 'CAMPA 2026-B, dive 73: SE Farallon Islands (FI5)',
    source: {
        title: 'A MARP report on one dive, written from MARP data',
        published: 2026,
        by: 'MARP',
    },
    cruises: ['CAMPA 2026-B'],
    defaults: { sites: ['FI5'], source: 'all', habitat: 'model', sideBy: 'track' },
    kinds: [],
    brief: BRIEF,
    sections: [
        {
            id: 'survey',
            number: '1',
            heading: 'The dive',
            prose: {
                version: 1,
                prompt: `Describe what was surveyed. About 60–90 words, one paragraph.

From "lines" (one row per survey line): how many lines were flown, the kilometres and hectares surveyed in all, and the depth range in metres. Name each line with its length.
Point the reader to Table 1.`,
                inputs: [
                    { name: 'lines', report: 'effort', body: { groupBy: ['line'] }, use: 'lines, km, ha, depth_min, depth_max per line' },
                ],
            },
            blocks: [
                { id: 'T1', kind: 'table', report: 'effort', body: { groupBy: ['line'] }, caption: 'Survey effort and depths on each line of dive 73.' },
            ],
        },
        {
            id: 'habitat',
            number: '2',
            heading: 'Habitat',
            prose: {
                version: 1,
                prompt: `Describe the seafloor. About 50–80 words, one paragraph.

From "habitat" (the share of each substrate on each line, as read by the habitat model): which substrate dominated the dive, and how the lines differed.
Point the reader to Figure 1.`,
                inputs: [
                    { name: 'habitat', report: 'habitat', body: { groupBy: ['line'] }, use: 'share of each substrate per line' },
                ],
            },
            blocks: [
                { id: 'F1', kind: 'figure', report: 'habitat', body: { groupBy: ['line'] },
                    view: { type: 'bar', x: 'g0', values: ['hard', 'mixed', 'soft'], yTitle: '% of the line' }, caption: 'Substrate along each line, from the habitat model.' },
            ],
        },
        {
            id: 'fish',
            number: '3',
            heading: 'Fish',
            prose: {
                version: 1,
                prompt: `Write the fish results. About 60–90 words, one paragraph.

From "fish" (every fish taxon, most numerous first, with "counted"): the number of fish and of taxa, and the three most numerous taxa with their counts.
Point the reader to Table 2.`,
                inputs: [
                    { name: 'fish', report: 'species', body: { groupBy: [], type: 'Fish' }, use: 'taxon, counted, in order' },
                ],
            },
            blocks: [
                { id: 'T2', kind: 'table', report: 'species', body: { groupBy: [], type: 'Fish' }, caption: 'Fish found on dive 73.' },
            ],
        },
        {
            id: 'inverts',
            number: '4',
            heading: 'Invertebrates',
            prose: {
                version: 1,
                prompt: `Write the invertebrate results. About 60–90 words, one paragraph.

From "inverts" (every invertebrate taxon, most numerous first, with "counted"): the number of invertebrates and of taxa, and the three most numerous with their counts.
Point the reader to Table 3.`,
                inputs: [
                    { name: 'inverts', report: 'species', body: { groupBy: [], type: 'Invert' }, use: 'taxon, counted, in order' },
                ],
            },
            blocks: [
                { id: 'T3', kind: 'table', report: 'species', body: { groupBy: [], type: 'Invert' }, caption: 'Invertebrates found on dive 73.' },
            ],
        },
    ],
};
