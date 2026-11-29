# Buss-rally

Velg Fra- og Til-holdeplass og se de neste avgangene. Bussene som kjører strekningen vises live på kartet. Appen bruker de åpne API-ene til Entur og fungerer i hele Norge. Den starter med Fredrikstad bussterminal → Sarpsborg bussterminal som eksempel.

**Status: MVP (fase 1)**
- Holdeplass-søk med autocomplete (Entur Geocoder)
- De neste avgangene med linje, nedtelling og forsinkelse (Journey Planner v3)
- Kjøretøyene for avgangene dine, og andre busser på de samme linjene rundt ruten, live på kartet med linjenummer, retning, forsinkelse og belegg (Vehicle Positions). Posisjonene oppdateres hvert 5. sekund.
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

## Filer

- `index.html`: oppsett av siden
- `style.css`: utseende (lys og mørk modus, mobil først)
- `app.js`: søk, avganger, polling av kjøretøy og kart (Leaflet + OpenStreetMap)

## Videre

- Fase 2: ruten tegnet på kartet, nedtelling til bussen er ved holdeplassen, forsinkelse
- Fase 3: favoritter, PWA som kan installeres, varsler
