// Patch randomiser. Two operations, both pure: they take a synth state object
// (the shape Synth.getState() returns) and hand back a new one, so callers own
// the undo snapshot and nothing here touches the audio graph.
//
// The roll is curated, not uniform noise. A uniform draw across 82 parameters
// reliably produces a silent or broken patch — a 12 kHz cutoff with a 4-second
// attack and both oscillators muted. So a roll first picks a *character*, and
// the character narrows every range that decides whether a patch is playable:
// envelope times, cutoff, level balance, unison width, effect depth. What is
// left free is the part that makes SPECTRA itself — the wavetable, the warp and
// spectral mode pair, the morph position, the mod matrix.
//
// The C++ port in spectra-vst/source/dsp/Randomize.cpp mirrors this file
// function for function; keep the two in step.

import { PARAM_MAP, tToValue, valueToT } from './params.js';
import { FACTORY_NAMES } from './wavetables.js';

// Performance settings, not "the sound". Rolling these would change how the
// instrument plays rather than how it sounds, which is always a surprise.
export const RANDOMIZE_EXCLUDE = new Set(['master', 'poly', 'velsens']);

export const CHARACTERS = ['Bass', 'Pluck', 'Pad', 'Lead', 'Texture'];

// Ranges are [lo, hi]. Envelope and cutoff ranges are given as knob positions
// (t in 0..1) because those params are exponentially scaled — picking a time
// uniformly in seconds would put almost every draw in the multi-second range.
const CHARACTER_TABLE = {
  Bass: {
    env1: { a: [0, 0.05], d: [0.35, 0.6], s: [0.4, 0.85], r: [0.15, 0.35] },
    env2: { a: [0, 0.04], d: [0.3, 0.55], s: [0, 0.25], r: [0.15, 0.3] },
    cut: [0.25, 0.5], res: [0.1, 0.5], fltEnv: [0.25, 0.75], key: [0, 0.4],
    unison: [1, 3], detune: [4, 30], sub: [0.35, 0.8], noise: 0.15,
    semiChoices: [0, 0, -12], glideChance: 0.3,
    chorusMix: [0, 0.15], delayMix: [0, 0.12], reverbMix: [0.02, 0.14],
    driveChance: 0.5,
  },
  Pluck: {
    env1: { a: [0, 0.02], d: [0.5, 0.72], s: [0, 0.2], r: [0.2, 0.45] },
    env2: { a: [0, 0.02], d: [0.4, 0.62], s: [0, 0.15], r: [0.15, 0.4] },
    cut: [0.4, 0.7], res: [0.15, 0.55], fltEnv: [0.3, 0.85], key: [0.2, 0.7],
    unison: [1, 4], detune: [6, 40], sub: [0, 0.3], noise: 0.25,
    semiChoices: [0, 0, 0, 12], glideChance: 0.1,
    chorusMix: [0, 0.3], delayMix: [0.05, 0.35], reverbMix: [0.08, 0.3],
    driveChance: 0.3,
  },
  Pad: {
    env1: { a: [0.35, 0.62], d: [0.5, 0.75], s: [0.6, 0.95], r: [0.5, 0.75] },
    env2: { a: [0.2, 0.55], d: [0.45, 0.7], s: [0.3, 0.8], r: [0.4, 0.7] },
    cut: [0.45, 0.75], res: [0, 0.35], fltEnv: [-0.2, 0.5], key: [0, 0.5],
    unison: [3, 8], detune: [12, 55], sub: [0, 0.35], noise: 0.3,
    semiChoices: [0, 0, 0, 12, -12], glideChance: 0.15,
    chorusMix: [0.15, 0.5], delayMix: [0.05, 0.35], reverbMix: [0.2, 0.5],
    driveChance: 0.15,
  },
  Lead: {
    env1: { a: [0, 0.12], d: [0.35, 0.6], s: [0.5, 0.9], r: [0.2, 0.45] },
    env2: { a: [0, 0.1], d: [0.3, 0.6], s: [0.2, 0.6], r: [0.2, 0.4] },
    cut: [0.5, 0.8], res: [0.1, 0.5], fltEnv: [0, 0.6], key: [0.2, 0.8],
    unison: [2, 6], detune: [8, 45], sub: [0, 0.4], noise: 0.2,
    semiChoices: [0, 0, 0, 12, 7], glideChance: 0.45,
    chorusMix: [0.05, 0.35], delayMix: [0.08, 0.4], reverbMix: [0.08, 0.35],
    driveChance: 0.45,
  },
  Texture: {
    env1: { a: [0.3, 0.65], d: [0.5, 0.8], s: [0.4, 0.9], r: [0.55, 0.8] },
    env2: { a: [0.15, 0.6], d: [0.4, 0.75], s: [0.2, 0.8], r: [0.4, 0.75] },
    cut: [0.4, 0.8], res: [0, 0.45], fltEnv: [-0.5, 0.5], key: [0, 0.6],
    unison: [2, 8], detune: [15, 70], sub: [0, 0.3], noise: 0.5,
    semiChoices: [0, 0, 12, -12, 7], glideChance: 0.2,
    chorusMix: [0.1, 0.45], delayMix: [0.15, 0.5], reverbMix: [0.25, 0.6],
    driveChance: 0.35,
  },
};

// Mod-matrix routings that are worth hearing. A uniform src/dst draw mostly
// lands on Off or wires an envelope to pan; these are pairs that do something
// musical. `max` caps the amount so a routing modulates rather than destroys —
// pitch especially, where anything past a few percent is just out of tune.
const MOD_ROUTINGS = [
  { src: 1, dst: 1, max: 0.6 },   // LFO 1  -> Osc1 Pos
  { src: 1, dst: 2, max: 0.6 },   // LFO 1  -> Osc2 Pos
  { src: 1, dst: 5, max: 0.5 },   // LFO 1  -> Cutoff
  { src: 1, dst: 9, max: 0.7 },   // LFO 1  -> Pan
  { src: 2, dst: 3, max: 0.5 },   // LFO 2  -> Osc1 Warp
  { src: 2, dst: 5, max: 0.45 },  // LFO 2  -> Cutoff
  { src: 2, dst: 1, max: 0.4 },   // LFO 2  -> Osc1 Pos
  { src: 3, dst: 1, max: 0.7 },   // Env 2  -> Osc1 Pos
  { src: 3, dst: 3, max: 0.6 },   // Env 2  -> Osc1 Warp
  { src: 3, dst: 5, max: 0.6 },   // Env 2  -> Cutoff
  { src: 4, dst: 5, max: 0.5 },   // Vel    -> Cutoff
  { src: 4, dst: 1, max: 0.4 },   // Vel    -> Osc1 Pos
  { src: 5, dst: 1, max: 0.7 },   // Wheel  -> Osc1 Pos
  { src: 5, dst: 3, max: 0.6 },   // Wheel  -> Osc1 Warp
  { src: 5, dst: 5, max: 0.5 },   // Wheel  -> Cutoff
  { src: 6, dst: 5, max: 0.5 },   // Note   -> Cutoff
  { src: 7, dst: 1, max: 0.25 },  // Random -> Osc1 Pos
  { src: 7, dst: 7, max: 0.04 },  // Random -> Pitch  (analogue drift)
];

// Warp/spectral modes worth pairing with a real amount. Off stays in the draw
// so a roll can land on a clean wavetable, which some of the best ones do.
const WARP_PICKS = [0, 0, 1, 1, 2, 3, 3, 4, 5, 6];
const SPEC_PICKS = [0, 0, 0, 1, 2, 3, 4, 5, 6];

// ---------------------------------------------------------------------------
// Dice

/** Small helper bundle so the port below reads the same in both languages. */
function roll(rnd) {
  const uni = () => rnd();
  const rand = (lo, hi) => lo + uni() * (hi - lo);
  const randRange = ([lo, hi]) => rand(lo, hi);
  const chance = (p) => uni() < p;
  const randInt = (lo, hi) => {
    const span = hi - lo + 1;
    const i = Math.floor(uni() * span);
    return lo + Math.min(i, span - 1);
  };
  const choice = (arr) => arr[Math.min(arr.length - 1, Math.floor(uni() * arr.length))];
  // A knob position drawn in t-space, converted through the param's own scale.
  const at = (id, t) => tToValue(PARAM_MAP[id], Math.min(1, Math.max(0, t)));
  const atRange = (id, range) => at(id, randRange(range));
  return { uni, rand, randRange, chance, randInt, choice, at, atRange };
}

/**
 * A full curated patch roll.
 * @param {object} current  state to build on — anything the roll does not name keeps its value
 * @param {() => number} rnd  source of randomness, for seeded tests
 * @returns {object} a new state object; `character` names the flavour that was rolled
 */
export function randomizePatch(current, rnd = Math.random) {
  const r = roll(rnd);
  const p = { ...current.params };
  const character = r.choice(CHARACTERS);
  const c = CHARACTER_TABLE[character];

  // --- oscillators --------------------------------------------------------
  // Osc 1 always sounds; Osc 2 joins most of the time, and when it does it sits
  // under Osc 1 rather than fighting it.
  const twoOsc = r.chance(0.7);
  p.o1_on = 1;
  p.o2_on = twoOsc ? 1 : 0;

  for (const pre of ['o1', 'o2']) {
    p[`${pre}_pos`] = r.rand(0, 1);
    p[`${pre}_warpmode`] = r.choice(WARP_PICKS);
    // Bend and Squeeze are the two that read as bipolar; the rest sound best
    // pushed in one direction.
    p[`${pre}_warp`] = p[`${pre}_warpmode`] === 0
      ? 0
      : (r.chance(0.5) ? r.rand(0.15, 1) : r.rand(-1, -0.15));
    p[`${pre}_specmode`] = r.choice(SPEC_PICKS);
    p[`${pre}_spec`] = p[`${pre}_specmode`] === 0 ? 0 : r.rand(0.15, 0.9);
    p[`${pre}_unison`] = r.randInt(c.unison[0], c.unison[1]);
    p[`${pre}_detune`] = p[`${pre}_unison`] > 1 ? r.randRange(c.detune) : r.rand(0, 12);
    p[`${pre}_spread`] = r.rand(0.4, 1);
    p[`${pre}_blend`] = r.rand(0.45, 1);
    p[`${pre}_rand`] = r.chance(0.75) ? 1 : r.rand(0, 0.5);
    p[`${pre}_pan`] = r.chance(0.6) ? 0 : r.rand(-0.6, 0.6);
  }

  p.o1_semi = r.choice(c.semiChoices);
  p.o1_fine = r.chance(0.6) ? 0 : r.rand(-8, 8);
  p.o1_level = r.rand(0.6, 0.9);

  // Osc 2 lands on a real interval against Osc 1, not an arbitrary semitone.
  const spec2 = PARAM_MAP.o2_semi;
  p.o2_semi = Math.max(spec2.min, Math.min(spec2.max,
    p.o1_semi + r.choice([0, 0, 0, 7, 12, -12, 5])));
  p.o2_fine = r.chance(0.4) ? 0 : r.rand(-14, 14);
  p.o2_level = twoOsc ? r.rand(0.25, 0.7) : 0;

  // Two wavetables that differ give the morph somewhere to go.
  const t1 = r.choice(FACTORY_NAMES);
  const t2 = r.chance(0.55) ? t1 : r.choice(FACTORY_NAMES);

  // --- sub + noise --------------------------------------------------------
  p.sub_level = r.chance(0.45) ? 0 : r.randRange(c.sub);
  p.sub_oct = r.choice([0, 0, 1]);
  p.sub_shape = r.choice([0, 1, 2]);
  p.noise_level = r.chance(1 - c.noise) ? 0 : r.rand(0.03, 0.2);

  // --- filter -------------------------------------------------------------
  p.flt_on = 1;
  p.flt_type = r.choice([0, 0, 0, 0, 1, 2, 3]);   // lowpass most of the time
  p.flt_cut = r.atRange('flt_cut', c.cut);
  p.flt_res = r.randRange(c.res);
  p.flt_drive = r.chance(1 - c.driveChance) ? 0 : r.rand(0.1, 0.6);
  p.flt_env = r.randRange(c.fltEnv);
  p.flt_key = r.randRange(c.key);

  // --- envelopes ----------------------------------------------------------
  for (const [env, spec] of [['env1', c.env1], ['env2', c.env2]]) {
    p[`${env}_a`] = r.atRange(`${env}_a`, spec.a);
    p[`${env}_d`] = r.atRange(`${env}_d`, spec.d);
    p[`${env}_s`] = r.randRange(spec.s);
    p[`${env}_r`] = r.atRange(`${env}_r`, spec.r);
  }

  // A short decay landing on a near-zero sustain is a click rather than a note.
  // The character ranges are chosen to avoid it, but this is the guarantee.
  if (p.env1_s < 0.1 && p.env1_d < 0.12) p.env1_d = r.rand(0.12, 0.4);

  // --- LFOs ---------------------------------------------------------------
  // LFO 1 is the audible-motion one; LFO 2 runs slow, for drift.
  p.lfo1_shape = r.choice([0, 0, 1, 1, 2, 3, 4]);
  p.lfo1_rate = r.at('lfo1_rate', r.rand(0.3, 0.75));
  p.lfo1_retrig = r.chance(0.6) ? 1 : 0;
  p.lfo2_shape = r.choice([0, 0, 1, 4]);
  p.lfo2_rate = r.at('lfo2_rate', r.rand(0.05, 0.4));
  p.lfo2_retrig = r.chance(0.3) ? 1 : 0;

  // --- mod matrix ---------------------------------------------------------
  // One to three live routings, never the same destination twice.
  const slots = [1, 2, 3, 4];
  const live = r.randInt(1, 3);
  const usedDst = new Set();
  for (const slot of slots) {
    if (slot > live) {
      p[`mod${slot}_src`] = 0;
      p[`mod${slot}_dst`] = 0;
      p[`mod${slot}_amt`] = 0;
      continue;
    }
    // Draw only from routings whose destination is still free, so two slots can
    // never fight over the same target.
    const avail = MOD_ROUTINGS.filter((m) => !usedDst.has(m.dst));
    if (avail.length === 0) {
      p[`mod${slot}_src`] = 0;
      p[`mod${slot}_dst`] = 0;
      p[`mod${slot}_amt`] = 0;
      continue;
    }
    const pick = r.choice(avail);
    usedDst.add(pick.dst);
    const amt = r.rand(0.15, 1) * pick.max;
    p[`mod${slot}_src`] = pick.src;
    p[`mod${slot}_dst`] = pick.dst;
    p[`mod${slot}_amt`] = r.chance(0.5) ? amt : -amt;
  }

  // --- global + effects ---------------------------------------------------
  p.glide = r.chance(1 - c.glideChance) ? 0 : r.rand(0.02, 0.25);

  p.fx_dist = r.chance(1 - c.driveChance * 0.6) ? 0 : r.rand(0.05, 0.4);
  p.fx_chor_rate = r.at('fx_chor_rate', r.rand(0.15, 0.6));
  p.fx_chor_depth = r.rand(0.2, 0.7);
  p.fx_chor_mix = r.randRange(c.chorusMix);
  p.fx_dly_time = r.rand(0.12, 0.6);
  p.fx_dly_fb = r.rand(0.15, 0.6);
  p.fx_dly_mix = r.randRange(c.delayMix);
  p.fx_rev_size = r.rand(0.25, 0.9);
  p.fx_rev_mix = r.randRange(c.reverbMix);

  // Performance settings ride through untouched.
  for (const id of RANDOMIZE_EXCLUDE) p[id] = current.params[id];

  return {
    ...current,
    params: p,
    tables: {
      o1: { kind: 'factory', name: t1 },
      o2: { kind: 'factory', name: t2 },
    },
    character,
  };
}

/**
 * Nudge the current patch instead of replacing it — the "I like this, but not
 * quite" control. Continuous params drift in normalised space so an exponential
 * knob moves by the same *perceived* amount as a linear one; discrete params
 * flip only occasionally, because a changed warp mode is a much bigger jump
 * than a cutoff that moved 10%.
 *
 * @param {object} current  state to mutate
 * @param {number} amount   drift, 0..1, as a fraction of each knob's travel
 * @param {() => number} rnd
 */
export function mutatePatch(current, amount = 0.15, rnd = Math.random) {
  const r = roll(rnd);
  const p = { ...current.params };

  for (const spec of Object.values(PARAM_MAP)) {
    if (RANDOMIZE_EXCLUDE.has(spec.id)) continue;
    const v = p[spec.id];
    if (typeof v !== 'number' || !Number.isFinite(v)) continue;

    if (spec.type === 'toggle') {
      if (r.chance(amount * 0.3)) p[spec.id] = v ? 0 : 1;
    } else if (spec.type === 'select') {
      if (r.chance(amount * 0.4)) p[spec.id] = r.randInt(0, spec.options.length - 1);
    } else {
      const t = valueToT(spec, v) + r.rand(-amount, amount);
      p[spec.id] = tToValue(spec, Math.min(1, Math.max(0, t)));
    }
  }

  // The wavetable itself changes rarely — swapping it is a new patch, not a nudge.
  const tables = {
    o1: { ...current.tables.o1 },
    o2: { ...current.tables.o2 },
  };
  for (const key of ['o1', 'o2']) {
    if (tables[key].kind === 'factory' && r.chance(amount * 0.25)) {
      tables[key] = { kind: 'factory', name: r.choice(FACTORY_NAMES) };
    }
  }

  return { ...current, params: p, tables };
}
