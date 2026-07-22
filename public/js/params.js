// Single source of truth for every synth parameter.
// UI panels, the audio engine, and presets are all driven by this table.
//
// type:   'knob' | 'select' | 'toggle'
// scale:  'lin' | 'exp'  (exp requires min > 0)
// target: 'engine' (sent to the AudioWorklet) | 'fx' (applied to the main-thread FX graph)

function knob(id, label, min, max, def, opts = {}) {
  return { id, label, type: 'knob', min, max, def, scale: 'lin', target: 'engine', ...opts };
}
function select(id, label, options, def, opts = {}) {
  return { id, label, type: 'select', options, def, target: 'engine', ...opts };
}
function toggle(id, label, def, opts = {}) {
  return { id, label, type: 'toggle', def, target: 'engine', ...opts };
}

const WARP_MODES = ['Off', 'Bend', 'Sync', 'Formant', 'Quantize', 'Mirror', 'Squeeze'];
const SPEC_MODES = ['Off', 'Smooth', 'Tilt', 'Stretch', 'Shift', 'Comb', 'Disperse'];
const LFO_SHAPES = ['Sine', 'Triangle', 'Saw', 'Square', 'S&H'];
export const MOD_SOURCES = ['Off', 'LFO 1', 'LFO 2', 'Env 2', 'Velocity', 'Mod Wheel', 'Note', 'Random'];
export const MOD_DESTS = ['Off', 'Osc1 Pos', 'Osc2 Pos', 'Osc1 Warp', 'Osc2 Warp',
  'Cutoff', 'Resonance', 'Pitch', 'Amp', 'Pan', 'Osc1 Level', 'Osc2 Level'];

function oscParams(p, on) {
  return [
    toggle(`${p}_on`, 'On', on),
    knob(`${p}_pos`, 'Position', 0, 1, 0, { decimals: 3 }),
    select(`${p}_warpmode`, 'Warp', WARP_MODES, 0),
    knob(`${p}_warp`, 'Warp Amt', -1, 1, 0, { decimals: 2, bipolar: true }),
    select(`${p}_specmode`, 'Spectral', SPEC_MODES, 0),
    knob(`${p}_spec`, 'Spec Amt', 0, 1, 0, { decimals: 2 }),
    knob(`${p}_unison`, 'Unison', 1, 8, 1, { step: 1, decimals: 0 }),
    knob(`${p}_detune`, 'Detune', 0, 100, 18, { unit: 'ct', decimals: 0 }),
    knob(`${p}_spread`, 'Spread', 0, 1, 0.8, { decimals: 2 }),
    knob(`${p}_blend`, 'Blend', 0, 1, 0.7, { decimals: 2 }),
    knob(`${p}_semi`, 'Semi', -24, 24, 0, { step: 1, decimals: 0 }),
    knob(`${p}_fine`, 'Fine', -100, 100, 0, { unit: 'ct', decimals: 0 }),
    knob(`${p}_rand`, 'Phase Rnd', 0, 1, 1, { decimals: 2 }),
    knob(`${p}_level`, 'Level', 0, 1, 0.75, { decimals: 2 }),
    knob(`${p}_pan`, 'Pan', -1, 1, 0, { decimals: 2, bipolar: true }),
  ];
}

function envParams(p, a, d, s, r) {
  return [
    knob(`${p}_a`, 'Attack', 0.001, 20, a, { scale: 'exp', unit: 's', decimals: 3 }),
    knob(`${p}_d`, 'Decay', 0.001, 20, d, { scale: 'exp', unit: 's', decimals: 3 }),
    knob(`${p}_s`, 'Sustain', 0, 1, s, { decimals: 2 }),
    knob(`${p}_r`, 'Release', 0.001, 20, r, { scale: 'exp', unit: 's', decimals: 3 }),
  ];
}

function lfoParams(p, rate) {
  return [
    select(`${p}_shape`, 'Shape', LFO_SHAPES, 0),
    knob(`${p}_rate`, 'Rate', 0.01, 30, rate, { scale: 'exp', unit: 'Hz', decimals: 2 }),
    toggle(`${p}_retrig`, 'Retrig', 1),
  ];
}

function modSlot(n) {
  return [
    select(`mod${n}_src`, 'Source', MOD_SOURCES, 0),
    select(`mod${n}_dst`, 'Dest', MOD_DESTS, 0),
    knob(`mod${n}_amt`, 'Amount', -1, 1, 0, { decimals: 2, bipolar: true }),
  ];
}

export const PARAMS = [
  ...oscParams('o1', 1),
  ...oscParams('o2', 0),

  knob('sub_level', 'Sub', 0, 1, 0, { decimals: 2 }),
  select('sub_oct', 'Sub Oct', ['-1 Oct', '-2 Oct'], 0),
  select('sub_shape', 'Sub Shape', ['Sine', 'Triangle', 'Square'], 0),
  knob('noise_level', 'Noise', 0, 1, 0, { decimals: 2 }),

  toggle('flt_on', 'Filter', 1),
  select('flt_type', 'Type', ['Lowpass', 'Bandpass', 'Highpass', 'Notch'], 0),
  knob('flt_cut', 'Cutoff', 20, 20000, 12000, { scale: 'exp', unit: 'Hz', decimals: 0 }),
  knob('flt_res', 'Reso', 0, 1, 0.3, { decimals: 2 }),
  knob('flt_drive', 'Drive', 0, 1, 0, { decimals: 2 }),
  knob('flt_env', 'Env 2 →', -1, 1, 0, { decimals: 2, bipolar: true }),
  knob('flt_key', 'Keytrack', 0, 1, 0, { decimals: 2 }),

  ...envParams('env1', 0.005, 0.6, 1, 0.3),
  ...envParams('env2', 0.005, 0.5, 0, 0.3),
  ...lfoParams('lfo1', 2),
  ...lfoParams('lfo2', 0.3),
  ...modSlot(1), ...modSlot(2), ...modSlot(3), ...modSlot(4),

  knob('glide', 'Glide', 0, 2, 0, { unit: 's', decimals: 2 }),
  knob('poly', 'Voices', 1, 16, 8, { step: 1, decimals: 0 }),
  knob('velsens', 'Vel Sens', 0, 1, 0.5, { decimals: 2 }),
  knob('master', 'Master', 0, 1, 0.8, { decimals: 2 }),

  knob('fx_dist', 'Distort', 0, 1, 0, { target: 'fx', decimals: 2 }),
  knob('fx_chor_rate', 'Ch Rate', 0.05, 8, 0.6, { target: 'fx', scale: 'exp', unit: 'Hz', decimals: 2 }),
  knob('fx_chor_depth', 'Ch Depth', 0, 1, 0.35, { target: 'fx', decimals: 2 }),
  knob('fx_chor_mix', 'Ch Mix', 0, 1, 0, { target: 'fx', decimals: 2 }),
  knob('fx_dly_time', 'Dly Time', 0.02, 1.5, 0.35, { target: 'fx', unit: 's', decimals: 2 }),
  knob('fx_dly_fb', 'Dly FB', 0, 0.9, 0.35, { target: 'fx', decimals: 2 }),
  knob('fx_dly_mix', 'Dly Mix', 0, 1, 0, { target: 'fx', decimals: 2 }),
  knob('fx_rev_size', 'Rev Size', 0, 1, 0.5, { target: 'fx', decimals: 2 }),
  knob('fx_rev_mix', 'Rev Mix', 0, 1, 0.15, { target: 'fx', decimals: 2 }),
];

export const PARAM_MAP = Object.fromEntries(PARAMS.map((p) => [p.id, p]));
export const DEFAULTS = Object.fromEntries(PARAMS.map((p) => [p.id, p.def]));

// knob position t in [0,1]  <->  parameter value
export function tToValue(spec, t) {
  t = Math.min(1, Math.max(0, t));
  let v = spec.scale === 'exp'
    ? spec.min * Math.pow(spec.max / spec.min, t)
    : spec.min + (spec.max - spec.min) * t;
  if (spec.step) v = Math.round(v / spec.step) * spec.step;
  return Math.min(spec.max, Math.max(spec.min, v));
}

export function valueToT(spec, v) {
  v = Math.min(spec.max, Math.max(spec.min, v));
  if (spec.scale === 'exp') return Math.log(v / spec.min) / Math.log(spec.max / spec.min);
  return (v - spec.min) / (spec.max - spec.min);
}

export function fmtValue(spec, v) {
  if (spec.type === 'select') return spec.options[v | 0] ?? String(v);
  if (spec.type === 'toggle') return v ? 'On' : 'Off';
  const d = spec.decimals ?? 2;
  if (spec.unit === 'Hz') {
    return v >= 1000 ? (v / 1000).toFixed(1) + ' kHz' : Number(v).toFixed(d) + ' Hz';
  }
  return Number(v).toFixed(d) + (spec.unit ? ' ' + spec.unit : '');
}

// Validate/sanitize an arbitrary params object (e.g. from a loaded preset).
export function sanitizeParams(raw) {
  const out = { ...DEFAULTS };
  if (!raw || typeof raw !== 'object') return out;
  for (const spec of PARAMS) {
    const v = raw[spec.id];
    if (typeof v !== 'number' || !Number.isFinite(v)) continue;
    if (spec.type === 'select') {
      out[spec.id] = Math.min(spec.options.length - 1, Math.max(0, Math.round(v)));
    } else if (spec.type === 'toggle') {
      out[spec.id] = v ? 1 : 0;
    } else {
      out[spec.id] = Math.min(spec.max, Math.max(spec.min, v));
    }
  }
  return out;
}
