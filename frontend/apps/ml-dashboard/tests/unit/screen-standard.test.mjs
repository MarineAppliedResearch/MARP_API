/**
 * What every screen does without being asked.
 *
 * Isaac, on the Models tab: *"this page doesn't tell me how long since the last update or
 * anything, why do i have to keep defining all this shit for every single tab?"*
 *
 * The audit behind that found freshness missing on all seven screens and live updating on
 * five of them — because each had been built on the screen he happened to be looking at
 * when he found it missing. These pin the floor from `DESIGN.md`, *What every screen does
 * without being asked*, on the screens that had none of it.
 *
 * @author Isaac Travers
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { drawScreen } from './screen.mjs';

/** A job as the list returns it. */
const job = (id, state, extra = {}) => ({
  id,
  kind: 'inference',
  state,
  priority: 0,
  attempts_made: 1,
  max_attempts: 3,
  spec: { session: { session_id: 1 }, model: { ml_model_id: 7 } },
  progress_done: null,
  progress_total: null,
  created_at: '2026-10-27T09:00:00.000Z',
  updated_at: '2026-10-27T09:00:00.000Z',
  ...extra,
});

/**
 * A worker, in the shape  really returns.
 *
 * **Read off the running API rather than imagined.** The first version of this fixture
 * was invented — `status`, `gpu_name`, `gpu_memory_mb` — and the screen rendered its
 * error state, so the test would have asserted against a broken page rather than a
 * feature. The real row carries `state` and `activity` beside each other, the GPU inside
 * `capabilities` as `gpu` and `vram_mb`, and `attempts` as the live leases.
 *
 * Same mistake as the Produces column, one layer down: a fixture that agrees with what I
 * expected instead of with the API.
 */
const worker = (id, name, seenMinutesAgo, extra = {}) => ({
  worker_id: id,
  name,
  state: 'online',
  activity: 'idle',
  slot_count: 1,
  worker_version: '0.1.9',
  capabilities: { gpu: 'RTX 4090', vram_mb: 24576, slots: 1 },
  enrolled_at: '2026-10-01T00:00:00.000Z',
  last_seen_at: new Date(Date.now() - seenMinutesAgo * 60000).toISOString(),
  attempts: [],
  ...extra,
});

/** Run the screen own 5s poll once, and let what it starts settle. */
async function poll(screen) {
  /* The watcher schedules while the screen is still rendering, so there is no moment in
     which a test could intercept the timer -- and waiting five real seconds per
     assertion would make this tier slow enough that nobody runs it. `pollScreenNow` is
     the seam, the way `detail.redraw` is one on a row. */
  await screen.window.pollScreenNow();

  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
}

test('Jobs keeps itself current, writing into the rows it already has', async (t) => {
  /* **The screen somebody leaves open while work runs**, and until this it was a
     snapshot of whenever the tab was opened. */
  let state = 'leased';

  const screen = await drawScreen('jobs.html', {
    listJobs: async () => ({ jobs: [job(900, state)], total: 1, limit: 500, offset: 0 }),
    listSessions: async () => [],
    listWorkers: async () => [],
  });

  t.after(screen.close);

  const row = screen.document.querySelector('table#jobs tbody tr[data-job="900"]');

  assert.ok(row, 'the row drew');
  assert.match(row.querySelector('.jstatus').textContent, /Running/);

  state = 'succeeded';
  await poll(screen);

  assert.match(row.querySelector('.jstatus').textContent, /Done/, 'the poll brought the new state');
  assert.equal(screen.document.querySelector('table#jobs tbody tr[data-job="900"]'), row,
    'into the same row, not a rebuilt one');
});

test('Jobs stops asking when nothing is left to watch', async (t) => {
  /* Seven tabs open must not be seven pollers. A screen of finished work makes no
     requests at all. */
  let reads = 0;

  const screen = await drawScreen('jobs.html', {
    /* The header's three live counters read this endpoint too, with `limit: 1`, and the
       Completed card asks for what finished in its range (#284). The table's own read is
       the paged one with neither, and not the `leased` read of every running job. */
    listJobs: async (query) => {
      if (query && query.limit === 500 && !query.finished_after && !query.state) reads += 1;
      return { jobs: [job(901, 'succeeded')], total: 1, limit: 500, offset: 0 };
    },
    listSessions: async () => [],
    listWorkers: async () => [],
  });

  t.after(screen.close);

  /* The header's live counters read the job list too, with limit 1. The table's own
     read is the paged one. */
  assert.equal(reads, 1, 'the table read once, on load');

  const scheduled = [];
  const real = screen.window.setTimeout;

  screen.window.setTimeout = (fn, delay) => { scheduled.push(delay); return real(fn, delay); };

  await new Promise((resolve) => real(resolve, 40));

  assert.ok(!scheduled.includes(5000),
    `a settled screen schedules no poll (saw ${scheduled.join(', ') || 'nothing'})`);
});

test('every screen says when MARP last answered', async (t) => {
  /* The thing Isaac asked for by name, and the reason it lives in `request()` rather
     than in any screen: a screen cannot forget to report what it is not asked to. */
  for (const page of ['jobs.html', 'workers.html', 'models.html', 'training.html']) {
    const screen = await drawScreen(page, {
      listJobs: async () => ({ jobs: [], total: 0, limit: 500, offset: 0 }),
      listWorkers: async () => [],
      listModels: async () => [],
      listDatasets: async () => [],
      listSessions: async () => [],
      listTrainingRuns: async () => [],
    });

    const label = screen.document.querySelector('[data-freshness]');

    assert.ok(label, `${page} has the freshness label`);
    assert.match(label.textContent, /updated|reading/, `${page} says how fresh it is`);

    screen.close();
  }
});

test('the pool says a worker went quiet, without closing an expanded one', async (t) => {
  /* **A pool screen that does not move is the one that misleads most**: a worker going
     offline looks exactly like one that was offline when the tab was opened. Only the
     pill and the heartbeat are written — a name or a GPU changes when a machine is
     reconfigured, not under a reader's eyes, and rewriting the row would close an
     expansion for nothing. */
  let seen = 1;
  let activity = 'busy';

  const screen = await drawScreen('workers.html', {
    listWorkers: async () => [worker(5, 'rig-01', seen, { activity })],
    listJobs: async () => ({ jobs: [], total: 0, limit: 500, offset: 0 }),
    listSessions: async () => [],
  });

  t.after(screen.close);

  const row = screen.document.querySelector('table#workers tbody tr[data-worker="5"]');

  assert.ok(row, 'the worker drew');
  assert.match(row.querySelector('.jstatus').textContent, /Busy/i);

  row.querySelector('.exbtn').click();

  /* `data-sort` rather than the text: `sinceText` rounds against the data layer's fixed
     present, so two timestamps minutes apart can read the same while the cell has
     genuinely been rewritten. The sort key is the value itself. */
  const before = row.querySelector('.whb').dataset.sort;

  seen = 9;
  activity = 'offline';
  await poll(screen);

  assert.match(row.querySelector('.jstatus').textContent, /Offline/i, 'the pill followed');
  assert.notEqual(row.querySelector('.whb').dataset.sort, before, 'and so did the heartbeat');
  assert.equal(screen.document.querySelector('table#workers tbody tr[data-worker="5"]'), row,
    'the same row, so an expanded one stays open');
  assert.equal(row.getAttribute('aria-expanded'), 'true', 'and it is still open');
});

test('Jobs says when something last happened, not only when it arrived', async (t) => {
  /* **`gpu_jobs.updated_at` does not move while a job runs.** Nothing on the heartbeat
     path writes the job row, so for job 21782 it sat at the instant of creation while
     the worker reported progress every sixty seconds. Submitted answers when it arrived;
     this column has to answer whether anything has happened since, which means the later
     of the row's own timestamp and the latest heartbeat. */
  const beat = '2026-10-27T11:30:00.000Z';

  const screen = await drawScreen('jobs.html', {
    listJobs: async () => ({
      jobs: [job(910, 'leased', { created_at: '2026-10-27T09:00:00.000Z', updated_at: '2026-10-27T09:00:00.000Z', last_heartbeat_at: beat })],
      total: 1,
      limit: 500,
      offset: 0,
    }),
    listSessions: async () => [],
    listWorkers: async () => [],
  });

  t.after(screen.close);

  const row = screen.document.querySelector('table#jobs tbody tr[data-job="910"]');

  assert.equal(row.querySelector('.jseen').dataset.sort, beat,
    'the heartbeat, which is newer than the job row');
  assert.notEqual(row.querySelector('.jseen').dataset.sort, row.querySelector('.jtime').dataset.sort,
    'and not the same answer as Submitted');
});

test('a worker mid-job does not read as quieter than an idle one', async (t) => {
  /* Workers already had this column under a better name — *Last heard* is what Updated
     means for a machine — so the rule lands as a correction to which timestamp it reads
     rather than a thirteenth header. `last_seen_at` is the worker's own heartbeat; a
     running attempt's is the job's, and it can be the newer of the two. */
  const beat = new Date(Date.now() - 60000).toISOString();

  const screen = await drawScreen('workers.html', {
    listWorkers: async () => [worker(6, 'rig-02', 30, {
      activity: 'busy',
      /* The fields the row actually reads off an attempt, taken from the code rather
         than imagined — the corpus has no leased worker to copy one from. */
      attempts: [{
        id: 1,
        job_id: 21790,
        state: 'leased',
        slot_index: 0,
        last_heartbeat_at: beat,
        progress_done: 3,
        progress_total: 10,
        progress_unit: 'epochs',
      }],
    })],
    listJobs: async () => ({ jobs: [], total: 0, limit: 500, offset: 0 }),
    listSessions: async () => [],
  });

  t.after(screen.close);

  const cell = screen.document.querySelector('table#workers tbody tr[data-worker="6"] .whb');

  assert.equal(cell.dataset.sort, String(-Date.parse(beat)),
    'the running attempt is what it was last heard from');
});

test('a machine that is on and sampling shows what it reported, not a note', async (t) => {
  /* **Every clause of the note this replaces was false.** It said live load, temperature,
     power, CPU, system RAM and disk are not reported and that a worker sends its
     capabilities once at enrolment. The worker sends all of it on every poll, and
     `gpu_worker_samples` has been storing the GPU half every minute. The columns were
     empty because the service attached the reading to a running attempt only, and because
     the GPU name was read from `caps.gpu` — a key no worker version has ever sent.

     The shapes here are the ones ABYSS-fba6be1a really reports. */
  const screen = await drawScreen('workers.html', {
    listWorkers: async () => [worker(7, 'ABYSS-fba6be1a', 2, {
      worker_version: '0.1.9',
      capabilities: {
        slots: 1,
        cuda_devices: [{ name: 'NVIDIA GeForce RTX 4080 SUPER', index: 0, total_memory_bytes: 17170956288 }],
        resources: {
          cpu: { cpu_percent: 25.16, physical_cpu_count: 20, logical_cpu_count: 28 },
          memory: { used_bytes: 40750141440, total_bytes: 68470374400, percent_used: 59.5 },
          disk: { free_bytes: 219119099904, total_bytes: 1999210803200, percent_used: 89.04 },
        },
      },
      telemetry: {
        live: true,
        as_of: new Date(Date.now() - 30000).toISOString(),
        gpus: [{
          device_index: 0,
          name: 'NVIDIA GeForce RTX 4080 SUPER',
          gpu_utilization_percent: 29,
          memory_used_bytes: 1319424000,
          memory_total_bytes: 17171480576,
          memory_percent_used: 7.68,
          temperature_c: 35,
          power_usage_watts: 7.81,
        }],
      },
    })],
    listJobs: async () => ({ jobs: [], total: 0, limit: 500, offset: 0 }),
    listSessions: async () => [],
  });

  t.after(screen.close);

  const row = screen.document.querySelector('table#workers tbody tr[data-worker="7"]');

  assert.match(row.querySelector('.wgpu').textContent, /RTX 4080 SUPER/, 'the whole model number');
  assert.doesNotMatch(row.querySelector('.wgpu').textContent, /NVIDIA GeForce/,
    'without the two words every card in the pool shares');
  assert.equal(row.querySelector('.wgpu').getAttribute('title'), 'NVIDIA GeForce RTX 4080 SUPER',
    'which stays whole on the title');
  assert.match(row.querySelector('.wgpu').textContent, /16 GB/, 'and its VRAM');
  assert.match(row.querySelector('.wcpu').textContent, /29%/, 'GPU load');
  assert.match(row.querySelector('.wmem').textContent, /8%/, 'VRAM load');
  assert.match(row.querySelector('.wmodel').textContent, /35/, 'temperature');
  assert.match(row.querySelector('.wmodel').textContent, /8 W/, 'and power');

  /* Last heard must move with the clock. It read "0s ago" for every machine for ever,
     because the elapsed time was measured against the corpus's fixed 2026-10-14. */
  assert.match(row.querySelector('.whb').textContent, /2m ago/,
    'measured against the real clock, not the corpus present');

  const detail = row.nextElementSibling;

  assert.match(detail.textContent, /25%/, 'CPU in the expansion');
  assert.match(detail.textContent, /of 64 GB/, 'system RAM');
  assert.match(detail.textContent, /GB free/, 'and disk');
  assert.doesNotMatch(detail.textContent, /are not reported|gap 27/,
    'and no paragraph explaining away what the machine is plainly sending');
});

test('a machine last heard from days ago shows no live readings, and folds away', async (t) => {
  /* **Isaac, on the pool:** ABYSS, *offline, last heard 6d ago*, sitting next to **46°C
     and 123 W** — a six-day-old temperature presented as current. `gpu_worker_samples`
     keeps every sample for ever, so the newest row for a switched-off machine is the day
     it was switched off, and showing it in a column headed *GPU load* is a confident
     wrong answer rather than a missing one.

     The hardware facts stay: a card's name and its total VRAM do not go stale. */
  const sixDays = new Date(Date.now() - 6 * 86400000).toISOString();

  const screen = await drawScreen('workers.html', {
    listWorkers: async () => [
      worker(8, 'ABYSS', 6 * 24 * 60, {
        state: 'offline',
        activity: 'offline',
        capabilities: {
          cuda_devices: [{ name: 'NVIDIA GeForce RTX 4080 SUPER', index: 0, total_memory_bytes: 17170956288 }],
        },
        telemetry: {
          live: true,
          as_of: sixDays,
          gpus: [{ gpu_utilization_percent: 43, memory_used_bytes: 2147483648, memory_total_bytes: 17171480576, memory_percent_used: 11, temperature_c: 46, power_usage_watts: 123 }],
        },
      }),
      worker(9, 'rig-live', 1, { activity: 'idle' }),
    ],
    listJobs: async () => ({ jobs: [], total: 0, limit: 500, offset: 0 }),
    listSessions: async () => [],
  });

  t.after(screen.close);

  const old = screen.document.querySelector('table#workers tbody tr[data-worker="8"]');

  for (const [cell, what] of [['.wcpu', 'GPU load'], ['.wmem', 'VRAM'], ['.wmodel', 'temperature and power']]) {
    assert.ok(old.querySelector(`${cell} .dash`), `${what} is a dash, not a six-day-old number`);
  }

  assert.match(old.querySelector('.wcpu .dash').getAttribute('title'), /Last sampled/,
    'and it says when the last reading was, rather than that there was never one');

  /* The card and its VRAM are facts about the machine, not readings. */
  assert.match(old.querySelector('.wgpu').textContent, /RTX 4080 SUPER/);
  assert.match(old.querySelector('.wgpu').textContent, /16 GB/);

  /* Folded, with the count visible: a machine that silently vanished from a pool list is
     how somebody concludes it was de-enrolled. */
  assert.equal(old.dataset.gone, 'yes', 'the long-gone machine is marked');
  assert.equal(screen.document.querySelector('tr[data-worker="9"]').dataset.gone, undefined,
    'and the live one is not');

  const fold = screen.document.querySelector('[data-workers-fold]');

  assert.ok(fold, 'the count is on screen');
  assert.match(fold.textContent, /Show 1 machine not heard from in days/);
  assert.equal(fold.getAttribute('aria-expanded'), 'false');

  fold.click();

  assert.equal(screen.document.querySelector('[data-workers-fold]').getAttribute('aria-expanded'), 'true',
    'and pressing it opens them');
});

test('a worker opens onto its own readings, and says which it has none of', async (t) => {
  /* Isaac: *"the worker section should have a chart for every worker when you expand it
     showing its memory usage, cpu utilization, disk etc."*

     The GPU half has been sampled per minute for a while; `cpu`, `memory` and `disk` only
     exist on samples taken since the worker began sending them, which is almost none of
     what is stored. **A series of nulls is not a series of zeros** — a flat line along the
     floor would say this machine idled through hours it was switched off — so a chart with
     nothing measured says so instead of drawing one. */
  let asked = null;

  const screen = await drawScreen('workers.html', {
    listWorkers: async () => [worker(11, 'rig-03', 1, { activity: 'busy' })],
    listJobs: async () => ({ jobs: [], total: 0, limit: 500, offset: 0 }),
    listSessions: async () => [],
    workerSeries: async (id, window) => {
      asked = { id, window };
      return {
        at: ['2026-10-27T22:45:00.000Z', '2026-10-27T22:46:00.000Z', '2026-10-27T22:47:00.000Z'],
        gpu: [22, null, 29],
        vram: [7, 8, 9],
        temperature: [34, 35, 35],
        power: [7.6, 8.1, 7.8],
        cpu: [null, null, null],
        memory: [null, null, null],
        disk: [null, null, null],
      };
    },
  });

  t.after(screen.close);

  const head = screen.document.querySelector('table#workers tbody tr[data-worker="11"]');

  assert.equal(asked, null, 'nothing is read until the row is opened');

  head.querySelector('.exbtn').click();

  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));

  const into = head.nextElementSibling.querySelector('[data-worker-readings]');
  const heads = [...into.querySelectorAll('.evaluation-card h5')].map((h) => h.textContent.trim());

  assert.equal(asked.id, '11', 'read for this machine');
  assert.deepEqual(heads, ['GPU utilisation', 'VRAM in use', 'CPU', 'System memory',
    'Disk used', 'Temperature', 'Power']);

  const card = (title) => [...into.querySelectorAll('.evaluation-card')]
    .find((one) => one.querySelector('h5').textContent.trim() === title);

  /* Drawn by ECharts (#275): the slot keeps the option it was given. */
  const gpu = card('GPU utilisation').querySelector('[data-chart]');

  assert.ok(gpu?.marpChart, 'the GPU series draws');
  assert.deepEqual(gpu.marpOption.series[0].data.map((point) => point[1]), [22, null, 29],
    'the unmeasured minute is null, not zero');

  /* The gap in the middle is a break, not a line through zero. */
  const d = [...gpu.querySelectorAll('path')].find((path) => path.getAttribute('stroke-width') === '1.8').getAttribute('d');

  assert.equal((d.match(/M/g) || []).length, 2, 'the unmeasured minute breaks the line');

  assert.equal(card('CPU').querySelector('[data-chart]'), null, 'nothing drawn for CPU');
  assert.match(card('CPU').textContent, /Not reported in the last hour/,
    'and it says so rather than drawing a floor');
});
