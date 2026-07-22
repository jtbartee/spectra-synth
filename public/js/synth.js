// Main-thread synth controller: owns the AudioContext, the worklet node,
// the FX chain, and the wavetable pipeline (source table -> spectral warp ->
// band-limited mips -> posted to the engine).

import { PARAM_MAP, DEFAULTS, sanitizeParams } from './params.js';
import {
  FRAME, getFactoryTable, buildCustomHarmFrames, spectralWarp, buildMips,
  FACTORY_NAMES,
} from './wavetables.js';

export class Synth {
  constructor() {
    this.ctx = null;
    this.node = null;
    this.analyser = null;
    this.params = { ...DEFAULTS };
    this.sources = [
      { kind: 'factory', name: 'Basic Shapes' },
      { kind: 'factory', name: 'Basic Shapes' },
    ];
    this.display = [null, null];        // preview frames for the UI
    this.rebuildTimers = [null, null];
    this.irTimer = null;
    this.onTableChange = null;          // (osc) => void
    this.onError = null;                // (msg) => void
    this.ready = false;
  }

  async init() {
    const ctx = new (window.AudioContext || window.webkitAudioContext)({
      latencyHint: 'interactive',
    });
    this.ctx = ctx;
    await ctx.audioWorklet.addModule('worklet.js');

    this.node = new AudioWorkletNode(ctx, 'spectra-engine', {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [2],
    });
    this.node.port.onmessage = (e) => {
      if (e.data?.type === 'error' && this.onError) this.onError(e.data.message);
    };

    this.buildFxChain();
    this.node.port.postMessage({ type: 'params', params: this.params });
    this.rebuildTable(0, true);
    this.rebuildTable(1, true);
    this.ready = true;
  }

  async resume() {
    if (this.ctx && this.ctx.state !== 'running') await this.ctx.resume();
  }

  // ----- FX chain -----------------------------------------------------------

  buildFxChain() {
    const ctx = this.ctx;
    const fx = (this.fx = {});

    // Distortion (parallel dry/wet waveshaper)
    fx.distDry = ctx.createGain();
    fx.distWet = ctx.createGain();
    fx.shaper = ctx.createWaveShaper();
    fx.shaper.oversample = '2x';
    fx.distOut = ctx.createGain();
    this.node.connect(fx.distDry).connect(fx.distOut);
    this.node.connect(fx.shaper).connect(fx.distWet).connect(fx.distOut);

    // Chorus: two LFO-modulated delay taps
    fx.chOut = ctx.createGain();
    fx.chDry = ctx.createGain();
    fx.chWet = ctx.createGain();
    fx.chDelayA = ctx.createDelay(0.1);
    fx.chDelayB = ctx.createDelay(0.1);
    fx.chDelayA.delayTime.value = 0.025;
    fx.chDelayB.delayTime.value = 0.031;
    fx.chLfoA = ctx.createOscillator();
    fx.chLfoB = ctx.createOscillator();
    fx.chDepthA = ctx.createGain();
    fx.chDepthB = ctx.createGain();
    fx.chLfoA.connect(fx.chDepthA).connect(fx.chDelayA.delayTime);
    fx.chLfoB.connect(fx.chDepthB).connect(fx.chDelayB.delayTime);
    fx.chLfoA.start();
    fx.chLfoB.start();
    fx.distOut.connect(fx.chDry).connect(fx.chOut);
    fx.distOut.connect(fx.chDelayA).connect(fx.chWet);
    fx.distOut.connect(fx.chDelayB).connect(fx.chWet);
    fx.chWet.connect(fx.chOut);

    // Delay with feedback
    fx.dlyOut = ctx.createGain();
    fx.dlyDelay = ctx.createDelay(2.0);
    fx.dlyFb = ctx.createGain();
    fx.dlyWet = ctx.createGain();
    fx.chOut.connect(fx.dlyOut);                       // dry
    fx.chOut.connect(fx.dlyDelay);
    fx.dlyDelay.connect(fx.dlyFb).connect(fx.dlyDelay); // feedback loop
    fx.dlyDelay.connect(fx.dlyWet).connect(fx.dlyOut);

    // Reverb (generated IR convolver, parallel wet)
    fx.revOut = ctx.createGain();
    fx.conv = ctx.createConvolver();
    fx.revWet = ctx.createGain();
    fx.dlyOut.connect(fx.revOut);                      // dry
    fx.dlyOut.connect(fx.conv).connect(fx.revWet).connect(fx.revOut);

    // Safety limiter + analyser + out
    fx.comp = ctx.createDynamicsCompressor();
    fx.comp.threshold.value = -6;
    fx.comp.knee.value = 6;
    fx.comp.ratio.value = 6;
    fx.comp.attack.value = 0.002;
    fx.comp.release.value = 0.15;
    this.analyser = ctx.createAnalyser();
    this.analyser.fftSize = 2048;
    this.analyser.smoothingTimeConstant = 0.7;
    fx.revOut.connect(fx.comp).connect(this.analyser).connect(ctx.destination);

    // Apply initial values for every fx param
    for (const id of Object.keys(this.params)) {
      if (PARAM_MAP[id]?.target === 'fx') this.applyFx(id, this.params[id]);
    }
    this.regenerateIR();
  }

  applyFx(id, v) {
    const fx = this.fx;
    if (!fx) return;
    const t = this.ctx.currentTime;
    switch (id) {
      case 'fx_dist': {
        fx.distWet.gain.setTargetAtTime(v, t, 0.02);
        fx.distDry.gain.setTargetAtTime(1 - v * 0.8, t, 0.02);
        if (v > 0) fx.shaper.curve = makeDistCurve(1 + v * 30);
        break;
      }
      case 'fx_chor_rate':
        fx.chLfoA.frequency.setTargetAtTime(v, t, 0.05);
        fx.chLfoB.frequency.setTargetAtTime(v * 1.13, t, 0.05);
        break;
      case 'fx_chor_depth':
        fx.chDepthA.gain.setTargetAtTime(v * 0.008, t, 0.05);
        fx.chDepthB.gain.setTargetAtTime(v * 0.0065, t, 0.05);
        break;
      case 'fx_chor_mix':
        fx.chWet.gain.setTargetAtTime(v * 0.75, t, 0.02);
        fx.chDry.gain.setTargetAtTime(1 - v * 0.4, t, 0.02);
        break;
      case 'fx_dly_time':
        fx.dlyDelay.delayTime.setTargetAtTime(v, t, 0.08);
        break;
      case 'fx_dly_fb':
        fx.dlyFb.gain.setTargetAtTime(v, t, 0.02);
        break;
      case 'fx_dly_mix':
        fx.dlyWet.gain.setTargetAtTime(v * 0.9, t, 0.02);
        break;
      case 'fx_rev_size':
        clearTimeout(this.irTimer);
        this.irTimer = setTimeout(() => this.regenerateIR(), 250);
        break;
      case 'fx_rev_mix':
        fx.revWet.gain.setTargetAtTime(v, t, 0.02);
        break;
    }
  }

  regenerateIR() {
    const size = this.params.fx_rev_size;
    const sr = this.ctx.sampleRate;
    const len = Math.floor(sr * (0.4 + size * 4.5));
    const buf = this.ctx.createBuffer(2, len, sr);
    const decay = 4 / (len / sr);
    for (let ch = 0; ch < 2; ch++) {
      const d = buf.getChannelData(ch);
      let lp = 0;
      for (let i = 0; i < len; i++) {
        const env = Math.exp(-decay * (i / sr));
        const w = (Math.random() * 2 - 1) * env;
        lp += 0.35 * (w - lp); // gentle high damping
        d[i] = lp;
      }
    }
    this.fx.conv.buffer = buf;
  }

  // ----- parameters ---------------------------------------------------------

  setParam(id, value) {
    const spec = PARAM_MAP[id];
    if (!spec) return;
    this.params[id] = value;
    if (spec.target === 'fx') {
      this.applyFx(id, value);
      return;
    }
    this.node?.port.postMessage({ type: 'param', id, value });
    // Spectral warp params are baked into the table on this thread.
    const m = /^(o1|o2)_(spec|specmode)$/.exec(id);
    if (m) this.scheduleRebuild(m[1] === 'o1' ? 0 : 1);
  }

  // ----- wavetables ---------------------------------------------------------

  setTableSource(osc, source) {
    if (source.kind === 'factory' && !FACTORY_NAMES.includes(source.name)) {
      source = { kind: 'factory', name: FACTORY_NAMES[0] };
    }
    this.sources[osc] = source;
    this.rebuildTable(osc, true);
  }

  scheduleRebuild(osc) {
    clearTimeout(this.rebuildTimers[osc]);
    this.rebuildTimers[osc] = setTimeout(() => this.rebuildTable(osc), 90);
  }

  rebuildTable(osc, immediate = false) {
    if (!immediate) {
      // already debounced via scheduleRebuild
    }
    try {
      const src = this.sources[osc];
      let harmFrames;
      if (src.kind === 'custom') {
        harmFrames = buildCustomHarmFrames(src.data);
      } else {
        harmFrames = getFactoryTable(src.name).harmFrames;
      }
      const pre = osc === 0 ? 'o1' : 'o2';
      const mode = this.params[pre + '_specmode'] | 0;
      const amt = this.params[pre + '_spec'];
      const warped = spectralWarp(harmFrames, mode, amt);
      const built = buildMips(warped);
      this.display[osc] = built.displayFrames;
      this.node?.port.postMessage({
        type: 'wavetable',
        osc,
        numFrames: built.numFrames,
        frameSize: FRAME,
        mips: built.mips,
      });
      if (this.onTableChange) this.onTableChange(osc);
    } catch (err) {
      console.error('table rebuild failed:', err);
      if (this.onError) this.onError('Wavetable build failed: ' + err.message);
    }
  }

  // ----- performance --------------------------------------------------------

  noteOn(note, vel = 0.9) {
    this.node?.port.postMessage({ type: 'note_on', note, vel });
  }
  noteOff(note) {
    this.node?.port.postMessage({ type: 'note_off', note });
  }
  panic() {
    this.node?.port.postMessage({ type: 'panic' });
  }
  wheel(value) {
    this.node?.port.postMessage({ type: 'wheel', value });
  }

  // ----- preset state -------------------------------------------------------

  getState() {
    return {
      version: 1,
      params: { ...this.params },
      tables: {
        o1: this.sources[0],
        o2: this.sources[1],
      },
    };
  }

  applyState(state) {
    const params = sanitizeParams(state?.params);
    this.params = params;
    this.node?.port.postMessage({ type: 'params', params });
    for (const id of Object.keys(params)) {
      if (PARAM_MAP[id]?.target === 'fx') this.applyFx(id, params[id]);
    }
    for (let osc = 0; osc < 2; osc++) {
      const t = state?.tables?.[osc === 0 ? 'o1' : 'o2'];
      if (t && (t.kind === 'factory' || t.kind === 'custom')) {
        this.sources[osc] = t;
      } else {
        this.sources[osc] = { kind: 'factory', name: 'Basic Shapes' };
      }
      this.rebuildTable(osc, true);
    }
  }
}

function makeDistCurve(k) {
  const n = 2048;
  const curve = new Float32Array(n);
  const norm = Math.tanh(k);
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 2 - 1;
    curve[i] = Math.tanh(k * x) / norm;
  }
  return curve;
}
