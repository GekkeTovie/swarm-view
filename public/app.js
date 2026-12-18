(() => {
  'use strict';

  const POLL_MS = 1200;
  const HIDDEN_MS = 15000;
  const TABS = ['overview', 'board', 'members', 'graph', 'replay'];
  const TASK_KEYS = ['open', 'running', 'done', 'blocked'];
  const STATUS = { open: 'Open', running: 'Bezig', done: 'Klaar', blocked: 'Geblokkeerd' };
  const MEMBER = { working: 'Bezig', idle: 'Wacht', done: 'Klaar' };
  const DOT = { open: 's-open', running: 's-running', done: 's-done', blocked: 's-blocked' };
  const MEMBER_DOT = { working: 's-running', idle: 's-open', done: 's-done' };
  const NS = 'http://www.w3.org/2000/svg';
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const narrowGraph = window.matchMedia('(max-width: 46rem)');
  const graphCompact = () => narrowGraph.matches;

  const $ = (id) => document.getElementById(id);
  let state = null;
  let mode = 'loading';
  let etag = '';
  let lastText = '';
  let timer = 0;
  let raf = 0;
  let flushTimer = 0;
  let pending = null;
  let built = false;
  let firstFull = true;
  const ui = {};
  let activeTab = 'overview';
  let selectedMember = null;
  let memberQuery = '';
  let boardQuery = '';
  const expandedThreads = new Map();

  const el = (tag, cls, text) => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  };
  const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const statusKey = (v) => (Object.prototype.hasOwnProperty.call(STATUS, v) ? v : 'open');
  const memberById = (id) => state.members.find((m) => m.id === id);
  const threadTasks = (thread) => state.tasks.filter((t) => t.thread === thread.id);
  const isOrch = (m) => /orchestrator/i.test(m.role || '');
  const truncate = (text, max) => {
    const s = String(text || '');
    return s.length > max ? `${s.slice(0, max - 1)}…` : s;
  };
  const handleOf = (m) => {
    const raw = m && (m.handle || m.id || 'agent');
    return String(raw).startsWith('@') ? String(raw) : `@${raw}`;
  };
  const memberMessages = (m) => (Array.isArray(m.messages) ? m.messages : []);
  const memberFiles = (m) => (Array.isArray(m.files) ? m.files : []);
  const memberWorkedMs = (m) => (Number.isFinite(Number(m.workedMs)) ? Number(m.workedMs) : 0);
  const fileTotals = (files) => files.reduce((acc, f) => ({ added: acc.added + (Number(f.added) || 0), removed: acc.removed + (Number(f.removed) || 0) }), { added: 0, removed: 0 });

  function threadStatus(thread) {
    if (STATUS[thread.status]) return thread.status;
    const tasks = threadTasks(thread);
    if (!tasks.length) return 'open';
    if (tasks.every((t) => t.status === 'done')) return 'done';
    if (tasks.some((t) => t.status === 'running')) return 'running';
    if (tasks.some((t) => t.status === 'blocked')) return 'blocked';
    return 'open';
  }
  function memberStatus(m) {
    if (MEMBER[m.status]) return m.status;
    if (state.tasks.some((t) => t.owner === m.id && t.status === 'running')) return 'working';
    const owned = state.tasks.filter((t) => t.owner === m.id);
    if (owned.length && owned.every((t) => t.status === 'done')) return 'done';
    return 'idle';
  }
  function memberDoing(m) {
    if (m.doing) return m.doing;
    const running = state.tasks.find((t) => t.owner === m.id && t.status === 'running');
    return running ? `Bezig met ${running.title}.` : 'Geen actieve taak';
  }
  function displayTime(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleTimeString('nl-NL', { hour: '2-digit', minute: '2-digit' });
  }
  function formatDuration(ms) {
    const total = Math.max(0, Math.round((Number(ms) || 0) / 1000));
    if (total < 60) return `${total}s`;
    const minutes = Math.floor(total / 60);
    if (minutes < 60) return `${minutes}m`;
    const hours = Math.floor(minutes / 60);
    const rest = minutes % 60;
    return rest ? `${hours}u ${rest}m` : `${hours}u`;
  }

  /* ---------- Pixel avatars (procedural, deterministic per agent id) ---------- */

  const avatarCache = new Map();
  function hashString(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }
  function mulberry32(seed) {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  function avatarData(id) {
    const key = String(id || 'agent');
    if (avatarCache.has(key)) return avatarCache.get(key);
    const rng = mulberry32(hashString(key));
    const hue = Math.floor(rng() * 360);
    const hue2 = (hue + 35 + Math.floor(rng() * 70)) % 360;
    const base = `hsl(${hue} 78% 58%)`;
    const dark = `hsl(${hue} 62% 34%)`;
    const light = `hsl(${hue2} 88% 72%)`;
    const eye = 'hsl(48 100% 88%)';
    const cells = [];
    for (let y = 0; y < 9; y++) {
      for (let x = 0; x < 5; x++) {
        const dx = x - 4;
        const dy = y - 4;
        const dist = Math.sqrt(dx * dx + dy * dy);
        let on = rng() < 0.42;
        if (dist > 4.2) on = false;
        if (dist < 2.2) on = true;
        if (!on) continue;
        const r = rng();
        const color = r < 0.28 ? dark : r < 0.52 ? light : base;
        cells.push({ x, y, color });
        if (x !== 4) cells.push({ x: 8 - x, y, color });
      }
    }
    const eyeY = 3 + Math.floor(rng() * 2);
    cells.push({ x: 2, y: eyeY, color: eye }, { x: 6, y: eyeY, color: eye });
    cells.push({ x: 3, y: 6, color: dark }, { x: 4, y: 6, color: dark }, { x: 5, y: 6, color: dark });
    const rects = cells.map((c) => `<rect x="${c.x}" y="${c.y}" width="1" height="1" fill="${c.color}"/>`).join('');
    const data = {
      color: base,
      dark,
      light,
      rects,
      svg: `<svg class="pixel-svg" viewBox="0 0 9 9" shape-rendering="crispEdges" aria-hidden="true" focusable="false">${rects}</svg>`,
    };
    avatarCache.set(key, data);
    return data;
  }
  function setAvatar(avatarEl, member) {
    const data = avatarData(member && member.id ? member.id : 'agent');
    avatarEl.style.setProperty('--agent-color', data.color);
    avatarEl.innerHTML = data.svg;
  }
  function makeAvatar(member, cls = '') {
    const span = el('span', `avatar ${cls}`.trim());
    setAvatar(span, member);
    return span;
  }

  /* ---------- Animation helpers ---------- */

  function animateOnce(targets, params) {
    if (reduceMotion.matches || !window.anime) return;
    const list = Array.from(targets || []).filter(Boolean);
    if (!list.length) return;
    window.anime({
      targets: list,
      ...params,
      complete: () => {
        list.forEach((node) => {
          if (node.style) {
            node.style.removeProperty('opacity');
            node.style.removeProperty('transform');
          }
        });
      },
    });
  }
  function animatePanel(tab) {
    if (reduceMotion.matches || !window.anime) return;
    const selectors = {
      overview: '.overview-main > .card, .overview-main .thread, .overview-main .team-coordinator, .overview-main .team-tile, .overview-side .log li',
      board: '.board .task',
      members: '.members-list-pane .coordinator-card, .members-list-pane .member-row',
      graph: '',
    };
    const selector = selectors[tab] || '';
    if (!selector) return;
    const nodes = document.querySelectorAll(selector);
    animateOnce(nodes, { opacity: [0, 1], translateY: [8, 0], delay: window.anime.stagger(22), duration: 380, easing: 'easeOutCubic' });
  }
  function animateThreadTasks(li) {
    animateOnce(li.querySelectorAll('.thread-task'), { opacity: [0, 1], translateY: [4, 0], delay: window.anime ? window.anime.stagger(25) : 0, duration: 260, easing: 'easeOutCubic' });
  }
  function animateDetail(root) {
    animateOnce([root], { opacity: [0, 1], translateX: [14, 0], duration: 360, easing: 'easeOutCubic' });
    const avatar = root.querySelector('.detail-avatar');
    if (avatar) animateOnce([avatar], { scale: [0.86, 1], duration: 420, easing: 'easeOutCubic' });
  }
  function animateGraph() {
    if (!ui.graph || !ui.graph.svg) return;
    animateOnce(ui.graph.svg.querySelectorAll('.hex'), { opacity: [0, 1], scale: [0.88, 1], delay: window.anime ? window.anime.stagger(55) : 0, duration: 520, easing: 'easeOutCubic' });
  }

  /* ---------- Keyed list sync ---------- */

  function syncList(container, items, keyOf, create, update) {
    const existing = new Map();
    for (const child of Array.from(container.children)) {
      const key = child.getAttribute('data-key');
      if (key !== null) existing.set(key, child);
    }
    const keep = new Set();
    let prev = null;
    for (const item of items) {
      const key = String(keyOf(item));
      keep.add(key);
      let node = existing.get(key);
      if (!node) {
        node = create(item);
        node.setAttribute('data-key', key);
        node.classList.add('enter');
        node.addEventListener('animationend', () => node.classList.remove('enter'), { once: true });
      }
      update(node, item);
      const target = prev ? prev.nextSibling : container.firstChild;
      if (node !== target) container.insertBefore(node, target);
      prev = node;
    }
    for (const [key, node] of existing) if (!keep.has(key)) node.remove();
  }

  /* ---------- Header and counter ---------- */

  let displayedDone = 0;
  let countTarget = -1;
  let countTotal = -1;
  let countAnim = null;
  function tweenCount(to, total) {
    const paint = (value) => {
      displayedDone = Math.round(value);
      const label = $('overview-progress-text');
      if (label) label.textContent = `${displayedDone} van ${total} taken klaar`;
    };
    if (to === countTarget && total === countTotal) return;
    countTarget = to;
    countTotal = total;
    if (countAnim) {
      countAnim.pause();
      countAnim = null;
    }
    if (reduceMotion.matches || document.hidden || !window.anime || displayedDone === to) {
      paint(to);
      return;
    }
    const obj = { v: displayedDone };
    countAnim = window.anime({
      targets: obj,
      v: to,
      duration: 650,
      easing: 'easeOutCubic',
      update: () => paint(obj.v),
      complete: () => {
        countAnim = null;
      },
    });
  }

  const chip = { last: '' };
  function renderHeader() {
    const title = $('swarm-title');
    const chipEl = $('swarm-status');
    const chipDot = $('swarm-chip-dot');
    const chipText = $('swarm-chip-text');
    const boardCount = $('tab-count-board');
    const memberCount = $('tab-count-members');
    if (mode === 'full' && state) {
      const titleText = state.title || 'Swarm view';
      if (document.title !== `${titleText} | Swarm view`) document.title = `${titleText} | Swarm view`;
      if (title.textContent !== titleText) title.textContent = titleText;
      const live = state.status !== 'done';
      const key = live ? 'live' : 'done';
      if (chip.last !== key) {
        chip.last = key;
        chipEl.className = `chip ${live ? 'chip-live' : 'chip-done'}`;
        chipDot.className = `dot ${live ? 's-running' : 's-done'}`;
        chipText.textContent = live ? 'Live' : 'Klaar';
      }
      const updated = state.updatedAt ? `Bijgewerkt ${displayTime(state.updatedAt)}` : '';
      if ($('swarm-updated').textContent !== updated) $('swarm-updated').textContent = updated;
      if (boardCount.textContent !== String(state.tasks.length)) boardCount.textContent = String(state.tasks.length);
      if (memberCount.textContent !== String(state.members.length)) memberCount.textContent = String(state.members.length);
      if ($('share-open')) $('share-open').disabled = false;
      if ($('devices-open')) $('devices-open').disabled = false;
      return;
    }
    if ($('share-open')) $('share-open').disabled = true;
    if ($('devices-open')) $('devices-open').disabled = true;
    document.title = 'Swarm view';
    title.textContent = 'Swarm view';
    chip.last = mode;
    chipEl.className = 'chip chip-idle';
    chipDot.className = 'dot s-open';
    chipText.textContent = mode === 'empty' ? 'Geen state' : mode === 'error' ? 'Geen verbinding' : 'Laden';
    $('swarm-updated').textContent = '';
    boardCount.textContent = '';
    memberCount.textContent = '';
    displayedDone = 0;
    countTarget = -1;
    countTotal = -1;
    if (countAnim) {
      countAnim.pause();
      countAnim = null;
    }
    chip.last = '';
  }

  function sectionHead(title, metaText) {
    const head = el('div', 'section-head');
    head.append(el('h2', '', title), el('span', 'count', metaText));
    return { head, count: head.lastChild };
  }

  /* ---------- Overview ---------- */

  function buildOverview() {
    const wrap = el('div', 'overview-layout');
    const main = el('div', 'overview-main');
    const goalCard = el('section', 'card goal-card');
    goalCard.append(el('p', 'card-label', 'Doel'), el('p', 'goal-text'));
    const goalText = goalCard.lastChild;
    const progressCard = el('section', 'card progress-card');
    const progressTop = el('div', 'progress-top');
    const check = el('span', 'progress-check', '✓');
    check.setAttribute('aria-hidden', 'true');
    const progressText = el('p', 'progress-text', '0 van 0 taken klaar');
    progressText.id = 'overview-progress-text';
    progressText.setAttribute('aria-live', 'polite');
    const progressPct = el('span', 'count', '0%');
    progressTop.append(check, progressText, progressPct);
    const meter = el('div', 'meter');
    meter.id = 'overview-meter';
    meter.setAttribute('role', 'progressbar');
    meter.setAttribute('aria-label', 'Voortgang van de swarm');
    meter.setAttribute('aria-valuemin', '0');
    meter.setAttribute('aria-valuemax', '100');
    meter.setAttribute('aria-valuenow', '0');
    const meterFill = el('span', 'meter-fill');
    meterFill.id = 'overview-meter-fill';
    meter.append(meterFill);
    progressCard.append(progressTop, meter);

    const threadsBlock = el('section', 'block');
    const threadsHead = sectionHead('Werkstromen', '0');
    const threadsList = el('ol', 'threads');
    threadsBlock.append(threadsHead.head, threadsList);

    const teamBlock = el('section', 'block');
    const teamHead = sectionHead('Het team', '0 leden');
    const teamCoordinator = el('div', 'team-coordinator-wrap');
    const teamStrip = el('div', 'team-strip');
    const allTile = el('a', 'team-tile all');
    allTile.setAttribute('href', '#members');
    allTile.setAttribute('aria-label', 'Alle leden bekijken');
    const tileIcon = el('span', 'tile-icon');
    for (let i = 0; i < 4; i++) tileIcon.append(el('i'));
    allTile.append(tileIcon, el('span', 'tile-handle', 'Alles'));
    const teamTiles = el('div', 'team-strip');
    teamTiles.id = 'team-tiles';
    teamStrip.append(allTile, teamTiles);
    teamBlock.append(teamHead.head, teamCoordinator, teamStrip);

    main.append(goalCard, progressCard, threadsBlock, teamBlock);

    const side = el('aside', 'overview-side');
    const logBlock = el('section', 'block');
    const logHead = sectionHead('Beslissingen', '0');
    const logList = el('ol', 'log');
    logList.id = 'log-list';
    logBlock.append(logHead.head, logList);
    side.append(logBlock);
    wrap.append(main, side);

    ui.overview = {
      goalText,
      progressPct,
      meter,
      meterFill,
      threadsList,
      threadsCount: threadsHead.count,
      teamCoordinator,
      teamTiles,
      teamCount: teamHead.count,
      logList,
      logCount: logHead.count,
    };
    return wrap;
  }

  function isThreadOpen(thread) {
    if (expandedThreads.has(thread.id)) return expandedThreads.get(thread.id);
    return threadStatus(thread) === 'running';
  }
  function toggleThread(li) {
    const id = li.getAttribute('data-thread');
    const open = !li.classList.contains('open');
    expandedThreads.set(id, open);
    li.classList.toggle('open', open);
    const btn = li.querySelector('.thread-toggle');
    if (btn) btn.setAttribute('aria-expanded', String(open));
    if (open) animateThreadTasks(li);
  }

  function createThread() {
    const li = el('li', 'thread');
    const head = el('div', 'thread-head');
    const titleWrap = el('span', 'thread-title-wrap');
    const dot = el('span', 'dot');
    const name = el('h3', 'thread-name');
    const status = el('span', 'thread-status');
    titleWrap.append(dot, name, status);
    const meta = el('span', 'thread-meta');
    const track = el('span', 'meter small');
    track.setAttribute('role', 'progressbar');
    track.setAttribute('aria-valuemin', '0');
    track.setAttribute('aria-valuemax', '100');
    const fill = el('span', 'meter-fill');
    track.append(fill);
    const num = el('span', 'num');
    const toggle = el('button', 'icon-btn thread-toggle');
    toggle.type = 'button';
    toggle.setAttribute('aria-expanded', 'false');
    toggle.append(el('span', 'chevron', '›'));
    meta.append(track, num, toggle);
    head.append(titleWrap, meta);
    head.addEventListener('click', () => toggleThread(li));
    const summary = el('p', 'summary-text');
    const tasks = el('ul', 'thread-tasks');
    li.append(head, summary, tasks);
    li._refs = { head, dot, name, status, track, fill, num, toggle, summary, tasks };
    return li;
  }
  function updateThread(li, thread) {
    const r = li._refs;
    const tasks = threadTasks(thread);
    const done = tasks.filter((t) => t.status === 'done').length;
    const pct = tasks.length ? Math.round((done / tasks.length) * 100) : 0;
    const st = threadStatus(thread);
    const threadName = thread.name || thread.id;
    const open = isThreadOpen(thread);
    li.setAttribute('data-status', st);
    li.setAttribute('data-thread', thread.id);
    li.classList.toggle('open', open);
    if (r.name.textContent !== threadName) r.name.textContent = threadName;
    r.dot.className = `dot ${DOT[st]}`;
    if (r.status.textContent !== STATUS[st]) r.status.textContent = STATUS[st];
    const summary = thread.summary || '';
    if (r.summary.textContent !== summary) r.summary.textContent = summary;
    r.summary.hidden = !summary;
    r.track.setAttribute('aria-label', `Voortgang ${threadName}`);
    r.track.setAttribute('aria-valuenow', String(pct));
    r.fill.style.transform = `scaleX(${pct / 100})`;
    const countText = `${done}/${tasks.length}`;
    if (r.num.textContent !== countText) r.num.textContent = countText;
    r.toggle.setAttribute('aria-expanded', String(open));
    r.toggle.setAttribute('aria-label', `Taken van ${threadName} ${open ? 'verbergen' : 'tonen'}`);
    syncList(r.tasks, tasks, (t) => t.id, createThreadTask, updateThreadTask);
    const notice = r.tasks.querySelector('.detail-empty-line');
    if (!tasks.length && !notice) r.tasks.append(el('li', 'detail-empty-line', 'Geen taken in deze werkstroom.'));
    if (tasks.length && notice) notice.remove();
  }
  function createThreadTask() {
    const li = el('li', 'thread-task');
    const dot = el('span', 'dot');
    const title = el('span', 'task-title');
    const owner = el('button', 'owner-chip');
    owner.type = 'button';
    const avatar = el('span', 'avatar sm');
    const handle = el('span');
    owner.append(avatar, handle);
    owner.addEventListener('click', (e) => {
      e.stopPropagation();
      const id = owner.getAttribute('data-member');
      if (id) selectMember(id, { openTab: true });
    });
    li.append(dot, title, owner);
    li._refs = { dot, title, owner, avatar, handle };
    return li;
  }
  function updateThreadTask(li, task) {
    const r = li._refs;
    const st = statusKey(task.status);
    li.classList.toggle('done', st === 'done');
    r.dot.className = `dot ${DOT[st]}`;
    if (r.title.textContent !== (task.title || task.id)) r.title.textContent = task.title || task.id;
    const owner = memberById(task.owner);
    r.owner.hidden = !owner;
    if (owner) {
      if (r.owner.getAttribute('data-member') !== owner.id) {
        r.owner.setAttribute('data-member', owner.id);
        setAvatar(r.avatar, owner);
      }
      const handle = handleOf(owner);
      if (r.handle.textContent !== handle) r.handle.textContent = handle;
    }
  }

  function createCoordinatorCard() {
    const link = el('a', 'team-coordinator');
    const avatar = el('span', 'avatar lg');
    const main = el('span', 'coordinator-main');
    const name = el('span', 'coordinator-name');
    const role = el('span', 'coordinator-role');
    const doing = el('span', 'coordinator-doing');
    main.append(name, role, doing);
    const meta = el('span', 'coordinator-meta');
    link.append(avatar, main, meta);
    link._refs = { avatar, name, role, doing, meta };
    return link;
  }
  function updateCoordinatorCard(btn, member) {
    const r = btn._refs;
    btn.setAttribute('href', `#members/${encodeURIComponent(member.id)}`);
    if (btn.getAttribute('data-member') !== member.id) {
      btn.setAttribute('data-member', member.id);
      setAvatar(r.avatar, member);
    }
    r.avatar.classList.toggle('working', memberStatus(member) === 'working');
    if (r.name.textContent !== (member.name || member.id)) r.name.textContent = member.name || member.id;
    const role = member.role || 'Orchestrator';
    if (r.role.textContent !== role) r.role.textContent = role;
    const doing = memberDoing(member);
    if (r.doing.textContent !== doing) r.doing.textContent = doing;
    const meta = `${memberMessages(member).length} berichten · ${formatDuration(memberWorkedMs(member))}`;
    if (r.meta.textContent !== meta) r.meta.textContent = meta;
  }

  function createTeamTile() {
    const link = el('a', 'team-tile');
    const avatar = el('span', 'avatar');
    const handle = el('span', 'tile-handle');
    link.append(avatar, handle);
    link._refs = { avatar, handle };
    return link;
  }
  function updateTeamTile(btn, member) {
    const r = btn._refs;
    btn.setAttribute('href', `#members/${encodeURIComponent(member.id)}`);
    if (btn.getAttribute('data-member') !== member.id) {
      btn.setAttribute('data-member', member.id);
      setAvatar(r.avatar, member);
    }
    r.avatar.classList.toggle('working', memberStatus(member) === 'working');
    const handle = handleOf(member);
    if (r.handle.textContent !== handle) r.handle.textContent = handle;
    const title = `${member.name || member.id} — ${member.role || 'Teamlid'}`;
    if (btn.title !== title) btn.title = title;
  }

  function createDecision() {
    const li = el('li');
    const time = el('time', 'mono');
    const body = el('div', 'log-body');
    const text = el('p');
    const by = el('span', 'by');
    body.append(text, by);
    li.append(time, body);
    li._refs = { time, text, by };
    return li;
  }
  function updateDecision(node, entry) {
    const r = node._refs;
    const shown = displayTime(entry.at);
    if (r.time.textContent !== shown) r.time.textContent = shown;
    if (entry.at) r.time.dateTime = entry.at;
    if (r.text.textContent !== (entry.text || '')) r.text.textContent = entry.text || '';
    const byText = entry.by ? `Door ${entry.by}` : '';
    if (r.by.textContent !== byText) r.by.textContent = byText;
    r.by.hidden = !byText;
  }

  function syncOverview() {
    const o = ui.overview;
    const goal = state.goal || state.title || '';
    if (o.goalText.textContent !== goal) o.goalText.textContent = goal;
    const total = state.tasks.length;
    const done = state.tasks.filter((t) => t.status === 'done').length;
    const pct = total ? Math.round((done / total) * 100) : 0;
    o.meter.setAttribute('aria-valuenow', String(pct));
    o.meterFill.style.transform = `scaleX(${pct / 100})`;
    if (o.progressPct.textContent !== `${pct}%`) o.progressPct.textContent = `${pct}%`;
    tweenCount(done, total);

    const threadsText = `${state.threads.length} werkstromen`;
    if (o.threadsCount.textContent !== threadsText) o.threadsCount.textContent = threadsText;
    syncList(o.threadsList, state.threads, (t) => t.id, createThread, updateThread);

    const teamText = `${state.members.length} leden`;
    if (o.teamCount.textContent !== teamText) o.teamCount.textContent = teamText;
    const orchestrators = state.members.filter(isOrch);
    const team = state.members.filter((m) => !isOrch(m));
    syncList(o.teamCoordinator, orchestrators, (m) => m.id, createCoordinatorCard, updateCoordinatorCard);
    syncList(o.teamTiles, team, (m) => m.id, createTeamTile, updateTeamTile);

    const decisions = [...state.decisions].reverse();
    if (o.logCount.textContent !== String(decisions.length)) o.logCount.textContent = String(decisions.length);
    syncList(o.logList, decisions, (e) => `${e.at}|${e.text}`, createDecision, updateDecision);
    const notice = o.logList.querySelector('.notice');
    if (!decisions.length && !notice) o.logList.append(el('li', 'notice', 'Nog geen beslissingen genoteerd.'));
    if (decisions.length && notice) notice.remove();
  }

  /* ---------- Board ---------- */

  function buildBoard() {
    const wrap = el('div', 'board-wrap');
    const head = sectionHead('Taken per status', '0 taken');
    const toolbar = el('div', 'board-toolbar');
    const searchBox = el('div', 'search-box');
    const search = el('input', 'search-input');
    search.type = 'search';
    search.id = 'board-search';
    search.placeholder = 'Zoek taken, leden of werkstromen';
    search.setAttribute('aria-label', 'Taken zoeken');
    search.addEventListener('input', () => {
      boardQuery = search.value.trim().toLowerCase();
      if (mode === 'full' && state) syncBoard();
    });
    searchBox.append(search);
    toolbar.append(searchBox);
    const board = el('div', 'board');
    const cols = {};
    for (const key of TASK_KEYS) {
      const col = el('section', `column col-${key}`);
      const colHead = el('div', 'column-head');
      const h3 = el('h3');
      h3.append(el('span', `dot ${DOT[key]}`), document.createTextNode(STATUS[key]));
      const count = el('span', 'count', '0');
      colHead.append(h3, count);
      const empty = el('p', 'empty-col', 'Geen taken');
      const cards = el('ul', 'cards');
      col.append(colHead, empty, cards);
      cols[key] = { count, empty, cards };
      board.append(col);
    }
    wrap.append(head.head, toolbar, board);
    ui.board = { count: head.count, cols };
    return wrap;
  }

  function createTask() {
    const li = el('li', 'task');
    const title = el('h4');
    const meta = el('div', 'meta');
    const owner = el('button', 'owner-chip');
    owner.type = 'button';
    const avatar = el('span', 'avatar sm');
    const ownerName = el('span');
    owner.append(avatar, ownerName);
    owner.addEventListener('click', () => {
      const id = owner.getAttribute('data-member');
      if (id) selectMember(id, { openTab: true });
    });
    const unassigned = el('span', '', 'Niet toegewezen');
    const thread = el('span');
    meta.append(owner, unassigned, thread);
    const note = el('p', 'note');
    li.append(title, meta, note);
    li._refs = { title, owner, avatar, ownerName, unassigned, thread, note };
    return li;
  }
  function updateTask(node, task) {
    const r = node._refs;
    if (r.title.textContent !== (task.title || task.id)) r.title.textContent = task.title || task.id;
    const owner = memberById(task.owner);
    r.owner.hidden = !owner;
    r.unassigned.hidden = !!owner;
    if (owner) {
      if (r.owner.getAttribute('data-member') !== owner.id) {
        r.owner.setAttribute('data-member', owner.id);
        setAvatar(r.avatar, owner);
      }
      if (r.ownerName.textContent !== owner.name) r.ownerName.textContent = owner.name;
    }
    const thread = state.threads.find((t) => t.id === task.thread);
    const threadName = thread ? (thread.name || thread.id) : '';
    if (r.thread.textContent !== threadName) r.thread.textContent = threadName;
    r.thread.hidden = !threadName;
    const note = task.note || '';
    if (r.note.textContent !== note) r.note.textContent = note;
    r.note.hidden = !note;
  }

  function syncBoard() {
    const b = ui.board;
    const q = boardQuery;
    const matches = (task) => {
      if (!q) return true;
      const owner = memberById(task.owner);
      const thread = state.threads.find((t) => t.id === task.thread);
      const hay = [task.title, task.id, task.note, owner && owner.name, owner && handleOf(owner), thread && thread.name].filter(Boolean).join(' ').toLowerCase();
      return hay.includes(q);
    };
    const visible = state.tasks.filter(matches);
    const totalText = q ? `${visible.length} van ${state.tasks.length} taken` : `${state.tasks.length} taken`;
    if (b.count.textContent !== totalText) b.count.textContent = totalText;
    for (const key of TASK_KEYS) {
      const tasks = visible.filter((t) => statusKey(t.status) === key);
      const c = b.cols[key];
      if (c.count.textContent !== String(tasks.length)) c.count.textContent = String(tasks.length);
      c.empty.hidden = tasks.length > 0;
      c.empty.textContent = q ? 'Geen treffers' : 'Geen taken';
      syncList(c.cards, tasks, (t) => t.id, createTask, updateTask);
    }
  }

  /* ---------- Members and detail ---------- */

  function buildMembers() {
    const layout = el('div', 'members-layout');
    layout.id = 'members-layout';
    const listPane = el('section', 'members-list-pane');
    const searchBox = el('div', 'search-box');
    const search = el('input', 'search-input');
    search.type = 'search';
    search.id = 'member-search';
    search.placeholder = 'Zoek leden';
    search.setAttribute('aria-label', 'Leden zoeken');
    search.addEventListener('input', () => {
      memberQuery = search.value.trim().toLowerCase();
      if (mode === 'full' && state) syncMembers();
    });
    searchBox.append(search);
    const coordinator = el('div', 'members-coordinator');
    const teamHead = sectionHead('Team', '0 leden');
    const list = el('ul', 'members');
    list.id = 'members-list';
    listPane.append(searchBox, coordinator, teamHead.head, list);
    const detail = el('aside', 'member-detail');
    detail.id = 'member-detail';
    detail.setAttribute('aria-live', 'polite');
    layout.append(listPane, detail);
    ui.members = { layout, coordinator, list, count: teamHead.count, detail };
    return layout;
  }

  function createCoordinatorRow() {
    const btn = el('a', 'coordinator-card');
    const avatar = el('span', 'avatar lg');
    const main = el('span', 'member-row-main');
    const top = el('span', 'member-row-top');
    const handle = el('span', 'member-handle');
    const role = el('span', 'member-role');
    top.append(handle, role);
    const snippet = el('span', 'member-snippet');
    main.append(top, snippet);
    const meta = el('span', 'member-row-meta');
    const metaTop = el('span', 'meta-strong');
    const metaBottom = el('span');
    meta.append(metaTop, metaBottom);
    btn.append(avatar, main, meta);
    btn._refs = { avatar, handle, role, snippet, metaTop, metaBottom };
    return btn;
  }
  function updateCoordinatorRow(btn, member) {
    const r = btn._refs;
    btn.setAttribute('href', `#members/${encodeURIComponent(member.id)}`);
    if (btn.getAttribute('data-member') !== member.id) {
      btn.setAttribute('data-member', member.id);
      setAvatar(r.avatar, member);
    }
    r.avatar.classList.toggle('working', memberStatus(member) === 'working');
    const handle = handleOf(member);
    if (r.handle.textContent !== handle) r.handle.textContent = handle;
    const role = member.role || 'Orchestrator';
    if (r.role.textContent !== role) r.role.textContent = role;
    const msgs = memberMessages(member);
    const snippet = msgs.length ? msgs[msgs.length - 1].text : memberDoing(member);
    if (r.snippet.textContent !== snippet) r.snippet.textContent = snippet;
    const top = member.model || formatDuration(memberWorkedMs(member));
    if (r.metaTop.textContent !== top) r.metaTop.textContent = top;
    const bottom = `${msgs.length} berichten`;
    if (r.metaBottom.textContent !== bottom) r.metaBottom.textContent = bottom;
    btn.classList.toggle('selected', selectedMember === member.id);
    if (selectedMember === member.id) btn.setAttribute('aria-current', 'true');
    else btn.removeAttribute('aria-current');
  }

  function createMemberRow() {
    const li = el('li');
    const btn = el('a', 'member-row');
    const avatar = el('span', 'avatar');
    const main = el('span', 'member-row-main');
    const top = el('span', 'member-row-top');
    const handle = el('span', 'member-handle');
    const role = el('span', 'member-role');
    top.append(handle, role);
    const snippet = el('span', 'member-snippet');
    main.append(top, snippet);
    const meta = el('span', 'member-row-meta');
    const metaTop = el('span', 'meta-strong');
    const metaBottom = el('span');
    meta.append(metaTop, metaBottom);
    btn.append(avatar, main, meta);
    li.append(btn);
    li._refs = { btn, avatar, handle, role, snippet, metaTop, metaBottom };
    return li;
  }
  function updateMemberRow(li, member) {
    const r = li._refs;
    r.btn.setAttribute('href', `#members/${encodeURIComponent(member.id)}`);
    if (r.btn.getAttribute('data-member') !== member.id) {
      r.btn.setAttribute('data-member', member.id);
      setAvatar(r.avatar, member);
    }
    r.avatar.classList.toggle('working', memberStatus(member) === 'working');
    const handle = handleOf(member);
    if (r.handle.textContent !== handle) r.handle.textContent = handle;
    const role = member.role || 'Teamlid';
    if (r.role.textContent !== role) r.role.textContent = role;
    const msgs = memberMessages(member);
    const snippet = msgs.length ? msgs[msgs.length - 1].text : memberDoing(member);
    if (r.snippet.textContent !== snippet) r.snippet.textContent = snippet;
    const top = member.model || formatDuration(memberWorkedMs(member));
    if (r.metaTop.textContent !== top) r.metaTop.textContent = top;
    const bottom = `${msgs.length} berichten`;
    if (r.metaBottom.textContent !== bottom) r.metaBottom.textContent = bottom;
    r.btn.classList.toggle('selected', selectedMember === member.id);
    if (selectedMember === member.id) r.btn.setAttribute('aria-current', 'true');
    else r.btn.removeAttribute('aria-current');
  }

  function syncMembers() {
    const m = ui.members;
    const orchestrators = state.members.filter(isOrch);
    const team = state.members.filter((x) => !isOrch(x));
    syncList(m.coordinator, orchestrators, (x) => x.id, createCoordinatorRow, updateCoordinatorRow);
    const q = memberQuery;
    const visible = q
      ? team.filter((x) => [x.name, x.id, handleOf(x), x.role, x.doing, x.model].filter(Boolean).join(' ').toLowerCase().includes(q))
      : team;
    const countText = q ? `${visible.length} van ${team.length} leden` : `${team.length} leden`;
    if (m.count.textContent !== countText) m.count.textContent = countText;
    syncList(m.list, visible, (x) => x.id, createMemberRow, updateMemberRow);
    if (selectedMember && !memberById(selectedMember)) selectedMember = null;
    syncDetail();
  }

  function buildDetailRoot(member) {
    const root = el('div', 'detail-root');
    const head = el('div', 'detail-head');
    const avatar = el('span', 'avatar xl detail-avatar');
    const title = el('div', 'detail-title');
    const name = el('h2', 'detail-name');
    const handle = el('span', 'detail-handle');
    title.append(name, handle);
    const actions = el('div', 'detail-actions');
    const back = el('button', 'icon-btn detail-back');
    back.type = 'button';
    back.setAttribute('aria-label', 'Terug naar leden');
    back.textContent = '←';
    const close = el('button', 'icon-btn');
    close.type = 'button';
    close.setAttribute('aria-label', 'Detail sluiten');
    close.textContent = '×';
    back.addEventListener('click', () => selectMember(null));
    close.addEventListener('click', () => selectMember(null));
    actions.append(back, close);
    head.append(avatar, title, actions);
    const badges = el('div', 'detail-badges');
    const status = el('span', 'status');
    const dot = el('span', 'dot');
    const statusLabel = el('span');
    status.append(dot, statusLabel);
    const model = el('span', 'detail-model');
    badges.append(status, model);
    const doing = el('p', 'detail-doing');

    const stats = el('div', 'detail-stats');
    const makeStat = (label) => {
      const box = el('div', 'stat');
      const value = el('span', 'stat-value');
      const sub = el('span', 'stat-sub');
      box.append(el('span', 'stat-label', label), value, sub);
      stats.append(box);
      return { value, sub };
    };
    const statWorked = makeStat('Gewerkt');
    const statFiles = makeStat('Bestanden');
    const statMessages = makeStat('Berichten');
    const statTasks = makeStat('Taken');

    const tasksSection = el('section', 'detail-section');
    tasksSection.append(el('h3', '', 'Taken'));
    const tasksList = el('ul', 'detail-tasks');
    tasksSection.append(tasksList);

    const filesSection = el('section', 'detail-section');
    const filesHead = el('div', 'files-head');
    filesHead.append(el('h3', '', 'Gewijzigde bestanden'));
    const filesSummary = el('span', 'files-summary');
    filesHead.append(filesSummary);
    const filesList = el('ul', 'files-list');
    filesSection.append(filesHead, filesList);

    const messagesSection = el('section', 'detail-section');
    messagesSection.append(el('h3', '', 'Berichten'));
    const messages = el('div', 'messages');
    messagesSection.append(messages);

    root.append(head, badges, doing, stats, tasksSection, filesSection, messagesSection);
    root._refs = {
      avatar, name, handle, status, dot, statusLabel, model, doing,
      statWorked, statFiles, statMessages, statTasks,
      tasksList, filesSummary, filesList, messages,
    };
    return root;
  }

  function createDetailTask() {
    const li = el('li', 'detail-task');
    const dot = el('span', 'dot');
    const body = el('div');
    const title = el('div', 'detail-task-title');
    const note = el('div', 'detail-task-note');
    body.append(title, note);
    li.append(dot, body);
    li._refs = { dot, title, note };
    return li;
  }
  function updateDetailTask(li, task) {
    const r = li._refs;
    const st = statusKey(task.status);
    r.dot.className = `dot ${DOT[st]}`;
    if (r.title.textContent !== (task.title || task.id)) r.title.textContent = task.title || task.id;
    const note = task.note || '';
    if (r.note.textContent !== note) r.note.textContent = note;
    r.note.hidden = !note;
  }

  function createFileRow() {
    const li = el('li', 'file-row');
    const path = el('span', 'file-path');
    const add = el('span', 'file-add');
    const del = el('span', 'file-del');
    li.append(path, add, del);
    li._refs = { path, add, del };
    return li;
  }
  function updateFileRow(li, file) {
    const r = li._refs;
    const path = file.path || '';
    if (r.path.textContent !== path) r.path.textContent = path;
    li.title = path;
    const add = `+${Number(file.added) || 0}`;
    const del = `-${Number(file.removed) || 0}`;
    if (r.add.textContent !== add) r.add.textContent = add;
    if (r.del.textContent !== del) r.del.textContent = del;
  }

  function renderMessageText(container, text, mentions) {
    container.replaceChildren();
    const raw = String(text || '');
    const parts = raw.split(/(@[a-zA-Z0-9_-]+)/g);
    const seen = new Set();
    for (const part of parts) {
      if (!part) continue;
      if (/^@[a-zA-Z0-9_-]+$/.test(part)) {
        seen.add(part.toLowerCase());
        container.append(el('span', 'mention', part));
      } else {
        container.append(document.createTextNode(part));
      }
    }
    const extras = (Array.isArray(mentions) ? mentions : []).filter((m) => {
      const key = String(m).toLowerCase();
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    for (const extra of extras) {
      container.append(document.createTextNode(' '), el('span', 'mention', String(extra)));
    }
  }

  function createMessage() {
    const row = el('div', 'msg');
    const avatar = el('span', 'avatar sm');
    const body = el('div');
    const head = el('div', 'msg-head');
    const handle = el('span', 'msg-handle');
    const time = el('time', 'msg-time mono');
    head.append(handle, time);
    const text = el('p', 'msg-text');
    body.append(head, text);
    row.append(avatar, body);
    row._refs = { avatar, handle, time, text };
    return row;
  }
  function updateMessage(row, item) {
    const r = row._refs;
    const member = item.member;
    if (row.getAttribute('data-member') !== member.id) {
      row.setAttribute('data-member', member.id);
      setAvatar(r.avatar, member);
    }
    const handle = handleOf(member);
    if (r.handle.textContent !== handle) r.handle.textContent = handle;
    const msg = item.message;
    const shown = displayTime(msg.at);
    if (r.time.textContent !== shown) r.time.textContent = shown;
    if (msg.at) r.time.dateTime = msg.at;
    const key = `${msg.at || ''}|${msg.text || ''}|${(msg.mentions || []).join(',')}`;
    if (row._msgKey !== key) {
      row._msgKey = key;
      renderMessageText(r.text, msg.text, msg.mentions);
    }
  }

  function ensureDetailRoot(member) {
    const aside = ui.members.detail;
    if (ui.detail && ui.detail.memberId === member.id) return ui.detail.root;
    const root = buildDetailRoot(member);
    aside.replaceChildren(root);
    ui.detail = { memberId: member.id, root, lastMsgCount: -1 };
    animateDetail(root);
    return root;
  }

  function syncDetail() {
    const m = ui.members;
    if (!selectedMember) {
      m.layout.classList.remove('has-selection');
      if (ui.detail !== 'empty') {
        const box = el('div', 'detail-empty');
        box.append(el('h2', '', 'Context van een lid'), el('p', '', 'Kies een lid om te zien waar die aan werkte: berichten, @mentions, gewerkte tijd, gewijzigde bestanden en taken.'));
        m.detail.replaceChildren(box);
        ui.detail = 'empty';
      }
      return;
    }
    const member = memberById(selectedMember);
    if (!member) {
      selectedMember = null;
      syncDetail();
      return;
    }
    m.layout.classList.add('has-selection');
    const root = ensureDetailRoot(member);
    const r = root._refs;
    setAvatar(r.avatar, member);
    r.avatar.classList.toggle('working', memberStatus(member) === 'working');
    if (r.name.textContent !== (member.name || member.id)) r.name.textContent = member.name || member.id;
    const handle = handleOf(member);
    if (r.handle.textContent !== handle) r.handle.textContent = handle;
    const st = memberStatus(member);
    r.status.className = `status ${MEMBER_DOT[st]}`;
    r.dot.className = `dot ${MEMBER_DOT[st]}`;
    if (r.statusLabel.textContent !== MEMBER[st]) r.statusLabel.textContent = MEMBER[st];
    const model = member.model || '';
    if (r.model.textContent !== model) r.model.textContent = model;
    r.model.hidden = !model;
    const doing = memberDoing(member);
    if (r.doing.textContent !== doing) r.doing.textContent = doing;

    const msgs = memberMessages(member);
    const files = memberFiles(member);
    const totals = fileTotals(files);
    const owned = state.tasks.filter((t) => t.owner === member.id);
    const doneTasks = owned.filter((t) => t.status === 'done').length;

    if (r.statWorked.value.textContent !== formatDuration(memberWorkedMs(member))) r.statWorked.value.textContent = formatDuration(memberWorkedMs(member));
    if (r.statWorked.sub.textContent !== 'gewerkt') r.statWorked.sub.textContent = 'gewerkt';
    if (r.statFiles.value.textContent !== String(files.length)) r.statFiles.value.textContent = String(files.length);
    const fileSub = `+${totals.added} -${totals.removed}`;
    if (r.statFiles.sub.textContent !== fileSub) r.statFiles.sub.textContent = fileSub;
    if (r.statMessages.value.textContent !== String(msgs.length)) r.statMessages.value.textContent = String(msgs.length);
    if (r.statMessages.sub.textContent !== 'berichten') r.statMessages.sub.textContent = 'berichten';
    const taskValue = `${doneTasks}/${owned.length}`;
    if (r.statTasks.value.textContent !== taskValue) r.statTasks.value.textContent = taskValue;
    if (r.statTasks.sub.textContent !== 'taken klaar') r.statTasks.sub.textContent = 'taken klaar';

    syncList(r.tasksList, owned, (t) => t.id, createDetailTask, updateDetailTask);
    const taskNotice = r.tasksList.querySelector('.detail-empty-line');
    if (!owned.length && !taskNotice) r.tasksList.append(el('li', 'detail-empty-line', 'Nog geen taken aan dit lid gekoppeld.'));
    if (owned.length && taskNotice) taskNotice.remove();

    const summary = `${files.length} bestanden gewijzigd +${totals.added} -${totals.removed}`;
    if (r.filesSummary.textContent !== summary) r.filesSummary.textContent = summary;
    syncList(r.filesList, files, (f) => f.path, createFileRow, updateFileRow);
    const fileNotice = r.filesList.querySelector('.detail-empty-line');
    if (!files.length && !fileNotice) r.filesList.append(el('li', 'detail-empty-line', 'Nog geen bestanden gelogd.'));
    if (files.length && fileNotice) fileNotice.remove();

    const items = msgs.map((message, index) => ({ member, message, key: `${message.at || ''}|${index}|${(message.text || '').slice(0, 24)}` }));
    syncList(r.messages, items, (item) => item.key, createMessage, updateMessage);
    const msgNotice = r.messages.querySelector('.detail-empty-line');
    if (!items.length && !msgNotice) r.messages.append(el('p', 'detail-empty-line', 'Nog geen berichten van dit lid.'));
    if (items.length && msgNotice) msgNotice.remove();
    if (items.length > ui.detail.lastMsgCount) {
      r.messages.scrollTop = r.messages.scrollHeight;
    }
    ui.detail.lastMsgCount = items.length;
  }

  function selectMember(id, opts = {}) {
    if (id && !memberById(id)) return;
    selectedMember = id || null;
    if (opts.openTab && activeTab !== 'members') {
      activate('members');
      return;
    }
    if (activeTab === 'members') {
      setHash('members', selectedMember);
      if (mode === 'full' && state) syncMembers();
    }
  }

  /* ---------- Graph (honeycomb) ---------- */

  function buildGraph() {
    const wrap = el('section', 'block graph-block');
    const head = el('div', 'section-head');
    head.append(el('h2', '', 'Samenhang'));
    const count = el('span', 'count', '');
    head.append(count);
    const stage = el('div', 'graph-stage');
    const host = el('div', 'graph-host');
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('class', 'graph-canvas');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', 'Honeycomb van werkstromen en agenten.');
    host.append(svg);
    stage.append(host);
    const legend = el('ul', 'graph-legend');
    const legendItem = (cls, text) => {
      const li = el('li', 'legend-item');
      li.append(el('span', `legend-line ${cls}`.trim()), document.createTextNode(text));
      return li;
    };
    legend.append(legendItem('', 'Klaar'), legendItem('dashed', 'Lopend'), legendItem('wait', 'Wacht'));
    const list = el('ul', 'graph-list');
    wrap.append(head, stage, legend, list);
    ui.graph = { svg, count, list, layoutSig: '', threadEls: new Map(), linkEls: new Map() };
    return wrap;
  }

  function wrapTitle(name, maxChars = 16, maxLines = 2) {
    const words = String(name || '').split(/\s+/).filter(Boolean);
    const lines = [];
    let cur = '';
    for (const word of words) {
      const next = cur ? `${cur} ${word}` : word;
      if (next.length <= maxChars) {
        cur = next;
        continue;
      }
      if (cur) lines.push(cur);
      cur = word.length > maxChars ? `${word.slice(0, maxChars - 1)}…` : word;
      if (lines.length === maxLines) break;
    }
    if (cur && lines.length < maxLines) lines.push(cur);
    if (lines.length === maxLines && words.join(' ').length > lines.join(' ').length) {
      const last = lines[maxLines - 1];
      lines[maxLines - 1] = last.length >= maxChars ? `${last.slice(0, maxChars - 1)}…` : `${last}…`;
    }
    return lines.length ? lines : [''];
  }
  function hexPoints(cx, cy, R) {
    const pts = [];
    for (let i = 0; i < 6; i++) {
      const a = (Math.PI / 180) * (60 * i);
      pts.push(`${(cx + R * Math.cos(a)).toFixed(1)},${(cy + R * Math.sin(a)).toFixed(1)}`);
    }
    return pts.join(' ');
  }
  function graphLayout(threads, compact) {
    const R = 130;
    if (compact) {
      const CX = 0;
      const CY = 0;
      const h = (Math.sqrt(3) * R) / 2;
      const colX = R + 7;
      const rowStep = Math.sqrt(3) * R + 14;
      const firstRowY = h + 20 + h;
      const centers = threads.map((_, i) => {
        const row = Math.floor(i / 2);
        const single = i === threads.length - 1 && threads.length % 2 === 1;
        const x = single ? CX : CX + (i % 2 === 0 ? -colX : colX);
        return { x, y: CY + firstRowY + row * rowStep };
      });
      let minX = CX - R - 24;
      let maxX = CX + R + 24;
      let minY = CY - h - 24;
      let maxY = CY + h + 24;
      for (const c of centers) {
        minX = Math.min(minX, c.x - R - 24);
        maxX = Math.max(maxX, c.x + R + 24);
        minY = Math.min(minY, c.y - h - 24);
        maxY = Math.max(maxY, c.y + h + 24);
      }
      return { R, CX, CY, h, centers, viewBox: `${minX.toFixed(0)} ${minY.toFixed(0)} ${(maxX - minX).toFixed(0)} ${(maxY - minY).toFixed(0)}`, compact: true };
    }
    const CX = 500;
    const CY = 310;
    const h = (Math.sqrt(3) * R) / 2;
    const dx = 1.5 * R;
    const slots4 = [[-dx, -h], [dx, -h], [-dx, h], [dx, h]];
    const slots6 = [[-dx, -h], [dx, -h], [Math.sqrt(3) * R, 0], [dx, h], [-dx, h], [-Math.sqrt(3) * R, 0]];
    const n = threads.length;
    let offsets;
    if (n <= 4) offsets = slots4.slice(0, n);
    else if (n <= 6) offsets = slots6.slice(0, n);
    else {
      offsets = threads.map((_, i) => {
        const a = (Math.PI * 2 * i) / n - Math.PI / 2;
        const rad = Math.sqrt(3) * R * 2.15;
        return [Math.cos(a) * rad, Math.sin(a) * rad];
      });
    }
    const centers = offsets.map(([ox, oy]) => ({ x: CX + ox, y: CY + oy }));
    let minX = CX - R - 24;
    let maxX = CX + R + 24;
    let minY = CY - h - 24;
    let maxY = CY + h + 24;
    for (const c of centers) {
      minX = Math.min(minX, c.x - R - 24);
      maxX = Math.max(maxX, c.x + R + 24);
      minY = Math.min(minY, c.y - h - 24);
      maxY = Math.max(maxY, c.y + h + 24);
    }
    return { R, CX, CY, h, centers, viewBox: `${minX.toFixed(0)} ${minY.toFixed(0)} ${(maxX - minX).toFixed(0)} ${(maxY - minY).toFixed(0)}`, compact: false };
  }

  function buildGraphMarkup() {
    const threads = state.threads;
    const members = state.members;
    const orch = members.find(isOrch) || null;
    const compact = graphCompact();
    const layout = graphLayout(threads, compact);
    const { R, CX, CY, centers, viewBox } = layout;
    const total = state.tasks.length;
    const done = state.tasks.filter((t) => t.status === 'done').length;
    let links = '';
    let flowDots = '';
    let joints = '';
    threads.forEach((t, i) => {
      const c = centers[i];
      const active = threadStatus(t) === 'running';
      const path = `M ${CX} ${CY} L ${c.x.toFixed(1)} ${c.y.toFixed(1)}`;
      links += `<path class="hex-link${active ? ' active' : ''}" data-link="${esc(t.id)}" d="${path}"/>`;
      if (!reduceMotion.matches) flowDots += `<circle class="flow-dot" r="3"><animateMotion dur="${(2.2 + i * 0.35).toFixed(2)}s" repeatCount="indefinite" path="${path}"/></circle>`;
      joints += `<circle class="hex-joint" cx="${((CX + c.x) / 2).toFixed(1)}" cy="${((CY + c.y) / 2).toFixed(1)}" r="3.5"/>`;
    });

    let hexes = '';
    const centerData = orch ? avatarData(orch.id) : null;
    const centerAvatar = centerData
      ? `<rect x="${CX - 36}" y="${CY - 64}" width="72" height="72" rx="14" fill="${centerData.color}" fill-opacity="0.16" stroke="${centerData.color}" stroke-opacity="0.55"/><svg x="${CX - 32}" y="${CY - 60}" width="64" height="64" viewBox="0 0 9 9" shape-rendering="crispEdges">${centerData.rects}</svg>`
      : '';
    hexes += `<g class="hex hex-center" data-key="center"><polygon class="hex-shape" points="${hexPoints(CX, CY, R)}"/>${centerAvatar}<text class="hex-title" x="${CX}" y="${CY + 32}">${esc(orch ? orch.name : 'Swarm')}</text><text class="hex-sub" x="${CX}" y="${CY + 52}" data-center-sub>${done} van ${total} klaar</text></g>`;

    threads.forEach((t, i) => {
      const c = centers[i];
      const st = threadStatus(t);
      const tasks = threadTasks(t);
      const tDone = tasks.filter((x) => x.status === 'done').length;
      const lines = wrapTitle(t.name || t.id, compact ? 13 : 16, 2);
      const titleY = lines.length > 1 ? (compact ? -78 : -76) : -66;
      const titleSvg = lines.map((line, li) => `<text class="hex-title" x="${c.x}" y="${c.y + titleY + li * (compact ? 21 : 18)}">${esc(line)}</text>`).join('');
      const progressY = lines.length > 1 ? (compact ? -36 : -38) : -42;
      const agents = (t.agents || []).map(memberById).filter(Boolean);
      const shown = agents.slice(0, 4);
      const spacing = 52;
      const startX = c.x - ((shown.length - 1) * spacing) / 2;
      let agentSvg = '';
      shown.forEach((m, ai) => {
        const ax = startX + ai * spacing;
        const ay = c.y + 14;
        const data = avatarData(m.id);
        const active = memberStatus(m) === 'working';
        const handle = handleOf(m);
        const role = m.role || 'Teamlid';
        agentSvg += `<g class="hex-agent${active ? ' active' : ''}" data-member="${esc(m.id)}" tabindex="0" role="button" aria-label="${esc(handle)} — ${esc(role)}" style="--agent-color: ${data.color}"><title>${esc(handle)} — ${esc(role)}</title><rect class="hex-avatar-bg" x="${(ax - 20).toFixed(1)}" y="${(ay - 20).toFixed(1)}" width="40" height="40" rx="9"/><svg x="${(ax - 17).toFixed(1)}" y="${(ay - 17).toFixed(1)}" width="34" height="34" viewBox="0 0 9 9" shape-rendering="crispEdges">${data.rects}</svg><text x="${ax.toFixed(1)}" y="${(ay + 34).toFixed(1)}">${esc(truncate(handle, compact ? 8 : 9))}</text></g>`;
      });
      if (agents.length > 4) agentSvg += `<text class="hex-sub" x="${(c.x + (4 * spacing) / 2 + 8).toFixed(1)}" y="${(c.y + 18).toFixed(1)}">+${agents.length - 4}</text>`;
      if (!agents.length) agentSvg += `<text class="hex-sub" x="${c.x}" y="${c.y + 18}">Geen agenten</text>`;
      hexes += `<g class="hex hex-thread ${st}" data-thread="${esc(t.id)}" tabindex="0" role="button" aria-label="${esc(t.name || t.id)}: ${esc(STATUS[st])}, ${tDone} van ${tasks.length} klaar. Enter opent het board."><polygon class="hex-shape" points="${hexPoints(c.x, c.y, R)}"/>${titleSvg}<text class="hex-progress" x="${c.x}" y="${c.y + progressY}">${tDone}/${tasks.length}</text>${agentSvg}</g>`;
    });

    return { viewBox, markup: `<g class="hex-links">${links}${flowDots}</g><g class="hexes">${hexes}</g><g class="hex-joints">${joints}</g>` };
  }

  function rebuildGraph(layoutSig) {
    const g = ui.graph;
    const { viewBox, markup } = buildGraphMarkup();
    g.svg.setAttribute('viewBox', viewBox);
    g.svg.innerHTML = markup;
    g.layoutSig = layoutSig;
    g.threadEls = new Map();
    g.linkEls = new Map();
    g.svg.querySelectorAll('[data-thread]').forEach((node) => {
      g.threadEls.set(node.getAttribute('data-thread'), node);
      node.addEventListener('click', () => activate('board'));
      node.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          activate('board');
        }
      });
    });
    g.svg.querySelectorAll('[data-link]').forEach((node) => g.linkEls.set(node.getAttribute('data-link'), node));
    g.svg.querySelectorAll('[data-member]').forEach((node) => {
      const open = (e) => {
        e.stopPropagation();
        selectMember(node.getAttribute('data-member'), { openTab: true });
      };
      node.addEventListener('click', open);
      node.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          open(e);
        }
      });
    });
    animateGraph();
  }

  function updateGraphInPlace() {
    const g = ui.graph;
    if (!g || !g.svg) return;
    const total = state.tasks.length;
    const done = state.tasks.filter((t) => t.status === 'done').length;
    const centerSub = g.svg.querySelector('[data-center-sub]');
    if (centerSub) centerSub.textContent = `${done} van ${total} klaar`;
    for (const t of state.threads) {
      const node = g.threadEls.get(t.id);
      if (!node) continue;
      const st = threadStatus(t);
      node.setAttribute('class', `hex hex-thread ${st}`);
      const tasks = threadTasks(t);
      const tDone = tasks.filter((x) => x.status === 'done').length;
      const prog = node.querySelector('.hex-progress');
      if (prog) prog.textContent = `${tDone}/${tasks.length}`;
      const link = g.linkEls.get(t.id);
      if (link) link.classList.toggle('active', st === 'running');
      node.querySelectorAll('[data-member]').forEach((agentNode) => {
        const m = memberById(agentNode.getAttribute('data-member'));
        agentNode.classList.toggle('active', !!m && memberStatus(m) === 'working');
      });
    }
  }

  function createGraphListRow() {
    const li = el('li', 'thread');
    const row = el('div', 'thread-head');
    const name = el('h3', 'thread-name');
    const badge = el('span', 'status');
    const dot = el('span', 'dot');
    const label = el('span');
    badge.append(dot, label);
    row.append(name, badge);
    const text = el('p', 'summary-text');
    li.append(row, text);
    li._refs = { name, badge, dot, label, text };
    return li;
  }
  function updateGraphListRow(li, item) {
    const r = li._refs;
    if (r.name.textContent !== item.name) r.name.textContent = item.name;
    r.badge.className = `status ${DOT[item.st]}`;
    r.dot.className = `dot ${DOT[item.st]}`;
    if (r.label.textContent !== STATUS[item.st]) r.label.textContent = STATUS[item.st];
    if (r.text.textContent !== item.text) r.text.textContent = item.text;
  }

  function syncGraph() {
    const g = ui.graph;
    if (!g) return;
    const threads = state.threads;
    const members = state.members;
    const orch = members.find(isOrch) || null;
    const totalMessages = members.reduce((n, m) => n + memberMessages(m).length, 0);
    const countText = `${threads.length} werkstromen · ${members.length} leden · ${totalMessages} berichten`;
    if (g.count.textContent !== countText) g.count.textContent = countText;
    const layoutSig = JSON.stringify({
      t: threads.map((t) => [t.id, t.name || t.id, (t.agents || []).join(',')]),
      m: members.map((m) => [m.id, m.name || m.id, handleOf(m)]),
      o: orch ? orch.id : null,
      c: graphCompact() ? 1 : 0,
    });
    if (layoutSig !== g.layoutSig) rebuildGraph(layoutSig);
    else updateGraphInPlace();
    const rows = threads.map((t) => {
      const tasks = threadTasks(t);
      const done = tasks.filter((x) => x.status === 'done').length;
      const st = threadStatus(t);
      const agents = (t.agents || []).map(memberById).filter(Boolean);
      return { id: t.id, name: t.name || t.id, st, text: `${done} van ${tasks.length} klaar${agents.length ? ` · ${agents.map((a) => a.name).join(', ')}` : ''}` };
    });
    syncList(g.list, rows, (r) => r.id, createGraphListRow, updateGraphListRow);
  }

  /* ---------- Replay (7-day event log) ---------- */

  const REPLAY_SPEEDS = [1, 4, 16];
  const replay = {
    built: false,
    list: [],
    listAt: 0,
    listLoading: false,
    listError: '',
    selected: null,
    loading: false,
    error: '',
    playhead: 0,
    playing: false,
    speed: 4,
    raf: 0,
    lastTs: 0,
    feedCount: -1,
    ui: {},
  };
  let replayRequestId = '';

  function replayStatusLabel(status) {
    if (status === 'live') return 'Live';
    if (status === 'done') return 'Klaar';
    if (status === 'failed') return 'Mislukt';
    if (status === 'cancelled') return 'Gestopt';
    if (status === 'blocked') return 'Geblokkeerd';
    return 'Onbekend';
  }
  function replayStatusClass(status) {
    if (status === 'live') return 'chip chip-live';
    if (status === 'failed' || status === 'blocked') return 'chip chip-warn';
    return 'chip';
  }
  function replayDateTime(ms) {
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleString('nl-NL', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  }
  function replayClock(ms) {
    const total = Math.max(0, Math.round((Number(ms) || 0) / 1000));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  function replayOffset(ms) {
    const total = Math.max(0, Math.round(ms / 1000));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return `${h ? `${h}:${String(m).padStart(2, '0')}` : String(m)}:${String(s).padStart(2, '0')}`;
  }
  function replaySummaryLine(r) {
    const parts = [];
    parts.push(`${r.agentCount || 0} subagent${r.agentCount === 1 ? '' : 's'}${r.waves > 1 ? ` in ${r.waves} golven` : ''}`);
    parts.push(`${r.turns || 0} turn${r.turns === 1 ? '' : 's'}`);
    if (r.errors) parts.push(`${r.errors} fout${r.errors === 1 ? '' : 'en'}`);
    if (r.blocks) parts.push(`${r.blocks} blokkade${r.blocks === 1 ? '' : 's'}`);
    if (r.queues) parts.push(`${r.queues} wachtrijmelding${r.queues === 1 ? '' : 'en'}`);
    parts.push(`duur ${formatDuration(r.durationMs)}`);
    if (r.tokens) parts.push(`${formatTokenNumber(r.tokens)} tokens`);
    return parts.join(' · ');
  }
  function replayEventText(ev) {
    if (ev.type === 'start') return `Swarm gestart: ${ev.title || 'Swarm'}`;
    if (ev.type === 'turn') return `Turn ${ev.n}${ev.text ? `: ${ev.text}` : ''}`;
    if (ev.type === 'spawn') {
      const bits = [];
      if (ev.wave) bits.push(`golf ${ev.wave}`);
      if (ev.turn) bits.push(`na turn ${ev.turn}`);
      return `Subagent ${ev.name || ev.agent} gestart${bits.length ? ` (${bits.join(', ')})` : ''}`;
    }
    if (ev.type === 'error') return `Fout: ${ev.text || ''}`;
    if (ev.type === 'block') return `Blokkade: ${ev.text || ''}`;
    if (ev.type === 'queue') return `Wachtrij: ${ev.text || ''}`;
    if (ev.type === 'end') {
      const label = ev.status === 'done' ? 'Afgerond' : ev.status === 'failed' ? 'Mislukt' : ev.status === 'cancelled' ? 'Gestopt' : 'Geblokkeerd';
      const bits = [];
      if (ev.agents) bits.push(`${ev.agents} subagent${ev.agents === 1 ? '' : 's'}`);
      if (ev.tokens) bits.push(`${formatTokenNumber(ev.tokens)} tokens`);
      return `${label}${bits.length ? ` (${bits.join(' · ')})` : ''}`;
    }
    return ev.type;
  }
  function setText(node, text) {
    if (node && node.textContent !== text) node.textContent = text;
  }

  function ensureReplayBuilt() {
    if (replay.built) return;
    const panel = $('panel-replay');
    if (!panel) return;
    replay.built = true;
    const listBlock = el('section', 'block replay-block');
    const listHead = el('div', 'section-head');
    listHead.append(el('h2', '', 'Replay'), el('span', 'count', '7 dagen'));
    const lead = el('p', 'replay-lead', 'Alle swarms van de afgelopen zeven dagen. Kies een swarm en speel de tijdlijn terug.');
    const list = el('div', 'replay-list');
    list.setAttribute('role', 'list');
    listBlock.append(listHead, lead, list);

    const playerBlock = el('section', 'block replay-player-block');
    playerBlock.hidden = true;
    const back = el('button', 'btn btn-secondary btn-sm replay-back', '← Alle swarms');
    back.type = 'button';
    back.addEventListener('click', closeReplay);
    const pTitle = el('h2', 'replay-title', '');
    const pSub = el('p', 'replay-sub', '');
    const titles = el('div', 'replay-player-titles');
    titles.append(pTitle, pSub);
    const pHead = el('div', 'replay-player-head');
    pHead.append(back, titles);
    const summary = el('p', 'replay-summary', '');

    const card = el('div', 'card replay-card-player');
    const stage = el('div', 'replay-stage');
    const orch = el('div', 'replay-orch');
    const orchDot = el('span', 'dot s-running');
    const orchName = el('strong', '', 'Buffy');
    const orchLabel = el('span', 'replay-orch-label', 'Orchestrator');
    orch.append(orchDot, orchName, orchLabel);
    const agentWrap = el('div', 'replay-stage-agents');
    stage.append(orch, agentWrap);

    const controls = el('div', 'replay-controls');
    const playBtn = el('button', 'btn replay-play', 'Speel');
    playBtn.type = 'button';
    playBtn.setAttribute('aria-label', 'Afspelen');
    playBtn.addEventListener('click', toggleReplayPlay);
    const speedWrap = el('div', 'replay-speeds');
    speedWrap.setAttribute('role', 'group');
    speedWrap.setAttribute('aria-label', 'Snelheid');
    const speedBtns = new Map();
    for (const speed of REPLAY_SPEEDS) {
      const btn = el('button', 'replay-speed', `${speed}x`);
      btn.type = 'button';
      btn.setAttribute('aria-pressed', String(speed === replay.speed));
      btn.addEventListener('click', () => setReplaySpeed(speed));
      speedBtns.set(speed, btn);
      speedWrap.append(btn);
    }
    const clock = el('span', 'replay-clock mono', '00:00 / 00:00');
    controls.append(playBtn, speedWrap, clock);

    const timeline = el('div', 'replay-timeline');
    const track = el('div', 'replay-track');
    const progress = el('div', 'replay-progress');
    const markers = el('div', 'replay-markers');
    const range = el('input', 'replay-range');
    range.type = 'range';
    range.min = '0';
    range.max = '1000';
    range.step = '1';
    range.value = '0';
    range.setAttribute('aria-label', 'Tijdlijnpositie');
    range.addEventListener('input', () => {
      if (!replay.selected) return;
      replay.playhead = (Number(range.value) / 1000) * Math.max(1, replay.selected.durationMs);
      renderReplayAt();
    });
    track.append(progress, markers);
    const legend = el('div', 'replay-legend');
    for (const [cls, text] of [['spawn', 'Subagent'], ['turn', 'Turn'], ['error', 'Fout'], ['block', 'Blokkade'], ['queue', 'Wachtrij']]) {
      const item = el('span', 'replay-legend-item');
      item.append(el('span', `replay-dot ${cls}`), document.createTextNode(text));
      legend.append(item);
    }
    const nowLine = el('p', 'replay-now', '');
    nowLine.setAttribute('role', 'status');
    timeline.append(track, range, legend, nowLine);

    const stats = el('div', 'replay-stats');
    const statRefs = {};
    for (const [key, label] of [['turns', 'Turns'], ['agents', 'Subagents'], ['errors', 'Fouten'], ['blocks', 'Blokkades'], ['queues', 'Wachtrij'], ['elapsed', 'Verstreken']]) {
      const box = el('div', 'replay-stat');
      const value = el('strong', 'replay-stat-value', '0');
      box.append(value, el('span', 'replay-stat-label', label));
      stats.append(box);
      statRefs[key] = value;
    }
    card.append(stage, controls, timeline, stats);

    const cols = el('div', 'replay-cols');
    const feedBlock = el('section', 'block replay-feed-block');
    const feedHead = el('h3', '', 'Gebeurtenissen');
    const feed = el('ol', 'replay-feed');
    feedBlock.append(feedHead, feed);
    const agentBlock = el('section', 'block replay-agents-block');
    const agentHead = el('h3', '', 'Subagents');
    const agentList = el('ul', 'replay-agent-list');
    agentBlock.append(agentHead, agentList);
    cols.append(feedBlock, agentBlock);

    playerBlock.append(pHead, summary, card, cols);
    const note = el('p', 'replay-note', '');
    note.hidden = true;
    panel.replaceChildren(listBlock, playerBlock, note);
    replay.ui = {
      listBlock, list, playerBlock, back, pTitle, pSub, summary, card, stage, orch, orchDot, orchLabel, agentWrap,
      playBtn, speedWrap, speedBtns, clock, track, progress, markers, range, legend, nowLine, stats, statRefs,
      feed, agentList, agentBlock, feedBlock, note,
    };
    renderReplayList();
  }

  function renderReplayList() {
    const u = replay.ui;
    if (!u.list) return;
    if (replay.listLoading && !replay.list.length) {
      u.list.replaceChildren(el('p', 'replay-note', 'Swarms laden…'));
      return;
    }
    if (replay.listError && !replay.list.length) {
      const box = el('p', 'replay-note replay-note-err', replay.listError);
      const retry = el('button', 'btn btn-secondary btn-sm', 'Opnieuw proberen');
      retry.type = 'button';
      retry.addEventListener('click', () => loadReplayList(true));
      box.append(' ', retry);
      u.list.replaceChildren(box);
      return;
    }
    if (!replay.list.length) {
      u.list.replaceChildren(el('p', 'replay-note', 'Nog geen swarms in de afgelopen zeven dagen. Zodra de brug een swarm met subagents ziet, verschijnt die hier.'));
      return;
    }
    u.list.replaceChildren();
    for (const r of replay.list) {
      const card = el('button', 'replay-item');
      card.type = 'button';
      card.setAttribute('role', 'listitem');
      card.setAttribute('data-replay', r.id);
      card.addEventListener('click', () => openReplay(r.id));
      const top = el('span', 'replay-item-top');
      top.append(el('span', 'replay-item-title', r.title || 'Swarm'));
      top.append(el('span', replayStatusClass(r.status), replayStatusLabel(r.status)));
      const sub = el('span', 'replay-item-sub', [replayDateTime(r.startedAtMs), r.device, r.model].filter(Boolean).join(' · '));
      const summary = el('span', 'replay-item-summary', replaySummaryLine(r));
      const tags = el('span', 'replay-item-tags');
      if (r.agentCount) tags.append(el('span', 'replay-tag', `${r.agentCount} subagent${r.agentCount === 1 ? '' : 's'}`));
      if (r.turns) tags.append(el('span', 'replay-tag', `${r.turns} turn${r.turns === 1 ? '' : 's'}`));
      if (r.errors) tags.append(el('span', 'replay-tag tag-error', `${r.errors} fout${r.errors === 1 ? '' : 'en'}`));
      if (r.blocks) tags.append(el('span', 'replay-tag tag-block', `${r.blocks} blokkade${r.blocks === 1 ? '' : 's'}`));
      if (r.queues) tags.append(el('span', 'replay-tag tag-queue', `${r.queues} wachtrij`));
      tags.append(el('span', 'replay-tag tag-duration', formatDuration(r.durationMs)));
      card.append(top, sub, summary, tags);
      u.list.append(card);
    }
  }

  async function loadReplayList(force) {
    if (replay.listLoading) return;
    if (!force && replay.list.length && Date.now() - replay.listAt < 15000) return;
    replay.listLoading = true;
    replay.listError = '';
    if (!replay.list.length) renderReplayList();
    try {
      const res = await fetch('/api/replays', { cache: 'no-store' });
      if (res.status === 401) {
        location.href = '/pair';
        return;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      replay.list = Array.isArray(data.replays) ? data.replays : [];
      replay.listAt = Date.now();
    } catch (err) {
      replay.listError = 'Replay-lijst niet geladen.';
    } finally {
      replay.listLoading = false;
      if (!replay.selected) renderReplayList();
    }
  }

  function updateReplayHash() {
    if (activeTab === 'replay') setHash('replay', replayRequestId || null);
  }

  async function openReplay(id) {
    ensureReplayBuilt();
    stopReplayPlayback();
    replayRequestId = id;
    replay.loading = true;
    replay.error = '';
    replay.selected = null;
    replay.playhead = 0;
    replay.feedCount = -1;
    updateReplayHash();
    const u = replay.ui;
    u.listBlock.hidden = true;
    u.playerBlock.hidden = true;
    u.note.hidden = false;
    u.note.className = 'replay-note';
    u.note.textContent = 'Replay laden…';
    try {
      const segments = String(id).split('/').map(encodeURIComponent).join('/');
      const res = await fetch(`/api/replay/${segments}`, { cache: 'no-store' });
      if (res.status === 401) {
        location.href = '/pair';
        return;
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.replay) throw new Error(data.error || `HTTP ${res.status}`);
      if (replayRequestId !== id) return;
      const r = data.replay;
      r.events = (Array.isArray(r.events) ? r.events : []).slice().sort((a, b) => (a.t - b.t));
      const first = r.events.length ? Number(r.events[0].t) : Number(r.startedAtMs);
      const last = r.events.length ? Number(r.events[r.events.length - 1].t) : Number(r.endedAtMs);
      r.startedAtMs = Number(r.startedAtMs) || first;
      r.endedAtMs = Number(r.endedAtMs) || last;
      r.durationMs = Math.max(1000, r.endedAtMs - r.startedAtMs);
      replay.selected = r;
      replay.speed = r.durationMs > 20 * 60 * 1000 ? 16 : 4;
      replay.playhead = 0;
      replay.loading = false;
      replay.feedCount = -1;
      renderReplayPlayer();
      playReplay();
    } catch (err) {
      if (replayRequestId !== id) return;
      replay.loading = false;
      replay.error = err.message || 'Replay niet geladen.';
      u.note.hidden = false;
      u.note.className = 'replay-note replay-note-err';
      u.note.textContent = `Replay niet geladen: ${replay.error}`;
    }
  }

  function closeReplay() {
    stopReplayPlayback();
    replayRequestId = '';
    replay.selected = null;
    replay.playhead = 0;
    replay.error = '';
    updateReplayHash();
    const u = replay.ui;
    u.playerBlock.hidden = true;
    u.listBlock.hidden = false;
    u.note.hidden = true;
    renderReplayList();
    loadReplayList(true);
  }

  function setReplaySpeed(speed) {
    replay.speed = speed;
    for (const [value, btn] of replay.ui.speedBtns || []) btn.setAttribute('aria-pressed', String(value === speed));
  }

  function updatePlayButton() {
    const u = replay.ui;
    if (!u.playBtn) return;
    const atEnd = replay.selected && replay.playhead >= replay.selected.durationMs;
    const label = replay.playing ? 'Pauze' : (atEnd ? 'Opnieuw' : 'Speel');
    if (u.playBtn.textContent !== label) u.playBtn.textContent = label;
    u.playBtn.setAttribute('aria-label', replay.playing ? 'Pauzeren' : 'Afspelen');
    u.playBtn.classList.toggle('is-playing', replay.playing);
  }
  function stopReplayPlayback() {
    replay.playing = false;
    replay.lastTs = 0;
    if (replay.raf) cancelAnimationFrame(replay.raf);
    replay.raf = 0;
    updatePlayButton();
  }
  function replayTick(ts) {
    if (!replay.playing || !replay.selected) return;
    const dt = replay.lastTs ? Math.min(250, ts - replay.lastTs) : 0;
    replay.lastTs = ts;
    const dur = Math.max(1, replay.selected.durationMs);
    replay.playhead = Math.min(dur, replay.playhead + dt * replay.speed);
    if (replay.playhead >= dur) {
      replay.playhead = dur;
      replay.playing = false;
      replay.lastTs = 0;
    }
    renderReplayAt();
    if (replay.playing) replay.raf = requestAnimationFrame(replayTick);
    else {
      replay.raf = 0;
      updatePlayButton();
    }
  }
  function playReplay() {
    if (!replay.selected || replay.playing) return;
    if (replay.playhead >= replay.selected.durationMs) {
      replay.playhead = 0;
      replay.feedCount = -1;
    }
    replay.playing = true;
    replay.lastTs = 0;
    updatePlayButton();
    if (replay.raf) cancelAnimationFrame(replay.raf);
    replay.raf = requestAnimationFrame(replayTick);
  }
  function toggleReplayPlay() {
    if (!replay.selected) return;
    if (replay.playing) stopReplayPlayback();
    else playReplay();
  }

  function renderReplayPlayer() {
    const r = replay.selected;
    const u = replay.ui;
    if (!r || !u.playerBlock) return;
    u.listBlock.hidden = true;
    u.note.hidden = true;
    u.playerBlock.hidden = false;
    u.pTitle.textContent = r.title || 'Swarm';
    u.pSub.textContent = [replayStatusLabel(r.status), replayDateTime(r.startedAtMs), r.device, r.model].filter(Boolean).join(' · ');
    u.summary.textContent = replaySummaryLine(r);
    for (const [speed, btn] of u.speedBtns) btn.setAttribute('aria-pressed', String(speed === replay.speed));
    const dur = Math.max(1, r.durationMs);
    u.markers.replaceChildren();
    for (const ev of r.events) {
      if (!['spawn', 'turn', 'error', 'block', 'queue'].includes(ev.type)) continue;
      const marker = el('button', `replay-marker replay-dot ${ev.type}`);
      marker.type = 'button';
      const pct = Math.max(0, Math.min(100, ((ev.t - r.startedAtMs) / dur) * 100));
      marker.style.left = `${pct.toFixed(2)}%`;
      const label = `${replayOffset(ev.t - r.startedAtMs)} · ${replayEventText(ev)}`;
      marker.setAttribute('aria-label', label);
      marker.title = label;
      marker.addEventListener('click', () => {
        replay.playhead = Math.max(0, Math.min(dur, ev.t - r.startedAtMs));
        replay.feedCount = -1;
        renderReplayAt();
      });
      u.markers.append(marker);
    }
    u.agentWrap.replaceChildren();
    u.feed.replaceChildren();
    u.agentList.replaceChildren();
    replay.feedCount = -1;
    for (const ev of r.events) {
      if (ev.type !== 'spawn') continue;
      const key = ev.agent || ev.name || '';
      const hue = hashString(`${r.id}|${key}`) % 360;
      const tile = el('div', 'replay-agent');
      tile.style.setProperty('--agent-hue', String(hue));
      tile.dataset.agent = key;
      const dot = el('span', 'dot s-open');
      const name = el('strong', 'replay-agent-name', ev.name || key || 'Subagent');
      const meta = el('span', 'replay-agent-meta', [ev.wave ? `Golf ${ev.wave}` : '', ev.turn ? `na turn ${ev.turn}` : ''].filter(Boolean).join(' · '));
      tile.append(dot, name, meta);
      tile._ev = ev;
      tile._dot = dot;
      u.agentWrap.append(tile);
      const row = el('li', 'replay-agent-row');
      row.dataset.agent = key;
      const rowDot = el('span', 'dot s-open');
      const rowMeta = el('span', 'replay-agent-meta', '');
      row.append(rowDot, el('strong', '', ev.name || key || 'Subagent'), rowMeta);
      row._ev = ev;
      row._dot = rowDot;
      row._meta = rowMeta;
      u.agentList.append(row);
    }
    if (!u.agentList.children.length) u.agentList.append(el('li', 'replay-agent-empty', 'Geen subagents in deze swarm.'));
    updatePlayButton();
    renderReplayAt();
  }

  function renderReplayAt() {
    const r = replay.selected;
    const u = replay.ui;
    if (!r || !u.playerBlock || !u.range) return;
    const dur = Math.max(1, r.durationMs);
    const offset = Math.max(0, Math.min(dur, replay.playhead));
    const t = r.startedAtMs + offset;
    const pct = Math.max(0, Math.min(1, offset / dur));
    u.progress.style.transform = `scaleX(${pct})`;
    if (document.activeElement !== u.range) u.range.value = String(Math.round(pct * 1000));
    setText(u.clock, `${replayClock(offset)} / ${replayClock(dur)}`);
    let turns = 0, agents = 0, errors = 0, blocks = 0, queues = 0;
    const visible = [];
    for (const ev of r.events) {
      if (ev.t > t) break;
      visible.push(ev);
      if (ev.type === 'turn') turns += 1;
      else if (ev.type === 'spawn') agents += 1;
      else if (ev.type === 'error') errors += 1;
      else if (ev.type === 'block') blocks += 1;
      else if (ev.type === 'queue') queues += 1;
    }
    setText(u.statRefs.turns, String(turns));
    setText(u.statRefs.agents, `${agents}/${r.agentCount || agents}`);
    setText(u.statRefs.errors, String(errors));
    setText(u.statRefs.blocks, String(blocks));
    setText(u.statRefs.queues, String(queues));
    setText(u.statRefs.elapsed, replayOffset(offset));
    const endT = r.endedAtMs;
    const ended = r.status !== 'live';
    u.orchDot.className = `dot ${offset >= dur ? 's-done' : 's-running'}`;
    u.orch.classList.toggle('is-live', !(ended && offset >= dur));
    for (const tile of u.agentWrap.children) {
      const ev = tile._ev;
      if (!ev) continue;
      const spawned = ev.t <= t;
      tile.hidden = !spawned;
      if (!spawned) continue;
      const failed = ['failed', 'error', 'blocked'].includes(String(ev.status || '').toLowerCase());
      const activeUntil = ev.dur ? Math.min(endT, ev.t + ev.dur) : endT;
      const active = !failed && t < activeUntil;
      tile.classList.toggle('is-active', active);
      tile.classList.toggle('is-failed', failed);
      if (tile._dot) tile._dot.className = `dot ${failed ? 's-blocked' : active ? 's-running' : 's-done'}`;
      if (tile._meta) {
        const metaText = [ev.wave ? `Golf ${ev.wave}` : '', ev.turn ? `na turn ${ev.turn}` : '', ev.dur ? formatDuration(ev.dur) : ''].filter(Boolean).join(' · ');
        setText(tile._meta, metaText);
      }
    }
    for (const row of u.agentList.children) {
      const ev = row._ev;
      if (!ev) continue;
      const spawned = ev.t <= t;
      row.hidden = !spawned;
      if (!spawned) continue;
      const failed = ['failed', 'error', 'blocked'].includes(String(ev.status || '').toLowerCase());
      const activeUntil = ev.dur ? Math.min(endT, ev.t + ev.dur) : endT;
      const active = !failed && t < activeUntil;
      if (row._dot) row._dot.className = `dot ${failed ? 's-blocked' : active ? 's-running' : 's-done'}`;
      if (row._meta) {
        const metaText = [`+${replayOffset(ev.t - r.startedAtMs)}`, ev.role || 'subagent', ev.wave ? `golf ${ev.wave}` : '', ev.turn ? `turn ${ev.turn}` : '', ev.dur ? formatDuration(ev.dur) : ''].filter(Boolean).join(' · ');
        setText(row._meta, metaText);
      }
    }
    if (visible.length !== replay.feedCount) {
      replay.feedCount = visible.length;
      u.feed.replaceChildren();
      const startIdx = Math.max(0, visible.length - 140);
      for (let i = startIdx; i < visible.length; i++) {
        const ev = visible[i];
        const li = el('li', `replay-feed-item feed-${ev.type}`);
        li.append(el('time', 'replay-feed-time mono', `+${replayOffset(ev.t - r.startedAtMs)}`));
        const body = el('span', 'replay-feed-body');
        body.append(el('span', `replay-dot ${ev.type}`), el('span', 'replay-feed-text', replayEventText(ev)));
        li.append(body);
        u.feed.append(li);
      }
      if (u.feed.lastElementChild) u.feed.lastElementChild.classList.add('is-latest');
      u.feedBlock.scrollTop = u.feedBlock.scrollHeight;
    }
    const last = visible.length ? visible[visible.length - 1] : null;
    setText(u.nowLine, last ? `Nu · +${replayOffset(last.t - r.startedAtMs)} · ${replayEventText(last)}` : 'Nog geen gebeurtenis op dit punt.');
  }

  function syncReplay() {
    ensureReplayBuilt();
    const u = replay.ui;
    if (!u.listBlock) return;
    if (replay.selected) {
      u.listBlock.hidden = true;
      u.playerBlock.hidden = false;
      return;
    }
    if (!replay.loading) {
      u.listBlock.hidden = false;
      u.playerBlock.hidden = true;
    }
    renderReplayList();
  }

  /* ---------- Ambient three.js particle field ---------- */

  function initBackground() {
    const canvas = $('bg-canvas');
    if (!canvas || !window.THREE) return;
    let renderer;
    try {
      renderer = new window.THREE.WebGLRenderer({ canvas, alpha: true, antialias: false, powerPreference: 'low-power' });
    } catch {
      return;
    }
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
    const scene = new window.THREE.Scene();
    const camera = new window.THREE.PerspectiveCamera(60, 1, 0.1, 100);
    camera.position.z = 14;
    const count = 90;
    const rng = mulberry32(0x5eed);
    const positions = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      positions[i * 3] = (rng() - 0.5) * 26;
      positions[i * 3 + 1] = (rng() - 0.5) * 16;
      positions[i * 3 + 2] = (rng() - 0.5) * 10;
    }
    const geo = new window.THREE.BufferGeometry();
    geo.setAttribute('position', new window.THREE.BufferAttribute(positions, 3));
    const mat = new window.THREE.PointsMaterial({ color: 0x8fe3a8, size: 0.07, transparent: true, opacity: 0.55, depthWrite: false, blending: window.THREE.AdditiveBlending });
    const points = new window.THREE.Points(geo, mat);
    scene.add(points);
    const pairs = [];
    for (let i = 0; i < count; i++) {
      for (let j = i + 1; j < count; j++) {
        const dx = positions[i * 3] - positions[j * 3];
        const dy = positions[i * 3 + 1] - positions[j * 3 + 1];
        const dz = positions[i * 3 + 2] - positions[j * 3 + 2];
        if (dx * dx + dy * dy + dz * dz < 9) pairs.push([i, j]);
      }
    }
    const linePositions = new Float32Array(pairs.length * 6);
    pairs.forEach(([i, j], k) => {
      linePositions[k * 6] = positions[i * 3];
      linePositions[k * 6 + 1] = positions[i * 3 + 1];
      linePositions[k * 6 + 2] = positions[i * 3 + 2];
      linePositions[k * 6 + 3] = positions[j * 3];
      linePositions[k * 6 + 4] = positions[j * 3 + 1];
      linePositions[k * 6 + 5] = positions[j * 3 + 2];
    });
    const lineGeo = new window.THREE.BufferGeometry();
    lineGeo.setAttribute('position', new window.THREE.BufferAttribute(linePositions, 3));
    const lineMat = new window.THREE.LineBasicMaterial({ color: 0x6fd6c0, transparent: true, opacity: 0.14, depthWrite: false, blending: window.THREE.AdditiveBlending });
    const lines = new window.THREE.LineSegments(lineGeo, lineMat);
    scene.add(lines);
    function resize() {
      const w = window.innerWidth;
      const h = window.innerHeight;
      renderer.setSize(w, h, false);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
    }
    resize();
    window.addEventListener('resize', resize);
    let running = false;
    let rafId = 0;
    function draw(t) {
      points.rotation.y = t * 0.00003;
      points.rotation.x = Math.sin(t * 0.00002) * 0.08;
      lines.rotation.copy(points.rotation);
      renderer.render(scene, camera);
    }
    function loop(t) {
      if (!running) return;
      draw(t);
      rafId = requestAnimationFrame(loop);
    }
    function start() {
      if (running || reduceMotion.matches || document.hidden) return;
      running = true;
      rafId = requestAnimationFrame(loop);
    }
    function stop() {
      running = false;
      cancelAnimationFrame(rafId);
    }
    draw(0);
    if (!reduceMotion.matches) start();
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) stop();
      else start();
    });
    if (reduceMotion.addEventListener) {
      reduceMotion.addEventListener('change', () => {
        if (reduceMotion.matches) {
          stop();
          draw(0);
        } else start();
      });
    }
  }

  /* ---------- Share card (canvas PNG) and device pairing ---------- */

  const CARD_W = 1080;
  const CARD_H = 1350;
  const CARD_STATUS = { working: 'Bezig', running: 'Bezig', done: 'Klaar', idle: 'Wacht', blocked: 'Geblokkeerd' };

  function cardShortTitle(text) {
    let value = String(text || '').replace(/[`*_#>\[\]]/g, '').replace(/\s+/g, ' ').trim();
    for (const separator of [' - ', ' — ', ' – ', ' | ', ': ']) {
      if (value.includes(separator)) {
        value = value.split(separator)[0];
        break;
      }
    }
    const words = value.split(/\s+/).filter(Boolean).slice(0, 4);
    let out = words.join(' ').replace(/^[.,;:!?\- ]+|[.,;:!?\- ]+$/g, '');
    if (out.length > 34) out = `${out.slice(0, 33).trimEnd()}…`;
    return out || 'Swarm run';
  }

  function normalizeCardUsage(value) {
    if (!value || typeof value !== 'object') return null;
    const out = {};
    let any = false;
    for (const field of ['inputTokens', 'outputTokens', 'cachedInputTokens', 'reasoningOutputTokens', 'totalTokens', 'costUsd']) {
      const number = Number(value[field]);
      if (Number.isFinite(number) && number >= 0) {
        out[field] = number;
        any = true;
      }
    }
    if (!any || !Number.isFinite(out.totalTokens)) return null;
    return out;
  }

  function shortAgentRole(role) {
    const text = String(role || '').replace(/\s*·\s*[^·]+$/, '').trim();
    if (/orchestrator/i.test(text)) return 'Orchestrator';
    const match = text.match(/^Subagent,\s*(.+)$/i);
    if (match) return match[1].trim();
    return text || 'Agent';
  }

  function cardAgentsFromState() {
    return (state.members || []).map((member) => ({
      id: member.id,
      name: member.name || member.id,
      role: member.role || '',
      status: memberStatus(member),
      orchestrator: isOrch(member),
    }));
  }

  function getShareRuns() {
    if (!state) return [];
    if (Array.isArray(state.runs) && state.runs.length) {
      return state.runs.map((run, index) => ({
        id: run.id || run.runId || `run-${index + 1}`,
        title: run.title || state.title || 'Swarm run',
        shortTitle: run.shortTitle || cardShortTitle(run.title || state.title),
        status: run.status || state.status || 'live',
        startedAt: run.startedAt || state.startedAt || '',
        finishedAt: run.finishedAt || null,
        usage: normalizeCardUsage(run.usage || run.tokens),
        agents: Array.isArray(run.agents) && run.agents.length
          ? run.agents.map((agent) => ({
              id: agent.id || agent.name,
              name: agent.name || agent.id || 'Agent',
              role: agent.role || '',
              status: agent.status || '',
              orchestrator: !!agent.orchestrator || /orchestrator/i.test(String(agent.role || '')),
            }))
          : cardAgentsFromState(),
      }));
    }
    return [{
      id: state.runId || 'run',
      title: state.title || 'Swarm run',
      shortTitle: state.shortTitle || cardShortTitle(state.title),
      status: state.status || 'live',
      startedAt: state.startedAt || '',
      finishedAt: state.finishedAt || null,
      usage: normalizeCardUsage(state.usage || state.tokens),
      agents: cardAgentsFromState(),
    }];
  }

  function formatTokenNumber(value) {
    const number = Number(value);
    if (!Number.isFinite(number)) return '';
    if (number >= 1e9) return `${(number / 1e9).toLocaleString('nl-NL', { maximumFractionDigits: 2 })} mld`;
    return Math.round(number).toLocaleString('nl-NL');
  }

  function formatCardDate(iso) {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return '';
    return date.toLocaleString('nl-NL', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  }

  function roundRectPath(ctx, x, y, width, height, radius) {
    const r = Math.min(radius, width / 2, height / 2);
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + width, y, x + width, y + height, r);
    ctx.arcTo(x + width, y + height, x, y + height, r);
    ctx.arcTo(x, y + height, x, y, r);
    ctx.arcTo(x, y, x + width, y, r);
    ctx.closePath();
  }

  function drawHexPath(ctx, cx, cy, radius) {
    ctx.beginPath();
    for (let i = 0; i < 6; i++) {
      const angle = (Math.PI / 180) * (-90 + i * 60);
      const x = cx + radius * Math.cos(angle);
      const y = cy + radius * Math.sin(angle);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.closePath();
  }

  function drawCardAvatar(ctx, id, cx, cy, size) {
    const rng = mulberry32(hashString(String(id || 'agent')));
    const hue = Math.floor(rng() * 360);
    const hue2 = (hue + 35 + Math.floor(rng() * 70)) % 360;
    const base = `hsl(${hue} 78% 58%)`;
    const dark = `hsl(${hue} 62% 34%)`;
    const light = `hsl(${hue2} 88% 72%)`;
    const eye = 'hsl(48 100% 88%)';
    const cells = [];
    for (let y = 0; y < 9; y++) {
      for (let x = 0; x < 5; x++) {
        const dx = x - 4;
        const dy = y - 4;
        const dist = Math.sqrt(dx * dx + dy * dy);
        let on = rng() < 0.42;
        if (dist > 4.2) on = false;
        if (dist < 2.2) on = true;
        if (!on) continue;
        const r = rng();
        const color = r < 0.28 ? dark : r < 0.52 ? light : base;
        cells.push({ x, y, color });
        if (x !== 4) cells.push({ x: 8 - x, y, color });
      }
    }
    const eyeY = 3 + Math.floor(rng() * 2);
    cells.push({ x: 2, y: eyeY, color: eye }, { x: 6, y: eyeY, color: eye });
    cells.push({ x: 3, y: 6, color: dark }, { x: 4, y: 6, color: dark }, { x: 5, y: 6, color: dark });
    ctx.save();
    roundRectPath(ctx, cx - size / 2, cy - size / 2, size, size, size * 0.18);
    ctx.fillStyle = 'rgba(255,255,255,0.05)';
    ctx.fill();
    ctx.strokeStyle = base;
    ctx.lineWidth = Math.max(1.5, size * 0.035);
    ctx.stroke();
    const cell = (size * 0.82) / 9;
    const ox = cx - cell * 4.5;
    const oy = cy - cell * 4.5;
    for (const item of cells) {
      ctx.fillStyle = item.color;
      ctx.fillRect(ox + item.x * cell, oy + item.y * cell, Math.ceil(cell), Math.ceil(cell));
    }
    ctx.restore();
  }

  function wrapCanvasText(ctx, text, maxWidth, maxLines) {
    const words = String(text || '').split(/\s+/).filter(Boolean);
    const lines = [];
    let current = '';
    for (const word of words) {
      const next = current ? `${current} ${word}` : word;
      if (ctx.measureText(next).width <= maxWidth) {
        current = next;
        continue;
      }
      if (current) lines.push(current);
      current = word;
      if (lines.length === maxLines) break;
    }
    if (current && lines.length < maxLines) lines.push(current);
    if (lines.length === maxLines && words.join(' ').length > lines.join(' ').length) {
      let last = lines[maxLines - 1];
      while (last.length > 1 && ctx.measureText(`${last}…`).width > maxWidth) last = last.slice(0, -1);
      lines[maxLines - 1] = `${last.replace(/…$/, '')}…`;
    }
    return lines.length ? lines : [''];
  }

  function fitCanvasTitle(ctx, text, maxWidth, maxLines) {
    for (const size of [88, 80, 72, 64, 56]) {
      ctx.font = `700 ${size}px "Segoe UI", system-ui, sans-serif`;
      const lines = wrapCanvasText(ctx, text, maxWidth, maxLines);
      if (lines.length <= maxLines && !lines[lines.length - 1].endsWith('…')) return { size, lines };
    }
    ctx.font = '700 56px "Segoe UI", system-ui, sans-serif';
    return { size: 56, lines: wrapCanvasText(ctx, text, maxWidth, maxLines) };
  }

  function drawShareCard(canvas, data) {
    canvas.width = CARD_W;
    canvas.height = CARD_H;
    const ctx = canvas.getContext('2d');
    const W = CARD_W;
    const H = CARD_H;
    const bg = ctx.createLinearGradient(0, 0, W, H);
    bg.addColorStop(0, '#0b0d0c');
    bg.addColorStop(0.55, '#101712');
    bg.addColorStop(1, '#0a0f0c');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, W, H);
    const glow = ctx.createRadialGradient(180, 120, 0, 180, 120, 720);
    glow.addColorStop(0, 'rgba(134,227,154,0.20)');
    glow.addColorStop(1, 'rgba(134,227,154,0)');
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, W, H);
    const glow2 = ctx.createRadialGradient(900, 1180, 0, 900, 1180, 520);
    glow2.addColorStop(0, 'rgba(95,215,224,0.10)');
    glow2.addColorStop(1, 'rgba(95,215,224,0)');
    ctx.fillStyle = glow2;
    ctx.fillRect(0, 0, W, H);

    ctx.save();
    ctx.strokeStyle = 'rgba(134,227,154,0.045)';
    ctx.lineWidth = 1.5;
    const patternR = 54;
    const hstep = Math.sqrt(3) * patternR;
    const vstep = 1.5 * patternR;
    for (let row = -1; row < 18; row++) {
      for (let col = -1; col < 14; col++) {
        drawHexPath(ctx, col * hstep + (row % 2 ? hstep / 2 : 0), row * vstep, patternR);
        ctx.stroke();
      }
    }
    ctx.restore();

    ctx.save();
    roundRectPath(ctx, 28, 28, W - 56, H - 56, 34);
    ctx.strokeStyle = 'rgba(134,227,154,0.22)';
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.restore();

    ctx.save();
    ctx.fillStyle = '#86e39a';
    ctx.beginPath();
    ctx.arc(84, 86, 8, 0, Math.PI * 2);
    ctx.fill();
    ctx.font = '700 20px "Segoe UI", system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText('SWARM RUN', 104, 87);
    const statusDone = data.status === 'done';
    const statusText = statusDone ? 'KLAAR' : 'LIVE';
    const statusColor = statusDone ? '#5fd7e0' : '#86e39a';
    ctx.font = '700 18px "Segoe UI", system-ui, sans-serif';
    const statusWidth = ctx.measureText(statusText).width;
    const pillW = statusWidth + 52;
    const pillX = W - 72 - pillW;
    const pillY = 64;
    roundRectPath(ctx, pillX, pillY, pillW, 44, 22);
    ctx.fillStyle = 'rgba(134,227,154,0.08)';
    ctx.fill();
    ctx.strokeStyle = 'rgba(134,227,154,0.35)';
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.fillStyle = statusColor;
    ctx.beginPath();
    ctx.arc(pillX + 22, pillY + 22, 6, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#dbe4dd';
    ctx.textAlign = 'left';
    ctx.fillText(statusText, pillX + 36, pillY + 23);
    const dateText = formatCardDate(data.startedAt || data.finishedAt);
    if (dateText) {
      ctx.font = '500 18px "Segoe UI", system-ui, sans-serif';
      ctx.fillStyle = '#8fa096';
      ctx.textAlign = 'right';
      ctx.fillText(dateText, W - 72, 132);
    }
    ctx.restore();

    const titleText = data.shortTitle || cardShortTitle(data.title);
    const titleFit = fitCanvasTitle(ctx, titleText, W - 144, 2);
    ctx.save();
    ctx.font = `700 ${titleFit.size}px "Segoe UI", system-ui, sans-serif`;
    ctx.fillStyle = '#f2f5f1';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    let titleY = 188;
    for (const line of titleFit.lines) {
      ctx.fillText(line, 72, titleY);
      titleY += titleFit.size * 1.08;
    }
    ctx.restore();

    const tokens = data.tokens;
    const tokenLabelY = 392;
    ctx.save();
    ctx.font = '700 20px "Segoe UI", system-ui, sans-serif';
    ctx.fillStyle = '#8fa096';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    ctx.fillText('TOKENS USED', 72, tokenLabelY);
    const total = tokens && Number.isFinite(Number(tokens.totalTokens)) ? Number(tokens.totalTokens) : null;
    if (total !== null) {
      const totalText = formatTokenNumber(total);
      let fontSize = 104;
      ctx.font = `700 ${fontSize}px "Segoe UI", system-ui, sans-serif`;
      while (ctx.measureText(totalText).width > W - 144 && fontSize > 56) {
        fontSize -= 6;
        ctx.font = `700 ${fontSize}px "Segoe UI", system-ui, sans-serif`;
      }
      ctx.fillStyle = '#86e39a';
      ctx.fillText(totalText, 72, tokenLabelY + 108);
      const parts = [];
      if (Number.isFinite(Number(tokens.inputTokens))) parts.push(`IN ${formatTokenNumber(tokens.inputTokens)}`);
      if (Number.isFinite(Number(tokens.outputTokens))) parts.push(`OUT ${formatTokenNumber(tokens.outputTokens)}`);
      if (Number.isFinite(Number(tokens.cachedInputTokens))) parts.push(`CACHED ${formatTokenNumber(tokens.cachedInputTokens)}`);
      if (Number.isFinite(Number(tokens.reasoningOutputTokens))) parts.push(`REASONING ${formatTokenNumber(tokens.reasoningOutputTokens)}`);
      ctx.font = '500 21px "Segoe UI", system-ui, sans-serif';
      ctx.fillStyle = '#b6c0b8';
      ctx.fillText(parts.join('  ·  ') || 'Totaal uit de Freebuff-run', 72, tokenLabelY + 158);
    } else {
      ctx.fillStyle = '#8fa096';
      ctx.font = '700 104px "Segoe UI", system-ui, sans-serif';
      ctx.fillText('—', 72, tokenLabelY + 108);
      ctx.font = '500 24px "Segoe UI", system-ui, sans-serif';
      ctx.fillStyle = '#b6c0b8';
      ctx.fillText('Tokens niet beschikbaar in deze run', 72, tokenLabelY + 158);
    }
    ctx.restore();

    ctx.save();
    ctx.strokeStyle = 'rgba(134,227,154,0.16)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(72, 588);
    ctx.lineTo(W - 72, 588);
    ctx.stroke();
    ctx.restore();

    const agents = Array.isArray(data.agents) ? data.agents : [];
    ctx.save();
    ctx.font = '700 20px "Segoe UI", system-ui, sans-serif';
    ctx.fillStyle = '#8fa096';
    ctx.textAlign = 'left';
    ctx.fillText('AGENTS', 72, 636);
    ctx.textAlign = 'right';
    ctx.fillStyle = '#86e39a';
    ctx.fillText(`${agents.length} ${agents.length === 1 ? 'AGENT' : 'AGENTS'}`, W - 72, 636);
    ctx.restore();

    const centerAgent = agents.find((agent) => agent.orchestrator) || null;
    const center = centerAgent || { id: 'swarm', name: 'Swarm', role: 'Orchestrator', status: data.status === 'done' ? 'done' : 'working', orchestrator: true };
    const subsAll = agents.filter((agent) => agent !== centerAgent && !agent.orchestrator);
    const subs = subsAll.slice(0, 12);
    const extra = subsAll.length - subs.length;
    const CX = W / 2;
    const CY = 960;
    const R_CENTER = 68;
    const R_SUB = 68;
    const D1 = Math.sqrt(3) * R_SUB + 4;
    const D2 = D1 * 2;
    const ring1 = [-90, -30, 30, 90, 150, 210];
    const ring2 = [-90, -60, -30, 0, 30, 60, 90, 120, 150, 180, 210, 240];
    const positions = subs.map((agent, index) => {
      const angle = index < 6 ? ring1[index] : ring2[index - 6];
      const dist = index < 6 ? D1 : D2;
      const rad = (angle * Math.PI) / 180;
      return { agent, x: CX + Math.cos(rad) * dist, y: CY + Math.sin(rad) * dist };
    });
    ctx.save();
    ctx.strokeStyle = 'rgba(134,227,154,0.18)';
    ctx.lineWidth = 2;
    for (const position of positions) {
      ctx.beginPath();
      ctx.moveTo(CX, CY);
      ctx.lineTo(position.x, position.y);
      ctx.stroke();
    }
    ctx.restore();

    const agentStatusColor = (status) => {
      const key = String(status || '').toLowerCase();
      if (key === 'working' || key === 'running') return '#86e39a';
      if (key === 'done') return '#5fd7e0';
      if (key === 'blocked') return '#f0c674';
      return '#8a938c';
    };
    const agentStatusLabel = (status) => {
      const key = String(status || '').toLowerCase();
      if (key === 'working' || key === 'running') return 'Bezig';
      if (key === 'done') return 'Klaar';
      if (key === 'blocked') return 'Geblokkeerd';
      return 'Wacht';
    };
    const drawAgentHex = (agent, x, y, radius, isCenter) => {
      const color = agentStatusColor(agent.status);
      const working = /working|running/i.test(String(agent.status || ''));
      ctx.save();
      if (working) {
        ctx.shadowColor = color;
        ctx.shadowBlur = 22;
      }
      drawHexPath(ctx, x, y, radius);
      ctx.fillStyle = isCenter ? '#121c16' : '#101712';
      ctx.fill();
      ctx.shadowBlur = 0;
      ctx.strokeStyle = color;
      ctx.lineWidth = isCenter ? 3.5 : 3;
      ctx.stroke();
      ctx.restore();
      drawCardAvatar(ctx, agent.id || agent.name, x, y - (isCenter ? 22 : 16), isCenter ? 44 : 34);
      ctx.save();
      ctx.textAlign = 'center';
      ctx.textBaseline = 'alphabetic';
      const name = truncate(agent.name || agent.id || 'Agent', isCenter ? 14 : 11);
      ctx.font = `700 ${isCenter ? 20 : 16}px "Segoe UI", system-ui, sans-serif`;
      ctx.fillStyle = '#f2f5f1';
      ctx.fillText(name, x, y + (isCenter ? 24 : 18));
      const role = truncate(shortAgentRole(agent.role), isCenter ? 18 : 14);
      ctx.font = `500 ${isCenter ? 13 : 11}px "Segoe UI", system-ui, sans-serif`;
      ctx.fillStyle = '#a9b3ab';
      ctx.fillText(role, x, y + (isCenter ? 42 : 34));
      const label = agentStatusLabel(agent.status);
      ctx.font = `600 ${isCenter ? 12 : 11}px "Segoe UI", system-ui, sans-serif`;
      const labelWidth = ctx.measureText(label).width;
      const sy = y + (isCenter ? 58 : 50);
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(x - labelWidth / 2 - 10, sy - 4, 4, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#c9d3cb';
      ctx.fillText(label, x + 4, sy);
      ctx.restore();
    };
    for (const position of positions) drawAgentHex(position.agent, position.x, position.y, R_SUB, false);
    drawAgentHex(center, CX, CY, R_CENTER, true);
    if (extra > 0) {
      ctx.save();
      ctx.font = '600 16px "Segoe UI", system-ui, sans-serif';
      ctx.fillStyle = '#8fa096';
      ctx.textAlign = 'right';
      ctx.fillText(`+${extra} meer`, W - 72, 1260);
      ctx.restore();
    }

    ctx.save();
    ctx.strokeStyle = 'rgba(134,227,154,0.14)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(72, 1296);
    ctx.lineTo(W - 72, 1296);
    ctx.stroke();
    ctx.font = '600 18px "Segoe UI", system-ui, sans-serif';
    ctx.fillStyle = '#8fa096';
    ctx.textAlign = 'left';
    ctx.fillText('swarm.tovie.it.com', 72, 1324);
    ctx.textAlign = 'right';
    ctx.fillStyle = '#6f7d73';
    ctx.fillText(data.runId ? `RUN ${String(data.runId).slice(0, 8).toUpperCase()}` : 'FREEBUFF SWARM', W - 72, 1324);
    ctx.restore();
  }

  function shareDataForRun(run) {
    const tokens = normalizeCardUsage(run.usage);
    const agents = (run.agents || []).map((agent) => ({
      name: agent.name || agent.id || 'Agent',
      role: shortAgentRole(agent.role),
      status: agent.status || '',
      orchestrator: !!agent.orchestrator || /orchestrator/i.test(String(agent.role || '')),
    }));
    return {
      runId: run.id || '',
      title: run.title || 'Swarm run',
      shortTitle: run.shortTitle || cardShortTitle(run.title),
      status: run.status === 'done' ? 'done' : 'live',
      startedAt: run.startedAt || '',
      finishedAt: run.finishedAt || '',
      tokens,
      agents,
    };
  }

  function currentShareRun() {
    const runs = getShareRuns();
    const selected = $('share-run') ? $('share-run').value : '';
    return runs.find((run) => run.id === selected) || runs[0] || null;
  }

  function setShareStatus(text, kind) {
    const node = $('share-status');
    if (!node) return;
    node.textContent = text || '';
    node.className = `share-status${kind ? ` ${kind}` : ''}`;
  }

  function refreshSharePreview() {
    if (!state) return;
    const run = currentShareRun();
    if (!run) return;
    const data = shareDataForRun(run);
    drawShareCard($('share-canvas'), data);
    const tokenText = data.tokens && Number.isFinite(Number(data.tokens.totalTokens))
      ? `${formatTokenNumber(data.tokens.totalTokens)} tokens`
      : 'tokens niet beschikbaar';
    $('share-meta').textContent = `${data.title} · ${tokenText} · ${data.agents.length} agents`;
  }

  function openShareDialog() {
    if (!state) return;
    const runs = getShareRuns();
    const select = $('share-run');
    select.replaceChildren();
    for (const run of runs) {
      const option = document.createElement('option');
      option.value = run.id;
      option.textContent = `${run.shortTitle || cardShortTitle(run.title)}${run.status === 'done' ? ' (klaar)' : ' (live)'}`;
      select.append(option);
    }
    select.value = runs[0] ? runs[0].id : '';
    $('share-link-box').hidden = true;
    setShareStatus('');
    refreshSharePreview();
    const dialog = $('share-dialog');
    if (dialog && typeof dialog.showModal === 'function') dialog.showModal();
    else if (dialog) dialog.setAttribute('open', '');
    loadShares();
  }

  function downloadShareCard() {
    const run = currentShareRun();
    if (!run) return;
    const data = shareDataForRun(run);
    const slug = (data.shortTitle || 'run').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'run';
    $('share-canvas').toBlob((blob) => {
      if (!blob) {
        setShareStatus('Download mislukt.', 'err');
        return;
      }
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `swarm-${slug}.png`;
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setShareStatus('PNG gedownload.', 'ok');
    }, 'image/png');
  }

  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const value = String(reader.result || '');
        resolve(value.includes(',') ? value.split(',')[1] : value);
      };
      reader.onerror = () => reject(reader.error || new Error('lezen mislukt'));
      reader.readAsDataURL(blob);
    });
  }

  async function createShareLink() {
    const run = currentShareRun();
    if (!run) return;
    const data = shareDataForRun(run);
    const button = $('share-create');
    button.disabled = true;
    setShareStatus('Deellink maken...');
    try {
      const blob = await new Promise((resolve) => $('share-canvas').toBlob(resolve, 'image/png'));
      if (!blob) throw new Error('geen PNG');
      const pngBase64 = await blobToBase64(blob);
      const res = await fetch('/api/share', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...data, pngBase64 }),
      });
      if (res.status === 401) {
        location.href = '/pair';
        return;
      }
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
      $('share-link').value = body.url;
      $('share-link-box').hidden = false;
      setShareStatus('Deellink is openbaar. Alleen deze kaart is zichtbaar.', 'ok');
      await loadShares();
    } catch (error) {
      setShareStatus(`Deellink maken mislukt: ${error.message}`, 'err');
    } finally {
      button.disabled = false;
    }
  }

  async function loadShares() {
    const list = $('share-list');
    if (!list) return;
    try {
      const res = await fetch('/api/shares', { cache: 'no-store' });
      if (res.status === 401) {
        location.href = '/pair';
        return;
      }
      if (!res.ok) throw new Error('HTTP');
      const data = await res.json();
      const shares = Array.isArray(data.shares) ? data.shares : [];
      list.replaceChildren();
      if (!shares.length) {
        list.append(el('li', 'share-list-empty', 'Nog geen kaarten gedeeld.'));
        return;
      }
      for (const share of shares) {
        const li = el('li');
        const link = el('a', '', share.shortTitle || share.title || 'Swarm kaart');
        link.href = share.url;
        link.target = '_blank';
        link.rel = 'noopener';
        const remove = el('button', 'icon-btn', '×');
        remove.type = 'button';
        remove.title = 'Deellink intrekken';
        remove.setAttribute('aria-label', 'Deellink intrekken');
        remove.addEventListener('click', () => revokeShare(share.id));
        li.append(link, remove);
        list.append(li);
      }
    } catch {
      list.replaceChildren(el('li', 'share-list-empty', 'Eerder gedeelde kaarten niet geladen.'));
    }
  }

  async function revokeShare(id) {
    if (!window.confirm('Deellink intrekken? De kaart is daarna niet meer openbaar.')) return;
    try {
      const res = await fetch(`/api/share/${encodeURIComponent(id)}`, { method: 'DELETE' });
      if (res.status === 401) {
        location.href = '/pair';
        return;
      }
      if (!res.ok) throw new Error('HTTP');
      await loadShares();
      setShareStatus('Deellink ingetrokken.', 'ok');
    } catch {
      setShareStatus('Intrekken mislukt.', 'err');
    }
  }

  async function copyInput(inputId, buttonId) {
    const input = $(inputId);
    const button = $(buttonId);
    if (!input) return;
    const oldText = button ? button.textContent : '';
    const mark = () => {
      if (!button) return;
      button.textContent = 'Gekopieerd';
      setTimeout(() => { button.textContent = oldText; }, 1500);
    };
    try {
      await navigator.clipboard.writeText(input.value);
      mark();
    } catch {
      input.select();
      try {
        document.execCommand('copy');
        mark();
      } catch {
        if (button) button.textContent = 'Kopieer';
      }
    }
  }

  async function loadDevices() {
    const list = $('device-list');
    if (!list) return;
    try {
      const res = await fetch('/api/auth/devices', { cache: 'no-store' });
      if (res.status === 401) {
        location.href = '/pair';
        return;
      }
      if (!res.ok) throw new Error('HTTP');
      const data = await res.json();
      const devices = Array.isArray(data.devices) ? data.devices : [];
      list.replaceChildren();
      for (const device of devices) {
        const li = el('li');
        const main = el('div');
        main.append(el('span', 'device-name', device.name || device.id), el('span', 'device-meta', ` · ${device.kind || 'device'} · ${device.id}`));
        li.append(main);
        if (device.id === data.current) li.append(el('span', 'device-current', 'Dit apparaat'));
        list.append(li);
      }
    } catch {
      list.replaceChildren(el('li', 'share-list-empty', 'Apparaten niet geladen.'));
    }
  }

  function openDevicesDialog() {
    if (!state) return;
    $('pair-result').hidden = true;
    loadDevices();
    const dialog = $('devices-dialog');
    if (dialog && typeof dialog.showModal === 'function') dialog.showModal();
    else if (dialog) dialog.setAttribute('open', '');
  }

  async function startPairing(kind) {
    const isPhone = kind === 'phone';
    const payload = isPhone
      ? { deviceId: 'Merlijn-telefoon', deviceName: 'Merlijn-telefoon', kind: 'phone' }
      : { deviceId: 'TovieLaptop', deviceName: 'TovieLaptop', kind: 'laptop' };
    try {
      const res = await fetch('/api/auth/pair/start', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (res.status === 401) {
        location.href = '/pair';
        return;
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      $('pair-code').textContent = data.code;
      $('pair-link').value = data.pairUrl;
      $('pair-expiry').textContent = `Geldig tot ${new Date(data.expiresAt).toLocaleTimeString('nl-NL', { hour: '2-digit', minute: '2-digit' })} · eenmalig`;
      $('pair-help').textContent = isPhone
        ? 'Open de link op je telefoon of ga naar swarm.tovie.it.com/pair en voer de code in. Daarna is de telefoon gekoppeld.'
        : `Open de link op de laptop om de browser te koppelen. Voor de brug: python scripts/swarm-view-pair.py --code ${data.code} --device TovieLaptop (of install.ps1 -PairCode ${data.code} -Device TovieLaptop).`;
      $('pair-result').hidden = false;
    } catch (error) {
      $('pair-expiry').textContent = `Koppelcode maken mislukt: ${error.message}`;
      $('pair-result').hidden = false;
    }
  }

  async function logout() {
    try {
      await fetch('/api/auth/logout', { method: 'POST' });
    } catch {
      // Still go to the pair page.
    }
    location.href = '/pair';
  }

  document.querySelectorAll('[data-close]').forEach((button) => {
    button.addEventListener('click', () => {
      const dialog = $(button.getAttribute('data-close'));
      if (dialog && typeof dialog.close === 'function') dialog.close();
      else if (dialog) dialog.removeAttribute('open');
    });
  });
  document.querySelectorAll('dialog.modal').forEach((dialog) => {
    dialog.addEventListener('click', (event) => {
      if (event.target === dialog && typeof dialog.close === 'function') dialog.close();
    });
  });
  $('share-open').addEventListener('click', openShareDialog);
  $('devices-open').addEventListener('click', openDevicesDialog);
  $('share-run').addEventListener('change', refreshSharePreview);
  $('share-download').addEventListener('click', downloadShareCard);
  $('share-create').addEventListener('click', createShareLink);
  $('share-copy').addEventListener('click', () => copyInput('share-link', 'share-copy'));
  $('pair-phone').addEventListener('click', () => startPairing('phone'));
  $('pair-laptop').addEventListener('click', () => startPairing('laptop'));
  $('pair-copy').addEventListener('click', () => copyInput('pair-link', 'pair-copy'));
  $('logout-btn').addEventListener('click', logout);

  /* ---------- Mode, panels and polling ---------- */

  function ensureBuilt() {
    if (built) return;
    built = true;
    $('panel-overview').replaceChildren(buildOverview());
    $('panel-board').replaceChildren(buildBoard());
    $('panel-members').replaceChildren(buildMembers());
    $('panel-graph').replaceChildren(buildGraph());
  }
  function clearBuilt() {
    built = false;
    for (const key of Object.keys(ui)) delete ui[key];
  }
  function messageBox(forMode) {
    const box = el('div', 'empty');
    if (forMode === 'empty') {
      box.append(el('h2', '', 'Nog geen swarm gepubliceerd'), el('p', '', 'Zodra de orchestrator de eerste state publiceert, verschijnt die hier vanzelf.'));
    } else {
      const retry = el('button', 'btn', 'Opnieuw proberen');
      retry.type = 'button';
      retry.addEventListener('click', () => load());
      box.append(el('h2', '', 'De swarm-state is niet bereikbaar'), el('p', '', 'De pagina probeert het elke paar seconden opnieuw.'), retry);
    }
    return box;
  }
  function renderMessages() {
    clearBuilt();
    $('loading').hidden = true;
    for (const t of TABS) {
      if (t === 'replay') continue;
      $(`panel-${t}`).replaceChildren(messageBox(mode));
    }
  }
  function syncAll() {
    syncOverview();
    syncBoard();
    syncMembers();
    syncGraph();
  }
  function renderAll() {
    renderHeader();
    if (mode !== 'full' || !state) {
      if (mode === 'loading') {
        $('loading').hidden = false;
        clearBuilt();
        for (const t of TABS) {
          if (t === 'replay') continue;
          $(`panel-${t}`).replaceChildren();
        }
      } else {
        renderMessages();
      }
      return;
    }
    $('loading').hidden = true;
    ensureBuilt();
    syncAll();
    if (firstFull) {
      firstFull = false;
      animatePanel(activeTab);
    }
  }
  function setBanner(text) {
    const banner = $('banner');
    if (banner.textContent !== (text || '')) banner.textContent = text || '';
    banner.hidden = !text;
  }
  function flushState() {
    raf = 0;
    clearTimeout(flushTimer);
    flushTimer = 0;
    const value = pending;
    pending = null;
    if (!value) return;
    state = value;
    if (mode !== 'full') {
      mode = 'full';
      chip.last = '';
      firstFull = true;
    }
    renderAll();
  }
  function queueState(next) {
    pending = next;
    if (raf || flushTimer) return;
    raf = requestAnimationFrame(flushState);
    flushTimer = setTimeout(() => {
      if (pending) flushState();
    }, 120);
  }

  function setHash(tab, memberId) {
    const hash = tab === 'members' && memberId
      ? `#members/${encodeURIComponent(memberId)}`
      : tab === 'replay' && memberId ? `#replay/${encodeURIComponent(memberId)}` : `#${tab}`;
    if (location.hash !== hash) history.replaceState(null, '', hash);
  }
  function parseHash() {
    const raw = location.hash.slice(1);
    const slash = raw.indexOf('/');
    const tab = slash >= 0 ? raw.slice(0, slash) : raw;
    let sub = '';
    if (slash >= 0) {
      try { sub = decodeURIComponent(raw.slice(slash + 1)); } catch { sub = raw.slice(slash + 1); }
    }
    if (TABS.includes(tab)) activeTab = tab;
    if (tab === 'members' && sub) selectedMember = sub;
    if (tab === 'replay') replayRequestId = sub;
  }
  function activate(tab, focus) {
    const nextTab = TABS.includes(tab) ? tab : 'overview';
    if (activeTab === 'replay' && nextTab !== 'replay' && replay.built) stopReplayPlayback();
    activeTab = nextTab;
    for (const t of TABS) {
      const btn = $(`tab-${t}`);
      const on = t === activeTab;
      btn.setAttribute('aria-selected', String(on));
      btn.tabIndex = on ? 0 : -1;
      $(`panel-${t}`).hidden = !on;
      if (on && focus) btn.focus();
    }
    if (activeTab === 'replay') {
      ensureReplayBuilt();
      if (!location.hash.startsWith('#replay/') && replayRequestId) {
        stopReplayPlayback();
        replayRequestId = '';
        replay.selected = null;
        replay.loading = false;
        replay.ui.playerBlock.hidden = true;
        replay.ui.listBlock.hidden = false;
        replay.ui.note.hidden = true;
      }
    }
    setHash(activeTab, activeTab === 'members' ? selectedMember : activeTab === 'replay' ? replayRequestId : null);
    if (activeTab === 'replay') {
      loadReplayList();
      if (replayRequestId && (!replay.selected || replay.selected.id !== replayRequestId)) openReplay(replayRequestId);
      else syncReplay();
      return;
    }
    if (mode === 'full' && state) {
      ensureBuilt();
      if (activeTab === 'members') syncMembers();
      if (activeTab === 'graph') animateGraph();
      animatePanel(activeTab);
    }
  }

  TABS.forEach((t, i) => {
    const btn = $(`tab-${t}`);
    btn.addEventListener('click', () => activate(t));
    btn.addEventListener('keydown', (e) => {
      let next = -1;
      if (e.key === 'ArrowRight') next = (i + 1) % TABS.length;
      else if (e.key === 'ArrowLeft') next = (i - 1 + TABS.length) % TABS.length;
      else if (e.key === 'Home') next = 0;
      else if (e.key === 'End') next = TABS.length - 1;
      if (next >= 0) {
        e.preventDefault();
        activate(TABS[next], true);
      }
    });
  });
  window.addEventListener('hashchange', () => {
    parseHash();
    activate(activeTab);
    if (activeTab === 'members' && mode === 'full' && state) syncMembers();
  });

  async function load() {
    clearTimeout(timer);
    try {
      const headers = {};
      if (etag) headers['if-none-match'] = etag;
      const res = await fetch('/api/state', { cache: 'no-store', headers });
      if (res.status === 401) {
        location.href = '/pair';
        return;
      }
      if (res.status === 404) {
        if (mode !== 'empty') {
          mode = 'empty';
          state = null;
          lastText = '';
          etag = '';
          chip.last = '';
          renderAll();
        }
        setBanner('');
      } else if (res.status === 304) {
        setBanner('');
      } else if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      } else {
        const nextEtag = res.headers.get('etag') || '';
        if (nextEtag) etag = nextEtag;
        const text = await res.text();
        if (text !== lastText) {
          const next = JSON.parse(text);
          if (!next || typeof next !== 'object' || !Array.isArray(next.tasks)) throw new Error('Ongeldige state');
          lastText = text;
          queueState(next);
        }
        setBanner('');
      }
    } catch (err) {
      if (mode !== 'full') {
        mode = 'error';
        chip.last = '';
        renderAll();
      } else {
        setBanner('Geen verbinding met de swarm-state. Nieuwe poging…');
      }
    } finally {
      timer = setTimeout(load, document.hidden ? HIDDEN_MS : POLL_MS);
    }
  }
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      clearTimeout(timer);
      load();
    } else {
      clearTimeout(timer);
      timer = setTimeout(load, HIDDEN_MS);
    }
  });

  if (narrowGraph.addEventListener) narrowGraph.addEventListener('change', () => { if (mode === 'full' && state) syncGraph(); });
  else if (narrowGraph.addListener) narrowGraph.addListener(() => { if (mode === 'full' && state) syncGraph(); });

  parseHash();
  activate(activeTab);
  renderAll();
  initBackground();
  load();
  setInterval(() => {
    if (activeTab === 'replay' && !replay.selected && !document.hidden) loadReplayList(true);
  }, 20000);
})();
