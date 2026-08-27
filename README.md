# SPECTRA — Spectral Warping Wavetable Synth

A Vital-inspired wavetable synthesizer that runs entirely in the browser.
The DSP engine is a custom `AudioWorkletProcessor` (audio-thread JS, not
`OscillatorNode`s), with band-limited mipmapped wavetables, two warp systems,
a mod matrix, and fully client-side preset storage — so it works both from the
included zero-dependency Node server **and** as a purely static page (e.g.
GitHub Pages), with no backend required.

## Run it

**Easiest (macOS):** double-click **`Launch SPECTRA.command`** in Finder — it
starts the server and opens your browser automatically. Close the Terminal
window it opens (or Ctrl+C) to stop the synth. If SPECTRA is already running,
double-clicking it again just opens the browser.

Or from a terminal:

```bash
cd spectra-synth
node server.js          # or: npm start
# open http://localhost:3000   (PORT=8080 node server.js to change)
```

No build step, no npm install. Requires Node ≥ 18 and a modern browser
(Chrome/Edge/Firefox/Safari — anything with AudioWorklet).

Run the DSP test suite with `npm test`.

## Architecture

```
server.js                 zero-dep HTTP server: static files + preset REST API
presets/*.json            saved presets (atomic writes, name validation)
public/
  worklet.js              the synth engine (AudioWorkletProcessor, audio thread)
  js/params.js            single source of truth for all ~90 parameters
  js/fft.js               radix-2 FFT
  js/wavetables.js        factory tables, spectral warp, band-limited mip builder
  js/synth.js             main-thread controller + FX chain (chorus/delay/reverb/dist)
  js/editor.js            wavetable editor (draw / harmonics / formula)
  js/ui.js  js/main.js    knobs, panels, keyboard, scope, MIDI, preset UI
```

### The engine

- **2 wavetable oscillators**, each with up to **8 unison voices** (detune,
  stereo spread, blend), per-osc semitone/fine tune, level, pan, phase
  randomization; plus **sub osc** (sine/tri/square, −1/−2 oct) and noise.
- **Band-limited playback**: every table is rendered to 8 mip levels
  (1024 → 8 harmonics) via inverse FFT; the engine picks the mip whose
  harmonics stay below Nyquist for the playing pitch, so no aliasing.
- **Warp row (time domain, per sample)**: Bend, Sync, Formant, Quantize,
  Mirror, Squeeze — these distort the oscillator's *phase*, like Vital's
  wavetable warp.
- **Spectral row (frequency domain)**: Smooth, Tilt, Stretch, Shift, Comb,
  Disperse — these rewrite the *harmonic spectrum* and re-render the table
  (debounced, on the main thread), like Vital's spectral morph.
- **Filter**: ZDF state-variable (Zavalishin TPT) — LP/BP/HP/Notch, drive,
  keytrack, Env 2 amount. Stereo, per voice.
- **Mod**: 2 ADSRs, 2 LFOs (5 shapes, retrig or free-run), and a 4-slot
  mod matrix (LFOs / Env 2 / velocity / mod wheel / note / random →
  position, warp, cutoff, res, pitch, amp, pan, levels).
- **Voices**: up to 16-voice polyphony with voice stealing, glide/portamento,
  velocity sensitivity, master soft-clip + safety limiter.
- **FX chain** (main thread): waveshaper distortion, dual-tap chorus,
  feedback delay, generated-IR convolution reverb.

## Presets

- **Factory presets** are bundled into the page (`public/js/factory-presets.js`)
  so they load with no server. To edit them, change the JSON in `presets/` and
  regenerate the bundle:

  ```bash
  npm run build:presets
  ```

- **Save / load / delete** via the top bar — your own presets are stored in the
  browser's `localStorage` (factory presets are read-only and can't be deleted).
- **Export / Import** presets as files for sharing across machines.
- The live state is also autosaved to localStorage so a refresh doesn't
  lose your patch.
- Custom wavetables are stored *inside* the preset (as the compact editor
  data, not rendered audio), so presets stay small and fully portable.

Ships with: Init, Warm Pad, Spectral Pluck, Acid Bass, Vox Morph, 4-Key Arp, JB1.

## The dice

Three buttons in the top bar (`public/js/randomize.js`):

- **Random** rolls a whole new patch. It is a curated roll, not uniform noise: a
  uniform draw across 82 parameters reliably lands on a silent or broken patch,
  so the roll first picks a *character* — Bass, Pluck, Pad, Lead or Texture —
  and lets it narrow every range that decides whether a patch is playable
  (envelope times, cutoff, level balance, unison width, effect depth). What
  stays free is the part that makes SPECTRA itself: the wavetable, the warp and
  spectral mode pair, the morph position, and the mod matrix.
- **Mutate** nudges the current patch instead of replacing it. It drifts each
  control in *normalised* space, so an exponential cutoff moves by the same
  perceived amount as a linear mix knob; discrete controls flip only
  occasionally, since a changed warp mode is a far bigger jump than a cutoff
  that moved 10%.
- **Undo** restores the patch as it was before the last roll (one level deep).
  Loading or importing a preset clears it, so undo can never throw away a
  preset you deliberately chose.

Master, Voices and Vel Sens are never rolled — they are performance settings
rather than "the sound", and moving them would be a surprise. `randomizePatch`
and `mutatePatch` are pure functions of `(state, rng)`, which is what lets
`npm test` roll 500 patches and assert every one is in range and audible.

## Sharing / hosting

The synth is a static site — everything under `public/` runs from any HTTPS
host with no backend. This repo ships a GitHub Actions workflow
(`.github/workflows/pages.yml`) that publishes `public/` to **GitHub Pages** on
every push to `main`. To enable it once: **Settings → Pages → Source = "GitHub
Actions"**. After the first run, the shareable link is
`https://<user>.github.io/spectra-synth/`.

The Node `server.js` is still handy for local dev (it serves the same `public/`
folder and, unlike `file://`, satisfies the ES-module and AudioWorklet
same-origin requirements). Its `/api/presets` REST endpoints remain for
scripting but are no longer used by the UI.

## Modeling your own synth

Click **✎ Edit** on either oscillator (or pick "Custom…" in the table menu):

- **Draw** — sketch the waveform cycle with the mouse. Add up to 8 morph
  frames; the Position knob morphs between them. Seed buttons (Sine/Saw/
  Square), Smooth, and Normalize help clean up sketches.
- **Harmonics** — additive synthesis: drag 64 harmonic magnitude bars.
- **Formula** — type an expression in `x` (phase 0..1) and `f` (frame 0..1),
  e.g. `sin(2*PI*x) * (1-f) + saw(x*(1+3*f)) * f`. Helpers: `saw()`,
  `sqr()`, `tri()`, and all of `Math`.

Apply to either oscillator, then stack the **Warp** and **Spectral** rows,
filter, and mod matrix on top — that's your custom instrument. Save it as
a preset and it round-trips exactly.

## Playing

- Computer keyboard: `A W S E D F T G Y H U J K O L P ;` = notes,
  `Z`/`X` = octave down/up.
- On-screen piano supports click + glissando drag.
- **MIDI**: plug in a controller — note on/off, velocity, and mod wheel
  (CC1) are wired up automatically.

## Tests

```bash
npm test        # DSP + params + randomiser, in plain Node
npm run test:ui # boots public/selftest.html in headless Chrome and drives the real UI
```

`test:ui` talks to Chrome over the DevTools protocol rather than using
`--virtual-time-budget`: virtual time fast-forwards the selftest's "wait for
boot" loop to nothing while the AudioWorklet is still loading, so every run
failed at boot. It needs the server running (`npm start`).

## Robustness notes

- Server: path-traversal-proof static serving and preset names, body size
  limits, atomic preset writes, JSON validation, graceful shutdown,
  EADDRINUSE handling.
- Client: all preset input is sanitized/clamped against the param spec;
  hostile wavetable data is clamped; formula compilation is validated and
  errors surface in the UI instead of crashing; the engine guards malformed
  worklet messages; a compressor at the output stops resonance blowups.
- `npm test` covers the FFT, every factory table, every spectral-warp mode,
  all three custom-table modes, and param sanitizing.
