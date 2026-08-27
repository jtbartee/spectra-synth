// DSP sanity tests — run with `npm test`. These exercise the math that the
// browser app depends on (FFT, table building, spectral warping, custom
// tables, param sanitizing) in plain Node.

import { fft } from '../public/js/fft.js';
import {
  FRAME, HARMONICS, MIPS, analyzeFrame, buildMips, spectralWarp,
  buildCustomHarmFrames, compileFormula, FACTORY_TABLES, FACTORY_NAMES,
} from '../public/js/wavetables.js';
import { sanitizeParams, DEFAULTS, PARAMS, PARAM_MAP, valueToT } from '../public/js/params.js';
import {
  randomizePatch, mutatePatch, RANDOMIZE_EXCLUDE, CHARACTERS,
} from '../public/js/randomize.js';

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

// --- randomize --------------------------------------------------------------
console.log('randomize');
// mulberry32: a deterministic PRNG whose output decorrelates for consecutive
// seeds, so a failing roll can be reproduced from its seed without the seeds
// themselves biasing what gets rolled.
function makeRng(seed) {
  let a = Math.imul(seed, 0x9e3779b1) >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
{
  const initState = () => ({
    version: 1,
    params: { ...DEFAULTS },
    tables: {
      o1: { kind: 'factory', name: 'Basic Shapes' },
      o2: { kind: 'factory', name: 'Basic Shapes' },
    },
  });

  // Every param a roll produces must survive sanitizeParams untouched — that is
  // the same check the engine applies, so anything it changes is out of range.
  const inRange = (params) => {
    const clean = sanitizeParams(params);
    for (const spec of PARAMS) {
      if (Math.abs(clean[spec.id] - params[spec.id]) > 1e-9) {
        return `${spec.id}=${params[spec.id]} (clamped to ${clean[spec.id]})`;
      }
    }
    return null;
  };

  let rangeErr = null, silent = 0, excludeErr = null, tableErr = null;
  const seenCharacters = new Set();
  for (let i = 0; i < 500 && !rangeErr; i++) {
    const st = randomizePatch(initState(), makeRng(i + 1));
    seenCharacters.add(st.character);
    rangeErr = inRange(st.params) && `seed ${i + 1}: ${inRange(st.params)}`;
    // A roll must make sound: osc 1 on and up, filter open enough to pass it,
    // and an amp envelope that actually opens.
    if (!st.params.o1_on || st.params.o1_level < 0.1
        || st.params.flt_cut < 100 || st.params.env1_a > 8
        || (st.params.env1_s < 0.05 && st.params.env1_d < 0.05)) silent++;
    for (const id of RANDOMIZE_EXCLUDE) {
      if (st.params[id] !== DEFAULTS[id]) excludeErr = `${id} was rolled`;
    }
    if (!FACTORY_NAMES.includes(st.tables.o1.name)
        || !FACTORY_NAMES.includes(st.tables.o2.name)) tableErr = 'bad table name';
  }
  check('500 rolls stay in range', !rangeErr, rangeErr || '');
  check('every roll is audible', silent === 0, `${silent} silent rolls`);
  check('performance params excluded', !excludeErr, excludeErr || '');
  check('rolls pick real wavetables', !tableErr, tableErr || '');
  check('all characters reachable', seenCharacters.size === CHARACTERS.length,
    [...seenCharacters].join(','));

  // Same seed, same patch — the property the C++ port's render test relies on.
  const a = randomizePatch(initState(), makeRng(42));
  const b = randomizePatch(initState(), makeRng(42));
  check('seeded roll is deterministic',
    PARAMS.every((p) => a.params[p.id] === b.params[p.id]) && a.character === b.character);

  const c = randomizePatch(initState(), makeRng(43));
  check('different seeds differ', PARAMS.some((p) => a.params[p.id] !== c.params[p.id]));

  // Osc 2 lands a musical interval from osc 1, never an arbitrary semitone.
  let intervalErr = null;
  for (let i = 0; i < 200 && !intervalErr; i++) {
    const st = randomizePatch(initState(), makeRng(i + 900));
    const gap = st.params.o2_semi - st.params.o1_semi;
    if (![0, 5, 7, 12, -12].includes(gap)) intervalErr = `gap ${gap}`;
  }
  check('osc2 sits on a real interval', !intervalErr, intervalErr || '');

  // Mod matrix: no destination wired twice, and off slots are fully off.
  let modErr = null;
  for (let i = 0; i < 200 && !modErr; i++) {
    const st = randomizePatch(initState(), makeRng(i + 500));
    const dsts = [];
    for (let m = 1; m <= 4; m++) {
      const src = st.params[`mod${m}_src`], dst = st.params[`mod${m}_dst`];
      if (src === 0 || dst === 0) {
        if (st.params[`mod${m}_amt`] !== 0) modErr = `slot ${m} off but amt != 0`;
        continue;
      }
      if (dsts.includes(dst)) modErr = `dest ${dst} wired twice`;
      dsts.push(dst);
    }
    if (dsts.length < 1 || dsts.length > 3) modErr = `${dsts.length} live routings`;
  }
  check('mod matrix routings are sane', !modErr, modErr || '');
}

// --- mutate -----------------------------------------------------------------
console.log('mutate');
{
  const base = {
    version: 1,
    params: { ...DEFAULTS },
    tables: {
      o1: { kind: 'factory', name: 'Vox' },
      o2: { kind: 'factory', name: 'Metallic' },
    },
  };

  let rangeErr = null, driftErr = null, excludeErr = null;
  for (let i = 0; i < 300 && !rangeErr && !driftErr; i++) {
    const st = mutatePatch(base, 0.15, makeRng(i + 1));
    const clean = sanitizeParams(st.params);
    for (const spec of PARAMS) {
      if (Math.abs(clean[spec.id] - st.params[spec.id]) > 1e-9) {
        rangeErr = `${spec.id}=${st.params[spec.id]}`;
        break;
      }
      // Continuous params drift by at most `amount` of their travel.
      if (spec.type === 'knob') {
        const moved = Math.abs(valueToT(spec, st.params[spec.id]) - valueToT(spec, DEFAULTS[spec.id]));
        if (moved > 0.15 + 1e-6) driftErr = `${spec.id} moved ${moved.toFixed(3)}`;
      }
    }
    for (const id of RANDOMIZE_EXCLUDE) {
      if (st.params[id] !== DEFAULTS[id]) excludeErr = `${id} was mutated`;
    }
  }
  check('mutation stays in range', !rangeErr, rangeErr || '');
  check('mutation drift is bounded', !driftErr, driftErr || '');
  check('mutation respects exclusions', !excludeErr, excludeErr || '');

  // A nudge is not a reroll: most of the patch should still be recognisable.
  const st = mutatePatch(base, 0.15, makeRng(7));
  const changed = PARAMS.filter((p) => st.params[p.id] !== DEFAULTS[p.id]).length;
  check('mutation changes most knobs but not all discretes', changed > 10 && changed < PARAMS.length);
  check('mutation keeps the wavetable kind',
    st.tables.o1.kind === 'factory' && st.tables.o2.kind === 'factory');
  check('mutation does not mutate its input',
    base.params.flt_cut === DEFAULTS.flt_cut && base.tables.o1.name === 'Vox');
}

console.log(failures ? `\n${failures} FAILURE(S)` : '\nall tests passed');
process.exit(failures ? 1 : 0);
