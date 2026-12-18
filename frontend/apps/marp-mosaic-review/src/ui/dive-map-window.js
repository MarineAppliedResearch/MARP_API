/**
 * The way from the Mosaic to the Dive map (#393): the whole question, or one observation.
 *
 * One named window, so a second click shows the next thing in the map already open rather
 * than opening another. An ordinary address, so it also works as a link in a new tab.
 */

import { state } from '../store.js';
import { queryFilters } from '../model/filters.js';
import { filtersBody } from '../api/requests.js';

export const DIVE_MAP_WINDOW = 'marp-dive-map';
const PAGE = '/apps/dashboard/dive-map.html';

/**
 * The Dive map's address for the question on screen: exactly the filters the page query
 * sends, as JSON, and this page's own address to come back to.
 *
 * @returns {string}
 */
export function diveMapAddress() {
  const body = filtersBody(queryFilters(state.mode, state.filters));
  return `${PAGE}?mosaic=${encodeURIComponent(JSON.stringify(body))}`
    + `&back=${encodeURIComponent(window.location.search)}`;
}

/** Open the Dive map at `search` (`?observation=12`), in its window. */
export function openDiveMap(search) {
  const win = window.open(`${PAGE}${search}`, DIVE_MAP_WINDOW);
  if (win) win.focus();
}
