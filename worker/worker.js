// Swarm view Worker: private dashboard, per-device access, share cards and R2 state.
// The dashboard and /api/state require a paired device. Only explicitly shared
// cards are public under /share/<id>. Bridge devices publish with their own key.
const LEGACY_KEY = 'state.json';
const DEVICE_PREFIX = 'devices/';
const AUTH_DEVICES_KEY = 'auth/devices.json';
const AUTH_PAIRING_KEY = 'auth/pairing.json';
const SHARE_PREFIX = 'shares/';
const EVENT_PREFIX = 'events/';
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const LIVE_STALE_MS = 30 * 60 * 1000;
const MAX_LOG_EVENTS = 6000;
const MAX_BATCH_EVENTS = 4000;
const LIVE_TTL_MS = 120000;
const DONE_TTL_MS = 600000;
const MAX_DECISIONS = 40;
const PAIR_TTL_MS = 10 * 60 * 1000;
const SESSION_COOKIE = 'swarm_session';
const SESSION_MAX_AGE = 31536000;
const MAX_PNG_BYTES = 3 * 1024 * 1024;
const MAX_SHARE_AGENTS = 40;
const PAIR_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const USAGE_FIELDS = ['inputTokens', 'outputTokens', 'cachedInputTokens', 'reasoningOutputTokens', 'totalTokens', 'costUsd'];
const authAttempts = new Map();

const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  });

const html = (body, status = 200, headers = {}) =>
  new Response(body, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...headers },
  });

const redirect = (location, status = 302) =>
  new Response(null, { status, headers: { location, 'cache-control': 'no-store' } });

const validState = (state) =>
  !!state && typeof state === 'object' && !Array.isArray(state) && typeof state.title === 'string' && Array.isArray(state.tasks);

const validDeviceId = (value) => typeof value === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(value);
const validShareId = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(value);
const validRunKey = (value) => typeof value === 'string' && /^\d{10,16}-[A-Za-z0-9_-]{1,80}$/.test(value);

const strip = (value) => (value || '').trim().replace(/^W\//, '');

const shortText = (value, limit) => {
  const text = String(value || '');
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
};

const escapeHtml = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const formatNumber = (value) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return '';
  return String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
};

async function etagFor(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  const hex = Array.from(new Uint8Array(digest).slice(0, 16))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
  return `"${hex}"`;
}

function deviceKey(device) {
  return `${DEVICE_PREFIX}${device}.json`;
}

const hasSubagents = (state) =>
  Array.isArray(state.members) && state.members.some((member) => member && /subagent/i.test(String(member.role || '')));

const withDeviceLabel = (value, label) => {
  const text = String(value || '').trim();
  if (!text) return label;
  return text.endsWith(` · ${label}`) ? text : `${text} · ${label}`;
};

/* ---------- Auth helpers ---------- */

function bytesToB64url(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlToBytes(text) {
  let value = String(text || '').replace(/-/g, '+').replace(/_/g, '/');
  const pad = value.length % 4 ? '='.repeat(4 - (value.length % 4)) : '';
  const binary = atob(value + pad);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function randomToken(prefix = 'sv1_') {
  return prefix + bytesToB64url(crypto.getRandomValues(new Uint8Array(32)));
}

function randomShareId() {
  return bytesToB64url(crypto.getRandomValues(new Uint8Array(16)));
}

function randomPairCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  let code = '';
  for (const byte of bytes) code += PAIR_ALPHABET[byte % PAIR_ALPHABET.length];
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

function normalizePairCode(value) {
  return String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(text)));
  return Array.from(new Uint8Array(digest)).map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function timingSafeEqual(a, b) {
  const left = String(a || '');
  const right = String(b || '');
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i++) diff |= left.charCodeAt(i) ^ right.charCodeAt(i);
  return diff === 0;
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (key) out[key] = decodeURIComponent(value);
  }
  return out;
}

function getCookie(request, name) {
  return parseCookies(request.headers.get('cookie'))[name] || '';
}

function bearerToken(request) {
  const header = request.headers.get('authorization') || '';
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : '';
}

function headerToken(request) {
  return (request.headers.get('x-swarm-key') || bearerToken(request) || '').trim();
}

function isAdminToken(token, env) {
  return !!env.SWARM_KEY && timingSafeEqual(String(token || ''), String(env.SWARM_KEY));
}

function sessionCookie(token, url) {
  const secure = url.protocol === 'https:' ? '; Secure' : '';
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_MAX_AGE}${secure}`;
}

function clearSessionCookie(url) {
  const secure = url.protocol === 'https:' ? '; Secure' : '';
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`;
}

function publicOrigin(request, url) {
  const host = (request.headers.get('x-forwarded-host') || '').split(',')[0].trim();
  const proto = (request.headers.get('x-forwarded-proto') || '').split(',')[0].trim().toLowerCase();
  if (host && /^[a-z0-9.-]+(?::\d+)?$/i.test(host)) {
    return `${proto === 'http' ? 'http' : 'https'}://${host}`;
  }
  return url.origin;
}

function sameOrigin(request) {
  const origin = request.headers.get('origin');
  if (!origin) return true;
  try {
    return new URL(origin).origin === publicOrigin(request, new URL(request.url));
  } catch {
    return false;
  }
}

function checkRate(request, bucket, limit = 30, windowMs = 600000) {
  const ip = request.headers.get('cf-connecting-ip') || request.headers.get('x-forwarded-for') || 'local';
  const key = `${bucket}:${ip}`;
  const now = Date.now();
  const list = (authAttempts.get(key) || []).filter((time) => now - time < windowMs);
  if (list.length >= limit) return true;
  list.push(now);
  authAttempts.set(key, list);
  if (authAttempts.size > 1000) authAttempts.clear();
  return false;
}

async function readJsonFile(env, key, fallback) {
  const object = await env.FILES.get(key);
  if (!object) return fallback;
  try {
    return JSON.parse(await object.text());
  } catch {
    return fallback;
  }
}

async function writeJsonFile(env, key, value) {
  await env.FILES.put(key, JSON.stringify(value), {
    httpMetadata: { contentType: 'application/json; charset=utf-8' },
  });
}

async function loadDevices(env) {
  const data = await readJsonFile(env, AUTH_DEVICES_KEY, []);
  if (!Array.isArray(data)) return [];
  return data.filter((device) => device && validDeviceId(device.id) && typeof device.keyHash === 'string');
}

async function saveDevices(env, devices) {
  await writeJsonFile(env, AUTH_DEVICES_KEY, devices);
}

async function loadPairing(env) {
  const data = await readJsonFile(env, AUTH_PAIRING_KEY, []);
  if (!Array.isArray(data)) return [];
  const cutoff = Date.now() - 60 * 60 * 1000;
  return data.filter((entry) => entry && typeof entry.codeHash === 'string' && Number(entry.expiresAt) > cutoff);
}

async function savePairing(env, pairing) {
  await writeJsonFile(env, AUTH_PAIRING_KEY, pairing);
}

function publicDevice(device) {
  return {
    id: device.id,
    name: device.name || device.id,
    kind: device.kind || 'device',
    createdAt: device.createdAt || '',
    lastSeenAt: device.lastSeenAt || '',
  };
}

async function findDeviceByToken(env, token) {
  if (!token) return null;
  const hash = await sha256Hex(token);
  const devices = await loadDevices(env);
  return devices.find((device) => timingSafeEqual(device.keyHash, hash)) || null;
}

async function authDevice(request, env) {
  const token = getCookie(request, SESSION_COOKIE) || headerToken(request);
  if (!token) return null;
  return findDeviceByToken(env, token);
}

async function authBridge(request, env) {
  const token = headerToken(request);
  if (!token) return { error: json({ error: 'Niet ingelogd.' }, 401) };
  const headerDevice = (request.headers.get('x-swarm-device') || '').trim();
  if (isAdminToken(token, env)) {
    if (headerDevice && !validDeviceId(headerDevice)) return { error: json({ error: 'Ongeldig apparaat-id.' }, 400) };
    return { admin: true, device: headerDevice || '' };
  }
  const device = await findDeviceByToken(env, token);
  if (!device) return { error: json({ error: 'Ongeldige sleutel.' }, 401) };
  if (headerDevice && headerDevice !== device.id) {
    return { error: json({ error: 'Sleutel hoort niet bij dit apparaat.' }, 403) };
  }
  return { admin: false, device: device.id, record: device };
}

/* ---------- Usage and run summaries ---------- */

function normalizeUsage(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const out = {};
  let any = false;
  for (const field of USAGE_FIELDS) {
    const number = Number(value[field]);
    if (Number.isFinite(number) && number >= 0) {
      out[field] = Math.round(number * 100) / 100;
      any = true;
    }
  }
  return any ? out : null;
}

function mergeUsage(list) {
  const valid = list.map(normalizeUsage).filter(Boolean);
  if (!valid.length) return null;
  const out = {};
  for (const field of USAGE_FIELDS) {
    const values = valid.map((usage) => usage[field]).filter((value) => Number.isFinite(value));
    if (values.length) out[field] = values.reduce((sum, value) => sum + value, 0);
  }
  return Object.keys(out).length ? out : null;
}

function normalizeRun(run, fallbackId, label) {
  if (!run || typeof run !== 'object') return null;
  const agents = Array.isArray(run.agents)
    ? run.agents
        .filter((agent) => agent && typeof agent === 'object')
        .map((agent) => ({
          id: String(agent.id || ''),
          name: String(agent.name || agent.id || 'Agent'),
          role: withDeviceLabel(agent.role || '', label),
          status: String(agent.status || ''),
          orchestrator: !!agent.orchestrator || /orchestrator/i.test(String(agent.role || '')),
        }))
    : [];
  return {
    id: String(run.id || run.runId || fallbackId || 'run'),
    title: String(run.title || 'Swarm'),
    shortTitle: String(run.shortTitle || ''),
    status: run.status === 'done' ? 'done' : 'live',
    startedAt: String(run.startedAt || ''),
    finishedAt: run.finishedAt ? String(run.finishedAt) : null,
    usage: normalizeUsage(run.usage || run.tokens),
    agents,
  };
}

function synthesizeRun(state, fallbackId, label) {
  const members = Array.isArray(state.members) ? state.members : [];
  return normalizeRun(
    {
      id: state.runId || fallbackId,
      title: state.title || 'Swarm',
      shortTitle: state.shortTitle || '',
      status: state.status === 'done' ? 'done' : 'live',
      startedAt: state.startedAt || '',
      finishedAt: state.finishedAt || null,
      usage: state.usage || state.tokens || null,
      agents: members.map((member) => ({
        id: member.id,
        name: member.name || member.id,
        role: member.role || '',
        status: member.status || '',
        orchestrator: /orchestrator/i.test(String(member.role || '')),
      })),
    },
    fallbackId,
    label,
  );
}

/* ---------- State merge ---------- */

function labelSingleSource(source) {
  const state = source.state;
  const label = source.label || source.id;
  const labelList = (list, field) =>
    Array.isArray(list)
      ? list.map((item) => (item && typeof item === 'object' ? { ...item, [field]: withDeviceLabel(item[field], label) } : item))
      : list;
  const runs = (Array.isArray(state.runs) && state.runs.length ? state.runs : [synthesizeRun(state, source.id, label)])
    .map((run) => normalizeRun(run, source.id, label))
    .filter(Boolean);
  const result = {
    ...state,
    members: labelList(state.members, 'role'),
    decisions: labelList(state.decisions, 'by'),
    usage: normalizeUsage(state.usage || state.tokens),
    runs,
  };
  if (runs.length === 1) {
    result.runId = result.runId || runs[0].id;
    result.shortTitle = result.shortTitle || runs[0].shortTitle;
  }
  return result;
}

async function readDeviceSources(env) {
  const keys = [];
  let cursor;
  do {
    const listed = await env.FILES.list({ prefix: DEVICE_PREFIX, limit: 1000, ...(cursor ? { cursor } : {}) });
    for (const item of listed.objects || []) keys.push(item.key);
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);

  const sources = [];
  for (const key of keys) {
    const object = await env.FILES.get(key);
    if (!object) continue;
    let parsed;
    try {
      parsed = JSON.parse(await object.text());
    } catch {
      continue;
    }
    const fallbackId = key.slice(DEVICE_PREFIX.length).replace(/\.json$/, '');
    if (parsed && typeof parsed === 'object' && validState(parsed.state)) {
      const id = validDeviceId(parsed.device) ? parsed.device : fallbackId;
      if (!validDeviceId(id)) continue;
      sources.push({
        id,
        label: id,
        receivedAt: Number(parsed.receivedAt) || 0,
        state: parsed.state,
      });
    } else if (validState(parsed) && validDeviceId(fallbackId)) {
      // Tolerate a direct state object stored under devices/<id>.json.
      sources.push({
        id: fallbackId,
        label: fallbackId,
        receivedAt: Date.parse(parsed.updatedAt) || 0,
        state: parsed,
      });
    }
  }
  return sources;
}

function mergeStates(sources) {
  const ordered = [...sources].sort((a, b) => {
    const liveA = a.state.status === 'done' ? 1 : 0;
    const liveB = b.state.status === 'done' ? 1 : 0;
    if (liveA !== liveB) return liveA - liveB;
    return String(a.id).localeCompare(String(b.id));
  });

  const threads = [];
  const tasks = [];
  const members = [];
  const decisions = [];
  const runs = [];
  let sessionCount = 0;

  for (const source of ordered) {
    const state = source.state;
    const label = source.label || source.id;
    const prefix = `${source.id}~`;
    const sourceMembers = Array.isArray(state.members) ? state.members : [];
    const sourceThreads = Array.isArray(state.threads) ? state.threads : [];
    const sourceTasks = Array.isArray(state.tasks) ? state.tasks : [];
    const sourceDecisions = Array.isArray(state.decisions) ? state.decisions : [];

    const orchestrators = sourceMembers.filter((member) => /orchestrator/i.test((member && member.role) || '')).length;
    sessionCount += Math.max(1, orchestrators);

    for (const member of sourceMembers) {
      if (!member || !member.id) continue;
      const copy = { ...member, id: `${prefix}${member.id}` };
      copy.role = withDeviceLabel(member.role, label);
      members.push(copy);
    }
    for (const thread of sourceThreads) {
      if (!thread || !thread.id) continue;
      threads.push({
        ...thread,
        id: `${prefix}${thread.id}`,
        name: `${label} · ${thread.name || thread.id}`,
        agents: Array.isArray(thread.agents) ? thread.agents.map((id) => `${prefix}${id}`) : [],
      });
    }
    for (const task of sourceTasks) {
      if (!task || !task.id) continue;
      tasks.push({
        ...task,
        id: `${prefix}${task.id}`,
        thread: task.thread ? `${prefix}${task.thread}` : task.thread,
        owner: task.owner ? `${prefix}${task.owner}` : task.owner,
      });
    }
    for (const decision of sourceDecisions) {
      if (!decision) continue;
      decisions.push({
        ...decision,
        by: withDeviceLabel(decision.by, label),
      });
    }
    const sourceRuns = (Array.isArray(state.runs) && state.runs.length ? state.runs : [synthesizeRun(state, source.id, label)])
      .map((run) => normalizeRun(run, source.id, label))
      .filter(Boolean);
    for (const run of sourceRuns) {
      runs.push({ ...run, id: `${prefix}${run.id}` });
    }
  }

  decisions.sort((a, b) => (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0));
  if (decisions.length > MAX_DECISIONS) decisions.splice(0, decisions.length - MAX_DECISIONS);

  const liveAny = ordered.some((source) => source.state.status !== 'done');
  const total = Math.max(1, sessionCount);
  const title = liveAny ? `Freebuff live: ${total} sessie${total === 1 ? '' : 's'}` : `Freebuff: ${total} sessie${total === 1 ? '' : 's'}`;
  const goal = shortText(
    ordered.map((source) => {
      const name = source.label || source.id;
      const status = source.state.status === 'done' ? 'klaar' : 'bezig';
      return `${name}: ${shortText(source.state.title || 'Sessie', 60)} (${status})`;
    }).join(' · '),
    420,
  );

  const starts = ordered.map((source) => Date.parse(source.state.startedAt)).filter(Number.isFinite);
  const updates = ordered.map((source) => Date.parse(source.state.updatedAt)).filter(Number.isFinite);
  const nowIso = new Date().toISOString();
  const usage = mergeUsage(ordered.map((source) => source.state.usage || source.state.tokens));
  const result = {
    schema: 1,
    title,
    goal,
    status: liveAny ? 'live' : 'done',
    startedAt: starts.length ? new Date(Math.min(...starts)).toISOString() : nowIso,
    updatedAt: updates.length ? new Date(Math.max(...updates)).toISOString() : nowIso,
    threads,
    tasks,
    members,
    decisions,
    usage,
    runs,
    sources: ordered.map((source) => ({
      id: source.id,
      status: source.state.status,
      updatedAt: source.state.updatedAt || '',
    })),
  };
  if (runs.length === 1) {
    result.runId = runs[0].id;
    result.shortTitle = runs[0].shortTitle;
  }
  return result;
}

async function handleGet(request, env) {
  const devices = (await readDeviceSources(env)).filter((source) => hasSubagents(source.state));

  if (!devices.length) {
    const object = await env.FILES.get(LEGACY_KEY);
    if (!object) return json({ error: 'Geen swarm-state gepubliceerd.' }, 404);
    const etag = `"${object.etag}"`;
    if (strip(request.headers.get('if-none-match')) === strip(etag)) {
      return new Response(null, { status: 304, headers: { etag, 'cache-control': 'no-store' } });
    }
    return new Response(object.body, {
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', etag },
    });
  }

  const now = Date.now();
  const fresh = devices.filter((source) => {
    const age = now - source.receivedAt;
    if (source.state.status === 'done') return age <= DONE_TTL_MS;
    return age <= LIVE_TTL_MS;
  });

  let sources = fresh;
  if (!sources.length) {
    const latestDone = devices
      .filter((source) => source.state.status === 'done')
      .sort((a, b) => b.receivedAt - a.receivedAt)[0];
    if (!latestDone) return json({ error: 'Geen actieve swarm-state.' }, 404);
    sources = [latestDone];
  }

  const state = sources.length === 1 ? labelSingleSource(sources[0]) : mergeStates(sources);
  const text = JSON.stringify(state);
  const etag = await etagFor(text);
  if (strip(request.headers.get('if-none-match')) === strip(etag)) {
    return new Response(null, { status: 304, headers: { etag, 'cache-control': 'no-store' } });
  }
  return new Response(text, {
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', etag },
  });
}

async function handleState(request, env) {
  if (request.method === 'GET') {
    const device = await authDevice(request, env);
    const token = headerToken(request);
    if (!device && !isAdminToken(token, env)) return json({ error: 'Niet ingelogd.' }, 401);
    return handleGet(request, env);
  }

  if (request.method === 'POST' || request.method === 'DELETE') {
    if (!sameOrigin(request)) return json({ error: 'Ongeldige oorsprong.' }, 403);
    const auth = await authBridge(request, env);
    if (auth.error) return auth.error;

    if (request.method === 'POST') {
      const text = await request.text();
      if (text.length > 500000) return json({ error: 'State is te groot.' }, 413);
      let state;
      try {
        state = JSON.parse(text);
      } catch {
        return json({ error: 'Ongeldige JSON.' }, 400);
      }
      if (!validState(state)) return json({ error: 'State mist title of tasks.' }, 400);

      const device = auth.device || '';
      if (device) {
        if (!validDeviceId(device)) return json({ error: 'Ongeldig apparaat-id.' }, 400);
        const record = JSON.stringify({ version: 1, device, receivedAt: Date.now(), state });
        await env.FILES.put(deviceKey(device), record, {
          httpMetadata: { contentType: 'application/json; charset=utf-8' },
        });
        return json({ ok: true, device });
      }

      await env.FILES.put(LEGACY_KEY, text, { httpMetadata: { contentType: 'application/json; charset=utf-8' } });
      return json({ ok: true });
    }

    const device = auth.device || '';
    if (device && !validDeviceId(device)) return json({ error: 'Ongeldig apparaat-id.' }, 400);
    const target = device ? deviceKey(device) : LEGACY_KEY;
    await env.FILES.delete(target);
    return json({ ok: true, deleted: target });
  }

  return json({ error: 'Methode niet toegestaan.' }, 405, { allow: 'GET, POST, DELETE' });
}

/* ---------- Event log and 7-day replay ---------- */

const EVENT_TYPES = ['start', 'turn', 'spawn', 'error', 'block', 'queue', 'end'];
let lastEventPurge = 0;

const eventSlug = (runId) =>
  String(runId || '').replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'run';

const eventRunKey = (runId, startedAt) => `${Math.max(0, Math.floor(Number(startedAt) || 0))}-${eventSlug(runId)}`;

function cleanEvent(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const type = String(raw.type || '');
  if (!EVENT_TYPES.includes(type)) return null;
  const t = Number(raw.t);
  if (!Number.isFinite(t) || t <= 0) return null;
  const id = shortText(String(raw.id || `${type}:${Math.round(t)}`), 64);
  const out = { id, t: Math.round(t), type };
  const text = (field, limit) => shortText(String(raw[field] ?? '').trim(), limit);
  if (type === 'start') {
    out.title = text('title', 120) || 'Swarm';
    if (raw.shortTitle) out.shortTitle = text('shortTitle', 60);
    if (raw.runId) out.runId = text('runId', 120);
    if (raw.prompt) out.prompt = text('prompt', 300);
    if (raw.device) out.device = text('device', 64);
    if (raw.model) out.model = text('model', 80);
  } else if (type === 'turn') {
    const n = Number(raw.n);
    if (!Number.isFinite(n) || n <= 0) return null;
    out.n = Math.round(n);
    out.text = text('text', 240);
    const tools = Number(raw.tools);
    if (Number.isFinite(tools) && tools > 0) out.tools = Math.round(tools);
  } else if (type === 'spawn') {
    out.agent = text('agent', 80) || text('name', 80) || 'agent';
    out.name = text('name', 80) || out.agent;
    if (raw.role) out.role = text('role', 80);
    const wave = Number(raw.wave);
    if (Number.isFinite(wave) && wave > 0) out.wave = Math.round(wave);
    const turn = Number(raw.turn);
    if (Number.isFinite(turn) && turn > 0) out.turn = Math.round(turn);
    const dur = Number(raw.dur);
    if (Number.isFinite(dur) && dur > 0) out.dur = Math.round(dur);
    if (raw.status) out.status = text('status', 24);
  } else if (type === 'error' || type === 'block' || type === 'queue') {
    out.text = text('text', 240);
    if (raw.agent) out.agent = text('agent', 80);
  } else if (type === 'end') {
    const status = String(raw.status || 'done').toLowerCase();
    out.status = ['done', 'failed', 'cancelled', 'blocked', 'stopped'].includes(status) ? status : 'done';
    const tokens = Number(raw.tokens);
    if (Number.isFinite(tokens) && tokens > 0) out.tokens = Math.round(tokens);
    const agents = Number(raw.agents);
    if (Number.isFinite(agents) && agents > 0) out.agents = Math.round(agents);
  }
  return out;
}

function parseEventLog(text) {
  const events = [];
  for (const line of String(text || '').split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      const clean = cleanEvent(parsed);
      if (clean) events.push(clean);
    } catch {
      // Skip a damaged line; the rest of the log stays readable.
    }
  }
  return events;
}

function serializeEventLog(events) {
  return events.map((event) => JSON.stringify(event)).join('\n') + '\n';
}

async function canReadReplays(request, env) {
  const device = await authDevice(request, env);
  if (device) return true;
  return isAdminToken(headerToken(request), env);
}

async function purgeOldEvents(env, now, force = false) {
  if (!force && now - lastEventPurge < 10 * 60 * 1000) return 0;
  lastEventPurge = now;
  const cutoff = now - RETENTION_MS;
  let removed = 0;
  let cursor;
  do {
    const listed = await env.FILES.list({ prefix: EVENT_PREFIX, limit: 1000, ...(cursor ? { cursor } : {}) });
    for (const item of listed.objects || []) {
      const file = String(item.key || '').split('/').pop() || '';
      const started = Number(file.replace(/\.jsonl$/, '').split('-')[0]);
      if (Number.isFinite(started) && started > 0 && started < cutoff) {
        await env.FILES.delete(item.key);
        removed += 1;
      }
    }
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);
  return removed;
}

function summarizeEvents(events, device, runKey, now) {
  const start = events.find((event) => event.type === 'start') || null;
  const end = [...events].reverse().find((event) => event.type === 'end') || null;
  const startedAtMs = (start && Number(start.t)) || Number(String(runKey || '').split('-')[0]) || 0;
  let lastT = startedAtMs;
  let turns = 0;
  let errors = 0;
  let blocks = 0;
  let queues = 0;
  let waves = 0;
  const agents = [];
  const seenAgents = new Set();
  for (const event of events) {
    if (event.t > lastT) lastT = event.t;
    if (event.type === 'turn') turns += 1;
    else if (event.type === 'error') errors += 1;
    else if (event.type === 'block') blocks += 1;
    else if (event.type === 'queue') queues += 1;
    else if (event.type === 'spawn') {
      const key = event.agent || event.name;
      if (!seenAgents.has(key)) {
        seenAgents.add(key);
        agents.push({
          id: key,
          name: event.name || key,
          role: event.role || '',
          wave: event.wave || 0,
          turn: event.turn || 0,
          dur: event.dur || 0,
          status: event.status || '',
        });
      }
      if (event.wave > waves) waves = event.wave;
    }
  }
  const endedAtMs = end ? end.t : lastT;
  const status = end
    ? (end.status === 'done' ? 'done' : end.status)
    : (now - lastT <= LIVE_STALE_MS ? 'live' : 'stopped');
  const durationMs = Math.max(0, endedAtMs - startedAtMs);
  return {
    id: `${device}/${runKey}`,
    device,
    runKey,
    runId: (start && start.runId) || '',
    title: (start && start.title) || 'Swarm',
    shortTitle: (start && start.shortTitle) || '',
    prompt: (start && start.prompt) || '',
    model: (start && start.model) || '',
    status,
    startedAtMs,
    endedAtMs,
    durationMs,
    turns,
    waves,
    errors,
    blocks,
    queues,
    tokens: (end && end.tokens) || 0,
    agents,
    agentCount: agents.length,
    eventCount: events.length,
  };
}

async function handleEventsApi(request, env, url) {
  if (url.pathname !== '/api/events') return json({ error: 'Niet gevonden.' }, 404);
  if (request.method !== 'POST') return json({ error: 'Methode niet toegestaan.' }, 405, { allow: 'POST' });
  if (!sameOrigin(request)) return json({ error: 'Ongeldige oorsprong.' }, 403);
  const auth = await authBridge(request, env);
  if (auth.error) return auth.error;
  if (!auth.device) return json({ error: 'Apparaat-id nodig voor de eventlog.' }, 400);
  const device = auth.device;
  if (!validDeviceId(device)) return json({ error: 'Ongeldig apparaat-id.' }, 400);
  const text = await request.text();
  if (text.length > 900000) return json({ error: 'Eventbatch is te groot.' }, 413);
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return json({ error: 'Ongeldige JSON.' }, 400);
  }
  const runId = shortText(String((body && body.runId) || '').trim(), 120);
  if (!runId) return json({ error: 'runId ontbreekt.' }, 400);
  const incoming = Array.isArray(body && body.events) ? body.events.slice(0, MAX_BATCH_EVENTS) : [];
  const cleaned = incoming.map(cleanEvent).filter(Boolean);
  if (!cleaned.length) return json({ ok: true, appended: 0, total: 0 });
  const startedAt = Number(body && body.startedAt) || Math.min(...cleaned.map((event) => event.t));
  const runKey = eventRunKey(runId, startedAt);
  const key = `${EVENT_PREFIX}${device}/${runKey}.jsonl`;
  const existingObject = await env.FILES.get(key);
  const existing = parseEventLog(existingObject ? await existingObject.text() : '');
  const seen = new Set(existing.map((event) => event.id));
  let appended = 0;
  for (const event of cleaned) {
    if (seen.has(event.id)) continue;
    seen.add(event.id);
    existing.push(event);
    appended += 1;
  }
  if (appended) {
    existing.sort((a, b) => (a.t - b.t) || (EVENT_TYPES.indexOf(a.type) - EVENT_TYPES.indexOf(b.type)));
    if (existing.length > MAX_LOG_EVENTS) {
      const head = existing.filter((event) => event.type === 'start').slice(0, 1);
      const tail = existing.slice(-(MAX_LOG_EVENTS - head.length));
      existing.splice(0, existing.length, ...head, ...tail);
    }
    await env.FILES.put(key, serializeEventLog(existing), {
      httpMetadata: { contentType: 'application/x-ndjson; charset=utf-8' },
    });
  }
  if (Date.now() - lastEventPurge >= 10 * 60 * 1000) await purgeOldEvents(env, Date.now());
  return json({ ok: true, appended, total: existing.length, id: `${device}/${runKey}` });
}

async function handleReplaysApi(request, env, url) {
  if (request.method !== 'GET') return json({ error: 'Methode niet toegestaan.' }, 405, { allow: 'GET' });
  if (!(await canReadReplays(request, env))) return json({ error: 'Niet ingelogd.' }, 401);
  const now = Date.now();
  if (url.pathname === '/api/replays') {
    const replays = [];
    const activeKeys = [];
    let cursor;
    do {
      const listed = await env.FILES.list({ prefix: EVENT_PREFIX, limit: 1000, ...(cursor ? { cursor } : {}) });
      for (const item of listed.objects || []) {
        const key = String(item.key || '');
        if (!key.endsWith('.jsonl')) continue;
        const rest = key.slice(EVENT_PREFIX.length);
        const slash = rest.indexOf('/');
        if (slash <= 0) continue;
        const device = rest.slice(0, slash);
        const runKey = rest.slice(slash + 1).replace(/\.jsonl$/, '');
        if (!validDeviceId(device) || !validRunKey(runKey)) continue;
        const started = Number(runKey.split('-')[0]);
        if (started < now - RETENTION_MS) {
          await env.FILES.delete(key);
          continue;
        }
        activeKeys.push({ key, device, runKey });
      }
      cursor = listed.truncated ? listed.cursor : undefined;
    } while (cursor);
    const chunkSize = 16;
    for (let i = 0; i < activeKeys.length; i += chunkSize) {
      const chunk = activeKeys.slice(i, i + chunkSize);
      const loaded = await Promise.all(chunk.map(async ({ key, device, runKey }) => {
        const object = await env.FILES.get(key);
        if (!object) return null;
        const events = parseEventLog(await object.text());
        if (!events.length) return null;
        return summarizeEvents(events, device, runKey, now);
      }));
      for (const summary of loaded) if (summary) replays.push(summary);
    }
    replays.sort((a, b) => b.startedAtMs - a.startedAtMs);
    return json({ replays, retentionDays: 7, now });
  }
  const rest = url.pathname.slice('/api/replay/'.length).replace(/\/$/, '');
  const parts = rest.split('/');
  if (parts.length !== 2) return json({ error: 'Niet gevonden.' }, 404);
  let device;
  let runKey;
  try {
    device = decodeURIComponent(parts[0]);
    runKey = decodeURIComponent(parts[1]);
  } catch {
    return json({ error: 'Ongeldige replay-id.' }, 400);
  }
  if (!validDeviceId(device) || !validRunKey(runKey)) return json({ error: 'Ongeldige replay-id.' }, 400);
  const started = Number(runKey.split('-')[0]);
  if (started < now - RETENTION_MS) {
    await env.FILES.delete(`${EVENT_PREFIX}${device}/${runKey}.jsonl`);
    return json({ error: 'Deze replay is ouder dan zeven dagen en opgeruimd.' }, 404);
  }
  const object = await env.FILES.get(`${EVENT_PREFIX}${device}/${runKey}.jsonl`);
  if (!object) return json({ error: 'Replay niet gevonden.' }, 404);
  const events = parseEventLog(await object.text());
  if (!events.length) return json({ error: 'Replay is leeg.' }, 404);
  const summary = summarizeEvents(events, device, runKey, now);
  return json({ replay: { ...summary, events } });
}

/* ---------- Auth endpoints ---------- */

async function createPairingCode(env, origin, { deviceId, deviceName, kind, createdBy }) {
  const code = randomPairCode();
  const expiresAt = Date.now() + PAIR_TTL_MS;
  const pairing = await loadPairing(env);
  pairing.push({
    codeHash: await sha256Hex(normalizePairCode(code)),
    deviceId,
    deviceName: deviceName || deviceId,
    kind: kind || 'device',
    createdAt: new Date().toISOString(),
    expiresAt,
    createdBy: createdBy || 'admin',
  });
  await savePairing(env, pairing);
  return {
    code,
    expiresAt: new Date(expiresAt).toISOString(),
    pairUrl: `${origin}/pair?code=${encodeURIComponent(code)}`,
  };
}

function cleanKind(value) {
  const kind = String(value || '').trim().toLowerCase();
  return ['phone', 'laptop', 'pc', 'bridge', 'device'].includes(kind) ? kind : 'device';
}

async function handleAdmin(request, env, url) {
  const token = headerToken(request);
  if (!isAdminToken(token, env)) return json({ error: 'Admin-sleutel nodig.' }, 401);
  const path = url.pathname;
  const method = request.method;

  if (path === '/api/auth/admin/devices' && method === 'GET') {
    const devices = await loadDevices(env);
    return json({ devices: devices.map(publicDevice) });
  }

  if (path === '/api/auth/admin/devices' && method === 'POST') {
    if (!sameOrigin(request)) return json({ error: 'Ongeldige oorsprong.' }, 403);
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: 'Ongeldige JSON.' }, 400);
    }
    const id = String((body && (body.id || body.deviceId)) || '').trim();
    if (!validDeviceId(id)) return json({ error: 'Ongeldig apparaat-id.' }, 400);
    const name = shortText(String((body && body.name) || id).trim(), 80) || id;
    const kind = cleanKind(body && body.kind);
    const rotate = !!(body && body.rotate);
    const devices = await loadDevices(env);
    let device = devices.find((entry) => entry.id === id);
    if (device && !rotate) return json({ error: 'Apparaat bestaat al. Gebruik rotate om de sleutel te vernieuwen.' }, 409);
    const newToken = randomToken();
    if (device) {
      device.keyHash = await sha256Hex(newToken);
      device.name = name;
      device.kind = kind;
      device.updatedAt = new Date().toISOString();
    } else {
      device = {
        id,
        name,
        kind,
        keyHash: await sha256Hex(newToken),
        createdAt: new Date().toISOString(),
        lastSeenAt: '',
      };
      devices.push(device);
    }
    await saveDevices(env, devices);
    return json({ ok: true, device: publicDevice(device), token: newToken });
  }

  if (path === '/api/auth/admin/pair' && method === 'POST') {
    if (!sameOrigin(request)) return json({ error: 'Ongeldige oorsprong.' }, 403);
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: 'Ongeldige JSON.' }, 400);
    }
    const deviceId = String((body && (body.deviceId || body.id)) || '').trim();
    if (!validDeviceId(deviceId)) return json({ error: 'Ongeldig apparaat-id.' }, 400);
    const deviceName = shortText(String((body && body.deviceName) || deviceId).trim(), 80) || deviceId;
    const kind = cleanKind(body && body.kind);
    const result = await createPairingCode(env, publicOrigin(request, url), { deviceId, deviceName, kind, createdBy: 'admin' });
    return json({ ok: true, ...result });
  }

  if (path === '/api/auth/admin/revoke' && method === 'POST') {
    if (!sameOrigin(request)) return json({ error: 'Ongeldige oorsprong.' }, 403);
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: 'Ongeldige JSON.' }, 400);
    }
    const id = String((body && (body.id || body.deviceId)) || '').trim();
    if (!validDeviceId(id)) return json({ error: 'Ongeldig apparaat-id.' }, 400);
    const devices = await loadDevices(env);
    const next = devices.filter((device) => device.id !== id);
    await saveDevices(env, next);
    const pairing = (await loadPairing(env)).filter((entry) => entry.deviceId !== id);
    await savePairing(env, pairing);
    return json({ ok: true, revoked: id });
  }

  return json({ error: 'Niet gevonden.' }, 404);
}

async function handleAuth(request, env, url) {
  const path = url.pathname;
  const method = request.method;

  if (path.startsWith('/api/auth/admin/')) return handleAdmin(request, env, url);

  if (path === '/api/auth/login') {
    if (method !== 'POST') return json({ error: 'Methode niet toegestaan.' }, 405, { allow: 'POST' });
    if (!sameOrigin(request)) return json({ error: 'Ongeldige oorsprong.' }, 403);
    if (checkRate(request, 'login', 30)) return json({ error: 'Te veel pogingen. Probeer het later opnieuw.' }, 429);
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: 'Ongeldige JSON.' }, 400);
    }
    const token = String((body && body.key) || '').trim();
    if (!token) return json({ error: 'Geen sleutel opgegeven.' }, 400);
    const device = await findDeviceByToken(env, token);
    if (!device) return json({ error: 'Ongeldige sleutel.' }, 401);
    device.lastSeenAt = new Date().toISOString();
    const devices = await loadDevices(env);
    const index = devices.findIndex((entry) => entry.id === device.id);
    if (index >= 0) {
      devices[index] = device;
      await saveDevices(env, devices);
    }
    return json({ ok: true, device: publicDevice(device) }, 200, { 'set-cookie': sessionCookie(token, url) });
  }

  if (path === '/api/auth/pair/redeem') {
    if (method !== 'POST') return json({ error: 'Methode niet toegestaan.' }, 405, { allow: 'POST' });
    if (!sameOrigin(request)) return json({ error: 'Ongeldige oorsprong.' }, 403);
    if (checkRate(request, 'redeem', 40)) return json({ error: 'Te veel pogingen. Probeer het later opnieuw.' }, 429);
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: 'Ongeldige JSON.' }, 400);
    }
    const normalized = normalizePairCode(body && body.code);
    if (normalized.length !== 8) return json({ error: 'Ongeldige koppelcode.' }, 400);
    const codeHash = await sha256Hex(normalized);
    const now = Date.now();
    const pairing = await loadPairing(env);
    const record = pairing.find((entry) => entry && entry.codeHash === codeHash && !entry.usedAt && Number(entry.expiresAt) > now);
    if (!record) return json({ error: 'Koppelcode is ongeldig of verlopen.' }, 401);
    record.usedAt = new Date(now).toISOString();
    await savePairing(env, pairing);

    const devices = await loadDevices(env);
    const newToken = randomToken();
    let device = devices.find((entry) => entry.id === record.deviceId);
    if (device) {
      device.keyHash = await sha256Hex(newToken);
      device.name = record.deviceName || device.name;
      device.kind = record.kind || device.kind;
      device.updatedAt = new Date(now).toISOString();
      device.lastSeenAt = new Date(now).toISOString();
    } else {
      device = {
        id: record.deviceId,
        name: record.deviceName || record.deviceId,
        kind: record.kind || 'device',
        keyHash: await sha256Hex(newToken),
        createdAt: new Date(now).toISOString(),
        lastSeenAt: new Date(now).toISOString(),
      };
      devices.push(device);
    }
    await saveDevices(env, devices);
    const wantToken = !!(body && body.returnToken) || request.headers.get('x-swarm-client') === 'bridge';
    const response = { ok: true, device: publicDevice(device) };
    if (wantToken) response.token = newToken;
    return json(response, 200, { 'set-cookie': sessionCookie(newToken, url) });
  }

  if (path === '/api/auth/me') {
    if (method !== 'GET') return json({ error: 'Methode niet toegestaan.' }, 405, { allow: 'GET' });
    const device = await authDevice(request, env);
    if (!device) return json({ error: 'Niet ingelogd.' }, 401);
    return json({ ok: true, device: publicDevice(device) });
  }

  if (path === '/api/auth/logout') {
    if (method !== 'POST') return json({ error: 'Methode niet toegestaan.' }, 405, { allow: 'POST' });
    if (!sameOrigin(request)) return json({ error: 'Ongeldige oorsprong.' }, 403);
    return json({ ok: true }, 200, { 'set-cookie': clearSessionCookie(url) });
  }

  if (path === '/api/auth/pair/start') {
    if (method !== 'POST') return json({ error: 'Methode niet toegestaan.' }, 405, { allow: 'POST' });
    if (!sameOrigin(request)) return json({ error: 'Ongeldige oorsprong.' }, 403);
    const device = await authDevice(request, env);
    if (!device) return json({ error: 'Niet ingelogd.' }, 401);
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: 'Ongeldige JSON.' }, 400);
    }
    const deviceId = String((body && (body.deviceId || body.id)) || '').trim();
    if (!validDeviceId(deviceId)) return json({ error: 'Ongeldig apparaat-id.' }, 400);
    const deviceName = shortText(String((body && body.deviceName) || deviceId).trim(), 80) || deviceId;
    const kind = cleanKind(body && body.kind);
    const result = await createPairingCode(env, publicOrigin(request, url), { deviceId, deviceName, kind, createdBy: device.id });
    return json({ ok: true, ...result });
  }

  if (path === '/api/auth/devices') {
    if (method !== 'GET') return json({ error: 'Methode niet toegestaan.' }, 405, { allow: 'GET' });
    const device = await authDevice(request, env);
    if (!device) return json({ error: 'Niet ingelogd.' }, 401);
    const devices = await loadDevices(env);
    return json({ devices: devices.map(publicDevice), current: device.id });
  }

  return json({ error: 'Niet gevonden.' }, 404);
}

/* ---------- Share cards ---------- */

async function handleShareApi(request, env, url) {
  const device = await authDevice(request, env);
  if (!device) return json({ error: 'Niet ingelogd.' }, 401);
  const path = url.pathname;
  const origin = publicOrigin(request, url);

  if (path === '/api/shares' && request.method === 'GET') {
    const listed = await env.FILES.list({ prefix: SHARE_PREFIX, limit: 1000 });
    const shares = [];
    for (const item of listed.objects || []) {
      if (!item.key.endsWith('.json')) continue;
      const object = await env.FILES.get(item.key);
      if (!object) continue;
      try {
        const meta = JSON.parse(await object.text());
        if (meta && validShareId(meta.id)) {
          shares.push({
            id: meta.id,
            title: meta.title || '',
            shortTitle: meta.shortTitle || '',
            runId: meta.runId || '',
            status: meta.status || 'done',
            createdAt: meta.createdAt || '',
            url: `${origin}/share/${meta.id}`,
            pngUrl: `${origin}/share/${meta.id}.png`,
          });
        }
      } catch {
        // Ignore broken share metadata.
      }
    }
    shares.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    return json({ shares });
  }

  if (path === '/api/share' && request.method === 'POST') {
    if (!sameOrigin(request)) return json({ error: 'Ongeldige oorsprong.' }, 403);
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: 'Ongeldige JSON.' }, 400);
    }
    const pngBase64 = String((body && body.pngBase64) || '').replace(/^data:image\/png;base64,/, '');
    let pngBytes;
    try {
      const binary = atob(pngBase64);
      pngBytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) pngBytes[i] = binary.charCodeAt(i);
    } catch {
      return json({ error: 'Ongeldige PNG.' }, 400);
    }
    if (pngBytes.length < 8 || pngBytes.length > MAX_PNG_BYTES) return json({ error: 'PNG is te groot of leeg.' }, 413);
    if (!(pngBytes[0] === 0x89 && pngBytes[1] === 0x50 && pngBytes[2] === 0x4e && pngBytes[3] === 0x47)) {
      return json({ error: 'Bestand is geen PNG.' }, 400);
    }
    const title = shortText(String((body && body.title) || '').trim(), 120);
    if (!title) return json({ error: 'Titel ontbreekt.' }, 400);
    const shortTitle = shortText(String((body && body.shortTitle) || title).trim(), 60);
    const runId = shortText(String((body && body.runId) || '').trim(), 120);
    const status = body && body.status === 'done' ? 'done' : 'live';
    const startedAt = typeof (body && body.startedAt) === 'string' ? shortText(body.startedAt, 40) : '';
    const finishedAt = typeof (body && body.finishedAt) === 'string' ? shortText(body.finishedAt, 40) : '';
    const tokens = normalizeUsage(body && body.tokens);
    const agents = Array.isArray(body && body.agents)
      ? body.agents
          .slice(0, MAX_SHARE_AGENTS)
          .map((agent) => ({
            name: shortText(String((agent && agent.name) || 'Agent'), 60),
            role: shortText(String((agent && agent.role) || ''), 80),
            status: shortText(String((agent && agent.status) || ''), 20),
            orchestrator: !!(agent && agent.orchestrator),
          }))
          .filter((agent) => agent.name)
      : [];
    const id = randomShareId();
    const meta = {
      id,
      title,
      shortTitle,
      runId,
      status,
      startedAt,
      finishedAt,
      tokens,
      agents,
      createdAt: new Date().toISOString(),
      createdBy: device.id,
    };
    await env.FILES.put(`${SHARE_PREFIX}${id}.json`, JSON.stringify(meta), {
      httpMetadata: { contentType: 'application/json; charset=utf-8' },
    });
    await env.FILES.put(`${SHARE_PREFIX}${id}.png`, pngBytes, {
      httpMetadata: { contentType: 'image/png' },
    });
    return json({ ok: true, id, url: `${origin}/share/${id}`, pngUrl: `${origin}/share/${id}.png` });
  }

  if (path.startsWith('/api/share/') && request.method === 'DELETE') {
    if (!sameOrigin(request)) return json({ error: 'Ongeldige oorsprong.' }, 403);
    const id = path.slice('/api/share/'.length).replace(/\/$/, '');
    if (!validShareId(id)) return json({ error: 'Ongeldige share-id.' }, 400);
    await env.FILES.delete(`${SHARE_PREFIX}${id}.json`);
    await env.FILES.delete(`${SHARE_PREFIX}${id}.png`);
    return json({ ok: true, deleted: id });
  }

  return json({ error: 'Methode niet toegestaan.' }, 405, { allow: 'GET, POST, DELETE' });
}

const STATUS_LABEL = { working: 'Bezig', running: 'Bezig', done: 'Klaar', idle: 'Wacht', blocked: 'Geblokkeerd' };

function sharePageHtml(meta, id, origin) {
  const title = escapeHtml(meta.shortTitle || meta.title || 'Swarm run');
  const fullTitle = escapeHtml(meta.title || meta.shortTitle || 'Swarm run');
  const tokens = meta.tokens && Number.isFinite(Number(meta.tokens.totalTokens)) ? formatNumber(meta.tokens.totalTokens) : '';
  const tokenLine = tokens ? `${tokens} tokens` : 'Tokens niet beschikbaar';
  const agents = Array.isArray(meta.agents) ? meta.agents : [];
  const agentRows = agents
    .map((agent) => {
      const status = STATUS_LABEL[String(agent.status || '').toLowerCase()] || String(agent.status || '');
      const role = escapeHtml(agent.role || 'Agent');
      const name = escapeHtml(agent.name || 'Agent');
      const dotClass = /bezig/i.test(status) ? 'working' : /klaar/i.test(status) ? 'done' : 'idle';
      return `<li><span class="dot ${dotClass}"></span><span class="agent-name">${name}</span><span class="agent-role">${role}</span><span class="agent-status">${escapeHtml(status)}</span></li>`;
    })
    .join('');
  const imageUrl = `${origin}/share/${id}.png`;
  const pageUrl = `${origin}/share/${id}`;
  const description = `${title} — ${tokenLine} · ${agents.length} agents`;
  return `<!doctype html>
<html lang="nl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} | Swarm card</title>
<meta name="description" content="${escapeHtml(description)}">
<meta property="og:title" content="${title}">
<meta property="og:description" content="${escapeHtml(description)}">
<meta property="og:image" content="${escapeHtml(imageUrl)}">
<meta property="og:url" content="${escapeHtml(pageUrl)}">
<meta property="og:type" content="website">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:image" content="${escapeHtml(imageUrl)}">
<meta name="theme-color" content="#0b0d0c">
<style>
:root { color-scheme: dark; }
* { box-sizing: border-box; }
body { margin: 0; background: #0b0d0c; color: #f2f5f1; font-family: "Segoe UI", system-ui, -apple-system, sans-serif; }
main { width: min(100%, 760px); margin: 0 auto; padding: 20px 16px 40px; display: grid; gap: 16px; }
.top { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.brand { font-size: 13px; letter-spacing: .12em; text-transform: uppercase; color: #8fe3a8; font-weight: 700; }
.status { font-size: 12px; color: #a9b3ab; border: 1px solid #2b3a30; border-radius: 999px; padding: 4px 10px; }
.card { border: 1px solid #243129; border-radius: 18px; overflow: hidden; background: #101712; box-shadow: 0 20px 60px rgba(0,0,0,.35); }
.card img { display: block; width: 100%; height: auto; }
h1 { margin: 0; font-size: clamp(26px, 7vw, 42px); line-height: 1.1; letter-spacing: -.02em; }
.meta { color: #a9b3ab; font-size: 14px; }
.actions { display: flex; flex-wrap: wrap; gap: 10px; }
.btn { display: inline-flex; align-items: center; justify-content: center; min-height: 44px; padding: 10px 16px; border-radius: 10px; border: 1px solid #86e39a; background: #86e39a; color: #0b1a10; font-weight: 700; text-decoration: none; font-size: 14px; }
.btn.secondary { background: transparent; color: #f2f5f1; border-color: #2b3a30; }
.agents { display: grid; gap: 8px; margin: 0; padding: 0; list-style: none; }
.agents li { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; gap: 8px 10px; align-items: center; padding: 10px 12px; border: 1px solid #1f2a23; border-radius: 10px; background: #0f1511; font-size: 14px; }
.agent-name { font-weight: 600; overflow-wrap: anywhere; }
.agent-role { grid-column: 2; color: #a9b3ab; font-size: 12px; }
.agent-status { grid-column: 3; grid-row: 1 / span 2; color: #a9b3ab; font-size: 12px; white-space: nowrap; }
.dot { width: 8px; height: 8px; border-radius: 999px; background: #8a938c; display: inline-block; }
.dot.working { background: #86e39a; }
.dot.done { background: #5fd7e0; }
.foot { color: #7f8a82; font-size: 12px; }
@media (max-width: 420px) { main { padding: 14px 12px 28px; } .agents li { grid-template-columns: auto minmax(0, 1fr); } .agent-status { grid-column: 2; grid-row: auto; justify-self: start; } }
</style>
</head>
<body>
<main>
  <div class="top"><span class="brand">Swarm card</span><span class="status">${meta.status === 'done' ? 'Klaar' : 'Live'}</span></div>
  <div class="card"><img src="/share/${id}.png" alt="${title} — ${escapeHtml(tokenLine)}" width="1080" height="1350"></div>
  <div>
    <h1>${title}</h1>
    <p class="meta">${escapeHtml(fullTitle)} · ${escapeHtml(tokenLine)} · ${agents.length} agents</p>
  </div>
  <div class="actions">
    <a class="btn" href="/share/${id}.png?download=1" download="swarm-${id}.png">Download PNG</a>
    <a class="btn secondary" href="${escapeHtml(pageUrl)}">Deellink</a>
  </div>
  <ul class="agents">${agentRows || '<li><span class="dot"></span><span class="agent-name">Geen agents vastgelegd</span></li>'}</ul>
  <p class="foot">Deze kaart is gedeeld via swarm.tovie.it.com. Het dashboard en de live state blijven privé.</p>
</main>
</body>
</html>`;
}

async function handleSharePublic(request, env, url) {
  const rest = url.pathname.slice('/share/'.length);
  const isPng = rest.endsWith('.png');
  const id = isPng ? rest.slice(0, -4) : rest.replace(/\/$/, '');
  if (!validShareId(id)) return html('<!doctype html><meta charset="utf-8"><title>Niet gevonden</title><p>Kaart niet gevonden.</p>', 404);
  if (isPng) {
    const object = await env.FILES.get(`${SHARE_PREFIX}${id}.png`);
    if (!object) return json({ error: 'Kaart niet gevonden.' }, 404);
    const headers = { 'content-type': 'image/png', 'cache-control': 'no-store' };
    if (url.searchParams.get('download') === '1') headers['content-disposition'] = `attachment; filename="swarm-${id}.png"`;
    return new Response(object.body, { headers });
  }
  const object = await env.FILES.get(`${SHARE_PREFIX}${id}.json`);
  if (!object) return html('<!doctype html><meta charset="utf-8"><title>Niet gevonden</title><p>Kaart niet gevonden.</p>', 404);
  let meta;
  try {
    meta = JSON.parse(await object.text());
  } catch {
    return html('<!doctype html><meta charset="utf-8"><title>Niet gevonden</title><p>Kaart niet gevonden.</p>', 404);
  }
  return html(sharePageHtml(meta, id, publicOrigin(request, url)));
}

/* ---------- Pair page ---------- */

const PAIR_HTML = `<!doctype html>
<html lang="nl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Swarm view koppelen</title>
<meta name="theme-color" content="#0b0d0c">
<style>
:root { color-scheme: dark; }
* { box-sizing: border-box; }
body { margin: 0; min-height: 100vh; background: radial-gradient(60rem 34rem at 50% -10%, rgba(134,227,154,.12), transparent 70%), #0b0d0c; color: #f2f5f1; font-family: "Segoe UI", system-ui, -apple-system, sans-serif; }
.wrap { width: min(100%, 460px); margin: 0 auto; padding: 40px 18px 48px; display: grid; gap: 16px; }
.eyebrow { margin: 0; color: #86e39a; font-size: 12px; font-weight: 700; letter-spacing: .14em; text-transform: uppercase; }
h1 { margin: 0; font-size: clamp(28px, 8vw, 38px); line-height: 1.1; letter-spacing: -.02em; }
.lead { margin: 0; color: #b6c0b8; font-size: 15px; line-height: 1.5; }
.card { display: grid; gap: 10px; padding: 18px; border: 1px solid #243129; border-radius: 16px; background: rgba(16,23,18,.92); }
label { font-size: 13px; color: #b6c0b8; font-weight: 600; }
input { width: 100%; min-height: 48px; padding: 12px 14px; border: 1px solid #2b3a30; border-radius: 10px; background: #0b100d; color: #f2f5f1; font: inherit; font-size: 18px; letter-spacing: .08em; }
input:focus-visible { outline: 2px solid #86e39a; outline-offset: 2px; border-color: #86e39a; }
button { min-height: 46px; padding: 10px 16px; border: 1px solid #86e39a; border-radius: 10px; background: #86e39a; color: #0b1a10; font: inherit; font-weight: 700; cursor: pointer; }
button:disabled { opacity: .55; cursor: not-allowed; }
.msg { margin: 0; min-height: 1.3em; font-size: 13px; color: #b6c0b8; }
.msg.ok { color: #86e39a; }
.msg.err { color: #ff8a96; }
details.card summary { cursor: pointer; font-weight: 600; color: #dbe4dd; }
details.card form { display: grid; gap: 10px; margin-top: 12px; }
.foot { margin: 0; color: #7f8a82; font-size: 12px; line-height: 1.5; }
</style>
</head>
<body>
<main class="wrap">
  <p class="eyebrow">Swarm view</p>
  <h1>Dit apparaat koppelen</h1>
  <p class="lead">Voer de koppelcode in die op je pc staat. Daarna opent de swarm view op dit apparaat.</p>
  <form id="pair-form" class="card">
    <label for="pair-code">Koppelcode</label>
    <input id="pair-code" name="code" inputmode="text" autocomplete="one-time-code" placeholder="XXXX-XXXX" maxlength="12" required>
    <button type="submit">Koppelen</button>
    <p id="pair-msg" class="msg" role="status"></p>
  </form>
  <details class="card">
    <summary>Inloggen met apparaatsleutel (pc of laptop)</summary>
    <form id="key-form">
      <label for="device-key">Apparaatsleutel</label>
      <input id="device-key" type="password" autocomplete="off" placeholder="sv1_...">
      <button type="submit">Inloggen</button>
      <p id="key-msg" class="msg" role="status"></p>
    </form>
  </details>
  <p class="foot">Alleen Merlijn kan de swarm view bekijken. De koppelcode is eenmalig en verloopt na 10 minuten.</p>
</main>
<script>
(function () {
  var codeInput = document.getElementById('pair-code');
  var params = new URLSearchParams(location.search);
  var pre = params.get('code');
  if (pre) codeInput.value = pre.toUpperCase();
  function setMsg(el, text, ok) { el.textContent = text; el.className = 'msg ' + (ok ? 'ok' : 'err'); }
  document.getElementById('pair-form').addEventListener('submit', async function (event) {
    event.preventDefault();
    var button = event.target.querySelector('button');
    var out = document.getElementById('pair-msg');
    button.disabled = true;
    try {
      var res = await fetch('/api/auth/pair/redeem', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: codeInput.value }) });
      var data = await res.json().catch(function () { return {}; });
      if (!res.ok) { setMsg(out, data.error || 'Koppelen mislukt.', false); button.disabled = false; return; }
      setMsg(out, 'Gekoppeld als ' + (data.device && data.device.name ? data.device.name : 'dit apparaat') + '. De swarm view opent...', true);
      setTimeout(function () { location.href = '/'; }, 700);
    } catch (err) {
      setMsg(out, 'Geen verbinding. Probeer het opnieuw.', false);
      button.disabled = false;
    }
  });
  document.getElementById('key-form').addEventListener('submit', async function (event) {
    event.preventDefault();
    var button = event.target.querySelector('button');
    var out = document.getElementById('key-msg');
    button.disabled = true;
    try {
      var res = await fetch('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: document.getElementById('device-key').value.trim() }) });
      var data = await res.json().catch(function () { return {}; });
      if (!res.ok) { setMsg(out, data.error || 'Inloggen mislukt.', false); button.disabled = false; return; }
      setMsg(out, 'Ingelogd als ' + (data.device && data.device.name ? data.device.name : 'dit apparaat') + '. De swarm view opent...', true);
      setTimeout(function () { location.href = '/'; }, 700);
    } catch (err) {
      setMsg(out, 'Geen verbinding. Probeer het opnieuw.', false);
      button.disabled = false;
    }
  });
})();
</script>
</body>
</html>`;

/* ---------- Worker entry ---------- */

function isPublicAsset(path) {
  return path === '/manifest.webmanifest' || path === '/sw.js' || path.startsWith('/icons/');
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === '/favicon.ico') return redirect('/icons/icon-192.png');

    if (path === '/pair' || path === '/pair/') {
      if (request.method !== 'GET' && request.method !== 'HEAD') return json({ error: 'Methode niet toegestaan.' }, 405, { allow: 'GET, HEAD' });
      return html(PAIR_HTML);
    }

    if (path.startsWith('/share/')) {
      if (request.method !== 'GET' && request.method !== 'HEAD') return json({ error: 'Methode niet toegestaan.' }, 405, { allow: 'GET, HEAD' });
      return handleSharePublic(request, env, url);
    }

    if (path.startsWith('/api/auth/')) return handleAuth(request, env, url);
    if (path === '/api/share' || path.startsWith('/api/share/') || path === '/api/shares') return handleShareApi(request, env, url);
    if (path === '/api/events') return handleEventsApi(request, env, url);
    if (path === '/api/replays' || path.startsWith('/api/replay/')) return handleReplaysApi(request, env, url);
    if (path === '/api/state') return handleState(request, env);
    if (path.startsWith('/api/')) return json({ error: 'Niet gevonden.' }, 404);

    if (isPublicAsset(path)) {
      if (request.method !== 'GET' && request.method !== 'HEAD') return json({ error: 'Methode niet toegestaan.' }, 405, { allow: 'GET, HEAD' });
      return env.ASSETS.fetch(request);
    }

    const device = await authDevice(request, env);
    if (!device) {
      if ((request.method === 'GET' || request.method === 'HEAD') && (path === '/' || path === '/index.html')) return redirect('/pair');
      return json({ error: 'Niet ingelogd.' }, 401);
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') return json({ error: 'Methode niet toegestaan.' }, 405, { allow: 'GET, HEAD' });
    return env.ASSETS.fetch(request);
  },
};
