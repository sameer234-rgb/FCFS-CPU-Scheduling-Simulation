// FCFS CPU scheduling simulator.
// The whole schedule is computed once from the input table. The screen is then
// just a view of that schedule at a chosen time t, so Play, Step, Back and the
// slider all use the same code and can never get out of sync.

const HUES = [42, 195, 345, 148, 272, 18, 222, 88, 312, 172];
const MAX_PROCESSES = HUES.length;

const PRESETS = {
  classic: [["P1", 0, 5], ["P2", 1, 3], ["P3", 2, 2]],
  convoy:  [["P1", 0, 20], ["P2", 1, 2], ["P3", 2, 2], ["P4", 3, 3]],
  idle:    [["P1", 0, 3], ["P2", 8, 2], ["P3", 9, 4]],
  tie:     [["P1", 0, 6], ["P2", 0, 4], ["P3", 0, 2], ["P4", 3, 5]]
};

const $ = id => document.getElementById(id);
const rowsEl = $("rows"), errorEl = $("error");
const track = $("track"), axis = $("axis"), arrivalsEl = $("arrivals");
const cursor = $("cursor"), ganttScroll = $("ganttScroll");

let sched = null;       // { procs, segs, events, total }
let t = 0;              // current simulation time
let prevT = 0;          // previous time for delta sounds/animations
let playing = false;
let timer = null;
let unit = 40;          // pixels per time unit in the Gantt chart
let segEls = [];        // [{s, seg, fill}] for the Gantt blocks
let resEls = [];        // [{p, tr, cells}] for result table cells
let prevRunId = null;
let prevEventCount = 0;
let prevDoneSet = new Set();
let prevReadySet = new Set();
let prevLaterSet = new Set();
let hoveredPid = null;

// ---------- Cohesive CC0 UI sound engine (uisfx: Studio / Glass / Zen) ----------
// 3 studio-designed sonic personalities saved locally as tiny MP3s.
// Every lifecycle stage plays its own distinct semantic sound from the same
// family, scheduled on rhythmic subdivisions of the current simulation beat.

const Sound = (() => {
  const PACKS = ["studio", "glass", "zen"];
  const FILES = {
    arrive:   "queued.mp3",
    dispatch: "start.mp3",
    tickBusy: "progress-step.mp3",
    tickIdle: "seek.mp3",
    done:     "check.mp3",
    complete: "achievement.mp3",
    preview:  "complete.mp3",
    click:    "press.mp3",
    add:      "select.mp3",
    remove:   "delete.mp3",
    error:    "error.mp3"
  };

  let pack = "studio";
  let enabled = true;
  let volume = 0.85; // 0..1

  try {
    const savedPack = localStorage.getItem("fcfs-sound-pack");
    if (savedPack && PACKS.includes(savedPack)) pack = savedPack;
    const saved = localStorage.getItem("fcfs-sound-enabled");
    if (saved !== null) enabled = saved === "true";
    const savedVol = localStorage.getItem("fcfs-sound-volume");
    if (savedVol !== null) volume = Math.min(1, Math.max(0, Number(savedVol)));
  } catch { /* ignore storage errors */ }

  // Lazy pools per pack so switching packs is instant and overlapping beats never clip
  const poolsByPack = {};
  const poolIndex = {};

  function getPool(packName, key) {
    if (!poolsByPack[packName]) poolsByPack[packName] = {};
    if (!poolsByPack[packName][key]) {
      const src = `sounds/${packName}/${FILES[key]}`;
      poolsByPack[packName][key] = Array.from({ length: 3 }, () => {
        const a = new Audio(src);
        a.preload = "auto";
        return a;
      });
    }
    return poolsByPack[packName][key];
  }

  function preloadPack(packName) {
    Object.keys(FILES).forEach(key => getPool(packName, key));
  }

  function play(key, gainScale = 1, delayMs = 0) {
    if (!enabled || volume <= 0.001) return;
    const run = () => {
      const pool = getPool(pack, key);
      const id = `${pack}:${key}`;
      const idx = (poolIndex[id] = ((poolIndex[id] ?? -1) + 1) % pool.length);
      const a = pool[idx];
      a.volume = Math.min(1, Math.max(0, volume * gainScale));
      try { a.currentTime = 0; } catch { /* ignore if not ready */ }
      a.play().catch(() => {});
    };
    if (delayMs > 0) setTimeout(run, delayMs);
    else run();
  }

  function beatSubdivisionMs() {
    const ms = Number($("speed")?.value || 600);
    return Math.min(145, Math.max(50, Math.round(ms * 0.25)));
  }

  function syncUI() {
    const btn = $("soundBtn");
    const label = $("soundLabel");
    const packEl = $("soundPack");
    const slider = $("volSlider");
    const volVal = $("volVal");
    if (btn && label) {
      btn.setAttribute("aria-pressed", String(enabled));
      label.textContent = enabled ? "Sound on" : "Muted";
    }
    if (packEl) packEl.value = pack;
    if (slider) slider.value = String(Math.round(volume * 100));
    if (volVal) volVal.textContent = `${Math.round(volume * 100)}%`;
  }

  preloadPack(pack);

  return {
    isEnabled: () => enabled,
    initUI: syncUI,
    unlock: () => {},
    setPack(next) {
      if (!PACKS.includes(next)) return;
      pack = next;
      preloadPack(pack);
      try { localStorage.setItem("fcfs-sound-pack", pack); } catch {}
      syncUI();
      play("preview", 0.95);
    },
    setVolume(pct) {
      volume = Math.min(1, Math.max(0, pct / 100));
      if (volume > 0 && !enabled) enabled = true;
      try {
        localStorage.setItem("fcfs-sound-volume", String(volume));
        localStorage.setItem("fcfs-sound-enabled", String(enabled));
      } catch {}
      syncUI();
    },
    preview() {
      play("preview", 0.95);
    },
    toggle() {
      enabled = !enabled;
      try { localStorage.setItem("fcfs-sound-enabled", String(enabled)); } catch {}
      syncUI();
      if (enabled) play("done", 0.85);
    },

    // Distinct semantic sound for every lifecycle stage
    arrive(delayMs = 0) { play("arrive", 0.95, delayMs); },
    dispatch(delayMs = 0) { play("dispatch", 0.95, delayMs); },
    tick(idle, delayMs = 0) {
      if (idle) play("tickIdle", 0.65, delayMs);
      else play("tickBusy", 0.78, delayMs);
    },
    done(delayMs = 0) { play("done", 0.95, delayMs); },
    complete() { play("complete", 1.0, 0); },

    // Beat-locked scheduler when multiple lifecycle events happen on the same tick t
    playBeatEvents({ allFinished, doneProc, arrivedProc, dispatched, run }) {
      const sub = beatSubdivisionMs();
      let cursor = 0;

      if (allFinished) {
        this.complete();
        return;
      }
      if (doneProc) {
        this.done(cursor);
        cursor += sub;
      }
      if (arrivedProc) {
        this.arrive(cursor);
        cursor += sub;
      }
      if (dispatched && run) {
        this.dispatch(cursor);
      } else if (!doneProc && !arrivedProc) {
        this.tick(!run, 0);
      }
    },

    uiClick() { play("click", 0.75); },
    add() { play("add", 0.88); },
    remove() { play("remove", 0.85); },
    error() { play("error", 0.9); }
  };
})();

// ---------- animation helpers ----------

function retrigger(el, cls) {
  if (!el) return;
  el.classList.remove(cls);
  void el.offsetWidth;
  el.classList.add(cls);
}

// ---------- cross-view hover highlighting ----------

function setHover(pid) {
  if (hoveredPid === pid) return;
  hoveredPid = pid;
  document.querySelectorAll("[data-pid]").forEach(el => {
    el.classList.toggle("is-hl", pid !== null && el.dataset.pid === pid);
  });
  [...rowsEl.children].forEach(tr => {
    const val = tr.querySelector(".pid")?.value.trim();
    tr.classList.toggle("row-hl", pid !== null && val === pid);
  });
}

function bindHover(el, pid) {
  el.dataset.pid = pid;
  el.addEventListener("pointerenter", () => setHover(pid));
  el.addEventListener("pointerleave", () => setHover(null));
}

// ---------- input table ----------

function freeColor() {
  const used = new Set([...rowsEl.children].map(r => +r.dataset.c));
  for (let i = 0; i < HUES.length; i++) if (!used.has(i)) return i;
  return 0;
}

function freeName() {
  const names = new Set([...rowsEl.querySelectorAll(".pid")].map(i => i.value.trim().toLowerCase()));
  let n = 1;
  while (names.has("p" + n)) n++;
  return "P" + n;
}

function addRow(name, arrival, burst) {
  if (rowsEl.children.length >= MAX_PROCESSES) {
    errorEl.textContent = `You can add up to ${MAX_PROCESSES} processes.`;
    Sound.error();
    return;
  }
  const tr = document.createElement("tr");
  tr.dataset.c = freeColor();
  tr.style.setProperty("--h", HUES[tr.dataset.c]);
  tr.innerHTML = `
    <td><span class="dot"></span><input class="pid" type="text" maxlength="10" aria-label="Process name"></td>
    <td><input class="arrival" type="number" min="0" step="1" aria-label="Arrival time"></td>
    <td><input class="burst" type="number" min="1" step="1" aria-label="Burst time"></td>
    <td><button type="button" class="remove" aria-label="Remove process" title="Remove">&times;</button></td>`;
  tr.querySelector(".pid").value = name ?? freeName();
  tr.querySelector(".arrival").value = arrival ?? 0;
  tr.querySelector(".burst").value = burst ?? 1;
  tr.addEventListener("pointerenter", () => setHover(tr.querySelector(".pid").value.trim() || null));
  tr.addEventListener("pointerleave", () => setHover(null));
  tr.querySelector(".remove").addEventListener("click", () => {
    if (rowsEl.children.length === 1) {
      errorEl.textContent = "Keep at least one process.";
      Sound.error();
      return;
    }
    Sound.remove();
    tr.remove();
    rebuild();
  });
  rowsEl.appendChild(tr);
}

function setRows(list) {
  rowsEl.innerHTML = "";
  list.forEach(([n, a, b]) => addRow(n, a, b));
  rebuild();
}

function readInput() {
  const list = [];
  const seen = new Set();
  let error = "";
  [...rowsEl.children].forEach((tr, i) => {
    const pidEl = tr.querySelector(".pid");
    const aEl = tr.querySelector(".arrival");
    const bEl = tr.querySelector(".burst");
    [pidEl, aEl, bEl].forEach(el => el.classList.remove("bad"));

    const id = pidEl.value.trim();
    const a = Number(aEl.value), b = Number(bEl.value);
    const fail = (el, msg) => { el.classList.add("bad"); if (!error) error = msg; };

    if (!id) fail(pidEl, `Row ${i + 1} needs a name.`);
    else if (seen.has(id.toLowerCase())) fail(pidEl, `The name ${id} is used twice.`);
    if (aEl.value === "" || !Number.isInteger(a) || a < 0) fail(aEl, `Arrival time in row ${i + 1} must be a whole number, 0 or more.`);
    if (bEl.value === "" || !Number.isInteger(b) || b < 1) fail(bEl, `Burst time in row ${i + 1} must be a whole number, 1 or more.`);
    seen.add(id.toLowerCase());
    list.push({ id, arrival: a, burst: b, order: i, hue: HUES[tr.dataset.c], colorIndex: +tr.dataset.c });
  });
  return error ? { error } : { list };
}

// ---------- the FCFS schedule ----------

function buildSchedule(list) {
  const procs = list.map(p => ({ ...p })).sort((x, y) => x.arrival - y.arrival || x.order - y.order);
  const segs = [];
  let clock = 0;
  for (const p of procs) {
    if (p.arrival > clock) segs.push({ idle: true, start: clock, end: p.arrival });
    p.start = Math.max(clock, p.arrival);
    p.end = p.start + p.burst;
    p.tat = p.end - p.arrival;
    p.wt = p.tat - p.burst;
    segs.push({ idle: false, p, start: p.start, end: p.end });
    clock = p.end;
  }

  const events = [];
  procs.forEach(p => {
    events.push({ t: p.arrival, rank: 1, kind: "arrival", text: `${p.id} arrives and joins the ready queue.` });
    events.push({ t: p.start, rank: 3, kind: "dispatch", text: p.wt > 0 ? `${p.id} gets the CPU after waiting ${p.wt}.` : `${p.id} gets the CPU straight away.` });
    events.push({ t: p.end, rank: 0, kind: "done", text: `${p.id} finishes. TAT ${p.tat}, WT ${p.wt}.` });
  });
  segs.filter(s => s.idle).forEach(s =>
    events.push({ t: s.start, rank: 2, kind: "idle", text: `CPU is idle until time ${s.end}. Nothing is waiting.` }));
  events.sort((a, b) => a.t - b.t || a.rank - b.rank);

  return { procs, segs, events, total: clock };
}

// ---------- rebuild when the input changes ----------

function rebuild() {
  stopPlaying();
  const r = readInput();
  $("procCount").textContent = `${rowsEl.children.length} of ${MAX_PROCESSES}`;
  if (r.error) {
    errorEl.textContent = r.error;
    sched = null;
    setTransportEnabled(false);
    return;
  }
  errorEl.textContent = "";
  sched = buildSchedule(r.list);
  t = 0;
  prevT = 0;
  prevRunId = null;
  prevEventCount = 0;
  prevDoneSet = new Set();
  prevReadySet = new Set();
  prevLaterSet = new Set(sched.procs.filter(p => p.arrival > 0).map(p => p.id));
  buildGantt();
  buildResults();
  setTransportEnabled(true);
  $("scrub").max = sched.total;
  update({ silent: true });
}

function setTransportEnabled(on) {
  ["restartBtn", "backBtn", "playBtn", "stepBtn", "scrub"].forEach(id => $(id).disabled = !on);
  if (!on) {
    $("caption").textContent = "Fix the highlighted input to run the simulation.";
    $("clock").textContent = "0";
    $("statusPill").textContent = "Paused";
    $("statusPill").className = "status-pill";
  }
}

// ---------- Gantt chart ----------

function buildGantt() {
  const total = sched.total;
  const avail = ganttScroll.clientWidth - 38;
  const min = total > 60 ? 14 : 30;
  unit = Math.min(72, Math.max(min, Math.floor(avail / Math.max(1, total))));
  const width = total * unit;

  ganttScroll.querySelector(".gantt").style.cssText = `--u:${unit}px; width:${width + 1}px`;
  track.innerHTML = axis.innerHTML = arrivalsEl.innerHTML = "";
  segEls = [];

  sched.segs.forEach(s => {
    const seg = document.createElement("div");
    seg.className = "seg" + (s.idle ? " idle" : "");
    seg.style.left = s.start * unit + "px";
    seg.style.width = (s.end - s.start) * unit + "px";
    if (!s.idle) {
      seg.style.setProperty("--h", s.p.hue);
      bindHover(seg, s.p.id);
    }
    const fill = document.createElement("i");
    fill.className = "fill";
    const label = document.createElement("span");
    label.textContent = s.idle ? "idle" : s.p.id;
    seg.append(fill, label);
    seg.title = s.idle
      ? `Idle: t=${s.start} to ${s.end} (${s.end - s.start}u)`
      : `${s.p.id}: t=${s.start} to ${s.end} (burst ${s.p.burst}, WT ${s.p.wt}) — click to jump`;
    track.appendChild(seg);
    segEls.push({ s, seg, fill });
  });

  const step = Math.ceil(30 / unit);
  for (let i = 0; i <= total; i += step) {
    const tick = document.createElement("span");
    tick.className = "num";
    tick.style.left = i * unit + "px";
    tick.textContent = i;
    axis.appendChild(tick);
  }

  // arrival markers, stacked when several processes arrive together
  const perTime = {};
  sched.procs.forEach(p => {
    const k = perTime[p.arrival] = (perTime[p.arrival] ?? -1) + 1;
    const m = document.createElement("span");
    m.className = "arr";
    m.style.left = p.arrival * unit + "px";
    m.style.top = k * 17 + "px";
    m.style.setProperty("--h", p.hue);
    m.textContent = p.id;
    m.title = `${p.id} arrives at t=${p.arrival}`;
    bindHover(m, p.id);
    m.addEventListener("click", () => {
      stopPlaying();
      Sound.uiClick();
      setTime(p.arrival);
    });
    arrivalsEl.appendChild(m);
  });
  const stack = Math.max(0, ...Object.values(perTime)) + 1;
  arrivalsEl.style.height = stack * 17 + 6 + "px";
}

function updateGantt() {
  segEls.forEach(({ s, seg, fill }) => {
    const f = Math.min(1, Math.max(0, (t - s.start) / (s.end - s.start)));
    fill.style.width = f * 100 + "%";
    seg.classList.toggle("seg-active", !s.idle && s.start <= t && t < s.end);
  });
  cursor.style.left = t * unit + "px";
  const x = t * unit, view = ganttScroll;
  if (x < view.scrollLeft + 20 || x > view.scrollLeft + view.clientWidth - 40) {
    view.scrollLeft = Math.max(0, x - view.clientWidth / 2);
  }
}

// ---------- results table ----------

function buildResults() {
  const body = $("resRows");
  body.innerHTML = "";
  resEls = sched.procs.map(p => {
    const tr = document.createElement("tr");
    tr.style.setProperty("--h", p.hue);
    bindHover(tr, p.id);
    const name = document.createElement("td");
    name.innerHTML = '<span class="dot"></span>';
    name.append(p.id);
    const cells = [p.arrival, p.burst, "start", "end", "tat", "wt"].map(() => document.createElement("td"));
    cells.forEach(c => c.className = "num");
    cells[0].textContent = p.arrival;
    cells[1].textContent = p.burst;
    tr.append(name, ...cells);
    body.appendChild(tr);
    return { p, tr, cells };
  });
}

function updateResults(runId, justCompleted) {
  let doneCount = 0;
  resEls.forEach(({ p, tr, cells }) => {
    const started = p.start <= t;
    const done = p.end <= t;
    if (done) doneCount++;
    cells[2].textContent = started ? p.start : "–";
    cells[3].textContent = done ? p.end : "–";
    cells[4].textContent = done ? p.tat : "–";
    cells[5].textContent = done ? p.wt : "–";
    tr.classList.toggle("pending", !done);
    tr.classList.toggle("row-active", runId === p.id);
    if (justCompleted.has(p.id)) {
      retrigger(tr, "just-done");
    }
  });

  // Also mark active row in the input table
  [...rowsEl.children].forEach(tr => {
    const val = tr.querySelector(".pid")?.value.trim();
    tr.classList.toggle("row-active", runId !== null && val === runId);
  });

  const n = sched.procs.length;
  const doneTag = $("doneCount");
  doneTag.textContent = `${doneCount} / ${n} done`;
  const wasComplete = doneTag.classList.contains("complete");
  const isComplete = doneCount === n && n > 0;
  if (isComplete && !wasComplete) {
    doneTag.classList.add("complete");
  } else if (!isComplete) {
    doneTag.classList.remove("complete");
  }

  const finished = t >= sched.total;
  const statsGrid = $("statsGrid");
  statsGrid.classList.toggle("complete", finished);

  const avg = key => (sched.procs.reduce((s, p) => s + p[key], 0) / n).toFixed(2);
  const busyTotal = sched.procs.reduce((s, p) => s + p.burst, 0);

  const busySoFar = sched.segs.reduce((acc, s) => {
    if (s.idle) return acc;
    return acc + Math.max(0, Math.min(t, s.end) - s.start);
  }, 0);

  $("avgTat").textContent = finished ? avg("tat") : "–";
  $("avgWt").textContent = finished ? avg("wt") : "–";
  $("util").textContent = t === 0 ? "–" : (finished ? (busyTotal / sched.total * 100) : (busySoFar / t * 100)).toFixed(1) + "%";
  $("thru").textContent = finished ? (n / sched.total).toFixed(3) + " /u" : "–";

  const insightEl = $("insight");
  if (finished) {
    const worst = sched.procs.reduce((a, b) => (b.wt > a.wt ? b : a));
    const avgBurst = busyTotal / n;
    const idleTime = sched.total - busyTotal;
    const parts = [];
    if (worst.wt === 0) {
      parts.push("No process had to wait in the ready queue.");
    } else if (worst.wt > avgBurst * 1.8 && sched.procs.length >= 3) {
      parts.push(`<strong>Convoy effect spotted:</strong> ${worst.id} waited ${worst.wt} units behind an earlier long burst.`);
    } else {
      parts.push(`<strong>${worst.id}</strong> waited the longest (${worst.wt} units).`);
    }
    if (idleTime > 0) {
      parts.push(`CPU was idle for ${idleTime} of ${sched.total} units (${(idleTime / sched.total * 100).toFixed(1)}%).`);
    }
    insightEl.innerHTML = parts.join(" ");
  } else {
    insightEl.textContent = "";
  }
}

// ---------- everything that depends on t ----------

function chip(p, sub, small, enterCls) {
  const c = document.createElement("div");
  c.className = "chip" + (small ? " small" : "") + (enterCls ? " " + enterCls : "");
  c.style.setProperty("--h", p.hue);
  if (hoveredPid === p.id) c.classList.add("is-hl");
  bindHover(c, p.id);
  c.innerHTML = `<strong></strong><span class="num"></span>`;
  c.firstChild.textContent = p.id;
  c.lastChild.textContent = sub;
  return c;
}

function fillChips(el, items, emptyText) {
  el.replaceChildren(...items);
  if (!items.length) {
    const e = document.createElement("span");
    e.className = "none";
    e.textContent = emptyText;
    el.appendChild(e);
  }
}

function update(opts = {}) {
  if (!sched) return;
  const silent = Boolean(opts.silent);
  const movedForward = t > prevT;
  const P = sched.procs;

  const clockEl = $("clock");
  if (clockEl.textContent !== String(t)) {
    clockEl.textContent = t;
    if (!silent) retrigger(clockEl, "tick-pop");
  }
  $("scrub").value = t;

  const later = P.filter(p => p.arrival > t);
  const ready = P.filter(p => p.arrival <= t && p.start > t);
  const run = P.find(p => p.start <= t && t < p.end);
  const done = P.filter(p => p.end <= t).sort((a, b) => a.end - b.end);

  const curLater = new Set(later.map(p => p.id));
  const curReady = new Set(ready.map(p => p.id));
  const curDone = new Set(done.map(p => p.id));

  const newlyArrived = new Set([...curReady].filter(id => !prevReadySet.has(id) && prevLaterSet.has(id)));
  const newlyDone = new Set([...curDone].filter(id => !prevDoneSet.has(id)));

  fillChips($("laterList"), later.map(p => chip(p, "at " + p.arrival, true, "")), "Everyone has arrived");
  fillChips($("readyList"), ready.map(p => chip(p, "waited " + (t - p.arrival), false, (!silent && newlyArrived.has(p.id)) ? "enter-ready" : "")), "Queue is empty");
  fillChips($("doneList"), done.map(p => chip(p, "at " + p.end, false, (!silent && newlyDone.has(p.id)) ? "enter-done" : "")), "None yet");

  const cpu = $("cpu"), cpuName = $("cpuName"), bar = $("cpuBar");
  const machineEl = document.querySelector(".machine");
  const allFinished = t >= sched.total;
  const runId = run ? run.id : null;
  const runChanged = runId !== prevRunId;

  cpu.classList.toggle("idle", !run);
  cpu.classList.toggle("done-state", !run && allFinished);
  machineEl.classList.toggle("is-running", Boolean(run) && playing);

  if (run) {
    cpu.style.setProperty("--h", run.hue);
    cpuName.textContent = run.id;
    $("cpuBadge").textContent = `burst ${run.burst}`;
    $("cpuNote").textContent = `${t - run.start} of ${run.burst} done, ${run.end - t} left`;
    bar.style.width = (t - run.start) / run.burst * 100 + "%";
  } else {
    cpuName.textContent = allFinished ? "All done" : "Idle";
    $("cpuBadge").textContent = allFinished ? `${sched.total}u` : "";
    const next = later[0];
    $("cpuNote").textContent = allFinished ? "Nothing left to run" : `Next arrival at ${next.arrival}`;
    bar.style.width = "0";
  }

  if (!silent) {
    if (allFinished && newlyDone.size > 0) {
      retrigger(cpu, "finish-burst");
      retrigger(cpuName, "swap-in");
    } else if (runChanged) {
      retrigger(cpu, newlyDone.size > 0 ? "finish-burst" : "pulse");
      retrigger(cpuName, "swap-in");
    }
  }

  // Status pill
  const pill = $("statusPill");
  if (allFinished) {
    pill.textContent = "Complete";
    pill.className = "status-pill done";
  } else if (run) {
    pill.textContent = playing ? "Running" : "Active";
    pill.className = "status-pill running";
  } else {
    pill.textContent = t === 0 ? "Ready" : "Idle";
    pill.className = "status-pill";
  }

  updateGantt();
  updateResults(runId, silent ? new Set() : newlyDone);
  updateLog(silent);
  updateCaption(silent);

  // Beat-locked 4-stage musical feedback
  if (!silent && movedForward) {
    const doneProc = newlyDone.size > 0 ? P.find(p => newlyDone.has(p.id)) : null;
    const arrivedProc = newlyArrived.size > 0 ? P.find(p => newlyArrived.has(p.id)) : null;
    Sound.playBeatEvents({
      allFinished,
      doneProc,
      arrivedProc,
      dispatched: runChanged,
      run
    });
  } else if (!silent && t < prevT) {
    Sound.tick(true);
  }

  prevT = t;
  prevRunId = runId;
  prevLaterSet = curLater;
  prevReadySet = curReady;
  prevDoneSet = curDone;

  $("backBtn").disabled = t === 0;
  $("stepBtn").disabled = t >= sched.total;
  $("playBtn").textContent = playing ? "Pause" : (t >= sched.total ? "Replay" : (t === 0 ? "Play" : "Resume"));
}

function updateLog(silent) {
  const log = $("log");
  const shown = sched.events.filter(e => e.t <= t);
  $("eventCount").textContent = shown.length;

  log.replaceChildren(...shown.map((e, i) => {
    const li = document.createElement("li");
    if (!silent && i >= prevEventCount) li.classList.add("new-ev");
    const timeEl = document.createElement("span");
    timeEl.className = "num";
    timeEl.textContent = "t=" + e.t;
    const tag = document.createElement("span");
    tag.className = `ev-tag ${e.kind}`;
    tag.textContent = e.kind === "done" ? "done" : e.kind === "dispatch" ? "cpu" : e.kind === "arrival" ? "in" : "idle";
    const msg = document.createElement("span");
    msg.textContent = e.text;
    li.append(timeEl, tag, msg);
    return li;
  }));

  if (!shown.length) {
    const li = document.createElement("li");
    li.className = "none";
    li.textContent = "Events appear here as time moves on.";
    log.appendChild(li);
  }
  prevEventCount = shown.length;
  log.scrollTop = log.scrollHeight;
}

function updateCaption(silent) {
  let text;
  if (t === 0) {
    text = "Time 0. Press Play, Step, or click anywhere on the Gantt chart to inspect.";
  } else {
    const p = sched.procs.find(q => q.start <= t - 1 && t - 1 < q.end);
    text = p
      ? `From ${t - 1} to ${t}, ${p.id} used the CPU` + (p.end === t ? " and finished." : `. ${p.end - t} left.`)
      : `From ${t - 1} to ${t}, the CPU sat idle.`;
    const arrived = sched.procs.filter(q => q.arrival === t).map(q => q.id);
    if (arrived.length) text += ` ${arrived.join(" and ")} arrived.`;
    if (t >= sched.total) text += " Every process has finished.";
  }
  const capEl = $("caption");
  if (capEl.textContent !== text) {
    capEl.textContent = text;
    if (!silent) retrigger(capEl, "cap-swap");
  }
}

// ---------- playback ----------

function stopPlaying() {
  playing = false;
  clearInterval(timer);
  timer = null;
  document.body.classList.remove("playing");
  document.querySelector(".machine")?.classList.remove("is-running");
}

function setTime(value) {
  if (!sched) return;
  const next = Math.min(sched.total, Math.max(0, value));
  if (next === t && prevT === t) return;
  t = next;
  update();
}

function startPlaying() {
  if (!sched) return;
  Sound.unlock();
  if (t >= sched.total) {
    t = 0;
    prevT = 0;
    prevRunId = null;
    prevEventCount = 0;
    prevDoneSet = new Set();
    prevReadySet = new Set();
    prevLaterSet = new Set(sched.procs.filter(p => p.arrival > 0).map(p => p.id));
    update({ silent: true });
  }
  const ms = Number($("speed").value);
  document.documentElement.style.setProperty("--tick", ms + "ms");
  document.body.classList.add("playing");
  playing = true;
  clearInterval(timer);
  // Advance immediately after starting so Play feels instantly responsive
  timer = setInterval(() => {
    setTime(t + 1);
    if (t >= sched.total) {
      stopPlaying();
      update({ silent: true });
    }
  }, ms);
  update({ silent: true });
}

function togglePlay() {
  if (playing) {
    Sound.uiClick();
    stopPlaying();
    update({ silent: true });
  } else {
    Sound.uiClick();
    startPlaying();
  }
}

function manual(delta) {
  Sound.unlock();
  stopPlaying();
  setTime(t + delta);
}

// ---------- events ----------

$("soundBtn").addEventListener("click", () => Sound.toggle());
const soundPackEl = $("soundPack");
if (soundPackEl) {
  soundPackEl.addEventListener("change", e => Sound.setPack(e.target.value));
}
const volSlider = $("volSlider");
if (volSlider) {
  volSlider.addEventListener("input", e => {
    Sound.setVolume(Number(e.target.value));
  });
  volSlider.addEventListener("change", () => {
    Sound.preview();
  });
}

$("playBtn").addEventListener("click", togglePlay);
$("stepBtn").addEventListener("click", () => manual(1));
$("backBtn").addEventListener("click", () => manual(-1));
$("restartBtn").addEventListener("click", () => { Sound.uiClick(); manual(-Infinity); });

const scrubEl = $("scrub");
scrubEl.addEventListener("pointerdown", () => document.body.classList.add("scrubbing"));
window.addEventListener("pointerup", () => document.body.classList.remove("scrubbing"));
scrubEl.addEventListener("input", e => {
  Sound.unlock();
  stopPlaying();
  setTime(Number(e.target.value));
});

$("speed").addEventListener("change", () => {
  Sound.uiClick();
  if (playing) startPlaying();
});

// Click anywhere on Gantt track to jump straight to that time unit
track.addEventListener("click", e => {
  if (!sched || sched.total === 0) return;
  Sound.unlock();
  stopPlaying();
  const rect = track.getBoundingClientRect();
  const x = Math.max(0, Math.min(rect.width, e.clientX - rect.left));
  const jumped = Math.round(x / unit);
  setTime(jumped);
});

$("addBtn").addEventListener("click", () => {
  Sound.add();
  addRow(freeName(), 0, 1);
  rebuild();
  const last = rowsEl.lastElementChild;
  if (last) last.querySelector(".arrival").focus();
});

$("randomBtn").addEventListener("click", () => {
  Sound.uiClick();
  const n = 4 + Math.floor(Math.random() * 3);
  const list = Array.from({ length: n }, (_, i) =>
    ["P" + (i + 1), Math.floor(Math.random() * 9), 1 + Math.floor(Math.random() * 8)]);
  setRows(list);
});

$("preset").addEventListener("change", e => {
  if (PRESETS[e.target.value]) {
    Sound.uiClick();
    setRows(PRESETS[e.target.value]);
  }
  e.target.value = "";
});

rowsEl.addEventListener("input", rebuild);

document.addEventListener("keydown", e => {
  if (e.target.closest("input, select, textarea") || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === "ArrowRight") { e.preventDefault(); manual(1); }
  else if (e.key === "ArrowLeft") { e.preventDefault(); manual(-1); }
  else if (e.key === "m" || e.key === "M") { e.preventDefault(); Sound.toggle(); }
  else if (e.key === " " && !e.target.closest("button")) { e.preventDefault(); togglePlay(); }
});

let resizeTimer;
window.addEventListener("resize", () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => { if (sched) { buildGantt(); updateGantt(); } }, 120);
});

Sound.initUI();
setRows(PRESETS.classic);
