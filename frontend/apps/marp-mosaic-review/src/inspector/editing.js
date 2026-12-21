/**
 * Box editing on the video page (#181): the annotation GUI's controls, by mouse and by touch.
 *
 * | GUI | mouse | touch (A10) |
 * | --- | --- | --- |
 * | select | click a box | tap a box |
 * | move | drag its body | drag its body |
 * | resize | drag a corner grip of the selected box | the same |
 * | pin, or take a keyframe away | double click | double tap |
 * | the menu | right click | long press |
 *
 * Releasing a drag saves it, straight away, and a press that moved nothing saves nothing --
 * as the GUI does. A keyframe on the picture is moved and keeps its frame and kind; an
 * in-between box becomes a new middle keyframe at the picture's time. The last save wins.
 *
 * Presses that land on no box are left for the player, so its own controls go on working
 * underneath. So is a second finger: a pinch zooms the picture, and lets go of the first
 * finger's box (marp-video-player#44). The rules are `model/box-edit.js`; this file is the
 * events and the saves.
 */
import { MarpApi } from '../api/index.js';
import {
  hitTest, dragged, toRecord, keyframeShown, menuFor, trackKey,
  DRAG_SLOP, DOUBLE_PRESS_MS, LONG_PRESS_MS, MINIMUM_SIZE
} from '../model/box-edit.js';

/**
 * @param {Object} options
 * @param {HTMLElement} options.stage - Holds the player and the overlay; presses land here.
 * @param {HTMLCanvasElement} options.overlay - The boxes' canvas, for where a press is.
 * @param {HTMLElement} options.menu - The menu's element, filled and placed here.
 * @param {Object} options.host - The page: `drawn()`, `time()`, `frameRate()`, `pause()`,
 *   `redraw()`, `apply(answer)`, `deleteObservation(id)`, `status(text)`.
 */
export function createBoxEditor({ stage, overlay, menu, host }) {
  let enabled = false;

  /* A press on the player's own controls is theirs, whatever box is drawn beneath them (#356):
     every habitat stretch's box is the bottom half of the picture, under the scrub bar, and
     this editor listens first, so it moved the box when the reviewer meant to scrub. */
  const onControls = (target) => Boolean(host.isControls && host.isControls(target));

  /* A habitat stretch's box is the habitat crop, which the reviewer does not place (#359): it
     is selected and its keyframes set like any other, but it is never dragged or resized. */
  const isFixed = (key) => Boolean(key && host.boxFixed && host.boxFixed(Number(key.split('_')[0])));
  let canDeleteObservations = false;

  /* The selected track, by the GUI's key: observation and subset. */
  let selectedKey = null;

  /* The box being dragged, drawn in place of the record until its save has landed. */
  let preview = null;

  /* Draw order: a pressed box comes to the front, as the GUI's does; Send To Back sends one
     behind the rest. Unranked boxes keep the page's own order. */
  const rank = new Map();
  let front = 0;
  let back = 0;

  let gesture = null;
  let lastPress = null;
  let longPress = null;

  /* A press on a box is followed by a `click`, and the player plays or pauses on a click on
     its picture -- so clicking a box started the video, and double-clicking one played it
     instead of pinning a keyframe. Stopping the pointer events is not enough: the click is a
     separate event that still reaches the canvas underneath (2026-10-14, and 2026-10-06
     before it, when this guard was removed as redundant without a test to say otherwise). */
  let swallowClick = false;

  /* A box being drawn on empty picture, for a new observation or to extend the selected one
     (R1, R2), and the one drawn and waiting for the popup's answer. */
  let draft = null;
  let drawn = null;

  /* Picking a box for something other than selecting it -- the observation to merge (R4). */
  let pickHandler = null;

  /* Saves run one at a time, in the order they were made. */
  let saving = Promise.resolve();

  function pointIn(event) {
    const rect = overlay.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }

  function entryFor(key) {
    return host.drawn().rects.find((entry) => entry.key === key) || null;
  }

  function closeMenu() {
    menu.hidden = true;
    menu.replaceChildren();
    // The button just clicked is being removed, and focus would fall to the page body, where
    // the player cannot hear the keyboard: stepping went dead after any menu choice until the
    // picture was clicked again (2026-10-14).
    host.focusPlayer();
  }

  function cancelLongPress() {
    if (longPress) clearTimeout(longPress);
    longPress = null;
  }

  /* Fingers down on the stage. A second one is a pinch, which zooms the picture
     (marp-video-player#44): whatever the first finger started -- moving a box, drawing one --
     is let go, unsaved, and the press is left for the player. */
  const touches = new Set();
  function letGoForPinch() {
    cancelLongPress();
    for (const held of [gesture, draft]) {
      if (held && stage.hasPointerCapture(held.pointerId)) stage.releasePointerCapture(held.pointerId);
    }
    gesture = null;
    draft = null;
    preview = null;
    swallowClick = true;
    host.redraw();
  }

  function select(key) {
    selectedKey = key;
    rank.set(key, ++front);
    if (host.selectionChanged) host.selectionChanged(key);
  }

  function deselect() {
    selectedKey = null;
    if (host.selectionChanged) host.selectionChanged(null);
  }

  /* Queue one save, and fold its answer into what the page holds. */
  function save(work) {
    saving = saving.then(async () => {
      try {
        const answers = await work();
        for (const answer of [].concat(answers || [])) host.apply(answer);
      } catch (error) {
        host.status(`The change was not saved: ${error.message}`);
      } finally {
        preview = null;
        host.redraw();
      }
    });
    return saving;
  }

  /* The box as the record now has it on this picture, and its keyframe here, if any. */
  function boxHere(entry) {
    const t = host.time();
    return { t, keyframe: keyframeShown(entry.box.keyframes, t, host.frameRate()) };
  }

  /* A habitat stretch's box is the habitat crop at its start and end, worked out from its
     times and stored nowhere (#287, A20 and A22), so there is nothing here to move, pin or
     end: changing the stretch is changing its times. */
  function fixed(entry) {
    if (!entry || !(entry.box.keyframes || []).some((keyframe) => keyframe.derived)) return false;
    host.status('A habitat stretch\'s box is the habitat crop at its start and end; it is not edited here.');
    host.redraw();
    return true;
  }

  function addAt(entry, t, box) {
    return MarpApi.addKeyframe({ observationId: entry.box.observation_id, subset: entry.box.subset, t, box });
  }

  /* Releasing a move or a resize: the keyframe on the picture is moved, or an in-between
     box becomes a middle keyframe here. */
  function commitDrag(entry, rect, area) {
    if (fixed(entry)) {
      preview = null;
      return null;
    }
    const box = toRecord(rect, area);
    const { t, keyframe } = boxHere(entry);
    return save(() => (keyframe ? MarpApi.moveKeyframe(keyframe.keyframe_id, box) : addAt(entry, t, box)));
  }

  /* Double click: pin an in-between box, or take a keyframe away. */
  function toggleKeyframe(entry) {
    if (fixed(entry)) return null;
    const { t, keyframe } = boxHere(entry);
    return save(() => (keyframe ? MarpApi.deleteKeyframe(keyframe.keyframe_id) : addAt(entry, t, entry.box)));
  }

  function act(action, entry) {
    host.focusPlayer();
    const { t, keyframe } = boxHere(entry);
    if (['pin', 'end', 'deleteKeyframe'].includes(action) && fixed(entry)) return null;
    if (action === 'pin') return save(() => addAt(entry, t, entry.box));
    if (action === 'end') {
      return save(async () => {
        if (keyframe) return MarpApi.setEndKeyframe(keyframe.keyframe_id);
        // An in-between box set as the end is pinned here first, then made the end.
        const added = await addAt(entry, t, entry.box);
        return [added, await MarpApi.setEndKeyframe(added.changed[0].keyframe_id)];
      });
    }
    if (action === 'deleteKeyframe' && keyframe) return save(() => MarpApi.deleteKeyframe(keyframe.keyframe_id));
    // The page owns this one: it takes seconds -- a real decode of a real frame -- so it has
    // to say so while it runs (2026-10-14).
    if (action === 'picture') return host.usePicture(entry, t);
    if (action === 'back') {
      rank.set(entry.key, --back);
      host.redraw();
    }
    if (action === 'deleteObservation') {
      const { observation_id: id, comname } = entry.box;
      // Deleting is permanent and leaves no trace, so it is asked about; nothing else is.
      if (window.confirm(`Delete observation ${id}${comname ? ` (${comname})` : ''} and every keyframe it has? This cannot be undone.`)) {
        return saving = saving.then(() => host.deleteObservation(id)).catch((error) => {
          host.status(`The observation was not deleted: ${error.message}`);
        });
      }
    }
    return null;
  }

  /* The pointer says what a press would do, as the GUI's does: move over a box, a resize
     arrow over a grip of the selected one. A class on the stage, because the player's own
     layers under it set cursors of their own. */
  const CURSORS = { body: 'cursor-move', tl: 'cursor-nwse', br: 'cursor-nwse', tr: 'cursor-nesw', bl: 'cursor-nesw' };
  function showCursor(part) {
    for (const name of Object.values(CURSORS)) stage.classList.toggle(name, CURSORS[part] === name);
  }

  function openMenu(entry, point) {
    const { t, keyframe } = boxHere(entry);
    const items = menuFor({ ...entry.box, keyframe, t })
      .filter((item) => item.action !== 'deleteObservation' || canDeleteObservations)
      // And whatever the page offers on this box: a cut (#360).
      .concat(host.menuExtras ? host.menuExtras(entry.box.observation_id) : []);
    menu.replaceChildren(...items.map((item) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = item.label;
      if (item.action) button.dataset.action = item.action;
      button.disabled = Boolean(item.disabled);
      button.addEventListener('click', (event) => {
        event.stopPropagation();
        closeMenu();
        if (item.run) item.run();
        else act(item.action, entry);
      });
      return button;
    }));
    menu.hidden = false;
    // Inside whatever holds it -- the player, so it shows in fullscreen too -- however near
    // its edge the press was.
    const hostRect = (menu.offsetParent || stage).getBoundingClientRect();
    const overlayRect = overlay.getBoundingClientRect();
    const x = point.x + overlayRect.left - hostRect.left;
    const y = point.y + overlayRect.top - hostRect.top;
    menu.style.left = `${Math.max(0, Math.min(x, hostRect.width - menu.offsetWidth))}px`;
    menu.style.top = `${Math.max(0, Math.min(y, hostRect.height - menu.offsetHeight))}px`;
  }

  function onPointerDown(event) {
    if (event.pointerType === 'touch') {
      touches.add(event.pointerId);
      if (touches.size > 1) {
        if (gesture || draft) letGoForPinch();
        return;
      }
    }
    if (!enabled) return;
    if (menu.contains(event.target)) return;
    if (!menu.hidden) closeMenu();
    if (onControls(event.target)) {
      swallowClick = false;
      return;
    }
    const point = pointIn(event);
    const hit = hitTest(host.drawn().rects, point, selectedKey);
    // Each press decides whether the click after it is the editor's or the player's, so both
    // clicks of a double-click are covered.
    swallowClick = Boolean(hit);
    if (!hit) {
      // The picture, not a box. A drag on it draws a box (R1); left alone it stays the
      // player's -- a click still plays or pauses -- until it has moved far enough to be one.
      const area = host.drawn().area;
      if (event.button === 0 && host.canDraw && host.canDraw() && host.isPicture(event.target) && area
        && point.x >= area.left && point.x <= area.left + area.width
        && point.y >= area.top && point.y <= area.top + area.height) {
        draft = { pointerId: event.pointerId, start: point, area, rect: null };
      }
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (event.button !== 0) return;

    if (pickHandler) {
      const handler = pickHandler;
      pickHandler = null;
      // Captured like any press on a box, so the click after it is not the player's: picking
      // the observation to merge started the video playing (2026-10-06).
      stage.setPointerCapture(event.pointerId);
      host.pause();
      host.focusPlayer();
      handler(entryFor(hit.key));
      return;
    }

    // Ctrl or Shift picks a second box beside the selected one, for a cut (#360); the
    // selection stays where it is.
    if ((event.ctrlKey || event.metaKey || event.shiftKey) && host.pickSecond) {
      host.pickSecond(Number(hit.key.split('_')[0]));
      host.redraw();
      return;
    }

    host.pause();
    // The press is the editor's, so the browser does not move focus itself -- and without
    // this the player kept whatever focus it had, or lost it to a panel button, and its
    // keyboard stepping went dead until the picture was clicked again (2026-10-14).
    host.focusPlayer();
    select(hit.key);
    const entry = entryFor(hit.key);
    const now = performance.now();
    if (lastPress && lastPress.key === hit.key && now - lastPress.at < DOUBLE_PRESS_MS) {
      lastPress = null;
      gesture = null;
      host.redraw();
      toggleKeyframe(entry);
      return;
    }
    lastPress = { key: hit.key, at: now };
    gesture = {
      pointerId: event.pointerId, key: hit.key, part: hit.part,
      start: point, rect: entry.rect, area: host.drawn().area, moved: false
    };
    stage.setPointerCapture(event.pointerId);
    if (event.pointerType === 'touch') {
      longPress = setTimeout(() => {
        longPress = null;
        gesture = null;
        preview = null;
        openMenu(entry, point);
      }, LONG_PRESS_MS);
    }
    host.redraw();
  }

  function onPointerMove(event) {
    if (draft && event.pointerId === draft.pointerId) {
      const point = pointIn(event);
      if (!draft.rect && Math.hypot(point.x - draft.start.x, point.y - draft.start.y) < DRAG_SLOP) return;
      if (!draft.rect) {
        // A drag now, and the editor's: captured, so the click that ends it is not the player's.
        stage.setPointerCapture(event.pointerId);
        host.pause();
      }
      event.preventDefault();
      event.stopPropagation();
      const { area, start } = draft;
      const x = Math.min(Math.max(point.x, area.left), area.left + area.width);
      const y = Math.min(Math.max(point.y, area.top), area.top + area.height);
      draft.rect = { left: Math.min(start.x, x), top: Math.min(start.y, y), width: Math.abs(x - start.x), height: Math.abs(y - start.y) };
      host.redraw();
      return;
    }
    if (!gesture) {
      if (enabled && event.pointerType === 'mouse') {
        // Over the controls a press is theirs, so no move or resize cursor there either.
        const hit = onControls(event.target) ? null : hitTest(host.drawn().rects, pointIn(event), selectedKey);
        showCursor(hit && !isFixed(hit.key) ? hit.part : null);
      }
      return;
    }
    if (event.pointerId !== gesture.pointerId) return;
    event.preventDefault();
    event.stopPropagation();
    const point = pointIn(event);
    const dx = point.x - gesture.start.x;
    const dy = point.y - gesture.start.y;
    if (!gesture.moved && Math.hypot(dx, dy) < DRAG_SLOP) return;
    gesture.moved = true;
    lastPress = null;
    cancelLongPress();
    if (isFixed(gesture.key)) return;
    preview = { key: gesture.key, part: gesture.part, rect: dragged(gesture.rect, gesture.part, dx, dy, gesture.area) };
    host.redraw();
  }

  function onPointerUp(event) {
    touches.delete(event.pointerId);
    if (draft && event.pointerId === draft.pointerId) {
      const done = draft;
      draft = null;
      if (!done.rect) {
        // A click on the picture: the player's, and the selection is let go.
        if (selectedKey && event.type === 'pointerup') {
          deselect();
          host.redraw();
        }
        return;
      }
      event.stopPropagation();
      if (stage.hasPointerCapture(event.pointerId)) stage.releasePointerCapture(event.pointerId);
      if (event.type === 'pointerup' && done.rect.width >= MINIMUM_SIZE && done.rect.height >= MINIMUM_SIZE) {
        drawn = done.rect;
        host.onDrawn({ rect: done.rect, box: toRecord(done.rect, done.area), selectedKey });
      }
      host.redraw();
      return;
    }
    if (!gesture || event.pointerId !== gesture.pointerId) return;
    event.stopPropagation();
    cancelLongPress();
    const done = gesture;
    gesture = null;
    if (stage.hasPointerCapture(event.pointerId)) stage.releasePointerCapture(event.pointerId);
    if (event.type === 'pointerup' && done.moved && preview) {
      const entry = entryFor(done.key);
      if (entry) {
        commitDrag(entry, preview.rect, done.area);
        return;
      }
    }
    preview = null;
    host.redraw();
  }

  function onContextMenu(event) {
    if (!enabled || onControls(event.target)) return;
    const point = pointIn(event);
    const hit = hitTest(host.drawn().rects, point, selectedKey);
    if (!hit) return;
    event.preventDefault();
    event.stopPropagation();
    cancelLongPress();
    gesture = null;
    select(hit.key);
    host.redraw();
    openMenu(entryFor(hit.key), point);
  }

  stage.addEventListener('pointerdown', onPointerDown, true);
  stage.addEventListener('pointermove', onPointerMove, true);
  stage.addEventListener('pointerup', onPointerUp, true);
  stage.addEventListener('pointercancel', onPointerUp, true);
  stage.addEventListener('contextmenu', onContextMenu, true);
  for (const type of ['click', 'dblclick']) {
    stage.addEventListener(type, (event) => {
      if (!swallowClick || menu.contains(event.target)) return;
      event.preventDefault();
      event.stopPropagation();
    }, true);
  }

  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    if (!menu.hidden) closeMenu();
    if (pickHandler) {
      pickHandler = null;
      host.status('');
    }
  });

  return {
    /* Turned on for a user who may write keyframes; delete only with `observations:write`. */
    enable({ deleteObservations = false } = {}) {
      enabled = true;
      canDeleteObservations = deleteObservations;
      stage.classList.add('editing');
    },
    get enabled() { return enabled; },
    get selectedKey() { return selectedKey; },
    /* The selected box as last drawn, for the panel to act on. */
    selectedEntry() { return selectedKey ? entryFor(selectedKey) : null; },
    select(key) { if (key) select(key); else deselect(); host.redraw(); },
    /* Run one of the menu's actions on a box, from the panel. */
    act(action, entry) { return act(action, entry); },
    /* The next box pressed goes to `handler` rather than being selected; Escape cancels. */
    pick(handler) { pickHandler = handler; },
    /* The box being drawn, or drawn and waiting for its species, to paint; and done with it. */
    draftRect() { return (draft && draft.rect) || drawn; },
    clearDraft() { drawn = null; host.redraw(); },
    /* Queue a save, so it runs after any already made. */
    save(work) { return save(work); },
    /* The part of a box being pressed, so it is drawn in the GUI's state colour from the
       press, not only once it moves. */
    pressFor(key) { return gesture && gesture.key === key ? gesture.part : null; },
    /* The dragged rectangle to draw for a box, in place of the record's, or null. */
    previewFor(key) { return preview && preview.key === key ? preview : null; },
    /* Draw order: lower first. The opened observation sits above unranked boxes. */
    rankOf(key, opened) { return rank.has(key) ? rank.get(key) : (opened ? 0.5 : 0); },
    /* A new video or query: nothing selected, nothing dragged, the menu shut. */
    reset() {
      selectedKey = null;
      draft = null;
      drawn = null;
      pickHandler = null;
      preview = null;
      gesture = null;
      rank.clear();
      closeMenu();
    },
    trackKey
  };
}
