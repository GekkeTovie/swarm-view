# Swarm view

Live donkere webpagina voor een lopende Freebuff-swarm. De skill `agent-fleet` houdt de swarm-state bij als JSON en publiceert die naar de Freebuff Site `swarm-view`. Het vaste adres is **https://swarm.tovie.it.com** (reverse proxy op de VPS naar de productie-Worker `https://swarm-view-4fwg1d.freebuff.site`; preview: https://swarm-view-4fwg1d-preview.freebuff.site). De pagina leest `/api/state` elke 1,2 seconde (15 seconden als het tabblad verborgen is), gebruikt ETag/304 en werkt alleen gewijzigde onderdelen bij. De pagina is installeerbaar als PWA (webmanifest, icons en service worker).

## Wat de pagina toont

- **Overview:** doel, voortgang, uitklapbare werkstromen met taken en eigenaren, het team met pixel-avatars en de beslissingen.
- **Board:** vier kolommen met zoekveld; kaarten tonen eigenaar, werkstroom en notitie.
- **Members:** lijst met de orchestrator en het team; klik op een lid voor de detailweergave met gewerkte tijd, gewijzigde bestanden (+added/-removed), berichten met @mentions en taken. Op smalle schermen vervangt de detailweergave de lijst.
- **Graph:** honeycomb met de orchestrator in het midden en de werkstromen eromheen; agenten staan in hun hex. Klik op een agent voor de detailweergave, klik op een hex voor het board.
- Elke agent krijgt een procedureel pixel-avatar (deterministisch uit het agent-id) met eigen kleur en zachte gloed. Achtergrond: three.js-deeltjesveld. Overgangen: anime.js plus CSS. `prefers-reduced-motion` zet alle loops en overgangen uit.

## Bestanden

- `public/`: de pagina (`index.html`, `styles.css`, `app.js`), `manifest.webmanifest`, `sw.js` (service worker) en `public/vendor/` met self-hosted `anime.min.js` (3.2.2) en `three.min.js` (r149) plus licenties
- `public/icons/`: PWA-icons `icon-192.png`, `icon-512.png`, `icon-maskable-192.png`, `icon-maskable-512.png` en `apple-touch-icon.png`
- `worker/worker.js`: Worker met `GET` (ETag/304), `POST /api/state` en `DELETE /api/state` op de R2-binding `FILES`, beveiligd met het secret `SWARM_KEY`, limiet 500000 tekens per POST. Elke brug schrijft met `x-swarm-device` naar `devices/<id>.json`; `GET` voegt de apparaten samen tot één live state, zet de apparaatnaam in rollen/beslissingen (ook bij één bron) en slaat apparaat-states zonder subagent-leden over.
- `manifest.json`: deploy-manifest voor Freebuff Sites
- `sample-state.json`: voorbeelddata met berichten, bestanden en gewerkte tijd
- `scripts/swarm-view.mjs`: state bijwerken, publiceren en lokaal serveren (handmatige helper)
- `scripts/demo-swarm.mjs`: gesimuleerde swarm die de hele keten test
- `scripts/freebuff-sync.py`: automatische brug die actieve Freebuff-sessies lokaal uitleest en publiceert, met `--watchdog` voor automatisch herstarten
- `scripts/freebuff-sync-sim.py`: nagebootste Freebuff-sessie (echte SQLite- en LevelDB-fixture) om de brug te testen
- `scripts/win/freebuff-sync-service.cmd`: verborgen Windows-launcher die de watchdog start
- `scripts/win/freebuff-sync-stop.cmd`: stopt brug en watchdog
- `scripts/win/install.ps1`: portable installatie voor Windows (config, sleutel, Python-pad, opstartitem en start)
- `scripts/vendor/chromium_reader/`: gevendorde LevelDB/Blink/Snappy-lezer met `LICENSE` en `PATCHES.txt`
- `site.json`: lokale site-id en URL's (niet in Git; alleen voor beheer)

## Automatische live-koppeling (freebuff-sync)

`freebuff-sync.py` leest de Freebuff Desktop-data en de Freebuff cloud-chat-API en publiceert actieve swarm-chats automatisch naar dezelfde Worker. Je hoeft als sessie geen helper-calls te doen: een native Freebuff-chat met `spawn_agents` verschijnt vanzelf.

```bash
python swarm-view/scripts/freebuff-sync.py                 # daemon, poll elke 2s
python swarm-view/scripts/freebuff-sync.py --once --dry-run # een keer lezen zonder publiceren
python swarm-view/scripts/freebuff-sync.py --once --print  # state als JSON op stdout
```

- **Bronnen:** lokaal `~/.config/freebuff-desktop/projects/*/desktop-v2.db` (SQLite: chat-titels, `turn_state`) en de IndexedDB-chatcache van Freebuff Desktop (`IndexedDB/https_freebuff.com_0.indexeddb.leveldb` + `.blob`), plus de Freebuff cloud-chat-API voor Code-chats die in de cloud draaien. De brug kopieert de SQLite-databases voor het lezen en decodeert alleen run-records van recente of actieve chats. Voor de cloud-API ontsleutelt hij de desktop-token uit `~/.config/freebuff-desktop/state.json.auth-secrets.json` met de Windows DPAPI-sleutel uit `%APPDATA%/Freebuff/Local State` (via `ctypes`/CNG, zonder extra Python-packages) en leest hij `deviceReconnectGrants` uit `state.json`. Alleen Code-chats waarvan `deviceExecution` aan deze pc/laptop gebonden is tellen mee; chats van andere apparaten en cloud-only chats niet. Chats met `buffy: true` (de Buffy-thread) en chats zonder subagents worden overgeslagen. De run-events komen binnen via `/api/v1/cloud/runs/<runId>?after=<eventId>` en worden omgezet naar dezelfde golven, leden, taken, bestanden en berichten als de lokale bron. `--no-cloud` zet de cloudbron uit; bij een eigen `--idb-dir`/`--projects-dir` (zoals de simulator) staat hij automatisch uit.
- **Wanneer actief:** een run met status `running`/`queued` telt tot 20 minuten na de laatste update (`--active-stale 1200`), of zolang de SQLite-thread `turn_state=running` heeft met een update binnen 30 minuten. Een cloud-run telt zolang de poll nieuwe events geeft; de cloudstatus is leidend. Een afgeronde run blijft 90 seconden zichtbaar als `Klaar` (`--done-hold 90`). Daarna stopt de brug met publiceren en blijft de laatste `Klaar`-state staan. Ziet de brug niets actiefs, dan overschrijft hij de live state niet; een handmatige helper-state blijft dus staan. Systeemruns (`Reminder`, `App update`) en sessies zonder subagent-leden worden overgeslagen.
- **Mappen:** één actieve chat wordt titel en doel; elke `spawn_agents`-call wordt een werkstroom `Golf N` met de bijbehorende subagents. De hoofdtaak staat in de sessie-thread, de subagents in hun golf-thread. De orchestrator heet `Buffy` (`@buffy`, rol `Orchestrator`), elke subagent krijgt `@<slug>` en rol `Subagent, Golf N`. Beslissingen komen uit sessie-start, golf-start en afronding; berichten uit tekstblokken van de orchestrator en subagents plus een golfstart-bericht met @mentions; bestanden uit `changes`-parts en write/edit-tools; `workedMs` uit de runduur (orchestrator) en `finishedAt`-minuten of live meettijd (subagent). Meerdere actieve chats worden gecombineerd (`Freebuff live: N sessies`).
- **Bestanden en slot:** de brug schrijft lokaal `~/.agents/swarm-view-live.json` en gebruikt `~/.agents/swarm-view-live.lock` tegen dubbele daemons. Een tweede start stopt direct met een melding. Publiceren gebruikt `~/.agents/swarm-view.json` (`url`, `keyFile`, `device`) of `SWARM_VIEW_URL`/`SWARM_VIEW_KEY`/`SWARM_VIEW_DEVICE` en een eigen `user-agent` (Cloudflare weigert de standaard Python-urllib-user-agent met 1010). De sleutel staat standaard buiten de repo in `~/.agents/swarm-view-key.txt`; de repo bevat geen sleutel. Zet `url` op `https://swarm.tovie.it.com` (het vaste adres) of op de productie-URL; de preview-URL is alleen voor ontwikkeling.
- **Meerdere computers:** de brug stuurt `x-swarm-device` mee (config `device`, `--device` of standaard de hostnaam). De Worker bewaart per apparaat een eigen state onder `devices/<id>.json` in R2. `GET /api/state` voegt alle recente apparaten samen: titel `Freebuff live: N sessies`, werkstromen en leden met apparaatnaam in de rol, en unieke id's per apparaat. Een update van de ene computer overschrijft de andere nooit. Een live state verloopt na 2 minuten zonder update; een `Klaar`-state blijft 10 minuten naast een actieve swarm staan. Is er niets actief, dan blijft de laatst afgeronde state als terugval staan. De handmatige helper zonder `x-swarm-device` schrijft nog steeds `state.json` en werkt zoals voorheen zolang er geen apparaat-states zijn.
- **Dynamische paden voor tests:** `--projects-dir`, `--idb-dir`, `--blob-dir`, `--state`, `--lock-file`, `--thread <id>`, `--interval`, `--active-stale`, `--done-hold`, `--device`, `--watchdog`, `--stop-file`, `--restart-delay`, `--max-restart-delay`.
- **Beperkingen:** de cloud-token-ontsleuteling gebruikt Windows DPAPI/CNG en werkt alleen op Windows; zonder token of `state.json` valt de brug terug op de lokale bron. De brug draait lokaal op elke pc waar hij is geïnstalleerd en ziet alleen cloud-chats die via `deviceExecution` aan dat apparaat gebonden zijn. Alleen echte swarm-sessies met subagents worden gepubliceerd; de Worker laat apparaat-states zonder subagent-leden ook weg. De Worker-limiet blijft 500000 tekens per POST; de brug kort lange velden in en laat het aantal leden/berichten binnen de limiet.

### Automatisch starten en herstarten op Windows

`scripts/win/install.ps1` zet alles klaar en start de brug. Het maakt een opstartitem `freebuff-sync-service.vbs` in de Windows Startup-map (`shell:startup`) dat `scripts/win/freebuff-sync-service.cmd` verborgen start. De launcher zet het werkpad op de repo-map, start `freebuff-sync.py --watchdog` en schrijft de uitvoer naar `~/.agents/swarm-view-bridge.log`. De watchdog start de brug als kindproces en start hem na een crash of stop automatisch opnieuw (3 seconden, met oplopende wachttijd tot 60 seconden bij snelle herstarts). Het slotbestand voorkomt een tweede brug; `freebuff-sync-stop.cmd` zet een stopbestand en stopt zowel watchdog als brug.

- **Uitzetten:** verwijder of verplaats `freebuff-sync-service.vbs` uit `shell:startup` en stop de lopende brug met `scripts/win/freebuff-sync-stop.cmd`.
- **Weer aanzetten:** start `scripts/win/install.ps1` opnieuw, of start `scripts/win/freebuff-sync-service.cmd`.

### Installatie op een tweede Windows-pc (laptop)

De repo bevat geen sleutel. Zet de sleutel één keer in `%USERPROFILE%\.agents\swarm-view-key.txt` (of geef `-KeyFile` mee of gebruik `-PromptKey`).

```powershell
git clone https://github.com/GekkeTovie/swarm-view.git "$env:USERPROFILE\swarm-view"
Set-Location "$env:USERPROFILE\swarm-view"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\win\install.ps1 -Device TovieLaptop
```

Het script controleert Python 3.8+, schrijft `~/.agents/swarm-view.json`, `~/.agents/swarm-view-key.txt` en `~/.agents/swarm-view-python.txt`, maakt het opstartitem en start de brug. De standaard-URL is `https://swarm.tovie.it.com`; gebruik `-Url` voor een andere URL en `-NoStart` om alleen te installeren. Op een laptop met gebruiker Merli staat de repo daarna in `C:\Users\Merli\swarm-view`.

### Vast adres en reverse proxy (VPS)

`swarm.tovie.it.com` wijst via DNS naar de VPS (`185.228.82.238`). Caddy draait daar met config `/home/tovieit/apps/caddy/Caddyfile` en importeert `/home/tovieit/apps/caddy/sites/swarm.caddy`:

```caddyfile
swarm.tovie.it.com {
	import ai_policy
	encode zstd gzip
	reverse_proxy https://swarm-view-4fwg1d.freebuff.site {
		header_up Host swarm-view-4fwg1d.freebuff.site
	}
	header {
		Strict-Transport-Security "max-age=31536000"
		X-Content-Type-Options nosniff
		Referrer-Policy strict-origin-when-cross-origin
		-Server
	}
}
```

Caddy regelt automatisch een Let's Encrypt-certificaat en stuurt HTTP door naar HTTPS. De upstream is de stabiele productie-URL van de Freebuff-site, niet de preview-URL. De productie-omgeving heeft eigen R2-binding `FILES` en secret `SWARM_KEY`; de brug publiceert naar `https://swarm.tovie.it.com`. Na een wijziging: `caddy validate --config /home/tovieit/apps/caddy/Caddyfile` en `caddy reload --config /home/tovieit/apps/caddy/Caddyfile --force`.

### PWA installeren (telefoon en desktop)

De site heeft een webmanifest (`/manifest.webmanifest`), icons van 192 en 512 px (ook maskable) en een service worker (`/sw.js`). De service worker cachet alleen de app-shell; `/api/state` gaat altijd rechtstreeks over het netwerk en wordt nooit uit de cache gelezen.

- **Android (Chrome):** open `https://swarm.tovie.it.com`, tik op het menu (⋮) en kies **App installeren** of **Toevoegen aan startscherm**. De app opent daarna zonder browserbalk op het vaste adres.
- **Desktop (Chrome/Edge):** open `https://swarm.tovie.it.com`, klik op het installatie-icoon in de adresbalk (of menu → **App installeren**).
- **iPhone (Safari, optioneel):** open de site, tik op **Deel** en kies **Zet op beginscherm**.
- Bij een wijziging aan de app-shell: verhoog `CACHE` in `public/sw.js` (nu `swarm-view-v1`) en deploy opnieuw.

### Test met een nagebootste sessie

`freebuff-sync-sim.py` schrijft een echte SQLite-database en Chromium-LevelDB-records in een fixturemap en speelt een sessie met twee golven af (Alpha/Bravo/Charlie, daarna Delta/Echo):

```bash
SIMDIR="$(cygpath -m /tmp/fb-sim)"
python swarm-view/scripts/freebuff-sync-sim.py --fixture-dir "$SIMDIR" --interval 5 --steps 5 &
python swarm-view/scripts/freebuff-sync.py --interval 1 --state "$SIMDIR/state.json" \
  --projects-dir "$SIMDIR/projects" --idb-dir "$SIMDIR/idb/https_freebuff.com_0.indexeddb.leveldb" \
  --lock-file "$SIMDIR/sync.lock"
```

De laatste run live op de Preview-site: de pagina ging zonder reload van `Live` (6 leden, 3 van 6 taken klaar, Golf 1 Klaar / Golf 2 Bezig) naar `Klaar` (6 van 6 klaar, beide golven Klaar, 4 beslissingen) met nul consolefouten. De UI is niet gewijzigd; de Worker ondersteunt nu per apparaat een eigen state en voegt die samen.

### Freebuff-limieten voor Merlijn (gratis gebruiker)

- Maximaal 5 subagents tegelijk.
- Meerdere golven binnen dezelfde sessie mogen; benut het sessie-uur zodra het loopt.
- Maximaal 2 sessies tegelijk, maar vraag Merlijn eerst of hij de dubbele uren daarvoor wil gebruiken voordat je een tweede sessie start.
- Start geen extra swarms daarnaast. Stop als de limiet in zicht komt.

## Lokaal draaien en testen

```bash
node swarm-view/scripts/swarm-view.mjs serve swarm-view/sample-state.json --port 4173
```

Open `http://127.0.0.1:4173/` in de lokale browser.

## Bijwerken en publiceren

```bash
node swarm-view/scripts/swarm-view.mjs agent swarm-view/sample-state.json ada --name Ada --role "Subagent, animatie" --status working --doing "Bezig." --thread animatie --model swarm-worker
node swarm-view/scripts/swarm-view.mjs message swarm-view/sample-state.json ada "@buffy Greep klaar in 3 takes." --mentions "@buffy"
node swarm-view/scripts/swarm-view.mjs file swarm-view/sample-state.json ada assets/zwaard-greep.json --added 48 --removed 6
node swarm-view/scripts/swarm-view.mjs work swarm-view/sample-state.json ada 12m
node swarm-view/scripts/swarm-view.mjs task swarm-view/sample-state.json zwaard-greep done --note "Klaar."
node swarm-view/scripts/swarm-view.mjs decide swarm-view/sample-state.json "Golf 3 gestart."
node swarm-view/scripts/swarm-view.mjs status swarm-view/sample-state.json done
node swarm-view/scripts/swarm-view.mjs push swarm-view/sample-state.json
```

Elke wijziging draait onder een lockbestand (`<state>.lock`) en wordt atoom geschreven. Publiceren probeert het tot 3 keer met time-out; als dat faalt blijft de lokale state staan, meldt de helper de fout en eindigt met exitcode 1. Een volgende wijziging of `push` stuurt de volledige nieuwste staat opnieuw.

Publiceren gebruikt `~/.agents/swarm-view.json` (`url` en `keyFile`), of de omgevingsvariabelen `SWARM_VIEW_URL` en `SWARM_VIEW_KEY`. Zonder config werkt de helper alleen lokaal. De site zelf draait op de Freebuff-site: deploy naar **production** voor `https://swarm-view-4fwg1d.freebuff.site` (waar `https://swarm.tovie.it.com` naartoe proxyt); deploy naar **preview** alleen voor ontwikkeling. De productie-omgeving heeft de R2-binding `FILES` en het secret `SWARM_KEY` nodig.

## Demo-swarm

```bash
node swarm-view/scripts/demo-swarm.mjs --state swarm-view/demo-state.json --interval 1000
```

De demo publiceert een startstate, meldt 6 subagents en 4 taken tegelijk aan (test van de lock), start en rondt daarna in golven alle 10 taken af en logt beslissingen, berichten met @mentions, gewijzigde bestanden en gewerkte tijd. Zet daarna `sample-state.json` terug met `push`.
