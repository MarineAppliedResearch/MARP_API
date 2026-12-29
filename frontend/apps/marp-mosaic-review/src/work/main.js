/**
 * The start screen (#418): pick a project, dive, line and session types, resume or make the
 * person's sessions, pick the recording, and open the video page on it with them.
 */
import { MarpApi } from '../api/index.js';
import { $ } from '../ui/dom.js';
import {
  SESSION_TYPES, sessionsOnLine, startPlan, newSession, recordingName, videosOf, videoRequest
} from '../model/work-start.js';

const VIDEO_WINDOW_NAME = 'marp-work-video';
const REMEMBER = 'marp-work-start';

const state = {
  me: null,
  projects: new Map(),
  project: null,
  sessions: [],
  types: new Set(['Fish']),
  video: null,
  opened: null
};

/* The last project and session types, so a biologist's next line starts where they left off. */
try {
  const saved = JSON.parse(localStorage.getItem(REMEMBER) || 'null');
  if (saved && Array.isArray(saved.types)) state.types = new Set(saved.types);
  if (saved && saved.project) $('#project').value = saved.project;
} catch { /* No storage: the defaults. */ }

function remember() {
  try {
    localStorage.setItem(REMEMBER, JSON.stringify({ project: $('#project').value, types: [...state.types] }));
  } catch { /* Not kept, which costs one choice next time. */ }
}

function say(text, bad = false) {
  $('#status').textContent = text || '';
  $('#status').classList.toggle('bad', bad);
}

const cell = (text, className) => {
  const td = document.createElement('td');
  td.textContent = text ?? '';
  if (className) td.className = className;
  return td;
};

const button = (text, pressed, onClick, title) => {
  const b = document.createElement('button');
  b.type = 'button';
  b.textContent = text;
  if (pressed != null) b.setAttribute('aria-pressed', String(pressed));
  if (title) b.title = title;
  b.addEventListener('click', onClick);
  return b;
};

const dive = () => $('#dive').value.trim();
const line = () => $('#line').value.trim();
const typeLabel = (type) => (SESSION_TYPES.find((t) => t.type === type) || { label: type }).label;

function plan() {
  if (!state.me || !state.project || !dive() || !line()) return [];
  return startPlan({ sessions: state.sessions, dive: dive(), line: line(), userId: state.me.user_id, types: [...state.types] });
}

function drawTypes() {
  const box = $('#types');
  box.replaceChildren(...SESSION_TYPES.map(({ type, label }) => button(label, state.types.has(type), () => {
    if (state.types.has(type)) state.types.delete(type); else state.types.add(type);
    remember();
    draw();
  })));
}

function drawLine() {
  const rows = state.project && dive() && line() ? sessionsOnLine(state.sessions, dive(), line()) : [];
  $('#lineCount').textContent = rows.length ? String(rows.length) : '';
  const body = $('#lineSessions');
  if (!rows.length) {
    const tr = document.createElement('tr');
    tr.className = 'empty';
    const td = cell(state.project && dive() && line() ? 'None yet' : 'Choose a project, dive and line');
    td.colSpan = 5;
    tr.append(td);
    body.replaceChildren(tr);
    return;
  }
  body.replaceChildren(...rows.map((s) => {
    const tr = document.createElement('tr');
    if (state.me && s.user_id === state.me.user_id) tr.className = 'mine';
    const by = s.user ? (s.user.name || s.user.username) : '';
    tr.append(cell(String(s.session_id)), cell(typeLabel(s.type)), cell(by),
      cell(String(s.createdAt || '').slice(0, 10)), cell(String(s.observationCount ?? 0), 'num'));
    return tr;
  }));
}

function drawPlan(steps) {
  $('#plan').replaceChildren(...steps.map(({ type, resume }) => {
    const chip = document.createElement('span');
    chip.className = resume ? 'resume' : 'new';
    chip.textContent = resume ? `${typeLabel(type)} · resume ${resume.session_id}` : `${typeLabel(type)} · new`;
    return chip;
  }));
}

function chooseVideo(name) {
  state.video = name;
  $('#videoChosen').textContent = name || '';
  for (const b of document.querySelectorAll('.work-videos button')) b.setAttribute('aria-pressed', String(b.dataset.video === name));
  drawStart();
}

const videoButton = (name, title) => {
  const b = button(name, name === state.video, () => chooseVideo(name), title);
  b.dataset.video = name;
  return b;
};

function drawLastVideos(steps) {
  const last = videosOf(steps.map((s) => s.resume).filter(Boolean));
  $('#lastVideos').replaceChildren(...last.map((name) => videoButton(name, 'A video these sessions were working in')));
  // A resumed line opens on its video unless another was chosen.
  if (!state.video && last.length) chooseVideo(last[0]);
}

function drawStart() {
  const steps = plan();
  $('#start').disabled = !(steps.length && state.video);
}

function draw() {
  drawTypes();
  drawLine();
  const steps = plan();
  drawPlan(steps);
  drawLastVideos(steps);
  drawStart();
}

async function chooseProject() {
  const project = state.projects.get($('#project').value.trim()) || null;
  if (project === state.project) return;
  state.project = project;
  state.sessions = [];
  draw();
  if (!project) return;
  remember();
  say('Reading the project\'s sessions…');
  try {
    const sessions = await MarpApi.projectSessions(project.project_id);
    if (state.project !== project) return;
    state.sessions = Array.isArray(sessions) ? sessions : [];
    say('');
  } catch (error) {
    say(`The sessions could not be read: ${error.message}`, true);
  }
  draw();
}

async function searchVideos(event) {
  event.preventDefault();
  const text = $('#videoText').value.trim();
  if (!text) return;
  say('Searching the video server…');
  try {
    const items = await MarpApi.searchVideos(text);
    const names = [...new Set(items.map(recordingName).filter(Boolean))];
    $('#videoResults').replaceChildren(...names.map((name) => videoButton(name)));
    say(names.length ? '' : 'No recording matches.');
  } catch (error) {
    say(`The video server could not be searched: ${error.message}`, true);
  }
}

function openVideo() {
  if (!state.opened) return;
  const hash = encodeURIComponent(JSON.stringify(videoRequest(state.opened)));
  window.open(`./inspect.html#${hash}`, VIDEO_WINDOW_NAME);
}

async function start() {
  const steps = plan();
  if (!steps.length || !state.video) return;
  $('#start').disabled = true;
  const ids = [];
  try {
    for (const { type, resume } of steps) {
      if (resume) { ids.push(resume.session_id); continue; }
      say(`Making the ${typeLabel(type)} session…`);
      const made = await MarpApi.createSession(newSession({
        projectId: state.project.project_id, userId: state.me.user_id, dive: dive(), line: line(), type
      }));
      if (!made || !Number.isInteger(made.session_id)) throw new Error(`the ${typeLabel(type)} session was not made`);
      ids.push(made.session_id);
    }
  } catch (error) {
    say(`Could not start: ${error.message}`, true);
    drawStart();
    return;
  }
  state.opened = { videoSource: state.video, sessionIds: ids };
  openVideo();
  $('#reopen').hidden = false;
  say(`Working in session${ids.length > 1 ? 's' : ''} ${ids.join(', ')}.`);
  // Read again, so the line shows the sessions just made and a second start resumes them.
  try { state.sessions = await MarpApi.projectSessions(state.project.project_id); } catch { /* Shown as before. */ }
  draw();
}

async function load() {
  draw();
  try {
    state.me = await MarpApi.whoami();
  } catch (error) {
    say(`Sign in to MARP first: ${error.message}`, true);
    return;
  }
  if (!state.me) { say('Sign in to MARP first.', true); return; }
  $('#who').textContent = state.me.name || state.me.username || '';
  try {
    const projects = await MarpApi.projects();
    const list = (Array.isArray(projects) ? projects : []).slice().sort((a, b) => String(a.name).localeCompare(String(b.name)));
    state.projects = new Map(list.map((p) => [String(p.name).trim(), p]));
    $('#projects').replaceChildren(...list.map((p) => { const o = document.createElement('option'); o.value = String(p.name).trim(); return o; }));
  } catch (error) {
    say(`The projects could not be read: ${error.message}`, true);
  }
  await chooseProject();
  draw();
}

$('#project').addEventListener('change', chooseProject);
$('#project').addEventListener('input', chooseProject);
for (const id of ['#dive', '#line']) $(id).addEventListener('input', () => { state.video = null; $('#videoChosen').textContent = ''; draw(); });
$('#videoSearch').addEventListener('submit', searchVideos);
$('#start').addEventListener('click', start);
$('#reopen').addEventListener('click', openVideo);

load();
