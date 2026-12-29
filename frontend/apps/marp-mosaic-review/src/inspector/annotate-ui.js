/**
 * The video page's two annotation surfaces (#181): the species popup that opens beside a box
 * just drawn, and the panel for the selected box.
 *
 * **The popup is the add.** Isaac, 2026-10-06: "focus on usability and making this as easy
 * as possible for the user to add". So it opens where the box was drawn, already focused,
 * offering the species used most recently before anything is typed: drawing a box and one
 * click -- or Enter -- makes the observation. When an observation is selected, its first
 * option is to add the box to that one instead (R2). The session defaults to the opened
 * observation's and is only asked about when the video has more than one (A8).
 *
 * **The panel is the rest** (R7): species, count, identifiers and keyframes of the selected
 * observation, and what can be done to it.
 *
 * DOM only; every decision is the caller's. Text goes in through `textContent`, never markup.
 */
import { MarpApi } from '../api/index.js';
import { withRecent } from '../model/box-edit.js';
import { MODES } from '../model/modes.js';

/* A search is worth sending from two characters, as the Mosaic's own species picker. */
const MIN_TERM = 2;

const RECENT_KEY = 'marp-video-recent-species';

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

/* The recently used species, per species list; this viewer's convenience, so browser storage. */
export function recentSpecies(list) {
  try {
    return JSON.parse(localStorage.getItem(`${RECENT_KEY}:${list || ''}`) || '[]');
  } catch {
    return [];
  }
}

export function rememberSpecies(list, species) {
  try {
    localStorage.setItem(`${RECENT_KEY}:${list || ''}`, JSON.stringify(withRecent(recentSpecies(list), species)));
  } catch {
    // A private window: the popup works, it just does not remember.
  }
}

/**
 * Open the species popup beside a box.
 *
 * @param {Object} options
 * @param {HTMLElement} options.popup - The popup's element, filled and placed here.
 * @param {{left: number, top: number, width: number, height: number}} options.at - The box,
 *   in the popup's container's pixels.
 * @param {string} options.title
 * @param {Array<Object>} [options.sessions] - To choose from, `{ session_id, dive, line, species_list }`.
 * @param {number} [options.sessionId] - The one chosen first.
 * @param {string} [options.list] - The species list when there is no session to choose.
 * @param {string} [options.extendLabel] - Offer "add to the selected observation" first.
 * @param {Function} options.onPick - `({ species, sessionId })`.
 * @param {Function} [options.onExtend]
 * @param {Function} options.onCancel
 * @param {Function} [options.restoreFocus] - Called once it closes, to give the keyboard back.
 */
export function openSpeciesPopup({ popup, at, title, sessions = [], sessionId, list, extendLabel, onPick, onExtend, onLink, onCancel, restoreFocus }) {
  let chosenSession = sessionId;
  let results = [];
  let searchToken = 0;
  /* Searching the whole taxonomy rather than the session's list. A session's list is the
     right default -- it is what the annotator was working from -- but it is not a fence: an
     invert session holds misidentified fish, and without this the only names offered were
     inverts (2026-10-14). The Mosaic's own correction panel has had this since #130. */
  let widen = false;
  const scopeOf = () => {
    const session = sessions.find((s) => s.session_id === chosenSession);
    return session ? session.species_list : list;
  };
  const listOf = () => (widen ? null : scopeOf());

  const close = () => {
    popup.hidden = true;
    popup.replaceChildren();
    document.removeEventListener('keydown', onKey, true);
    // Back to the player, or the keyboard is dead until the picture is clicked (2026-10-14).
    if (restoreFocus) restoreFocus();
  };
  const cancel = () => { close(); onCancel(); };
  const pick = (species) => {
    rememberSpecies(scopeOf(), species);
    close();
    onPick({ species, sessionId: chosenSession });
  };

  const head = element('div', 'annotate-head');
  head.append(element('strong', null, title));
  const closer = element('button', 'annotate-close', '×');
  closer.type = 'button';
  closer.setAttribute('aria-label', 'Cancel');
  closer.addEventListener('click', cancel);
  head.append(closer);
  popup.replaceChildren(head);

  if (extendLabel && onExtend) {
    const extend = element('button', 'annotate-extend', extendLabel);
    extend.type = 'button';
    extend.dataset.action = 'extend';
    extend.addEventListener('click', () => { close(); onExtend(); });
    popup.append(extend);
  }

  /* Or the box is an observation already in the database that has none -- an octopus the
     annotators recorded without drawing it: its id here, and the box becomes its (#393). */
  if (onLink) {
    const row = element('form', 'annotate-link');
    const idInput = document.createElement('input');
    idInput.type = 'text';
    idInput.inputMode = 'numeric';
    idInput.placeholder = 'Observation id';
    idInput.autocomplete = 'off';
    idInput.setAttribute('aria-label', 'Link to an existing observation by its id');
    const go = element('button', 'annotate-link-go', 'Link');
    go.type = 'submit';
    const note = element('span', 'annotate-link-note', '');
    row.append(element('span', 'annotate-link-label', 'Or link to an existing observation'), idInput, go, note);
    row.addEventListener('submit', (event) => {
      event.preventDefault();
      const id = Number(idInput.value.trim());
      if (!Number.isInteger(id) || id < 1) { note.textContent = 'Type the observation\'s id.'; idInput.focus(); return; }
      close();
      onLink(id);
    });
    popup.append(row);
  }

  if (sessions.length > 1) {
    const label = element('label', 'annotate-session', 'Session ');
    const select = document.createElement('select');
    for (const session of sessions) {
      // Its type and who made it too: a start screen's Fish and Habitat share a line (#418).
      const option = element('option', null, [session.type, session.recorded_by, session.dive, session.line].filter(Boolean).join(' · ') || `Session ${session.session_id}`);
      option.value = String(session.session_id);
      option.selected = session.session_id === chosenSession;
      select.append(option);
    }
    select.addEventListener('change', () => {
      chosenSession = Number(select.value);
      show(input.value);
    });
    label.append(select);
    popup.append(label);
  }

  /* Which names are being searched, and the way to widen it. Named rather than implied: the
     heading is the only place the reviewer can read what they are looking at. */
  const scope = element('div', 'annotate-scope');
  const scopeText = element('span', 'scope-text');
  const widener = element('button', 'widen');
  widener.type = 'button';
  widener.dataset.action = 'widen';
  const drawScope = () => {
    const named = scopeOf();
    scopeText.textContent = widen ? 'Searching every species'
      : named ? `Searching ${named}` : 'This session type names no species list';
    widener.textContent = widen ? `Back to ${named || 'this session'}` : 'Search all lists';

  };
  widener.addEventListener('click', () => {
    widen = !widen;
    drawScope();
    show(input.value);
    input.focus();
  });
  scope.append(scopeText, widener);
  popup.append(scope);

  const input = document.createElement('input');
  input.type = 'search';
  input.placeholder = 'Species…';
  input.autocomplete = 'off';
  input.setAttribute('aria-label', 'Species');
  const list_ = element('div', 'annotate-results');
  list_.setAttribute('role', 'listbox');
  popup.append(input, list_);

  function render(items, note) {
    results = items;
    list_.replaceChildren(...items.map((species, index) => {
      const button = element('button', 'annotate-species');
      button.type = 'button';
      button.dataset.speciesId = String(species.id);
      button.setAttribute('role', 'option');
      button.append(element('span', 'name', species.comname || `Species ${species.id}`));
      if (species.species) button.append(element('span', 'sci', species.species));
      // Which list a widened result came from: a common name identifies a species only
      // within a list, so choosing one blind can label it onto the wrong list.
      if (widen && species.species_list) button.append(element('span', 'slist', species.species_list));
      if (index === 0) button.classList.add('first');
      button.addEventListener('click', () => pick(species));
      return button;
    }));
    if (note) list_.append(element('p', 'annotate-note', note));
  }

  async function show(term) {
    const mine = ++searchToken;
    const q = String(term || '').trim();
    if (q.length < MIN_TERM) {
      const recent = recentSpecies(scopeOf());
      render(recent, recent.length ? null : 'Type a species name.');
      return;
    }
    if (!widen && !scopeOf()) {
      render([], 'This session type names no species list. Use "Search all lists".');
      return;
    }
    try {
      const found = await MarpApi.searchSpecies(q, { list: listOf() });
      if (mine === searchToken) render(found.slice(0, 12), found.length ? null : 'No species matches that.');
    } catch (error) {
      if (mine === searchToken) render([], `The search failed: ${error.message}`);
    }
  }

  drawScope();

  function onKey(event) {
    if (event.key === 'Escape') {
      event.stopPropagation();
      cancel();
    } else if (event.key === 'Enter' && document.activeElement === input && results.length) {
      event.preventDefault();
      pick(results[0]);
    }
  }

  input.addEventListener('input', () => show(input.value));
  document.addEventListener('keydown', onKey, true);

  popup.hidden = false;
  // Beside the box, inside the player, wherever there is room.
  const host = (popup.offsetParent || popup.parentElement).getBoundingClientRect();
  const right = at.left + at.width + 8;
  const left = right + popup.offsetWidth <= host.width ? right : Math.max(0, at.left - popup.offsetWidth - 8);
  popup.style.left = `${left}px`;
  popup.style.top = `${Math.max(0, Math.min(at.top, host.height - popup.offsetHeight))}px`;
  show('');
  input.focus();
  return { close };
}

/**
 * The scientific review of the selected observation, decided here while watching it (#337).
 *
 * The same decisions and reasons as the Mosaic grid's Scientific Data Review, recorded the
 * same way, so a reviewer who opened the video to decide does not have to go back to the
 * grid and find the tile again to say what they decided.
 *
 * **One compact row of its own.** In the title line it took the species name's room (Isaac,
 * 2026-11-09: the name showed as "Sh..."), and as a row of full-size buttons it covered the
 * picture on a phone. So: a tick, and a flag menu that names its reason once flagged, both
 * small, and take-back once there is something to take back. The decided one is coloured
 * as its box is.
 *
 * @param {Object} row - The observation, carrying `review_decision` and `flag_reason`.
 * @param {Object} [review] - `{ canReview, busy }`.
 * @param {Object} on - `{ review(kind, reason), takeBack() }`.
 * @returns {HTMLElement|null} The row, or null without permission.
 */
function reviewControls(row, review, on) {
  if (!review || !review.canReview) return null;
  const decision = row.review_decision || null;
  const controls = element('div', 'panel-review');
  controls.dataset.review = decision || 'unreviewed';
  // Saving: drawn dimmed with a busy cursor until the decision lands.
  controls.setAttribute('aria-busy', review.busy ? 'true' : 'false');

  const button = (label, name, title, handler, enabled) => {
    const control = element('button', null, label);
    control.type = 'button';
    control.dataset.review = name;
    control.title = title;
    control.setAttribute('aria-label', title);
    control.disabled = review.busy || !enabled;
    control.addEventListener('click', handler);
    controls.append(control);
  };
  button(decision === 'reviewed' ? '✓ Reviewed' : '✓ Mark reviewed', 'reviewed',
    decision === 'reviewed' ? 'Reviewed' : 'Mark reviewed', () => on.review('accept', null), decision !== 'reviewed');

  const flag = document.createElement('select');
  flag.dataset.review = 'flag';
  flag.disabled = review.busy;
  const flagged = decision === 'flagged' ? `Flagged: ${row.flag_reason || 'no reason'}` : 'Flag, with a reason';
  flag.title = flagged;
  flag.setAttribute('aria-label', flagged);
  flag.append(new Option(decision === 'flagged' ? `⚑ ${row.flag_reason || 'Flagged'}` : '⚑ Flag…', '', true, true));
  flag.options[0].disabled = true;
  for (const reason of MODES.scientific.reasons) {
    const option = new Option(reason, reason);
    option.disabled = decision === 'flagged' && row.flag_reason === reason;
    flag.append(option);
  }
  flag.addEventListener('change', () => { if (flag.value) on.review('except', flag.value); });
  controls.append(flag);

  if (decision) button('↺', 'take-back', 'Take back the decision', on.takeBack, true);
  return controls;
}

/**
 * Fill the panel for the selected observation, or hide it.
 *
 * @param {HTMLElement} panel
 * @param {Object|null} model - `{ row, colour, session, keyframes, canWrite, canDelete,
 *   picture, review }`, or null for no selection. `picture` is 'working', 'done' or absent:
 *   cutting the Mosaic picture takes seconds, and what the button says has to survive a
 *   re-render. `review` is `{ canReview, busy }`, and the decision is read off the row.
 * @param {Object} on - `{ rename, count, merge, picture, remove, seek, close, review,
 *   takeBack }`.
 */
export function renderPanel(panel, model, on) {
  if (!model) {
    panel.hidden = true;
    panel.replaceChildren();
    return;
  }
  const { row, colour, session, keyframes, canWrite, canDelete, picture, review, timeOf } = model;
  const head = element('div', 'annotate-head');
  const swatch = element('span', 'swatch');
  swatch.style.background = colour;
  head.append(swatch, element('strong', 'panel-name', row.comname || 'Unknown'));
  const closer = element('button', 'annotate-close', '×');
  closer.type = 'button';
  closer.setAttribute('aria-label', 'Close');
  closer.addEventListener('click', on.close);
  head.append(closer);

  /* What it is, when and how deep, who found it, its number: the Dive map's lines (#415), which
     the page fills in once MARP has placed the observation on its track. */
  const info = element('div', 'panel-info');
  info.dataset.id = row.observation_id;
  if (on.info) on.info(info, row);
  const facts = element('dl', 'panel-facts');

  const count = document.createElement('input');
  count.type = 'number';
  count.min = '1';
  count.step = '1';
  count.value = String(row.count ?? 1);
  count.disabled = !canWrite;
  count.className = 'panel-count';
  count.setAttribute('aria-label', 'Count');
  const saveCount = () => {
    const value = Number(count.value);
    if (Number.isInteger(value) && value >= 1 && value !== row.count) on.count(value);
  };
  count.addEventListener('change', saveCount);
  count.addEventListener('keydown', (event) => { if (event.key === 'Enter') saveCount(); });
  facts.append(element('dt', null, 'Count'));
  const countCell = element('dd');
  countCell.append(count);
  facts.append(countCell);

  const list = element('ol', 'panel-keyframes');
  for (const keyframe of keyframes) {
    const item = element('li');
    // On the video's clock where it has one, its position where not (#365).
    const jump = element('button', null, `${keyframe.type}  ${timeOf ? timeOf(keyframe.t) : `${keyframe.t.toFixed(2)} s`}`);
    jump.type = 'button';
    jump.addEventListener('click', () => on.seek(keyframe.t));
    item.append(jump);
    list.append(item);
  }

  const actions = element('div', 'panel-actions');
  const action = (label, name, handler, enabled = true) => {
    const button = element('button', null, label);
    button.type = 'button';
    button.dataset.action = name;
    button.disabled = !enabled;
    button.addEventListener('click', handler);
    actions.append(button);
  };
  action('Change species…', 'rename', on.rename, canWrite);
  // Also in the box's right-click menu; here so it can be found without one (#373).
  if (on.setEnd) action('Set end here', 'setEnd', on.setEnd, canWrite);
  action(picture === 'working' ? 'Cutting the picture from this frame…'
    : picture === 'done' ? 'Mosaic picture updated ✓'
      : 'Use this frame for the Mosaic picture', 'picture', on.picture, picture !== 'working');
  // One line on a phone, which pays for the review row above it (#337).
  action('Merge another into this one…', 'merge', on.merge, canWrite);
  if (canDelete) action('Delete observation…', 'remove', on.remove);

  const reviewing = reviewControls(row, review, on);
  panel.replaceChildren(head, info, facts, ...(reviewing ? [reviewing] : []),
    element('div', 'panel-label', 'Keyframes'), list, actions);
  panel.hidden = false;
}
