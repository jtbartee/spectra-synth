// Arpeggiator: wraps the synth and intercepts noteOn/noteOff,
// replaying held notes in a timed sequence.

export class Arpeggiator {
  constructor(synth) {
    this.synth    = synth;
    this.enabled  = false;
    this.bpm      = 120;
    this.division = 8;     // steps per bar: 4=quarter, 8=eighth, 16=sixteenth, 32=32nd
    this.mode     = 0;     // 0=Up 1=Down 2=Up+Down 3=Random 4=Played
    this.octaves  = 1;
    this.gate     = 0.7;   // fraction of step during which note sounds
    this.hold     = false;

    this._held       = [];   // [{note, vel}] in press order
    this._seq        = [];   // [{note, vel}] computed step sequence
    this._stepIdx    = 0;
    this._activeNote = null;
    this._gateTimer  = null;
    this._stepTimer  = null;
    this._running    = false;
  }

  // Route noteOn through the arpeggiator (or straight to synth if disabled).
  noteOn(note, vel) {
    if (!this.enabled) { this.synth.noteOn(note, vel); return; }
    if (!this._held.find(h => h.note === note)) this._held.push({ note, vel });
    this._buildSeq();
    if (!this._running) this._start();
  }

  // Route noteOff through the arpeggiator (or straight to synth if disabled).
  noteOff(note) {
    if (!this.enabled) { this.synth.noteOff(note); return; }
    if (!this.hold) {
      this._held = this._held.filter(h => h.note !== note);
      this._buildSeq();
      if (this._held.length === 0) this._stop();
    }
  }

  // Call when the hold toggle is turned off to release held notes.
  releaseHold() {
    this._held = [];
    this._buildSeq();
    this._stop();
  }

  panic() {
    this._stop();
    this._held = [];
    this._seq  = [];
    this.synth.panic();
  }

  // -------------------------------------------------------------------------

  _buildSeq() {
    const sorted = [...this._held].sort((a, b) => a.note - b.note);
    const base = [];
    for (let o = 0; o < this.octaves; o++) {
      for (const h of sorted) base.push({ note: h.note + o * 12, vel: h.vel });
    }

    switch (this.mode) {
      case 0: this._seq = base; break;
      case 1: this._seq = [...base].reverse(); break;
      case 2:
        this._seq = base.length <= 1 ? base :
          [...base, ...[...base].reverse().slice(1, -1)];
        break;
      case 3: this._seq = base; break; // random: index chosen at step time
      case 4: {                        // played: preserve press order
        const played = [];
        for (let o = 0; o < this.octaves; o++) {
          for (const h of this._held) played.push({ note: h.note + o * 12, vel: h.vel });
        }
        this._seq = played;
        break;
      }
      default: this._seq = base;
    }
    if (this._stepIdx >= this._seq.length) this._stepIdx = 0;
  }

  _stepMs() {
    return (4 * 60000 / this.bpm) / this.division;
  }

  _start() {
    if (this._running) return;
    this._running = true;
    this._stepIdx = 0;
    this._tick();
  }

  _stop() {
    this._running = false;
    clearTimeout(this._stepTimer);
    clearTimeout(this._gateTimer);
    this._stepTimer = null;
    this._gateTimer = null;
    if (this._activeNote !== null) {
      this.synth.noteOff(this._activeNote);
      this._activeNote = null;
    }
    this._stepIdx = 0;
  }

  _tick() {
    this._fireStep();
    if (this._running) {
      this._stepTimer = setTimeout(() => this._tick(), this._stepMs());
    }
  }

  _fireStep() {
    clearTimeout(this._gateTimer);
    if (this._activeNote !== null) {
      this.synth.noteOff(this._activeNote);
      this._activeNote = null;
    }
    if (this._seq.length === 0) return;

    const entry = this.mode === 3
      ? this._seq[Math.floor(Math.random() * this._seq.length)]
      : this._seq[this._stepIdx % this._seq.length];

    if (this.mode !== 3) this._stepIdx = (this._stepIdx + 1) % this._seq.length;

    const note = entry.note;
    if (note < 0 || note > 127) return;

    this.synth.noteOn(note, entry.vel);
    this._activeNote = note;

    this._gateTimer = setTimeout(() => {
      if (this._activeNote === note) {
        this.synth.noteOff(note);
        this._activeNote = null;
      }
    }, this._stepMs() * Math.min(0.99, this.gate));
  }

  // -------------------------------------------------------------------------

  getState() {
    return {
      enabled: this.enabled, bpm: this.bpm, division: this.division,
      mode: this.mode, octaves: this.octaves, gate: this.gate, hold: this.hold,
    };
  }

  applyState(s) {
    if (!s || typeof s !== 'object') return;
    if (typeof s.enabled  === 'boolean') this.enabled  = s.enabled;
    if (typeof s.bpm      === 'number')  this.bpm      = Math.max(20, Math.min(300, s.bpm));
    if (typeof s.division === 'number')  this.division = s.division;
    if (typeof s.mode     === 'number')  this.mode     = Math.max(0, Math.min(4, s.mode));
    if (typeof s.octaves  === 'number')  this.octaves  = Math.max(1, Math.min(4, s.octaves));
    if (typeof s.gate     === 'number')  this.gate     = Math.max(0.05, Math.min(1, s.gate));
    if (typeof s.hold     === 'boolean') this.hold     = s.hold;
  }
}
