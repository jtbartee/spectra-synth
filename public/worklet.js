// SPECTRA audio engine — runs on the audio thread as an AudioWorkletProcessor.
// Polyphonic wavetable synth: 2 warped wavetable oscillators with unison,
// sub + noise, ZDF state-variable filter, 2 ADSRs, 2 LFOs, 4-slot mod matrix.
// Wavetable data (band-limited mip levels) is computed on the main thread and
// posted here; spectral warping is likewise baked into the tables upstream.

const FRAME = 2048;
const HARMONICS = 1024;
const MIPS = 8;
const STRIDE = FRAME + 1;     // each frame carries a guard sample
const CTRL = 32;              // control-rate interval in samples
const MAX_UNISON = 8;
const MAX_VOICES = 16;

// mod matrix destination indices (must match MOD_DESTS in params.js)
const D_O1POS = 1, D_O2POS = 2, D_O1WARP = 3, D_O2WARP = 4, D_CUT = 5,
  D_RES = 6, D_PITCH = 7, D_AMP = 8, D_PAN = 9, D_O1LVL = 10, D_O2LVL = 11;

function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
function fastTanh(x) {
  if (x > 3) return 1;
  if (x < -3) return -1;
  const x2 = x * x;
  return (x * (27 + x2)) / (27 + 9 * x2);
}

function defaultSineTable() {
  const mips = [];
  const buf = new Float32Array(STRIDE);
  for (let i = 0; i < FRAME; i++) buf[i] = Math.sin((2 * Math.PI * i) / FRAME) * 0.95;
  buf[FRAME] = buf[0];
  for (let k = 0; k < MIPS; k++) mips.push(buf);
  return { numFrames: 1, mips };
}

class Env {
  constructor() { this.stage = 0; this.v = 0; } // 0 idle, 1 att, 2 dec, 3 rel
  trigger() { this.stage = 1; }
  release() { if (this.stage !== 0) this.stage = 3; }
  kill() { this.stage = 0; this.v = 0; }
  // coefs: {aInc, dK, s, rK} — computed once per block by the engine
  tick(c) {
    switch (this.stage) {
      case 1:
        this.v += c.aInc;
        if (this.v >= 1) { this.v = 1; this.stage = 2; }
        break;
      case 2:
        this.v = c.s + (this.v - c.s) * c.dK;
        break;
      case 3:
        this.v *= c.rK;
        if (this.v < 1e-4) { this.v = 0; this.stage = 0; }
        break;
    }
    return this.v;
  }
}

class OscState {
  constructor() {
    this.phases = new Float32Array(MAX_UNISON);
    this.incs = new Float32Array(MAX_UNISON);
    this.gainL = new Float32Array(MAX_UNISON);
    this.gainR = new Float32Array(MAX_UNISON);
    this.unison = 1;
    this.on = false;
    this.tbl = null;       // Float32Array mip buffer for current pitch
    this.base0 = 0;        // frame interp offsets, precomputed per block
    this.base1 = 0;
    this.ff = 0;
    this.warpMode = 0;
    this.wA = 0;           // warp constants per block
    this.wB = 0;
  }
}

class Voice {
  constructor(sr) {
    this.sr = sr;
    this.active = false;
    this.note = -1;
    this.gate = false;
    this.age = 0;
    this.vel = 1;
    this.curNote = 60;
    this.targetNote = 60;
    this.env1 = new Env();
    this.env2 = new Env();
    this.osc = [new OscState(), new OscState()];
    this.subPhase = 0;
    this.subInc = 0;
    this.subShape = 0;
    this.subLevel = 0;
    this.noiseLevel = 0;
    this.lfoPh = new Float32Array(2);
    this.lfoHeld = new Float32Array(2);   // S&H values
    this.lfoPrevPh = new Float32Array(2);
    this.randMod = 0;
    this.gain = 0;
    // filter state (stereo)
    this.ic1L = 0; this.ic2L = 0; this.ic1R = 0; this.ic2R = 0;
    this.fG = 0.5; this.fK = 1; this.fA1 = 0.5; this.fType = 0; this.fOn = false;
    this.fDrive = 0;
    this.noiseSeed = (Math.random() * 0xffffffff) >>> 0;
  }

  noteOn(note, vel, P, lastNote, ageCounter) {
    this.active = true;
    this.gate = true;
    this.note = note;
    this.vel = vel;
    this.age = ageCounter;
    this.targetNote = note;
    const glide = P.glide || 0;
    this.curNote = glide > 0.001 && lastNote >= 0 ? lastNote : note;
    this.env1.trigger();
    this.env2.trigger();
    this.randMod = Math.random() * 2 - 1;
    this.lfoPh[0] = 0; this.lfoPh[1] = 0;
    this.lfoPrevPh[0] = 0; this.lfoPrevPh[1] = 0;
    this.lfoHeld[0] = Math.random() * 2 - 1;
    this.lfoHeld[1] = Math.random() * 2 - 1;
    for (let o = 0; o < 2; o++) {
      const rnd = P[o === 0 ? 'o1_rand' : 'o2_rand'];
      for (let u = 0; u < MAX_UNISON; u++) {
        this.osc[o].phases[u] = Math.random() < rnd ? Math.random() : 0;
      }
    }
    this.subPhase = 0;
    this.ic1L = this.ic2L = this.ic1R = this.ic2R = 0;
  }

  noteOff() {
    this.gate = false;
    this.env1.release();
    this.env2.release();
  }

  noise() {
    // xorshift32 → float in [-1, 1)
    let s = this.noiseSeed;
    s ^= s << 13; s >>>= 0;
    s ^= s >> 17;
    s ^= s << 5; s >>>= 0;
    this.noiseSeed = s;
    return s / 2147483648 - 1;
  }

  lfoValue(i, shape, globalPh, retrig) {
    const p = retrig ? this.lfoPh[i] : globalPh;
    switch (shape) {
      case 0: return Math.sin(2 * Math.PI * p);
      case 1: return 4 * Math.abs(p - 0.5) - 1;
      case 2: return 2 * p - 1;
      case 3: return p < 0.5 ? 1 : -1;
      case 4: { // S&H — resample on phase wrap
        if (p < this.lfoPrevPh[i]) this.lfoHeld[i] = Math.random() * 2 - 1;
        this.lfoPrevPh[i] = p;
        return this.lfoHeld[i];
      }
    }
    return 0;
  }

  // Control-rate update: glide, mods, oscillator/filter coefficients.
  control(P, eng) {
    const sr = this.sr;

    // glide
    if (Math.abs(this.targetNote - this.curNote) > 1e-4 && P.glide > 0.001) {
      const gk = 1 - Math.exp(-(CTRL / sr) * (6 / P.glide));
      this.curNote += (this.targetNote - this.curNote) * gk;
    } else {
      this.curNote = this.targetNote;
    }

    // per-voice LFO phases
    for (let i = 0; i < 2; i++) {
      const rate = i === 0 ? P.lfo1_rate : P.lfo2_rate;
      this.lfoPh[i] += (rate * CTRL) / sr;
      this.lfoPh[i] -= Math.floor(this.lfoPh[i]);
    }

    // mod matrix
    const mods = eng.modScratch;
    mods.fill(0);
    for (let m = 0; m < 4; m++) {
      const src = P['mod' + (m + 1) + '_src'] | 0;
      const dst = P['mod' + (m + 1) + '_dst'] | 0;
      const amt = P['mod' + (m + 1) + '_amt'] || 0;
      if (!src || !dst || amt === 0) continue;
      let v = 0;
      switch (src) {
        case 1: v = this.lfoValue(0, P.lfo1_shape | 0, eng.lfoGlobal[0], P.lfo1_retrig); break;
        case 2: v = this.lfoValue(1, P.lfo2_shape | 0, eng.lfoGlobal[1], P.lfo2_retrig); break;
        case 3: v = this.env2.v; break;
        case 4: v = this.vel; break;
        case 5: v = eng.wheel; break;
        case 6: v = clamp((this.note - 60) / 24, -1, 1); break;
        case 7: v = this.randMod; break;
      }
      mods[dst] += v * amt;
    }

    const pitchMod = mods[D_PITCH] * 24;
    this.gain = (1 - P.velsens * (1 - this.vel)) * Math.max(0, 1 + mods[D_AMP]);

    // oscillators
    for (let o = 0; o < 2; o++) {
      const pre = o === 0 ? 'o1' : 'o2';
      const os = this.osc[o];
      os.on = P[pre + '_on'] > 0.5;
      if (!os.on) continue;

      const table = eng.tables[o];
      const level = clamp(
        P[pre + '_level'] + mods[o === 0 ? D_O1LVL : D_O2LVL], 0, 1.5);
      const freq = 440 * Math.pow(2,
        (this.curNote - 69 + P[pre + '_semi'] + P[pre + '_fine'] / 100 + pitchMod) / 12);
      const baseInc = clamp(freq / this.sr, 0, 0.45);

      // mip pick: highest-resolution level whose harmonics stay below Nyquist
      const maxH = Math.max(1, Math.floor((0.45 * sr) / Math.max(1, freq)));
      let mip = 0;
      while (mip < MIPS - 1 && (HARMONICS >> mip) > maxH) mip++;
      os.tbl = table.mips[mip];

      // wavetable frame pair
      const pos = clamp(P[pre + '_pos'] + mods[o === 0 ? D_O1POS : D_O2POS], 0, 1);
      const fpos = pos * (table.numFrames - 1);
      const f0 = Math.floor(fpos);
      os.base0 = f0 * STRIDE;
      os.base1 = Math.min(f0 + 1, table.numFrames - 1) * STRIDE;
      os.ff = fpos - f0;

      // time-domain warp constants
      os.warpMode = P[pre + '_warpmode'] | 0;
      const wa = clamp(P[pre + '_warp'] + mods[o === 0 ? D_O1WARP : D_O2WARP], -1, 1);
      switch (os.warpMode) {
        case 1: os.wA = Math.pow(2, 3 * wa); break;                    // bend exponent
        case 2: os.wA = 1 + 15 * Math.abs(wa); break;                  // sync multiple
        case 3: os.wA = 1 + 7 * Math.abs(wa); break;                   // formant rate
        case 4: os.wA = 2 + Math.floor(Math.abs(wa) * 30); break;      // quantize steps
        case 5: os.wA = Math.abs(wa); break;                           // mirror blend
        case 6: os.wA = clamp(0.5 + wa * 0.45, 0.03, 0.97); break;     // squeeze center
      }

      // unison voices: detune ratios + stereo placement
      const U = clamp(Math.round(P[pre + '_unison']), 1, MAX_UNISON);
      os.unison = U;
      const detune = P[pre + '_detune'];
      const spread = P[pre + '_spread'];
      const blendP = P[pre + '_blend'];
      const basePan = clamp(P[pre + '_pan'] + mods[D_PAN], -1, 1);
      let wSum = 0;
      for (let u = 0; u < U; u++) {
        const d = U === 1 ? 0 : (u / (U - 1)) * 2 - 1;
        os.incs[u] = baseInc * Math.pow(2, (detune * d) / 1200);
        const w = U === 1 ? 1 : (1 - blendP) * (1 - Math.abs(d) * 0.85) + blendP;
        const pan = clamp(basePan + spread * d, -1, 1);
        const a = ((pan + 1) * Math.PI) / 4;
        os.gainL[u] = w * Math.cos(a);
        os.gainR[u] = w * Math.sin(a);
        wSum += w * w;
      }
      const norm = level / Math.sqrt(Math.max(1e-9, wSum));
      for (let u = 0; u < U; u++) { os.gainL[u] *= norm; os.gainR[u] *= norm; }
    }

    // sub + noise
    this.subLevel = P.sub_level;
    this.noiseLevel = P.noise_level;
    if (this.subLevel > 0) {
      const oct = (P.sub_oct | 0) + 1;
      const f = 440 * Math.pow(2, (this.curNote - 69 + pitchMod) / 12) / Math.pow(2, oct);
      this.subInc = clamp(f / sr, 0, 0.45);
      this.subShape = P.sub_shape | 0;
    }

    // filter coefficients
    this.fOn = P.flt_on > 0.5;
    if (this.fOn) {
      const keyOct = ((this.note - 60) / 12) * P.flt_key;
      const envOct = this.env2.v * P.flt_env * 6;
      const modOct = mods[D_CUT] * 5;
      const fc = clamp(P.flt_cut * Math.pow(2, keyOct + envOct + modOct), 20, sr * 0.45);
      const res = clamp(P.flt_res + mods[D_RES], 0, 1);
      this.fG = Math.tan((Math.PI * fc) / sr);
      this.fK = 2 - 1.9 * res;
      this.fA1 = 1 / (1 + this.fG * (this.fG + this.fK));
      this.fType = P.flt_type | 0;
      this.fDrive = P.flt_drive;
    }
  }

  // Render `n` samples starting at `off`, adding into outL/outR.
  run(outL, outR, off, n, e1c, e2c) {
    const o1 = this.osc[0], o2 = this.osc[1];
    const g = this.fG, k = this.fK, a1 = this.fA1;
    const driveGain = 1 + 3 * this.fDrive;
    const driveComp = 1 / Math.sqrt(driveGain);

    for (let s = 0; s < n; s++) {
      const e1 = this.env1.tick(e1c);
      this.env2.tick(e2c);
      if (this.env1.stage === 0) { this.active = false; return; }

      let l = 0, r = 0;

      for (let oi = 0; oi < 2; oi++) {
        const os = oi === 0 ? o1 : o2;
        if (!os.on) continue;
        const tbl = os.tbl, b0 = os.base0, b1 = os.base1, ff = os.ff;
        const mode = os.warpMode, wA = os.wA;
        const U = os.unison;
        for (let u = 0; u < U; u++) {
          let p = os.phases[u] + os.incs[u];
          if (p >= 1) p -= 1;
          os.phases[u] = p;

          let wp = p;
          switch (mode) {
            case 1: wp = Math.pow(p, wA); break;
            case 2: wp = p * wA; wp -= Math.floor(wp); break;
            case 3: wp = p * wA; if (wp > 1) wp = 0.99999; break;
            case 4: wp = Math.floor(p * wA) / wA; break;
            case 5: { const m = 1 - Math.abs(1 - 2 * p); wp = p + (m - p) * wA; break; }
            case 6: wp = p < wA ? (0.5 * p) / wA : 0.5 + (0.5 * (p - wA)) / (1 - wA); break;
          }

          const x = wp * FRAME;
          const i0 = x | 0;
          const fx = x - i0;
          const sa = tbl[b0 + i0]; const sb = tbl[b0 + i0 + 1];
          const sc = tbl[b1 + i0]; const sd = tbl[b1 + i0 + 1];
          const v0 = sa + (sb - sa) * fx;
          const v1 = sc + (sd - sc) * fx;
          const v = v0 + (v1 - v0) * ff;
          l += v * os.gainL[u];
          r += v * os.gainR[u];
        }
      }

      if (this.subLevel > 0) {
        let sp = this.subPhase + this.subInc;
        if (sp >= 1) sp -= 1;
        this.subPhase = sp;
        let sv;
        switch (this.subShape) {
          case 1: sv = 4 * Math.abs(sp - 0.5) - 1; break;
          case 2: sv = sp < 0.5 ? 1 : -1; break;
          default: sv = Math.sin(2 * Math.PI * sp);
        }
        const svl = sv * this.subLevel * 0.8;
        l += svl; r += svl;
      }

      if (this.noiseLevel > 0) {
        const nv = this.noise() * this.noiseLevel * 0.5;
        l += nv; r += nv;
      }

      if (this.fOn) {
        if (this.fDrive > 0) {
          l = fastTanh(l * driveGain) * driveComp;
          r = fastTanh(r * driveGain) * driveComp;
        }
        // ZDF state-variable filter (Zavalishin TPT), per channel
        let v1 = a1 * (this.ic1L + g * (l - this.ic2L));
        let v2 = this.ic2L + g * v1;
        this.ic1L = 2 * v1 - this.ic1L;
        this.ic2L = 2 * v2 - this.ic2L;
        l = this.fType === 0 ? v2 : this.fType === 1 ? v1 : this.fType === 2 ? l - k * v1 - v2 : l - k * v1;

        v1 = a1 * (this.ic1R + g * (r - this.ic2R));
        v2 = this.ic2R + g * v1;
        this.ic1R = 2 * v1 - this.ic1R;
        this.ic2R = 2 * v2 - this.ic2R;
        r = this.fType === 0 ? v2 : this.fType === 1 ? v1 : this.fType === 2 ? r - k * v1 - v2 : r - k * v1;
      }

      const amp = e1 * this.gain;
      outL[off + s] += l * amp;
      outR[off + s] += r * amp;
    }
  }
}

class SpectraEngine extends AudioWorkletProcessor {
  constructor() {
    super();
    this.P = null;
    this.tables = [defaultSineTable(), defaultSineTable()];
    this.voices = [];
    for (let i = 0; i < MAX_VOICES; i++) this.voices.push(new Voice(sampleRate));
    this.ageCounter = 0;
    this.lastNote = -1;
    this.wheel = 0;
    this.lfoGlobal = new Float32Array(2);
    this.modScratch = new Float32Array(12);
    this.e1c = { aInc: 0.001, dK: 0.999, s: 1, rK: 0.999 };
    this.e2c = { aInc: 0.001, dK: 0.999, s: 0, rK: 0.999 };

    this.port.onmessage = (e) => this.onMessage(e.data);
  }

  onMessage(msg) {
    try {
      switch (msg.type) {
        case 'params':
          this.P = Object.assign(this.P || {}, msg.params);
          break;
        case 'param':
          if (this.P) this.P[msg.id] = msg.value;
          break;
        case 'wavetable': {
          const osc = msg.osc === 1 ? 1 : 0;
          if (Array.isArray(msg.mips) && msg.mips.length === MIPS &&
              msg.numFrames >= 1 && msg.frameSize === FRAME) {
            const mips = msg.mips.map((b) =>
              b instanceof Float32Array ? b : new Float32Array(b));
            const expected = msg.numFrames * STRIDE;
            if (mips.every((m) => m.length === expected)) {
              this.tables[osc] = { numFrames: msg.numFrames, mips };
            }
          }
          break;
        }
        case 'note_on': this.noteOn(msg.note | 0, clamp(msg.vel ?? 1, 0, 1)); break;
        case 'note_off': this.noteOff(msg.note | 0); break;
        case 'wheel': this.wheel = clamp(msg.value || 0, 0, 1); break;
        case 'panic':
          for (const v of this.voices) { v.active = false; v.env1.kill(); v.env2.kill(); }
          break;
      }
    } catch (err) {
      this.port.postMessage({ type: 'error', message: String(err) });
    }
  }

  noteOn(note, vel) {
    if (!this.P) return;
    const poly = clamp(Math.round(this.P.poly || 8), 1, MAX_VOICES);
    // retrigger same note if still held/releasing
    let v = this.voices.find((x) => x.active && x.note === note);
    if (!v) v = this.voices.find((x) => !x.active);
    if (!v) {
      // steal oldest
      let oldest = null;
      for (const x of this.voices) if (!oldest || x.age < oldest.age) oldest = x;
      v = oldest;
    }
    // enforce poly limit: count active, steal oldest if over
    const act = this.voices.filter((x) => x.active && x !== v);
    if (act.length >= poly) {
      let oldest = act[0];
      for (const x of act) if (x.age < oldest.age) oldest = x;
      oldest.active = false;
      oldest.env1.kill();
    }
    v.noteOn(note, vel, this.P, this.lastNote, this.ageCounter++);
    this.lastNote = note;
  }

  noteOff(note) {
    for (const v of this.voices) {
      if (v.active && v.note === note && v.gate) v.noteOff();
    }
  }

  envCoefs(c, a, d, s, r) {
    const sr = sampleRate;
    c.aInc = 1 / (Math.max(0.0005, a) * sr);
    c.dK = Math.exp(-4 / (Math.max(0.001, d) * sr));
    c.s = clamp(s, 0, 1);
    c.rK = Math.exp(-5 / (Math.max(0.001, r) * sr));
  }

  process(inputs, outputs) {
    const out = outputs[0];
    const L = out[0];
    const R = out.length > 1 ? out[1] : out[0];
    if (!this.P || !L) return true;
    const P = this.P;
    const n = L.length;

    this.envCoefs(this.e1c, P.env1_a, P.env1_d, P.env1_s, P.env1_r);
    this.envCoefs(this.e2c, P.env2_a, P.env2_d, P.env2_s, P.env2_r);

    for (let off = 0; off < n; off += CTRL) {
      const len = Math.min(CTRL, n - off);
      // global (free-running) LFO phases
      for (let i = 0; i < 2; i++) {
        const rate = i === 0 ? P.lfo1_rate : P.lfo2_rate;
        this.lfoGlobal[i] += (rate * len) / sampleRate;
        this.lfoGlobal[i] -= Math.floor(this.lfoGlobal[i]);
      }
      for (const v of this.voices) {
        if (!v.active) continue;
        v.control(P, this);
        v.run(L, R, off, len, this.e1c, this.e2c);
      }
    }

    // master gain + soft clip
    const m = P.master ?? 0.8;
    for (let i = 0; i < n; i++) {
      L[i] = fastTanh(L[i] * m);
      R[i] = fastTanh(R[i] * m);
    }
    return true;
  }
}

registerProcessor('spectra-engine', SpectraEngine);
