#!/usr/bin/env node
// Bundle presets/*.json into public/js/factory-presets.js so the synth ships
// its factory patches as a static page (no server needed). Run: npm run build:presets
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url)) + '/..';
const srcDir = path.join(root, 'presets');
const outFile = path.join(root, 'public', 'js', 'factory-presets.js');

const files = (await fs.readdir(srcDir)).filter((f) => f.endsWith('.json')).sort();
const presets = {};
for (const f of files) {
  presets[f.slice(0, -5)] = JSON.parse(await fs.readFile(path.join(srcDir, f), 'utf8'));
}

const header =
  '// Factory presets, bundled at build time from /presets so the synth works as a\n' +
  '// fully static page (GitHub Pages) with no server. Regenerate: npm run build:presets\n' +
  '// Do not hand-edit; edit the JSON in /presets and rebuild.\n\n';
await fs.writeFile(outFile, header + 'export const FACTORY_PRESETS = ' + JSON.stringify(presets, null, 2) + ';\n', 'utf8');
console.log(`wrote ${path.relative(root, outFile)} with ${files.length} presets: ${Object.keys(presets).join(', ')}`);
