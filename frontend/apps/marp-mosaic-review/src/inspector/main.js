/**
 * The Mosaic's video page (#181): one observation's source video, opened at its moment,
 * with the boxes of every observation in that video the Mosaic's current query matches.
 *
 * The Mosaic opens this page once and then keeps telling it which observation to show and,
 * when the query changes, what the query now is (`ui/video-window.js`), so the player stays
 * loaded: the same video is a seek and a different one is a load, never a cold start.
 *
 * **What is drawn** (Isaac, 2026-10-05): every observation in this video the query matches,
 * across all pages, each from its start keyframe to its end, interpolated between; the
 * opened one highlighted above the rest; the rest in their species colours, the annotation
 * GUI's. The observations come once, from `MarpApi.videoObservations`; their keyframes a
 * window of seconds at a time around the playhead, from `MarpApi.videoKeyframes` -- the
 * busiest video holds 47,736 keyframes, too many to load at once on a phone (A9).
 *
 * **The reviewer signs in to Jellyfin with their own account**, in this page, through the
 * player's own `JellyfinClient`, which keeps the session in the browser. MARP never sees
 * the password: it goes from this form to Jellyfin and nowhere else.
 */
import { videoKey, PLAYER_KEYS } from '../model/old-keys.js';
import { MarpApi } from '../api/index.js';
import { boxesAt, tracksOf, trackTolerance, contentRect, zoomedArea, playbackBlocker, pictureTime, firstSeekTarget, frameTime } from '../model/video-boxes.js';
import {
  windowsAround, windowRange, observationsIn, windowsToDrop, speciesColour, reviewColour, VIDEO_WINDOW, withSession,
  sessionLine, anchorAfter
} from '../model/video-review.js';
import { createInspectorPlayer, applyBudgets } from './player-setup.js';
import { createBoxEditor } from './editing.js';
import { toScreen, trackKey, withEdit, withObservation, keyframeShown, placePanel } from '../model/box-edit.js';
import { openSpeciesPopup, renderPanel } from './annotate-ui.js';
import { labelScale, sharedTabShifts, labelColumns, TAB_ALPHA } from '../model/box-style.js';
import { drawBox, tabWidths, tabRects } from './draw-boxes.js';
import { clockAt, clockLine, positionText, timeText, frameClock, readingParts, partsBody } from '../model/video-clock.js';
import { createHabitatStrip } from './habitat-strip.js';
import { colourOf, cutChoice, cutterAfter, stripLayout, mergesInto, HABITAT_BOX } from '../model/habitat-timeline.js';
import { createSidePanel } from './side-panel.js';
import { createShuttle } from './shuttle-device.js';
import { annotationRows, isWrite, saveState, infoLines } from '../model/video-panel.js';
import { filterChips, lineChoices, withFilter } from '../model/video-filters.js';

/* The video's own lines live in the observation panel (#367), which is out of the document while
   no observation is selected; a lookup by id finds them there too, or Set clock is null. */
let videoLines = null;
const $ = (id) => document.getElementById(id) || (videoLines && videoLines.querySelector(`#${id}`));

/* The most observations one keyframe request names; the API takes up to 2,000. */
const IDS_PER_REQUEST = 1000;

const { player, budgets, quality } = createInspectorPlayer($('player'));

/* The boxes and their menu live inside the player's own element, just above its picture
   and below its controls, so they go fullscreen with it. Beside it, they were left behind
   when the player's fullscreen button enlarged only the player (2026-10-06). */
const playerRoot = $('player').querySelector('.marp-player') || $('player');
const pictureCanvas = playerRoot.querySelector('.marp-canvas');
if (pictureCanvas) pictureCanvas.insertAdjacentElement('afterend', $('boxes'));
else playerRoot.appendChild($('boxes'));
// The habitat list over the picture (#358) goes with the boxes, fullscreen included.
$('boxes').insertAdjacentElement('afterend', $('habitatNow'));
/* The habitat timeline sits directly above the scrub bar, inside the player's controls, as the
   GUI has it (#362): lined up with the scrub bar, and fullscreen with the player. */
const scrubTrack = playerRoot.querySelector('.marp-scrub-track');
if (scrubTrack) scrubTrack.insertAdjacentElement('beforebegin', $('habitatStrip'));
/* No band above the video (Isaac, #367: it "makes it so we can't use as much of the window"):
   the frame's clock time sits after the play time in the player's controls, and the video's own
   lines -- its file, when it was recorded, Set clock -- at the foot of the observation panel. */
const playTime = playerRoot.querySelector('.marp-time');
if (playTime) playTime.insertAdjacentElement('afterend', $('clockNow'));
// And which session this is, after it (#372).
// The frame number beside the clock (Isaac, 2026-12-30), then which session this is (#372).
const frameNow = document.createElement('span');
frameNow.id = 'frameNow';
frameNow.className = 'inspect-clock-now';
frameNow.title = 'The frame on screen, counted from the start of the video';
if (playTime) $('clockNow').insertAdjacentElement('afterend', frameNow);
if (playTime) frameNow.insertAdjacentElement('afterend', $('sessionNow'));
/* The video's name and "Open on the Jellyfin server" at the top of the player's settings menu
   (Isaac, 2026-12-30). Filled in when a video is shown. */
const videoAbout = document.createElement('div');
videoAbout.className = 'marp-video-about';
const settingsMenu = playerRoot.querySelector('.marp-settings-menu');
if (settingsMenu) settingsMenu.prepend(videoAbout);
function sayVideo(video, web) {
  const name = document.createElement('div');
  name.className = 'marp-video-name';
  name.textContent = video.video_source || '';
  name.title = 'The video file';
  const out = [name];
  if (web && video.jellyfin_item_id) {
    const open = document.createElement('a');
    open.className = 'marp-video-open';
    open.href = `${web}/web/#/details?id=${encodeURIComponent(video.jellyfin_item_id)}`;
    open.target = 'marp-jellyfin';
    open.rel = 'noopener';
    open.textContent = 'Open on the Jellyfin server';
    open.title = 'This video on the Jellyfin server, in a new tab';
    out.push(open);
  }
  videoAbout.replaceChildren(...out);
}
/* The side panel's menu button, after the session (#415). Which kinds of box are drawn, Show on
   map, the data table and the ShuttleXpress set-up live in the side panel, leaving the controls
   to the video; they are moved there once the panel is built. */
if (playTime) $('sessionNow').insertAdjacentElement('afterend', $('panelToggle'));
const videoInfo = document.createElement('section');
videoInfo.className = 'panel-video';
videoInfo.append($('inspectDetail'), $('clockState'), $('setClock'), $('clockForm'));
videoLines = videoInfo;
playerRoot.appendChild($('boxMenu'));
// The add popup and the observation panel go fullscreen with the player too.
playerRoot.appendChild($('addPopup'));
playerRoot.appendChild($('obsPanel'));
playerRoot.appendChild($('shuttleDialog'));
/* Typing is not the player's; everything else still is.
   These panels sit inside the player's element, so a species name typed into the search used
   to reach its keyboard shortcuts and change the playback speed (2026-10-06). Stopping every
   key was too much: with focus on a panel button the arrow keys stopped stepping the video
   until the reviewer clicked the picture again (2026-10-14). So only keys aimed at something
   being typed into are held back. */
const typingIn = (target) => Boolean(target && (target.matches('input, textarea, select') || target.isContentEditable));

/* Give the keyboard back to the player, which is the element listening for its shortcuts.
   Called whenever one of our own surfaces takes focus and then goes away -- not while the
   reviewer is typing, which is theirs. */
function returnKeyboard() {
  if (!typingIn(document.activeElement)) playerRoot.focus({ preventScroll: true });
}
for (const id of ['addPopup', 'obsPanel', 'boxMenu', 'shuttleDialog', 'sidePanel']) {
  for (const type of ['keydown', 'keyup', 'keypress']) {
    $(id).addEventListener(type, (event) => { if (typingIn(event.target)) event.stopPropagation(); });
  }
}

/* What the reviewer may do beyond moving boxes: add, rename, count, merge (observations:write). */
let canAnnotate = false;
let canDelete = false;
/* Reviewing needs the Mosaic's own permission, not the box editor's (#337). */
let canReview = false;
/* True while a review decision is on its way, so a second click cannot race it. */
let reviewing = false;

/* A box drawn and not yet given a species: painted in the GUI's drawing colour, DeepPink. */
const DRAWING = '#ff1493';

/* What is on screen: the opened observation, the query, its video, and the observations
   the query matches in it. */
let showing = null;

/* Keyframe windows held, by window index, and those being fetched. A new video or a new
   query starts a new generation, and a window fetched for an older one is thrown away. */
const held = new Map();
const pending = new Set();
let generation = 0;

/* The held keyframes, as the observations boxesAt draws: rebuilt when a window arrives or
   goes, not on every frame. */
let drawable = [];

/* The engine the frame loop is attached to, so a replaced engine is re-attached. */
let watchedEngine = null;

/* The newest request, so a slow load never overwrites a later click. */
let latest = 0;

/* The last observation asked for, so a changed query is followed even when its video
   could not be shown -- the new question may be answerable where the old one was not. */
let lastRequest = null;

/* When the picture on screen was taken, so a resize redraws the boxes for it. */
let shownAt = null;

/* An annotation chosen from the side panel or a ShuttleXpress button (#415): selected once its
   box is drawn at its start, which may be after the keyframes there arrive. */
let pendingPick = null;

/* The moment to step onto once the first seek -- a frame short of it -- has painted. */
let thenTo = null;

/* What was last drawn, in draw order, and the picture's area: what a press is tested
   against. */
let drawnNow = { rects: [], area: null, scale: null };

/* How long the last frame's boxes took to draw, for the console (`MARP_VIDEO.drawMs`). */
let drawMs = 0;

/* A message fades after a few seconds: an error used to stay over the video until something
   else replaced it (Isaac, 2026-11-23). `stay` keeps one up that says work is in progress,
   which the page clears itself when the work is done. */
const STATUS_SHOWN_MS = 4000;

/* Just above the player's controls, wherever their top is: a fixed distance from the bottom put
   it over the habitat timeline, which sits in the controls and is as tall as its lanes
   (Isaac, 2026-11-23). */
function placeStatus(line) {
  const bar = playerRoot && playerRoot.querySelector('.marp-controls-bar');
  const host = line.offsetParent;
  if (!bar || !host) return;
  const above = host.getBoundingClientRect().bottom - bar.getBoundingClientRect().top;
  if (above > 0) line.style.bottom = `${Math.round(above + 8)}px`;
}
let statusTimer = null;
function status(text, { stay = false } = {}) {
  const line = $('inspectStatus');
  clearTimeout(statusTimer);
  line.classList.remove('fading');
  line.textContent = text || '';
  if (text) placeStatus(line);
  if (!text || stay) return;
  statusTimer = setTimeout(() => {
    line.classList.add('fading');
    statusTimer = setTimeout(() => {
      line.textContent = '';
      line.classList.remove('fading');
    }, 400);
  }, STATUS_SHOWN_MS);
}

/* The overlay canvas sized and placed exactly over the picture's element.

   Its backing store is reallocated only when the picture's size changes. It used to be
   resized on every frame, which reallocates and clears a full-screen bitmap twenty-five
   times a second on the page's one thread -- the same thread the player renders on. */
function fitOverlay(overlay, element) {
  const host = overlay.offsetParent || playerRoot;
  const frame = host.getBoundingClientRect();
  // The picture's area, not the canvas: zoomed in, the canvas is scaled past its area and
  // the overlay would grow with it (marp-video-player#44). The area is what is on screen.
  const rect = (element.closest('.marp-viewport') || element).getBoundingClientRect();
  const ratio = window.devicePixelRatio || 1;
  const width = Math.round(rect.width * ratio);
  const height = Math.round(rect.height * ratio);
  const context = overlay.getContext('2d');
  if (overlay.width !== width || overlay.height !== height) {
    overlay.width = width;
    overlay.height = height;
  }
  overlay.style.left = `${rect.left - frame.left}px`;
  overlay.style.top = `${rect.top - frame.top}px`;
  overlay.style.width = `${rect.width}px`;
  overlay.style.height = `${rect.height}px`;
  context.setTransform(ratio, 0, 0, ratio, 0, 0);
  context.clearRect(0, 0, rect.width, rect.height);
  return { context, width: rect.width, height: rect.height };
}

/* Draw every box at time `t` over a picture of the given intrinsic size, in the annotation
   GUI's style (`model/box-style.js`), lowest first: the others, then the one the page was
   opened from, then a box the reviewer has pressed. The halo marks the selected one. */
function drawBoxes(overlay, element, pictureWidth, pictureHeight, t) {
  const started = performance.now();
  const { context, width, height } = fitOverlay(overlay, element);
  drawnNow = { rects: [], area: null, scale: null };
  if (!showing) return;
  const whole = contentRect(width, height, pictureWidth, pictureHeight);
  // Labels and lines keep the size they have on the whole picture; positions follow the zoom.
  const scale = labelScale(whole.height);
  const area = zoomedArea(whole, typeof player.getZoom === 'function' ? player.getZoom() : null, width, height);
  showHabitatsNow(overlay, area, scale, t);
  const rate = showing.video.frame_rate || 25;
  const entries = boxesAt(drawable, t, trackTolerance(rate)).filter((box) => kindShown(box.observation_id)).map((box) => {
    const key = trackKey(box);
    const opened = box.observation_id === showing.observationId;
    const preview = editor.previewFor(key);
    // A habitat stretch is always in the habitat crop, whatever box it was saved with (#375).
    const shape = inHabitatSession(box.observation_id) ? { ...box, ...HABITAT_BOX } : box;
    return { key, box, opened, rect: preview ? preview.rect : toScreen(shape, area) };
  }).sort((a, b) => editor.rankOf(a.key, a.opened) - editor.rankOf(b.key, b.opened));

  // The one the page was opened from starts selected, so the halo is on it before anything is
  // clicked -- and then it follows whatever is clicked instead.
  if (showing.selectOpened && !editor.selectedKey) {
    const own = entries.find((entry) => entry.opened);
    if (own) {
      showing.selectOpened = false;
      editor.select(own.key);
      return;
    }
  }

  if (pendingPick != null) {
    const picked = entries.find((entry) => entry.box.observation_id === pendingPick);
    if (picked) {
      pendingPick = null;
      if (editor.enabled && picked.key !== editor.selectedKey) {
        editor.select(picked.key);
        return;
      }
    }
  }

  // Boxes drawn in one place -- habitat stretches all share the habitat crop -- lay their
  // labels side by side, so each one can be read (#352); a habitat label in its own column.
  const shifts = sharedTabShifts(entries.map((entry) => ({
    id: entry.box.observation_id, name: entry.box.comname, rect: entry.rect, widths: tabWidths(context, entry, scale)
  })), scale, habitatSlots(context, area, scale));
  entries.forEach((entry, index) => {
    // Where its labels are, so a click on one selects this box rather than the one on top.
    entry.tabs = tabRects(context, entry, scale, shifts[index]);
    const keyframe = keyframeShown(entry.box.keyframes, t, rate);
    drawBox(context, entry, {
      colour: boxColour(entry.box.observation_id, entry.box.comname),
      type: keyframe ? keyframe.type : 'interpolated',
      selected: entry.key === editor.selectedKey,
      // No corner grips on a box that is not resized (#359).
      fixed: inHabitatSession(entry.box.observation_id),
      second: entry.box.observation_id === secondId,
      pressed: editor.pressFor(entry.key),
      scale,
      shift: shifts[index]
    });
  });
  const draft = editor.draftRect();
  if (draft) {
    context.save();
    context.strokeStyle = DRAWING;
    context.lineWidth = 3.5 * scale;
    context.setLineDash([6 * scale, 4 * scale]);
    context.strokeRect(draft.left, draft.top, draft.width, draft.height);
    context.restore();
  }
  drawnNow = { rects: entries, area, scale };
  drawMs = performance.now() - started;
}

function redraw() {
  if (!showing || !player.engine) return;
  const t = shownAt ?? player.engine.currentTime;
  const canvas = $('player').querySelector('.marp-canvas');
  if (canvas) drawBoxes($('boxes'), canvas, canvas.width, canvas.height, t);
  strip.playhead(t);
  followList(t);
  sayFrameClock(t);
}

/* This frame's clock time, beside when the recording started (#351): every frame the video
   shows, not only on a redraw -- it stood still through playback (#367). */
function sayFrameClock(t) {
  const now = clockAt(clock, t);
  // The time in the controls, the day on hover: the readout is beside the play time now (#367).
  // To the second and then the frame, as the clock burned into the picture reads (walkthrough, 2026-12-30).
  const at = now ? frameClock(clock, t, videoRate()) : null;
  $('clockNow').textContent = now ? `${at ? at.time : now.slice(11, 19)} UTC` : '';
  $('clockNow').title = now ? `This frame: ${at ? `${at.day} ${at.time}, frame ${at.frame}` : now}` : '';
  const frame = frameAt(t);
  frameNow.textContent = frame == null ? '' : `frame ${frame}`;
  sayDiveSecond(t);
}

/* ---------------------------------------------------------------- the Dive map (#393) */

/* Opened from the Dive map, this page is its video window, as the cleaning video is the cleaning
   map's: it tells the map and the dive's data table which second is on screen, by the video's
   clock, and goes to a second either of them sends -- a record clicked, a row's View. */
let diveSync = null;
const diveChannel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('marp-dive-map') : null;
const diveMe = Math.random().toString(36).slice(2);
let diveSecondSent = null;
let diveFrameSentAt = 0;
/* The second on screen, by the video's clock, or null without one. */
function diveSecondAt(t) {
  if (!clock || !clock.recorded_start || !Number.isFinite(t)) return null;
  return Math.floor((Date.parse(clock.recorded_start) + t * 1000) / 1000) - 946684800;
}
/* "Data table": the dive's seconds in their own window, at the second on screen (#415) -- the
   window the Dive map's own Data table links use, so an open one is reused. */
$('toTable').addEventListener('click', () => {
  if (!diveSync) return;
  const second = player.engine ? diveSecondAt(shownAt ?? player.engine.currentTime) : null;
  window.open(`/apps/dashboard/dive-map-table.html?dive=${diveSync.diveId}${Number.isInteger(second) ? `&second=${second}` : ''}`, 'marp-dive-table');
});
/* "Show on map": the map centres on the second on screen, the table lights it; the video stays. */
$('toMap').addEventListener('click', () => {
  const second = player.engine ? diveSecondAt(shownAt ?? player.engine.currentTime) : null;
  if (!diveSync || !diveChannel || second === null) { status('This video has no clock, so there is no second to show on the map.'); return; }
  diveChannel.postMessage({ type: 'focus', diveId: diveSync.diveId, second, frame: player.engine ? frameAt(shownAt ?? player.engine.currentTime) : null, from: diveMe });
  diveChannel.postMessage({ type: 'mark', diveId: diveSync.diveId, seconds: [second], from: diveMe });
});
/* Which frame of its second this one is (Isaac, 2026-12-30): 0 up to the frame rate, as a
   timecode's last field counts -- of the clock's second when the video has a clock, else of the
   video's own. */
// To the nearest frame, as the burned-in clock counts them from 0 (walkthrough, 2026-12-30).
const videoRate = () => (showing && showing.video ? Number(showing.video.frame_rate) : NaN);
function frameAt(t) {
  const at = frameClock(clock, t, videoRate());
  return at ? at.frame : null;
}
function sayDiveSecond(t) {
  $('toMap').hidden = !diveSync;
  $('toTable').hidden = !diveSync;
  if (!diveSync || !diveChannel || !clock || !clock.recorded_start || !Number.isFinite(t)) return;
  const second = Math.floor((Date.parse(clock.recorded_start) + t * 1000) / 1000) - 946684800;
  // Each frame of the second, so the map's label counts with the video -- at most ten a second.
  const frame = frameAt(t);
  const key = `${second}:${frame}`;
  if (key === diveSecondSent || (second === Number(String(diveSecondSent).split(':')[0]) && performance.now() - diveFrameSentAt < 100)) return;
  diveSecondSent = key;
  diveFrameSentAt = performance.now();
  diveChannel.postMessage({ type: 'playhead', diveId: diveSync.diveId, second, frame, from: diveMe });
}
/* The recording running at a second of the dive, found by its clock, opened there. */
async function goToSecond(diveId, second, filters) {
  status('Finding the video…', { stay: true });
  let found;
  try {
    const r = await fetch(`/api/v2/positional/dives/${diveId}/video?second=${second}`, { credentials: 'same-origin' });
    found = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(found?.error?.message || `The server answered ${r.status}.`);
  } catch (error) { status(`The video could not be looked up: ${error.message}`); return; }
  if (!found.videos?.length) { status(found.message || 'No recording covers that second.'); return; }
  // Stay on the recording open when it covers the second too: a seek, not a reload.
  const here = showing && found.videos.find((v) => v.videoSource === showing.video.video_source);
  const v = here || found.videos[0];
  // The sessions Start work handed over stay with it, so the species picker and the data screen
  // keep working when the Dive map moves the video (#418).
  await show({ type: 'show', videoSource: v.videoSource, moment: v.momentS, filters: filters ?? showing?.filters ?? lastRequest?.filters ?? {}, sync: { diveId }, sessionIds: showing?.sessionIds ?? lastRequest?.sessionIds, showIds: showing?.showIds ?? lastRequest?.showIds });
}
diveChannel?.addEventListener('message', (event) => {
  const m = event.data;
  if (!m || !diveSync || m.from === diveMe) return;
  // Sent to this window by name: another dive is a new video, a record is opened as one.
  if (m.type === 'video') {
    if (m.observationId) show({ type: 'show', observationId: m.observationId, filters: m.filters ?? showing?.filters ?? {}, sync: { diveId: m.diveId }, sessionIds: showing?.sessionIds ?? lastRequest?.sessionIds, showIds: showing?.showIds ?? lastRequest?.showIds });
    else goToSecond(m.diveId, m.second, m.filters);
  }
  if (m.type === 'select' && m.diveId === diveSync.diveId && m.seconds?.length) goToSecond(m.diveId, Math.min(...m.seconds));
  // A map just opened or refreshed asks where the video is: say it again, even if it has not moved.
  if (m.type === 'where' && player.engine) { diveSecondSent = null; sayDiveSecond(shownAt ?? player.engine.currentTime); }
});

/* ---------------------------------------------------------------- the old keys (#418) */

/* Run one of the old program's video keys: from this window, or passed from the species picker
   or the data screen, so the keys work whichever window has the focus, as they did. */
function runVideoKey(key) {
  const k = videoKey(key);
  if (!k || !player.engine) return false;
  if (k.action === 'rate') { setRate(k.rate); player.engine.play(); }
  else if (k.action === 'pause') player.engine.pause();
  else if (k.action === 'play') player.engine.play();
  else if (k.action === 'playPause') { if (player.engine.paused) player.engine.play(); else player.engine.pause(); }
  else if (k.action === 'slower' || k.action === 'faster') { if (typeof player.stepPlaybackRate === 'function') player.stepPlaybackRate(k.action === 'faster' ? 1 : -1); }
  else if (k.action === 'step') stepFrames(k.frames);
  return true;
}
/* Here: the keys the player does not already own, whatever has the focus, unless typing. */
let typedThere = '';
window.addEventListener('keydown', (event) => {
  if (event.defaultPrevented || typingIn(event.target) || event.ctrlKey || event.metaKey || event.altKey) return;
  // The record keys go to the species picker, for the last record made (walkthrough, 2026-12-30).
  const k = showing && showing.sessionIds && window.AnnotateWindows ? window.AnnotateWindows.recordKey(event, typedThere) : null;
  if (k === '?') { event.preventDefault(); window.AnnotateWindows.showKeys(); return; }
  if (k) { event.preventDefault(); workChannel?.postMessage({ type: 'recordKey', key: k }); return; }
  if (PLAYER_KEYS.includes(event.key.length === 1 ? event.key.toLowerCase() : event.key)) return;
  if (runVideoKey(event.key)) event.preventDefault();
});

/* ---------------------------------------------------------------- the species picker (#418) */

/* The species picker records through this window, because this is the window that knows the
   moment: a tap there asks for a record of a species in a session, this window takes the frame on
   screen and makes it, and says what it made. It also says where the video is twice a second, so
   the picker can show the time it will record at. Only sessions this video lists are answered. */
const WORK_CHANNEL = 'marp-work';
const workChannel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel(WORK_CHANNEL) : null;
const workMoment = () => shownAt ?? (player.engine ? player.engine.currentTime : null);
const workListed = (sessionId) => Boolean(showing && showing.sessions.some((x) => x.session_id === sessionId));
function sayWhere() {
  if (!workChannel || !showing || !showing.sessionIds) return;
  const t = workMoment();
  workChannel.postMessage({
    type: 'time', t, clock: t == null ? null : clockAt(clock, t), video: showing.video.video_source,
    sessions: showing.sessions.map((x) => x.session_id), paused: player.engine ? player.engine.paused : true,
    length: player.engine && Number.isFinite(player.engine.duration) ? player.engine.duration : null
  });
}
setInterval(sayWhere, 500);

/* Where this window is, kept on the person's account while it is a Start work window, so the next
   start opens it in the same place and size (#418). Read twice a second, saved once it settles. */
let placeSeen = '';
let placeSaved = '';
setInterval(() => {
  if (!showing || !showing.sessionIds) return;
  const place = window.AnnotateWindows ? window.AnnotateWindows.placeNow() : { left: window.screenX, top: window.screenY, width: window.innerWidth, height: window.innerHeight };
  const key = JSON.stringify(place);
  if (key === placeSeen && key !== placeSaved) { placeSaved = key; MarpApi.savePreference('annotate.window.video', place).catch(() => {}); window.AnnotateWindows?.tellPlace('video', place); }
  placeSeen = key;
}, 1500);
workChannel?.addEventListener('message', async (event) => {
  const m = event.data;
  if (!m || !showing) return;
  if (m.type === 'hello') { sayWhere(); return; }
  if (m.type === 'typed') { typedThere = m.typed || ''; return; }
  if (m.type === 'key' && showing.sessionIds) { runVideoKey(m.key); return; }
  if (m.type === 'changed') { rereadRows(); return; }
  // The data screen's TC and ETC buttons (#418): to a moment, in this recording or another one
  // of the same sessions, paused there as the old GoTo did.
  if (m.type === 'seek' && Number.isFinite(m.t) && showing.sessionIds) {
    if (m.videoSource && m.videoSource !== showing.video.video_source) {
      show({ type: 'show', videoSource: m.videoSource, moment: m.t, sessionIds: showing.sessionIds, showIds: showing.showIds, filters: showing.filters, sync: diveSync ? { diveId: diveSync.diveId } : undefined });
    } else if (player.engine) {
      player.engine.pause();
      player.engine.currentTime = Math.max(0, m.t);
    }
    return;
  }
  // The 60 second substrate's Next minute (#418): exactly a minute on, paused, as the old one did.
  if (m.type === 'jump' && Number.isFinite(m.by) && showing.sessionIds && player.engine) {
    player.engine.pause();
    const end = Number.isFinite(player.engine.duration) ? player.engine.duration : Infinity;
    player.engine.currentTime = Math.max(0, Math.min(end, workMoment() + m.by));
    return;
  }
  const reply = (fields) => workChannel.postMessage({ id: m.id, ...fields });
  // An explicit moment is the stops-and-pulls import's: rows placed by their time, not the screen's.
  const given = Number.isFinite(m.t) && m.t >= 0 ? m.t : null;
  if (m.type === 'record' && workListed(m.sessionId)) {
    const t = given ?? workMoment();
    if (t == null) { reply({ type: 'failed', message: 'The video has not started yet.' }); return; }
    // Said before MARP is asked (biologists' walkthrough, 2026-12-30: a tap showed late): the data
    // screen and the map show it at once, and swap in the record when MARP has made it.
    if (!m.quiet) workChannel.postMessage({ type: 'recording', id: m.id, sessionId: m.sessionId, speciesId: m.speciesId, comname: m.comname || null, t, clock: clockAt(clock, t), videoSource: showing.video.video_source });
    // A 60 second record keeps a picture of the video as it is now (walkthrough, 2026-12-30),
    // taken before anything can move it and kept once the record is made.
    const sixty = showing.sessions.find((x) => x.session_id === m.sessionId)?.type === 'Substrate60Second';
    const shot = sixty && given == null ? screenshot() : null;
    try {
      const answer = await MarpApi.createObservation({ videoSource: showing.video.video_source, sessionId: m.sessionId, speciesId: m.speciesId, t, box: null });
      if (shot) keepScreenshot(answer.observation.observation_id, shot, t);
      reply({ type: 'recorded', observation: answer.observation, t, clock: clockAt(clock, t) });
      status(`Recorded ${answer.observation.comname || 'an observation'}, obs ID ${answer.observation.obs_id}.`);
      if (!m.quiet) await rereadRows();
    } catch (error) {
      reply({ type: 'failed', message: error.message });
    }
  }
  if (m.type === 'end' && Number.isInteger(m.observationId)) {
    const t = given ?? workMoment();
    if (t == null) { reply({ type: 'failed', message: 'The video has not started yet.' }); return; }
    try {
      reply({ type: 'ended', ...(await MarpApi.setEnd(m.observationId, t)) });
      if (!m.quiet) await rereadRows();
    } catch (error) {
      reply({ type: 'failed', message: error.message });
    }
  }
});

/* The video alone, at its own size, as a JPEG: none of the player, the boxes or the guide. */
function screenshot() {
  const canvas = playerRoot.querySelector('.marp-canvas');
  if (!canvas || !canvas.width) return Promise.resolve(null);
  return new Promise((resolve) => { try { canvas.toBlob((blob) => resolve(blob), 'image/jpeg', 0.92); } catch { resolve(null); } });
}
/* Kept with its record in MARP's stored files; said if it could not be. */
async function keepScreenshot(observationId, shot, t) {
  const blob = await shot;
  if (!blob) { status('The screenshot could not be taken from the video.'); return; }
  try {
    const r = await fetch(`/api/v2/observations/${observationId}/screenshot?at=${encodeURIComponent(t)}`, { method: 'PUT', credentials: 'same-origin', headers: { 'Content-Type': 'image/jpeg' }, body: blob });
    if (!r.ok) throw new Error((await r.json().catch(() => null))?.error?.message || `the server answered ${r.status}`);
    workChannel?.postMessage({ type: 'screenshot', observationId });
  } catch (error) {
    status(`The screenshot was not kept: ${error.message}`);
  }
}

/* The held windows' keyframes, gathered per observation. A keyframe held by two windows
   -- a neighbour either side of one is inside the next -- is drawn once. */
function rebuildDrawable() {
  const byObservation = new Map();
  for (const keyframes of held.values()) {
    for (const keyframe of keyframes) {
      if (!byObservation.has(keyframe.observation_id)) byObservation.set(keyframe.observation_id, new Map());
      // A habitat stretch's two are worked out, not stored, and have no id (#287).
      const key = keyframe.keyframe_id ?? `${keyframe.subset}:${keyframe.type}:${keyframe.t}`;
      byObservation.get(keyframe.observation_id).set(key, keyframe);
    }
  }
  drawable = [...byObservation].map(([id, keyframes]) => {
    const row = showing && showing.rows.get(id);
    return {
      observation_id: id,
      obs_id: row ? row.obs_id : null,
      comname: row ? row.comname : null,
      // Sorted here, once, rather than on every frame.
      tracks: tracksOf([...keyframes.values()])
    };
  });
}

/* Hold the windows around `t`, fetching the missing ones and letting go of the rest. */
function followPlayhead(t) {
  if (!showing || !Number.isFinite(t)) return;
  const wanted = windowsAround(t);
  const dropped = windowsToDrop(held.keys(), wanted);
  for (const index of dropped) held.delete(index);
  if (dropped.length) rebuildDrawable();
  for (const index of wanted) {
    if (!held.has(index) && !pending.has(index)) loadWindow(index, generation);
  }
}

async function loadWindow(index, mine) {
  const range = windowRange(index);
  const ids = observationsIn(showing.observations, range);
  pending.add(index);
  try {
    const keyframes = [];
    for (let at = 0; at < ids.length; at += IDS_PER_REQUEST) {
      const answer = await MarpApi.videoKeyframes({
        observationIds: ids.slice(at, at + IDS_PER_REQUEST), from: range.from, to: range.to
      });
      keyframes.push(...answer.keyframes);
    }
    if (mine !== generation) return;
    held.set(index, keyframes);
    rebuildDrawable();
    redraw();
  } catch (error) {
    if (mine === generation) status(`Boxes could not be loaded: ${error.message}`);
  } finally {
    pending.delete(index);
  }
}

/* A new video or a new query: everything held is for the old one. */
function forgetKeyframes() {
  generation += 1;
  held.clear();
  pending.clear();
  drawable = [];
}

/* Follow the engine frame by frame: redraw the boxes for when the picture was really
   taken, keep the keyframe windows around it, and clear the status at the moment. */
function watch(engine) {
  if (!engine || engine === watchedEngine) return;
  watchedEngine = engine;
  const canvas = $('player').querySelector('.marp-canvas');
  const onFrame = (_now, metadata) => {
    if (engine !== watchedEngine) return;
    shownAt = pictureTime(metadata);
    if (thenTo && Math.abs(metadata.mediaTime - thenTo.from) < 0.1) {
      const to = thenTo.to;
      thenTo = null;
      engine.currentTime = to;
    }
    followPlayhead(shownAt);
    strip.playhead(shownAt);
    followList(shownAt);
    sayFrameClock(shownAt);
    drawBoxes($('boxes'), canvas, canvas.width, canvas.height, shownAt);
    if (showing && Math.abs(shownAt - showing.moment) < 0.25) status('');
    engine.requestVideoFrameCallback(onFrame);
  };
  engine.requestVideoFrameCallback(onFrame);
}

/* What a read is opened on: an observation, or a recording at a moment (the Dive map, #393). */
function targetOf(x) {
  if (x.observationId != null) return { observationId: x.observationId };
  return { videoSource: x.videoSource ?? x.video?.video_source, moment: x.moment ?? 0, sessionIds: x.sessionIds };
}

/* The observations the query matches in the opened one's video. */
async function readObservations(target, filters) {
  const answer = await MarpApi.videoObservations({ ...targetOf(target), filters });
  // On a habitat video, the whole session as well: the boxes and the timeline agree (A7).
  answer.observations = withSession(answer.observations, answer.habitat);
  return {
    answer,
    rows: new Map(answer.observations.map((row) => [row.observation_id, row]))
  };
}

async function show(request) {
  const mine = ++latest;
  lastRequest = request;
  // One of a session's windows: closing it closes the others, and theirs closes this (#418).
  if (request.sessionIds) window.AnnotateWindows?.closeTogether(request.sessionIds, 'video');
  status('Finding the video…', { stay: true });

  let read;
  try {
    read = await readObservations(request, request.filters || {});
  } catch (error) {
    status(`The video could not be looked up: ${error.message}`);
    return;
  }
  if (mine !== latest) return;

  const { answer, rows } = read;
  const { video } = answer;
  strip.set(answer.habitat);
  if (request.sync?.diveId) diveSync = { diveId: Number(request.sync.diveId) };
  const comname = rows.has(request.observationId) ? rows.get(request.observationId).comname : null;
  $('inspectTitle').textContent = request.observationId == null
    ? (video.video_source || 'Video')
    : `${comname || 'Observation'} · ${request.observationId}`;
  openedTitle = $('inspectTitle').textContent;
  $('inspectDetail').textContent = video.video_source || '';
  sayVideo(video, answer.jellyfin_web);
  showClock(video.video_source, mine);

  if (!video.jellyfin_item_id) {
    status(video.unresolved_reason || 'This observation was not found.');
    return;
  }

  // Jellyfin through MARP's own address, so a secure page can reach it (#181).
  const server = answer.jellyfin_server ? new URL(answer.jellyfin_server, window.location.origin).href : null;
  forgetKeyframes();
  editor.reset();
  // Nothing is laid over the player while it loads or seeks: its own spinner and controls
  // are what the reviewer should see.
  showing = {
    observationId: request.observationId ?? null,
    filters: request.filters || {},
    video,
    observations: answer.observations,
    rows,
    // Observations with no box (#415): listed and marked on the timeline, never drawn.
    unboxed: new Map((answer.unboxed || []).map((u) => [u.observation_id, u])),
    // The session the habitat timeline shows, which its tick box hides with its lanes.
    habitatSession: answer.habitat ? answer.habitat.session_id : null,
    // A picture of a dataset opens at its own frame (#271), to fix the box there.
    moment: Number.isInteger(request.frame) && video.frame_rate ? request.frame / video.frame_rate : answer.opened.moment_s,
    selectOpened: request.observationId != null,
    sessions: answer.sessions || [],
    openedSession: answer.opened.session_id,
    // Handed over by the start screen (#418): read again with them, and a new box joins them.
    sessionIds: Array.isArray(request.sessionIds) ? request.sessionIds : undefined,
    // Other sessions on the line the start screen ticked to be shown alongside them.
    showIds: Array.isArray(request.showIds) ? request.showIds : [],
    server
  };
  // A new video: every session ticked again, and the last one's details gone.
  hiddenSessions.clear();
  // Opened by Start work (#418): only the sessions being recorded are ticked, so a new copy of a
  // line is not steered by somebody else's records. Their tick boxes bring them back.
  if (showing.sessionIds) for (const x of showing.sessions) if (!showing.sessionIds.includes(x.session_id) && !showing.showIds.includes(x.session_id)) hiddenSessions.add(x.session_id);
  syncKinds();
  habitatsShown = null;
  syncLanes();
  showSessions();
  showFilters();
  refreshList();
  side.details(null);
  // Which session this is, by the timecode (#372).
  // Opened from the Session Viewer there is no record to open, so it is the first session handed over.
  const sessionShown = showing.openedSession ?? (showing.sessionIds && showing.sessionIds[0]);
  $('sessionNow').textContent = sessionLine(showing.sessions.find((s) => s.session_id === sessionShown));
  if (answer.truncated) status(`Only the first ${answer.observations.length} matching observations are drawn.`);
  // The boxes around the moment start loading now, so they are there when the picture is.
  followPlayhead(showing.moment);

  // On an insecure address the browser has no decoder, so there is nothing to play.
  const blocker = playbackBlocker({
    secureContext: window.isSecureContext,
    hasVideoDecoder: typeof window.VideoDecoder === 'function'
  });
  if (blocker) {
    status(blocker);
    return;
  }

  // MARP holds the video server's password: adopt the session it hands out, as the positional
  // video page does. The sign-in form is only for a MARP that cannot give one.
  if (!player.jellyfinClient.isAuthenticated() && !(await adoptMarpSession())) {
    askToSignIn();
    return;
  }

  await play(mine);
}

async function adoptMarpSession() {
  try {
    const r = await fetch('/jellyfin-session', { credentials: 'same-origin' });
    if (!r.ok) return false;
    player.jellyfinClient.useSession(await r.json());
    if (typeof player.updateLoginStatus === 'function') player.updateLoginStatus();
    return player.jellyfinClient.isAuthenticated();
  } catch { return false; }
}

/* The query changed in the Mosaic: draw what it matches now, where the playhead is. */
async function followQuery(filters) {
  if (!showing) {
    if (lastRequest) show({ ...lastRequest, filters: filters || {} });
    return;
  }
  lastRequest = { ...lastRequest, filters: filters || {} };
  const mine = latest;
  let read;
  try {
    read = await readObservations(showing, filters || {});
  } catch (error) {
    status(`The boxes could not follow the Mosaic: ${error.message}`);
    return;
  }
  if (mine !== latest || !showing) return;
  forgetKeyframes();
  strip.set(read.answer.habitat);
  showing = {
    ...showing, filters: filters || {}, observations: read.answer.observations, rows: read.rows,
    unboxed: new Map((read.answer.unboxed || []).map((u) => [u.observation_id, u])),
    sessions: read.answer.sessions || showing.sessions,
    habitatSession: read.answer.habitat ? read.answer.habitat.session_id : null
  };
  syncKinds();
  habitatsShown = null;
  showSessions();
  showFilters();
  syncLanes();
  refreshList();
  followPlayhead(shownAt ?? (player.engine && player.engine.currentTime));
  redraw();
}

/* The rows and the timeline's stretches again, for their versions: the keyframes held and the
   timeline's zoom stay as they are, because nothing about them moved. */
async function rereadRows() {
  if (!showing) return;
  const mine = latest;
  let read;
  try {
    read = await readObservations(showing, showing.filters);
  } catch {
    // The clock is still set; the next edit says to reopen, as it did before this read.
    return;
  }
  if (mine !== latest || !showing) return;
  strip.set(read.answer.habitat);
  showing = {
    ...showing, observations: read.answer.observations, rows: read.rows,
    unboxed: new Map((read.answer.unboxed || []).map((u) => [u.observation_id, u])),
    sessions: read.answer.sessions || showing.sessions
  };
  // The sessions' counts too: the species picker adds to them from another window (#418).
  showSessions();
  refreshList();
}

/* Open the video at the moment, or seek to it when that video is already open. */
async function play(mine) {
  const { video } = showing;
  // On a frame: a moment a millisecond short of one never painted, and the page sat at
  // "Opening the video..." for good (2026-11-20).
  const moment = frameTime(showing.moment, video.frame_rate || 25);
  if (player.currentItemId !== video.jellyfin_item_id || !player.engine) {
    status('Opening the video…', { stay: true });
    // Opened at the moment itself, so the start of the dive is neither fetched nor shown
    // first. A phone opens a transcode rather than the original file, which it cannot hold.
    const engine = await player.loadItem(video.jellyfin_item_id, quality, { startTime: moment });
    if (mine !== latest) return;
    if (!engine) {
      status('The video could not be opened. The player\'s own log says why.');
      return;
    }
    applyBudgets(engine, budgets, player);
  }
  watch(player.engine);
  player.engine.pause();
  // A frame short of the moment first, then onto it once that has painted: the player paints
  // and reports only a new frame, and it opened on the moment before this page was watching.
  // Issued together, the second seek replaces the first and lands on the frame already shown.
  const first = firstSeekTarget(moment, video.frame_rate || 25);
  thenTo = { from: first, to: moment };
  player.engine.currentTime = first;
}

function askToSignIn() {
  status('');
  $('signIn').hidden = false;
  $('signIn').elements.username.focus();
}

$('signIn').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  $('signInError').textContent = '';
  try {
    await player.jellyfinClient.login(showing.server, form.elements.username.value, form.elements.password.value);
  } catch (error) {
    $('signInError').textContent = error.message;
    return;
  } finally {
    // The password is Jellyfin's to keep, not this page's.
    form.elements.password.value = '';
  }
  form.hidden = true;
  if (typeof player.updateLoginStatus === 'function') player.updateLoginStatus();
  await play(latest);
});

/* Box editing (#181), for a reviewer who may write keyframes. */
const editor = createBoxEditor({
  stage: $('player').parentElement,
  overlay: $('boxes'),
  menu: $('boxMenu'),
  host: {
    drawn: () => drawnNow,
    time: () => shownAt ?? (player.engine ? player.engine.currentTime : 0),
    frameRate: () => (showing && showing.video.frame_rate) || 25,
    pause: () => { if (player.engine) player.engine.pause(); },
    redraw,
    status,
    apply(answer) {
      // The version the edit left, so the next change to it is not refused as stale (#363).
      const edited = showing && showing.rows.get(answer.observation_id);
      if (edited && Number.isInteger(answer.version)) edited.version = answer.version;
      const next = withEdit(held, answer);
      held.clear();
      for (const [index, keyframes] of next) held.set(index, keyframes);
      // Whether the track still has no end decides both how it is drawn and whether later
      // windows ask for it, so it is re-derived from the keyframes rather than assumed: an
      // edit can have just added the end, or taken it away (2026-10-14).
      refreshOpenEnded(answer.observation_id);
      // A stretch added, or given its end, shows on the habitat timeline at once (#357).
      syncStretch(answer.observation_id);
      rebuildDrawable();
      // The panel lists the selected observation's keyframes, so an edit that adds or removes
      // one has to redraw it or the list is a stale answer (2026-10-14).
      updatePanel();
    },
    async deleteObservation(id) {
      const row = showing && showing.observations.find((o) => o.observation_id === id);
      if (!row) return;
      // The Mosaic's own delete, so it is the same permanent delete with the same check
      // that nobody changed the row since it was read.
      const answer = await MarpApi.commitPage({
        mode: 'delete', rows: [{ observation_id: id, version: row.version }], marks: new Map([[id, {}]])
      });
      const deleted = (answer.reviewed || []).some((r) => r.observation_id === id && r.outcome === 'deleted');
      if (!deleted) {
        status(`Observation ${id} was not deleted: it changed since this page read it. Open it again from the Mosaic.`);
        return;
      }
      forgetObservation(id);
      status(`Observation ${id} deleted.`);
    },
    /* Keyboard stepping belongs to the player, so it is given focus back after a gesture of
       ours -- except while something is being typed into, which is the reviewer's. */
    focusPlayer: returnKeyboard,
    usePicture,
    canDraw: () => canAnnotate,
    isPicture: (target) => target === pictureCanvas,
    // The player's controls bar and its settings menu, which keep their own presses (#356).
    // The observation panel and the species popup keep theirs too: a box beneath one must not
    // take a press on it, now that the panel can be dragged over the picture (#364). Nor the
    // timeline's menu, which sits over the picture beside the panel rather than in the controls.
    isControls: (target) => Boolean(target && target.closest
      && target.closest('.marp-controls-bar, .marp-settings-menu, .marp-zoom-chip, .annotate-panel, .annotate-popup, .hstrip-menu, .shuttle-dialog')),
    // A habitat stretch's box is the habitat crop: never dragged or resized (#359).
    boxFixed: (id) => inHabitatSession(id),
    // Ctrl or Shift on a box picks it to be cut, and its menu offers the cut (#360).
    pickSecond,
    menuExtras: cutItems,
    onDrawn: openAdd,
    selectionChanged: (key) => {
      updatePanel();
      side.selected(key ? Number(key.split('_')[0]) : null);
      if (key) side.details(null);
      strip.selected(key ? Number(key.split('_')[0]) : null);
      cutterFollows(key ? Number(key.split('_')[0]) : null);
    }
  }
});

/* The habitat timeline (#287): the opened observation's habitat session along the whole video. */
const strip = createHabitatStrip($('habitatStrip'), {
  duration: () => (player.engine ? player.engine.duration : NaN),
  playing: () => Boolean(player.engine && !player.engine.paused),
  seek(t) {
    if (!player.engine) return;
    player.engine.pause();
    player.engine.currentTime = t;
  },
  select(id) {
    // Every stretch on the timeline is drawn as a box too (A7).
    if (showing && showing.rows.has(id)) editor.select(`${id}_1`);
  },
  canDrag: () => canAnnotate,
  pickSecond,
  menuExtras: cutItems,
  menuIn: playerRoot,
  save: saveStretch
});

/* A habitat stretch's new start and end, from the timeline's drag or the panel's Set end here
   (#373). */
async function saveStretch(bar, span, merging) {
  {
    // A merge deletes the stretch dragged into, so it is asked about, as the Mosaic's merge is.
    if (merging && !window.confirm(`Merge ${merging === 1 ? 'the outlined stretch' : `the ${merging} outlined stretches`} `
      + `into this ${bar.name}? ${merging === 1 ? 'It is' : 'They are'} deleted, with ${merging === 1 ? 'its' : 'their'} reviews.`)) {
      throw new Error('not merged');
    }
    try {
      const answer = await MarpApi.setStretchTimes(bar.id, { startS: span.start, endS: span.end, version: bar.version });
      // On the video's clock where it has one (#366).
      status(`${bar.name} now runs ${timeText(clock, answer.start_s)} to ${timeText(clock, answer.end_s)}`
        + (answer.merged.length ? `, with ${answer.merged.length} merged into it.` : '.'));
      // Merged away, the one the page was opened on: anchored on the stretch it joined, or the
      // read below asks for an observation that no longer exists (2026-11-23).
      if (answer.merged.includes(showing.observationId)) {
        showing.observationId = bar.id;
        history.replaceState(null, '', `#${encodeURIComponent(JSON.stringify({ type: 'show', observationId: bar.id, filters: showing.filters }))}`);
      }
    } catch (error) {
      status(error.status === 409
        ? 'Not changed: this stretch changed since the page read it. Reopen it from the Mosaic and drag again.'
        : `Not changed: ${error.message}`);
      throw error;
    }
    // Every box, keyframe window and bar is read again: a merge deletes observations.
    await followQuery(showing.filters);
  }
}

/* An observation the page no longer holds: deleted, or merged into another. */
function forgetObservation(id) {
  const gone = showing.observations.find((o) => o.observation_id === id);
  showing = { ...showing, observations: showing.observations.filter((o) => o.observation_id !== id) };
  refreshList();
  showing.rows.delete(id);
  // The one the page was opened on: anchor on another, or nothing more can be added (2026-11-23).
  if (id === showing.observationId) {
    const next = anchorAfter(showing.observations, showing.openedSession, gone ? gone.start_s : showing.moment);
    if (next != null) {
      showing.observationId = next;
      // And the address, so a reload opens one that exists.
      history.replaceState(null, '', `#${encodeURIComponent(JSON.stringify({ type: 'show', observationId: next, filters: showing.filters }))}`);
    }
  }
  const next = withObservation(held, id);
  held.clear();
  for (const [index, keyframes] of next) held.set(index, keyframes);
  if (editor.selectedKey && editor.selectedKey.startsWith(`${id}_`)) editor.select(null);
  // Off the habitat timeline too, or a deleted stretch's bar stays behind (#353).
  strip.forget(id);
  rebuildDrawable();
  redraw();
  updatePanel();
}

/* The header names the observation the page was opened on until another is selected, and
   then names that one: it read as the wrong animal otherwise (2026-10-14). */
let openedTitle = '';

/* What the Mosaic-picture button is saying: 'working', 'done', or nothing. Held here rather
   than on the element, because the panel is redrawn from state and a re-render would
   otherwise throw the message away mid-cut (2026-10-14). */
let pictureState = null;

function showTitle() {
  const key = editor.selectedKey;
  const id = key ? Number(key.split('_')[0]) : null;
  const row = showing && id != null ? showing.rows.get(id) : null;
  $('inspectTitle').textContent = row
    ? `${row.comname || 'Observation'} · ${row.observation_id}`
    : openedTitle;
  // With no band above the video, the window's title says what is open (#367).
  if ($('inspectTitle').textContent) document.title = `${$('inspectTitle').textContent} · MARP Source Video`;
}

/* Whether an observation's track still lacks an end keyframe, from what the page holds. An
   unfinished one is drawn forward and is wanted by every window after its start. */
function refreshOpenEnded(id) {
  const row = showing && showing.rows.get(id);
  if (!row) return;
  const keyframes = [...held.values()].flat().filter((k) => k.observation_id === id);
  if (!keyframes.length) return;
  row.open_ended = !keyframes.some((k) => k.type === 'end');
  const span = showing.observations.find((o) => o.observation_id === id);
  if (span) span.open_ended = row.open_ended;
}

/* ---------------------------------------------------------------- cutting (#360) */

/* The stretch picked second, with Ctrl or Shift, to be cut -- and the stretch to cut it with,
   the habitat stretch selected most recently (`cutterAfter`). Not read from the selection at
   the cut: right-clicking the second selects it (Isaac, 2026-11-20). Kept when the selection is
   let go, since closing the panel is how a narrow window reaches the labels (2026-11-24). */
let secondId = null;
let cutterId = null;

const selectedId = () => (editor.selectedKey ? Number(editor.selectedKey.split('_')[0]) : null);
const nameOf = (id) => {
  const row = showing && showing.rows.get(id);
  return row ? `${row.obs_id ?? '?'} · ${row.comname || 'Unnamed'}` : String(id);
};

/* What to do next, once something is picked second. */
function cutStatus() {
  if (secondId == null) return;
  status(cutterId == null
    ? `${nameOf(secondId)} picked. Select the stretch to cut it with, then right-click ${nameOf(secondId)}.`
    : `${nameOf(secondId)} picked. Right-click it to cut it with ${nameOf(cutterId)}.`);
}

/* The selection moved: a habitat stretch selected becomes the one to cut with. */
function cutterFollows(id) {
  const before = cutterId;
  cutterId = cutterAfter({ cutterId, selectedId: id, secondId, habitat: id != null && inHabitatSession(id) });
  if (cutterId !== before) cutStatus();
}

/* Ctrl or Shift on a habitat stretch: picked to be cut. Again, or on the stretch it would be
   cut with, lets it go. */
function pickSecond(id) {
  if (!canAnnotate || !inHabitatSession(id)) return;
  if (id === secondId || id === selectedId()) {
    secondId = null;
  } else {
    secondId = id;
    // Picked to be cut, so no longer the one to cut with: a cutter is selected again.
    if (cutterId === id) cutterId = null;
  }
  strip.second(secondId);
  redraw();
  if (secondId == null) status('');
  else cutStatus();
}

/* The cut offered on a right-clicked stretch, when it is the one picked second. */
function cutItems(id) {
  const choice = showing && canAnnotate ? cutChoice({ selectedId: cutterId, secondId, clickedId: id, rows: showing.rows }) : null;
  return choice ? [{ label: choice.label, run: () => cut(choice) }] : [];
}

async function cut({ target, by }) {
  const row = showing.rows.get(target);
  try {
    const answer = await MarpApi.cutStretch(target, { byId: by, version: row.version });
    status(answer.split_observation_id
      ? `${nameOf(target)} is cut in two around ${nameOf(by)}.`
      : `${nameOf(target)} now runs ${timeText(clock, answer.start_s)} to ${timeText(clock, answer.end_s)}.`);
    // The cutter stays remembered, so the next stretch can be cut with it too.
    secondId = null;
    strip.second(null);
    // Every box and bar read again: a split makes a new stretch.
    await followQuery(showing.filters);
  } catch (error) {
    status(error.status === 409
      ? 'Not cut: that stretch changed since the page read it. Reopen it from the Mosaic and cut again.'
      : `Not cut: ${error.message}`);
  }
}

/* The colour a box is drawn in. A habitat stretch's is its habitat's, the colour the habitat
   list and the timeline give it (#361), so one habitat is one colour wherever it is shown; its
   review shows on the timeline and in its panel. Anything else is its species' colour, or its
   review's once reviewed (#337). */
function boxColour(id, comname) {
  if (inHabitatSession(id)) return colourOf(comname);
  const row = showing && (showing.rows.get(id) || showing.unboxed?.get(id));
  return reviewColour(row && row.review_decision) || speciesColour(comname);
}

/* Each habitat stretch's column along the box, from every habitat stretch the page holds, so a
   label keeps its place while it lasts (Isaac, 2026-11-23). Measured as if on a two-digit
   track, the widest identifier a stretch has, so no real one outgrows its column. */
function habitatSlots(context, area, scale) {
  const stretches = [...showing.rows.values()].filter((row) => inHabitatSession(row.observation_id));
  if (!stretches.length) return null;
  return labelColumns(stretches.map((row) => ({
    id: row.observation_id,
    start: row.start_s,
    end: row.open_ended || !Number.isFinite(row.end_s) ? Infinity : row.end_s,
    widths: tabWidths(context, { box: { ...row, subset: '99' }, rect: area }, scale)
  })), scale);
}

/* Whether an observation is a habitat stretch: in a session of the habitat type. */
/* Fish, inverts and habitat follow the Filters section's Kind (#415), which replaced their own
   buttons: a kind the filter leaves out is not drawn, listed or marked, and Habitat left out
   hides the habitat lanes and names too -- the lanes are the whole session, whatever the
   filters, so this is what takes them away. A box of any other kind is always drawn. */
const hiddenKinds = new Set();
/* Kinds switched off in the Kind section, as the Fish, Inverts and Habitat buttons switched them:
   ticked is shown, and every kind starts ticked (2026-12-29). Kept apart from the filters, so
   switching Habitat off hides habitat rather than keeping only it. */
const kindsOff = new Set();
const KIND_OF_TYPE = (type) => (/habitat|rugosity/i.test(type) ? 'habitat' : /invert/i.test(type) ? 'invert' : /fish/i.test(type) ? 'fish' : null);
function syncKinds() {
  hiddenKinds.clear();
  for (const kind of kindsOff) hiddenKinds.add(kind);
  const types = showing && Array.isArray(showing.filters.sessionType) ? showing.filters.sessionType : [];
  if (!types.length) return;
  const kept = new Set(types.map(KIND_OF_TYPE));
  for (const kind of ['fish', 'invert', 'habitat']) if (!kept.has(kind)) hiddenKinds.add(kind);
}
function kindOf(id) {
  const row = showing && (showing.rows.get(id) || showing.unboxed?.get(id));
  const session = row && showing.sessions.find((s) => s.session_id === row.session_id);
  const type = String(session?.type || '');
  return KIND_OF_TYPE(type);
}
/* Sessions unticked in the side panel's Sessions list (#415): their observations are drawn and
   listed nowhere. Every session starts ticked, and a new video starts again with all ticked. */
const hiddenSessions = new Set();
const sessionOf = (id) => {
  const row = showing && (showing.rows.get(id) || showing.unboxed?.get(id));
  return row ? row.session_id : null;
};
const habitatSessionShown = () => !(showing && showing.habitatSession != null && hiddenSessions.has(showing.habitatSession));
const kindShown = (id) => !hiddenKinds.has(kindOf(id)) && !hiddenSessions.has(sessionOf(id));
/* The habitat lanes: with Habitat not filtered out and the habitat session ticked. */
const syncLanes = () => strip.lanes(!hiddenKinds.has('habitat') && habitatSessionShown());
/* The old buttons stay out of sight: the Kind filter does their work. */
$('boxKinds').hidden = true;

function inHabitatSession(id) {
  const row = showing && showing.rows.get(id);
  const session = row && showing.sessions.find((s) => s.session_id === row.session_id);
  return Boolean(session && session.type === 'Habitat');
}

/* The habitat list over the picture (#358), as the annotation GUI shows it: one panel per
   habitat the moment is in, in its timeline colour let down so the video reads through, its
   name in white. Down the left of the picture and a fifth of the way down it, below the
   numbers burned into the top corner of the video, as the GUI places it. Takes no clicks. */
let habitatsShown = '';
function showHabitatsNow(overlay, area, scale, t) {
  const list = $('habitatNow');
  const names = hiddenKinds.has('habitat') || !habitatSessionShown() ? [] : strip.habitatsAt(t);
  list.hidden = !names.length;
  if (!names.length) return;
  list.style.left = `${overlay.offsetLeft + area.left + 18 * scale}px`;
  list.style.top = `${overlay.offsetTop + area.top + area.height * 0.2}px`;
  list.style.setProperty('--scale', scale);
  const text = names.join('|');
  if (text === habitatsShown) return;
  habitatsShown = text;
  list.replaceChildren(...names.map((name) => {
    const panel = document.createElement('div');
    panel.className = 'habitat-now-item';
    panel.textContent = name;
    // As see-through as the labels on the boxes (Isaac, 2026-11-23).
    panel.style.background = `${colourOf(name)}${Math.round(TAB_ALPHA * 255).toString(16).padStart(2, '0')}`;
    return panel;
  }));
}

/* The habitat timeline's bar for an observation, from its keyframes as the page now holds
   them (#357): its start, and its end once it has one. A new stretch appears and an end set
   on the picture shows, without reading the video again. */
function syncStretch(id) {
  const row = showing && showing.rows.get(id);
  if (!row) return;
  const keyframes = [...held.values()].flat().filter((k) => k.observation_id === id);
  const start = keyframes.find((k) => k.type === 'start');
  const end = keyframes.find((k) => k.type === 'end');
  if (start) row.start_s = start.t;
  if (end) row.end_s = end.t;
  strip.upsert(row);
}

/* Widen an observation's span to cover a keyframe, so the windows still ask for it. */
function cover(id, t) {
  const row = showing.observations.find((o) => o.observation_id === id);
  if (row) {
    row.start_s = Math.min(row.start_s, t);
    row.end_s = Math.max(row.end_s, t);
  }
}

/* A drawn box whose save failed is taken away, with the failure said: left behind it was a
   dashed outline belonging to nothing, with no way to use or remove it (2026-11-23). */
async function keepNoDraft(work) {
  try {
    return await work();
  } catch (error) {
    editor.clearDraft();
    throw error;
  }
}

/* What names the video to a new box: the observation opened, or the recording (the Dive map). */
const openedVideo = () => (showing.observationId != null
  ? { openedId: showing.observationId }
  : { openedId: null, videoSource: showing.video.video_source });

/* A box that made, or linked, an observation: drawn as one of this video's, and selected. */
function placeNew(answer, said) {
  const row = answer.observation;
  if (!showing.rows.has(row.observation_id)) showing.observations.push(row);
  showing.rows.set(row.observation_id, row);
  refreshList();
  editor.clearDraft();
  status(said);
  setTimeout(() => editor.select(`${row.observation_id}_${answer.keyframes[0].subset}`), 0);
  return { observation_id: row.observation_id, changed: answer.keyframes, deleted: [] };
}

/* The box drawn on empty picture: a species makes it a new observation, or it joins the
   selected one (R1, R2). */
function openAdd({ rect, box, selectedKey }) {
  const t = shownAt ?? player.engine.currentTime;
  const overlay = $('boxes');
  const at = { left: rect.left + overlay.offsetLeft, top: rect.top + overlay.offsetTop, width: rect.width, height: rect.height };
  const selectedId = selectedKey ? Number(selectedKey.split('_')[0]) : null;
  const selected = selectedId != null ? showing.rows.get(selectedId) : null;
  // Opened from the start screen, its first session; otherwise the opened one's (#418).
  const sessionId = showing.openedSession ?? showing.sessionIds?.[0] ?? (showing.sessions[0] && showing.sessions[0].session_id);
  openSpeciesPopup({
    popup: $('addPopup'),
    at,
    title: 'New observation',
    sessions: showing.sessions,
    sessionId,
    extendLabel: selected ? `Add to ${selected.obs_id ?? '?'} · ${selected.comname || 'Unknown'}` : null,
    onExtend: () => editor.save(async () => {
      const answer = await keepNoDraft(() => MarpApi.addKeyframe({ observationId: selectedId, subset: selectedKey.split('_')[1] || null, t, box }));
      cover(selectedId, t);
      editor.clearDraft();
      return answer;
    }),
    onPick: ({ species, sessionId: chosen }) => editor.save(async () => {
      const answer = await keepNoDraft(() => MarpApi.createObservation({ ...openedVideo(), sessionId: chosen, speciesId: species.id, t, box }));
      return placeNew(answer, `Added ${answer.observation.comname || 'an observation'}, obs ID ${answer.observation.obs_id}.`);
    }),
    // The box onto an observation already in the database that has none (#393).
    onLink: (linkId) => editor.save(async () => {
      const answer = await keepNoDraft(() => MarpApi.createObservation({ ...openedVideo(), linkId, t, box }));
      return placeNew(answer, `Linked to observation ${linkId}, ${answer.observation.comname || 'no name'}: this box is its start.`);
    }),
    onCancel: () => editor.clearDraft(),
    restoreFocus: returnKeyboard
  });
}

/* Cut the Mosaic picture from the box on this frame, saying so while it happens.
   It really goes and decodes the frame out of the video, which takes seconds, and silence
   there reads as a button that does nothing (2026-10-14). */
function usePicture(entry, t) {
  pictureState = 'working';
  status('Cutting the Mosaic picture from this frame. This takes a few seconds…', { stay: true });
  updatePanel();
  return editor.save(async () => {
    try {
      const answer = await MarpApi.usePicture(entry.box.observation_id, { t, subset: entry.box.subset, box: entry.box });
      status('The Mosaic picture is now cut from this frame. Reload the Mosaic to see it.');
      pictureState = 'done';
      setTimeout(() => { pictureState = null; updatePanel(); }, 2500);
      return answer;
    } catch (error) {
      // Reported here rather than rethrown: the queue's own handler would replace this with
      // a generic "the change was not saved", and the reason is the useful part.
      status(`The Mosaic picture was not cut: ${error.message}`);
      pictureState = null;
      updatePanel();
      return [];
    }
  });
}

/* The panel follows the selection: the selected observation, or nothing (R7). */
/**
 * Record a scientific review of `row`, made on this page (#337), and tell the Mosaic.
 *
 * Through the Mosaic's own commit route, one observation at a time and with the version
 * this page was given, so a decision about an observation that changed since is refused
 * rather than recorded against something the reviewer was not looking at.
 *
 * @param {Object} row - The observation, from this page's read.
 * @param {{kind: string, reason: (string|null), takeBack: boolean}} change
 */
async function recordReview(row, { kind, reason = null, takeBack = false }) {
  if (reviewing) return;
  reviewing = true;
  updatePanel();
  const id = row.observation_id;
  try {
    const answer = await MarpApi.commitPage({
      mode: 'scientific',
      rows: [{ observation_id: id, version: row.version }],
      marks: takeBack ? new Map() : new Map([[id, { kind, reason }]]),
      withdraw: takeBack ? [id] : [],
      // Watched here, so marking it reviewed needs no Mosaic picture (Isaac, 2026-11-09).
      seenInVideo: true
    });
    const mine = (list) => (list || []).find((entry) => entry.observation_id === id);
    if (mine(answer.conflicted)) {
      status('Not recorded: this observation changed since the video opened. Reopen it from the Mosaic and decide again.');
      return;
    }
    const skipped = mine(answer.skipped);
    if (skipped) {
      status(skipped.reason === 'no-imagery'
        ? 'Not recorded: it has no Mosaic picture yet, and a reviewed decision needs one. Flagging still works.'
        : `Not recorded: ${skipped.reason === 'not-found' ? 'the observation no longer exists' : skipped.reason}.`);
      return;
    }
    const decision = takeBack ? null : kind === 'accept' ? 'reviewed' : 'flagged';
    row.review_decision = decision;
    row.flag_reason = decision === 'flagged' ? reason : null;
    strip.review(id, decision, row.flag_reason);
    refreshList();
    status(takeBack ? 'Decision taken back.'
      : decision === 'reviewed' ? 'Marked reviewed.' : `Flagged: ${reason}.`);
    redraw();
    // The Mosaic shows it on the tile without a reload.
    if (typeof BroadcastChannel !== 'undefined') {
      new BroadcastChannel(VIDEO_WINDOW).postMessage({ type: 'reviewed', observationId: id, decision, reason: row.flag_reason });
    }
  } catch (error) {
    status(`Not recorded: ${error.message}`);
  } finally {
    reviewing = false;
    updatePanel();
  }
}

function updatePanel() {
  const key = editor.selectedKey;
  const id = key ? Number(key.split('_')[0]) : null;
  const row = showing && id != null ? showing.rows.get(id) : null;
  if (!row || !editor.enabled) {
    showTitle();
    renderPanel($('obsPanel'), null);
    placeVideoInfo();
    return;
  }
  showTitle();
  const drawnRow = drawable.find((o) => o.observation_id === id);
  // The video's own lines, at the panel's foot, after it is drawn afresh (#367).
  queueMicrotask(placeVideoInfo);
  const keyframes = drawnRow ? drawnRow.tracks.flat().sort((a, b) => a.t - b.t) : [];
  renderPanel($('obsPanel'), {
    row,
    colour: boxColour(row.observation_id, row.comname),
    session: showing.sessions.find((s) => s.session_id === row.session_id),
    keyframes,
    canWrite: canAnnotate,
    canDelete,
    picture: pictureState,
    review: { canReview, busy: reviewing },
    // Keyframes on the video's clock where it has one (#365).
    timeOf: (t) => timeText(clock, t)
  }, {
    close: () => { editor.select(null); returnKeyboard(); },
    info: fillInfo,
    review: (kind, reason) => recordReview(row, { kind, reason }),
    takeBack: () => recordReview(row, { takeBack: true }),
    seek: (t) => {
      if (!player.engine) return;
      player.engine.pause();
      player.engine.currentTime = t;
      returnKeyboard();
    },
    count: (count) => editor.save(async () => {
      returnKeyboard();
      const answer = await MarpApi.setCount(id, count);
      row.count = answer.count;
      row.version = answer.version;
      status(`Count is ${answer.count}.`);
      updatePanel();
    }),
    rename: () => {
      const panel = $('obsPanel');
      const session = showing.sessions.find((s) => s.session_id === row.session_id);
      openSpeciesPopup({
        popup: $('addPopup'),
        at: { left: panel.offsetLeft - 8, top: panel.offsetTop, width: 0, height: 0 },
        title: 'Change species',
        list: session ? session.species_list : null,
        onPick: ({ species }) => editor.save(async () => {
          const answer = await MarpApi.setSpecies({ observationId: id, speciesId: species.id, version: row.version });
          if (!answer.ok) {
            status(answer.error === 'unchanged'
              ? 'That is already its species.'
              : 'Not renamed: it changed since this page read it. Open it again from the Mosaic.');
            return;
          }
          // The whole name changes, here as in the database (R3).
          row.comname = answer.observation.comname;
          row.species_id = answer.observation.species_id;
          row.version = answer.observation.version;
          rebuildDrawable();
          redraw();
          updatePanel();
          status(`Renamed to ${row.comname}.`);
        }),
        onCancel: () => {},
        restoreFocus: returnKeyboard
      });
    },
    picture: () => {
      const entry = editor.selectedEntry();
      if (!entry) {
        status("Go to a frame where this observation's box is drawn, then choose its picture.");
        return;
      }
      usePicture(entry, shownAt ?? player.engine.currentTime);
    },
    remove: () => editor.act('deleteObservation', editor.selectedEntry() || { box: { observation_id: id, comname: row.comname } }),
    // The box menu's Set As End Keyframe, here too; a habitat stretch ends here as a drag of
    // its end on the timeline would end it (#373).
    setEnd: () => {
      const t = shownAt ?? player.engine.currentTime;
      if (inHabitatSession(id)) {
        const bar = stripLayout([row]).bars[0];
        if (!bar || !(t > bar.start)) {
          status('Go to a frame after this stretch starts, then set its end.');
          return;
        }
        const span = { start: bar.start, end: t };
        const bars = stripLayout([...showing.rows.values()].filter((r) => inHabitatSession(r.observation_id))).bars;
        saveStretch(bar, span, mergesInto(bars, bar, span).length).catch(() => {});
        return;
      }
      const entry = editor.selectedEntry();
      if (!entry) {
        status("Go to a frame where this observation's box is drawn, then set its end.");
        return;
      }
      editor.act('end', entry);
    },
    merge: () => {
      const label = `${row.obs_id ?? '?'} · ${row.comname || 'Unknown'}`;
      status(`Click the observation to merge into ${label}. Escape cancels.`);
      editor.pick((entry) => {
        const fromId = entry.box.observation_id;
        const from = showing.rows.get(fromId);
        if (fromId === id) {
          status('Pick a different observation to merge into this one.');
          return;
        }
        const fromLabel = `${(from && from.obs_id) ?? '?'} · ${(from && from.comname) || 'Unknown'}`;
        if (!window.confirm(`Merge ${fromLabel} into ${label}? ${fromLabel} is deleted, and its boxes join ${label}.`)) {
          status('');
          return;
        }
        editor.save(async () => {
          const answer = await MarpApi.mergeObservations(id, fromId);
          forgetObservation(fromId);
          if (Number.isInteger(answer.version)) row.version = answer.version;
          const next = withObservation(held, id, answer.keyframes);
          held.clear();
          for (const [index, keyframes] of next) held.set(index, keyframes);
          for (const keyframe of answer.keyframes) cover(id, keyframe.t);
          syncStretch(id);
          rebuildDrawable();
          // Paused, no new frame comes to draw it: the merged box is drawn now.
          redraw();
          updatePanel();
          status(`Merged ${fromLabel} into ${label}.`);
        });
      });
    }
  });
}

/* The video's clock (#76): read when a video is shown, set from a reading off the picture. */
let clock = null;
let clockVideo = null;

function sayClock() {
  const line = clockLine(clock);
  // And this frame's time on it: a clock just set or read changes it too (#367).
  sayFrameClock(shownAt ?? (player.engine ? player.engine.currentTime : NaN));
  $('clockState').textContent = clockVideo ? line.text : '';
  $('clockState').classList.toggle('unset', Boolean(clockVideo) && line.unset);
  $('setClock').hidden = !clockVideo || !canAnnotate;
  // The list's times are on the clock too (#415): drawn before it was known, they were positions.
  refreshList();
}

async function showClock(videoSource, mine) {
  clockVideo = videoSource || null;
  clock = null;
  $('clockForm').hidden = true;
  sayClock();
  if (!clockVideo) return;
  try {
    const read = await MarpApi.videoClock(clockVideo);
    if (mine !== latest) return;
    clock = read;
  } catch {
    // Unknown, and said so: clockLine(null).
  }
  sayClock();
}

/* Where the picture is, for a reading: the frame on screen. */
const pictureAt = () => shownAt ?? (player.engine ? player.engine.currentTime : 0);

$('setClock').addEventListener('click', () => {
  if (player.engine) player.engine.pause();
  const at = pictureAt();
  $('clockAt').textContent = `At ${positionText(at)} in the video,`;
  const offered = readingParts(clock, at, videoRate());
  $('clockDate').value = offered.date;
  $('clockTime').value = offered.time;
  $('clockFrame').value = offered.frame;
  $('clockFrame').max = String(Math.max(0, Math.ceil(videoRate() || 25) - 1));
  $('clockForm').dataset.at = String(at);
  $('clockForm').hidden = false;
  $('clockTime').focus();
  $('clockTime').select();
});

$('clockCancel').addEventListener('click', () => {
  $('clockForm').hidden = true;
  returnKeyboard();
});

$('clockForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const rate = videoRate();
  if (!(rate > 0)) { status('This video\'s frame rate is not known, so a frame cannot be turned into a time.'); return; }
  const body = partsBody({ date: $('clockDate').value, time: $('clockTime').value, frame: $('clockFrame').value }, rate, Number($('clockForm').dataset.at), clock);
  if (!body || !clockVideo) {
    status(`Type the date, the 24-hour time and the frame (0 to ${Math.ceil(rate) - 1}) the clock in the picture shows.`);
    return;
  }
  status('Setting the clock…', { stay: true });
  try {
    const answer = await MarpApi.setVideoClock({ video_source: clockVideo, ...body });
    clock = answer;
    $('clockForm').hidden = true;
    sayClock();
    // Setting it rewrote every observation in the video, and each one's version with it:
    // read them again, or the next drag or cut is refused as changed (2026-11-21).
    await rereadRows();
    // The open panel's keyframes, in clock time now (#365).
    updatePanel();
    status(`Clock set. ${answer.observations} observation${answer.observations === 1 ? '' : 's'} in this video now carry the time ${answer.observations === 1 ? 'it was' : 'they were'} seen.`);
    returnKeyboard();
  } catch (error) {
    status(`The clock could not be set: ${error.message}`);
  }
});

MarpApi.whoami().then((user) => {
  const permissions = (user && user.permissions) || [];
  canReview = permissions.includes('observations:write');
  if (permissions.includes('keyframes:write')) {
    canAnnotate = permissions.includes('observations:write');
    canDelete = canAnnotate;
    editor.enable({ deleteObservations: canDelete });
  }
  sayClock();
}).catch(() => {
  // Not signed in to MARP, or it could not say: the boxes are shown and not edited.
});

/* For the console and the browser tier, as `window.MARP` is for the Mosaic: where each box
   was last drawn, and what is selected. Read-only. */
window.MARP_VIDEO = {
  get drawn() {
    const o = $('boxes').getBoundingClientRect();
    return drawnNow.rects.map(({ key, box, rect, tabs }) => ({
      key, observation_id: box.observation_id, comname: box.comname,
      // The colour it is drawn in, which says its review (#337).
      colour: boxColour(box.observation_id, box.comname),
      rect: { left: rect.left + o.left, top: rect.top + o.top, width: rect.width, height: rect.height },
      // Where its labels are, which a press can pick it by (#352, #360).
      tabs: (tabs || []).map((tab) => ({ left: tab.left + o.left, top: tab.top + o.top, width: tab.width, height: tab.height }))
    }));
  },
  get selected() { return editor.selectedKey; },
  get editing() { return editor.enabled; },
  get time() { return shownAt; },
  /* Milliseconds the last frame's boxes took, and how many were drawn. */
  get drawMs() { return drawMs; },
  get scale() { return drawnNow.scale; },
  get paused() { return player.engine ? player.engine.paused : null; },
  get rate() { return player.engine ? player.engine.playbackRate : null; },
  get boxCount() { return drawnNow.rects.length; },
  get clock() { return clock; }
};

/* A hidden window stops fetching video for nobody. */
document.addEventListener('visibilitychange', () => {
  if (document.hidden && player.engine) player.engine.pause();
});

window.addEventListener('resize', redraw);
// Zooming or moving the zoomed picture moves the boxes, playing or paused (marp-video-player#44).
$('player').addEventListener('marpzoom', () => redraw());

// Entering or leaving fullscreen moves the picture; redraw once the layout has settled.
document.addEventListener('fullscreenchange', () => { dockPanel(); requestAnimationFrame(redraw); });

if (typeof BroadcastChannel !== 'undefined') {
  new BroadcastChannel(VIDEO_WINDOW).addEventListener('message', (event) => {
    if (!event.data) return;
    if (event.data.type === 'show') show(event.data);
    if (event.data.type === 'query') followQuery(event.data.filters);
    // A page committed in the Mosaic: read again, so the timeline shows what was reviewed.
    if (event.data.type === 'committed' && showing) followQuery(showing.filters);
  });
}

/* The first request arrives in the hash, because the window was not listening yet; a later one
   can too, when a link is followed into this window by name, which changes only the hash. */
function fromHash() {
  try {
    const request = JSON.parse(decodeURIComponent(window.location.hash.slice(1)) || 'null');
    if (request && request.type === 'show') show(request);
    // The Dive map's video window at a second of a dive (#393).
    if (request && request.type === 'dive') { diveSync = { diveId: Number(request.diveId) }; goToSecond(diveSync.diveId, Number(request.second), request.filters || {}); }
  } catch {
    status('Open a video from the Mosaic.');
  }
}
fromHash();
window.addEventListener('hashchange', fromHash);

/* ---------------------------------------------------------------- the panel moves (#364) */

/* Dragged by its title row to anywhere over the player, and kept there: where it was left is
   remembered in this browser, as a reviewer's own arrangement of the page. */
const PANEL_PLACE = 'marp-video-panel-place';
{
  const panel = $('obsPanel');
  let dragging = null;

  const put = (at) => {
    const area = panel.offsetParent || playerRoot;
    const place = placePanel(at, { width: panel.offsetWidth, height: panel.offsetHeight },
      { width: area.clientWidth, height: area.clientHeight });
    panel.style.left = `${place.left}px`;
    panel.style.top = `${place.top}px`;
    panel.style.right = 'auto';
    return place;
  };

  try {
    const saved = JSON.parse(localStorage.getItem(PANEL_PLACE) || 'null');
    if (saved && Number.isFinite(saved.left) && Number.isFinite(saved.top)) {
      // Put back once it is on screen with a size, and kept inside the player as it resizes.
      new MutationObserver(() => { if (!panel.hidden && !panel.dataset.placed && !panel.classList.contains('docked')) { panel.dataset.placed = '1'; put(saved); } })
        .observe(panel, { attributes: true, attributeFilter: ['hidden'] });
    }
  } catch {
    // No storage here: it opens where it always has.
  }

  panel.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || panel.classList.contains('docked') || !event.target.closest('.annotate-head') || event.target.closest('button')) return;
    dragging = { pointer: event.pointerId, x: event.clientX, y: event.clientY, left: panel.offsetLeft, top: panel.offsetTop };
    panel.setPointerCapture(event.pointerId);
    panel.classList.add('moving');
    event.preventDefault();
  });
  panel.addEventListener('pointermove', (event) => {
    if (!dragging || event.pointerId !== dragging.pointer) return;
    put({ left: dragging.left + event.clientX - dragging.x, top: dragging.top + event.clientY - dragging.y });
  });
  const drop = (event) => {
    if (!dragging || event.pointerId !== dragging.pointer) return;
    dragging = null;
    panel.classList.remove('moving');
    panel.dataset.placed = '1';
    try {
      localStorage.setItem(PANEL_PLACE, JSON.stringify({ left: panel.offsetLeft, top: panel.offsetTop }));
    } catch {
      // Not remembered, and that is all.
    }
  };
  panel.addEventListener('pointerup', drop);
  panel.addEventListener('pointercancel', drop);
  window.addEventListener('resize', () => { if (panel.dataset.placed && !panel.classList.contains('docked')) put({ left: panel.offsetLeft, top: panel.offsetTop }); });
}

/* ------------------------------------------------- the side panel and the ShuttleXpress (#415) */

const side = createSidePanel($('sidePanel'), {
  pick: pickAnnotation,
  fold: () => setPanelOpen(false),
  // A session ticked or unticked: its observations come and go from the picture, the list and
  // the timeline, and the habitat lanes with the habitat session.
  setFilter(key, value) { useFilters(withFilter(showing ? showing.filters : {}, key, value)); },
  // The Kind section's switches: shown or not, by the session type a choice names.
  kindOn: (type) => !hiddenKinds.has(KIND_OF_TYPE(type)),
  kindSwitch: (type) => KIND_OF_TYPE(type),
  toggleKind: (type) => toggleKind(KIND_OF_TYPE(type)),
  clearFilters() { useFilters({}); },
  filtersOpened: () => readChoices(),
  showSession(id, shown) {
    if (shown) hiddenSessions.delete(id); else hiddenSessions.add(id);
    showSessions();
    habitatsShown = null;
    syncLanes();
    refreshList();
    redraw();
  }
});
side.toolsSlot.append($('toMap'), $('toTable'), $('shuttleButton'));
syncLanes();

/* Shown or folded away, and remembered in this browser -- except on a phone on its side, where
   the panel opens over the picture and so starts folded. */
const PANEL_OPEN = 'marp-video-panel-open';
const sideways = () => window.matchMedia('(orientation: landscape) and (max-height: 520px)').matches;
let panelOpen = (() => {
  if (sideways()) return false;
  try { return localStorage.getItem(PANEL_OPEN) !== 'no'; } catch { return true; }
})();

function setPanelOpen(open, { remember = true } = {}) {
  panelOpen = open;
  document.body.classList.toggle('panel-open', open);
  $('panelToggle').setAttribute('aria-pressed', String(open));
  if (remember && !sideways()) {
    try { localStorage.setItem(PANEL_OPEN, open ? 'yes' : 'no'); } catch { /* not kept */ }
  }
  dockPanel();
  // The picture changes size with the panel; the boxes follow once the layout has settled.
  requestAnimationFrame(redraw);
}

/* The selected annotation's details live in the side panel while it is open, and float over the
   picture, as they always have, when it is folded away or the player is fullscreen. */
function dockPanel() {
  const panel = $('obsPanel');
  // Fullscreen is the whole layout, panel included; anything else fullscreen leaves it behind.
  const full = document.fullscreenElement;
  const docked = panelOpen && (!full || full.contains($('sidePanel')));
  if (docked && panel.parentElement !== side.selectedSlot) {
    side.selectedSlot.append(panel);
    panel.classList.add('docked');
  } else if (!docked && panel.parentElement !== playerRoot) {
    playerRoot.appendChild(panel);
    panel.classList.remove('docked');
  }
  placeVideoInfo();
}

/* The video's own lines -- its file, its clock, Set clock -- at the panel's foot when docked,
   at the floating panel's foot otherwise (#367). */
function placeVideoInfo() {
  const panel = $('obsPanel');
  if (panel.classList.contains('docked') || panel.hidden) side.videoSlot.append(videoInfo);
  else panel.append(videoInfo);
}

$('panelToggle').addEventListener('click', () => { setPanelOpen(!panelOpen); returnKeyboard(); });

/* The player's fullscreen button takes the side panel with it (#415): the menu button stayed in
   the controls, but the panel it opens was left outside the fullscreen player, so it did
   nothing. The whole layout goes fullscreen instead, and the panel folds and opens as it does
   in the window. */
{
  const layout = document.querySelector('.inspect-layout');
  if (layout && typeof player.toggleFullscreen === 'function') {
    player.toggleFullscreen = () => (document.fullscreenElement ? document.exitFullscreen() : layout.requestFullscreen());
  }
}
window.addEventListener('orientationchange', () => setPanelOpen(sideways() ? false : panelOpen, { remember: false }));

/* The list and the timeline's markers, from what the page is showing, once per frame at most. */
let listQueued = false;
function refreshList() {
  if (listQueued) return;
  listQueued = true;
  requestAnimationFrame(() => {
    listQueued = false;
    const listed = listedNow();
    listTimes = listed.map((o) => ({ id: o.observation_id, t: Number(o.start_s) || 0 }));
    listedAt = undefined;
    const name = (o) => o.comname || 'Unknown';
    side.rows(listed.map((o) => ({
      id: o.observation_id,
      name: name(o),
      ref: String(o.obs_id ?? o.observation_id),
      time: timeText(clock, o.start_s),
      colour: boxColour(o.observation_id, o.comname),
      boxed: o.boxed !== false
    })));
    strip.marks(listed.map((o) => ({
      id: o.observation_id,
      t: o.start_s,
      end: Number.isFinite(o.end_s) && !o.open_ended ? o.end_s : null,
      patch: /patch/i.test(String(o.session_type || '')),
      colour: boxColour(o.observation_id, o.comname),
      name: `${name(o)} · ${timeText(clock, o.start_s)}${o.boxed === false ? ' · no box' : ''}`,
      boxed: o.boxed !== false
    })));
    followList(shownAt ?? (player.engine ? player.engine.currentTime : NaN));
  });
}

/* The list follows the video (#415): the latest observation at or before the frame on screen is
   lit and kept in view -- unless the reviewer has just scrolled the list, which the panel
   respects for a few seconds. Found by halving, because this runs on every frame. */
let listTimes = [];
let listedAt;
function followList(t) {
  if (!Number.isFinite(t) || !listTimes.length) return;
  const edge = t + 0.02;
  let lo = 0;
  let hi = listTimes.length - 1;
  let at = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (listTimes[mid].t <= edge) { at = mid; lo = mid + 1; } else hi = mid - 1;
  }
  const id = at >= 0 ? listTimes[at].id : null;
  if (id === listedAt) return;
  listedAt = id;
  side.current(id);
}

/* An observation's lines, as the Dive map's pop-up gives them, into `element` (#415). Each is
   asked for once; a second look at one is answered from what was kept. */
const placedKept = new Map();
function fillInfo(element, row) {
  const id = row.observation_id;
  const draw = (placed) => {
    // Gone by the time the answer came: the panel was redrawn for another observation.
    if (Number(element.dataset.id) !== id) return;
    const { scientific, lines } = infoLines(placed, { ...row, when: timeText(clock, row.start_s) });
    element.replaceChildren();
    if (scientific) {
      const latin = document.createElement('em');
      latin.className = 'panel-scientific';
      latin.textContent = scientific;
      element.append(latin);
    }
    for (const line of lines) {
      const div = document.createElement('div');
      div.className = line.muted ? 'panel-line muted' : 'panel-line';
      div.textContent = line.text;
      element.append(div);
    }
  };
  element.dataset.id = id;
  if (placedKept.has(id)) { draw(placedKept.get(id)); return; }
  draw(null);
  if (!placedKept.has(id)) {
    MarpApi.placedObservation(id)
      .then((placed) => { placedKept.set(id, placed); draw(placed); })
      // Not on a transect with position data: what the video's row knows stays.
      .catch(() => { placedKept.set(id, null); });
  }
}

/* The side panel's Sessions list (#415): one tick box per session in this video -- its kind, who
   did it, when it was added to MARP -- and the dive and line when the video holds more than one. */
function showSessions() {
  if (!showing) { side.sessions([]); return; }
  const lines = new Set(showing.sessions.map((x) => `${x.dive}|${x.line}`));
  side.sessions(showing.sessions.map((x) => ({
    id: x.session_id,
    title: [x.type || 'Session', x.recorded_by || 'no recorder named'].join(' · '),
    detail: [
      lines.size > 1 ? [x.dive && `dive ${x.dive}`, x.line && `line ${x.line}`].filter(Boolean).join(' ') : null,
      x.added_at ? `added ${String(x.added_at).slice(0, 10)}` : null,
      `${x.observations} observation${x.observations === 1 ? '' : 's'}`,
      `session ${x.session_id}`
    ].filter(Boolean).join(' · '),
    checked: !hiddenSessions.has(x.session_id)
  })));
}

/* The Filters section (#415): the filters in force as chips, and this line's choices, read once
   per video with no filters at all so a species the filters hide can still be picked. */
const choicesKept = new Map();
function showFilters() {
  if (!showing) return;
  const names = {
    species: new Map(), model: new Map(),
    session: new Map(showing.sessions.map((x) => [x.session_id, sessionLine(x)]))
  };
  const choices = choicesKept.get(showing.video.video_source) || null;
  // Named at once from what is on screen; the line's full choices add the rest when read.
  for (const seen of [...showing.observations, ...(showing.unboxed ? showing.unboxed.values() : [])]) {
    if (seen.species_id != null && seen.comname) names.species.set(Number(seen.species_id), seen.comname);
    if (seen.ml_model_id != null && seen.model_name) names.model.set(Number(seen.ml_model_id), seen.model_name);
  }
  for (const option of (choices ? choices.species : [])) names.species.set(Number(option.value), option.label);
  for (const option of (choices ? choices.model : [])) names.model.set(Number(option.value), option.label);
  side.filters({ filters: showing.filters, chips: filterChips(showing.filters, names), choices });
}

async function readChoices() {
  if (!showing) return;
  const source = showing.video.video_source;
  if (!choicesKept.has(source)) {
    showFilters();
    try {
      const read = await readObservations(showing, {});
      choicesKept.set(source, lineChoices([...read.answer.observations, ...(read.answer.unboxed || [])]));
    } catch (error) {
      status(`This line's choices could not be read: ${error.message}`);
      return;
    }
  }
  if (showing && showing.video.video_source === source) showFilters();
}

/* New filters for this line: what is drawn, listed and marked follows, as when the Mosaic changes
   its question -- for this window only; the Mosaic and the Dive map keep their own. */
async function useFilters(filters) {
  await followQuery(filters);
  showFilters();
}

/* Every observation the list shows: the boxed ones and those with no box, earliest first. */
function listedNow() {
  if (!showing) return [];
  return annotationRows([...showing.observations, ...(showing.unboxed ? showing.unboxed.values() : [])],
    { isHabitat: inHabitatSession, shown: kindShown });
}

/* An observation chosen in the list, on the timeline or by a button: there, and selected. One
   with no box has nothing on the picture to select, so its details show in the panel instead. */
function pickAnnotation(id) {
  const boxed = showing && showing.rows.get(id);
  const row = boxed || (showing && showing.unboxed?.get(id));
  if (!row || !player.engine) return;
  player.engine.pause();
  player.engine.currentTime = frameTime(row.start_s, showing.video.frame_rate || 25);
  if (boxed) {
    pendingPick = id;
    side.details(null);
  } else {
    pendingPick = null;
    if (editor.enabled) editor.select(null);
    side.details({
      name: row.comname || 'Unknown',
      colour: boxColour(row.observation_id, row.comname),
      fill: (element) => fillInfo(element, row),
      note: 'No box: recorded at this moment in the video.'
    });
  }
  side.selected(id);
  strip.selected(id);
  returnKeyboard();
}

/* The annotation before or after the frame on screen. */
function goNeighbour(direction) {
  if (!showing) return;
  const t = pictureAt();
  const listed = listedNow();
  const target = direction > 0
    ? listed.find((o) => o.start_s > t + 0.04)
    : [...listed].reverse().find((o) => o.start_s < t - 0.04);
  if (target) pickAnnotation(target.observation_id);
}

/* "Saving…", "Saved" or "Not saved", from every change the page sends. */
const saving = { inFlight: 0, failed: false, any: false };
window.addEventListener('marp-request', (event) => {
  const { method, path, phase, ok } = event.detail || {};
  if (!isWrite(method, path)) return;
  if (phase === 'start') {
    saving.inFlight += 1;
    saving.any = true;
  } else {
    saving.inFlight = Math.max(0, saving.inFlight - 1);
    saving.failed = !ok;
  }
  side.save(saveState(saving));
});

const setRate = (rate) => {
  if (typeof player.setPlaybackRate === 'function') player.setPlaybackRate(rate);
  else player.engine.playbackRate = rate;
};

function stepFrames(frames) {
  if (!player.engine) return;
  player.engine.pause();
  if (typeof player.stepFrame === 'function') player.stepFrame(frames);
  else player.engine.currentTime = Math.max(0, player.engine.currentTime + frames / (showing?.video.frame_rate || 25));
}

/* A kind switched on or off (#415): Fish, Inverts or Habitat out of the picture, the list and the
   timeline, or back. A kind a filter from the Mosaic left out comes back into that filter too. */
function toggleKind(kind) {
  if (!showing || !kind) return;
  if (!hiddenKinds.has(kind)) kindsOff.add(kind);
  else {
    kindsOff.delete(kind);
    const types = Array.isArray(showing.filters.sessionType) ? showing.filters.sessionType : [];
    if (types.length && !types.some((type) => KIND_OF_TYPE(type) === kind)) {
      const all = [...new Set(showing.sessions.map((x) => x.type).filter(Boolean))];
      const next = [...types, ...all.filter((type) => KIND_OF_TYPE(type) === kind)];
      useFilters(withFilter(showing.filters, 'sessionType', next.length === all.length ? [] : next));
      return;
    }
  }
  syncKinds();
  habitatsShown = null;
  syncLanes();
  refreshList();
  showFilters();
  redraw();
}

/* What a ShuttleXpress button does, by the action the person gave it. */
function runAction(id) {
  const press = (element) => {
    if (!element || element.hidden || element.disabled) return false;
    element.click();
    return true;
  };
  switch (id) {
    case 'playPause':
      if (player.engine) { if (player.engine.paused) player.engine.play(); else player.engine.pause(); }
      break;
    case 'previous': goNeighbour(-1); break;
    case 'next': goNeighbour(1); break;
    case 'stepBack': stepFrames(-1); break;
    case 'stepForward': stepFrames(1); break;
    case 'slower':
    case 'faster':
      // One step of the player's own speeds, as its arrow keys do: through pause into reverse.
      if (!player.engine) break;
      if (typeof player.stepPlaybackRate === 'function') player.stepPlaybackRate(id === 'faster' ? 1 : -1);
      break;
    case 'normalSpeed':
      if (player.engine) { setRate(1); player.engine.play(); }
      break;
    case 'setEnd':
    case 'picture':
    case 'rename':
      if (!press($('obsPanel').hidden ? null : $('obsPanel').querySelector(`[data-action="${id}"]`))) status('Select an annotation first.');
      break;
    case 'toMap':
      if (!press($('toMap'))) status('Show on map works when the video was opened from the Dive map.');
      break;
    case 'fish':
    case 'invert':
    case 'habitat':
      toggleKind(id);
      break;
    case 'panel': setPanelOpen(!panelOpen); break;
    default: break;
  }
}

createShuttle({ button: $('shuttleButton'), dialog: $('shuttleDialog') }, {
  step: stepFrames,
  speed(rate) {
    if (!player.engine) return;
    if (!rate) {
      // Let go: paused, and the next play at normal speed.
      player.engine.pause();
      setRate(1);
      return;
    }
    setRate(rate);
    player.engine.play();
  },
  run: runAction,
  load: () => MarpApi.preference('video.shuttle'),
  store: (value) => MarpApi.savePreference('video.shuttle', value)
    .catch((error) => status(`The ShuttleXpress set-up was not saved: ${error.message}`)),
  reset: () => MarpApi.forgetPreference('video.shuttle')
    .then(() => status('ShuttleXpress buttons back to the default.'))
    .catch((error) => status(`The ShuttleXpress buttons were not reset: ${error.message}`)),
  typing: typingIn
});

setPanelOpen(panelOpen, { remember: false });

/* ------------------------------------------------------- the biologists' walkthrough (#418) */

/*
 * The perspective guide (walkthrough, 2026-12-30): the old program's trapezoid laid over the
 * picture, showing processors where on the screen to count (grid.png, at the same 60 %
 * strength, stretched to the picture). On or off from the player's settings, kept on the
 * person's account.
 */
const guide = document.createElement('img');
guide.className = 'inspect-guide';
guide.src = '/apps/marp-mosaic-review/styles/images/perspective-guide.png';
guide.alt = '';
guide.hidden = true;
$('boxes').insertAdjacentElement('beforebegin', guide);
function placeGuide() {
  if (guide.hidden) return;
  const canvas = playerRoot.querySelector('.marp-canvas');
  const area = canvas && canvas.closest('.marp-viewport');
  if (!canvas || !area || !canvas.width || !canvas.height) return;
  const host = guide.offsetParent || playerRoot;
  const frame = host.getBoundingClientRect();
  const r = area.getBoundingClientRect();
  // The picture inside its area, as it is fitted there: the guide covers the picture, not the bars.
  const scale = Math.min(r.width / canvas.width, r.height / canvas.height);
  const w = canvas.width * scale;
  const h = canvas.height * scale;
  Object.assign(guide.style, { left: `${r.left - frame.left + (r.width - w) / 2}px`, top: `${r.top - frame.top + (r.height - h) / 2}px`, width: `${w}px`, height: `${h}px` });
}
const guideOption = document.createElement('label');
guideOption.className = 'marp-guide-option';
guideOption.title = 'The trapezoid showing where on the screen to look, as the old program drew it';
const guideBox = document.createElement('input');
guideBox.type = 'checkbox';
guideOption.append(guideBox, document.createTextNode(' Perspective guide'));
videoAbout.insertAdjacentElement('afterend', guideOption);
function showGuide(on, { save = false } = {}) {
  guide.hidden = !on;
  guideBox.checked = Boolean(on);
  placeGuide();
  if (save) MarpApi.savePreference('video.guide', Boolean(on)).catch(() => {});
}
guideBox.addEventListener('change', () => showGuide(guideBox.checked, { save: true }));
MarpApi.preference('video.guide').then((on) => showGuide(Boolean(on))).catch(() => {});
window.addEventListener('resize', placeGuide);
$('player').addEventListener('marpzoom', placeGuide);
document.addEventListener('fullscreenchange', () => requestAnimationFrame(placeGuide));
// The picture's size is known once a frame is drawn: place it then, and whenever it changes.
setInterval(placeGuide, 1000);

/*
 * Hide the controls (walkthrough, 2026-12-30): the timelines, the scrub bar and every button
 * at the foot go out of sight, leaving only the menu button, so the bottom of the picture can be
 * seen. From the menu's tools, kept on the person's account.
 */
const hideButton = document.createElement('button');
hideButton.type = 'button';
hideButton.className = 'inspect-hide-controls';
function hideControls(on, { save = false } = {}) {
  playerRoot.classList.toggle('controls-hidden', Boolean(on));
  hideButton.setAttribute('aria-pressed', String(Boolean(on)));
  hideButton.textContent = on ? 'Show the controls' : 'Hide the controls';
  hideButton.title = on ? 'Bring back the timelines, scrub bar and buttons under the video' : 'Hide the timelines, scrub bar and buttons under the video, leaving only the menu button';
  if (save) MarpApi.savePreference('video.controlsHidden', Boolean(on)).catch(() => {});
}
hideButton.addEventListener('click', () => hideControls(!playerRoot.classList.contains('controls-hidden'), { save: true }));
side.toolsSlot.append(hideButton);
hideControls(false);
MarpApi.preference('video.controlsHidden').then((on) => hideControls(Boolean(on))).catch(() => {});

/*
 * Trickplay (walkthrough, 2026-12-30): Jellyfin's thumbnail sheets, shown over the scrub bar
 * while the pointer is on it or dragging it, as the old program showed them. The sheets are
 * listed in tiles.m3u8 (#EXT-X-TILES: each thumbnail's size, the sheet's columns and rows, and
 * the seconds each thumbnail stands for); fetched through MARP's address for the video server.
 */
const TRICK_WIDTH = 320;
const trick = { itemId: null, info: null, asked: null };
const trickBox = document.createElement('div');
trickBox.className = 'inspect-trick';
trickBox.hidden = true;
const trickPicture = document.createElement('div');
trickPicture.className = 'inspect-trick-picture';
const trickTime = document.createElement('div');
trickTime.className = 'inspect-trick-time';
trickBox.append(trickPicture, trickTime);
playerRoot.appendChild(trickBox);
async function trickplayOf(itemId) {
  const client = player.jellyfinClient;
  if (!itemId || !client || !client.serverUrl || !client.accessToken) return null;
  const base = new URL(String(client.serverUrl).replace(/\/?$/, '/'), window.location.origin);
  const list = new URL(`Videos/${encodeURIComponent(itemId)}/Trickplay/${TRICK_WIDTH}/tiles.m3u8?MediaSourceId=${encodeURIComponent(itemId)}&api_key=${encodeURIComponent(client.accessToken)}`, base);
  const r = await fetch(list, { credentials: 'same-origin' });
  if (!r.ok) return null;
  const text = await r.text();
  const tiles = /#EXT-X-TILES:([^\r\n]+)/.exec(text);
  if (!tiles) return null;
  const field = (name) => (new RegExp(`${name}=([^,\\s]+)`).exec(tiles[1]) || [])[1];
  const [w, h] = String(field('RESOLUTION') || '').split('x').map(Number);
  const [cols, rows] = String(field('LAYOUT') || '').split('x').map(Number);
  const every = Number(field('DURATION'));
  const sheets = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).map((l) => {
    const u = new URL(l, list);
    if (!u.searchParams.has('api_key') && !/apikey/i.test(u.search)) u.searchParams.set('api_key', client.accessToken);
    return u.href;
  });
  if (![w, h, cols, rows, every].every((x) => x > 0) || !sheets.length) return null;
  return { w, h, cols, rows, every, sheets };
}
/* Sheet `n`: as listed, or named as the first one is -- Jellyfin lists only the first sheet of
   some videos, and the old program worked out the rest by name the same way. */
function sheetUrl(info, n) {
  if (n < info.sheets.length) return info.sheets[n];
  return info.sheets[0].replace(/\/0\.jpg(?=\?|$)/, `/${n}.jpg`);
}
function trickAt(clientX) {
  const track = playerRoot.querySelector('.marp-scrub-track');
  const length = player.engine && player.engine.duration;
  if (!track || !showing || !Number.isFinite(length) || length <= 0) { trickBox.hidden = true; return; }
  const itemId = showing.video.jellyfin_item_id;
  if (trick.itemId !== itemId) {
    trick.itemId = itemId;
    trick.info = null;
    trick.asked = trickplayOf(itemId).then((info) => {
      if (trick.itemId !== itemId) return;
      trick.info = info;
      // Every sheet fetched now, so the first look at each is not blank while it loads.
      const length = player.engine && player.engine.duration;
      const count = info && Number.isFinite(length) ? Math.ceil(length / (info.cols * info.rows * info.every)) : (info ? info.sheets.length : 0);
      for (let i = 0; i < count; i += 1) { const img = new Image(); img.src = sheetUrl(info, i); }
    }).catch(() => {});
  }
  const r = track.getBoundingClientRect();
  const f = Math.min(1, Math.max(0, (clientX - r.left) / r.width));
  const t = f * length;
  const info = trick.info;
  trickPicture.hidden = !info;
  if (info) {
    const index = Math.floor(t / info.every);
    const perSheet = info.cols * info.rows;
    const sheet = Math.floor(index / perSheet);
    const local = index - sheet * perSheet;
    const scale = 200 / info.w;
    Object.assign(trickPicture.style, {
      width: `${info.w * scale}px`, height: `${info.h * scale}px`,
      backgroundImage: `url("${sheetUrl(info, sheet)}")`,
      backgroundSize: `${info.cols * info.w * scale}px ${info.rows * info.h * scale}px`,
      backgroundPosition: `${-(local % info.cols) * info.w * scale}px ${-Math.floor(local / info.cols) * info.h * scale}px`
    });
  }
  const at = clockAt(clock, t);
  trickTime.textContent = at ? at.slice(11, 19) : positionText(t).slice(0, 8);
  trickBox.hidden = false;
  const host = trickBox.offsetParent || playerRoot;
  const frame = host.getBoundingClientRect();
  const width = trickBox.offsetWidth || 200;
  trickBox.style.left = `${Math.min(frame.width - width - 4, Math.max(4, clientX - frame.left - width / 2))}px`;
  trickBox.style.top = `${r.top - frame.top - trickBox.offsetHeight - 8}px`;
}
{
  const track = playerRoot.querySelector('.marp-scrub-track');
  let dragging = false;
  if (track) {
    track.addEventListener('pointermove', (e) => trickAt(e.clientX));
    track.addEventListener('pointerdown', (e) => { dragging = true; trickAt(e.clientX); });
    track.addEventListener('pointerleave', () => { if (!dragging) trickBox.hidden = true; });
    window.addEventListener('pointermove', (e) => { if (dragging) trickAt(e.clientX); });
    window.addEventListener('pointerup', () => { dragging = false; trickBox.hidden = true; });
  }
}
