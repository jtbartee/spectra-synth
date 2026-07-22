// DSP sanity tests — run with `npm test`. These exercise the math that the
// browser app depends on (FFT, table building, spectral warping, custom
// tables, param sanitizing) in plain Node.

import { fft } from '../public/js/fft.js';
import {
  FRAME, HARMONICS, MIPS, analyzeFrame, buildMips, spectralWarp,
  buildCustomHarmFrames, compileFormula, FACTORY_TABLES, FACTORY_NAMES,
} from '../public/js/wavetables.js';
import { sanitizeParams, DEFAULTS, PARAMS } from '../public/js/params.js';

let failures = 0;
function check(name, cond, detail = '') {
  if (cond) {
    console.log(`  ok   ${name}`);
  } else {
    failures++;
    console.error(`  FAIL ${name} ${detail}`);
  }
}
function allFinite(arr) {
  for (let i = 0; i < arr.length; i++) if (!Number.isFinite(arr[i])) return false;
  return true;
}
function peak(arr) {
  let m = 0;
  for (let i = 0; i < arr.length; i++) m = Math.max(m, Math.abs(arr[i]));
  return m;
}

// --- FFT roundtrip ----------------------------------------------------------
console.log('fft');
{
  const n = 2048;
  const re = new Float32Array(n), im = new Float32Array(n);
  const orig = new Float32Array(n);
  for (let i = 0; i < n; i++) orig[i] = re[i] = Math.sin(i * 0.37) * Math.cos(i * 0.011);
  fft(re, im, false);
  fft(re, im, true);
  let err = 0;
  for (let i = 0; i < n; i++) err = Math.max(err, Math.abs(re[i] - orig[i]));
  check('forward+inverse roundtrip', err < 1e-4, `max err ${err}`);
}

// --- analyzeFrame -----------------------------------------------------------
console.log('analyzeFrame');
{
  const wave = new Float32Array(FRAME);
  for (let i = 0; i < FRAME; i++) wave[i] = 0.8 * Math.sin((2 * Math.PI * 3 * i) / FRAME);
  const hf = analyzeFrame(wave);
  const mag3 = Math.hypot(hf.re[3], hf.im[3]);
  const mag1 = Math.hypot(hf.re[1], hf.im[1]);
  check('pure h3 sine detected at h=3', Math.abs(mag3 - 0.8) < 0.01, `mag3=${mag3}`);
  check('no leakage at h=1', mag1 < 0.01, `mag1=${mag1}`);
}

// --- factory tables + mips --------------------------------------------------
console.log('factory tables');
for (const name of FACTORY_NAMES) {
  const frames = FACTORY_TABLES[name]();
  const built = buildMips(frames);
  check(`${name}: ${MIPS} mips`, built.mips.length === MIPS);
  let ok = true, pk = 0;
  for (const m of built.mips) {
    if (!allFinite(m)) ok = false;
    pk = Math.max(pk, peak(m));
  }
  check(`${name}: finite, peak<=0.96 (got ${pk.toFixed(3)})`, ok && pk <= 0.96 + 1e-6);
  const stride = FRAME + 1;
  const m0 = built.mips[0];
  let guard = true;
  for (let f = 0; f < built.numFrames; f++) {
    if (m0[f * stride + FRAME] !== m0[f * stride]) guard = false;
  }
  check(`${name}: guard samples wrap`, guard);
}

// --- spectral warp ----------------------------------------------------------
console.log('spectralWarp');
{
  const base = FACTORY_TABLES['Basic Shapes']();
  for (let mode = 0; mode <= 6; mode++) {
    for (const amt of [0, 0.5, 1]) {
      const w = spectralWarp(base, mode, amt);
      const built = buildMips(w);
      let ok = true;
      for (const m of built.mips) if (!allFinite(m)) ok = false;
      check(`mode ${mode} amt ${amt}: finite output`, ok);
    }
  }
  const same = spectralWarp(base, 0, 1);
  check('mode 0 is passthrough', same === base);
}

// --- custom tables ----------------------------------------------------------
console.log('custom tables');
{
  const draw = buildCustomHarmFrames({
    mode: 'draw',
    frames: [Array.from({ length: 256 }, (_, i) => Math.sin((2 * Math.PI * i) / 256))],
  });
  const b = buildMips(draw);
  check('draw mode builds', allFinite(b.mips[0]) && b.numFrames === 1);

  const harm = buildCustomHarmFrames({ mode: 'harm', frames: [[1, 0, 0.5], [0, 1]] });
  check('harm mode builds 2 frames', harm.length === 2 && Math.abs(harm[0].im[1] + 1) < 1e-6);

  const formula = buildCustomHarmFrames({
    mode: 'formula', expr: 'sin(2*PI*x)*(1-f) + saw(x)*f', frames: 5,
  });
  check('formula mode builds 5 frames', formula.length === 5);
  check('formula frames finite', formula.every((hf) => allFinite(hf.re) && allFinite(hf.im)));

  let threw = false;
  try { compileFormula('x +++ )('); } catch { threw = true; }
  check('bad formula throws', threw);

  threw = false;
  try { buildCustomHarmFrames({ mode: 'nope' }); } catch { threw = true; }
  check('unknown mode throws', threw);

  // hostile values are clamped, not propagated
  const hostile = buildCustomHarmFrames({ mode: 'draw', frames: [[1e9, NaN, 'x', -5, 0.5]] });
  check('hostile draw data clamped', allFinite(hostile[0].re) && allFinite(hostile[0].im));
}

// --- params -----------------------------------------------------------------
console.log('params');
{
  const s = sanitizeParams({ flt_cut: 1e9, o1_pos: -5, poly: 'lol', master: 0.5 });
  check('out-of-range clamped', s.flt_cut === 20000 && s.o1_pos === 0);
  check('bad type falls back to default', s.poly === DEFAULTS.poly);
  check('valid value kept', s.master === 0.5);
  check('all params have unique ids', new Set(PARAMS.map((p) => p.id)).size === PARAMS.length);
  const empty = sanitizeParams(null);
  check('null input yields defaults', empty.o1_level === DEFAULTS.o1_level);
}

console.log(failures ? `\n${failures} FAILURE(S)` : '\nall tests passed');
process.exit(failures ? 1 : 0);
