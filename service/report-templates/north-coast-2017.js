'use strict';

/**
 * The CDFW North Coast 2017 ROV final report, as a MARP report template (#408).
 *
 * The aim is a report MARP writes itself: every table and figure from MARP's report API, and
 * every paragraph from a written prompt fed with named MARP API results. The prompts are the
 * part meant to last. They are written so that later the Claude API, given the same inputs,
 * can write the section, and they are tested now by following them by hand.
 *
 * A template holds no text it produced. Text depends on the cruises it was run on, and a
 * cruise's text quotes survey data that must stay off GitHub, so it is kept in the git-ignored
 * `.marp/local/report-text/` (see `report-templates/index.js`).
 *
 * Shape:
 * - `cruises`: what the recreation runs on; the page can run the template on others.
 * - `defaults`: query settings every call starts from.
 * - `kinds`: how this survey named its lines, handed to any query that needs line kinds.
 * - `brief`: the instructions every section's writer follows, before its own prompt.
 * - `sections`: in order. Each has `prose` (a prompt, its `version`, and the named API calls
 *   whose results it is given) and `blocks` (tables and figures, each a preset or a query).
 *
 * @module service/report-templates/north-coast-2017
 */

/**
 * How the North Coast survey named its lines (Methods, p. 22–24; settled in the task spec, A8).
 * The North Coast lines carry these kinds in MARP now (`transects.line_kind`); the rule stays
 * here for any of the template's cruises whose lines have none stored.
 */
const KINDS = [
    ['Index site', '^[0-9]+$'],
    ['Rocky reef', '^[RT][0-9]+$'],
    ['Soft bottom', '^S[0-9]+$'],
    ['Canyon', '^C[0-9]+$'],
];

/**
 * What every section's writer is told first. Kept apart from the section prompts so the voice
 * and the rules change in one place.
 */
const BRIEF = `You are writing one section of a survey report produced by MARP, the Marine Applied Research Platform. The report follows the structure and voice of the CDFW North Coast 2017 ROV final report (Baseline Characterization of Deep Rocky Reef Habitats in the North Coast Study Region), but every number in it comes from MARP.

Rules:
1. Every number you write must come from the data you are given: the named MARP API results under "Data". Never use a number from the published report, from memory, or from general knowledge. You may add, subtract, divide and round values that are in the data; round to what the table shows, and say "about" or "over" when you round a count.
2. Write as the published report does: plain scientific prose, past tense for what was done, present tense for what a table or figure shows, third person, metric units (km, ha, m, cm), species by common name exactly as the data names them.
3. Refer to tables and figures only by the numbers given in the section's prompt (for example "Table 1"). Do not invent figure numbers.
4. Report what the data show. Do not explain causes, and do not claim an effect of protection. Do not compare MPA and reference sites unless the prompt asks you to and gives you the numbers.
5. If the data say records were made by machine-learning models and not reviewed, say so once in the section.
6. Plain paragraphs only: no headings, no bullet points, no bold. Keep to the length the prompt asks for.
7. If something the prompt asks for is not in the data, leave it out without comment.`;

module.exports = {
    key: 'north-coast-2017',
    title: 'North Coast Study Region: baseline ROV survey of deep rocky reefs',
    source: {
        title: 'Baseline Characterization of Deep Rocky Reef Habitats in the North Coast Study Region',
        published: 2017,
        by: 'Marine Applied Research and Exploration, for the California Department of Fish and Wildlife',
    },
    cruises: ['NCMPA 2014', 'NCMPA 2015'],
    defaults: { sideBy: 'track', source: 'people', habitat: 'people' },
    kinds: KINDS,
    brief: BRIEF,
    sections: [
        {
            id: 'survey-totals',
            number: '3.1',
            heading: 'Baseline survey totals',
            source: 'p. 35',
            prose: {
                version: 1,
                prompt: `Write the opening of the Results: how much was surveyed. About 130–180 words, one or two paragraphs.

From "byYear", for each year in order: the dates of the first and last dive (as "12 September to 9 October 2014"), the number of dives, the kilometres surveyed, and the depth range in metres.
From "byArea": how many study areas were surveyed (one row per MPA or reference area).
From "total": the grand totals of dives, survey lines, kilometres and hectares, and the numbers of fish and invertebrates counted.
Point the reader to Table 1 for the totals by study area.`,
                inputs: [
                    { name: 'byYear', report: 'effort', body: { groupBy: ['year'] }, use: 'first, last, dives, km, depth_min, depth_max per year' },
                    { name: 'byArea', report: 'effort', body: { groupBy: ['sitegroup', 'side'] }, use: 'the number of rows' },
                    { name: 'total', report: 'headline', body: { groupBy: [] }, use: 'dives, lines, km, ha, fish, inverts' },
                ],
            },
            blocks: [
                {
                    id: 'T1', kind: 'table', preset: 'North Coast 2017 · Table 1',
                    caption: 'Survey effort, depths and counts by study area, MPA and reference, with totals.',
                },
            ],
        },
        {
            id: 'fish-totals',
            number: '3.2',
            heading: 'Fish',
            source: 'p. 37',
            prose: {
                version: 1,
                prompt: `Write the fish totals. About 150–220 words, one or two paragraphs.

From "fish" (every fish taxon, most numerous first, with "counted", and "rank" saying how far it was identified): the total number of fish counted; how many taxa there were, and how many of them were identified to species (rank "species") against those identified only to a higher level or grouping. Name the most numerous taxon with its count and its share of all fish. If young-of-year rockfish (a taxon named "YOY" or similar) are present, give their count and share on their own, because they dominate counts. Then name the five most numerous taxa identified to species, with their counts.
Point the reader to Table 2 for every taxon with its sizes and depths.`,
                inputs: [
                    { name: 'fish', report: 'species', body: { groupBy: [], type: 'Fish' }, use: 'taxon, counted, rank, in order' },
                ],
            },
            blocks: [
                {
                    id: 'T2', kind: 'table', preset: 'North Coast 2017 · Table 2 (fish)',
                    caption: 'Every fish taxon counted, with its scientific name, size and depth.',
                },
            ],
        },
    ],
};
