/**
 * The Contour ShuttleXpress on the video page (#415), through WebHID in Chrome and Edge.
 *
 * - **Jog wheel:** a frame per click, either way.
 * - **Shuttle ring:** a speed either way; let go and it pauses.
 * - **Five buttons:** each does what the person has chosen, saved on their account so it
 *   follows them to any machine.
 *
 * The browser asks once, from a click, whether the page may use the device; after that it
 * opens by itself whenever the page loads or the device is plugged in.
 *
 * **Contour's own driver** is installed on the review machines and can turn the device into
 * keystrokes. A keystroke arriving just after a report from the device is taken to be the
 * driver's echo of it and dropped, so one turn of the wheel never acts twice.
 */

import { CONTOUR_VENDOR, SHUTTLE_ACTIONS, DEFAULT_BUTTONS, readReport, jogClicks, ringSpeed, pressed, buttonSetup } from '../model/shuttle.js';

/* A keystroke this soon after a report is the driver's echo of it. */
const ECHO_MS = 150;

/**
 * @param {Object} parts
 * @param {HTMLButtonElement} parts.button - Opens and closes the set-up.
 * @param {HTMLElement} parts.dialog - Where the set-up is drawn.
 * @param {Object} host
 * @param {Function} host.step - `(frames)`: pause and move that many frames.
 * @param {Function} host.speed - `(rate)`: play at that speed, or pause at 0.
 * @param {Function} host.run - `(actionId)`: do what a button is set to do.
 * @param {Function} host.load - Resolves to the saved set-up's value, or null.
 * @param {Function} host.store - `(value)`: save the set-up.
 * @param {Function} host.reset - Forget the person's own set-up, so the default applies.
 * @param {Function} host.typing - `(target)`: whether a key is aimed at something being typed into.
 * @returns {Object} `{ connected }`.
 */
export function createShuttle({ button, dialog }, host) {
  const hid = typeof navigator !== 'undefined' ? navigator.hid : null;
  let setup = buttonSetup(null);
  let device = null;
  let last = { jog: null, ring: 0, buttons: null };
  let lastReportAt = -Infinity;

  /* ------------------------------------------------------------ the set-up */

  const state = document.createElement('p');
  state.className = 'shuttle-state';
  const connect = document.createElement('button');
  connect.type = 'button';
  connect.className = 'shuttle-connect';
  connect.textContent = 'Connect ShuttleXpress';
  const live = document.createElement('p');
  live.className = 'shuttle-live';
  live.setAttribute('aria-live', 'polite');
  const choices = document.createElement('div');
  choices.className = 'shuttle-buttons';
  const selects = setup.map((_, i) => {
    const label = document.createElement('label');
    label.textContent = `Button ${i + 1}`;
    const select = document.createElement('select');
    for (const action of SHUTTLE_ACTIONS) select.append(new Option(action.label, action.id));
    select.addEventListener('change', () => {
      setup = selects.map((s) => s.value);
      host.store({ buttons: setup });
    });
    label.append(select);
    choices.append(label);
    return select;
  });
  // Back to the default buttons, which everyone has until they choose their own.
  const reset = document.createElement('button');
  reset.type = 'button';
  reset.className = 'shuttle-reset';
  reset.textContent = 'Reset buttons to default';
  reset.addEventListener('click', () => {
    setup = [...DEFAULT_BUTTONS];
    showSetup();
    host.reset();
  });
  const note = document.createElement('p');
  note.className = 'shuttle-note';
  note.textContent = 'Jog wheel: a frame per click. Ring: speed either way; let go to pause. Buttons are numbered left to right; press one to see its number below.';
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'shuttle-close';
  close.setAttribute('aria-label', 'Close');
  close.textContent = '×';
  close.addEventListener('click', () => { dialog.hidden = true; });
  const heading = document.createElement('strong');
  heading.textContent = 'ShuttleXpress';
  const top = document.createElement('div');
  top.className = 'shuttle-head';
  top.append(heading, close);
  dialog.append(top, state, connect, choices, reset, live, note);

  function showSetup() {
    selects.forEach((select, i) => { select.value = setup[i]; });
  }

  function say(text, problem = false) {
    state.textContent = text;
    state.classList.toggle('problem', problem);
  }

  button.addEventListener('click', () => {
    dialog.hidden = !dialog.hidden;
  });

  if (!hid) {
    say('The ShuttleXpress needs Chrome or Edge on a computer.', true);
    connect.hidden = true;
    choices.hidden = true;
    reset.hidden = true;
    return { connected: () => false };
  }

  /* ------------------------------------------------------------ the device */

  /* Another of the session's windows with the focus passes the device's reports here and acts on
     none itself (walkthrough, 2026-12-30); this window's own are then left alone, or each turn
     would act twice. With no MARP window focused, this one acts, as it always did. */
  let otherFocused = null;
  if (typeof BroadcastChannel !== 'undefined') {
    new BroadcastChannel('marp-work').addEventListener('message', (e) => {
      const m = e.data;
      if (!m) return;
      if (m.type === 'workFocus') otherFocused = m.focused ? m.who : (otherFocused === m.who ? null : otherFocused);
      if (m.type === 'shuttleReport' && Array.isArray(m.bytes) && !document.hasFocus()) {
        otherFocused = m.who;
        lastReportAt = performance.now();
        handle(m.bytes);
      }
    });
  }
  window.addEventListener('focus', () => { otherFocused = null; });

  function onReport(event) {
    if (!document.hasFocus() && otherFocused) { lastReportAt = performance.now(); return; }
    handle(event.data);
  }
  function handle(data) {
    const report = readReport(data);
    if (!report) return;
    lastReportAt = performance.now();
    const clicks = jogClicks(last.jog, report.jog);
    if (clicks) host.step(clicks);
    if (report.ring !== last.ring) host.speed(ringSpeed(report.ring));
    const down = pressed(last.buttons, report.buttons);
    for (const i of down) host.run(setup[i]);
    // What it last did, so a person can tell which button is which.
    if (down.length) live.textContent = `Button ${down[0] + 1}: ${SHUTTLE_ACTIONS.find((a) => a.id === setup[down[0]]).label}`;
    else if (report.ring !== last.ring) live.textContent = report.ring ? `Ring ${report.ring > 0 ? '+' : ''}${report.ring}` : 'Ring at rest: paused';
    else if (clicks) live.textContent = `Jog ${clicks > 0 ? '+' : ''}${clicks} frame${Math.abs(clicks) === 1 ? '' : 's'}`;
    last = { jog: report.jog, ring: report.ring, buttons: report.buttons };
  }

  async function open(chosen) {
    if (!chosen || chosen.vendorId !== CONTOUR_VENDOR) return;
    try {
      if (!chosen.opened) await chosen.open();
    } catch (error) {
      say(`The ${chosen.productName || 'device'} could not be opened: another program may be holding it. `
        + 'If Contour\'s ShuttleDevice software is running, give the browser a profile that sends nothing, or close it.', true);
      return;
    }
    if (device && device !== chosen) device.removeEventListener('inputreport', onReport);
    device = chosen;
    last = { jog: null, ring: 0, buttons: null };
    device.addEventListener('inputreport', onReport);
    say(`Connected: ${device.productName || 'ShuttleXpress'}`);
    connect.hidden = true;
    button.classList.add('connected');
  }

  connect.addEventListener('click', async () => {
    try {
      const [chosen] = await hid.requestDevice({ filters: [{ vendorId: CONTOUR_VENDOR }] });
      if (chosen) await open(chosen);
    } catch (error) {
      say(`Not connected: ${error.message}`, true);
    }
  });

  hid.addEventListener('connect', (event) => open(event.device));
  hid.addEventListener('disconnect', (event) => {
    if (event.device !== device) return;
    device = null;
    say('Unplugged. Plug it back in and it reconnects.');
    connect.hidden = false;
    button.classList.remove('connected');
  });

  /* The driver's keystroke echo of a report, dropped before the player sees it. */
  window.addEventListener('keydown', (event) => {
    if (!device || performance.now() - lastReportAt > ECHO_MS || host.typing(event.target)) return;
    event.stopImmediatePropagation();
    event.preventDefault();
  }, true);

  say('Not connected.');
  // Allowed before: open it now, without asking again.
  hid.getDevices().then((devices) => open(devices.find((d) => d.vendorId === CONTOUR_VENDOR))).catch(() => {});
  Promise.resolve(host.load()).then((value) => { setup = buttonSetup(value); showSetup(); }).catch(() => showSetup());
  showSetup();

  return { connected: () => Boolean(device) };
}
