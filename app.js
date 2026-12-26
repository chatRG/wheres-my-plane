'use strict';

(function () {
  const POLL_MS = 30000;
  const TONES = ['neutral', 'active', 'good', 'warn', 'bad'];
  const SOURCE_LABELS = {
    'adsb.fi': 'adsb.fi',
    'adsb.lol': 'adsb.lol',
    flightstats: 'FlightStats',
    airport: 'Airport'
  };

  const els = {};
  let map = null;
  let mapGroup = null;
  let controller = null;
  let seq = 0;
  let inflight = false;
  let currentQuery = '';
  let lastData = null;
  let lastDataQuery = '';
  let lastFetchAt = 0;
  let pollTimer = null;
  let msgMode = null;
  let historyController = null;
  let historySeq = 0;
  const historyCache = new Map();
  const dayStatusCache = new Map();
  const HISTORY_TTL_MS = 5 * 60 * 1000;
  let weatherController = null;
  let weatherSeq = 0;
  const weatherCache = new Map();
  const WEATHER_TTL_MS = 5 * 60 * 1000;

  const intFmt = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
  const clockFmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  });

  function $(id) { return document.getElementById(id); }

  function str(value) {
    if (typeof value === 'string') return value.trim();
    if (typeof value === 'number' && isFinite(value)) return String(value);
    return '';
  }

  function num(value) {
    if (typeof value === 'number') return isFinite(value) ? value : null;
    if (typeof value === 'string' && value.trim() !== '') {
      const n = Number(value);
      return isFinite(n) ? n : null;
    }
    return null;
  }

  function normalizeFlight(raw) {
    if (typeof raw !== 'string') return '';
    return raw.replace(/\s+/g, ' ').trim().toUpperCase();
  }

  function escapeHtml(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  function validPoint(obj) {
    if (!obj) return null;
    const lat = num(obj.lat);
    const lon = num(obj.lon);
    if (lat == null || lon == null) return null;
    if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;
    return { lat: lat, lon: lon };
  }

  function fmtInt(value) {
    const n = num(value);
    return n == null ? '' : intFmt.format(Math.round(n));
  }

  function formatAge(seconds) {
    if (seconds == null || !isFinite(seconds)) return '';
    const s = Math.max(0, Math.round(seconds));
    if (s < 60) return s + 's';
    if (s < 3600) return Math.round(s / 60) + 'm';
    if (s < 86400) return Math.round(s / 3600) + 'h';
    return Math.round(s / 86400) + 'd';
  }

  function ageSecondsOf(position) {
    if (!position) return null;
    const given = num(position.ageSeconds);
    if (given != null) return given;
    if (position.observedAt) {
      const t = Date.parse(position.observedAt);
      if (isFinite(t)) return Math.max(0, (Date.now() - t) / 1000);
    }
    return null;
  }

  function sourceLabel(source) {
    const key = str(source).toLowerCase();
    return SOURCE_LABELS[key] || str(source) || 'unknown source';
  }

  function positionFrom(position) {
    const age = formatAge(ageSecondsOf(position));
    let text = 'from ' + sourceLabel(position.source);
    if (age) text += ' · updated ' + age + ' ago';
    return text;
  }

  function cityLine(airport) {
    if (!airport) return '';
    return str(airport.city) || str(airport.name) || str(airport.iata) || '';
  }

  function setTimeLine(el, prefix, time) {
    el.textContent = '';
    if (!time) { el.textContent = '—'; return; }
    const local = str(time.local), tz = str(time.timezone);
    const extra = [];
    const terminal = str(time.terminal), gate = str(time.gate);
    if (terminal) extra.push('Terminal ' + terminal);
    if (gate) extra.push('Gate ' + gate);
    if (!local && !extra.length) { el.textContent = '—'; return; }
    if (local) {
      const main = document.createElement('span');
      main.className = 'time-main';
      main.textContent = prefix + ' ' + (tz ? local + ' ' + tz : local);
      el.appendChild(main);
    }
    if (extra.length) {
      const more = document.createElement('span');
      more.className = 'time-extra';
      more.textContent = extra.join(' · ');
      el.appendChild(more);
    }
  }

  function formatUpdated(iso, tz) {
    if (!iso) return '';
    const date = new Date(iso);
    if (isNaN(date.getTime())) return '';
    let clock;
    try {
      clock = clockFmt.format(date);
    } catch (err) {
      clock = date.toTimeString().slice(0, 8);
    }
    return clock + ' ' + (tz || 'IST');
  }

  function dataLine(data) {
    const parts = [];
    const sources = Array.isArray(data.sources)
      ? data.sources.map(str).filter(Boolean)
      : [];
    if (sources.length) parts.push('Data: ' + sources.join(', '));
    const timezone = data.times && data.times.departure ? str(data.times.departure.timezone) : '';
    const updated = formatUpdated(data.updatedAt, timezone || 'IST');
    if (updated) parts.push('Updated ' + updated);
    return parts.join(' · ');
  }

  function buildMetrics(data) {
    const position = data.position || null;
    const status = data.status || {};
    const dest = (data.route && data.route.destination) || {};
    const items = [];
    const point = position ? validPoint(position) : null;

    if (position && point) {
      const altitude = num(position.altitudeFt);
      const speed = num(position.speedKmh);
      const onGround = position.onGround === true || (position.onGround !== false && altitude === 0);

      if (!onGround) {
        if (altitude != null) items.push(['Altitude', fmtInt(altitude) + ' ft']);
        if (speed != null) items.push(['Ground speed', fmtInt(speed) + ' km/h']);
        items.push(['Position', positionFrom(position)]);
      } else {
        if (status.key === 'landed') items.push(['Status', 'Landed']);
        else if (status.key === 'cancelled') items.push(['Status', 'Cancelled']);
        else items.push(['Status', 'On the ground']);

        let positionText;
        if (position.source === 'airport') {
          if (status.key === 'landed') {
            const city = str(dest.city) || str(dest.iata);
            positionText = city ? 'At ' + city + ' airport' : 'At destination airport';
          } else if (status.key === 'taxiing') {
            positionText = 'Airport location · taxiing';
          } else if (status.key === 'cancelled') {
            positionText = 'Airport location';
          } else {
            positionText = 'Airport location · awaiting departure';
          }
        } else {
          positionText = positionFrom(position);
        }
        items.push(['Position', positionText]);
      }
    } else {
      items.push(['Status', str(status.phaseLabel) || str(status.label) || 'Unknown']);
    }

    const registration = str(data.flight && data.flight.registration);
    if (registration && items.length < 4) items.push(['Registration', registration]);
    return items.slice(0, 4);
  }

  function renderMetrics(items) {
    els.metrics.textContent = '';
    if (!items.length) {
      els.metrics.hidden = true;
      return;
    }
    els.metrics.hidden = false;
    items.forEach(function (item) {
      const row = document.createElement('div');
      row.className = 'metric';
      const dt = document.createElement('dt');
      dt.textContent = item[0];
      const dd = document.createElement('dd');
      dd.textContent = item[1];
      row.appendChild(dt);
      row.appendChild(dd);
      els.metrics.appendChild(row);
    });
  }

  function bearingDeg(a, b) {
    const toRad = Math.PI / 180;
    const toDeg = 180 / Math.PI;
    const lat1 = a.lat * toRad;
    const lat2 = b.lat * toRad;
    const dLon = (b.lon - a.lon) * toRad;
    const y = Math.sin(dLon) * Math.cos(lat2);
    const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
    return (Math.atan2(y, x) * toDeg + 360) % 360;
  }

  function greatCircle(a, b, steps) {
    const toRad = Math.PI / 180;
    const toDeg = 180 / Math.PI;
    const lat1 = a.lat * toRad;
    const lon1 = a.lon * toRad;
    const lat2 = b.lat * toRad;
    const lon2 = b.lon * toRad;
    const d = 2 * Math.asin(Math.sqrt(
      Math.pow(Math.sin((lat2 - lat1) / 2), 2) +
      Math.cos(lat1) * Math.cos(lat2) * Math.pow(Math.sin((lon2 - lon1) / 2), 2)
    ));
    if (!d || !isFinite(d)) return [[a.lat, a.lon], [b.lat, b.lon]];
    const pts = [];
    for (let i = 0; i <= steps; i++) {
      const f = i / steps;
      const A = Math.sin((1 - f) * d) / Math.sin(d);
      const B = Math.sin(f * d) / Math.sin(d);
      const x = A * Math.cos(lat1) * Math.cos(lon1) + B * Math.cos(lat2) * Math.cos(lon2);
      const y = A * Math.cos(lat1) * Math.sin(lon1) + B * Math.cos(lat2) * Math.sin(lon2);
      const z = A * Math.sin(lat1) + B * Math.sin(lat2);
      pts.push([Math.atan2(z, Math.sqrt(x * x + y * y)) * toDeg, Math.atan2(y, x) * toDeg]);
    }
    return pts;
  }

  // ---------------------------------------------------------------------------
  // Client-side data layer. There is no server: FlightStats (schedule/status)
  // and ADS-B (live positions) are fetched in the browser through public
  // CORS-friendly readers, airline codes come straight from adsbdb, and
  // everything is normalized into the object shape the render code below uses.
  // Airport coordinates come from airports.js (window.AIRPORTS).
  // ---------------------------------------------------------------------------

  const prox = (url) => 'https://proxy.cors.dev/?url=' + encodeURIComponent(url);
  const AIRLINE_FALLBACK = {
    '6E': { iata: '6E', icao: 'IGO', name: 'IndiGo' },
    IGO: { iata: '6E', icao: 'IGO', name: 'IndiGo' }
  };
  const OK_TTL_MS = 45000;
  const ERR_TTL_MS = 20000;
  const AIRLINE_TTL_MS = 86400000;
  const entryCache = new Map();
  const airlineCache = new Map();

  function isNum(value) { return typeof value === 'number' && isFinite(value); }

  function roundTo(value, digits) {
    if (!isNum(value)) return null;
    const f = Math.pow(10, digits || 0);
    return Math.round(value * f) / f;
  }

  // FlightStats mixes naive local ISO strings and real UTC strings; naive ones are treated as UTC.
  function parseIso(value) {
    if (typeof value !== 'string' || !value) return NaN;
    return Date.parse(/[zZ]$|[+-]\d\d:?\d\d$/.test(value) ? value : value + 'Z');
  }

  // Balanced-brace extraction for FlightStats' inline `__NEXT_DATA__ = {...};` blob.
  function extractJsonAt(text, start) {
    let depth = 0, inString = false, escaped = false;
    for (let i = start; i < text.length; i++) {
      const c = text[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (c === '\\') escaped = true;
        else if (c === '"') inString = false;
      } else if (c === '"') inString = true;
      else if (c === '{') depth++;
      else if (c === '}' && --depth === 0) return text.slice(start, i + 1);
    }
    throw new Error('unterminated JSON');
  }

  function localHHMM(iso, timeZone) {
    if (!iso || !timeZone) return null;
    try {
      return new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: timeZone }).format(new Date(iso));
    } catch (err) { return null; }
  }

  function fmtCountdown(ms) {
    const m = Math.max(0, Math.floor(ms / 60000));
    return m >= 60 ? Math.floor(m / 60) + 'h ' + String(m % 60).padStart(2, '0') + 'm' : m + 'm';
  }

  function fmtDuration(ms) {
    const m = Math.max(0, Math.round(ms / 60000)), h = Math.floor(m / 60);
    return h ? (m % 60 ? h + 'h ' + (m % 60) + 'm' : h + 'h') : m + 'm';
  }

  // fetch with a timeout and an optional outer AbortSignal (stale-request guard).
  async function fetchWithTimeout(url, options, ms) {
    const opts = Object.assign({}, options || {});
    const outer = opts.signal || null;
    const ctrl = new AbortController();
    let timedOut = false;
    const timer = setTimeout(function () { timedOut = true; ctrl.abort(); }, ms);
    const onAbort = function () { ctrl.abort(); };
    if (outer) {
      if (outer.aborted) ctrl.abort();
      else outer.addEventListener('abort', onAbort, { once: true });
    }
    opts.signal = ctrl.signal;
    try {
      return await fetch(url, opts);
    } catch (err) {
      if (outer && outer.aborted) {
        const abortErr = new Error('Aborted');
        abortErr.name = 'AbortError';
        throw abortErr;
      }
      if (timedOut) {
        const timeoutErr = new Error('Request timed out');
        timeoutErr.name = 'TimeoutError';
        throw timeoutErr;
      }
      throw err;
    } finally {
      clearTimeout(timer);
      if (outer) outer.removeEventListener('abort', onAbort);
    }
  }

  async function fetchJsonSoft(url, signal, ms) {
    try {
      const res = await fetchWithTimeout(url, { headers: { Accept: 'application/json' }, signal: signal }, ms || 7000);
      return res.ok ? await res.json() : null;
    } catch (err) {
      if (err && err.name === 'AbortError') throw err;
      return null;
    }
  }

  // adsbdb: airline IATA <-> ICAO + name (direct from the browser; CORS *).
  async function getAirline(code, signal) {
    const key = String(code).toUpperCase();
    const hit = airlineCache.get(key);
    if (hit && hit.exp > Date.now()) return hit;

    let airline = null, fromApi = false;
    const body = await fetchJsonSoft('https://api.adsbdb.com/v0/airline/' + encodeURIComponent(key), signal, 6000);
    const a = body && Array.isArray(body.response) ? body.response[0] : null;
    if (a && a.icao && a.iata) {
      airline = { iata: String(a.iata).toUpperCase(), icao: String(a.icao).toUpperCase(), name: a.name || null };
      fromApi = true;
    }
    if (!airline && AIRLINE_FALLBACK[key]) airline = Object.assign({}, AIRLINE_FALLBACK[key]);
    const out = { airline: airline, fromApi: fromApi, exp: Date.now() + (airline ? AIRLINE_TTL_MS : ERR_TTL_MS) };
    if (airline) airlineCache.set(key, out);
    return out;
  }

  // Load a FlightStats tracker page: cors.dev first, Jina Reader as backup.
  async function fetchFlightStatsTracker(target, signal) {
    let html = '', lastStatus = 0;
    try {
      const res = await fetchWithTimeout(prox(target), { headers: { Accept: 'text/html,application/xhtml+xml' }, signal: signal }, 16000);
      lastStatus = res.status;
      if (res.ok) html = await res.text();
    } catch (err) {
      if (err && err.name === 'AbortError') throw err;
    }
    if (html.indexOf('__NEXT_DATA__ = ') < 0) {
      try {
        const res = await fetchWithTimeout('https://r.jina.ai/http://' + target.replace(/^https?:\/\//, ''), {
          headers: { 'X-Return-Format': 'html' }, signal: signal
        }, 20000);
        lastStatus = res.status;
        if (res.ok) html = await res.text();
      } catch (err) {
        if (err && err.name === 'AbortError') throw err;
      }
    }
    const marker = '__NEXT_DATA__ = ';
    const at = html.indexOf(marker);
    if (at < 0) {
      if (lastStatus && lastStatus !== 200) throw new Error('FlightStats returned HTTP ' + lastStatus + '. Try again in a moment.');
      throw new Error('FlightStats could not be reached. Check your connection and try again.');
    }
    try {
      const data = JSON.parse(extractJsonAt(html, at + marker.length));
      return (data && data.props && data.props.initialState && data.props.initialState.flightTracker) || null;
    } catch (err) {
      throw new Error('Could not read FlightStats flight data. Try again in a moment.');
    }
  }

  async function getFlightStats(carrier, number, signal) {
    const target = 'https://www.flightstats.com/v2/flight-tracker/' + encodeURIComponent(carrier) + '/' + encodeURIComponent(number);
    const tracker = await fetchFlightStatsTracker(target, signal);
    const flight = tracker && tracker.flight;
    // Unknown flights come back as {} on a 200 page.
    if (!flight || typeof flight !== 'object' || !Object.keys(flight).length) return null;
    return { flight: flight, otherDays: Array.isArray(tracker.otherDays) ? tracker.otherDays : [] };
  }

  // adsb.lol and adsb.fi share this schema. Pick the freshest aircraft matching the callsign.
  function adsbPoint(body, source, callsign) {
    const nowMs = body && isNum(body.now) ? body.now : Date.now();
    let pick = null;
    const list = body && Array.isArray(body.ac) ? body.ac : [];
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      if (!a || !isNum(a.lat) || !isNum(a.lon) || Math.abs(a.lat) > 90 || Math.abs(a.lon) > 180) continue;
      if (String(a.flight == null ? '' : a.flight).trim().toUpperCase() !== callsign) continue;
      const seen = Number(a.seen_pos);
      if (!isFinite(seen) || seen < 0 || seen > 300) continue;
      if (!pick || seen < pick.seen) pick = { a: a, seen: seen };
    }
    if (!pick) return null;
    const a = pick.a, seen = pick.seen, onGround = a.alt_baro === 'ground';
    const alt = onGround ? 0 : isNum(a.alt_geom) ? a.alt_geom : isNum(a.alt_baro) ? a.alt_baro : null;
    const heading = [a.track, a.true_heading, a.mag_heading].filter(isNum)[0];
    return {
      lat: roundTo(a.lat, 6), lon: roundTo(a.lon, 6),
      altitudeFt: alt == null ? null : Math.round(alt),
      speedKmh: isNum(a.gs) ? Math.round(a.gs * 1.852) : null,
      heading: isNum(heading) ? Math.round(heading) : null,
      onGround: onGround, source: source,
      observedAt: new Date(nowMs - seen * 1000).toISOString(), ageSeconds: Math.round(seen),
      registration: a.r || null, hex: a.hex || null
    };
  }

  // Jina Reader returns arbitrary public JSON as text with CORS enabled.
  async function fetchJsonViaJina(targetUrl, signal, ms) {
    try {
      const res = await fetchWithTimeout('https://r.jina.ai/http://' + targetUrl.replace(/^https?:\/\//, ''), {
        headers: { Accept: 'text/plain' }, signal: signal
      }, ms || 9000);
      if (!res.ok) return null;
      const text = await res.text();
      const marker = 'Markdown Content:';
      const at = text.indexOf(marker);
      const body = at >= 0 ? text.slice(at + marker.length) : text;
      const start = body.indexOf('{'), end = body.lastIndexOf('}');
      return start >= 0 && end > start ? JSON.parse(body.slice(start, end + 1)) : null;
    } catch (err) {
      if (err && err.name === 'AbortError') throw err;
      return null;
    }
  }

  async function fetchLivePosition(callsign, signal) {
    // Primary: adsb.lol via cors.dev. Fallback: adsb.fi via Jina Reader.
    const body = await fetchJsonSoft(prox('https://api.adsb.lol/v2/callsign/' + encodeURIComponent(callsign)), signal, 8000);
    const point = adsbPoint(body, 'adsb.lol', callsign);
    if (point) return point;
    const fallback = await fetchJsonViaJina('https://opendata.adsb.fi/api/v2/callsign/' + encodeURIComponent(callsign), signal, 9000);
    return adsbPoint(fallback, 'adsb.fi', callsign);
  }

  // ---------- normalization (same shape the UI was built against) ----------

  function cleanCity(city) {
    return city ? String(city).replace(/\s*\([^)]*\)\s*$/, '').trim() : null;
  }

  function normAirport(ap, fallbackIata) {
    const iata = String((ap && (ap.iata || ap.fs)) || fallbackIata || '').toUpperCase() || null;
    const coords = iata && window.AIRPORTS ? window.AIRPORTS[iata] : null;
    return {
      iata: iata,
      icao: (coords && coords[2]) ? String(coords[2]).toUpperCase() : ((ap && ap.icao) ? String(ap.icao).toUpperCase() : null),
      name: (ap && ap.name) || null,
      city: cleanCity(ap && ap.city) || null,
      country: (ap && ap.country) || null,
      lat: coords ? coords[0] : (ap && isNum(ap.lat) ? ap.lat : null),
      lon: coords ? coords[1] : (ap && isNum(ap.lon) ? ap.lon : null)
    };
  }

  function buildTime(ap, scheduledIso, estIso, estTitle) {
    const times = (ap && ap.times) || {}, sched = times.scheduled || {}, est = times.estimatedActual || {};
    const actual = estIso && estTitle === 'Actual' ? estIso : null;
    const estimated = estIso && estTitle !== 'Actual' ? estIso : null;
    const best = actual || estimated;
    let local = best ? est.time24 || localHHMM(best, ap && ap.timeZoneRegionName) : null;
    if (!local) local = sched.time24 || localHHMM(scheduledIso, ap && ap.timeZoneRegionName);
    return {
      scheduled: scheduledIso || null, estimated: estimated, actual: actual, local: local || null,
      date: ap && ap.date ? String(ap.date).slice(0, 10) : null,
      timezone: est.timezone || sched.timezone || null,
      gate: ap && ap.gate != null ? ap.gate : null,
      terminal: ap && ap.terminal != null ? ap.terminal : null
    };
  }

  // FlightStats positions come newest-first. Keep those for this schedule, oldest->newest, cap 150.
  function fsTrack(fs, now) {
    const positions = fs && fs.positional && fs.positional.flexTrack && fs.positional.flexTrack.positions;
    if (!Array.isArray(positions) || !positions.length) return [];
    const sched = fs.schedule || {};
    const base = parseIso(sched.scheduledDepartureUTC || sched.scheduledDeparture);
    const minT = isFinite(base) ? base - 2 * 3600000 : -Infinity, maxT = now + 5 * 60000;
    const points = [];
    for (let i = 0; i < positions.length; i++) {
      const p = positions[i];
      const t = parseIso(p && p.date);
      if (!isNum(p && p.lat) || !isNum(p && p.lon) || !isFinite(t) || t < minT || t > maxT) continue;
      points.push({
        t: t, lat: roundTo(p.lat, 6), lon: roundTo(p.lon, 6),
        altitudeFt: Math.max(0, Math.round(Number(p.altitudeFt) || 0)),
        speedKmh: Math.round((Number(p.speedMph) || 0) * 1.60934),
        heading: isNum(p.course) ? Math.round(p.course) : null,
        observedAt: new Date(t).toISOString()
      });
    }
    points.sort(function (a, b) { return a.t - b.t; });
    return points.slice(-150).map(function (p) {
      return { lat: p.lat, lon: p.lon, altitudeFt: p.altitudeFt, speedKmh: p.speedKmh, heading: p.heading, observedAt: p.observedAt };
    });
  }

  // "18 min late" / "7 min early" / "on time" from FlightStats' delay wording.
  function delayText(fsStatus, minutes) {
    const wording = String((fsStatus && fsStatus.delayStatus && fsStatus.delayStatus.wording) || (fsStatus && fsStatus.statusDescription) || '');
    const m = wording.match(/(delayed|early)\s+by\s+(\d+)\s*m/i);
    if (m) return m[2] + ' min ' + (m[1].toLowerCase() === 'early' ? 'early' : 'late');
    if (!wording || /on time/i.test(wording)) return 'on time';
    return minutes > 0 ? minutes + ' min late' : minutes < 0 ? (-minutes) + ' min early' : 'on time';
  }

  const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const WEEKDAYS_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

  function parseDayKey(day) {
    if (!day) return null;
    const m = /^(\d{1,2})-([A-Za-z]{3})$/.exec(String(day.date1 || '').trim());
    const mi = m ? MONTHS_SHORT.map(function (x) { return x.toUpperCase(); }).indexOf(m[2].toUpperCase()) : -1;
    const y = Number(day.year);
    if (!m || mi < 0 || !isFinite(y)) return null;
    return y + '-' + String(mi + 1).padStart(2, '0') + '-' + String(Number(m[1])).padStart(2, '0');
  }

  function buildHistorySchedule(days, currentFlightId) {
    const rows = [];
    (days || []).forEach(function (day) {
      const date = parseDayKey(day);
      if (!date) return;
      (day.flights || []).forEach(function (f) {
        const dep = f.departureAirport || {}, arr = f.arrivalAirport || {};
        const url = String(f.url || '');
        const fm = /[?&]flightId=(\d+)/.exec(url);
        const fid = fm ? fm[1] : null;
        rows.push({
          date: date, flightId: fid, dayUrl: url,
          isCurrent: !!(currentFlightId && fid && String(currentFlightId) === fid),
          sortTime: f.sortTime || null,
          origin: { iata: String(dep.iata || dep.fs || '').toUpperCase(), city: cleanCity(dep.city) || '' },
          destination: { iata: String(arr.iata || arr.fs || '').toUpperCase(), city: cleanCity(arr.city) || '' },
          depTime: f.departureTime24 || '', arrTime: f.arrivalTime24 || '',
          depTz: f.departureTimezone || '', arrTz: f.arrivalTimezone || ''
        });
      });
    });
    rows.sort(function (a, b) {
      return (a.date + (a.depTime || '')).localeCompare(b.date + (b.depTime || ''));
    });
    return rows;
  }

  function localDateKey(d) {
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }

  function dateParts(iso) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ''));
    if (!m) return null;
    const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12));
    if (isNaN(d.getTime())) return null;
    return { y: Number(m[1]), m: Number(m[2]), d: Number(m[3]), weekday: WEEKDAYS_SHORT[d.getUTCDay()], month: MONTHS_SHORT[Number(m[2]) - 1] };
  }

  function shortDate(iso, withYear) {
    const p = dateParts(iso);
    if (!p) return iso || '';
    return p.weekday + ' ' + p.d + ' ' + p.month + (withYear ? ' ' + p.y : '');
  }

  function relativeDate(iso, withYear) {
    const now = new Date();
    const today = localDateKey(now);
    const tomorrow = localDateKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1));
    const base = shortDate(iso, withYear);
    if (iso === today) return 'Today · ' + base;
    if (iso === tomorrow) return 'Tomorrow · ' + base;
    return base;
  }

  async function normalizeFlightData(input) {
    const fs = input.fs, carrier = input.carrier, number = input.number;
    const icaoInput = input.icaoInput, airline = input.airline, airlineFromApi = input.airlineFromApi;
    const signal = input.signal;
    const now = Date.now();
    const header = fs.resultHeader || {}, fsStatus = fs.status || {}, note = fs.flightNote || {};
    const sched = fs.schedule || {}, equip = (fs.additionalFlightInfo || {}).equipment || {};
    const historySchedule = buildHistorySchedule(input.otherDays || [], fs.flightId || null);

    const carrierCode = String((header.carrier && header.carrier.fs) || carrier).toUpperCase();
    const flightNumber = String(header.flightNumber || number);
    const icao = (airline && airline.icao) || icaoInput || null;
    const callsign = icao ? icao + flightNumber : null;

    const origin = normAirport(fs.departureAirport, header.departureAirportFS);
    const destination = normAirport(fs.arrivalAirport, header.arrivalAirportFS);
    const divertedRaw = fs.divertedAirport || header.divertedAirport || (fs.positional && fs.positional.divertedAirportCode) || null;
    const diverted = divertedRaw
      ? normAirport(typeof divertedRaw === 'string' ? { iata: divertedRaw } : divertedRaw, typeof divertedRaw === 'string' ? divertedRaw : null)
      : null;
    const originCity = origin.city || origin.iata || 'origin';
    const destCity = destination.city || destination.iata || 'destination';

    const dep = buildTime(fs.departureAirport, sched.scheduledDepartureUTC || sched.scheduledDeparture || null, sched.estimatedActualDepartureUTC || null, sched.estimatedActualDepartureTitle);
    const arr = buildTime(fs.arrivalAirport, sched.scheduledArrivalUTC || sched.scheduledArrival || null, sched.estimatedActualArrivalUTC || null, sched.estimatedActualArrivalTitle);
    const depMs = parseIso(dep.actual || dep.estimated || dep.scheduled);
    const arrMs = parseIso(arr.actual || arr.estimated || arr.scheduled);

    let detail = String(fsStatus.statusDescription || (fsStatus.delayStatus && fsStatus.delayStatus.wording) || '');
    const depDelay = Math.round(Number((fsStatus.delay && fsStatus.delay.departure && fsStatus.delay.departure.minutes) || 0)) || 0;
    const arrDelay = Math.round(Number((fsStatus.delay && fsStatus.delay.arrival && fsStatus.delay.arrival.minutes) || (fsStatus.delayStatus && fsStatus.delayStatus.minutes) || 0)) || 0;
    const code = String(fsStatus.statusCode || '').toUpperCase();
    const phase = String(note.phase || '').toLowerCase();
    const statusText = String(fsStatus.status || '').toLowerCase();

    const cancelled = code === 'C' || note.canceled === true || statusText.indexOf('cancel') === 0;
    const isDiverted = !cancelled && (fsStatus.diverted === true || header.diverted === true || !!divertedRaw || statusText.indexOf('divert') === 0);
    const landed = !cancelled && !isDiverted && (code === 'L' || note.landed === true || phase === 'landed' || statusText.indexOf('arriv') === 0);
    const departed = !cancelled && !isDiverted && !landed && (code === 'A' || note.hasDepartedRunway === true || statusText.indexOf('depart') === 0);

    // ADS-B is only consulted once FlightStats says the flight is off the ground.
    const live = departed && callsign ? await fetchLivePosition(callsign, signal) : null;

    const depLocal = dep.local || '--:--', arrLocal = arr.local || '--:--';
    const maxDelay = Math.max(depDelay, arrDelay);
    const msToDep = depMs - now;
    const S = function (key, label, phaseLabel, tone, description) {
      return { key: key, label: label, detail: detail, description: description, phaseLabel: phaseLabel, tone: tone };
    };
    let status;

    if (cancelled) {
      status = S('cancelled', 'Cancelled', 'Cancelled', 'bad', 'This flight has been cancelled.');
    } else if (isDiverted) {
      status = S('diverted', 'Diverted', 'Diverted', 'bad', 'Diverted to ' + ((diverted && (diverted.city || diverted.iata)) || 'another airport') + '.');
    } else if (landed) {
      status = S('landed', 'Landed', 'Landed', 'good', 'Landed in ' + destCity + ' at ' + arrLocal + ', ' + delayText(fsStatus, arrDelay) + '.');
    } else if (departed) {
      const adsbOnGround = live && live.onGround === true;
      const tookOff = note.hasDepartedRunway === true || ['cruising', 'climbing', 'takeoff', 'descending'].indexOf(phase) !== -1;
      if (phase === 'taxiing') {
        status = S('taxiing', 'Taxiing', 'Taxiing', 'active', 'Taxiing at ' + destCity + ' after landing. Arrives at ' + arrLocal + ', ' + delayText(fsStatus, arrDelay) + '.');
      } else if (adsbOnGround && tookOff) {
        // FlightStats hasn't caught up with the landing yet; ADS-B shows it on the ground.
        status = S('landing', 'Landing', 'Taxiing after landing', 'active', 'Landing at ' + destCity + '. Arrives at ' + arrLocal + ', ' + delayText(fsStatus, arrDelay) + '.');
      } else {
        const phaseLabels = { cruising: 'Cruising', climbing: 'Climbing', takeoff: 'Climbing', descending: 'Descending', landing: 'Descending' };
        const phaseLabel = phaseLabels[phase] || (note.hasDepartedRunway === false ? 'Taxiing' : 'Climbing');
        status = phaseLabel === 'Taxiing'
          ? S('taxiing', 'Taxiing', 'Taxiing', 'active', 'Taxiing at ' + originCity + '. Departs at ' + depLocal + '.')
          : S('airborne', 'In the air', phaseLabel, 'active', 'In the air from ' + originCity + ' to ' + destCity + '. Arrives at ' + arrLocal + ', ' + delayText(fsStatus, arrDelay) + '.');
      }
    } else if (note.hasDepartedGate === true) {
      const eta = isFinite(msToDep) && msToDep > 0 ? ', in ' + fmtCountdown(msToDep) : '';
      status = S('taxiing', 'Taxiing', 'Taxiing', 'active', 'Taxiing at ' + originCity + '. Departs at ' + depLocal + eta + '.');
    } else if (isFinite(msToDep) && msToDep > 0 && msToDep <= 45 * 60000) {
      status = S('boarding', 'Boarding', 'Boarding soon', 'active', 'Boarding soon in ' + originCity + '. Departs at ' + depLocal + '.');
    } else if (isFinite(msToDep) && msToDep <= 0 && now - depMs > 15 * 60000) {
      if (!detail || /^on time$/i.test(detail)) detail = 'Delayed';
      status = S('scheduled', 'Delayed', 'Scheduled', 'warn', 'Delayed on the ground in ' + originCity + '. Was due to depart at ' + depLocal + ', ' + fmtCountdown(now - depMs) + ' ago.');
    } else if (isFinite(msToDep) && msToDep <= 0) {
      status = S('scheduled', 'Scheduled', 'Scheduled', 'neutral', 'On the ground in ' + originCity + '. Departure was due at ' + depLocal + '; awaiting takeoff.');
    } else {
      const eta = isFinite(msToDep) ? ', in ' + fmtCountdown(msToDep) : '';
      status = S('scheduled', 'Scheduled', 'Scheduled', maxDelay > 15 ? 'warn' : 'neutral', 'On the ground in ' + originCity + '. Departs at ' + depLocal + eta + '.');
    }
    const key = status.key;

    // Track: FlightStats points oldest->newest, then the live ADS-B fix if it is newer.
    const track = fsTrack(fs, now);
    if (live && (!track.length || parseIso(track[track.length - 1].observedAt) < parseIso(live.observedAt))) {
      track.push({ lat: live.lat, lon: live.lon, altitudeFt: live.altitudeFt, speedKmh: live.speedKmh, heading: live.heading, observedAt: live.observedAt });
    }
    if (track.length > 150) track.splice(0, track.length - 150);

    const atAirport = function (ap) {
      return ap && isNum(ap.lat) && isNum(ap.lon)
        ? { lat: ap.lat, lon: ap.lon, altitudeFt: 0, speedKmh: 0, heading: null, onGround: true, source: 'airport', observedAt: null, ageSeconds: null, track: track }
        : null;
    };
    const livePos = live
      ? { lat: live.lat, lon: live.lon, altitudeFt: live.altitudeFt, speedKmh: live.speedKmh, heading: live.heading, onGround: live.onGround, source: live.source, observedAt: live.observedAt, ageSeconds: live.ageSeconds, track: track }
      : null;

    let position = null, progress = 0;
    if (key === 'landed') {
      position = atAirport(destination); progress = 1;
    } else if (key === 'diverted') {
      position = atAirport(diverted);
    } else if (key === 'scheduled' || key === 'boarding' || (key === 'taxiing' && !departed)) {
      position = atAirport(origin);
    } else if (key !== 'cancelled') {
      position = livePos;
      if (!position && track.length) {
        // No live fix: only trust the latest FlightStats point if it is reasonably fresh.
        const last = track[track.length - 1];
        const age = Math.max(0, Math.round((now - parseIso(last.observedAt)) / 1000));
        if (age <= 900) position = Object.assign({}, last, { onGround: false, source: 'flightstats', ageSeconds: age, track: track });
      }
      const span = arrMs - depMs, frac = span > 0 ? (now - depMs) / span : 0.5;
      progress = Math.round(Math.min(0.97, Math.max(0.02, isFinite(frac) ? frac : 0.5)) * 1000) / 1000;
    }

    const sources = ['FlightStats'];
    if (airlineFromApi) sources.push('adsbdb');
    if (live && live.source !== 'flightstats') sources.push(live.source);

    const schedSpan = parseIso(arr.scheduled) - parseIso(dep.scheduled);
    const duration = (fs.additionalFlightInfo && fs.additionalFlightInfo.flightDuration) || (isFinite(schedSpan) && schedSpan > 0 ? fmtDuration(schedSpan) : null);

    return {
      flight: {
        iata: carrierCode + ' ' + flightNumber,
        carrier: carrierCode,
        number: flightNumber,
        icao: icao || null,
        callsign: callsign || null,
        airline: (header.carrier && header.carrier.name) || (airline && airline.name) || null,
        aircraft: equip.name || null,
        aircraftCode: equip.iata || null,
        registration: (live && live.registration) || null,
        hex: (live && live.hex) || null
      },
      status: status,
      route: { origin: origin, destination: destination, diverted: diverted },
      times: { departure: dep, arrival: arr, duration: duration },
      position: position,
      progress: progress,
      historySchedule: historySchedule,
      updatedAt: new Date(now).toISOString(),
      sources: sources
    };
  }

  // "6E 606" / "6E606" -> IATA; "IGO606" -> ICAO callsign.
  function parseQuery(raw) {
    const q = String(raw).toUpperCase().replace(/[\s\-_.]+/g, '');
    const iata = q.match(/^([A-Z0-9]{2})(\d{1,5})$/);
    if (iata) return { iata: iata[1], icao: null, number: iata[2] };
    const icao = q.match(/^([A-Z]{3})(\d{1,5})$/);
    if (icao) return { iata: null, icao: icao[1], number: icao[2] };
    return null;
  }

  // Full lookup: resolve airline -> FlightStats -> live ADS-B if airborne -> normalize.
  async function lookupFlight(raw, signal, options) {
    const fresh = !!(options && options.fresh);
    const parsed = parseQuery(raw);
    if (!parsed) throw new Error("That flight number doesn't look right. Try 6E 606 or 6E 209.");

    let carrier = parsed.iata, number = parsed.number;
    let airline = null, airlineFromApi = false, icaoInput = null;
    if (!carrier) {
      const info = await getAirline(parsed.icao, signal);
      if (!info.airline || !info.airline.iata) {
        throw new Error('Unknown airline code "' + parsed.icao + '". Try the IATA form, e.g. 6E 201.');
      }
      carrier = info.airline.iata;
      airline = info.airline;
      airlineFromApi = info.fromApi;
      icaoInput = info.airline.icao;
    }

    const key = carrier + ' ' + number;
    if (!fresh) {
      const cached = entryCache.get(key);
      if (cached && cached.exp > Date.now()) {
        if (cached.error) throw new Error(cached.error);
        return cached.payload;
      }
    }

    try {
      const results = await Promise.all([
        getFlightStats(carrier, number, signal),
        airline ? Promise.resolve({ airline: airline, fromApi: airlineFromApi }) : getAirline(carrier, signal)
      ]);
      const fsEntry = results[0], airlineInfo = results[1];
      const fs = fsEntry && fsEntry.flight;
      if (!fs) {
        const message = "Couldn't find that flight. Check the number and try again.";
        entryCache.set(key, { exp: Date.now() + ERR_TTL_MS, error: message });
        throw new Error(message);
      }
      const normalized = await normalizeFlightData({
        fs: fs, otherDays: fsEntry.otherDays || [], carrier: carrier, number: number, icaoInput: icaoInput,
        airline: airlineInfo.airline, airlineFromApi: airlineInfo.fromApi, signal: signal
      });
      const payload = Object.assign({ ok: true, query: raw }, normalized);
      entryCache.set(key, { exp: Date.now() + OK_TTL_MS, payload: payload });
      return payload;
    } catch (err) {
      if (err && err.name === 'AbortError') throw err;
      const cached = entryCache.get(key);
      if (!cached || cached.exp <= Date.now()) {
        entryCache.set(key, { exp: Date.now() + ERR_TTL_MS, error: err && err.message ? err.message : "Couldn't get flight data right now. Try again in a moment." });
      }
      throw err;
    }
  }

  // ---------- Past & upcoming flights (same aircraft, or the flight number as fallback) ----------

  async function fetchTextSoft(url, signal, ms) {
    try {
      const res = await fetchWithTimeout(url, { headers: { Accept: 'text/html,text/plain' }, signal: signal }, ms || 15000);
      return res.ok ? await res.text() : null;
    } catch (err) {
      if (err && err.name === 'AbortError') throw err;
      return null;
    }
  }

  function to24Time(raw) {
    const s = String(raw || '').replace(/\s+/g, ' ').trim();
    if (!s) return null;
    if (/^\d{1,2}:\d{2}$/.test(s)) return s.length === 4 ? '0' + s : s;
    const m = s.match(/(\d{1,2}):(\d{2})\s*(AM|PM)/i);
    if (!m) return null;
    let h = Number(m[1]) % 12;
    if (/PM/i.test(m[3])) h += 12;
    return String(h).padStart(2, '0') + ':' + m[2];
  }

  function frTime(raw) {
    const s = String(raw || '').replace(/\s+/g, ' ').trim();
    if (!s || !/[0-9]/.test(s) || /Not available/i.test(s)) return null;
    return to24Time(s);
  }

  function parseFrAirport(td) {
    if (!td) return { iata: '', city: '' };
    const link = td.querySelector('a');
    const cityEl = link ? link.querySelector('span.truncate') : null;
    const m = String(td.textContent || '').match(/([A-Z]{3})\s*Airport IATA code/);
    return { iata: m ? m[1] : '', city: cityEl ? String(cityEl.textContent || '').trim() : '' };
  }

  function cleanFrStatus(raw) {
    const s = String(raw || '').replace(/\s+/g, ' ').trim();
    let m = s.match(/Landed\s+(\d{1,2}:\d{2}\s*[AP]M)/i);
    if (m) return 'Landed ' + to24Time(m[1]);
    m = s.match(/Est\.?\s*dep\.?\s*(\d{1,2}:\d{2}\s*[AP]M)/i);
    if (m) return 'Est. dep. ' + to24Time(m[1]);
    if (/Cancel+ed|canceled/i.test(s)) return 'Cancelled';
    m = s.match(/Delayed\s+(?:by\s+)?(\d+\s*m(?:in)?)/i);
    if (m) return 'Delayed ' + m[1].replace(/\s+/g, '');
    if (/Scheduled/i.test(s)) return 'Scheduled';
    m = s.match(/(Departed|Arrived|Estimated|Expected)\s+(\d{1,2}:\d{2}\s*[AP]M)/i);
    if (m) return m[1] + ' ' + to24Time(m[2]);
    const cut = s.split(/Estimated|Download KML|Available with/i)[0].trim();
    return cut ? cut.slice(0, 48) : '—';
  }

  function parseFrAircraftRows(html) {
    if (!html || typeof DOMParser === 'undefined') return [];
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const nodes = doc.querySelectorAll('tr[data-flight-id]');
    const rows = [];
    for (let i = 0; i < nodes.length; i++) {
      const tds = nodes[i].children;
      if (tds.length < 9) continue;
      const timeEl = tds[0].querySelector('time');
      const date = timeEl ? timeEl.getAttribute('datetime') : null;
      const flightNo = String(tds[1].textContent || '').replace(/\s+/g, '').toUpperCase();
      const origin = parseFrAirport(tds[2]), destination = parseFrAirport(tds[3]);
      if (!date || !flightNo || !origin.iata || !destination.iata) continue;
      const depTime = frTime(tds[5].textContent), arrTime = frTime(tds[7].textContent);
      rows.push({
        date: date, flightNo: flightNo, origin: origin, destination: destination,
        depTime: depTime, arrTime: arrTime,
        arrivesNextDay: !!(depTime && arrTime && arrTime < depTime),
        status: cleanFrStatus(tds[8].textContent)
      });
    }
    return rows;
  }

  function currentStatusText(status, data) {
    const label = str(status && status.label), detail = str(status && status.detail);
    let base = label;
    if (status && status.key === 'landed' && data && data.times && data.times.arrival && data.times.arrival.local) {
      base = 'Landed ' + data.times.arrival.local;
    }
    return base + (detail && detail.toLowerCase() !== label.toLowerCase() ? ' · ' + detail : '');
  }

  async function fr24Registration(data, signal) {
    const code = String((data.flight.carrier || '') + (data.flight.number || '')).toLowerCase().replace(/[^a-z0-9]/g, '');
    if (!code || typeof DOMParser === 'undefined') return null;
    const html = await fetchTextSoft(prox('https://www.flightradar24.com/data/flights/' + encodeURIComponent(code)), signal, 16000);
    if (!html) return null;
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const nodes = doc.querySelectorAll('tr[data-flight-id]');
    const targetDate = data.times && data.times.departure && data.times.departure.date;
    for (let i = 0; i < nodes.length; i++) {
      const tds = nodes[i].children;
      if (tds.length < 4) continue;
      const timeEl = tds[0].querySelector('time');
      const date = timeEl ? timeEl.getAttribute('datetime') : null;
      if (targetDate && date && date !== targetDate) continue;
      const cell = String(tds[3].textContent || '').replace(/\s+/g, ' ');
      const m = cell.match(/Aircraft type code\s*([A-Z0-9-]+?)\s*Aircraft registration/i);
      if (m && m[1]) return m[1].toUpperCase();
    }
    return null;
  }

  async function buildAircraftHistory(data, signal) {
    const key = data.status && data.status.key;
    if (key === 'scheduled' || key === 'boarding' || key === 'cancelled') return null;
    let reg = data.flight.registration || null;
    if (!reg) reg = await fr24Registration(data, signal);
    if (!reg) return null;
    const html = await fetchTextSoft(prox('https://www.flightradar24.com/data/aircraft/' + encodeURIComponent(reg.toLowerCase())), signal, 16000);
    const rows = parseFrAircraftRows(html);
    if (!rows.length) return null;
    const targetDate = data.times && data.times.departure && data.times.departure.date;
    const code = String((data.flight.carrier || '') + (data.flight.number || '')).replace(/\s+/g, '').toUpperCase();
    let idx = -1;
    for (let i = 0; i < rows.length; i++) {
      if (rows[i].flightNo === code && (!targetDate || rows[i].date === targetDate)) { idx = i; break; }
    }
    if (idx < 0) return null;

    const past = rows.slice(idx + 1, idx + 6).reverse();
    const future = rows.slice(Math.max(0, idx - 5), idx).reverse();
    const cur = Object.assign({}, rows[idx], { status: currentStatusText(data.status, data), isCurrent: true, state: 'current' });
    past.forEach(function (r) { r.state = 'past'; });
    future.forEach(function (r) { r.state = 'upcoming'; });
    const nextRow = future.length ? future[0] : null;
    if (nextRow) nextRow.isNext = true;
    const selected = past.concat([cur], future);
    const next = nextRow ? {
      flightNo: nextRow.flightNo, origin: nextRow.origin, destination: nextRow.destination,
      date: nextRow.date, depTime: nextRow.depTime, arrTime: nextRow.arrTime,
      arrivesNextDay: nextRow.arrivesNextDay, status: nextRow.status
    } : null;
    return {
      scope: 'aircraft',
      subject: 'Aircraft ' + reg + ' · the same plane before and after this flight',
      rows: selected,
      next: next
    };
  }

  function dayStatusText(ft) {
    const s = (ft && ft.status) || {}, note = (ft && ft.flightNote) || {};
    const txt = str(s.status), code = str(s.statusCode).toUpperCase();
    let label = '';
    if (code === 'C' || /cancel/i.test(txt)) label = 'Cancelled';
    else if (s.diverted || ft.divertedAirport || /divert/i.test(txt)) label = 'Diverted';
    else if (code === 'L' || note.landed === true || /arriv|landed/i.test(txt)) label = 'Landed';
    else if (code === 'A' || /depart/i.test(txt)) label = 'Departed';
    else if (/sched/i.test(txt)) label = 'Scheduled';
    else label = txt;
    if (!label) return null;
    const detail = str(s.statusDescription);
    if (detail && detail.toLowerCase() !== label.toLowerCase()) label += ' · ' + detail;
    return label;
  }

  async function getDayStatus(dayUrl, flightId, signal) {
    const key = String(flightId || dayUrl || '');
    if (!key) return null;
    const hit = dayStatusCache.get(key);
    if (hit && hit.exp > Date.now()) return hit.value;
    if (!dayUrl) return null;
    let abs;
    if (/^https?:/i.test(dayUrl)) abs = dayUrl;
    else {
      const rel = dayUrl.charAt(0) === '/' ? dayUrl : '/' + dayUrl;
      abs = 'https://www.flightstats.com' + (rel.indexOf('/v2/') === 0 ? '' : '/v2') + rel;
    }
    let tracker = null;
    try {
      tracker = await fetchFlightStatsTracker(abs, signal);
    } catch (err) {
      if (err && err.name === 'AbortError') throw err;
      return null;
    }
    const value = tracker && tracker.flight ? dayStatusText(tracker.flight) : null;
    if (value) dayStatusCache.set(key, { exp: Date.now() + 6 * 3600000, value: value });
    return value;
  }

  async function buildScheduleHistory(data, signal) {
    const base = data.historySchedule || [];
    if (!base.length) return null;
    const now = Date.now();
    const rows = await Promise.all(base.map(async function (r) {
      const row = Object.assign({}, r, { flightNo: data.flight.iata || '' });
      const when = parseIso(r.sortTime);
      if (r.isCurrent) {
        row.state = 'current';
        row.status = currentStatusText(data.status, data);
      } else if (isFinite(when) && when > now) {
        row.state = 'upcoming';
        row.status = 'Scheduled';
      } else {
        row.state = 'past';
        row.status = (await getDayStatus(r.dayUrl, r.flightId, signal)) || '—';
      }
      return row;
    }));
    let next = null;
    for (let i = 0; i < rows.length; i++) {
      const when = parseIso(rows[i].sortTime);
      if (isFinite(when) && when > now) {
        rows[i].isNext = true;
        next = {
          flightNo: rows[i].flightNo, origin: rows[i].origin, destination: rows[i].destination,
          date: rows[i].date, depTime: rows[i].depTime, arrTime: rows[i].arrTime,
          arrivesNextDay: false, status: rows[i].status
        };
        break;
      }
    }
    return {
      scope: 'flight',
      subject: (data.flight.iata || 'This flight') + ' · nearby dates',
      rows: rows.slice(0, 11),
      next: next
    };
  }

  async function buildHistory(data, signal) {
    let hist = null;
    try {
      hist = await buildAircraftHistory(data, signal);
    } catch (err) {
      if (err && err.name === 'AbortError') throw err;
      hist = null;
    }
    if (!hist) hist = await buildScheduleHistory(data, signal);
    return hist;
  }

  function historyTone(text) {
    const s = String(text || '').toLowerCase();
    if (/cancel|divert/.test(s)) return 'bad';
    if (/delay/.test(s)) return 'warn';
    if (/landed|arrived/.test(s)) return 'good';
    if (/est\.|dep|air|board|taxi/.test(s)) return 'active';
    return 'neutral';
  }

  // ---------- Airport weather (current METAR from aviationweather.gov) ----------

  const WX_COVER = {
    FEW: 'Few clouds', SCT: 'Scattered clouds', BKN: 'Broken clouds', OVC: 'Overcast',
    SKC: 'Clear', CLR: 'Clear', NSC: 'No significant cloud', NCD: 'No cloud detected',
    CAVOK: 'Ceiling and visibility OK'
  };
  const WX_COVER_CLASS = { FEW: 'cov-few', SCT: 'cov-sct', BKN: 'cov-bkn', OVC: 'cov-ovc' };
  const WX_CODE = {
    HZ: 'Haze', BR: 'Mist', FG: 'Fog', FZFG: 'Freezing fog', FU: 'Smoke', DU: 'Dust', SA: 'Sand',
    SQ: 'Squalls', TS: 'Thunderstorm', TSRA: 'Thunderstorm with rain', SHRA: 'Rain showers',
    RA: 'Rain', '-RA': 'Light rain', '+RA': 'Heavy rain', DZ: 'Drizzle', '-DZ': 'Light drizzle',
    '+DZ': 'Heavy drizzle', SN: 'Snow', '-SN': 'Light snow', '+SN': 'Heavy snow', SH: 'Showers',
    GR: 'Hail', GS: 'Small hail', UP: 'Unknown precipitation', VA: 'Volcanic ash',
    PO: 'Dust whirls', FC: 'Funnel cloud', SS: 'Sandstorm', DS: 'Duststorm'
  };
  const WX_CATS = ['VFR', 'MVFR', 'IFR', 'LIFR'];
  const WX_DIRS_SHORT = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
  const WX_DIRS_LONG = ['north', 'north-east', 'east', 'south-east', 'south', 'south-west', 'west', 'north-west'];

  function wxCondition(m) {
    const raw = str(m && m.wxString).toUpperCase();
    if (!raw) return '';
    return raw.split(/\s+/).map(function (tok) { return WX_CODE[tok] || tok; }).join(', ');
  }

  function wxWindInfo(m) {
    if (!m || m.wspd === null || m.wspd === undefined || m.wspd === '') return null;
    const speed = Number(m.wspd);
    if (!isFinite(speed)) return null;
    if (speed <= 0) return { calm: true, deg: null, value: 'Calm', aria: 'Wind calm' };
    let deg = null, shortDir = 'VRB', longDir = 'variable';
    if (typeof m.wdir === 'number' && isFinite(m.wdir)) {
      deg = ((m.wdir % 360) + 360) % 360;
      const i = Math.round(deg / 45) % 8;
      shortDir = WX_DIRS_SHORT[i];
      longDir = WX_DIRS_LONG[i];
    }
    const gust = Number(m.wgst);
    const hasGust = m.wgst !== null && m.wgst !== undefined && isFinite(gust) && gust > 0;
    return {
      calm: false, deg: deg,
      value: shortDir + ' ' + Math.round(speed) + ' kt' + (hasGust ? ' G ' + Math.round(gust) : ''),
      aria: 'Wind from ' + longDir + ' at ' + Math.round(speed) + ' knots' + (hasGust ? ', gusts ' + Math.round(gust) + ' knots' : '')
    };
  }

  function wxVisibilityInfo(v) {
    if (v === null || v === undefined || v === '') return null;
    let plus = false, n;
    if (typeof v === 'string' && v.indexOf('+') !== -1) { plus = true; n = parseFloat(v); }
    else n = Number(v);
    if (!isFinite(n)) return null;
    const km = n * 1.609344;
    const shown = km >= 10 ? String(Math.round(km)) : km.toFixed(1);
    return {
      text: shown + (plus ? '+' : '') + ' km',
      pct: Math.max(4, Math.min(100, (km / 10) * 100)),
      tone: km < 1.5 ? 'low' : (km < 4 ? 'mid' : 'high'),
      aria: 'Visibility ' + shown + (plus ? ' plus' : '') + ' kilometres'
    };
  }

  function wxShortAlt(ft) {
    return ft >= 1000 ? Math.round(ft / 1000) + 'k' : Math.round(ft) + ' ft';
  }

  function wxCloudInfo(m) {
    const layers = (Array.isArray(m && m.clouds) ? m.clouds : []).slice(0, 3).map(function (c) {
      return { cover: str(c && c.cover).toUpperCase(), base: Number(c && c.base) };
    }).filter(function (c) { return c.cover; });
    if (layers.length) {
      const text = layers.map(function (c) {
        return c.cover + (isFinite(c.base) && c.base >= 0 ? ' ' + wxShortAlt(c.base) : '');
      }).join(' · ');
      const aria = layers.map(function (c) {
        return (WX_COVER[c.cover] || c.cover) + (isFinite(c.base) && c.base >= 0 ? ' at ' + c.base.toLocaleString('en-US') + ' feet' : '');
      }).join(', ');
      return { layers: layers, text: text, aria: 'Clouds: ' + aria };
    }
    const cover = str(m && m.cover).toUpperCase();
    let text = WX_COVER[cover] || 'Clear';
    if (cover === 'CAVOK') text = 'CAVOK';
    else if (cover === 'SKC' || cover === 'CLR' || !cover) text = 'Clear';
    return { layers: [], text: text, aria: 'Clouds: ' + (WX_COVER[cover] || 'clear') };
  }

  function wxCategory(m) {
    const c = str(m && m.fltCat).toUpperCase();
    return WX_CATS.indexOf(c) !== -1 ? c : '';
  }

  function wxObserved(m) {
    let d = null;
    const t = Number(m && m.obsTime);
    if (isFinite(t) && t > 0) d = new Date(t * 1000);
    else if (m && m.reportTime) d = new Date(m.reportTime);
    if (!d || isNaN(d.getTime())) return '';
    const hhmm = String(d.getUTCHours()).padStart(2, '0') + ':' + String(d.getUTCMinutes()).padStart(2, '0') + ' UTC';
    const age = Math.max(0, Math.round((Date.now() - d.getTime()) / 60000));
    return hhmm + ' · ' + (age < 1 ? 'just now' : age + ' min ago');
  }

  function wxEl(tag, cls, text) {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text !== undefined && text !== null) el.textContent = text;
    return el;
  }

  function wxSvgEl(tag, attrs) {
    const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
    Object.keys(attrs || {}).forEach(function (k) { el.setAttribute(k, attrs[k]); });
    return el;
  }

  function wxWindVisual(info) {
    const box = wxEl('div', 'wx-viz-visual');
    box.setAttribute('role', 'img');
    box.setAttribute('aria-label', info ? info.aria : 'Wind data unavailable');
    if (!info) { box.appendChild(wxEl('span', 'wx-viz-na', '—')); return box; }
    const svg = wxSvgEl('svg', { viewBox: '0 0 64 64', 'aria-hidden': 'true', focusable: 'false' });
    svg.appendChild(wxSvgEl('circle', { cx: 32, cy: 35, r: 22, fill: '#faf9f5', stroke: '#c9cac3', 'stroke-width': 1.4 }));
    svg.appendChild(wxSvgEl('path', { d: 'M32 9v3.5M32 57.5V61M6 35h3.5M54.5 35H58', fill: 'none', stroke: '#c9cac3', 'stroke-width': 1.4, 'stroke-linecap': 'round' }));
    const n = wxSvgEl('text', { x: 32, y: 8.2, 'text-anchor': 'middle', 'font-size': 7, 'font-weight': 700, fill: '#6d747c' });
    n.textContent = 'N';
    svg.appendChild(n);
    if (!info.calm && info.deg !== null) {
      const g = wxSvgEl('g', { transform: 'rotate(' + info.deg + ' 32 35)' });
      g.appendChild(wxSvgEl('path', { d: 'M32 17v18', fill: 'none', stroke: '#c2410c', 'stroke-width': 2.2, 'stroke-linecap': 'round' }));
      g.appendChild(wxSvgEl('path', { d: 'M28 29l4 6 4-6', fill: 'none', stroke: '#c2410c', 'stroke-width': 2.2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
      svg.appendChild(g);
    }
    svg.appendChild(wxSvgEl('circle', { cx: 32, cy: 35, r: info.calm ? 4 : 2.2, fill: '#c2410c' }));
    box.appendChild(svg);
    return box;
  }

  function wxVisibilityVisual(info) {
    const box = wxEl('div', 'wx-viz-visual');
    box.setAttribute('role', 'img');
    box.setAttribute('aria-label', info ? info.aria : 'Visibility data unavailable');
    if (!info) { box.appendChild(wxEl('span', 'wx-viz-na', '—')); return box; }
    const vis = wxEl('div', 'wx-vis');
    const track = wxEl('div', 'wx-vis-track');
    const fill = wxEl('span', 'wx-vis-fill vis-' + info.tone);
    fill.style.width = info.pct.toFixed(1) + '%';
    track.appendChild(fill);
    vis.appendChild(track);
    const scale = wxEl('div', 'wx-vis-scale');
    scale.appendChild(wxEl('span', '', '0'));
    scale.appendChild(wxEl('span', '', '10 km'));
    vis.appendChild(scale);
    box.appendChild(vis);
    return box;
  }

  function wxCloudVisual(info) {
    const box = wxEl('div', 'wx-viz-visual');
    box.setAttribute('role', 'img');
    box.setAttribute('aria-label', info.aria);
    const sky = wxEl('div', 'wx-sky' + (info.layers.length ? '' : ' is-clear'));
    info.layers.forEach(function (c) {
      const band = wxEl('span', 'wx-cloud-band ' + (WX_COVER_CLASS[c.cover] || 'cov-sct'));
      const pct = isFinite(c.base) && c.base >= 0 ? Math.max(4, Math.min(94, (c.base / 12000) * 100)) : 8;
      band.style.bottom = pct.toFixed(1) + '%';
      sky.appendChild(band);
    });
    box.appendChild(sky);
    return box;
  }

  function renderWeather(spots, byId) {
    els.weather.hidden = false;
    els.weatherEmpty.hidden = true;
    els.weatherEmpty.textContent = '';
    els.weatherGrid.hidden = false;
    els.weatherGrid.textContent = '';

    spots.forEach(function (spot) {
      const ap = spot.airport || {};
      const icao = str(ap.icao).toUpperCase();
      const m = byId && icao ? byId[icao] : null;
      const card = wxEl('article', 'wx-card');
      const head = wxEl('div', 'wx-card-head');
      const ident = wxEl('div', '');
      ident.appendChild(wxEl('p', 'wx-role', spot.role));
      const h4 = wxEl('h4', 'wx-airport');
      h4.appendChild(wxEl('span', 'wx-code', ap.iata || icao || '—'));
      h4.appendChild(document.createTextNode(ap.city || ap.name || ''));
      ident.appendChild(h4);
      head.appendChild(ident);

      const cat = m ? wxCategory(m) : '';
      if (cat) {
        const badge = wxEl('span', 'wx-cat cat-' + cat.toLowerCase());
        badge.appendChild(wxEl('span', 'wx-cat-dot'));
        badge.appendChild(document.createTextNode(cat));
        head.appendChild(badge);
      }
      card.appendChild(head);

      if (!m) {
        card.appendChild(wxEl('p', 'wx-line', 'No current METAR reported for this airport.'));
        els.weatherGrid.appendChild(card);
        return;
      }

      const summary = wxEl('div', 'wx-summary');
      const temp = Number(m.temp);
      const hasTemp = m.temp !== null && m.temp !== undefined && isFinite(temp);
      summary.appendChild(wxEl('span', 'wx-temp', hasTemp ? Math.round(temp) + '°C' : '—'));
      const cond = wxCondition(m);
      if (cond) summary.appendChild(wxEl('span', 'wx-cond', cond));
      card.appendChild(summary);

      const wind = wxWindInfo(m);
      const vis = wxVisibilityInfo(m.visib);
      const clouds = wxCloudInfo(m);
      const viz = wxEl('div', 'wx-viz');

      const addViz = function (label, value, visual) {
        const item = wxEl('div', 'wx-viz-item');
        item.appendChild(visual);
        item.appendChild(wxEl('p', 'wx-viz-label', label));
        item.appendChild(wxEl('p', 'wx-viz-value', value));
        viz.appendChild(item);
      };
      addViz('Wind', wind ? wind.value : '—', wxWindVisual(wind));
      addViz('Visibility', vis ? vis.text : '—', wxVisibilityVisual(vis));
      addViz('Clouds', clouds.text, wxCloudVisual(clouds));
      card.appendChild(viz);

      const meta = [];
      const altim = Number(m.altim);
      if (m.altim !== null && m.altim !== undefined && isFinite(altim)) meta.push('QNH ' + Math.round(altim) + ' hPa');
      const dewp = Number(m.dewp);
      if (m.dewp !== null && m.dewp !== undefined && isFinite(dewp)) meta.push('Dew point ' + Math.round(dewp) + '°C');
      const obs = wxObserved(m);
      if (obs) meta.push(obs);
      if (meta.length) card.appendChild(wxEl('p', 'wx-meta', meta.join(' · ')));

      els.weatherGrid.appendChild(card);
    });
  }

  const PLANE_PATH = 'M12 2c-.9 0-1.6 1.3-1.6 3v4.2L3 13.4v2.2l7.4-2.3v4.1L8 19.2V21l4-1.1 4 1.1v-1.8l-2.4-1.8v-4.1l7.4 2.3v-2.2L13.6 9.2V5c0-1.7-.7-3-1.6-3z';

  function showMapFallback(data, message) {
    if (map) {
      try { map.remove(); } catch (err) { /* ignore */ }
      map = null;
      mapGroup = null;
    }
    const el = els.map;
    el.textContent = '';
    el.classList.add('is-fallback');

    const origin = (data.route && data.route.origin) || {};
    const dest = (data.route && data.route.destination) || {};
    const originLabel = (cityLine(origin) ? cityLine(origin) + ' ' : '') + '(' + (str(origin.iata) || '—') + ')';
    const destLabel = (cityLine(dest) ? cityLine(dest) + ' ' : '') + '(' + (str(dest.iata) || '—') + ')';
    const routeText = originLabel + '  →  ' + destLabel;

    const box = document.createElement('div');
    box.className = 'map-fallback';
    const routeEl = document.createElement('p');
    routeEl.className = 'map-fallback-route';
    routeEl.textContent = routeText;
    const msgEl = document.createElement('p');
    msgEl.className = 'map-fallback-msg';
    msgEl.textContent = message;
    box.appendChild(routeEl);
    box.appendChild(msgEl);
    el.appendChild(box);
    el.setAttribute('aria-label', routeText + '. ' + message);
  }

  function renderMap(data) {
    const route = data.route || {};
    const origin = route.origin || {};
    const dest = route.destination || {};
    const position = data.position || null;
    const L = window.L;

    if (!L || typeof L.map !== 'function') {
      showMapFallback(data, 'Map unavailable offline');
      return;
    }

    const o = validPoint(origin);
    const d = validPoint(dest);
    if (!o || !d) {
      showMapFallback(data, 'Route map unavailable');
      return;
    }

    const el = els.map;
    if (!map) {
      el.textContent = '';
      el.classList.remove('is-fallback');
      const reduce = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
      map = L.map(el, {
        zoomControl: true,
        attributionControl: true,
        scrollWheelZoom: false,
        minZoom: 2,
        zoomAnimation: !reduce,
        fadeAnimation: !reduce,
        markerZoomAnimation: !reduce
      });
      // CARTO's light basemap now serves watermark tiles without an API key, so the
      // light-gray Esri canvas is used instead. Full credit lives in the attribution control.
      L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Light_Gray_Base/MapServer/tile/{z}/{y}/{x}', {
        maxZoom: 19,
        attribution: 'Tiles &copy; Esri — Esri, HERE, Garmin, &copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors, and the GIS user community'
      }).addTo(map);
      mapGroup = L.layerGroup().addTo(map);
    }

    map.invalidateSize();
    mapGroup.clearLayers();

    const boundsPoints = [];

    // Planned route: great-circle arc, dashed.
    const routePoints = greatCircle(o, d, 72);
    L.polyline(routePoints, {
      color: '#ffffff',
      weight: 5,
      opacity: 0.6,
      lineCap: 'round',
      interactive: false
    }).addTo(mapGroup);
    L.polyline(routePoints, {
      color: '#3c434b',
      weight: 2.3,
      opacity: 0.95,
      dashArray: '1 8',
      lineCap: 'round',
      interactive: false
    }).addTo(mapGroup);
    boundsPoints.push([o.lat, o.lon], [d.lat, d.lon]);

    // Airport pins with IATA tags.
    const posPoint = position ? validPoint(position) : null;
    function addAirport(point, iata) {
      const planeHere = !!posPoint && Math.abs(posPoint.lat - point.lat) < 0.002 && Math.abs(posPoint.lon - point.lon) < 0.002;
      const icon = L.divIcon({
        className: 'airport-icon',
        html: '<span class="airport-pin' + (planeHere ? ' below' : '') + '"><span class="airport-code">' + escapeHtml(str(iata) || '—') + '</span><span class="airport-dot"></span></span>',
        iconSize: [0, 0],
        iconAnchor: [0, 0]
      });
      L.marker([point.lat, point.lon], {
        icon: icon,
        interactive: false,
        keyboard: false,
        zIndexOffset: 200
      }).addTo(mapGroup);
    }
    addAirport(o, origin.iata);
    addAirport(d, dest.iata);

    // Flown track: solid accent line.
    if (position && Array.isArray(position.track)) {
      const trackPoints = [];
      position.track.forEach(function (tp) {
        const pt = validPoint(tp);
        if (pt) {
          trackPoints.push([pt.lat, pt.lon]);
          boundsPoints.push([pt.lat, pt.lon]);
        }
      });
      if (trackPoints.length >= 2) {
        L.polyline(trackPoints, {
          color: '#c2410c',
          weight: 2.5,
          opacity: 0.9,
          lineCap: 'round',
          lineJoin: 'round',
          interactive: false
        }).addTo(mapGroup);
      }
    }

    // Plane marker at the live position.
    if (position && posPoint) {
      let heading = num(position.heading);
      if (heading == null) heading = bearingDeg(posPoint, d);
      heading = ((heading % 360) + 360) % 360;
      const planeIcon = L.divIcon({
        className: 'plane-icon',
        html: '<span class="plane-halo"><svg class="plane-svg" viewBox="0 0 24 24" aria-hidden="true" style="transform:rotate(' + heading.toFixed(1) + 'deg)"><path d="' + PLANE_PATH + '"/></svg></span>',
        iconSize: [36, 36],
        iconAnchor: [18, 18]
      });
      L.marker([posPoint.lat, posPoint.lon], {
        icon: planeIcon,
        interactive: false,
        keyboard: false,
        zIndexOffset: 1000
      }).addTo(mapGroup);
      boundsPoints.push([posPoint.lat, posPoint.lon]);
    }

    const bounds = L.latLngBounds(boundsPoints);
    if (bounds.isValid()) {
      map.fitBounds(bounds, { padding: [52, 56], maxZoom: 8 });
    }

    const originName = cityLine(origin) || str(origin.iata);
    const destName = cityLine(dest) || str(dest.iata);
    let positionNote = '';
    if (position) {
      positionNote = position.onGround === false
        ? ' with the aircraft in the air'
        : ' with the aircraft on the ground';
    }
    el.setAttribute('aria-label', 'Map of the route from ' + originName + ' to ' + destName + positionNote + '.');
  }

  function isLive(data) {
    if (!data) return false;
    const key = data.status && data.status.key;
    if (key === 'airborne' || key === 'landing') return true;
    return !!(data.position && data.position.onGround === false);
  }

  function stopPolling() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function startPollingIfLive(data) {
    stopPolling();
    if (!isLive(data)) return;
    pollTimer = setInterval(function () {
      if (document.visibilityState !== 'visible') return;
      if (inflight || !currentQuery) return;
      if (!lastData || !isLive(lastData)) return;
      loadFlight(currentQuery, { quiet: true });
    }, POLL_MS);
  }

  function abortWeather() {
    weatherSeq++;
    if (weatherController) {
      try { weatherController.abort(); } catch (err) { /* ignore */ }
      weatherController = null;
    }
  }

  function hideWeather() {
    abortWeather();
    if (!els.weather) return;
    els.weather.hidden = true;
    els.weatherGrid.hidden = true;
    els.weatherGrid.textContent = '';
    els.weatherEmpty.hidden = true;
    els.weatherEmpty.textContent = '';
  }

  function setWeatherMessage(text) {
    els.weather.hidden = false;
    els.weatherGrid.hidden = true;
    els.weatherGrid.textContent = '';
    els.weatherEmpty.hidden = false;
    els.weatherEmpty.textContent = text;
  }

  async function loadWeather(data) {
    abortWeather();
    const route = data.route || {};
    const origin = route.origin || {}, destination = route.destination || {};
    const spots = [];
    if (origin.icao) spots.push({ role: 'Departure', airport: origin });
    if (destination.icao) spots.push({ role: 'Arrival', airport: destination });
    if (!spots.length) { hideWeather(); return; }

    const ids = [];
    spots.forEach(function (s) {
      const id = String(s.airport.icao).toUpperCase();
      if (ids.indexOf(id) === -1) ids.push(id);
    });
    const key = ids.join(',');
    const hit = weatherCache.get(key);
    if (hit && hit.exp > Date.now()) { renderWeather(spots, hit.byId); return; }

    const mySeq = weatherSeq;
    const ctrl = new AbortController();
    weatherController = ctrl;
    setWeatherMessage('Loading airport weather…');
    try {
      const url = 'https://aviationweather.gov/api/data/metar?ids=' + encodeURIComponent(key) + '&format=json';
      const body = await fetchJsonSoft(prox(url), ctrl.signal, 12000);
      if (mySeq !== weatherSeq) return;
      if (!Array.isArray(body)) throw new Error('Weather unavailable');
      const byId = {};
      body.forEach(function (m) {
        const id = str(m && m.icaoId).toUpperCase();
        if (id) byId[id] = m;
      });
      weatherCache.set(key, { exp: Date.now() + WEATHER_TTL_MS, byId: byId });
      renderWeather(spots, byId);
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      if (mySeq === weatherSeq) setWeatherMessage('Weather data is unavailable right now.');
    } finally {
      if (weatherController === ctrl) weatherController = null;
    }
  }

  function abortHistory() {
    historySeq++;
    if (historyController) {
      try { historyController.abort(); } catch (err) { /* ignore */ }
      historyController = null;
    }
  }

  function hideHistory() {
    abortHistory();
    if (!els.history) return;
    els.history.hidden = true;
    els.historySub.textContent = '';
    els.historyEmpty.hidden = true;
    els.historyEmpty.textContent = '';
    els.historyWrap.hidden = true;
    els.historyBody.textContent = '';
  }

  function appendBadge(parent, text) {
    const badge = document.createElement('span');
    badge.className = 'ht-badge';
    badge.textContent = text;
    parent.appendChild(badge);
  }

  function renderHistory(hist) {
    els.history.hidden = false;
    els.historySub.textContent = hist.subject || '';
    els.historyBody.textContent = '';
    hist.rows.forEach(function (r) {
      const tr = document.createElement('tr');
      if (r.isNext) tr.className = 'is-next';
      else if (r.isCurrent) tr.className = 'is-current';

      const tdDate = document.createElement('td');
      const dateSpan = document.createElement('span');
      dateSpan.className = 'ht-date';
      dateSpan.textContent = relativeDate(r.date, false);
      tdDate.appendChild(dateSpan);
      if (r.isNext) appendBadge(tdDate, 'Next');
      else if (r.isCurrent) appendBadge(tdDate, 'This flight');
      tr.appendChild(tdDate);

      const tdFlight = document.createElement('td');
      tdFlight.className = 'ht-flight';
      tdFlight.textContent = r.flightNo || '—';
      tr.appendChild(tdFlight);

      const tdRoute = document.createElement('td');
      const airports = document.createElement('div');
      airports.className = 'ht-airports';
      const o = r.origin || {}, d = r.destination || {};
      airports.textContent = (o.iata || '—') + ' → ' + (d.iata || '—');
      tdRoute.appendChild(airports);
      if (o.city || d.city) {
        const cities = document.createElement('div');
        cities.className = 'ht-cities';
        cities.textContent = (o.city || '—') + ' → ' + (d.city || '—');
        tdRoute.appendChild(cities);
      }
      tr.appendChild(tdRoute);

      const tdDep = document.createElement('td');
      tdDep.textContent = r.depTime || '—';
      tr.appendChild(tdDep);

      const tdArr = document.createElement('td');
      tdArr.appendChild(document.createTextNode(r.arrTime || '—'));
      if (r.arrTime && r.arrivesNextDay) {
        const plus = document.createElement('span');
        plus.className = 'ht-nextday';
        plus.textContent = '+1';
        tdArr.appendChild(plus);
      }
      tr.appendChild(tdArr);

      const tdStatus = document.createElement('td');
      const status = document.createElement('span');
      status.className = 'ht-status tone-' + historyTone(r.status);
      const dot = document.createElement('span');
      dot.className = 'ht-dot';
      dot.setAttribute('aria-hidden', 'true');
      status.appendChild(dot);
      status.appendChild(document.createTextNode(r.status || '—'));
      tdStatus.appendChild(status);
      tr.appendChild(tdStatus);

      els.historyBody.appendChild(tr);
    });

    els.historyEmpty.hidden = true;
    els.historyEmpty.textContent = '';
    els.historyWrap.hidden = false;
  }

  async function loadHistory(data) {
    abortHistory();
    const key = (str(data.flight && data.flight.iata) || str(data.query) || '') + '|' +
      str(data.times && data.times.departure && data.times.departure.date);
    const hit = historyCache.get(key);
    if (hit && hit.exp > Date.now()) {
      renderHistory(hit.history);
      return;
    }
    const mySeq = historySeq;
    const ctrl = new AbortController();
    historyController = ctrl;
    els.history.hidden = false;
    els.historySub.textContent = '';
    els.historyWrap.hidden = true;
    els.historyBody.textContent = '';
    els.historyEmpty.hidden = false;
    els.historyEmpty.textContent = 'Loading past and upcoming flights…';
    try {
      const hist = await buildHistory(data, ctrl.signal);
      if (mySeq !== historySeq) return;
      if (!hist || !hist.rows || !hist.rows.length) { hideHistory(); return; }
      historyCache.set(key, { exp: Date.now() + HISTORY_TTL_MS, history: hist });
      renderHistory(hist);
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      if (mySeq === historySeq) hideHistory();
    } finally {
      if (historyController === ctrl) historyController = null;
    }
  }

  function showMessage(text, isError) {
    els.msg.hidden = false;
    els.msg.classList.toggle('is-error', !!isError);
    els.msg.textContent = text;
    msgMode = isError ? 'error' : 'loading';
  }

  function clearMessage() {
    els.msg.hidden = true;
    els.msg.classList.remove('is-error');
    els.msg.textContent = '';
    msgMode = null;
  }

  function setBusy(busy, query) {
    els.trackBtn.disabled = busy;
    els.trackBtn.textContent = busy ? 'Looking up…' : 'Track';
    els.refreshBtn.disabled = busy;

    if (busy) {
      if (lastData && !els.result.hidden) {
        els.result.classList.add('is-loading');
        els.result.setAttribute('aria-busy', 'true');
        if (msgMode === 'loading') clearMessage();
      } else {
        showMessage('Looking up ' + query + '…', false);
      }
    } else {
      els.result.classList.remove('is-loading');
      els.result.removeAttribute('aria-busy');
      if (msgMode === 'loading') clearMessage();
    }
  }

  function setQueryURL(query) {
    try {
      const url = window.location.pathname + '?number=' + encodeURIComponent(query);
      window.history.replaceState(null, '', url);
    } catch (err) { /* ignore */ }
  }

  function showLookupError(message) {
    stopPolling();
    hideHistory();
    hideWeather();
    lastData = null;
    lastDataQuery = '';
    els.result.hidden = true;
    els.result.classList.remove('is-loading');
    els.result.removeAttribute('aria-busy');
    showMessage(message, true);
    document.title = "Where's my plane?";
  }

  function showResult(data, query) {
    const flight = data.flight || {};
    const status = data.status || {};
    const route = data.route || {};
    const origin = route.origin || {};
    const dest = route.destination || {};
    const times = data.times || {};
    const departure = times.departure || {};
    const arrival = times.arrival || {};

    const flightNo = str(flight.iata) || str(data.query) || query;
    els.flightNo.textContent = flightNo;

    const metaParts = [str(flight.airline), str(flight.aircraft)].filter(Boolean);
    els.flightMeta.textContent = metaParts.join(' · ');
    els.flightMeta.hidden = metaParts.length === 0;

    const tone = TONES.indexOf(status.tone) !== -1 ? status.tone : 'neutral';
    els.pill.className = 'pill tone-' + tone;
    els.statusLabel.textContent = str(status.label) || 'Status unavailable';
    const detail = str(status.detail);
    els.statusDetail.textContent = detail;
    els.statusDetail.hidden = !detail;

    const description = str(status.description);
    els.desc.textContent = description;
    els.desc.hidden = !description;

    els.originCity.textContent = cityLine(origin);
    els.originCity.title = str(origin.name);
    els.originCode.textContent = str(origin.iata) || '—';
    setTimeLine(els.originTime, 'Departs', departure);

    els.destCity.textContent = cityLine(dest);
    els.destCity.title = str(dest.name);
    els.destCode.textContent = str(dest.iata) || '—';
    setTimeLine(els.destTime, 'Arrives', arrival);

    const duration = str(times.duration);
    els.duration.textContent = duration;
    els.duration.hidden = !duration;

    els.dataLine.textContent = dataLine(data);

    els.result.hidden = false;
    renderMetrics(buildMetrics(data));
    renderMap(data);
    startPollingIfLive(data);
    document.title = flightNo + " · Where's my plane?";
  }

  async function loadFlight(query, options) {
    const quiet = !!(options && options.quiet);
    const q = normalizeFlight(query);

    if (!q) {
      showMessage('Enter a flight number, e.g. 6E 606.', true);
      return;
    }

    if (controller) controller.abort();
    const mySeq = ++seq;
    const ctrl = new AbortController();
    controller = ctrl;
    inflight = true;
    currentQuery = q;

    if (!quiet) {
      setQueryURL(q);
      hideHistory();
      hideWeather();
      setBusy(true, q);
    }

    try {
      let payload;
      try {
        payload = await lookupFlight(q, ctrl.signal, { fresh: quiet || lastDataQuery === q });
      } catch (netErr) {
        if (netErr && netErr.name === 'AbortError') throw netErr;
        throw netErr;
      }

      if (mySeq !== seq) return;

      if (!payload || payload.ok !== true) {
        throw new Error("Couldn't get flight data right now. Try again in a moment.");
      }

      lastFetchAt = Date.now();
      lastData = payload;
      lastDataQuery = q;

      if (msgMode === 'error') clearMessage();
      if (!quiet) setBusy(false);
      showResult(payload, q);
      if (!quiet) {
        loadWeather(payload);
        loadHistory(payload);
      }
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      if (mySeq !== seq) return;
      if (quiet) return;

      const message = err && err.message
        ? err.message
        : "Couldn't get flight data right now. Try again in a moment.";
      const sameFlight = !!(lastData && lastDataQuery === q && !els.result.hidden);
      setBusy(false);
      if (sameFlight) {
        showMessage(message, true);
      } else {
        showLookupError(message);
      }
    } finally {
      if (mySeq === seq) {
        inflight = false;
        if (controller === ctrl) controller = null;
      }
    }
  }

  function init() {
    els.form = $('search-form');
    els.input = $('flight-input');
    els.trackBtn = $('track-btn');
    els.msg = $('status-msg');
    els.result = $('result');
    els.flightNo = $('flight-no');
    els.flightMeta = $('flight-meta');
    els.pill = $('status-pill');
    els.statusLabel = $('status-label');
    els.statusDetail = $('status-detail');
    els.desc = $('status-desc');
    els.originCity = $('origin-city');
    els.originCode = $('origin-code');
    els.originTime = $('origin-time');
    els.destCity = $('dest-city');
    els.destCode = $('dest-code');
    els.destTime = $('dest-time');
    els.duration = $('duration');
    els.map = $('map');
    els.metrics = $('metrics');
    els.dataLine = $('data-line');
    els.refreshBtn = $('refresh-btn');
    els.history = $('history');
    els.historySub = $('history-sub');
    els.historyEmpty = $('history-empty');
    els.historyWrap = $('history-wrap');
    els.historyBody = $('history-body');
    els.weather = $('weather');
    els.weatherEmpty = $('weather-empty');
    els.weatherGrid = $('weather-grid');

    els.form.addEventListener('submit', function (ev) {
      ev.preventDefault();
      const q = normalizeFlight(els.input.value);
      if (!q) {
        showMessage('Enter a flight number, e.g. 6E 606.', true);
        els.input.focus();
        return;
      }
      els.input.value = q;
      loadFlight(q);
    });

    els.refreshBtn.addEventListener('click', function () {
      if (inflight || !currentQuery) return;
      loadFlight(currentQuery);
    });

    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState !== 'visible') return;
      if (inflight || !currentQuery || !lastData || !isLive(lastData)) return;
      if (Date.now() - lastFetchAt > POLL_MS) loadFlight(currentQuery, { quiet: true });
    });

    const params = new URLSearchParams(window.location.search);
    const initial = normalizeFlight(params.get('number') || '');
    if (initial) {
      els.input.value = initial;
      loadFlight(initial);
    } else {
      els.input.value = '';
      els.result.hidden = true;
      hideHistory();
      hideWeather();
      showMessage('Enter a flight number to see where it is.', false);
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
