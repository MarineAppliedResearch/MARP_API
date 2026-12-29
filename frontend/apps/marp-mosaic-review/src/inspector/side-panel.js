/**
 * The video page's side panel (#415): the annotations in this video as a list, the selected
 * one's details below it, the video's own lines at its foot, and whether the page's work is
 * saved -- in place of a Save button, because every change saves as it is made.
 *
 * On a desktop it sits to the right of the picture and folds away; on a phone held upright it
 * fills the screen below the picture; on a phone on its side it opens over the picture as a
 * sheet. Which of those applies is the stylesheet's, from the page's classes; this draws.
 */

/* What the save indicator says, by state. */
const SAVE_TEXT = { idle: 'Saves as you go', saving: 'Saving…', saved: 'Saved', failed: 'Not saved' };

/**
 * @param {HTMLElement} root - The panel's element.
 * @param {Object} host
 * @param {Function} host.pick - `(id)`: go to that observation and select it.
 * @param {Function} host.fold - Fold the panel away.
 * @returns {Object} `{ rows, selected, details, save, selectedSlot, videoSlot, toolsSlot }`.
 */
export function createSidePanel(root, host) {
  const head = document.createElement('div');
  head.className = 'side-head';
  const title = document.createElement('strong');
  title.className = 'side-title';
  title.textContent = 'Observations';
  const count = document.createElement('span');
  count.className = 'side-count';
  const saved = document.createElement('span');
  saved.className = 'side-save';
  saved.setAttribute('role', 'status');
  const fold = document.createElement('button');
  fold.type = 'button';
  fold.className = 'side-fold';
  fold.setAttribute('aria-label', 'Hide the panel');
  fold.title = 'Hide the panel';
  fold.textContent = '×';
  fold.addEventListener('click', () => host.fold());
  head.append(title, count, saved, fold);

  // What is drawn, and where else to look: the box switches, Show on map, the data table.
  const toolsSlot = document.createElement('div');
  toolsSlot.className = 'side-tools';
  const list = document.createElement('ol');
  list.className = 'side-list';
  list.setAttribute('aria-label', 'Observations in this video');
  const empty = document.createElement('p');
  empty.className = 'side-empty';
  empty.textContent = 'No observations in this video match the query.';
  const selectedSlot = document.createElement('section');
  selectedSlot.className = 'side-selected';
  selectedSlot.setAttribute('aria-label', 'Selected annotation');
  // An observation with no box has no box panel: its details are drawn here instead.
  const details = document.createElement('div');
  details.className = 'side-details';
  details.hidden = true;
  selectedSlot.append(details);
  const videoSlot = document.createElement('section');
  videoSlot.className = 'side-video';
  videoSlot.setAttribute('aria-label', 'This video');
  root.append(head, toolsSlot, list, empty, selectedSlot, videoSlot);

  let selectedId = null;
  // The observation at the playhead, lit and kept in view (#415).
  let currentId = null;
  // When the reviewer last scrolled the list themselves: following waits a while after.
  let handScrolledAt = -Infinity;
  const HANDS_OFF_MS = 4000;
  for (const type of ['wheel', 'touchmove', 'keydown']) {
    list.addEventListener(type, () => { handScrolledAt = performance.now(); }, { passive: true });
  }
  // A drag on the list's scroll bar.
  list.addEventListener('pointerdown', (event) => {
    if (event.offsetX > list.clientWidth) handScrolledAt = performance.now();
  });

  function markCurrent({ scroll }) {
    let lit = null;
    for (const item of list.querySelectorAll('.side-item')) {
      const on = Number(item.dataset.id) === currentId;
      item.classList.toggle('current', on);
      if (on) lit = item;
    }
    // Kept in the middle of the list, so what comes next is in view as well; only the list
    // scrolls, never the page, and not while the reviewer is scrolling it themselves.
    if (!lit || !scroll || !list.clientHeight || performance.now() - handScrolledAt < HANDS_OFF_MS) return;
    const top = lit.offsetTop - list.offsetTop;
    if (top < list.scrollTop || top + lit.offsetHeight > list.scrollTop + list.clientHeight) {
      list.scrollTop = top - list.clientHeight / 2 + lit.offsetHeight / 2;
    }
  }

  list.addEventListener('click', (event) => {
    const item = event.target.closest('[data-id]');
    if (item) host.pick(Number(item.dataset.id));
  });

  function markSelected({ scroll }) {
    for (const item of list.querySelectorAll('.side-item')) {
      const on = Number(item.dataset.id) === selectedId;
      item.classList.toggle('selected', on);
      item.setAttribute('aria-current', on ? 'true' : 'false');
      // Brought into view when chosen elsewhere -- on the picture or the timeline.
      if (on && scroll) item.scrollIntoView({ block: 'nearest' });
    }
  }

  saved.dataset.state = 'idle';
  saved.textContent = SAVE_TEXT.idle;

  return {
    /**
     * The list, afresh.
     *
     * @param {Array<{id: number, name: string, ref: string, time: string, colour: string}>} items
     */
    rows(items) {
      count.textContent = items.length ? String(items.length) : '';
      empty.hidden = items.length > 0;
      list.replaceChildren(...items.map((entry) => {
        const item = document.createElement('li');
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'side-item';
        button.dataset.id = entry.id;
        const dot = document.createElement('span');
        // Hollow when the observation has no box on the picture.
        dot.className = `side-dot${entry.boxed === false ? ' unboxed' : ''}`;
        dot.style.setProperty('--colour', entry.colour);
        if (entry.boxed === false) button.title = 'No box: recorded at this moment in the video';
        const name = document.createElement('span');
        name.className = 'side-name';
        name.textContent = entry.name;
        const ref = document.createElement('span');
        ref.className = 'side-ref';
        ref.textContent = entry.ref;
        const time = document.createElement('span');
        time.className = 'side-time';
        time.textContent = entry.time;
        button.append(dot, name, ref, time);
        item.append(button);
        return item;
      }));
      markSelected({ scroll: false });
      markCurrent({ scroll: false });
    },
    /** The observation at the playhead, or null before the first: lit, and scrolled to. */
    current(id) {
      if (id === currentId) return;
      currentId = id;
      markCurrent({ scroll: true });
    },
    /** The selection changed, here or anywhere else on the page. */
    selected(id) {
      if (id === selectedId) return;
      selectedId = id;
      markSelected({ scroll: true });
    },
    /**
     * The details of an observation with no box, or null to clear them.
     *
     * @param {{name: string, colour: string, facts: Array<[string, string]>, note: string}|null} entry
     */
    details(entry) {
      details.hidden = !entry;
      details.replaceChildren();
      if (!entry) return;
      const head = document.createElement('div');
      head.className = 'annotate-head';
      const swatch = document.createElement('span');
      swatch.className = 'swatch';
      swatch.style.background = entry.colour;
      const name = document.createElement('strong');
      name.className = 'panel-name';
      name.textContent = entry.name;
      head.append(swatch, name);
      const facts = document.createElement('dl');
      facts.className = 'panel-facts';
      for (const [term, value] of entry.facts) {
        const dt = document.createElement('dt');
        dt.textContent = term;
        const dd = document.createElement('dd');
        dd.textContent = value;
        facts.append(dt, dd);
      }
      const note = document.createElement('p');
      note.className = 'side-note';
      note.textContent = entry.note;
      details.append(head, facts, note);
    },
    /** @param {'idle'|'saving'|'saved'|'failed'} state */
    save(state) {
      saved.dataset.state = state;
      saved.textContent = SAVE_TEXT[state] || '';
    },
    selectedSlot,
    videoSlot,
    toolsSlot
  };
}
