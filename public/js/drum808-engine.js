// Synthesized TR-808 style drum voices — no samples, pure Web Audio API.

export const TRACK_DEFS = [
  { id: 'bd', label: 'BASS DRUM', color: '#ff5e7a' },
  { id: 'sd', label: 'SNARE',     color: '#ff9f5e' },
  { id: 'rs', label: 'RIM SHOT',  color: '#ffd15e' },
  { id: 'cp', label: 'CLAP',      color: '#c3ff5e' },
  { id: 'ch', label: 'CLSD HH',   color: '#5edeff' },
  { id: 'oh', label: 'OPEN HH',   color: '#7ce8ff' },
  { id: 'lt', label: 'LO TOM',    color: '#7c5cff' },
  { id: 'mt', label: 'MID TOM',   color: '#9c7cff' },
  { id: 'ht', label: 'HI TOM',    color: '#bc9cff' },
  { id: 'cb', label: 'COWBELL',   color: '#5eff9c' },
  { id: 'cl', label: 'CLAVES',    color: '#5e9cff' },
  { id: 'ma', label: 'MARACAS',   color: '#ff5ebb' },
];

export class DrumEngine {
  constructor(ctx, masterGain) {
    this.ctx  = ctx;
    this.out  = masterGain;
    this._ohGain = null; // active open-HH gain node (for muting on CH hit)
  }

  trigger(id, time, vel = 0.9) {
    const { ctx, out } = this;
    switch (id) {
      case 'bd': this._bd(ctx, out, time, vel); break;
      case 'sd': this._sd(ctx, out, time, vel); break;
      case 'rs': this._rs(ctx, out, time, vel); break;
      case 'cp': this._cp(ctx, out, time, vel); break;
      case 'ch': this._ch(ctx, out, time, vel); break;
      case 'oh': this._oh(ctx, out, time, vel); break;
      case 'lt': this._tom(ctx, out, time, vel, 80,  0.30); break;
      case 'mt': this._tom(ctx, out, time, vel, 120, 0.22); break;
      case 'ht': this._tom(ctx, out, time, vel, 180, 0.18); break;
      case 'cb': this._cb(ctx, out, time, vel); break;
      case 'cl': this._cl(ctx, out, time, vel); break;
      case 'ma': this._ma(ctx, out, time, vel); break;
    }
  }

  // ---------- voices ----------

  _bd(ctx, out, t, vel) {
    const amp = ctx.createGain();
    amp.gain.setValueAtTime(0.001, t);
    amp.gain.linearRampToValueAtTime(vel * 0.95, t + 0.003);
    amp.gain.exponentialRampToValueAtTime(0.001, t + 0.85);
    amp.connect(out);

    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(165, t);
    osc.frequency.exponentialRampToValueAtTime(40, t + 0.25);
    osc.connect(amp);
    osc.start(t); osc.stop(t + 0.9);

    // punch transient
    const src = ctx.createBufferSource();
    src.buffer = this._noiseBuf(ctx, 0.006);
    const ng = ctx.createGain();
    ng.gain.setValueAtTime(vel * 0.55, t);
    ng.gain.exponentialRampToValueAtTime(0.001, t + 0.006);
    src.connect(ng).connect(out);
    src.start(t);
  }

  _sd(ctx, out, t, vel) {
    // body tone
    const osc = ctx.createOscillator();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(240, t);
    osc.frequency.exponentialRampToValueAtTime(130, t + 0.09);
    const tg = ctx.createGain();
    tg.gain.setValueAtTime(vel * 0.3, t);
    tg.gain.exponentialRampToValueAtTime(0.001, t + 0.18);
    osc.connect(tg).connect(out);
    osc.start(t); osc.stop(t + 0.2);

    // snare noise
    const src = ctx.createBufferSource();
    src.buffer = this._noiseBuf(ctx, 0.25);
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass'; bp.frequency.value = 3500; bp.Q.value = 0.7;
    const ng = ctx.createGain();
    ng.gain.setValueAtTime(vel * 0.7, t);
    ng.gain.exponentialRampToValueAtTime(0.001, t + 0.22);
    src.connect(bp).connect(ng).connect(out);
    src.start(t);
  }

  _rs(ctx, out, t, vel) {
    const src = ctx.createBufferSource();
    src.buffer = this._noiseBuf(ctx, 0.06);
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass'; bp.frequency.value = 1600; bp.Q.value = 2.5;
    const ng = ctx.createGain();
    ng.gain.setValueAtTime(vel * 0.45, t);
    ng.gain.exponentialRampToValueAtTime(0.001, t + 0.06);
    src.connect(bp).connect(ng).connect(out);
    src.start(t);
  }

  _cp(ctx, out, t, vel) {
    for (let i = 0; i < 4; i++) {
      const dt = t + i * 0.009;
      const dur = i < 3 ? 0.012 : 0.1;
      const src = ctx.createBufferSource();
      src.buffer = this._noiseBuf(ctx, dur);
      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass'; bp.frequency.value = 1200; bp.Q.value = 0.8;
      const ng = ctx.createGain();
      ng.gain.setValueAtTime(vel * 0.55, dt);
      ng.gain.exponentialRampToValueAtTime(0.001, dt + dur);
      src.connect(bp).connect(ng).connect(out);
      src.start(dt);
    }
  }

  _ch(ctx, out, t, vel) {
    // close open HH
    this._cutOH(t);

    const src = ctx.createBufferSource();
    src.buffer = this._noiseBuf(ctx, 0.07);
    const hp = ctx.createBiquadFilter();
    hp.type = 'highpass'; hp.frequency.value = 7000;
    const ng = ctx.createGain();
    ng.gain.setValueAtTime(vel * 0.38, t);
    ng.gain.exponentialRampToValueAtTime(0.001, t + 0.07);
    src.connect(hp).connect(ng).connect(out);
    src.start(t);
  }

  _oh(ctx, out, t, vel) {
    this._cutOH(t);

    const src = ctx.createBufferSource();
    src.buffer = this._noiseBuf(ctx, 0.65);
    const hp = ctx.createBiquadFilter();
    hp.type = 'highpass'; hp.frequency.value = 7000;
    const ng = ctx.createGain();
    ng.gain.setValueAtTime(vel * 0.38, t);
    ng.gain.exponentialRampToValueAtTime(0.001, t + 0.55);
    this._ohGain = ng;
    src.connect(hp).connect(ng).connect(out);
    src.start(t);
  }

  _cutOH(t) {
    if (!this._ohGain) return;
    try {
      this._ohGain.gain.cancelScheduledValues(t);
      this._ohGain.gain.setValueAtTime(this._ohGain.gain.value, t);
      this._ohGain.gain.exponentialRampToValueAtTime(0.0001, t + 0.004);
    } catch {}
    this._ohGain = null;
  }

  _tom(ctx, out, t, vel, freq, decay) {
    const amp = ctx.createGain();
    amp.gain.setValueAtTime(0.001, t);
    amp.gain.linearRampToValueAtTime(vel * 0.7, t + 0.004);
    amp.gain.exponentialRampToValueAtTime(0.001, t + decay);
    amp.connect(out);

    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(freq * 1.9, t);
    osc.frequency.exponentialRampToValueAtTime(freq, t + 0.08);
    osc.connect(amp);
    osc.start(t); osc.stop(t + decay + 0.05);
  }

  _cb(ctx, out, t, vel) {
    const amp = ctx.createGain();
    amp.gain.setValueAtTime(vel * 0.3, t);
    amp.gain.exponentialRampToValueAtTime(0.001, t + 0.55);
    amp.connect(out);

    for (const f of [540, 845]) {
      const osc = ctx.createOscillator();
      osc.type = 'square';
      osc.frequency.value = f;
      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass'; bp.frequency.value = 700; bp.Q.value = 0.5;
      osc.connect(bp).connect(amp);
      osc.start(t); osc.stop(t + 0.6);
    }
  }

  _cl(ctx, out, t, vel) {
    const src = ctx.createBufferSource();
    src.buffer = this._noiseBuf(ctx, 0.018);
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass'; bp.frequency.value = 2400; bp.Q.value = 5;
    const ng = ctx.createGain();
    ng.gain.setValueAtTime(vel * 0.65, t);
    ng.gain.exponentialRampToValueAtTime(0.001, t + 0.018);
    src.connect(bp).connect(ng).connect(out);
    src.start(t);
  }

  _ma(ctx, out, t, vel) {
    const src = ctx.createBufferSource();
    src.buffer = this._noiseBuf(ctx, 0.025);
    const hp = ctx.createBiquadFilter();
    hp.type = 'highpass'; hp.frequency.value = 5500;
    const ng = ctx.createGain();
    ng.gain.setValueAtTime(vel * 0.28, t);
    ng.gain.exponentialRampToValueAtTime(0.001, t + 0.025);
    src.connect(hp).connect(ng).connect(out);
    src.start(t);
  }

  _noiseBuf(ctx, duration) {
    const len = Math.ceil(ctx.sampleRate * duration);
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const d = buf.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
    return buf;
  }
}
