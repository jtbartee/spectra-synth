// Wavetable construction, spectral warping, and band-limited mip building.
//
// A table is a set of "harmonic frames": for each morph frame, complex
// harmonic amplitudes c[h] for h = 1..HARMONICS (index 0 unused / DC removed).
// From those we synthesize MIPS band-limited time-domain copies (one per
// octave) via inverse FFT, so high notes never alias.

import { fft } from './fft.js';

export const FRAME = 2048;       // samples per frame
export const HARMONICS = 1024;   // FRAME / 2
export const MIPS = 8;           // mip k allows harmonics up to HARMONICS >> k

// ---------------------------------------------------------------------------
// Harmonic-frame helpers

export function emptyHarmFrame() {
  return { re: new Float32Array(HARMONICS + 1), im: new Float32Array(HARMONICS + 1) };
}

// Analyze one time-domain frame (any length, power of two not required for
// input — we resample to FRAME first) into a harmonic frame.
export function analyzeFrame(samples) {
  const re = new Float32Array(FRAME);
  const im = new Float32Array(FRAME);
  // Resample input to FRAME points (linear).
  const n = samples.length;
  for (let i = 0; i < FRAME; i++) {
    const x = (i / FRAME) * n;
    const i0 = Math.floor(x) % n;
    const i1 = (i0 + 1) % n;
    const fx = x - Math.floor(x);
    re[i] = samples[i0] + (samples[i1] - samples[i0]) * fx;
  }
  fft(re, im, false);
  const out = emptyHarmFrame();
  // X[h] = (n/2) * conj-ish complex amplitude; store c[h] = 2*X[h]/n.
  for (let h = 1; h <= HARMONICS; h++) {
    out.re[h] = (2 * re[h]) / FRAME;
    out.im[h] = (2 * im[h]) / FRAME;
  }
  return out;
}

// Synthesize a harmonic frame to time domain, keeping harmonics <= maxH.
function synthFrame(hf, maxH, outRe, outIm) {
  outRe.fill(0);
  outIm.fill(0);
  const top = Math.min(maxH, HARMONICS);
  for (let h = 1; h <= top; h++) {
    const cr = (hf.re[h] * FRAME) / 2;
    const ci = (hf.im[h] * FRAME) / 2;
    outRe[h] = cr; outIm[h] = ci;
    outRe[FRAME - h] = cr; outIm[FRAME - h] = -ci;
  }
  fft(outRe, outIm, true);
}

// Build all mip levels for a set of harmonic frames.
// Returns { numFrames, frameSize, mips } where mips[k] is a Float32Array of
// numFrames * (FRAME + 1) samples (each frame has a guard sample for
// wrap-free linear interpolation), and displayFrames for UI drawing.
export function buildMips(harmFrames) {
  const numFrames = harmFrames.length;
  const stride = FRAME + 1;
  const mips = [];
  const scratchRe = new Float32Array(FRAME);
  const scratchIm = new Float32Array(FRAME);

  for (let k = 0; k < MIPS; k++) {
    const maxH = HARMONICS >> k;
    const buf = new Float32Array(numFrames * stride);
    for (let f = 0; f < numFrames; f++) {
      synthFrame(harmFrames[f], maxH, scratchRe, scratchIm);
      const base = f * stride;
      for (let i = 0; i < FRAME; i++) buf[base + i] = scratchRe[i];
      buf[base + FRAME] = buf[base]; // guard
    }
    mips.push(buf);
  }

  // Normalize all mips by one shared factor (the global peak) so loudness
  // doesn't jump between octaves and no mip ever exceeds ±0.95 (band-limited
  // truncation can overshoot the full-band peak via Gibbs ripple).
  let peak = 0;
  for (const m of mips) {
    for (let i = 0; i < m.length; i++) {
      const a = Math.abs(m[i]);
      if (a > peak) peak = a;
    }
  }
  if (peak > 1e-9) {
    const g = 0.95 / peak;
    for (const m of mips) for (let i = 0; i < m.length; i++) m[i] *= g;
  }

  // Small preview copies for the UI (128 points per frame, from mip 0).
  const displayFrames = [];
  for (let f = 0; f < numFrames; f++) {
    const d = new Float32Array(128);
    const base = f * stride;
    for (let i = 0; i < 128; i++) d[i] = mips[0][base + ((i * FRAME) >> 7)];
    displayFrames.push(d);
  }

  return { numFrames, frameSize: FRAME, mips, displayFrames };
}

// ---------------------------------------------------------------------------
// Spectral warping (Vital's "spectral morph" row). Operates on harmonic
// frames and is recomputed on the main thread when the knob moves.

export function spectralWarp(harmFrames, mode, amt) {
  if (!mode || amt <= 0) return harmFrames;
  const out = [];
  // Deterministic pseudo-random for Disperse so the result is stable.
  let seed = 1234567;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };

  for (const hf of harmFrames) {
    const o = emptyHarmFrame();
    switch (mode) {
      case 1: { // Smooth — progressive low-pass on the harmonic series
        const k = amt * amt * 0.4;
        for (let h = 1; h <= HARMONICS; h++) {
          const g = Math.exp(-(h - 1) * k);
          o.re[h] = hf.re[h] * g;
          o.im[h] = hf.im[h] * g;
        }
        break;
      }
      case 2: { // Tilt — brighten by boosting highs relative to lows
        for (let h = 1; h <= HARMONICS; h++) {
          const g = Math.pow(h, amt * 1.2);
          o.re[h] = hf.re[h] * g;
          o.im[h] = hf.im[h] * g;
        }
        break;
      }
      case 3: { // Stretch — remap harmonic h to h * (1 + 3*amt)
        const m = 1 + 3 * amt;
        for (let h = 1; h <= HARMONICS; h++) {
          const t = Math.round(h * m);
          if (t > HARMONICS) break;
          o.re[t] += hf.re[h];
          o.im[t] += hf.im[h];
        }
        break;
      }
      case 4: { // Shift — slide the whole spectrum up by up to 64 bins
        const s = Math.round(amt * 64);
        for (let h = 1; h <= HARMONICS; h++) {
          const t = h + s;
          if (t > HARMONICS) break;
          o.re[t] = hf.re[h];
          o.im[t] = hf.im[h];
        }
        // keep the fundamental present so pitch reads correctly
        o.re[1] += hf.re[1] * 0.3;
        o.im[1] += hf.im[1] * 0.3;
        break;
      }
      case 5: { // Comb — attenuate harmonics that aren't multiples of N
        const n = 2 + Math.round(amt * 6);
        for (let h = 1; h <= HARMONICS; h++) {
          const keep = h === 1 || h % n === 0 ? 1 : 1 - amt;
          o.re[h] = hf.re[h] * keep;
          o.im[h] = hf.im[h] * keep;
        }
        break;
      }
      case 6: { // Disperse — scramble harmonic phases (lush/glassy)
        for (let h = 1; h <= HARMONICS; h++) {
          const mag = Math.hypot(hf.re[h], hf.im[h]);
          if (mag < 1e-12) continue;
          const ph0 = Math.atan2(hf.im[h], hf.re[h]);
          const ph = ph0 + (rand() * 2 - 1) * Math.PI * amt * (h > 1 ? 1 : 0);
          o.re[h] = mag * Math.cos(ph);
          o.im[h] = mag * Math.sin(ph);
        }
        break;
      }
      default:
        return harmFrames;
    }
    out.push(o);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Factory tables. Each builder returns an array of harmonic frames.

function sineHarm(h, mag) {
  // "sine-phase" harmonic: c[h] = -i*mag so the time signal is mag*sin(2πhx)
  return { r: 0, i: -mag };
}

function shapeHarmonics(shape) {
  // returns mag/phase arrays (length HARMONICS+1) for classic shapes
  const re = new Float32Array(HARMONICS + 1);
  const im = new Float32Array(HARMONICS + 1);
  for (let h = 1; h <= HARMONICS; h++) {
    let m = 0, sign = 1;
    switch (shape) {
      case 'sine': m = h === 1 ? 1 : 0; break;
      case 'triangle':
        if (h % 2 === 1) {
          m = 1 / (h * h);
          sign = ((h - 1) / 2) % 2 === 0 ? 1 : -1;
        }
        break;
      case 'saw': m = 1 / h; break;
      case 'square': if (h % 2 === 1) m = 1 / h; break;
    }
    const c = sineHarm(h, m * sign);
    re[h] = c.r; im[h] = c.i;
  }
  return { re, im };
}

function pulseHarmonics(width) {
  const re = new Float32Array(HARMONICS + 1);
  const im = new Float32Array(HARMONICS + 1);
  for (let h = 1; h <= HARMONICS; h++) {
    const m = (2 / (Math.PI * h)) * Math.sin(Math.PI * h * width);
    im[h] = -m;
  }
  return { re, im };
}

function blend(a, b, t) {
  const o = emptyHarmFrame();
  for (let h = 1; h <= HARMONICS; h++) {
    o.re[h] = a.re[h] + (b.re[h] - a.re[h]) * t;
    o.im[h] = a.im[h] + (b.im[h] - a.im[h]) * t;
  }
  return o;
}

export const FACTORY_TABLES = {
  'Basic Shapes': () => {
    const shapes = ['sine', 'triangle', 'saw', 'square'].map(shapeHarmonics);
    shapes.push(pulseHarmonics(0.12));
    const frames = [];
    const N = 17;
    for (let f = 0; f < N; f++) {
      const t = (f / (N - 1)) * (shapes.length - 1);
      const i = Math.min(shapes.length - 2, Math.floor(t));
      frames.push(blend(shapes[i], shapes[i + 1], t - i));
    }
    return frames;
  },

  'Harmonic Sweep': () => {
    const frames = [];
    const N = 17;
    for (let f = 0; f < N; f++) {
      const o = emptyHarmFrame();
      const t = f / (N - 1);
      const cutoff = 1 + t * t * 80;       // sweeping low-pass on a saw
      const peak = 1 + t * 60;             // with a resonant bump at the edge
      for (let h = 1; h <= HARMONICS; h++) {
        const lp = 1 / (1 + Math.pow(h / cutoff, 6));
        const res = 2.5 * Math.exp(-Math.pow((h - peak) / 3, 2));
        const m = (1 / h) * (lp + res * lp);
        o.im[h] = -m;
      }
      frames.push(o);
    }
    return frames;
  },

  'PWM': () => {
    const frames = [];
    const N = 17;
    for (let f = 0; f < N; f++) {
      const w = 0.5 - (f / (N - 1)) * 0.46;
      frames.push((() => {
        const p = pulseHarmonics(w);
        const o = emptyHarmFrame();
        o.re.set(p.re); o.im.set(p.im);
        return o;
      })());
    }
    return frames;
  },

  'Vox': () => {
    // Saw through morphing formant peaks (rough vowel sweep A→O→E→I).
    const vowels = [
      [800, 1150, 2900], [450, 800, 2830], [400, 1700, 2600], [250, 1750, 3050],
    ];
    const baseHz = 110; // formants expressed for a low voice; h = freq/base
    const frames = [];
    const N = 17;
    for (let f = 0; f < N; f++) {
      const t = (f / (N - 1)) * (vowels.length - 1);
      const i = Math.min(vowels.length - 2, Math.floor(t));
      const ft = t - i;
      const fm = vowels[i].map((v, k) => v + (vowels[i + 1][k] - v) * ft);
      const o = emptyHarmFrame();
      for (let h = 1; h <= 256; h++) {
        let g = 0.02;
        for (let k = 0; k < fm.length; k++) {
          const center = fm[k] / baseHz;
          const bw = 2 + k * 2;
          g += Math.exp(-Math.pow((h - center) / bw, 2)) * (1 - k * 0.25);
        }
        o.im[h] = -(1 / h) * g * 3;
      }
      frames.push(o);
    }
    return frames;
  },

  'Metallic': () => {
    // Sparse quasi-inharmonic partials, growing denser across the table.
    const frames = [];
    const N = 17;
    let seed = 99;
    const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
    const partials = [];
    let p = 1;
    while (p <= 700) { partials.push(Math.round(p)); p = p * 1.83 + 0.7; }
    const phases = partials.map(() => rand() * Math.PI * 2);
    for (let f = 0; f < N; f++) {
      const t = f / (N - 1);
      const o = emptyHarmFrame();
      o.im[1] = -0.6; // anchor the fundamental
      partials.forEach((h, k) => {
        if (h > HARMONICS) return;
        const m = (0.9 / (k + 1)) * (0.25 + 0.75 * t);
        const ph = phases[k] + t * k * 2;
        o.re[h] += m * Math.cos(ph);
        o.im[h] += m * Math.sin(ph);
      });
      frames.push(o);
    }
    return frames;
  },

  'Digital': () => {
    // Sine quantized to fewer and fewer steps — crunchy bit-reduced shapes.
    const frames = [];
    const N = 17;
    for (let f = 0; f < N; f++) {
      const steps = Math.max(2, Math.round(64 / Math.pow(2, (f / (N - 1)) * 5)));
      const wave = new Float32Array(FRAME);
      for (let i = 0; i < FRAME; i++) {
        const s = Math.sin((2 * Math.PI * i) / FRAME);
        wave[i] = Math.round(s * steps) / steps;
      }
      frames.push(analyzeFrame(wave));
    }
    return frames;
  },

  'Sine': () => {
    const o = emptyHarmFrame();
    o.im[1] = -1;
    return [o];
  },
};

export const FACTORY_NAMES = Object.keys(FACTORY_TABLES);

// ---------------------------------------------------------------------------
// Custom tables from the editor. `data` is the small serializable form that
// gets stored in presets.
//   { mode: 'draw',    frames: [[256 samples], ...] }
//   { mode: 'harm',    frames: [[64 magnitudes], ...] }
//   { mode: 'formula', expr: 'sin(2*PI*x) * (1-f)', frames: 9 }

export function buildCustomHarmFrames(data) {
  if (!data || typeof data !== 'object') throw new Error('bad custom table data');

  if (data.mode === 'draw') {
    return data.frames.map((arr) => {
      const wave = Float32Array.from(arr, (v) => clampSample(v));
      removeDC(wave);
      return analyzeFrame(wave);
    });
  }

  if (data.mode === 'harm') {
    return data.frames.map((arr) => {
      const o = emptyHarmFrame();
      for (let h = 1; h <= Math.min(64, arr.length); h++) {
        const m = clampSample(arr[h - 1]);
        o.im[h] = -m;
      }
      return o;
    });
  }

  if (data.mode === 'formula') {
    const n = Math.min(17, Math.max(1, data.frames | 0 || 9));
    const fn = compileFormula(data.expr);
    const frames = [];
    for (let f = 0; f < n; f++) {
      const fv = n === 1 ? 0 : f / (n - 1);
      const wave = new Float32Array(FRAME);
      for (let i = 0; i < FRAME; i++) {
        const v = fn(i / FRAME, fv);
        wave[i] = Number.isFinite(v) ? clampSample(v) : 0;
      }
      removeDC(wave);
      frames.push(analyzeFrame(wave));
    }
    return frames;
  }

  throw new Error(`unknown custom table mode "${data.mode}"`);
}

export function compileFormula(expr) {
  if (typeof expr !== 'string' || expr.length > 1000) throw new Error('bad formula');
  // Runs client-side in the user's own browser; expose Math only.
  const fn = new Function(
    'x', 'f',
    `"use strict";
     const {sin,cos,tan,asin,acos,atan,atan2,abs,sign,floor,ceil,round,sqrt,cbrt,pow,exp,log,log2,min,max,PI,E,hypot,tanh,sinh,cosh} = Math;
     const saw = (p) => 2 * (p - floor(p + 0.5));
     const sqr = (p) => sign(sin(2 * PI * p)) || 1;
     const tri = (p) => 2 * abs(saw(p)) - 1;
     return (${expr});`
  );
  fn(0.1, 0.5); // throw early on bad expressions
  return fn;
}

function clampSample(v) {
  v = Number(v);
  if (!Number.isFinite(v)) return 0;
  return Math.min(1, Math.max(-1, v));
}

function removeDC(wave) {
  let mean = 0;
  for (let i = 0; i < wave.length; i++) mean += wave[i];
  mean /= wave.length;
  for (let i = 0; i < wave.length; i++) wave[i] -= mean;
}

// ---------------------------------------------------------------------------
// Built-table cache (mips are expensive; cache by factory name).

const cache = new Map();

export function getFactoryTable(name) {
  if (!FACTORY_TABLES[name]) name = FACTORY_NAMES[0];
  if (!cache.has(name)) {
    const harmFrames = FACTORY_TABLES[name]();
    cache.set(name, { name, harmFrames });
  }
  return cache.get(name);
}
