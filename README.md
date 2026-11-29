# Buss-rally

Velg Fra- og Til-holdeplass og se de neste avgangene. Bussene som kjører strekningen vises live på kartet. Appen bruker de åpne API-ene til Entur og fungerer i hele Norge. Den starter med Fredrikstad bussterminal → Sarpsborg bussterminal som eksempel.

**Status: fase 3**
- **Favoritter:** «☆ Lagre» under søkefeltene lagrer strekningen. Favorittene vises som knapper du trykker på for å bytte strekning (× fjerner).
- **Installerbar app (PWA):** kan legges på hjemskjermen og åpnes som en egen app. Android/Chrome: knappen «⬇ Installer» øverst, eller menyen → «Installer app». iPhone/Safari: Del → «Legg til på Hjem-skjerm». Appen åpner seg også uten nett (sanntid krever nett).
- **Varsel før bussen går:** velg en avgang og trykk «Varsle meg» 2, 5 eller 10 min før. Varselet kommer mens appen er åpen eller nylig lagt i bakgrunnen; telefonen kan sette appen på pause etter en stund, så det er ikke en ekte push-tjeneste.
- Holdeplass-søk med autocomplete (Entur Geocoder)
- De neste avgangene med linje, nedtelling og forsinkelse ved holdeplassen din (Journey Planner v3)
- «Bussen er her om 4 min» øverst, og hvor mange stopp unna bussen er
- Innstilte avganger vises tydelig
- Ruten tegnet på kartet for valgt avgang (eller den første)
- Veien hver buss har igjen fram til holdeplassen din, fra GPS-posisjonen eller siste passerte holdeplass. Blå stiplet for alle, heltrukket oransje for den du har valgt. Din egen tur er grønn. Når en buss er valgt, tones de andre ned. Har den valgte avgangen ingen sanntid, vises den der den skal være etter rutetabellen (eller der den starter), med prikket oransje linje. Starter bussen fra holdeplassen din, står det «Bussen starter her». Forklaringen ligger bak «Linjer ▸» øverst til høyre på kartet. Trykk på en linje for å velge bussen.
- Kjøretøyene for avgangene dine, og andre busser på de samme linjene rundt ruten, live på kartet med linjenummer, retning, forsinkelse og belegg (Vehicle Positions)
- Omtrentlig posisjon: når en buss ikke sender GPS (for eksempel Ruter i Oslo når testet), vises den ved siste holdeplass den har passert, med stiplet ring. Popupen viser siste holdeplass, neste holdeplass og antall stopp til din holdeplass.
- Bussikoner med statusmerker: ≈ for omtrentlig posisjon, «zz» for busser som ikke har startet ennå (vises ved startholdeplassen når de starter innen 20 min), klokke for rutetid uten sanntid, bjelle (og et lite hopp) når bussen er ved holdeplassen din, og rød lapp med minutter når den er forsinket. Forklaringen ligger bak «Busser ▸» på kartet.
- Knappen «Stopp» på kartet viser eller skjuler holdeplassene langs rutene: holdeplassene bussen har igjen før den kommer til deg (for valgt avgang, ellers den første), og holdeplassene på din egen tur. Trykk på en holdeplass for navn og forventet tid. Valget huskes.
- «Stort kart»-knappen på kartet skjuler søkefeltene og gjør avgangslisten lav, så kartet får mest mulig plass. Valget huskes.
- Mørk modus: knappen øverst til høyre bytter mellom «Auto» (følger telefonen), «Mørk» og «Lys». I mørk modus blir også kartet mørkt. Valget huskes.
- Merke på hver avgang: «GPS» eller «Omtrentlig», og siste holdeplass bussen passerte
- Live-oppdatering via GraphQL subscriptions (WebSocket). Faller tilbake til å hente posisjoner hvert 5. sekund hvis tilkoblingen faller ut. Kobler fra når appen ligger i bakgrunnen.
- Trykk på en avgang for å følge akkurat den bussen.
- Strekningen du brukte sist, huskes i nettleseren.

## Kjør lokalt

Det er bare statiske filer, uten byggesteg:

```sh
python3 -m http.server 8000
# åpne http://localhost:8000
```

Alle kall går direkte fra nettleseren til `api.entur.io` med headeren `ET-Client-Name: rally-bussapp`.

## På mobilen

Slå på GitHub Pages for repoet (Settings → Pages → «Deploy from a branch», velg branchen og `/ (root)`). Appen ligger da på `https://<bruker>.github.io/buss-rally/`.

## Ny versjon

Når `app.js` eller `style.css` endres, øk `APP_VERSION` i `app.js`, tallet i `?v=` i `index.html` (begge steder) og `CACHE` i `sw.js`. Ellers kan mobilen bruke den gamle versjonen fra mellomlageret i opptil 10 minutter. Versjonen vises nede i venstre hjørne av kartet.

## Filer

- `index.html`: oppsett av siden
- `style.css`: utseende (lys og mørk modus, mobil først)
- `sw.js`: service worker (installerbar app, åpner uten nett, varsler)
- `manifest.webmanifest` og `icons/`: navn og ikoner for hjemskjermen
- `app.js`: søk, avganger, polling av kjøretøy og kart (Leaflet + OpenStreetMap)

## Videre

Ideer: «Gå nå»-varsel ut fra gangtid, avvik og innstillinger (SIRI SX), overganger, din posisjon og nærmeste holdeplass, statistikk over forsinkelser, bysykkel/sparkesykkel.
