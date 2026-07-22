// 808 Drum Machine — step sequencer + Web Audio scheduler.
// Uses the DrumEngine for synthesized sounds; no samples required.

import { DrumEngine, TRACK_DEFS } from './drum808-engine.js';

const STEPS       = 16;
const LOOKAHEAD   = 0.1;   // seconds of audio scheduled ahead
const SCHED_MS    = 40;    // scheduler polling interval

const AUTOSAVE_KEY = 'spectra_808_state';

// ---------------------------------------------------------------------------
// DrumMachine

class DrumMachine {
  constructor() {
    this.ctx     = null;
    this.engine  = null;
    this.master  = null;

    this.bpm     = 120;
    this.swing   = 0;       // 0–0.5 fraction of step
    this.volume  = 0.85;
    this.playing = false;

    // Pattern: tracks × steps, each cell = { on, vel }
    this.pattern = TRACK_DEFS.map(() =>
      Array.from({ length: STEPS }, () => ({ on: false, vel: 0.9 }))
    );

    // Per-track mute & volume
    this.trackVol  = TRACK_DEFS.map(() => 1.0);
    this.trackMute = TRACK_DEFS.map(() => false);

    this._schedTimer   = null;
    this._nextTime     = 0;   // Web Audio clock time for next step
    this._nextStep     = 0;   // step index 0–15
    this._stepEls      = [];  // DOM step buttons [track][step]
    this._playheadEls  = [];  // DOM step highlights [step]
    this._curStep      = -1;  // for visual playhead
    this._raf          = null;
    this._stepQueue    = [];  // [{step, time}] for playhead display

    this._autosaveTimer = null;
  }

  // -------------------------------------------------------------------------
  // Audio init

  async start() {
    this.ctx    = new AudioContext({ latencyHint: 'interactive' });
    this.master = this.ctx.createGain();
    this.master.gain.value = this.volume;
    this.master.connect(this.ctx.destination);
    this.engine = new DrumEngine(this.ctx, this.master);
    if (this.ctx.state !== 'running') await this.ctx.resume();
  }

  // -------------------------------------------------------------------------
  // Sequencer

  play() {
    if (this.playing) return;
    this.playing    = true;
    this._nextStep  = 0;
    this._nextTime  = this.ctx.currentTime + 0.05;
    this._stepQueue = [];
    this._schedLoop();
    this._rafLoop();
  }

  stop() {
    this.playing    = false;
    this._stepQueue = [];
    clearTimeout(this._schedTimer);
    cancelAnimationFrame(this._raf);
    this._schedTimer = null;
    this._raf        = null;
    this._curStep    = -1;
    this._drawPlayhead(-1);
  }

  _stepDuration() {
    return 60 / (this.bpm * 4); // 16th notes
  }

  _schedLoop() {
    while (this._nextTime < this.ctx.currentTime + LOOKAHEAD) {
      this._scheduleStep(this._nextStep, this._nextTime);
      this._stepQueue.push({ step: this._nextStep, time: this._nextTime });
      const swingOffset = (this._nextStep % 2 === 1) ? this.swing * this._stepDuration() : 0;
      this._nextTime += this._stepDuration() + swingOffset;
      this._nextStep  = (this._nextStep + 1) % STEPS;
    }
    this._schedTimer = setTimeout(() => { if (this.playing) this._schedLoop(); }, SCHED_MS);
  }

  _scheduleStep(step, time) {
    for (let t = 0; t < TRACK_DEFS.length; t++) {
      const cell = this.pattern[t][step];
      if (cell.on && !this.trackMute[t]) {
        this.engine.trigger(TRACK_DEFS[t].id, time, cell.vel * this.trackVol[t]);
      }
    }
  }

  _rafLoop() {
    const update = () => {
      if (!this.playing) return;
      const now = this.ctx.currentTime;
      // Drain queue to find the most recently triggered step
      let lastStep = this._curStep;
      while (this._stepQueue.length && this._stepQueue[0].time <= now) {
        lastStep = this._stepQueue.shift().step;
      }
      if (lastStep !== this._curStep) {
        this._drawPlayhead(lastStep);
        this._curStep = lastStep;
      }
      this._raf = requestAnimationFrame(update);
    };
    this._raf = requestAnimationFrame(update);
  }

  _drawPlayhead(step) {
    for (let s = 0; s < STEPS; s++) {
      this._playheadEls[s]?.classList.toggle('ph-active', s === step);
    }
  }

  // -------------------------------------------------------------------------
  // State

  getState() {
    return {
      bpm: this.bpm, swing: this.swing, volume: this.volume,
      trackVol: [...this.trackVol], trackMute: [...this.trackMute],
      pattern: this.pattern.map(track => track.map(cell => ({ ...cell }))),
    };
  }

  applyState(s) {
    if (!s) return;
    if (typeof s.bpm    === 'number') this.bpm    = Math.max(20, Math.min(300, s.bpm));
    if (typeof s.swing  === 'number') this.swing  = Math.max(0, Math.min(0.5, s.swing));
    if (typeof s.volume === 'number') this.volume = Math.max(0, Math.min(1, s.volume));
    if (Array.isArray(s.trackVol))  this.trackVol  = s.trackVol.map(v => typeof v === 'number' ? v : 1);
    if (Array.isArray(s.trackMute)) this.trackMute = s.trackMute.map(Boolean);
    if (Array.isArray(s.pattern)) {
      for (let t = 0; t < TRACK_DEFS.length && t < s.pattern.length; t++) {
        for (let st = 0; st < STEPS && st < s.pattern[t].length; st++) {
          const c = s.pattern[t][st];
          if (c && typeof c === 'object') {
            this.pattern[t][st].on  = !!c.on;
            this.pattern[t][st].vel = typeof c.vel === 'number' ? c.vel : 0.9;
          }
        }
      }
    }
  }

  scheduleAutosave() {
    clearTimeout(this._autosaveTimer);
    this._autosaveTimer = setTimeout(() => {
      try { localStorage.setItem(AUTOSAVE_KEY, JSON.stringify(this.getState())); } catch {}
    }, 800);
  }
}

// ---------------------------------------------------------------------------
// UI

const dm = new DrumMachine();
let started = false;

function buildUI() {
  const root = document.querySelector('#app');

  // --- Header ---
  const hdr = document.createElement('header');
  hdr.id = 'topbar808';
  hdr.innerHTML = `
    <span class="logo808">808</span>
    <span class="tagline808">drum machine</span>
    <button id="btn-play" class="small-btn primary">▶ PLAY</button>
    <label class="param-label">BPM
      <input id="bpm-input" type="number" min="20" max="300" step="1" value="${dm.bpm}">
    </label>
    <input id="bpm-range" type="range" min="20" max="300" step="1" value="${dm.bpm}" class="bpm-range">
    <label class="param-label">SWING
      <input id="swing-range" type="range" min="0" max="50" step="1" value="${Math.round(dm.swing * 100)}" class="swing-range">
      <span id="swing-val">${Math.round(dm.swing * 100)}%</span>
    </label>
    <label class="param-label">VOL
      <input id="vol-range" type="range" min="0" max="100" step="1" value="${Math.round(dm.volume * 100)}" class="vol-range">
    </label>
    <button id="btn-clear" class="small-btn">Clear</button>
    <button id="btn-rand"  class="small-btn">Random</button>
    <a href="index.html" class="small-btn" id="btn-spectra">↗ SPECTRA</a>`;
  root.appendChild(hdr);

  // play / stop
  const btnPlay = hdr.querySelector('#btn-play');
  btnPlay.addEventListener('click', () => {
    if (dm.playing) { dm.stop(); btnPlay.textContent = '▶ PLAY'; btnPlay.classList.remove('playing'); }
    else            { dm.play(); btnPlay.textContent = '⏹ STOP'; btnPlay.classList.add('playing'); }
  });

  // BPM
  const bpmInput = hdr.querySelector('#bpm-input');
  const bpmRange = hdr.querySelector('#bpm-range');
  const syncBpm = (v) => {
    dm.bpm = v;
    bpmInput.value = v;
    bpmRange.value = v;
    dm.scheduleAutosave();
  };
  bpmInput.addEventListener('input', () => syncBpm(Math.max(20, Math.min(300, Number(bpmInput.value) || 120))));
  bpmRange.addEventListener('input', () => syncBpm(Number(bpmRange.value)));

  // Swing
  const swingRange = hdr.querySelector('#swing-range');
  const swingVal   = hdr.querySelector('#swing-val');
  swingRange.addEventListener('input', () => {
    dm.swing = Number(swingRange.value) / 100;
    swingVal.textContent = swingRange.value + '%';
    dm.scheduleAutosave();
  });

  // Volume
  hdr.querySelector('#vol-range').addEventListener('input', (e) => {
    dm.volume = Number(e.target.value) / 100;
    if (dm.master) dm.master.gain.setTargetAtTime(dm.volume, dm.ctx.currentTime, 0.02);
    dm.scheduleAutosave();
  });

  // Clear / Random
  hdr.querySelector('#btn-clear').addEventListener('click', () => {
    dm.pattern.forEach(track => track.forEach(cell => { cell.on = false; }));
    refreshStepButtons();
    dm.scheduleAutosave();
  });
  hdr.querySelector('#btn-rand').addEventListener('click', () => {
    dm.pattern.forEach((track, ti) => {
      const density = ti === 0 ? 0.25 : ti < 4 ? 0.2 : 0.35;
      track.forEach(cell => { cell.on = Math.random() < density; });
    });
    refreshStepButtons();
    dm.scheduleAutosave();
  });

  // --- Step grid ---
  const grid = document.createElement('div');
  grid.id = 'drum-grid';
  root.appendChild(grid);

  // playhead row
  const phRow = document.createElement('div');
  phRow.className = 'ph-row';
  phRow.innerHTML = '<div class="track-label"></div><div class="track-vol-wrap"></div>';
  const phCells = document.createElement('div');
  phCells.className = 'step-cells';
  for (let s = 0; s < STEPS; s++) {
    const ph = document.createElement('div');
    ph.className = 'playhead-cell' + (s % 4 === 0 ? ' ph-beat' : '');
    ph.textContent = s + 1;
    phCells.appendChild(ph);
    dm._playheadEls[s] = ph;
  }
  phRow.appendChild(phCells);
  grid.appendChild(phRow);

  // track rows
  dm._stepEls = TRACK_DEFS.map((def, ti) => {
    const row = document.createElement('div');
    row.className = 'track-row';

    // label + mute
    const lbl = document.createElement('div');
    lbl.className = 'track-label';
    const muteBtn = document.createElement('button');
    muteBtn.className = 'mute-btn';
    muteBtn.textContent = def.label;
    muteBtn.style.setProperty('--track-color', def.color);
    muteBtn.addEventListener('click', () => {
      dm.trackMute[ti] = !dm.trackMute[ti];
      muteBtn.classList.toggle('muted', dm.trackMute[ti]);
      dm.scheduleAutosave();
    });
    lbl.appendChild(muteBtn);
    row.appendChild(lbl);

    // per-track volume
    const volWrap = document.createElement('div');
    volWrap.className = 'track-vol-wrap';
    const volSlider = document.createElement('input');
    volSlider.type = 'range'; volSlider.min = '0'; volSlider.max = '100';
    volSlider.step = '1'; volSlider.value = '100';
    volSlider.className = 'track-vol';
    volSlider.title = 'Track volume';
    volSlider.addEventListener('input', () => {
      dm.trackVol[ti] = Number(volSlider.value) / 100;
      dm.scheduleAutosave();
    });
    volWrap.appendChild(volSlider);
    row.appendChild(volWrap);

    // step buttons
    const cells = document.createElement('div');
    cells.className = 'step-cells';
    const stepBtns = Array.from({ length: STEPS }, (_, s) => {
      const btn = document.createElement('button');
      btn.className = 'step-btn' + (s % 4 === 0 ? ' beat-start' : '');
      btn.style.setProperty('--track-color', def.color);
      btn.dataset.track = ti;
      btn.dataset.step  = s;

      btn.addEventListener('click', () => {
        const cell = dm.pattern[ti][s];
        cell.on = !cell.on;
        updateStepBtn(btn, cell, def.color);
        dm.scheduleAutosave();
      });

      // right-click or shift+click: cycle velocity
      btn.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        const cell = dm.pattern[ti][s];
        if (!cell.on) return;
        const vels = [0.4, 0.65, 0.9];
        const cur  = vels.findIndex(v => Math.abs(v - cell.vel) < 0.15);
        cell.vel   = vels[(cur + 1) % vels.length];
        updateStepBtn(btn, cell, def.color);
        dm.scheduleAutosave();
      });

      updateStepBtn(btn, dm.pattern[ti][s], def.color);
      cells.appendChild(btn);
      return btn;
    });
    row.appendChild(cells);
    grid.appendChild(row);
    return stepBtns;
  });
}

function updateStepBtn(btn, cell, color) {
  btn.classList.toggle('on', cell.on);
  if (cell.on) {
    const a = cell.vel >= 0.8 ? 1 : cell.vel >= 0.55 ? 0.65 : 0.4;
    btn.style.setProperty('--btn-alpha', String(a));
  }
}

function refreshStepButtons() {
  TRACK_DEFS.forEach((def, ti) => {
    dm.pattern[ti].forEach((cell, s) => {
      updateStepBtn(dm._stepEls[ti][s], cell, def.color);
    });
  });
}

function syncUIFromState() {
  const bpmInput = document.querySelector('#bpm-input');
  const bpmRange = document.querySelector('#bpm-range');
  const swingRange = document.querySelector('#swing-range');
  const swingVal   = document.querySelector('#swing-val');
  const volRange   = document.querySelector('#vol-range');

  if (bpmInput)   bpmInput.value   = dm.bpm;
  if (bpmRange)   bpmRange.value   = dm.bpm;
  if (swingRange) { swingRange.value = Math.round(dm.swing * 100); if (swingVal) swingVal.textContent = swingRange.value + '%'; }
  if (volRange)   volRange.value   = Math.round(dm.volume * 100);

  TRACK_DEFS.forEach((def, ti) => {
    const muteBtn = document.querySelectorAll('.mute-btn')[ti];
    if (muteBtn) muteBtn.classList.toggle('muted', dm.trackMute[ti]);
    const volSlider = document.querySelectorAll('.track-vol')[ti];
    if (volSlider) volSlider.value = Math.round(dm.trackVol[ti] * 100);
  });

  refreshStepButtons();
}

// ---------------------------------------------------------------------------
// Boot

async function boot() {
  if (started) return;
  started = true;

  try {
    await dm.start();
  } catch (err) {
    document.querySelector('#start-overlay').querySelector('p').textContent =
      'Audio failed: ' + err.message;
    return;
  }

  // restore autosave
  try {
    const saved = JSON.parse(localStorage.getItem(AUTOSAVE_KEY) || 'null');
    if (saved) { dm.applyState(saved); }
  } catch {}

  buildUI();
  syncUIFromState();

  document.querySelector('#start-overlay').remove();
}

document.querySelector('#start-overlay').addEventListener('click', boot, { once: true });

// Keyboard shortcut: Space = play/stop
window.addEventListener('keydown', (e) => {
  if (!started) return;
  if (e.code === 'Space' && document.activeElement?.tagName !== 'INPUT') {
    e.preventDefault();
    document.querySelector('#btn-play').click();
  }
});
