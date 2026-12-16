#!/usr/bin/env node
// Swarm view helper: update a swarm-state.json file, publish it to the swarm-view site, or serve it locally.
// Usage:
//   node swarm-view.mjs agent <state.json> <member-id> [--name "Name"] [--role "Role"] [--status working|idle|done] [--doing "text"] [--thread <thread-id>] [--model "model"] [--handle "@handle"]
//   node swarm-view.mjs message <state.json> <member-id> "text" [--mentions "@a,@b"] [--at <iso-time>]
//   node swarm-view.mjs file <state.json> <member-id> <path> [--added N] [--removed N]
//   node swarm-view.mjs work <state.json> <member-id> <duration, e.g. 17m or 1h5m>
//   node swarm-view.mjs task <state.json> <task-id> <open|running|done|blocked> [--owner <member-id>] [--note "text"]
//   node swarm-view.mjs decide <state.json> "text" [--by "orchestrator"] [--at <iso-time>]
//   node swarm-view.mjs status <state.json> <live|done>
//   node swarm-view.mjs push <state.json>
//   node swarm-view.mjs serve <state.json> [--port 4173] [--public <dir>]
// Every change runs under a lock file and writes atomically, so parallel callers never lose updates.
// Publishing retries on network and server errors; when it still fails, the local state is kept and the exit code is 1.
import {
  readFileSync, writeFileSync, existsSync, openSync, closeSync, writeSync,
  unlinkSync, renameSync, statSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join, resolve, extname } from 'node:path';
import { fileURLToPath } from 'node:url';

const TASK_STATES = ['open', 'running', 'done', 'blocked'];
const MEMBER_STATES = ['working', 'idle', 'done'];
const SWARM_STATES = ['live', 'done'];
const LOCK_STALE_MS = 30000;
const LOCK_WAIT_MS = 25000;
const PUBLISH_ATTEMPTS = 3;
const PUBLISH_TIMEOUT_MS = 8000;

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

function fail(message) {
  console.error(message);
  process.exit(1);
}

function readState(file) {
  let state;
  try {
    state = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`Kan ${file} niet lezen: ${error.message}`);
  }
  if (!state || typeof state.title !== 'string' || !Array.isArray(state.threads) || !Array.isArray(state.tasks) || !Array.isArray(state.members) || !Array.isArray(state.decisions)) {
    throw new Error('State mist title, threads, tasks, members of decisions.');
  }
  return state;
}

// Write to a temp file and rename, so readers never see a half-written state.
function writeState(file, state) {
  state.updatedAt = new Date().toISOString();
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n');
  renameSync(tmp, file);
}

// Cross-process lock: open with wx. A lock older than LOCK_STALE_MS is moved aside and ignored.
async function withLock(file, task) {
  const lock = `${file}.lock`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  let fd = null;
  while (fd === null) {
    try {
      fd = openSync(lock, 'wx');
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let stale = false;
      try {
        stale = Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS;
      } catch {
        stale = false;
      }
      if (stale) {
        const aside = `${lock}.stale-${process.pid}-${Date.now()}`;
        try {
          renameSync(lock, aside);
          unlinkSync(aside);
        } catch {
          // Another caller cleaned it up first.
        }
        continue;
      }
      if (Date.now() > deadline) throw new Error(`State is vergrendeld door een andere schrijver (${lock}). Probeer het opnieuw.`);
      await sleep(30 + Math.random() * 50);
    }
  }
  try {
    writeSync(fd, `${process.pid} ${Date.now()}\n`);
  } catch {
    // Lock content is only for debugging.
  }
  try {
    return await task();
  } finally {
    try {
      closeSync(fd);
    } catch {
      // Already closed.
    }
    try {
      unlinkSync(lock);
    } catch {
      // Already removed.
    }
  }
}

function viewConfig() {
  if (process.env.SWARM_VIEW_URL && process.env.SWARM_VIEW_KEY) {
    return {
      url: process.env.SWARM_VIEW_URL.replace(/\/$/, ''),
      key: process.env.SWARM_VIEW_KEY,
      device: process.env.SWARM_VIEW_DEVICE || '',
    };
  }
  const file = join(homedir(), '.agents', 'swarm-view.json');
  if (!existsSync(file)) return null;
  const cfg = JSON.parse(readFileSync(file, 'utf8'));
  const key = cfg.key || (cfg.keyFile && existsSync(cfg.keyFile) ? readFileSync(cfg.keyFile, 'utf8').trim() : '');
  return cfg.url && key ? { url: cfg.url.replace(/\/$/, ''), key, device: cfg.device || '' } : null;
}

async function publishState(state) {
  const cfg = viewConfig();
  if (!cfg) return { published: false, reason: 'geen publicatieconfig' };
  let lastError = null;
  for (let attempt = 1; attempt <= PUBLISH_ATTEMPTS; attempt++) {
    try {
      const headers = { 'content-type': 'application/json', 'x-swarm-key': cfg.key };
      if (cfg.device) headers['x-swarm-device'] = cfg.device;
      const res = await fetch(`${cfg.url}/api/state`, {
        method: 'POST',
        headers,
        body: JSON.stringify(state),
        signal: AbortSignal.timeout(PUBLISH_TIMEOUT_MS),
      });
      if (res.ok) return { published: true, url: cfg.url };
      const body = (await res.text()).slice(0, 200);
      lastError = new Error(`HTTP ${res.status}${body ? `: ${body}` : ''}`);
      // A key, payload or method problem will not fix itself on retry.
      if (res.status >= 400 && res.status < 500) break;
    } catch (error) {
      lastError = error.name === 'TimeoutError' ? new Error(`time-out na ${PUBLISH_TIMEOUT_MS / 1000} s`) : error;
    }
    if (attempt < PUBLISH_ATTEMPTS) await sleep(300 * attempt);
  }
  throw lastError || new Error('onbekende fout');
}

// Called while the lock is still held, so publishes always go out in the same order as the local writes.
async function finishPublish(file, state) {
  try {
    const result = await publishState(state);
    if (result.published) {
      console.log(`Bijgewerkt en gepubliceerd: ${result.url}`);
    } else {
      console.log(`Lokaal bijgewerkt: ${file} (${result.reason})`);
    }
  } catch (error) {
    console.error(`Lokaal opgeslagen in ${file}, maar publiceren mislukt: ${error.message}`);
    console.error('De wijziging staat in het bestand. Een volgende wijziging of "push" publiceert de nieuwste staat opnieuw.');
    process.exitCode = 1;
  }
}

async function mutate(file, change) {
  return withLock(file, async () => {
    const state = readState(file);
    change(state);
    writeState(file, state);
    await finishPublish(file, state);
  });
}

function applyTask(state, id, status, opts) {
  const task = state.tasks.find((t) => t.id === id);
  if (!task) throw new Error(`Taak ${id} niet gevonden.`);
  task.status = status;
  if (opts.owner) task.owner = opts.owner;
  if (typeof opts.note === 'string') task.note = opts.note;
  const member = state.members.find((m) => m.id === task.owner);
  if (member && !/orchestrator/i.test(member.role || '')) {
    const active = state.tasks.find((t) => t.owner === member.id && t.status === 'running');
    member.status = active ? 'working' : 'idle';
    member.doing = active ? `Bezig met ${active.title}.` : '';
  }
}

function applyAgent(state, id, opts) {
  let member = state.members.find((m) => m.id === id);
  if (!member) {
    member = { id, name: id, role: 'Teamlid', status: 'idle', doing: '' };
    state.members.push(member);
  }
  if (typeof opts.name === 'string') member.name = opts.name;
  if (typeof opts.role === 'string') member.role = opts.role;
  if (typeof opts.handle === 'string') member.handle = opts.handle.startsWith('@') ? opts.handle : `@${opts.handle}`;
  if (typeof opts.model === 'string') member.model = opts.model;
  if (typeof opts.status === 'string') {
    if (!MEMBER_STATES.includes(opts.status)) throw new Error('--status moet working, idle of done zijn.');
    member.status = opts.status;
  }
  if (typeof opts.doing === 'string') member.doing = opts.doing;
  if (typeof opts.thread === 'string') {
    const thread = state.threads.find((t) => t.id === opts.thread);
    if (!thread) throw new Error(`Werkstroom ${opts.thread} niet gevonden.`);
    if (!Array.isArray(thread.agents)) thread.agents = [];
    if (!thread.agents.includes(id)) thread.agents.push(id);
  }
}

function parseDuration(text) {
  const raw = String(text || '').trim().toLowerCase();
  if (!raw) throw new Error('Geef een duur op, bijvoorbeeld 45s, 17m of 1h5m.');
  if (/^\d+(\.\d+)?$/.test(raw)) return Math.round(Number(raw) * 1000);
  const match = raw.match(/^(?:(\d+(?:\.\d+)?)\s*[hu])?\s*(?:(\d+(?:\.\d+)?)\s*m)?\s*(?:(\d+(?:\.\d+)?)\s*s)?$/);
  if (!match || (!match[1] && !match[2] && !match[3])) throw new Error(`Duur "${text}" niet begrepen. Gebruik bijvoorbeeld 45s, 17m of 1h5m.`);
  const hours = Number(match[1] || 0);
  const minutes = Number(match[2] || 0);
  const seconds = Number(match[3] || 0);
  return Math.round((hours * 3600 + minutes * 60 + seconds) * 1000);
}

function requireMember(state, id) {
  const member = state.members.find((m) => m.id === id);
  if (!member) throw new Error(`Lid ${id} niet gevonden. Meld het eerst aan met agent.`);
  return member;
}

function applyMessage(state, id, text, opts) {
  const member = requireMember(state, id);
  const raw = String(text || '').trim();
  if (!raw) throw new Error('Berichttekst is leeg.');
  const mentions = new Set();
  for (const match of raw.matchAll(/@([a-zA-Z0-9_-]+)/g)) mentions.add(`@${match[1]}`);
  if (typeof opts.mentions === 'string') {
    for (const part of opts.mentions.split(/[,\s]+/)) {
      const clean = part.trim();
      if (!clean) continue;
      mentions.add(clean.startsWith('@') ? clean : `@${clean}`);
    }
  }
  if (!Array.isArray(member.messages)) member.messages = [];
  const at = typeof opts.at === 'string' && !Number.isNaN(new Date(opts.at).getTime()) ? new Date(opts.at).toISOString() : new Date().toISOString();
  member.messages.push({ at, text: raw, mentions: [...mentions] });
}

function applyFile(state, id, path, opts) {
  const member = requireMember(state, id);
  const clean = String(path || '').trim();
  if (!clean) throw new Error('Bestandspad is leeg.');
  const added = Number(opts.added === undefined ? 0 : opts.added);
  const removed = Number(opts.removed === undefined ? 0 : opts.removed);
  if (!Number.isFinite(added) || added < 0 || !Number.isFinite(removed) || removed < 0) throw new Error('--added en --removed moeten getallen van 0 of hoger zijn.');
  if (!Array.isArray(member.files)) member.files = [];
  const existing = member.files.find((f) => f.path === clean);
  if (existing) {
    existing.added = Math.round(added);
    existing.removed = Math.round(removed);
  } else {
    member.files.push({ path: clean, added: Math.round(added), removed: Math.round(removed) });
  }
}

function applyWork(state, id, duration) {
  const member = requireMember(state, id);
  const ms = parseDuration(duration);
  member.workedMs = (Number(member.workedMs) || 0) + ms;
}

function serve(file, port, publicDir) {
  const types = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.woff2': 'font/woff2',
  };
  const root = resolve(publicDir);
  createServer((req, res) => {
    const pathname = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname);
    if (pathname === '/api/state') {
      try {
        const text = readFileSync(file, 'utf8');
        JSON.parse(text);
        const etag = `"${createHash('sha1').update(text).digest('hex')}"`;
        if (req.headers['if-none-match'] === etag) {
          res.writeHead(304, { etag, 'cache-control': 'no-store' });
          res.end();
          return;
        }
        res.writeHead(200, { 'content-type': types['.json'], 'cache-control': 'no-store', etag });
        res.end(text);
      } catch {
        res.writeHead(404, { 'content-type': types['.json'], 'cache-control': 'no-store' });
        res.end('{"error":"Geen state"}');
      }
      return;
    }
    const target = resolve(root, `.${pathname === '/' ? '/index.html' : pathname}`);
    if (!target.startsWith(root) || !existsSync(target) || !types[extname(target)]) {
      res.writeHead(404);
      res.end('Niet gevonden');
      return;
    }
    res.writeHead(200, { 'content-type': types[extname(target)], 'cache-control': 'no-store' });
    res.end(readFileSync(target));
  }).listen(port, '127.0.0.1', () => console.log(`Swarm view lokaal: http://127.0.0.1:${port}/`));
}

const [command, ...rest] = process.argv.slice(2);
const positional = [];
const opts = {};
for (let i = 0; i < rest.length; i++) {
  if (rest[i].startsWith('--')) {
    const k = rest[i].slice(2);
    opts[k] = rest[i + 1] !== undefined && !rest[i + 1].startsWith('--') ? rest[++i] : true;
  } else {
    positional.push(rest[i]);
  }
}

try {
  if (command === 'push') {
    if (!positional[0]) fail('Gebruik: push <state.json>');
    await mutate(positional[0], () => {});
  } else if (command === 'agent') {
    const [file, id] = positional;
    if (!file || !id) fail('Gebruik: agent <state.json> <member-id> [--name "Naam"] [--role "Rol"] [--status working|idle|done] [--doing "tekst"] [--thread <thread-id>]');
    if (typeof opts.status === 'string' && !MEMBER_STATES.includes(opts.status)) fail('--status moet working, idle of done zijn.');
    await mutate(file, (state) => applyAgent(state, id, opts));
  } else if (command === 'message') {
    const [file, id, text] = positional;
    if (!file || !id || !text) fail('Gebruik: message <state.json> <member-id> "tekst" [--mentions "@a,@b"] [--at <iso-time>]');
    await mutate(file, (state) => applyMessage(state, id, text, opts));
  } else if (command === 'file') {
    const [file, id, path] = positional;
    if (!file || !id || !path) fail('Gebruik: file <state.json> <member-id> <pad> [--added N] [--removed N]');
    await mutate(file, (state) => applyFile(state, id, path, opts));
  } else if (command === 'work') {
    const [file, id, duration] = positional;
    if (!file || !id || !duration) fail('Gebruik: work <state.json> <member-id> <duur, bijvoorbeeld 17m of 1h5m>');
    await mutate(file, (state) => applyWork(state, id, duration));
  } else if (command === 'task') {
    const [file, id, status] = positional;
    if (!file || !id || !TASK_STATES.includes(status)) fail('Gebruik: task <state.json> <task-id> <open|running|done|blocked> [--owner id] [--note "tekst"]');
    await mutate(file, (state) => applyTask(state, id, status, opts));
  } else if (command === 'decide') {
    const [file, text] = positional;
    if (!file || !text) fail('Gebruik: decide <state.json> "tekst" [--by orchestrator]');
    await mutate(file, (state) => {
      const at = typeof opts.at === 'string' && !Number.isNaN(new Date(opts.at).getTime()) ? new Date(opts.at).toISOString() : new Date().toISOString();
      state.decisions.push({ at, by: typeof opts.by === 'string' ? opts.by : 'orchestrator', text });
    });
  } else if (command === 'status') {
    const [file, status] = positional;
    if (!file || !SWARM_STATES.includes(status)) fail('Gebruik: status <state.json> <live|done>');
    await mutate(file, (state) => {
      state.status = status;
    });
  } else if (command === 'serve') {
    if (!positional[0]) fail('Gebruik: serve <state.json> [--port 4173] [--public <dir>]');
    serve(
      positional[0],
      Number(opts.port || process.env.SWARM_VIEW_PORT || 4173),
      typeof opts.public === 'string' ? opts.public : fileURLToPath(new URL('../public/', import.meta.url)),
    );
  } else {
    console.log('Gebruik: node swarm-view.mjs agent <state.json> <member-id> [--name --role --status --doing --thread --model --handle] | message <state.json> <member-id> "tekst" [--mentions] | file <state.json> <member-id> <pad> [--added --removed] | work <state.json> <member-id> <duur> | task <state.json> <id> <status> [--owner --note] | decide <state.json> "tekst" [--by] | status <state.json> <live|done> | push <state.json> | serve <state.json> [--port 4173]');
  }
} catch (error) {
  fail(error.message);
}
