// UI toolkit: knobs/selects/toggles, panel builder, wavetable display,
// scope/spectrum, and the on-screen piano keyboard.

import { PARAM_MAP, tToValue, valueToT, fmtValue } from './params.js';
import { FACTORY_NAMES } from './wavetables.js';

// ---------------------------------------------------------------------------
// Controls. Every control registers itself in `registry` (id -> {set, spec}).

export function makeKnob(spec, value, onChange, registry) {
  const el = document.createElement('div');
  el.className = 'ctl knob';
  el.innerHTML = `
    <div class="knob-dial"><div class="knob-ptr"></div></div>
    <div class="ctl-label">${spec.label}</div>
    <div class="ctl-value"></div>`;
  const dial = el.querySelector('.knob-dial');
  const ptr = el.querySelector('.knob-ptr');
  const valEl = el.querySelector('.ctl-value');

  let cur = value;
  function render() {
    const t = valueToT(spec, cur);
    const deg = -135 + t * 270;
    ptr.style.transform = `rotate(${deg}deg)`;
    const start = spec.bipolar ? 0.5 : 0;
    const a0 = Math.min(start, t) * 270 - 135;
    const a1 = Math.max(start, t) * 270 - 135;
    dial.style.background =
      `conic-gradient(from 180deg, #2b2e36 0deg ${a0 + 180}deg, var(--accent) ${a0 + 180}deg ${a1 + 180}deg, #2b2e36 ${a1 + 180}deg 360deg)`;
    valEl.textContent = fmtValue(spec, cur);
  }

  function setValue(v, fire = false) {
    cur = Math.min(spec.max, Math.max(spec.min, v));
    if (spec.step) cur = Math.round(cur / spec.step) * spec.step;
    render();
    if (fire) onChange(spec.id, cur);
  }

  let dragT = 0;
  dial.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    dial.setPointerCapture(e.pointerId);
    dragT = valueToT(spec, cur);
    let lastY = e.clientY;
    const move = (ev) => {
      const dy = lastY - ev.clientY;
      lastY = ev.clientY;
      dragT = Math.min(1, Math.max(0, dragT + dy * (ev.shiftKey ? 0.001 : 0.005)));
      setValue(tToValue(spec, dragT), true);
    };
    const up = () => {
      dial.removeEventListener('pointermove', move);
      dial.removeEventListener('pointerup', up);
      dial.removeEventListener('pointercancel', up);
    };
    dial.addEventListener('pointermove', move);
    dial.addEventListener('pointerup', up);
    dial.addEventListener('pointercancel', up);
  });
  dial.addEventListener('dblclick', () => setValue(spec.def, true));
  dial.addEventListener('wheel', (e) => {
    e.preventDefault();
    const t = valueToT(spec, cur) - Math.sign(e.deltaY) * (e.shiftKey ? 0.002 : 0.02);
    setValue(tToValue(spec, Math.min(1, Math.max(0, t))), true);
  }, { passive: false });

  setValue(value);
  registry.set(spec.id, { spec, el, set: (v) => setValue(v, false) });
  return el;
}

export function makeSelect(spec, value, onChange, registry) {
  const el = document.createElement('div');
  el.className = 'ctl sel';
  const label = document.createElement('div');
  label.className = 'ctl-label';
  label.textContent = spec.label;
  const select = document.createElement('select');
  spec.options.forEach((opt, i) => {
    const o = document.createElement('option');
    o.value = i;
    o.textContent = opt;
    select.appendChild(o);
  });
  select.value = value | 0;
  select.addEventListener('change', () => onChange(spec.id, Number(select.value)));
  el.append(select, label);
  registry.set(spec.id, { spec, el, set: (v) => { select.value = v | 0; } });
  return el;
}

export function makeToggle(spec, value, onChange, registry) {
  const el = document.createElement('button');
  el.className = 'ctl toggle' + (value ? ' on' : '');
  el.textContent = spec.label;
  el.addEventListener('click', () => {
    const v = el.classList.toggle('on') ? 1 : 0;
    onChange(spec.id, v);
  });
  registry.set(spec.id, {
    spec, el,
    set: (v) => el.classList.toggle('on', !!v),
  });
  return el;
}

export function makeControl(id, value, onChange, registry) {
  const spec = PARAM_MAP[id];
  if (!spec) throw new Error('unknown param ' + id);
  if (spec.type === 'select') return makeSelect(spec, value, onChange, registry);
  if (spec.type === 'toggle') return makeToggle(spec, value, onChange, registry);
  return makeKnob(spec, value, onChange, registry);
}

// ---------------------------------------------------------------------------
// Panels

export function makePanel(title, className = '') {
  const sec = document.createElement('section');
  sec.className = 'panel ' + className;
  const h = document.createElement('header');
  h.innerHTML = `<span class="panel-title">${title}</span>`;
  sec.appendChild(h);
  const body = document.createElement('div');
  body.className = 'panel-body';
  sec.appendChild(body);
  return { sec, header: h, body };
}

export function makeRow(body, ids, params, onChange, registry) {
  const row = document.createElement('div');
  row.className = 'ctl-row';
  for (const id of ids) row.appendChild(makeControl(id, params[id], onChange, registry));
  body.appendChild(row);
  return row;
}

// ---------------------------------------------------------------------------
// Wavetable 3D-ish display

export class WtDisplay {
  constructor(canvas) {
    this.canvas = canvas;
    this.frames = null;
    this.pos = 0;
  }
  setFrames(frames) { this.frames = frames; this.draw(); }
  setPos(p) { this.pos = p; this.draw(); }
  draw() {
    const c = this.canvas;
    const ctx = c.getContext('2d');
    const W = c.width, H = c.height;
    ctx.clearRect(0, 0, W, H);
    if (!this.frames || !this.frames.length) return;

    const frames = this.frames;
    const maxLines = 20;
    const step = Math.max(1, Math.ceil(frames.length / maxLines));
    const idxs = [];
    for (let i = 0; i < frames.length; i += step) idxs.push(i);
    if (idxs[idxs.length - 1] !== frames.length - 1) idxs.push(frames.length - 1);

    const depth = idxs.length;
    const dx = (W * 0.25) / Math.max(1, depth - 1);
    const dy = (H * 0.45) / Math.max(1, depth - 1);
    const ww = W * 0.7;
    const wh = H * 0.38;
    const curFrame = this.pos * (frames.length - 1);

    for (let d = depth - 1; d >= 0; d--) {
      const fi = idxs[d];
      const f = frames[fi];
      const x0 = 6 + d * dx;
      const y0 = H - 12 - d * dy;
      const near = Math.max(0, 1 - Math.abs(fi - curFrame) / Math.max(1, step));
      ctx.beginPath();
      for (let i = 0; i < f.length; i++) {
        const x = x0 + (i / (f.length - 1)) * ww;
        const y = y0 - (f[i] * 0.5 + 0.5) * wh;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      const base = 0.18 + 0.5 * (d / depth);
      if (near > 0.02) {
        ctx.strokeStyle = `rgba(94, 222, 255, ${0.35 + near * 0.65})`;
        ctx.lineWidth = 1 + near;
      } else {
        ctx.strokeStyle = `rgba(120, 130, 160, ${base * 0.7})`;
        ctx.lineWidth = 1;
      }
      ctx.stroke();
    }
  }
}

// ---------------------------------------------------------------------------
// Scope + spectrum

export class Scope {
  constructor(canvas, analyser) {
    this.canvas = canvas;
    this.analyser = analyser;
    this.wave = new Float32Array(analyser.fftSize);
    this.freq = new Uint8Array(analyser.frequencyBinCount);
    this.running = true;
    this.loop = this.loop.bind(this);
    requestAnimationFrame(this.loop);
  }
  loop() {
    if (!this.running) return;
    const c = this.canvas, ctx = c.getContext('2d');
    const W = c.width, H = c.height;
    ctx.clearRect(0, 0, W, H);

    this.analyser.getFloatTimeDomainData(this.wave);
    this.analyser.getByteFrequencyData(this.freq);

    // spectrum (bottom layer)
    const bins = 96;
    const bw = W / bins;
    ctx.fillStyle = 'rgba(124, 92, 255, 0.45)';
    for (let i = 0; i < bins; i++) {
      // log-spaced bin pick
      const idx = Math.min(this.freq.length - 1,
        Math.floor(Math.pow(this.freq.length, i / bins)));
      const v = this.freq[idx] / 255;
      const h = v * H * 0.95;
      ctx.fillRect(i * bw + 1, H - h, bw - 2, h);
    }

    // waveform (top layer)
    ctx.beginPath();
    for (let i = 0; i < this.wave.length; i++) {
      const x = (i / (this.wave.length - 1)) * W;
      const y = H / 2 - this.wave[i] * H * 0.45;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = 'rgba(94, 222, 255, 0.9)';
    ctx.lineWidth = 1.5;
    ctx.stroke();

    requestAnimationFrame(this.loop);
  }
}

// ---------------------------------------------------------------------------
// On-screen piano keyboard

const WHITE_OFFSETS = [0, 2, 4, 5, 7, 9, 11];
const BLACK_OFFSETS = { 0: 1, 1: 3, 3: 6, 4: 8, 5: 10 }; // whiteIndex -> semitone

export class Keyboard {
  constructor(canvas, { onNoteOn, onNoteOff }) {
    this.canvas = canvas;
    this.onNoteOn = onNoteOn;
    this.onNoteOff = onNoteOff;
    this.baseOctave = 4; // C4 leftmost
    this.octaves = 3;
    this.pressed = new Set();
    this.pointerNote = new Map(); // pointerId -> note

    canvas.addEventListener('pointerdown', (e) => {
      canvas.setPointerCapture(e.pointerId);
      const note = this.noteAt(e);
      if (note != null) this.press(e.pointerId, note);
    });
    canvas.addEventListener('pointermove', (e) => {
      if (!this.pointerNote.has(e.pointerId)) return;
      const note = this.noteAt(e);
      const cur = this.pointerNote.get(e.pointerId);
      if (note != null && note !== cur) {
        this.releasePointer(e.pointerId);
        this.press(e.pointerId, note);
      }
    });
    const up = (e) => this.releasePointer(e.pointerId);
    canvas.addEventListener('pointerup', up);
    canvas.addEventListener('pointercancel', up);
    this.draw();
  }

  press(pid, note) {
    this.pointerNote.set(pid, note);
    this.setPressed(note, true);
    this.onNoteOn(note, 0.9);
  }
  releasePointer(pid) {
    const note = this.pointerNote.get(pid);
    if (note == null) return;
    this.pointerNote.delete(pid);
    this.setPressed(note, false);
    this.onNoteOff(note);
  }
  setPressed(note, on) {
    if (on) this.pressed.add(note);
    else this.pressed.delete(note);
    this.draw();
  }
  setOctave(o) {
    this.baseOctave = Math.min(7, Math.max(0, o));
    this.draw();
  }

  noteAt(e) {
    const rect = this.canvas.getBoundingClientRect();
    const x = ((e.clientX - rect.left) / rect.width) * this.canvas.width;
    const y = ((e.clientY - rect.top) / rect.height) * this.canvas.height;
    const W = this.canvas.width, H = this.canvas.height;
    const whites = this.octaves * 7;
    const ww = W / whites;
    const wi = Math.min(whites - 1, Math.max(0, Math.floor(x / ww)));
    const oct = Math.floor(wi / 7);
    const inOct = wi % 7;
    // black keys take the top 60%
    if (y < H * 0.6) {
      const xin = x - wi * ww;
      if (xin > ww * 0.65 && inOct in BLACK_OFFSETS) {
        return this.clampNote((this.baseOctave + 1 + oct) * 12 + BLACK_OFFSETS[inOct]);
      }
      const prev = (inOct + 6) % 7;
      if (xin < ww * 0.35 && inOct > 0 && prev in BLACK_OFFSETS) {
        return this.clampNote((this.baseOctave + 1 + oct) * 12 + BLACK_OFFSETS[prev]);
      }
    }
    return this.clampNote((this.baseOctave + 1 + oct) * 12 + WHITE_OFFSETS[inOct]);
  }
  clampNote(n) { return n >= 0 && n <= 127 ? n : null; }

  draw() {
    const c = this.canvas, ctx = c.getContext('2d');
    const W = c.width, H = c.height;
    const whites = this.octaves * 7;
    const ww = W / whites;
    ctx.clearRect(0, 0, W, H);
    // white keys
    for (let i = 0; i < whites; i++) {
      const oct = Math.floor(i / 7);
      const note = (this.baseOctave + 1 + oct) * 12 + WHITE_OFFSETS[i % 7];
      ctx.fillStyle = this.pressed.has(note) ? '#5edeff' : '#e8e9ee';
      ctx.fillRect(i * ww + 1, 0, ww - 2, H - 1);
      if (i % 7 === 0) {
        ctx.fillStyle = '#888';
        ctx.font = '10px sans-serif';
        ctx.fillText('C' + (this.baseOctave + oct), i * ww + 4, H - 6);
      }
    }
    // black keys
    for (let i = 0; i < whites; i++) {
      const inOct = i % 7;
      if (!(inOct in BLACK_OFFSETS)) continue;
      const oct = Math.floor(i / 7);
      const note = (this.baseOctave + 1 + oct) * 12 + BLACK_OFFSETS[inOct];
      const x = (i + 1) * ww - ww * 0.32;
      ctx.fillStyle = this.pressed.has(note) ? '#7c5cff' : '#16171c';
      ctx.fillRect(x, 0, ww * 0.64, H * 0.6);
    }
  }
}

// ---------------------------------------------------------------------------
// Oscillator table picker (factory names + Custom)

export function makeTablePicker(osc, synth, onEdit) {
  const wrap = document.createElement('div');
  wrap.className = 'table-picker';
  const select = document.createElement('select');
  for (const name of FACTORY_NAMES) {
    const o = document.createElement('option');
    o.value = 'factory:' + name;
    o.textContent = name;
    select.appendChild(o);
  }
  const custom = document.createElement('option');
  custom.value = 'custom';
  custom.textContent = 'Custom…';
  select.appendChild(custom);

  select.addEventListener('change', () => {
    const v = select.value;
    if (v === 'custom') {
      onEdit(osc);
      sync(); // revert display until the editor applies something
    } else {
      synth.setTableSource(osc, { kind: 'factory', name: v.slice(8) });
    }
  });

  const edit = document.createElement('button');
  edit.className = 'small-btn';
  edit.textContent = '✎ Edit';
  edit.title = 'Open wavetable editor (model your own table)';
  edit.addEventListener('click', () => onEdit(osc));

  function sync() {
    const src = synth.sources[osc];
    select.value = src.kind === 'custom' ? 'custom' : 'factory:' + src.name;
  }
  sync();

  wrap.append(select, edit);
  return { el: wrap, sync };
}
