// SPECTRA bootstrap: builds the UI, wires it to the synth engine, and hooks
// up presets, the computer keyboard, and MIDI.

import { Synth } from './synth.js';
import { Arpeggiator } from './arp.js';
import { WavetableEditor } from './editor.js';
import {
  makeControl, makePanel, makeRow, makeTablePicker, WtDisplay, Scope, Keyboard,
} from './ui.js';
import {
  listPresets, loadPreset, savePreset, deletePreset,
  exportPresetFile, importPresetFile, autosave, loadAutosave,
} from './presets.js';
import { randomizePatch, mutatePatch } from './randomize.js';

const synth = new Synth();
const arp   = new Arpeggiator(synth);
const registry = new Map();
const wtDisplays = [null, null];
const pickers = [null, null];
let editor = null;
let kb = null;
let kbOctave = 4;
let autosaveTimer = null;
let statusEl = null;
let undoBtn = null;
// One level of undo, holding the patch as it was before the last roll. The
// arpeggiator is not part of a roll, so it is not part of the snapshot either.
let undoSnapshot = null;

function setStatus(msg, isError = false) {
  if (!statusEl) return;
  statusEl.textContent = msg;
  statusEl.classList.toggle('err', isError);
  if (msg) setTimeout(() => { if (statusEl.textContent === msg) statusEl.textContent = ''; }, 6000);
}

function onChange(id, value) {
  synth.setParam(id, value);
  if (id === 'o1_pos') wtDisplays[0]?.setPos(value);
  if (id === 'o2_pos') wtDisplays[1]?.setPos(value);
  scheduleAutosave();
}

function scheduleAutosave() {
  clearTimeout(autosaveTimer);
  autosaveTimer = setTimeout(() => autosave({ ...synth.getState(), arp: arp.getState() }), 800);
}

// ---------------------------------------------------------------------------
// UI construction

function buildHeader(root) {
  const h = document.createElement('header');
  h.id = 'topbar';
  h.innerHTML = `
    <span id="logo">SPECTRA</span>
    <span id="tagline">spectral warping wavetable synth</span>
    <select id="preset-select"><option value="">— presets —</option></select>
    <input id="preset-name" placeholder="preset name" maxlength="64">
    <button id="btn-save" class="small-btn primary">Save</button>
    <button id="btn-delete" class="small-btn">Delete</button>
    <button id="btn-export" class="small-btn">Export</button>
    <button id="btn-import" class="small-btn">Import</button>
    <button id="btn-random" class="small-btn dice" title="Roll a whole new patch">&#127922; Random</button>
    <button id="btn-mutate" class="small-btn dice" title="Nudge the current patch without replacing it">&#8776; Mutate</button>
    <button id="btn-undo" class="small-btn" title="Put the patch back the way it was before the last roll" disabled>&#8630; Undo</button>
    <button id="btn-panic" class="small-btn warn" title="All notes off">Panic</button>
    <a href="drum808.html" target="_blank" class="small-btn" id="btn-808" title="Open 808 Drum Machine in a new tab">808 ↗</a>
    <span id="status"></span>`;
  root.appendChild(h);
  statusEl = h.querySelector('#status');

  const sel = h.querySelector('#preset-select');
  const nameInput = h.querySelector('#preset-name');

  sel.addEventListener('change', async () => {
    if (!sel.value) return;
    try {
      const state = await loadPreset(sel.value);
      synth.applyState(state);
      arp.applyState(state.arp);
      applyStateToUI();
      nameInput.value = sel.value;
      undoSnapshot = null;
      refreshUndoButton();
      setStatus(`loaded "${sel.value}"`);
    } catch (err) {
      setStatus('load failed: ' + err.message, true);
    }
  });

  h.querySelector('#btn-save').addEventListener('click', async () => {
    const name = nameInput.value.trim() || sel.value;
    if (!name) return setStatus('enter a preset name first', true);
    try {
      await savePreset(name, { ...synth.getState(), arp: arp.getState() });
      await refreshPresetList(name);
      setStatus(`saved "${name}"`);
    } catch (err) {
      setStatus('save failed: ' + err.message, true);
    }
  });

  h.querySelector('#btn-delete').addEventListener('click', async () => {
    const name = sel.value;
    if (!name) return setStatus('select a preset to delete', true);
    if (!confirm(`Delete preset "${name}"?`)) return;
    try {
      await deletePreset(name);
      await refreshPresetList();
      setStatus(`deleted "${name}"`);
    } catch (err) {
      setStatus('delete failed: ' + err.message, true);
    }
  });

  h.querySelector('#btn-export').addEventListener('click', () => {
    const name = nameInput.value.trim() || 'spectra-preset';
    exportPresetFile(name, synth.getState());
  });

  h.querySelector('#btn-import').addEventListener('click', async () => {
    try {
      const state = await importPresetFile();
      synth.applyState(state);
      arp.applyState(state.arp);
      applyStateToUI();
      if (state.name) nameInput.value = state.name;
      undoSnapshot = null;
      refreshUndoButton();
      setStatus('preset imported');
    } catch (err) {
      setStatus(err.message, true);
    }
  });

  undoBtn = h.querySelector('#btn-undo');

  h.querySelector('#btn-random').addEventListener('click', () => {
    const rolled = randomizePatch(synth.getState());
    applyRoll(rolled, `rolled a new patch \u2014 ${rolled.character.toLowerCase()}`);
  });

  h.querySelector('#btn-mutate').addEventListener('click', () => {
    applyRoll(mutatePatch(synth.getState()), 'mutated the current patch');
  });

  undoBtn.addEventListener('click', () => {
    if (!undoSnapshot) return;
    synth.applyState(undoSnapshot);
    undoSnapshot = null;
    applyStateToUI();
    refreshUndoButton();
    setStatus('undid the last roll');
  });

  h.querySelector('#btn-panic').addEventListener('click', () => {
    arp.panic();
    kb?.pressed.clear();
    kb?.draw();
  });
}

// Snapshot, apply, and resync the whole UI. Both dice go through here so the
// undo button always refers to the last roll of either kind.
function applyRoll(state, message) {
  undoSnapshot = synth.getState();
  synth.applyState(state);
  applyStateToUI();
  refreshUndoButton();
  setStatus(message);
}

function refreshUndoButton() {
  if (undoBtn) undoBtn.disabled = !undoSnapshot;
}

async function refreshPresetList(selectName) {
  const sel = document.querySelector('#preset-select');
  try {
    const list = await listPresets();
    sel.innerHTML = '<option value="">— presets —</option>';
    for (const p of list) {
      const o = document.createElement('option');
      o.value = p.name;
      o.textContent = p.name;
      sel.appendChild(o);
    }
    if (selectName) sel.value = selectName;
  } catch (err) {
    setStatus('could not list presets: ' + err.message, true);
  }
}

function buildOscPanel(grid, osc) {
  const pre = osc === 0 ? 'o1' : 'o2';
  const { sec, header, body } = makePanel(`OSC ${osc + 1}`, 'osc');
  header.appendChild(makeControl(`${pre}_on`, synth.params[`${pre}_on`], onChange, registry));
  const picker = makeTablePicker(osc, synth, (o) => editor.open(o));
  pickers[osc] = picker;
  header.appendChild(picker.el);

  const canvas = document.createElement('canvas');
  canvas.className = 'wt-canvas';
  canvas.width = 300;
  canvas.height = 110;
  body.appendChild(canvas);
  wtDisplays[osc] = new WtDisplay(canvas);
  wtDisplays[osc].setPos(synth.params[`${pre}_pos`]);

  const P = synth.params;
  makeRow(body, [`${pre}_pos`, `${pre}_warpmode`, `${pre}_warp`, `${pre}_specmode`, `${pre}_spec`], P, onChange, registry);
  makeRow(body, [`${pre}_unison`, `${pre}_detune`, `${pre}_spread`, `${pre}_blend`], P, onChange, registry);
  makeRow(body, [`${pre}_semi`, `${pre}_fine`, `${pre}_rand`, `${pre}_level`, `${pre}_pan`], P, onChange, registry);
  grid.appendChild(sec);
}

// ---------------------------------------------------------------------------
// ARP panel (custom HTML — arp params don't go to the worklet)

let arpEls = null; // refs for applyStateToUI

function buildArpPanel() {
  const wrap = document.createElement('div');
  wrap.className = 'arp-body';

  const MODES   = ['Up', 'Down', 'Up+Down', 'Random', 'Played'];
  const DIVS    = [4, 8, 16, 32];
  const DIV_LBL = ['1/4', '1/8', '1/16', '1/32'];

  wrap.innerHTML = `
    <div class="arp-row">
      <button class="ctl toggle ${arp.enabled ? 'on' : ''}" id="arp-on">ARP ON</button>
      <button class="ctl toggle ${arp.hold ? 'on' : ''}" id="arp-hold">HOLD</button>
      <label class="arp-label">MODE
        <select id="arp-mode">${MODES.map((m, i) => `<option value="${i}"${arp.mode === i ? ' selected' : ''}>${m}</option>`).join('')}</select>
      </label>
      <label class="arp-label">RATE
        <select id="arp-div">${DIVS.map((d, i) => `<option value="${d}"${arp.division === d ? ' selected' : ''}>${DIV_LBL[i]}</option>`).join('')}</select>
      </label>
    </div>
    <div class="arp-row">
      <label class="arp-label">BPM
        <input id="arp-bpm" type="number" min="20" max="300" step="1" value="${arp.bpm}" class="arp-number">
      </label>
      <input id="arp-bpm-range" type="range" min="20" max="300" step="1" value="${arp.bpm}" class="arp-range">
      <label class="arp-label">OCT
        <select id="arp-oct">${[1,2,3,4].map(o => `<option value="${o}"${arp.octaves === o ? ' selected' : ''}>${o}</option>`).join('')}</select>
      </label>
      <label class="arp-label">GATE
        <input id="arp-gate" type="range" min="5" max="99" step="1" value="${Math.round(arp.gate * 100)}" class="arp-range">
        <span id="arp-gate-val">${Math.round(arp.gate * 100)}%</span>
      </label>
    </div>`;

  const onEl   = wrap.querySelector('#arp-on');
  const holdEl = wrap.querySelector('#arp-hold');
  const modeEl = wrap.querySelector('#arp-mode');
  const divEl  = wrap.querySelector('#arp-div');
  const bpmEl  = wrap.querySelector('#arp-bpm');
  const bpmRng = wrap.querySelector('#arp-bpm-range');
  const octEl  = wrap.querySelector('#arp-oct');
  const gateEl = wrap.querySelector('#arp-gate');
  const gateVal = wrap.querySelector('#arp-gate-val');

  onEl.addEventListener('click', () => {
    arp.enabled = onEl.classList.toggle('on');
    if (!arp.enabled) arp.panic();
    scheduleAutosave();
  });

  holdEl.addEventListener('click', () => {
    arp.hold = holdEl.classList.toggle('on');
    if (!arp.hold) arp.releaseHold();
    scheduleAutosave();
  });

  modeEl.addEventListener('change', () => { arp.mode    = Number(modeEl.value);  scheduleAutosave(); });
  divEl .addEventListener('change', () => { arp.division = Number(divEl.value);  scheduleAutosave(); });
  octEl .addEventListener('change', () => { arp.octaves  = Number(octEl.value);  scheduleAutosave(); });

  const syncBpm = (v) => {
    arp.bpm = v;
    bpmEl.value = v;
    bpmRng.value = v;
    scheduleAutosave();
  };
  bpmEl .addEventListener('input', () => syncBpm(Math.max(20, Math.min(300, Number(bpmEl.value) || 120))));
  bpmRng.addEventListener('input', () => syncBpm(Number(bpmRng.value)));

  gateEl.addEventListener('input', () => {
    arp.gate = Number(gateEl.value) / 100;
    gateVal.textContent = gateEl.value + '%';
    scheduleAutosave();
  });

  arpEls = { onEl, holdEl, modeEl, divEl, bpmEl, bpmRng, octEl, gateEl, gateVal };
  return wrap;
}

function syncArpUI() {
  if (!arpEls) return;
  const { onEl, holdEl, modeEl, divEl, bpmEl, bpmRng, octEl, gateEl, gateVal } = arpEls;
  onEl.classList.toggle('on', arp.enabled);
  holdEl.classList.toggle('on', arp.hold);
  modeEl.value = String(arp.mode);
  divEl.value  = String(arp.division);
  bpmEl.value  = arp.bpm;
  bpmRng.value = arp.bpm;
  octEl.value  = String(arp.octaves);
  gateEl.value = String(Math.round(arp.gate * 100));
  gateVal.textContent = Math.round(arp.gate * 100) + '%';
}

function buildPanels(root) {
  const grid = document.createElement('div');
  grid.id = 'panels';
  root.appendChild(grid);
  const P = synth.params;

  buildOscPanel(grid, 0);
  buildOscPanel(grid, 1);

  {
    const { sec, body } = makePanel('SUB + NOISE');
    makeRow(body, ['sub_level', 'sub_oct', 'sub_shape', 'noise_level'], P, onChange, registry);
    grid.appendChild(sec);
  }
  {
    const { sec, header, body } = makePanel('FILTER');
    header.appendChild(makeControl('flt_on', P.flt_on, onChange, registry));
    makeRow(body, ['flt_type', 'flt_cut', 'flt_res'], P, onChange, registry);
    makeRow(body, ['flt_drive', 'flt_env', 'flt_key'], P, onChange, registry);
    grid.appendChild(sec);
  }
  {
    const { sec, body } = makePanel('ENV 1 · AMP');
    makeRow(body, ['env1_a', 'env1_d', 'env1_s', 'env1_r'], P, onChange, registry);
    grid.appendChild(sec);
  }
  {
    const { sec, body } = makePanel('ENV 2 · MOD');
    makeRow(body, ['env2_a', 'env2_d', 'env2_s', 'env2_r'], P, onChange, registry);
    grid.appendChild(sec);
  }
  {
    const { sec, body } = makePanel('LFO 1');
    makeRow(body, ['lfo1_shape', 'lfo1_rate', 'lfo1_retrig'], P, onChange, registry);
    grid.appendChild(sec);
  }
  {
    const { sec, body } = makePanel('LFO 2');
    makeRow(body, ['lfo2_shape', 'lfo2_rate', 'lfo2_retrig'], P, onChange, registry);
    grid.appendChild(sec);
  }
  {
    const { sec, body } = makePanel('MOD MATRIX', 'matrix');
    for (let m = 1; m <= 4; m++) {
      makeRow(body, [`mod${m}_src`, `mod${m}_dst`, `mod${m}_amt`], P, onChange, registry);
    }
    grid.appendChild(sec);
  }
  {
    const { sec, body } = makePanel('ARPEGGIATOR', 'arp');
    body.appendChild(buildArpPanel());
    grid.appendChild(sec);
  }
  {
    const { sec, body } = makePanel('EFFECTS', 'fx');
    makeRow(body, ['fx_dist', 'fx_chor_rate', 'fx_chor_depth', 'fx_chor_mix'], P, onChange, registry);
    makeRow(body, ['fx_dly_time', 'fx_dly_fb', 'fx_dly_mix'], P, onChange, registry);
    makeRow(body, ['fx_rev_size', 'fx_rev_mix'], P, onChange, registry);
    grid.appendChild(sec);
  }
  {
    const { sec, body } = makePanel('GLOBAL');
    makeRow(body, ['glide', 'poly', 'velsens', 'master'], P, onChange, registry);
    grid.appendChild(sec);
  }
  {
    const { sec, body } = makePanel('OUTPUT');
    const canvas = document.createElement('canvas');
    canvas.className = 'scope-canvas';
    canvas.width = 300;
    canvas.height = 130;
    body.appendChild(canvas);
    grid.appendChild(sec);
    new Scope(canvas, synth.analyser);
  }
}

function buildKeyboardRow(root) {
  const row = document.createElement('div');
  row.id = 'kb-row';
  row.innerHTML = `
    <div id="kb-side">
      <button id="oct-down" class="small-btn">Oct −</button>
      <span id="oct-label">C4</span>
      <button id="oct-up" class="small-btn">Oct +</button>
      <label id="wheel-wrap">Mod<input id="wheel" type="range" min="0" max="1" step="0.01" value="0"></label>
    </div>`;
  const canvas = document.createElement('canvas');
  canvas.id = 'kb-canvas';
  canvas.width = 1100;
  canvas.height = 110;
  row.appendChild(canvas);
  root.appendChild(row);

  kb = new Keyboard(canvas, {
    onNoteOn: (n, v) => arp.noteOn(n, v),
    onNoteOff: (n) => arp.noteOff(n),
  });

  const octLabel = row.querySelector('#oct-label');
  const setOct = (o) => {
    kbOctave = Math.min(7, Math.max(0, o));
    kb.setOctave(kbOctave);
    octLabel.textContent = 'C' + kbOctave;
  };
  row.querySelector('#oct-down').addEventListener('click', () => setOct(kbOctave - 1));
  row.querySelector('#oct-up').addEventListener('click', () => setOct(kbOctave + 1));
  row.querySelector('#wheel').addEventListener('input', (e) => synth.wheel(Number(e.target.value)));
}

function applyStateToUI() {
  for (const [id, ctl] of registry) ctl.set(synth.params[id]);
  pickers[0]?.sync();
  pickers[1]?.sync();
  wtDisplays[0]?.setPos(synth.params.o1_pos);
  wtDisplays[1]?.setPos(synth.params.o2_pos);
  syncArpUI();
  scheduleAutosave();
}

// ---------------------------------------------------------------------------
// Computer keyboard

const KEYMAP = {
  KeyA: 0, KeyW: 1, KeyS: 2, KeyE: 3, KeyD: 4, KeyF: 5, KeyT: 6, KeyG: 7,
  KeyY: 8, KeyH: 9, KeyU: 10, KeyJ: 11, KeyK: 12, KeyO: 13, KeyL: 14,
  KeyP: 15, Semicolon: 16,
};
const downKeys = new Map(); // code -> note

function bindComputerKeyboard() {
  window.addEventListener('keydown', (e) => {
    if (e.repeat || e.metaKey || e.ctrlKey || e.altKey) return;
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
    if (e.code === 'KeyZ') { document.querySelector('#oct-down').click(); return; }
    if (e.code === 'KeyX') { document.querySelector('#oct-up').click(); return; }
    const off = KEYMAP[e.code];
    if (off === undefined || downKeys.has(e.code)) return;
    const note = (kbOctave + 1) * 12 + off;
    if (note > 127) return;
    downKeys.set(e.code, note);
    arp.noteOn(note, 0.9);
    kb.setPressed(note, true);
  });
  window.addEventListener('keyup', (e) => {
    const note = downKeys.get(e.code);
    if (note === undefined) return;
    downKeys.delete(e.code);
    arp.noteOff(note);
    kb.setPressed(note, false);
  });
  window.addEventListener('blur', () => {
    for (const note of downKeys.values()) {
      arp.noteOff(note);
      kb.setPressed(note, false);
    }
    downKeys.clear();
  });
}

// ---------------------------------------------------------------------------
// MIDI

async function bindMidi() {
  if (!navigator.requestMIDIAccess) return;
  try {
    const access = await navigator.requestMIDIAccess();
    const attach = () => {
      let n = 0;
      for (const input of access.inputs.values()) {
        input.onmidimessage = onMidi;
        n++;
      }
      if (n) setStatus(`MIDI: ${n} input${n > 1 ? 's' : ''} connected`);
    };
    access.onstatechange = attach;
    attach();
  } catch {
    /* MIDI permission denied — keyboard still works */
  }
}

function onMidi(e) {
  const [st, d1, d2] = e.data;
  const cmd = st & 0xf0;
  if (cmd === 0x90 && d2 > 0) {
    arp.noteOn(d1, d2 / 127);
    kb.setPressed(d1, true);
  } else if (cmd === 0x80 || (cmd === 0x90 && d2 === 0)) {
    arp.noteOff(d1);
    kb.setPressed(d1, false);
  } else if (cmd === 0xb0 && d1 === 1) {
    synth.wheel(d2 / 127);
    const w = document.querySelector('#wheel');
    if (w) w.value = String(d2 / 127);
  }
}

// ---------------------------------------------------------------------------
// Boot

async function boot() {
  const overlay = document.querySelector('#start-overlay');
  const msg = overlay.querySelector('.overlay-msg');
  try {
    await synth.init();
    await synth.resume();
  } catch (err) {
    msg.textContent = 'Audio engine failed to start: ' + err.message;
    msg.classList.add('err');
    console.error(err);
    return;
  }

  synth.onTableChange = (osc) => {
    wtDisplays[osc]?.setFrames(synth.display[osc]);
    pickers[osc]?.sync();
    scheduleAutosave();
  };
  synth.onError = (m) => setStatus(m, true);

  const root = document.querySelector('#app');
  buildHeader(root);
  buildPanels(root);
  buildKeyboardRow(root);
  editor = new WavetableEditor(synth, () => scheduleAutosave());

  // initial table displays
  wtDisplays[0].setFrames(synth.display[0]);
  wtDisplays[1].setFrames(synth.display[1]);

  bindComputerKeyboard();
  bindMidi();
  await refreshPresetList();

  const saved = loadAutosave();
  if (saved) {
    synth.applyState(saved);
    arp.applyState(saved.arp);
    applyStateToUI();
    setStatus('restored previous session');
  }

  overlay.remove();
  // diagnostics hook (used by selftest.html and handy in devtools)
  window.__spectra = { synth, registry };
}

document.querySelector('#start-overlay').addEventListener('click', () => {
  const overlay = document.querySelector('#start-overlay');
  if (overlay.dataset.busy) return;
  overlay.dataset.busy = '1';
  overlay.querySelector('.overlay-msg').textContent = 'starting…';
  boot();
}, { once: false });
