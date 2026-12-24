/**
 * Records a survey's films, one per step of positional processing, into FILM_OUT (#405).
 *
 *   FILM_SCENARIOS=<films.mjs> FILM_CONFIG=<settings.json> FILM_OUT=<folder> node tools/record-cruise.mjs --narrate <film>
 *
 * The films, their script and their settings all describe the survey, so they stay on the machine
 * that has its data and never come into this repository (R18).
 */
import { recordWalkthroughs } from './walkthrough/record.mjs';
import { scenarios } from '../tests/walkthrough/scenarios.mjs';

for (const k of ['FILM_SCENARIOS', 'FILM_OUT']) if (!process.env[k]) throw new Error(`Set ${k}; see the top of tools/record-cruise.mjs.`);
process.env.FILM_REPO ||= process.cwd();
await recordWalkthroughs({ scenarios, outDir: process.env.FILM_OUT, defaultId: 'cruise-1-start' });
