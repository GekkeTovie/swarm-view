# Swarm view

Live donkere webpagina voor een lopende Freebuff-swarm. De skill `agent-fleet` houdt de swarm-state bij als JSON en publiceert die naar de Freebuff Site `swarm-view`. Het vaste adres is **https://swarm.tovie.it.com** (reverse proxy op de VPS naar de productie-Worker `https://swarm-view-4fwg1d.freebuff.site`; preview: https://swarm-view-4fwg1d-preview.freebuff.site). De pagina leest `/api/state` elke 1,2 seconde (15 seconden als het tabblad verborgen is), gebruikt ETag/304 en werkt alleen gewijzigde onderdelen bij. De pagina is installeerbaar als PWA (webmanifest, icons en service worker). De toegang is beveiligd: alleen Merlijns drie gekoppelde apparaten kunnen de pagina, `/api/state` en alle actie-endpoints gebruiken. Per swarm-run kan hij een deelbare kaart (PNG + openbare deellink) maken. De brug logt per swarm een append-only eventlog; de pagina toont alle swarms van de afgelopen zeven dagen en speelt een afgeronde swarm versneld af in de **Replay**-tab (met play/pauze, 1x/4x/16x en een scrubber). Oudere logs worden automatisch opgeruimd.

## Wat de pagina toont

- **Overview:** doel, voortgang, uitklapbare werkstromen met taken en eigenaren, het team met pixel-avatars en de beslissingen.
- **Board:** vier kolommen met zoekveld; kaarten tonen eigenaar, werkstroom en notitie.
- **Members:** lijst met de orchestrator en het team; klik op een lid voor de detailweergave met gewerkte tijd, gewijzigde bestanden (+added/-removed), berichten met @mentions en taken. Op smalle schermen vervangt de detailweergave de lijst.
- **Graph:** honeycomb met de orchestrator in het midden en de werkstromen eromheen; agenten staan in hun hex. Klik op een agent voor de detailweergave, klik op een hex voor het board. De honingraat past op elke breedte: op smalle schermen staat de orchestrator boven en staan de werkstromen in een compacte twee-koloms honingraat eronder, met meegeschaalde labels en de lijst met werkstromen daaronder. Geen horizontaal scrollen.
- **Replay:** de tab **Replay** toont alle swarms van de afgelopen zeven dagen (titel, status, datum, aantal subagents, turns, fouten, blokkades, duur, tokens). Tik een swarm aan en de tijdlijn speelt versneld af: play/pauze, snelheid 1x/4x/16x, scrubber en markers voor subagents, turns, fouten, blokkades en wachtrijen. De orchestrator en de gestarte subagents (met golf en turn) verschijnen op hun tijdstip, met een gebeurtenissenlijst en korte samenvatting. Een lopende swarm is als `Live` gemarkeerd en werkt gewoon; een oude swarm opent in replay-modus.
- **Deel kaart:** de knop `Deel kaart` opent een modal met de kaart van de gekozen run (1080×1350 PNG), **Download PNG**, **Deellink maken** en de lijst **Eerder gedeeld** met intrekken.
- **Apparaten:** de knop `Apparaten` toont de gekoppelde apparaten, maakt koppelcodes voor telefoon en laptop en biedt **Uitloggen**.
- Elke agent krijgt een procedureel pixel-avatar (deterministisch uit het agent-id) met eigen kleur en zachte gloed. Achtergrond: three.js-deeltjesveld. Overgangen: anime.js plus CSS. `prefers-reduced-motion` zet alle loops en overgangen uit.

## Bestanden

- `public/`: de pagina (`index.html`, `styles.css`, `app.js`), `manifest.webmanifest`, `sw.js` (service worker) en `public/vendor/` met self-hosted `anime.min.js` (3.2.2) en `three.min.js` (r149) plus licenties
- `public/icons/`: PWA-icons `icon-192.png`, `icon-512.png`, `icon-maskable-192.png`, `icon-maskable-512.png` en `apple-touch-icon.png`
- `worker/worker.js`: Worker met apparaat-auth (R2 `auth/devices.json`, koppelcodes in `auth/pairing.json`, HttpOnly-cookie `swarm_session`, admin-endpoints onder `/api/auth/admin/*`), beveiligde assets en API, `GET` (ETag/304), `POST /api/state` en `DELETE /api/state` op de R2-binding `FILES` (limiet 500000 tekens per POST), share-API plus openbare `/share/<id>`, en de replay-API (`POST /api/events`, `GET /api/replays`, `GET /api/replay/<device>/<key>`). Elke brug schrijft met `x-swarm-device` naar `devices/<id>.json`; `GET` voegt de apparaten samen tot één live state, zet de apparaatnaam in rollen/beslissingen (ook bij één bron), slaat apparaat-states zonder subagent-leden over en levert `usage`, `runs` en `shortTitle` voor de kaart.
- `manifest.json`: deploy-manifest voor Freebuff Sites
- `sample-state.json`: voorbeelddata met berichten, bestanden en gewerkte tijd
- `scripts/swarm-view.mjs`: state bijwerken, publiceren en lokaal serveren (handmatige helper)
- `scripts/demo-swarm.mjs`: gesimuleerde swarm die de hele keten test
- `scripts/freebuff-sync.py`: automatische brug die actieve Freebuff-sessies lokaal uitleest en publiceert, met `--watchdog` voor automatisch herstarten; verzamelt ook `usage`, `runs` en `shortTitle` voor de share-kaart en houdt de replay-eventlogs bij (ook voor afgeronde runs van de afgelopen zeven dagen; `--events-once` vult ze een keer bij)
- `scripts/freebuff-sync-sim.py`: nagebootste Freebuff-sessie (echte SQLite- en LevelDB-fixture) om de brug te testen
- `scripts/swarm-view-auth.py`: admin- en herstelhulp voor apparaten (lijst, aanmaken, sleutel vernieuwen, koppelcode maken, intrekken) met de admin-sleutel uit `~/.agents/swarm-view-admin-key.txt` of `SWARM_ADMIN_KEY`
- `scripts/swarm-view-pair.py`: wisselt een koppelcode in voor een eigen apparaatsleutel en schrijft `~/.agents/swarm-view.json` bij
- `scripts/win/freebuff-sync-service.cmd`: verborgen Windows-launcher die de watchdog start
- `scripts/win/freebuff-sync-stop.cmd`: stopt brug en watchdog
- `scripts/win/install.ps1`: portable installatie voor Windows (config, sleutel, Python-pad, opstartitem en start; `-PairCode` koppelt zonder de sleutel over te typen)
- `scripts/vendor/chromium_reader/`: gevendorde LevelDB/Blink/Snappy-lezer met `LICENSE` en `PATCHES.txt`
- `site.json`: lokale site-id en URL's (niet in Git; alleen voor beheer)

## Toegang: alleen Merlijns drie apparaten

De Worker beveiligt alles behalve de koppel- en deelroutes. Zonder geldige sessie of apparaatsleutel geeft `/` een redirect naar `/pair`, en geven `/api/state`, `/api/replays`, `/api/replay/*`, `/api/events`, `/app.js`, `/styles.css`, `/vendor/*` en alle schrijf-endpoints `401`. Publiek zijn alleen `/pair`, `/share/<id>`, `/share/<id>.png`, `/manifest.webmanifest`, `/sw.js`, `/icons/*`, `/favicon.ico` en de auth-endpoints `/api/auth/login`, `/api/auth/pair/redeem`, `/api/auth/logout`, `/api/auth/me`.

- **Apparaatsleutels:** elk apparaat heeft een eigen willekeurige sleutel `sv1_...`. De Worker bewaart alleen de SHA-256-hash in R2 `auth/devices.json`. De browser krijgt na inloggen of koppelen een HttpOnly-cookie `swarm_session` (Secure, SameSite=Lax, 1 jaar). Bruggen sturen `x-swarm-key: <apparaatsleutel>` en `x-swarm-device: <apparaat-id>`; een sleutel van apparaat A mag niet als apparaat B publiceren (`403`).
- **Admin- en herstelsleutel:** `SWARM_KEY` in de Worker-env blijft de admin-sleutel. Bewaar hem buiten de repo in `~/.agents/swarm-view-admin-key.txt` (of `SWARM_ADMIN_KEY`). De pc-brug gebruikt hem niet meer; de oude `SWARM_KEY` blijft alleen als fallback voor bestaande bruggen en voor `swarm-view-auth.py`.
- **Telefoon koppelen:** open op de pc `https://swarm.tovie.it.com`, klik op **Apparaten** en daarna op **Telefoon koppelen**. Er verschijnt een code `XXXX-XXXX` en een link; de code is 10 minuten geldig en eenmalig. Open op de telefoon `https://swarm.tovie.it.com/pair`, voer de code in en tik op **Koppelen**. De telefoon krijgt een eigen sleutel en cookie; daarna opent het dashboard. Op iPhone/Android kan hij daarna als PWA op het beginscherm.
- **Laptop koppelen:** klik op de pc op **Apparaten → Laptop koppelen** en gebruik de code op de laptop:

  ```powershell
  git clone https://github.com/GekkeTovie/swarm-view.git "$env:USERPROFILE\swarm-view"
  Set-Location "$env:USERPROFILE\swarm-view"
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\win\install.ps1 -PairCode XXXX-XXXX -Device TovieLaptop
  ```

  `install.ps1` geeft de code door aan `scripts/swarm-view-pair.py`, schrijft de nieuwe sleutel naar `~/.agents/swarm-view-key.txt`, zet `~/.agents/swarm-view.json` op `TovieLaptop` en start de brug. De laptop publiceert daarna met zijn eigen sleutel. Alleen de browser koppelen zonder brug: `python scripts/swarm-view-pair.py --code XXXX-XXXX --device TovieLaptop` en daarna inloggen via `/pair` met de apparaatsleutel, of de koppellink op de laptop openen.
- **Bestaande laptop-sleutel:** de pc heeft al een apparaat `TovieLaptop` aangemaakt en de sleutel staat in `~/.agents/swarm-view-laptop-key.txt`. Wie geen code wil gebruiken, kopieert dat bestand naar `~/.agents/swarm-view-key.txt` op de laptop en start `install.ps1 -Device TovieLaptop`; een koppelcode vernieuwt de sleutel en maakt de oude ongeldig.
- **Herstellen en intrekken:** `python swarm-view/scripts/swarm-view-auth.py list` toont apparaten; `reset --device TovieIT-PC --write-key ...` vernieuwt een sleutel; `pair --device ... --kind phone` maakt een code zonder dashboard; `revoke --device ...` trekt een apparaat in. Een verloren telefoon of laptop trek je direct in; de andere apparaten blijven werken. De admin-sleutel staat nooit in de repo of in de browser.
- **Sessies:** `POST /api/auth/login {key}` logt een browser in met een apparaatsleutel; `POST /api/auth/logout` wist de cookie; `GET /api/auth/me` en `GET /api/auth/devices` tonen de huidige sessie en apparaten. `POST /api/auth/pair/start` maakt een code vanuit een ingelogd apparaat; `POST /api/auth/pair/redeem {code}` wisselt de code eenmalig in.
- **Domein:** Caddy proxyt `swarm.tovie.it.com` naar de productie-Worker en geeft de oorspronkelijke host door in `X-Forwarded-Host`. De Worker gebruikt die host voor same-origin-controles en voor koppel- en deellinks, zodat ze `https://swarm.tovie.it.com/...` blijven en niet het upstream-adres tonen.

## Replay en zeven dagen retentie

De brug schrijft per run een **append-only eventlog** als JSONL naar R2 onder `events/<device>/<starttijd>-<runId>.jsonl`. De Worker voegt alleen nieuwe gebeurtenissen toe (dedupe op event-id, gesorteerd op tijdstip) en leidt de samenvatting en tijdlijn uit die log af. Gebeurtenissen: `start`, `turn` (met tekst en aantal tools), `spawn` (subagent, golf en na welke turn), `error`, `block`, `queue` en `end` (status, tokens, aantal subagents). De brug genereert ze deterministisch uit de run-parts (tijdstippen naar rato van de parts tussen start en einde; fouten uit mislukte tools, blokkades uit hook-/goedkeuringsmeldingen, wachtrijen uit grote golven en rate limits). Een achtergrondthread in de brug scant elke 90 seconden de lokale IndexedDB op runs met subagents van de afgelopen zeven dagen en werkt ook de live cloud-sessies bij.

- **`POST /api/events`** (brug, `x-swarm-key` + `x-swarm-device`): `{runId, startedAt, events:[...]}`; alleen nieuwe ids worden bewaard.
- **`GET /api/replays`** (ingelogd apparaat of admin): lijst van alle swarms van de afgelopen zeven dagen met samenvatting (status, duur, tokens, turns, golven, subagents, fouten, blokkades, wachtrijen).
- **`GET /api/replay/<device>/<key>`** (ingelogd): de volledige tijdlijn van één swarm.
- **Retentie:** bij het posten en bij het openen van de lijst verwijdert de Worker automatisch elk log waarvan de starttijd ouder is dan zeven dagen (`RETENTION_MS`). De lijst-endpoint ruimt direct op tijdens het lezen.
- **In de pagina:** tab **Replay** met de lijst en de speler (play/pauze, 1x/4x/16x, scrubber, klikbare markers, orchestrator en subagent-tiles, gebeurtenissenlijst en statistieken). Een lange swarm start automatisch op 16x, een korte op 4x; een lopende swarm blijft als `Live` zichtbaar en de live-tabs werken ongewijzigd door.

## Deelbare swarm-kaart

Klik in het dashboard op **Deel kaart**. De modal toont de kaart van de gekozen run als 1080×1350 PNG: korte titel (1-4 woorden), tokens van die run met opgesplitste input/output/cached/reasoning, en een honingraat met de orchestrator in het midden en de aangeroepen subagents eromheen (naam, rol, status). De kaart gebruikt alleen echte data uit de run:

- **Tokens:** lokaal uit `run.metrics.usage`; cloud uit de `metrics`-events van de run (`payload.usage`, cumulatief, laatste waarde wint). Ontbreekt `totalTokens`, dan toont de kaart eerlijk `—` en "Tokens niet beschikbaar in deze run"; de brug vult total alleen als input+output bekend zijn.
- **Titel:** de brug maakt `shortTitle` uit het deel voor ` - ` en de eerste vier woorden; de kaart gebruikt die korte titel, de volledige titel staat eronder.
- **Agents:** de leden van die run met hun rol en status; de honingraat groeit mee tot 40 agents (eerste ring 6, daarna tweede ring).
- **Downloaden:** **Download PNG** bewaart de kaart lokaal.
- **Delen:** **Deellink maken** uploadt de PNG en metadata naar R2 (`shares/<id>.json` en `shares/<id>.png`) en geeft een openbare link `https://swarm.tovie.it.com/share/<id>`. Alleen kaarten die je zelf deelt zijn openbaar; het dashboard en `/api/state` blijven privé. De openbare pagina toont de PNG, de titel, tokens en agents, plus **Download PNG**.
- **Intrekken:** in **Eerder gedeeld** klik je op `×` naast een kaart; de link geeft daarna `404`. `DELETE /api/share/<id>` doet hetzelfde via de API.
- **API:** `POST /api/share` (ingelogd) met `{runId,title,shortTitle,status,startedAt,finishedAt,tokens,agents,pngBase64}`; `GET /api/shares` (ingelogd) voor de lijst; `DELETE /api/share/<id>` (ingelogd) om in te trekken. Publiek: `GET /share/<id>` en `GET /share/<id>.png?download=1`.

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
- **Dynamische paden voor tests:** `--projects-dir`, `--idb-dir`, `--blob-dir`, `--state`, `--lock-file`, `--thread <id>`, `--interval`, `--active-stale`, `--done-hold`, `--device`, `--events-once`, `--no-events`, `--watchdog`, `--stop-file`, `--restart-delay`, `--max-restart-delay`.
- **Beperkingen:** de cloud-token-ontsleuteling gebruikt Windows DPAPI/CNG en werkt alleen op Windows; zonder token of `state.json` valt de brug terug op de lokale bron. De brug draait lokaal op elke pc waar hij is geïnstalleerd en ziet alleen cloud-chats die via `deviceExecution` aan dat apparaat gebonden zijn. Alleen echte swarm-sessies met subagents worden gepubliceerd; de Worker laat apparaat-states zonder subagent-leden ook weg. De Worker-limiet blijft 500000 tekens per POST; de brug kort lange velden in en laat het aantal leden/berichten binnen de limiet.

### Automatisch starten en herstarten op Windows

`scripts/win/install.ps1` zet alles klaar en start de brug. Het maakt een opstartitem `freebuff-sync-service.vbs` in de Windows Startup-map (`shell:startup`) dat `scripts/win/freebuff-sync-service.cmd` verborgen start. De launcher zet het werkpad op de repo-map, start `freebuff-sync.py --watchdog` en schrijft de uitvoer naar `~/.agents/swarm-view-bridge.log`. De watchdog start de brug als kindproces en start hem na een crash of stop automatisch opnieuw (3 seconden, met oplopende wachttijd tot 60 seconden bij snelle herstarts). Het slotbestand voorkomt een tweede brug; `freebuff-sync-stop.cmd` zet een stopbestand en stopt zowel watchdog als brug.

- **Uitzetten:** verwijder of verplaats `freebuff-sync-service.vbs` uit `shell:startup` en stop de lopende brug met `scripts/win/freebuff-sync-stop.cmd`.
- **Weer aanzetten:** start `scripts/win/install.ps1` opnieuw, of start `scripts/win/freebuff-sync-service.cmd`.

### Installatie op een tweede Windows-pc (laptop)

De repo bevat geen sleutel. Gebruik een koppelcode van **Apparaten → Laptop koppelen** (of `swarm-view-auth.py pair --device TovieLaptop --kind laptop`):

```powershell
git clone https://github.com/GekkeTovie/swarm-view.git "$env:USERPROFILE\swarm-view"
Set-Location "$env:USERPROFILE\swarm-view"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\win\install.ps1 -PairCode XXXX-XXXX -Device TovieLaptop
```

Het script controleert Python 3.8+, wisselt de code in via `swarm-view-pair.py`, schrijft `~/.agents/swarm-view.json`, `~/.agents/swarm-view-key.txt` en `~/.agents/swarm-view-python.txt`, maakt het opstartitem en start de brug. Zonder code kan het ook met een bestaande sleutel: zet die in `%USERPROFILE%\.agents\swarm-view-key.txt` (of geef `-KeyFile` mee of gebruik `-PromptKey`). De standaard-URL is `https://swarm.tovie.it.com`; gebruik `-Url` voor een andere URL en `-NoStart` om alleen te installeren. Op een laptop met gebruiker Merli staat de repo daarna in `C:\Users\Merli\swarm-view`.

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
- Bij een wijziging aan de app-shell: verhoog `CACHE` in `public/sw.js` (nu `swarm-view-v5`) en de `?v=`-versie in `index.html` en `sw.js` (nu `7`), en deploy opnieuw.

### Test met een nagebootste sessie

`freebuff-sync-sim.py` schrijft een echte SQLite-database en Chromium-LevelDB-records in een fixturemap en speelt een sessie met twee golven af (Alpha/Bravo/Charlie, daarna Delta/Echo):

```bash
SIMDIR="$(cygpath -m /tmp/fb-sim)"
python swarm-view/scripts/freebuff-sync-sim.py --fixture-dir "$SIMDIR" --interval 5 --steps 5 &
python swarm-view/scripts/freebuff-sync.py --interval 1 --state "$SIMDIR/state.json" \
  --projects-dir "$SIMDIR/projects" --idb-dir "$SIMDIR/idb/https_freebuff.com_0.indexeddb.leveldb" \
  --lock-file "$SIMDIR/sync.lock"
```

De laatste run live op `https://swarm.tovie.it.com`: de pc-brug publiceert met de eigen sleutel van `TovieIT-PC` (7 leden, 7 taken, 26.968.507 tokens, korte titel `HF FPV game picker`). Getest zijn: geen toegang zonder sleutel (`/` → `/pair`, `/api/state` en `/app.js` → `401`), apparaatsleutels voor pc en laptop, koppelcode voor de telefoon, share-kaart maken/bekijken/intrekken, en de weergave op 390 px en desktop met nul consolefouten.

### Freebuff-limieten voor Merlijn (gratis gebruiker)

- Maximaal 5 subagents tegelijk.
- Meerdere golven binnen dezelfde sessie mogen; benut het sessie-uur zodra het loopt.
- Maximaal 2 sessies tegelijk, maar vraag Merlijn eerst of hij de dubbele uren daarvoor wil gebruiken voordat je een tweede sessie start.
- Start geen extra swarms daarnaast. Stop als de limiet in zicht komt.

## Lokaal draaien en testen

```bash
node swarm-view/scripts/swarm-view.mjs serve swarm-view/sample-state.json --port 4173
```

Open `http://127.0.0.1:4173/` in de lokale browser. Deze lokale server serveert alleen de statische bestanden en omzeilt de Worker-auth; gebruik de preview- of productie-URL om toegangscontrole te testen.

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

Publiceren gebruikt `~/.agents/swarm-view.json` (`url`, `keyFile` en `device`), of de omgevingsvariabelen `SWARM_VIEW_URL`, `SWARM_VIEW_KEY` en `SWARM_VIEW_DEVICE`. Gebruik daarvoor de apparaatsleutel van dat apparaat; `SWARM_KEY` is alleen de admin-/herstelsleutel. Zonder config werkt de helper alleen lokaal. De site zelf draait op de Freebuff-site: deploy naar **production** voor `https://swarm-view-4fwg1d.freebuff.site` (waar `https://swarm.tovie.it.com` naartoe proxyt); deploy naar **preview** alleen voor ontwikkeling. De productie-omgeving heeft de R2-binding `FILES` en het secret `SWARM_KEY` nodig.

## Demo-swarm

```bash
node swarm-view/scripts/demo-swarm.mjs --state swarm-view/demo-state.json --interval 1000
```

De demo publiceert een startstate, meldt 6 subagents en 4 taken tegelijk aan (test van de lock), start en rondt daarna in golven alle 10 taken af en logt beslissingen, berichten met @mentions, gewijzigde bestanden en gewerkte tijd. Zet daarna `sample-state.json` terug met `push`.
