#!/usr/bin/env node
// Simulated swarm for testing the live chain: registers subagents, starts and finishes tasks, logs decisions,
// messages with @mentions, changed files and worked time. It drives the same helper an orchestrator uses,
// including parallel calls, so it also exercises the lock and publish retries.
// Usage: node swarm-view/scripts/demo-swarm.mjs [--state swarm-view/demo-state.json] [--interval 1000]
import { writeFileSync, readFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const runFile = promisify(execFile);
const helper = fileURLToPath(new URL('./swarm-view.mjs', import.meta.url));

const argv = process.argv.slice(2);
const opts = {};
for (let i = 0; i < argv.length; i++) {
  if (argv[i].startsWith('--')) opts[argv[i].slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
}
const file = opts.state || 'swarm-view/demo-state.json';
const interval = Math.max(300, Number(opts.interval || 1000));
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const stamp = () => new Date().toLocaleTimeString('nl-NL', { hour12: false });

async function call(...args) {
  try {
    await runFile(process.execPath, [helper, ...args], { maxBuffer: 1024 * 1024 });
  } catch (error) {
    throw new Error(`helper ${args.slice(0, 3).join(' ')} faalde: ${(error.stderr || error.message).trim()}`);
  }
}
const now = () => new Date().toISOString();

function initialState() {
  return {
    schema: 1,
    title: 'Demo-swarm: release 2.0',
    goal: 'Laat de live pagina meebewegen terwijl een gesimuleerde swarm taken start, afrondt en besluiten, berichten en bestanden logt.',
    status: 'live',
    startedAt: now(),
    threads: [
      { id: 'animatie', name: 'Animatie', summary: 'Greep, blokhouding en terugkeer van het nieuwe zwaard.', status: 'open', agents: [] },
      { id: 'combat', name: 'Combat', summary: 'Schadevenster en stagger van zwaard en schild testen.', status: 'open', agents: [] },
      { id: 'ui', name: 'Interface', summary: 'Hud-icoon en melding bij wapenwissel.', status: 'open', agents: [] },
      { id: 'docs', name: 'Documentatie', summary: 'Wapentabel en changelog voor golf 1.', status: 'open', agents: [] },
    ],
    tasks: [
      { id: 'anim-greep', title: 'Zwaard: greep animeren', thread: 'animatie', status: 'open', owner: 'ada', note: '' },
      { id: 'anim-terug', title: 'Zwaard: terugkeer naar idle', thread: 'animatie', status: 'open', owner: 'ada', note: '' },
      { id: 'anim-blok', title: 'Schild: blokhouding', thread: 'animatie', status: 'open', owner: 'bram', note: '' },
      { id: 'combat-schade', title: 'Zwaard: schadevenster meten', thread: 'combat', status: 'open', owner: 'cato', note: '' },
      { id: 'combat-stagger', title: 'Schild: stagger testen', thread: 'combat', status: 'open', owner: 'cato', note: '' },
      { id: 'combat-review', title: 'Proefset reviewen', thread: 'combat', status: 'open', owner: 'daan', note: '' },
      { id: 'ui-icoon', title: 'Hud-icoon voor de wapenset', thread: 'ui', status: 'open', owner: 'eva', note: '' },
      { id: 'ui-melding', title: 'Melding bij wapenwissel', thread: 'ui', status: 'open', owner: 'eva', note: '' },
      { id: 'docs-tabel', title: 'Wapentabel bijwerken', thread: 'docs', status: 'open', owner: 'finn', note: '' },
      { id: 'docs-changelog', title: 'Changelog voor golf 1', thread: 'docs', status: 'open', owner: 'finn', note: '' },
    ],
    members: [
      { id: 'buffy', name: 'Buffy', handle: '@buffy', role: 'Orchestrator', model: 'swarm-orchestrator', status: 'working', doing: 'Verdeelt golf 1 en keurt de receipts.', workedMs: 0, files: [], messages: [] },
    ],
    decisions: [],
  };
}

writeFileSync(file, JSON.stringify(initialState(), null, 2) + '\n');
await call('push', file);
console.log(`[${stamp()}] start gepubliceerd: ${file}`);

// Burst: six subagents and four task starts at once, plus a decision. The lock has to keep every one of them.
console.log(`[${stamp()}] golf 1: 6 subagents en 4 taken tegelijk aanmelden`);
await Promise.all([
  call('agent', file, 'ada', '--name', 'Ada', '--role', 'Subagent, animatie', '--model', 'swarm-worker', '--status', 'working', '--doing', 'Bezig met Zwaard: greep animeren.', '--thread', 'animatie'),
  call('agent', file, 'bram', '--name', 'Bram', '--role', 'Subagent, animatie', '--model', 'swarm-worker', '--status', 'working', '--doing', 'Bezig met Schild: blokhouding.', '--thread', 'animatie'),
  call('agent', file, 'cato', '--name', 'Cato', '--role', 'Subagent, combat', '--model', 'swarm-worker', '--status', 'working', '--doing', 'Bezig met Zwaard: schadevenster meten.', '--thread', 'combat'),
  call('agent', file, 'daan', '--name', 'Daan', '--role', 'Reviewer, combat', '--model', 'swarm-reviewer', '--status', 'idle', '--doing', 'Wacht op de proefset.', '--thread', 'combat'),
  call('agent', file, 'eva', '--name', 'Eva', '--role', 'Subagent, interface', '--model', 'swarm-worker', '--status', 'working', '--doing', 'Bezig met Hud-icoon voor de wapenset.', '--thread', 'ui'),
  call('agent', file, 'finn', '--name', 'Finn', '--role', 'Reviewer, documentatie', '--model', 'swarm-reviewer', '--status', 'idle', '--doing', 'Wacht op de wapentabel.', '--thread', 'docs'),
  call('task', file, 'anim-greep', 'running', '--owner', 'ada'),
  call('task', file, 'anim-blok', 'running', '--owner', 'bram'),
  call('task', file, 'combat-schade', 'running', '--owner', 'cato'),
  call('task', file, 'ui-icoon', 'running', '--owner', 'eva'),
  call('decide', file, 'Golf 1 gestart: 4 taken lopen, 6 subagents aangemeld.'),
]);
let check = JSON.parse(readFileSync(file, 'utf8'));
const running = check.tasks.filter((t) => t.status === 'running').length;
if (check.members.length !== 7 || running !== 4) {
  throw new Error(`Burst niet compleet: ${check.members.length} leden, ${running} lopende taken.`);
}
console.log(`[${stamp()}] burst compleet: 7 leden, 4 lopende taken (geen updates verloren)`);

const steps = [
  async () => {
    await call('task', file, 'anim-terug', 'running', '--owner', 'ada');
    await call('agent', file, 'ada', '--doing', 'Bezig met Zwaard: terugkeer naar idle.');
    await Promise.all([
      call('message', file, 'ada', '@buffy Zwaardgreep staat; ik pak nu de terugkeer naar idle.'),
      call('file', file, 'ada', 'assets/zwaard-greep.json', '--added', '42', '--removed', '6'),
      call('work', file, 'ada', '4m'),
    ]);
    console.log(`[${stamp()}] taak gestart: Zwaard: terugkeer naar idle`);
  },
  async () => {
    await call('task', file, 'anim-greep', 'done', '--note', '3 takes, check geslaagd.');
    await call('decide', file, 'Zwaardgreep goedgekeurd en naar de build gemarkeerd.', '--by', 'board');
    await Promise.all([
      call('message', file, 'ada', '@buffy Greep klaar in 3 takes, check geslaagd.'),
      call('file', file, 'ada', 'assets/zwaard-greep.json', '--added', '48', '--removed', '6'),
      call('work', file, 'ada', '3m'),
    ]);
    console.log(`[${stamp()}] taak klaar: Zwaard: greep animeren`);
  },
  async () => {
    await Promise.all([
      call('task', file, 'combat-stagger', 'running', '--owner', 'cato'),
      call('task', file, 'ui-melding', 'running', '--owner', 'eva'),
    ]);
    await call('agent', file, 'eva', '--doing', 'Bezig met Melding bij wapenwissel.');
    await Promise.all([
      call('message', file, 'eva', '@buffy Melding bij wapenwissel loopt; tekst en timing staan.'),
      call('file', file, 'eva', 'ui/wisselmelding.ts', '--added', '64', '--removed', '12'),
      call('work', file, 'eva', '3m'),
    ]);
    console.log(`[${stamp()}] twee taken tegelijk gestart: stagger en wisselmelding`);
  },
  async () => {
    await call('task', file, 'combat-schade', 'done', '--note', 'Venster 120 ms, past bij de tabel.');
    await call('decide', file, 'Schadevenster klopt met de wapentabel.');
    await Promise.all([
      call('message', file, 'cato', '@buffy Schadevenster 120 ms, past bij de tabel.'),
      call('file', file, 'cato', 'combat/schadevenster.json', '--added', '18', '--removed', '4'),
      call('work', file, 'cato', '5m'),
    ]);
    console.log(`[${stamp()}] taak klaar: Zwaard: schadevenster meten`);
  },
  async () => {
    await call('task', file, 'anim-blok', 'done', '--note', 'Tweede take klaar.');
    await call('agent', file, 'bram', '--status', 'idle', '--doing', 'Wacht op golf 2.');
    await call('decide', file, 'Blokhouding afgerond; golf 2 voorbereiden.', '--by', 'board');
    await Promise.all([
      call('message', file, 'bram', '@buffy Blokhouding klaar in 2 takes.'),
      call('file', file, 'bram', 'assets/schild-blok.json', '--added', '36', '--removed', '8'),
      call('work', file, 'bram', '6m'),
    ]);
    console.log(`[${stamp()}] taak klaar: Schild: blokhouding`);
  },
  async () => {
    await Promise.all([
      call('task', file, 'ui-icoon', 'done', '--note', 'Variant B gekozen.'),
      call('task', file, 'ui-melding', 'done', '--note', 'Tekst en timing staan.'),
    ]);
    await call('agent', file, 'eva', '--status', 'idle', '--doing', 'Wacht op golf 2.');
    await Promise.all([
      call('message', file, 'eva', '@buffy Interface klaar: icoon en melding staan.'),
      call('file', file, 'eva', 'ui/hud-icoon.svg', '--added', '22', '--removed', '0'),
      call('work', file, 'eva', '4m'),
    ]);
    console.log(`[${stamp()}] interface klaar: 2 taken afgerond`);
  },
  async () => {
    await call('task', file, 'combat-stagger', 'done', '--note', 'Geen stagger boven 80 ms.');
    await call('task', file, 'combat-review', 'running', '--owner', 'daan');
    await call('agent', file, 'daan', '--status', 'working', '--doing', 'Bezig met Proefset reviewen.');
    await Promise.all([
      call('message', file, 'daan', '@cato Ik review de proefset; geen blokkers tot nu toe.'),
      call('file', file, 'daan', 'combat/proefset-review.md', '--added', '28', '--removed', '0'),
      call('work', file, 'daan', '3m'),
    ]);
    console.log(`[${stamp()}] taak gestart: Proefset reviewen`);
  },
  async () => {
    await call('task', file, 'anim-terug', 'done', '--note', 'Vastgelegd in 3 takes.');
    await call('agent', file, 'ada', '--status', 'idle', '--doing', 'Wacht op golf 2.');
    await call('decide', file, 'Animatie klaar: 3 van 3 taken.', '--by', 'board');
    await Promise.all([
      call('message', file, 'ada', '@buffy Animatie klaar: 3 van 3 taken.'),
      call('file', file, 'ada', 'assets/zwaard-terugkeer.json', '--added', '30', '--removed', '5'),
      call('work', file, 'ada', '4m'),
    ]);
    console.log(`[${stamp()}] animatie klaar: 3 van 3`);
  },
  async () => {
    await call('task', file, 'docs-tabel', 'running', '--owner', 'finn');
    await call('agent', file, 'finn', '--status', 'working', '--doing', 'Bezig met Wapentabel bijwerken.');
    await call('decide', file, 'Documentatie gestart na de wapendata.', '--by', 'board');
    await Promise.all([
      call('message', file, 'finn', '@buffy Wapentabel gestart; ik vul de nieuwe waarden in.'),
      call('file', file, 'finn', 'docs/wapentabel.md', '--added', '44', '--removed', '10'),
      call('work', file, 'finn', '4m'),
    ]);
    console.log(`[${stamp()}] taak gestart: Wapentabel bijwerken`);
  },
  async () => {
    await call('task', file, 'docs-tabel', 'done', '--note', 'Zwaarden en schilden staan erin.');
    await call('task', file, 'docs-changelog', 'running', '--owner', 'finn');
    await Promise.all([
      call('message', file, 'finn', '@buffy Wapentabel klaar; changelog loopt.'),
      call('file', file, 'finn', 'docs/changelog.md', '--added', '18', '--removed', '2'),
      call('work', file, 'finn', '3m'),
    ]);
    console.log(`[${stamp()}] taak gestart: Changelog voor golf 1`);
  },
  async () => {
    await Promise.all([
      call('task', file, 'docs-changelog', 'done', '--note', 'Klaar voor publicatie.'),
      call('task', file, 'combat-review', 'done', '--note', 'Geen blokkers gevonden.'),
    ]);
    await Promise.all([
      call('agent', file, 'daan', '--status', 'idle', '--doing', 'Wacht op golf 2.'),
      call('agent', file, 'finn', '--status', 'idle', '--doing', 'Wacht op golf 2.'),
      call('message', file, 'daan', '@buffy Proefset review klaar: geen blokkers.'),
      call('message', file, 'finn', '@buffy Changelog klaar voor publicatie.'),
      call('file', file, 'finn', 'docs/changelog.md', '--added', '26', '--removed', '2'),
      call('work', file, 'daan', '3m'),
      call('work', file, 'finn', '2m'),
    ]);
    console.log(`[${stamp()}] laatste twee taken klaar`);
  },
  async () => {
    await call('status', file, 'done');
    await call('agent', file, 'buffy', '--status', 'done', '--doing', 'Swarm afgerond; 10 taken klaar.');
    await Promise.all([
      call('message', file, 'buffy', '@ada @bram @cato @daan @eva @finn Bedankt, golf 1 is klaar: 10 van 10 taken.'),
      call('file', file, 'buffy', 'swarm-state.json', '--added', '12', '--removed', '0'),
      call('work', file, 'buffy', '6m'),
    ]);
    await call('decide', file, 'Swarm afgerond: 10 taken klaar, 0 geblokkeerd.');
    console.log(`[${stamp()}] swarm afgerond`);
  },
];

for (const step of steps) {
  await sleep(interval);
  await step();
}

check = JSON.parse(readFileSync(file, 'utf8'));
const doneCount = check.tasks.filter((t) => t.status === 'done').length;
const messageCount = check.members.reduce((n, m) => n + (m.messages || []).length, 0);
const fileCount = check.members.reduce((n, m) => n + (m.files || []).length, 0);
const worked = check.members.reduce((n, m) => n + (Number(m.workedMs) || 0), 0);
if (doneCount !== check.tasks.length || check.status !== 'done' || check.members.length !== 7 || messageCount < 12 || fileCount < 10 || worked <= 0) {
  throw new Error(`Eindcontrole faalde: ${doneCount}/${check.tasks.length} klaar, status ${check.status}, ${check.members.length} leden, ${messageCount} berichten, ${fileCount} bestanden, ${worked} ms.`);
}
console.log(`[${stamp()}] klaar: ${doneCount} van ${check.tasks.length} taken, ${check.decisions.length} beslissingen, ${messageCount} berichten, ${fileCount} bestanden, ${Math.round(worked / 60000)} min gewerkt, staat ${check.status}.`);
