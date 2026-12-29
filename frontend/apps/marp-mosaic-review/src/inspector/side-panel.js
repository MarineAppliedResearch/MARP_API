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
 * @param {Function} host.showSession - `(id, shown)`: a session ticked or unticked.
 * @param {Function} host.setFilter - `(key, value)`: one filter changed; null or empty removes it.
 * @param {Function} host.kindOn - `(sessionType)`: whether that kind is shown.
 * @param {Function} host.kindSwitch - `(sessionType)`: the kind it switches, or null for none.
 * @param {Function} host.toggleKind - `(sessionType)`: switch that kind on or off.
 * @param {Function} host.clearFilters - Every filter taken away.
 * @param {Function} [host.filtersOpened] - The Filters section opened: time to read its choices.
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
  /* The sessions on this video, each ticked to be shown (#415): two people's work on one line can
     be looked at together or one at a time. Opened by its own button among the tools. */
  const sessionsButton = document.createElement('button');
  sessionsButton.type = 'button';
  sessionsButton.className = 'side-sessions-button';
  sessionsButton.setAttribute('aria-expanded', 'false');
  sessionsButton.textContent = 'Sessions';
  toolsSlot.append(sessionsButton);
  /* The filters the page was opened with, and more for this one line (#415). */
  const filtersButton = document.createElement('button');
  filtersButton.type = 'button';
  filtersButton.className = 'side-filters-button';
  filtersButton.setAttribute('aria-expanded', 'false');
  filtersButton.textContent = 'Filters';
  toolsSlot.append(filtersButton);
  const filtersBox = document.createElement('div');
  filtersBox.className = 'side-filters';
  filtersBox.hidden = true;
  filtersButton.addEventListener('click', () => {
    filtersBox.hidden = !filtersBox.hidden;
    filtersButton.setAttribute('aria-expanded', String(!filtersBox.hidden));
    if (!filtersBox.hidden && host.filtersOpened) host.filtersOpened();
  });
  let filtersNow = {};
  const sessionsBox = document.createElement('div');
  sessionsBox.className = 'side-sessions';
  sessionsBox.hidden = true;
  sessionsButton.addEventListener('click', () => {
    sessionsBox.hidden = !sessionsBox.hidden;
    sessionsButton.setAttribute('aria-expanded', String(!sessionsBox.hidden));
  });
  sessionsBox.addEventListener('change', (event) => {
    const box = event.target.closest('input[data-session]');
    if (box) host.showSession(Number(box.dataset.session), box.checked);
  });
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
  root.append(head, toolsSlot, sessionsBox, filtersBox, list, empty, selectedSlot, videoSlot);

  let selectedId = null;
  // The observation at the playhead, lit and kept in view (#415).
  let currentId = null;
  // Whether the Kind switches were left open: a redraw keeps them as they were.
  let kindsOpen = false;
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
    /**
     * The video's sessions, each a tick box.
     *
     * @param {Array<{id: number, title: string, detail: string, checked: boolean}>} items
     */
    sessions(items) {
      const hidden = items.filter((x) => !x.checked).length;
      sessionsButton.textContent = hidden ? `Sessions (${items.length - hidden} of ${items.length})` : `Sessions (${items.length})`;
      sessionsBox.replaceChildren(...items.map((x) => {
        const label = document.createElement('label');
        label.className = 'side-session';
        const box = document.createElement('input');
        box.type = 'checkbox';
        box.checked = x.checked;
        box.dataset.session = x.id;
        const text = document.createElement('span');
        const title = document.createElement('strong');
        title.textContent = x.title;
        const detail = document.createElement('small');
        detail.textContent = x.detail;
        text.append(title, detail);
        label.append(box, text);
        return label;
      }));
    },
    /**
     * The Filters section: the active filters as chips, each with a cross to take it away, and
     * this line's choices to filter by.
     *
     * @param {Object} view
     * @param {Object} view.filters - The filters in force.
     * @param {Array<{key: string, label: string, text: string}>} view.chips
     * @param {Object|null} view.choices - From `lineChoices`, or null while they load.
     */
    filters({ filters, chips, choices }) {
      filtersNow = filters || {};
      filtersButton.textContent = chips.length ? `Filters (${chips.length})` : 'Filters';
      const chipRow = document.createElement('div');
      chipRow.className = 'side-chips';
      if (!chips.length) {
        const none = document.createElement('p');
        none.className = 'side-note';
        none.textContent = 'No filters: every observation on this line.';
        chipRow.append(none);
      }
      for (const chip of chips) {
        const item = document.createElement('span');
        item.className = 'side-chip';
        const words = document.createElement('span');
        words.textContent = `${chip.label}: ${chip.text}`;
        const drop = document.createElement('button');
        drop.type = 'button';
        drop.setAttribute('aria-label', `Remove the ${chip.label} filter`);
        drop.textContent = '×';
        drop.addEventListener('click', () => host.setFilter(chip.key, null));
        item.append(words, drop);
        chipRow.append(item);
      }
      const parts = [chipRow];
      if (chips.length) {
        const clear = document.createElement('button');
        clear.type = 'button';
        clear.className = 'side-clear';
        clear.textContent = 'Clear all filters';
        clear.addEventListener('click', () => host.clearFilters());
        parts.push(clear);
      }
      if (!choices) {
        const wait = document.createElement('p');
        wait.className = 'side-note';
        wait.textContent = 'Reading this line…';
        parts.push(wait);
      } else {
        /* Kind is three switches, not a filter: ticked is shown, all ticked to begin with, and
           unticking Habitat hides habitat (2026-12-29). A kind with no switch stays shown. */
        const kinds = (options) => {
          if (!options.length) return null;
          const box = document.createElement('details');
          box.className = 'side-filter-group';
          const off = options.filter((option) => !host.kindOn(option.value)).length;
          // Open while any kind is off, and kept open once opened, so switching one back on
          // does not fold the switches away under the pointer.
          box.open = off > 0 || kindsOpen;
          box.addEventListener('toggle', () => { kindsOpen = box.open; });
          const summary = document.createElement('summary');
          summary.textContent = off ? `Kind (${off} hidden)` : 'Kind (all shown)';
          box.append(summary);
          for (const option of options) {
            const label = document.createElement('label');
            const tick = document.createElement('input');
            tick.type = 'checkbox';
            tick.checked = host.kindOn(option.value);
            tick.disabled = !host.kindSwitch(option.value);
            tick.addEventListener('change', () => host.toggleKind(option.value));
            const words = document.createElement('span');
            words.textContent = option.label;
            const n = document.createElement('small');
            n.textContent = String(option.count);
            label.append(tick, words, n);
            box.append(label);
          }
          return box;
        };
        const group = (key, title, options) => {
          if (!options.length) return null;
          const chosen = new Set([].concat(filtersNow[key] || []).map(String));
          const box = document.createElement('details');
          box.className = 'side-filter-group';
          box.open = chosen.size > 0;
          const summary = document.createElement('summary');
          summary.textContent = chosen.size ? `${title} (${chosen.size} chosen)` : `${title} (all)`;
          box.append(summary);
          for (const option of options) {
            const label = document.createElement('label');
            const tick = document.createElement('input');
            tick.type = 'checkbox';
            tick.checked = chosen.has(String(option.value));
            tick.addEventListener('change', () => {
              const next = new Set([].concat(filtersNow[key] || []).map(String));
              if (tick.checked) next.add(String(option.value)); else next.delete(String(option.value));
              host.setFilter(key, [...next].map((v) => (typeof option.value === 'number' ? Number(v) : v)));
            });
            const words = document.createElement('span');
            words.textContent = option.label;
            const n = document.createElement('small');
            n.textContent = String(option.count);
            label.append(tick, words, n);
            box.append(label);
          }
          return box;
        };
        const confidence = document.createElement('div');
        confidence.className = 'side-filter-range';
        const range = filtersNow.confidence || {};
        const input = (which, placeholder) => {
          const field = document.createElement('input');
          field.type = 'number';
          field.min = '0';
          field.max = '1';
          field.step = '0.05';
          field.placeholder = placeholder;
          field.value = range[which] == null ? '' : String(range[which]);
          field.addEventListener('change', () => {
            const value = field.value === '' ? null : Math.min(1, Math.max(0, Number(field.value)));
            host.setFilter('confidence', { ...(filtersNow.confidence || {}), [which]: value });
          });
          return field;
        };
        const title = document.createElement('span');
        title.textContent = 'Model confidence';
        confidence.append(title, input('from', 'from 0'), input('to', 'to 1'));
        parts.push(...[
          group('species', 'Species', choices.species),
          kinds(choices.sessionType),
          group('model', 'Model', choices.model),
          choices.model.length ? confidence : null
        ].filter(Boolean));
      }
      filtersBox.replaceChildren(...parts);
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
     * @param {{name: string, colour: string, fill: Function, note: string}|null} entry - `fill(element)` draws its lines.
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
      const info = document.createElement('div');
      info.className = 'panel-info';
      if (entry.fill) entry.fill(info);
      const note = document.createElement('p');
      note.className = 'side-note';
      note.textContent = entry.note;
      details.append(head, info, note);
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
