#!/usr/bin/env node
// SPECTRA synth server — zero-dependency Node HTTP server.
// Serves the synth UI from ./public and a JSON preset API backed by ./presets.

import http from 'node:http';
import { promises as fs } from 'node:fs';
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const PRESET_DIR = path.join(__dirname, 'presets');
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const MAX_BODY = 4 * 1024 * 1024; // 4 MB preset cap

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.wav': 'audio/wav',
  '.map': 'application/json',
};

// Preset names: must start alphanumeric, then a safe subset. No dots that
// could form traversal, no path separators.
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 _\-().]{0,63}$/;

if (!existsSync(PRESET_DIR)) mkdirSync(PRESET_DIR, { recursive: true });

function send(res, code, body, type = 'application/json; charset=utf-8') {
  const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(code, {
    'Content-Type': type,
    'Content-Length': Buffer.byteLength(data),
    'Cache-Control': 'no-cache',
  });
  res.end(data);
}

function sendError(res, code, message) {
  send(res, code, { error: message });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function presetPath(name) {
  if (!NAME_RE.test(name)) return null;
  const p = path.join(PRESET_DIR, name + '.json');
  // Belt-and-braces traversal check on the resolved path.
  if (!path.resolve(p).startsWith(path.resolve(PRESET_DIR) + path.sep)) return null;
  return p;
}

async function handleApi(req, res, url) {
  const parts = url.pathname.split('/').filter(Boolean); // ['api', ...]

  if (parts[1] === 'health' && req.method === 'GET') {
    return send(res, 200, { ok: true, name: 'spectra-synth', time: new Date().toISOString() });
  }

  if (parts[1] !== 'presets') return sendError(res, 404, 'unknown API route');

  // GET /api/presets — list
  if (parts.length === 2 && req.method === 'GET') {
    const entries = await fs.readdir(PRESET_DIR);
    const list = [];
    for (const f of entries) {
      if (!f.endsWith('.json')) continue;
      try {
        const st = await fs.stat(path.join(PRESET_DIR, f));
        list.push({ name: f.slice(0, -5), modified: st.mtime.toISOString(), size: st.size });
      } catch { /* file vanished mid-listing; skip */ }
    }
    list.sort((a, b) => a.name.localeCompare(b.name));
    return send(res, 200, list);
  }

  if (parts.length !== 3) return sendError(res, 404, 'unknown API route');

  let name;
  try {
    name = decodeURIComponent(parts[2]);
  } catch {
    return sendError(res, 400, 'bad preset name encoding');
  }
  const file = presetPath(name);
  if (!file) return sendError(res, 400, 'invalid preset name (use letters, digits, spaces, _-().)');

  if (req.method === 'GET') {
    try {
      const data = await fs.readFile(file, 'utf8');
      return send(res, 200, data);
    } catch (err) {
      if (err.code === 'ENOENT') return sendError(res, 404, `preset "${name}" not found`);
      throw err;
    }
  }

  if (req.method === 'PUT' || req.method === 'POST') {
    let body;
    try {
      body = await readBody(req);
    } catch {
      return sendError(res, 413, 'preset too large (max 4 MB)');
    }
    let parsed;
    try {
      parsed = JSON.parse(body);
    } catch {
      return sendError(res, 400, 'preset body is not valid JSON');
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return sendError(res, 400, 'preset must be a JSON object');
    }
    parsed.name = name;
    parsed.savedAt = new Date().toISOString();
    // Atomic write: temp file then rename, so a crash never corrupts a preset.
    const tmp = file + '.tmp-' + process.pid + '-' + Date.now();
    await fs.writeFile(tmp, JSON.stringify(parsed, null, 2), 'utf8');
    await fs.rename(tmp, file);
    return send(res, 200, { ok: true, name });
  }

  if (req.method === 'DELETE') {
    try {
      await fs.unlink(file);
      return send(res, 200, { ok: true, name });
    } catch (err) {
      if (err.code === 'ENOENT') return sendError(res, 404, `preset "${name}" not found`);
      throw err;
    }
  }

  return sendError(res, 405, 'method not allowed');
}

async function handleStatic(req, res, url) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return sendError(res, 405, 'method not allowed');
  }
  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return sendError(res, 400, 'bad path');
  }
  if (pathname === '/') pathname = '/index.html';
  if (pathname === '/favicon.ico') {
    res.writeHead(204);
    return res.end();
  }
  const file = path.normalize(path.join(PUBLIC_DIR, pathname));
  if (!file.startsWith(path.resolve(PUBLIC_DIR) + path.sep)) {
    return sendError(res, 403, 'forbidden');
  }
  try {
    const data = await fs.readFile(file);
    const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
    return send(res, 200, data, type);
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'EISDIR') return sendError(res, 404, 'not found');
    throw err;
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (url.pathname.startsWith('/api/')) {
      await handleApi(req, res, url);
    } else {
      await handleStatic(req, res, url);
    }
  } catch (err) {
    console.error(`[spectra] ${req.method} ${req.url} failed:`, err);
    if (!res.headersSent) sendError(res, 500, 'internal server error');
    else res.end();
  }
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`[spectra] port ${PORT} is already in use. Set PORT=<other> and retry.`);
    process.exit(1);
  }
  throw err;
});

server.listen(PORT, HOST, () => {
  console.log(`[spectra] SPECTRA synth running at http://localhost:${PORT}  (presets: ${PRESET_DIR})`);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    console.log(`\n[spectra] ${sig} received, shutting down.`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  });
}
