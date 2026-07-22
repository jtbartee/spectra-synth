// Wavetable editor modal: draw waveforms, sculpt harmonics, or type a
// formula — across multiple morph frames — and apply the result to either
// oscillator as a custom table (saved inside presets).

import { compileFormula } from './wavetables.js';

const DRAW_N = 256;
const HARM_N = 64;
const MAX_FRAMES = 8;

function sineFrame() {
  const f = new Float32Array(DRAW_N);
  for (let i = 0; i < DRAW_N; i++) f[i] = Math.sin((2 * Math.PI * i) / DRAW_N);
  return f;
}

export class WavetableEditor {
  constructor(synth, onApplied) {
    this.synth = synth;
    this.onApplied = onApplied;
    this.mode = 'draw';
    this.drawFrames = [sineFrame()];
    this.harmFrames = [(() => { const h = new Float32Array(HARM_N); h[0] = 1; return h; })()];
    this.formula = { expr: 'sin(2*PI*x) * (1-f) + saw(x) * f', frames: 9 };
    this.cur = 0;
    this.targetOsc = 0;
    this.buildDom();
  }

  buildDom() {
    const root = document.createElement('div');
    root.className = 'modal hidden';
    root.innerHTML = `
      <div class="modal-box">
        <div class="modal-head">
          <span class="modal-title">WAVETABLE EDITOR</span>
          <div class="tabs">
            <button data-mode="draw" class="tab on">Draw</button>
            <button data-mode="harm" class="tab">Harmonics</button>
            <button data-mode="formula" class="tab">Formula</button>
          </div>
          <button class="small-btn close-btn">✕</button>
        </div>
        <div class="frame-bar">
          <span class="frame-label"></span>
          <button class="small-btn f-prev">◀</button>
          <button class="small-btn f-next">▶</button>
          <button class="small-btn f-add">+ Frame</button>
          <button class="small-btn f-del">− Frame</button>
          <span class="seed-btns">
            <button class="small-btn" data-seed="sine">Sine</button>
            <button class="small-btn" data-seed="saw">Saw</button>
            <button class="small-btn" data-seed="square">Square</button>
            <button class="small-btn" data-seed="flat">Flat</button>
            <button class="small-btn" data-seed="smooth">Smooth</button>
            <button class="small-btn" data-seed="norm">Normalize</button>
          </span>
        </div>
        <canvas class="edit-canvas" width="760" height="280"></canvas>
        <div class="formula-bar hidden">
          <input class="formula-input" spellcheck="false"
            placeholder="f(x, f) — e.g.  sin(2*PI*x) * (1-f) + saw(x*(1+3*f)) * f">
          <label>Frames <input class="formula-frames" type="number" min="1" max="17" value="9"></label>
        </div>
        <div class="modal-foot">
          <span class="edit-status"></span>
          <span class="spacer"></span>
          <label>Apply to
            <select class="target-osc"><option value="0">Osc 1</option><option value="1">Osc 2</option></select>
          </label>
          <button class="small-btn apply-btn primary">Apply</button>
        </div>
      </div>`;
    document.body.appendChild(root);
    this.root = root;
    this.canvas = root.querySelector('.edit-canvas');
    this.status = root.querySelector('.edit-status');
    this.frameLabel = root.querySelector('.frame-label');
    this.formulaBar = root.querySelector('.formula-bar');
    this.formulaInput = root.querySelector('.formula-input');
    this.formulaFrames = root.querySelector('.formula-frames');

    root.querySelector('.close-btn').addEventListener('click', () => this.close());
    root.addEventListener('pointerdown', (e) => { if (e.target === root) this.close(); });

    for (const tab of root.querySelectorAll('.tab')) {
      tab.addEventListener('click', () => this.setMode(tab.dataset.mode));
    }
    root.querySelector('.f-prev').addEventListener('click', () => this.nav(-1));
    root.querySelector('.f-next').addEventListener('click', () => this.nav(1));
    root.querySelector('.f-add').addEventListener('click', () => this.addFrame());
    root.querySelector('.f-del').addEventListener('click', () => this.delFrame());
    for (const b of root.querySelectorAll('[data-seed]')) {
      b.addEventListener('click', () => this.seed(b.dataset.seed));
    }
    root.querySelector('.apply-btn').addEventListener('click', () => this.apply());
    root.querySelector('.target-osc').addEventListener('change', (e) => {
      this.targetOsc = Number(e.target.value);
    });

    this.formulaInput.value = this.formula.expr;
    this.formulaInput.addEventListener('input', () => {
      this.formula.expr = this.formulaInput.value;
      this.validateFormula();
      this.redraw();
    });
    this.formulaFrames.addEventListener('change', () => {
      this.formula.frames = Math.min(17, Math.max(1, Number(this.formulaFrames.value) || 9));
    });

    this.bindCanvas();
  }

  // ----- modal --------------------------------------------------------------

  open(osc) {
    this.targetOsc = osc;
    this.root.querySelector('.target-osc').value = String(osc);
    // seed from the oscillator's existing custom table, if any
    const src = this.synth.sources[osc];
    if (src.kind === 'custom' && src.data) {
      const d = src.data;
      if (d.mode === 'draw' && Array.isArray(d.frames)) {
        this.drawFrames = d.frames.slice(0, MAX_FRAMES).map((a) => Float32Array.from(a));
        this.setMode('draw');
      } else if (d.mode === 'harm' && Array.isArray(d.frames)) {
        this.harmFrames = d.frames.slice(0, MAX_FRAMES).map((a) => Float32Array.from(a));
        this.setMode('harm');
      } else if (d.mode === 'formula') {
        this.formula = { expr: String(d.expr || ''), frames: d.frames | 0 || 9 };
        this.formulaInput.value = this.formula.expr;
        this.formulaFrames.value = this.formula.frames;
        this.setMode('formula');
      }
    }
    this.cur = 0;
    this.root.classList.remove('hidden');
    this.redraw();
  }

  close() { this.root.classList.add('hidden'); }

  setMode(mode) {
    this.mode = mode;
    this.cur = Math.min(this.cur, this.frames().length - 1);
    for (const tab of this.root.querySelectorAll('.tab')) {
      tab.classList.toggle('on', tab.dataset.mode === mode);
    }
    this.formulaBar.classList.toggle('hidden', mode !== 'formula');
    this.root.querySelector('.frame-bar').style.visibility =
      mode === 'formula' ? 'hidden' : 'visible';
    if (mode === 'formula') this.validateFormula();
    else this.status.textContent = '';
    this.redraw();
  }

  frames() { return this.mode === 'harm' ? this.harmFrames : this.drawFrames; }

  nav(d) {
    const n = this.frames().length;
    this.cur = (this.cur + d + n) % n;
    this.redraw();
  }
  addFrame() {
    const fr = this.frames();
    if (fr.length >= MAX_FRAMES) return;
    fr.splice(this.cur + 1, 0, Float32Array.from(fr[this.cur]));
    this.cur++;
    this.redraw();
  }
  delFrame() {
    const fr = this.frames();
    if (fr.length <= 1) return;
    fr.splice(this.cur, 1);
    this.cur = Math.min(this.cur, fr.length - 1);
    this.redraw();
  }

  seed(kind) {
    if (this.mode === 'harm') {
      const h = this.harmFrames[this.cur];
      if (kind === 'flat') h.fill(0);
      else if (kind === 'norm') {
        const m = Math.max(...h.map(Math.abs), 1e-6);
        for (let i = 0; i < h.length; i++) h[i] /= m;
      } else {
        h.fill(0);
        if (kind === 'sine') h[0] = 1;
        if (kind === 'saw') for (let i = 0; i < h.length; i++) h[i] = 1 / (i + 1);
        if (kind === 'square') for (let i = 0; i < h.length; i += 2) h[i] = 1 / (i + 1);
        if (kind === 'smooth') h[0] = 1;
      }
      this.redraw();
      return;
    }
    const f = this.drawFrames[this.cur];
    switch (kind) {
      case 'sine': f.set(sineFrame()); break;
      case 'saw': for (let i = 0; i < DRAW_N; i++) f[i] = (i / DRAW_N) * 2 - 1; break;
      case 'square': for (let i = 0; i < DRAW_N; i++) f[i] = i < DRAW_N / 2 ? 1 : -1; break;
      case 'flat': f.fill(0); break;
      case 'smooth': {
        const c = Float32Array.from(f);
        for (let i = 0; i < DRAW_N; i++) {
          f[i] = (c[(i + DRAW_N - 1) % DRAW_N] + 2 * c[i] + c[(i + 1) % DRAW_N]) / 4;
        }
        break;
      }
      case 'norm': {
        let m = 1e-6;
        for (const v of f) m = Math.max(m, Math.abs(v));
        for (let i = 0; i < DRAW_N; i++) f[i] /= m;
        break;
      }
    }
    this.redraw();
  }

  // ----- canvas -------------------------------------------------------------

  bindCanvas() {
    const c = this.canvas;
    let drawing = false;
    let last = null;
    const toLocal = (e) => {
      const r = c.getBoundingClientRect();
      return {
        x: ((e.clientX - r.left) / r.width) * c.width,
        y: ((e.clientY - r.top) / r.height) * c.height,
      };
    };
    c.addEventListener('pointerdown', (e) => {
      if (this.mode === 'formula') return;
      drawing = true;
      c.setPointerCapture(e.pointerId);
      last = toLocal(e);
      this.paint(last, last);
    });
    c.addEventListener('pointermove', (e) => {
      if (!drawing) return;
      const p = toLocal(e);
      this.paint(last, p);
      last = p;
    });
    const stop = () => { drawing = false; last = null; };
    c.addEventListener('pointerup', stop);
    c.addEventListener('pointercancel', stop);
  }

  paint(a, b) {
    const W = this.canvas.width, H = this.canvas.height;
    if (this.mode === 'draw') {
      const f = this.drawFrames[this.cur];
      const i0 = Math.round((Math.min(a.x, b.x) / W) * (DRAW_N - 1));
      const i1 = Math.round((Math.max(a.x, b.x) / W) * (DRAW_N - 1));
      const v0 = 1 - 2 * (a.x <= b.x ? a.y : b.y) / H;
      const v1 = 1 - 2 * (a.x <= b.x ? b.y : a.y) / H;
      for (let i = Math.max(0, i0); i <= Math.min(DRAW_N - 1, i1); i++) {
        const t = i1 === i0 ? 0 : (i - i0) / (i1 - i0);
        f[i] = Math.min(1, Math.max(-1, v0 + (v1 - v0) * t));
      }
    } else if (this.mode === 'harm') {
      const h = this.harmFrames[this.cur];
      const bw = W / HARM_N;
      const i0 = Math.round(Math.min(a.x, b.x) / bw);
      const i1 = Math.round(Math.max(a.x, b.x) / bw);
      const v = Math.min(1, Math.max(0, 1 - b.y / H));
      for (let i = Math.max(0, i0); i <= Math.min(HARM_N - 1, i1); i++) h[i] = v;
    }
    this.redraw();
  }

  validateFormula() {
    try {
      compileFormula(this.formula.expr);
      this.status.textContent = '✓ formula ok — x: phase 0..1, f: frame 0..1';
      this.status.classList.remove('err');
      return true;
    } catch (err) {
      this.status.textContent = '✗ ' + err.message;
      this.status.classList.add('err');
      return false;
    }
  }

  currentWave() {
    // 256-point preview of the current frame
    if (this.mode === 'draw') return this.drawFrames[this.cur];
    if (this.mode === 'harm') {
      const h = this.harmFrames[this.cur];
      const w = new Float32Array(DRAW_N);
      for (let k = 0; k < HARM_N; k++) {
        if (!h[k]) continue;
        for (let i = 0; i < DRAW_N; i++) {
          w[i] += h[k] * Math.sin((2 * Math.PI * (k + 1) * i) / DRAW_N);
        }
      }
      let m = 1;
      for (const v of w) m = Math.max(m, Math.abs(v));
      for (let i = 0; i < DRAW_N; i++) w[i] /= m;
      return w;
    }
    try {
      const fn = compileFormula(this.formula.expr);
      const w = new Float32Array(DRAW_N);
      for (let i = 0; i < DRAW_N; i++) {
        const v = fn(i / DRAW_N, 0);
        w[i] = Number.isFinite(v) ? Math.min(1, Math.max(-1, v)) : 0;
      }
      return w;
    } catch {
      return new Float32Array(DRAW_N);
    }
  }

  redraw() {
    const fr = this.frames();
    this.frameLabel.textContent = `Frame ${this.cur + 1}/${fr.length}`;
    const c = this.canvas, ctx = c.getContext('2d');
    const W = c.width, H = c.height;
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = '#111217';
    ctx.fillRect(0, 0, W, H);
    ctx.strokeStyle = 'rgba(255,255,255,0.08)';
    ctx.beginPath();
    ctx.moveTo(0, H / 2); ctx.lineTo(W, H / 2);
    ctx.stroke();

    if (this.mode === 'harm') {
      const h = this.harmFrames[this.cur];
      const bw = W / HARM_N;
      for (let i = 0; i < HARM_N; i++) {
        const bh = h[i] * (H - 8);
        ctx.fillStyle = i % 2 ? '#7c5cff' : '#5edeff';
        ctx.fillRect(i * bw + 1, H - bh, bw - 2, bh);
      }
      return;
    }

    const w = this.currentWave();
    ctx.beginPath();
    for (let i = 0; i < w.length; i++) {
      const x = (i / (w.length - 1)) * W;
      const y = H / 2 - w[i] * (H / 2 - 6);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = '#5edeff';
    ctx.lineWidth = 2;
    ctx.stroke();
  }

  // ----- apply --------------------------------------------------------------

  apply() {
    let data;
    if (this.mode === 'draw') {
      data = {
        mode: 'draw',
        frames: this.drawFrames.map((f) => Array.from(f, (v) => Math.round(v * 1e4) / 1e4)),
      };
    } else if (this.mode === 'harm') {
      data = {
        mode: 'harm',
        frames: this.harmFrames.map((f) => Array.from(f, (v) => Math.round(v * 1e4) / 1e4)),
      };
    } else {
      if (!this.validateFormula()) return;
      data = { mode: 'formula', expr: this.formula.expr, frames: this.formula.frames };
    }
    try {
      this.synth.setTableSource(this.targetOsc, { kind: 'custom', data });
      this.status.textContent = `✓ applied to Osc ${this.targetOsc + 1}`;
      this.status.classList.remove('err');
      if (this.onApplied) this.onApplied(this.targetOsc);
    } catch (err) {
      this.status.textContent = '✗ ' + err.message;
      this.status.classList.add('err');
    }
  }
}
