# Where's my plane?

A tiny, client-only flight tracker POC. Enter a flight number to see its status, route, times, live position, airport weather, and nearby flights for the same aircraft.

**Live:** https://chatrg.github.io/wheres-my-plane/

## How it works (all in the browser)

No server, no build step, no dependencies to install. Open `index.html` directly or host the folder with any static server.

- **Schedule, status, route, times:** FlightStats public flight page, fetched with `proxy.cors.dev` (fallback: Jina Reader) and parsed from its embedded `__NEXT_DATA__`.
- **Live aircraft position:** adsb.lol via `proxy.cors.dev`; fallback adsb.fi via Jina Reader. Only fresh points (<= 5 min) are used.
- **Airline ICAO -> callsign:** adsbdb (direct, CORS enabled).
- **Airport weather:** current METAR observations for departure and arrival airports from the Aviation Weather Center (`aviationweather.gov`) via `proxy.cors.dev`.
- **Past & upcoming flights:** aircraft registration from live ADS-B or Flightradar24, then the Flightradar24 aircraft page for nearby flights; FlightStats seven-day schedule is the fallback.
- **Airport coordinates:** bundled from OurAirports in `airports.js`.
- **Map:** Leaflet + Esri World Light Gray / OpenStreetMap tiles.

## Files

- `index.html` — page markup
- `styles.css` — styles
- `app.js` — lookup, normalization, status logic, weather, history, map
- `airports.js` — airport coordinates (IATA -> lat/lon, ICAO)
- `fonts/` — Instrument Sans + OFL license
