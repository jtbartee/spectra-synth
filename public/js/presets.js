// Preset persistence — fully client-side so SPECTRA runs as a static page (e.g.
// GitHub Pages) with no server. Factory presets come from a build-time bundle;
// user presets live in localStorage. Functions stay async so callers are
// agnostic to where a preset lives.

import { FACTORY_PRESETS } from './factory-presets.js';

const USER_KEY = 'spectra-user-presets-v1';

function readUserPresets() {
  try {
    return JSON.parse(localStorage.getItem(USER_KEY)) || {};
  } catch {
    return {};
  }
}

function writeUserPresets(map) {
  // May throw if storage is full or blocked; callers surface the message.
  localStorage.setItem(USER_KEY, JSON.stringify(map));
}

export async function listPresets() {
  const user = readUserPresets();
  const names = new Map(); // name -> factory flag; user shadows a factory name
  for (const name of Object.keys(FACTORY_PRESETS)) names.set(name, true);
  for (const name of Object.keys(user)) names.set(name, false);
  return [...names.entries()]
    .map(([name, factory]) => ({ name, factory }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export async function loadPreset(name) {
  const user = readUserPresets();
  const state = user[name] ?? FACTORY_PRESETS[name];
  if (!state) throw new Error(`preset "${name}" not found`);
  // Clone so callers can't mutate the shared factory objects.
  return JSON.parse(JSON.stringify(state));
}

export async function savePreset(name, state) {
  const user = readUserPresets();
  user[name] = { ...state, name, savedAt: new Date().toISOString() };
  try {
    writeUserPresets(user);
  } catch {
    throw new Error('browser storage is full or blocked');
  }
  return { ok: true, name };
}

export async function deletePreset(name) {
  const user = readUserPresets();
  if (name in user) {
    delete user[name];
    writeUserPresets(user);
    return { ok: true, name };
  }
  if (name in FACTORY_PRESETS) {
    throw new Error(`"${name}" is a factory preset and can't be deleted`);
  }
  throw new Error(`preset "${name}" not found`);
}

export function exportPresetFile(name, state) {
  const blob = new Blob([JSON.stringify({ ...state, name }, null, 2)],
    { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${name.replace(/[^\w \-().]/g, '_') || 'preset'}.spectra.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

export function importPresetFile() {
  return new Promise((resolve, reject) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json,application/json';
    input.onchange = () => {
      const file = input.files?.[0];
      if (!file) return reject(new Error('no file chosen'));
      const reader = new FileReader();
      reader.onload = () => {
        try {
          const state = JSON.parse(String(reader.result));
          if (typeof state !== 'object' || state === null) {
            throw new Error('not a preset object');
          }
          resolve(state);
        } catch (err) {
          reject(new Error('invalid preset file: ' + err.message));
        }
      };
      reader.onerror = () => reject(new Error('could not read file'));
      reader.readAsText(file);
    };
    input.click();
  });
}

// Autosave the live state so a refresh doesn't lose work.
const AUTOSAVE_KEY = 'spectra-autosave-v1';

export function autosave(state) {
  try {
    localStorage.setItem(AUTOSAVE_KEY, JSON.stringify(state));
  } catch { /* storage full/blocked — non-fatal */ }
}

export function loadAutosave() {
  try {
    const raw = localStorage.getItem(AUTOSAVE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}
