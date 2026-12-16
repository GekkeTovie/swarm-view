// Swarm view Worker: serves the static page and combines per-device states in R2.
// GET /api/state is public and supports ETag / 304. It merges one state per device
// (x-swarm-device) into one live view. Legacy POST without that header still writes
// state.json, so the manual helper keeps working.
const LEGACY_KEY = 'state.json';
const DEVICE_PREFIX = 'devices/';
const LIVE_TTL_MS = 120000;
const DONE_TTL_MS = 600000;
const MAX_DECISIONS = 40;

const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  });

const validState = (state) =>
  !!state && typeof state === 'object' && !Array.isArray(state) && typeof state.title === 'string' && Array.isArray(state.tasks);

const validDeviceId = (value) => typeof value === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(value);

const strip = (value) => (value || '').trim().replace(/^W\//, '');

const shortText = (value, limit) => {
  const text = String(value || '');
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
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

function labelSingleSource(source) {
  const state = source.state;
  const label = source.label || source.id;
  const labelList = (list, field) =>
    Array.isArray(list)
      ? list.map((item) => (item && typeof item === 'object' ? { ...item, [field]: withDeviceLabel(item[field], label) } : item))
      : list;
  return {
    ...state,
    members: labelList(state.members, 'role'),
    decisions: labelList(state.decisions, 'by'),
  };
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

  return {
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
    sources: ordered.map((source) => ({
      id: source.id,
      status: source.state.status,
      updatedAt: source.state.updatedAt || '',
    })),
  };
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

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/api/state') {
      if (request.method === 'GET') return handleGet(request, env);

      const key = request.headers.get('x-swarm-key') || '';
      if (!env.SWARM_KEY || key !== env.SWARM_KEY) return json({ error: 'Ongeldige sleutel.' }, 401);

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

        const device = (request.headers.get('x-swarm-device') || '').trim();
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

      if (request.method === 'DELETE') {
        const device = (request.headers.get('x-swarm-device') || '').trim();
        if (device && !validDeviceId(device)) return json({ error: 'Ongeldig apparaat-id.' }, 400);
        const target = device ? deviceKey(device) : LEGACY_KEY;
        await env.FILES.delete(target);
        return json({ ok: true, deleted: target });
      }

      return json({ error: 'Methode niet toegestaan.' }, 405, { allow: 'GET, POST, DELETE' });
    }

    return env.ASSETS.fetch(request);
  },
};
