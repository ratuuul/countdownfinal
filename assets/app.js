(() => {
  "use strict";

  const STORAGE_KEY = "vacationTracker_v1";
  const STORAGE_BACKUP_KEY = "vacationTracker_v1_backup";
  const WEATHER_TTL = 10 * 60 * 1000;

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  const icon = (name, cls = "icon") =>
    `<svg class="${cls}" aria-hidden="true"><use href="#${name}"></use></svg>`;

  const reduceMotion = () =>
    Boolean(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);

  function escapeHtml(value) {
    return String(value ?? "").replace(
      /[&<>"']/g,
      (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
    );
  }

  function uuid() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }

  function pad(n) {
    return String(n).padStart(2, "0");
  }

  function localISODate(d = new Date()) {
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  // ===== STATE =====
  let storageAvailable = true;
  let loadedFromStorage = false;

  function defaultState() {
    return {
      vacations: [],
      settings: { theme: null, distanceUnit: "km", currentLocation: null },
    };
  }

  function readStoredState(key) {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch (err) {
      console.warn(`Could not parse ${key}`, err);
      return null;
    }
  }

  function loadState() {
    try {
      const primary = readStoredState(STORAGE_KEY);
      if (primary) {
        loadedFromStorage = true;
        return primary;
      }
      const backup = readStoredState(STORAGE_BACKUP_KEY);
      if (backup) {
        loadedFromStorage = true;
        localStorage.setItem(STORAGE_KEY, JSON.stringify(backup));
        return backup;
      }
    } catch (err) {
      storageAvailable = false;
      console.warn("Local storage read failed", err);
    }
    return defaultState();
  }

  function saveState() {
    try {
      const payload = JSON.stringify(state);
      localStorage.setItem(STORAGE_KEY, payload);
      localStorage.setItem(STORAGE_BACKUP_KEY, payload);
      storageAvailable = true;
      loadedFromStorage = true;
      updateStorageInfo();
      return true;
    } catch (err) {
      storageAvailable = false;
      console.warn("Local storage save failed", err);
      updateStorageInfo();
      toast("Storage is unavailable in this browser mode");
      return false;
    }
  }

  function normalizeVacation(v) {
    const lat = Number(v.lat);
    const lon = Number(v.lon);
    const date = typeof v.date === "string" ? v.date : "";
    const startAt = v.startAt || new Date().toISOString();
    return {
      id: v.id ? String(v.id) : uuid(),
      destination: String(v.destination || "").trim(),
      lat: Number.isFinite(lat) ? lat : 0,
      lon: Number.isFinite(lon) ? lon : 0,
      timezone: v.timezone ? String(v.timezone) : null,
      date,
      notes: v.notes ? String(v.notes) : "",
      archived: Boolean(v.archived),
      createdAt: v.createdAt || localISODate(),
      startAt,
      completedAt: v.completedAt || null,
    };
  }

  let state = loadState();

  function migrateState() {
    state.vacations = Array.isArray(state.vacations)
      ? state.vacations
          .filter(
            (v) =>
              v &&
              typeof v.destination === "string" &&
              v.destination.trim() &&
              typeof v.date === "string" &&
              v.date,
          )
          .map(normalizeVacation)
      : [];
    state.settings = state.settings || {};
    if (state.settings.theme !== "light" && state.settings.theme !== "dark") {
      state.settings.theme = null;
    }
    state.settings.distanceUnit = state.settings.distanceUnit === "mi" ? "mi" : "km";
    const loc = state.settings.currentLocation;
    if (loc && Number.isFinite(Number(loc.lat)) && Number.isFinite(Number(loc.lon))) {
      state.settings.currentLocation = {
        lat: Number(loc.lat),
        lon: Number(loc.lon),
        district: loc.district ? String(loc.district) : "",
        fetchedAt: loc.fetchedAt || new Date().toISOString(),
      };
    } else {
      state.settings.currentLocation = null;
    }
    if (
      loadedFromStorage ||
      state.vacations.length ||
      state.settings.currentLocation ||
      state.settings.theme
    ) {
      saveState();
    }
  }

  // ===== RUNTIME STATE =====
  let view = { type: "list", id: null };
  let userLocation = null;
  let userPlace = "";
  let selectedPlace = null;
  let suggestions = [];
  let lastSuggestionQuery = "";
  let activeSuggestion = -1;
  let searchController = null;
  let searchTimer = null;
  let searchSeq = 0;
  let countdownTimer = null;
  let toastTimer = null;
  let locationBusy = false;
  let locationPromise = null;
  let locError = "";
  let homeData = null;
  let homeWeatherLoading = false;
  let homeWeatherError = "";
  let confirmResolver = null;
  let confirmLastFocus = null;
  let tripModalLastFocus = null;
  let sheetKind = null;
  let sheetLastFocus = null;
  let boardTab = "upcoming";
  let deckSlide = "main";
  const DECK_SLIDES = [
    { key: "main", label: "Countdown", short: "Countdown" },
    { key: "weather", label: "Weather", short: "Weather" },
    { key: "board", label: "Trips", short: "Trips" },
  ];
  let weatherCache = new Map();
  let timezoneCache = new Map();
  let routePathLength = null;

  // ===== THEME =====
  function preferredTheme() {
    if (state.settings.theme === "light" || state.settings.theme === "dark") {
      return state.settings.theme;
    }
    return window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches
      ? "dark"
      : "light";
  }

  function applyTheme() {
    const theme = preferredTheme();
    document.documentElement.dataset.theme = theme;
    const toggle = $("#themeToggle");
    if (toggle) {
      toggle.setAttribute(
        "aria-label",
        theme === "dark" ? "Switch to light mode" : "Switch to dark mode",
      );
    }
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", theme === "dark" ? "#060b1c" : "#0a1530");
  }

  function setTheme(next) {
    state.settings.theme = next === "light" || next === "dark" ? next : null;
    saveState();
    applyTheme();
    refreshSheetIfOpen("set-theme");
  }

  function toggleTheme() {
    setTheme(preferredTheme() === "dark" ? "light" : "dark");
  }

  function applyUnit() {
    const label = $("#unitLabel");
    if (label) label.textContent = state.settings.distanceUnit;
  }

  function refreshDistances() {
    $$("[data-km]").forEach((el) => {
      const km = Number(el.dataset.km);
      if (Number.isFinite(km)) el.textContent = formatDistance(km);
    });
  }

  // ===== DATE AND TIMEZONE =====
  function tzOffsetAt(timestamp, timeZone) {
    try {
      const dtf = new Intl.DateTimeFormat("en-US", {
        timeZone,
        hourCycle: "h23",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      });
      const map = {};
      for (const part of dtf.formatToParts(new Date(timestamp))) map[part.type] = part.value;
      const asUTC = Date.UTC(
        Number(map.year),
        Number(map.month) - 1,
        Number(map.day),
        Number(map.hour),
        Number(map.minute),
        Number(map.second),
      );
      return asUTC - timestamp;
    } catch (err) {
      return 0;
    }
  }

  function destinationMidnight(dateStr, timeZone) {
    const [y, m, d] = String(dateStr).split("-").map(Number);
    if (!y || !m || !d) return Date.now();
    if (!timeZone) return new Date(y, m - 1, d, 0, 0, 0).getTime();
    const guess = Date.UTC(y, m - 1, d, 0, 0, 0);
    const offset = tzOffsetAt(guess, timeZone);
    let ts = guess - offset;
    const offset2 = tzOffsetAt(ts, timeZone);
    if (offset2 !== offset) ts = guess - offset2;
    return ts;
  }

  function twelveHour(hour24, minute) {
    const h = Number(hour24);
    const m = Number(minute);
    if (!Number.isFinite(h) || !Number.isFinite(m)) return `${pad(hour24)}:${pad(minute)}`;
    const h12 = h % 12 || 12;
    return `${h12}:${pad(m)} ${h < 12 ? "AM" : "PM"}`;
  }

  function getLocalTimeInfo(timeZone) {
    const now = new Date();
    try {
      const opts = { hourCycle: "h23", hour: "2-digit", minute: "2-digit", weekday: "long" };
      if (timeZone) opts.timeZone = timeZone;
      const fmt = new Intl.DateTimeFormat("en-US", opts);
      const parts = {};
      for (const part of fmt.formatToParts(now)) parts[part.type] = part.value;
      const hour = Number(parts.hour) % 24;
      const minute = Number(parts.minute);
      return {
        hour,
        minute,
        time: twelveHour(hour, minute),
        weekday: parts.weekday,
      };
    } catch (err) {
      const h = now.getHours();
      const m = now.getMinutes();
      return {
        hour: h,
        minute: m,
        time: twelveHour(h, m),
        weekday: now.toLocaleDateString("en-US", { weekday: "long" }),
      };
    }
  }

  function timeZoneLabel(tz) {
    if (!tz) return "";
    const tail = tz.split("/").pop() || tz;
    return tail.replace(/_/g, " ");
  }

  function dateObjFromISO(dateStr) {
    const [y, m, d] = String(dateStr || "").split("-").map(Number);
    if (!y || !m || !d) return null;
    return new Date(y, m - 1, d, 12, 0, 0);
  }

  function formatDateLong(dateStr) {
    const d = dateObjFromISO(dateStr);
    if (!d) return dateStr;
    return d.toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric" });
  }

  function formatDateShort(dateStr) {
    const d = dateObjFromISO(dateStr);
    if (!d) return dateStr;
    return d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  }

  function formatDateCompact(dateStr) {
    const d = dateObjFromISO(dateStr);
    if (!d) return dateStr;
    return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
  }

  function weekdayShort(dateStr) {
    const d = dateObjFromISO(dateStr);
    if (!d) return dateStr;
    return d.toLocaleDateString("en-US", { weekday: "short" });
  }

  function addDaysISO(days) {
    const d = new Date();
    d.setDate(d.getDate() + Number(days || 0));
    return localISODate(d);
  }

  function forecastOpenDate(tripDate) {
    const [y, m, d] = String(tripDate).split("-").map(Number);
    if (!y || !m || !d) return tripDate;
    const dt = new Date(Date.UTC(y, m - 1, d));
    dt.setUTCDate(dt.getUTCDate() - 15);
    return `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`;
  }

  function splitDestination(destination) {
    const raw = String(destination || "").trim();
    const idx = raw.indexOf(",");
    if (idx === -1) return { main: raw, sub: "" };
    return { main: raw.slice(0, idx).trim(), sub: raw.slice(idx + 1).trim() };
  }

  function shortPlace(destination) {
    return splitDestination(destination).main;
  }

  // ===== COUNTDOWN / PROGRESS =====
  function targetTimestamp(v) {
    return destinationMidnight(v.date, v.timezone || null);
  }

  function timeRemaining(v) {
    const target = targetTimestamp(v);
    const diff = Math.max(target - Date.now(), 0);
    const days = Math.floor(diff / 86400000);
    const hours = Math.floor((diff / 3600000) % 24);
    const minutes = Math.floor((diff / 60000) % 60);
    const seconds = Math.floor((diff / 1000) % 60);
    return { days, hours, minutes, seconds, total: diff, target };
  }

  function progressPercent(v) {
    if (v.archived) return 100;
    const target = targetTimestamp(v);
    if (Date.now() >= target) return 100;
    let created = new Date(v.startAt || 0).getTime();
    if (!Number.isFinite(created) || !created) {
      created = new Date(`${v.createdAt || localISODate()}T00:00:00`).getTime();
    }
    if (!Number.isFinite(created) || created >= target) created = Math.max(0, Date.now() - 86400000);
    const total = Math.max(target - created, 1);
    const elapsed = Math.min(Math.max(Date.now() - created, 0), total);
    // Never report 100% while the countdown is still running.
    return Math.max(0, Math.min(99, Math.round((elapsed / total) * 100)));
  }

  function progressLabel(v, percent) {
    if (v.archived || (v.date && v.date < localISODate())) return "Trip complete";
    if (percent >= 100) return "Departure day";
    if (percent >= 82) return "Final packing";
    if (percent >= 55) return "Halfway to takeoff";
    if (percent >= 28) return "Anticipation loading";
    return "Just booked";
  }

  function progressCaption(v, percent) {
    if (v.archived || (v.date && v.date < localISODate())) return "Trip complete";
    if (percent >= 100) return "Departure day is here";
    const t = timeRemaining(v);
    const days = Math.floor(t.total / 86400000);
    if (days > 1) return `${days} days left on the countdown`;
    if (days === 1) return "One day left on the countdown";
    if (t.total <= 0) return "Departure day is here";
    return "Hours left on the countdown";
  }

  function getUpcoming() {
    const today = localISODate();
    return state.vacations
      .filter((v) => !v.archived && v.date >= today)
      .sort((a, b) => a.date.localeCompare(b.date));
  }

  function getPast() {
    const today = localISODate();
    return state.vacations
      .filter((v) => v.archived || v.date < today)
      .sort((a, b) => b.date.localeCompare(a.date));
  }

  function getVacation(id) {
    return state.vacations.find((v) => v.id === id) || null;
  }

  function getActiveTrip() {
    if (view.type === "detail") return getVacation(view.id);
    return getUpcoming()[0] || null;
  }

  function isTripPast(v) {
    return v.archived || v.date < localISODate();
  }

  function skyPeriodForTrip(v) {
    if (!v) return "dusk";
    const h = getLocalTimeInfo(v.timezone || null).hour;
    if (h >= 5 && h < 8) return "dawn";
    if (h >= 8 && h < 17) return "day";
    if (h >= 17 && h < 20) return "dusk";
    return "night";
  }

  function applyHeroSky(v) {
    const hero = $("#heroSection");
    if (!hero) return;
    const next = `sky-${skyPeriodForTrip(v)}`;
    if (hero.classList.contains(next)) return;
    hero.classList.remove("sky-dawn", "sky-day", "sky-dusk", "sky-night");
    hero.classList.add(next);
  }

  function updateRoutePlane(percent, visible) {
    const path = $("#heroRoutePath");
    const marker = $("#heroPlaneMarker");
    if (!path || !marker) return;
    if (!visible) {
      marker.style.opacity = "0";
      return;
    }
    if (routePathLength == null) {
      try {
        routePathLength = path.getTotalLength();
      } catch (err) {
        return;
      }
    }
    if (!Number.isFinite(routePathLength) || routePathLength <= 0) return;
    const p = Math.max(0, Math.min(1, percent / 100));
    let pt;
    try {
      pt = path.getPointAtLength(routePathLength * p);
    } catch (err) {
      return;
    }
    marker.style.opacity = "1";
    marker.style.transform = `translate(${pt.x}px, ${pt.y}px)`;
  }

  // ===== DISTANCE =====
  function haversine(lat1, lon1, lat2, lon2) {
    const R = 6371;
    const toRad = (v) => (v * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const a =
      Math.sin(dLat / 2) ** 2 +
      Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  function formatDistance(km) {
    const useMiles = state.settings.distanceUnit === "mi";
    const value = useMiles ? km * 0.621371 : km;
    const rounded = value < 10 ? Math.round(value * 10) / 10 : Math.round(value);
    return `${rounded.toLocaleString("en-US", { maximumFractionDigits: 1 })} ${useMiles ? "mi" : "km"}`;
  }

  function getSavedLocation() {
    const loc = state.settings && state.settings.currentLocation;
    if (loc && Number.isFinite(Number(loc.lat)) && Number.isFinite(Number(loc.lon))) {
      return { lat: Number(loc.lat), lon: Number(loc.lon), district: loc.district || "" };
    }
    return null;
  }

  function distanceFromHome(v) {
    const loc = getSavedLocation();
    if (!loc) return null;
    return haversine(loc.lat, loc.lon, v.lat, v.lon);
  }

  // ===== WEATHER =====
  function weatherInfo(code, isDay = true) {
    const c = Number(code);
    if (!Number.isFinite(c)) return { label: "Weather", icon: "w-cloud" };
    if (c === 0) return { label: "Clear sky", icon: isDay ? "w-sun" : "w-moon" };
    if (c === 1) return { label: "Mainly clear", icon: isDay ? "w-sun" : "w-moon" };
    if (c === 2) return { label: "Partly cloudy", icon: isDay ? "w-partly" : "w-partly-night" };
    if (c === 3) return { label: "Overcast", icon: "w-cloud" };
    if (c === 45 || c === 48) return { label: "Fog", icon: "w-fog" };
    if ([51, 53, 55, 56, 57].includes(c)) return { label: "Drizzle", icon: "w-drizzle" };
    if ([61, 63, 65, 66, 67, 80, 81, 82].includes(c)) {
      return { label: [80, 81, 82].includes(c) ? "Rain showers" : "Rain", icon: "w-rain" };
    }
    if ([71, 73, 75, 77, 85, 86].includes(c)) return { label: "Snow", icon: "w-snow" };
    if ([95, 96, 99].includes(c)) return { label: "Thunderstorm", icon: "w-storm" };
    return { label: "Weather data", icon: "w-cloud" };
  }

  async function fetchJson(url, { signal, timeout = 12000 } = {}) {
    if (signal && signal.aborted) {
      const err = new Error("Aborted");
      err.name = "AbortError";
      throw err;
    }
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeout);
    const onAbort = () => controller.abort();
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    try {
      const res = await fetch(url, { signal: controller.signal });
      if (!res.ok) throw new Error(`Request failed with ${res.status}`);
      return await res.json();
    } catch (err) {
      if (timedOut) throw new Error("Request timed out");
      throw err;
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
    }
  }

  async function fetchWeatherBundle(lat, lon) {
    const key = `${Number(lat).toFixed(3)},${Number(lon).toFixed(3)}`;
    const hit = weatherCache.get(key);
    if (hit && Date.now() - hit.time < WEATHER_TTL) return hit.data;
    const url =
      `https://api.open-meteo.com/v1/forecast?latitude=${encodeURIComponent(lat)}` +
      `&longitude=${encodeURIComponent(lon)}` +
      "&current=temperature_2m,apparent_temperature,weather_code,wind_speed_10m,relative_humidity_2m,is_day" +
      "&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max" +
      "&timezone=auto&forecast_days=16";
    const data = await fetchJson(url, { timeout: 12000 });
    const bundle = {
      current: data.current || null,
      daily: data.daily || null,
      timezone: data.timezone || null,
      utcOffsetSeconds: data.utc_offset_seconds,
      fetchedAt: Date.now(),
    };
    weatherCache.set(key, { data: bundle, time: Date.now() });
    return bundle;
  }

  async function resolveTimezone(lat, lon) {
    const key = `${Number(lat).toFixed(2)},${Number(lon).toFixed(2)}`;
    if (timezoneCache.has(key)) return timezoneCache.get(key);
    try {
      const data = await fetchJson(
        `https://api.open-meteo.com/v1/forecast?latitude=${encodeURIComponent(lat)}` +
          `&longitude=${encodeURIComponent(lon)}&current=temperature_2m&timezone=auto&forecast_days=1`,
        { timeout: 8000 },
      );
      const tz = data && data.timezone ? String(data.timezone) : null;
      timezoneCache.set(key, tz);
      return tz;
    } catch (err) {
      return null;
    }
  }

  function forecastWindow(daily, tripDate) {
    if (!daily || !Array.isArray(daily.time) || !daily.time.length) return null;
    const n = daily.time.length;
    const idx = daily.time.indexOf(tripDate);
    if (idx >= 0) {
      const start = Math.max(0, Math.min(idx - 2, n - 5));
      const days = [];
      for (let i = start; i < Math.min(start + 5, n); i += 1) days.push(i);
      return { label: "Around your trip day", note: "High / low °C", days };
    }
    return {
      label: "Next 5 days here",
      note: "High / low °C",
      days: Array.from({ length: Math.min(5, n) }, (_, i) => i),
    };
  }

  // ===== GEOCODING (Open-Meteo + Photon, merged) =====
  const PLACE_TYPES = new Set([
    "city", "town", "village", "municipality", "hamlet", "suburb", "quarter", "borough",
    "county", "state", "region", "province", "island", "district", "locality", "place",
    "administrative", "municipality",
  ]);

  function normalizeText(str) {
    return String(str || "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim();
  }

  function buildLabel(name, admin, country) {
    const adminShown = admin && normalizeText(admin) !== normalizeText(name) ? admin : "";
    return { admin: adminShown, label: [name, adminShown, country].filter(Boolean).join(", ") };
  }

  function normalizeOpenMeteo(r) {
    const name = String(r.name || "").trim();
    const country = String(r.country || "").trim();
    const { admin, label } = buildLabel(name, String(r.admin1 || "").trim(), country);
    return {
      name,
      admin,
      country,
      cc: String(r.country_code || "").toUpperCase(),
      label,
      lat: Number(r.latitude),
      lon: Number(r.longitude),
      timezone: r.timezone || null,
      population: Number(r.population) || 0,
      source: "open-meteo",
    };
  }

  function normalizePhoton(f) {
    const p = (f && f.properties) || {};
    const coords = f && f.geometry && f.geometry.coordinates;
    if (!coords || coords.length < 2) return null;
    if (p.osm_key && p.osm_key !== "place") return null;
    const placeType = String(p.type || p.osm_value || "").toLowerCase();
    if (placeType && !PLACE_TYPES.has(placeType)) return null;
    const name = String(p.name || p.city || "").trim();
    if (!name) return null;
    const country = String(p.country || "").trim();
    const adminRaw = String(p.state || p.county || p.district || "").trim();
    const { admin, label } = buildLabel(name, adminRaw, country);
    return {
      name,
      admin,
      country,
      cc: String(p.countrycode || "").toUpperCase(),
      label,
      lat: Number(coords[1]),
      lon: Number(coords[0]),
      timezone: null,
      population: 0,
      source: "photon",
    };
  }

  function scorePlace(place, qNorm) {
    const name = normalizeText(place.name);
    const firstToken = qNorm.split(" ")[0] || qNorm;
    let score;
    if (name === qNorm) score = 0;
    else if (name.startsWith(qNorm)) score = 0.35;
    else if (name.split(" ").some((w) => w.startsWith(firstToken))) score = 1.5;
    else if (name.includes(qNorm)) score = 2.5;
    else if (normalizeText(place.label).includes(qNorm)) score = 3.3;
    else score = 6;
    if (place.population > 0) {
      score -= Math.min(2.4, Math.log10(place.population + 10) / 3.4);
    }
    return score;
  }

  function dedupePlaces(list) {
    const out = [];
    for (const p of list) {
      const dup = out.find((o) => {
        if (normalizeText(o.name) !== normalizeText(p.name)) return false;
        if (normalizeText(o.country) !== normalizeText(p.country)) return false;
        const near = Math.abs(o.lat - p.lat) < 0.6 && Math.abs(o.lon - p.lon) < 0.6;
        const sameAdmin =
          Boolean(o.admin || p.admin) && normalizeText(o.admin) === normalizeText(p.admin);
        return near || sameAdmin;
      });
      if (dup) {
        if (!dup.timezone && p.timezone) dup.timezone = p.timezone;
        if (p.population > dup.population) dup.population = p.population;
        if (!dup.cc && p.cc) dup.cc = p.cc;
        continue;
      }
      out.push({ ...p });
    }
    return out;
  }

  async function searchPlaces(query, signal) {
    const qNorm = normalizeText(query);
    if (!qNorm) return [];
    const [om, ph] = await Promise.allSettled([
      fetchJson(
        `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(query)}&count=10&language=en&format=json`,
        { signal, timeout: 8000 },
      ),
      fetchJson(
        `https://photon.komoot.io/api/?q=${encodeURIComponent(query)}&limit=10&lang=en`,
        { signal, timeout: 8000 },
      ),
    ]);
    if (signal && signal.aborted) {
      const err = new Error("Aborted");
      err.name = "AbortError";
      throw err;
    }
    let list = [];
    if (om.status === "fulfilled" && om.value && Array.isArray(om.value.results)) {
      for (const r of om.value.results) {
        const p = normalizeOpenMeteo(r);
        if (p.name && Number.isFinite(p.lat) && Number.isFinite(p.lon)) list.push(p);
      }
    }
    if (ph.status === "fulfilled" && ph.value && Array.isArray(ph.value.features)) {
      for (const f of ph.value.features) {
        const p = normalizePhoton(f);
        if (p && Number.isFinite(p.lat) && Number.isFinite(p.lon)) list.push(p);
      }
    }
    if (!list.length) {
      if (om.status === "rejected" && ph.status === "rejected") {
        throw new Error("Place search is unavailable");
      }
      return [];
    }
    for (const p of list) p._score = scorePlace(p, qNorm);
    list.sort((a, b) => a._score - b._score || b.population - a.population);
    list = dedupePlaces(list);
    const strong = list.filter((p) => p._score <= 3.4);
    const final = (strong.length >= 2 ? strong : list).slice(0, 7);
    return final.map(({ _score, ...p }) => p);
  }

  async function reverseGeocode(lat, lon) {
    const fallback = `${Number(lat).toFixed(2)}, ${Number(lon).toFixed(2)}`;
    try {
      const data = await fetchJson(
        `https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=${encodeURIComponent(lat)}&longitude=${encodeURIComponent(lon)}&localityLanguage=en`,
        { timeout: 8000 },
      );
      return data.city || data.locality || data.principalSubdivision || data.countryName || fallback;
    } catch (err) {
      return fallback;
    }
  }

  // ===== TOAST =====
  function toast(message) {
    const el = $("#toast");
    if (!el) return;
    el.textContent = message;
    el.classList.add("is-visible");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove("is-visible"), 2800);
  }

  function updateStorageInfo() {
    const el = $("#storageInfo");
    if (!el) return;
    const total = state.vacations.length;
    const noun = total === 1 ? "trip" : "trips";
    const status = storageAvailable ? "kept in this browser" : "in memory only right now";
    el.textContent = total ? `${total} ${noun} ${status}` : storageAvailable ? "Trips stay in this browser" : "Memory only right now";
  }

  // ===== WEATHER STATE + HYDRATION =====
  const weatherStates = new Map();

  function ensureWeather(key, lat, lon, onDone, force = false) {
    const existing = weatherStates.get(key);
    if (!force && existing) {
      if (existing.status === "loading" || existing.status === "error") return;
      if (existing.status === "ready" && Date.now() - existing.time < WEATHER_TTL) return;
    }
    weatherStates.set(key, { status: "loading" });
    fetchWeatherBundle(lat, lon)
      .then((data) => {
        weatherStates.set(key, { status: "ready", data, time: Date.now() });
      })
      .catch(() => {
        weatherStates.set(key, { status: "error" });
      })
      .then(() => {
        if (typeof onDone === "function") onDone();
      });
  }

  function selectForecastDays(daily, focusDate, count = 5) {
    const n = Array.isArray(daily && daily.time) ? daily.time.length : 0;
    if (!n) return { days: [], label: "", note: "", hasFocus: false };
    const idx = focusDate ? daily.time.indexOf(focusDate) : -1;
    const take = Math.min(count, n);
    if (idx >= 0) {
      const start = Math.max(0, Math.min(idx - Math.floor(take / 2), n - take));
      const days = [];
      for (let i = start; i < Math.min(start + take, n); i += 1) days.push(i);
      return { days, label: "Around your trip day", note: "High / low °C", hasFocus: true };
    }
    return {
      days: Array.from({ length: take }, (_, i) => i),
      label: `Next ${take} days there`,
      note: "High / low °C",
      hasFocus: false,
    };
  }

  // ===== SHARED PIECES =====
  function countdownBoardHtml(v, t) {
    const units = [
      ["days", "Days", pad(t.days)],
      ["hours", "Hours", pad(t.hours)],
      ["minutes", "Minutes", pad(t.minutes)],
      ["seconds", "Seconds", pad(t.seconds)],
    ];
    const sep = `<span class="board-sep" aria-hidden="true"><i></i><i></i></span>`;
    return `<div class="countdown-board" data-countdown-for="${escapeHtml(v.id)}" role="timer" aria-label="Time until departure">${units
      .map(
        (u, i) =>
          `${i ? sep : ""}<div class="board-unit"><span class="board-unit-value" data-unit="${u[0]}">${u[2]}</span><span class="board-unit-label">${u[1]}</span></div>`,
      )
      .join("")}</div>`;
  }

  function ticketHtml(v, t) {
    const d = dateObjFromISO(v.date) || new Date();
    const day = pad(d.getDate());
    const mon = d.toLocaleDateString("en-US", { month: "short" }).toUpperCase();
    const year = d.getFullYear();
    return `<div class="ticket">
      <div class="ticket-main">
        <div class="ticket-top"><span>Boarding pass</span><span>${escapeHtml(formatDateCompact(v.date))} · ${escapeHtml(timeZoneLabel(v.timezone) || "local time")}</span></div>
        ${countdownBoardHtml(v, t)}
      </div>
      <div class="ticket-stub">
        <span class="stub-label">Departs</span>
        <span class="stub-date">${day}<small>${mon}</small></span>
        <span class="stub-year">${year}</span>
        <button class="stub-share" type="button" data-action="share-trip" data-id="${v.id}">${icon("i-share")}<span>Share</span></button>
      </div>
    </div>`;
  }

  function progressBlockHtml(v, percent, opts = {}) {
    const label = progressLabel(v, percent);
    const caption = progressCaption(v, percent);
    const showScale = Boolean(opts.showScale);
    const empty = percent <= 0;
    return `<div class="progress-block" data-progress-for="${v.id}">
      <div class="progress-top">
        <strong data-progress-label>${escapeHtml(label)}</strong>
        <span class="progress-percent"><b data-progress-percent>${percent}</b><small>%</small></span>
      </div>
      <div class="progress-track" role="progressbar" aria-label="Trip progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${percent}">
        <div class="progress-run" data-progress-run data-empty="${empty}" style="width:${percent}%">
          <div class="progress-fill"><span class="progress-sheen"></span></div>
          <span class="progress-knob" aria-hidden="true"></span>
        </div>
        <div class="progress-ticks" aria-hidden="true">${"<span></span>".repeat(9)}</div>
      </div>
      <div class="progress-foot">
        <span data-progress-caption>${escapeHtml(caption)}</span>
        <span class="progress-end">${escapeHtml(formatDateShort(v.date))}</span>
      </div>
      ${showScale ? `<div class="progress-scale"><span>Booked</span><span>Halfway</span><span>Trip day</span></div>` : ""}
    </div>`;
  }

  // ===== WEATHER CARD =====
  function postcardHead(v, label) {
    const lt = getLocalTimeInfo(v.timezone || null);
    return `<div class="postcard-head">
      <div>
        <p class="postcard-label">${escapeHtml(label)}</p>
        <p class="postcard-place">${escapeHtml(shortPlace(v.destination))}</p>
      </div>
      <span class="postcard-clock">${icon("i-clock")}<span data-local-clock="${v.id}">${escapeHtml(`${lt.weekday.slice(0, 3)} ${lt.time}`)}</span></span>
    </div>`;
  }

  function weatherCardHtml(v) {
    const st = weatherStates.get(`hero:${v.id}`);
    if (!st || st.status === "loading") {
      return `<div class="weather-card"><div class="weather-top">${postcardHead(v, "Destination weather")}<div class="weather-loading"><span class="spinner"></span><span>Fetching weather for ${escapeHtml(shortPlace(v.destination))}…</span></div></div></div>`;
    }
    if (st.status === "error") {
      return `<div class="weather-card"><div class="weather-top">${postcardHead(v, "Destination weather")}<div class="weather-empty">${icon("i-cloud")}<span>Weather is taking a nap. Try again in a moment.</span><button class="btn btn-ghost" type="button" data-action="retry-hero-weather">${icon("i-refresh")}<span>Try again</span></button></div></div></div>`;
    }
    const { current, daily } = st.data;
    if (!current || !daily || !Array.isArray(daily.time)) {
      return `<div class="weather-card"><div class="weather-top">${postcardHead(v, "Destination weather")}<div class="weather-empty">${icon("i-cloud")}<span>No weather data for this spot yet.</span></div></div></div>`;
    }
    const nowInfo = weatherInfo(current.weather_code, current.is_day !== 0);
    const idx = daily.time.indexOf(v.date);
    let tripBlock;
    if (idx >= 0) {
      const info = weatherInfo(daily.weather_code[idx], true);
      const pop = daily.precipitation_probability_max ? daily.precipitation_probability_max[idx] : null;
      tripBlock = `<div class="tripday">
        <span class="weather-icon weather-icon-sm">${icon(info.icon)}</span>
        <div class="tripday-main">
          <div class="tripday-title">Trip day · ${escapeHtml(formatDateShort(v.date))}</div>
          <div class="tripday-meta">${escapeHtml(info.label)}${pop != null ? ` · ${Math.round(pop)}% rain` : ""}</div>
        </div>
        <div class="tripday-temp">${Math.round(daily.temperature_2m_max[idx])}°<small>/ ${Math.round(daily.temperature_2m_min[idx])}°</small></div>
      </div>`;
    } else {
      const pastDate = v.date < localISODate();
      const open = forecastOpenDate(v.date);
      tripBlock = `<div class="tripday is-pending">
        <span class="weather-icon weather-icon-sm">${icon(pastDate ? "i-check" : "i-calendar")}</span>
        <div class="tripday-main">
          <div class="tripday-title">${pastDate ? "Trip day has passed" : `Forecast opens ${escapeHtml(formatDateCompact(open))}`}</div>
          <div class="tripday-meta">${pastDate ? "Hope it was a good one" : "Trip day is beyond the 16-day forecast window"}</div>
        </div>
      </div>`;
    }
    const win = selectForecastDays(daily, v.date, 5);
    const strip = win.days
      .map((i) => {
        const info = weatherInfo(daily.weather_code[i], true);
        const isTrip = daily.time[i] === v.date;
        const isToday = daily.time[i] === localISODate();
        return `<div class="forecast-day${isTrip ? " is-tripday" : ""}">
          <span class="forecast-day-name">${escapeHtml(isToday ? "Today" : weekdayShort(daily.time[i]))}</span>
          ${icon(info.icon)}
          <span class="forecast-day-temps"><strong>${Math.round(daily.temperature_2m_max[i])}°</strong> ${Math.round(daily.temperature_2m_min[i])}°</span>
        </div>`;
      })
      .join("");
    const updated = new Date(st.time || Date.now()).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", hour12: true });
    return `<div class="weather-card">
      <div class="weather-top">
        ${postcardHead(v, "Destination weather")}
        <div class="weather-now">
          <span class="weather-icon">${icon(nowInfo.icon)}</span>
          <div>
            <div class="weather-temp">${Math.round(current.temperature_2m)}<sup>°C</sup></div>
            <div class="weather-desc">${escapeHtml(nowInfo.label)}</div>
            <div class="weather-sub">
              <span>Feels ${Math.round(current.apparent_temperature)}°</span>
              <span>${icon("i-wind")}${Math.round(current.wind_speed_10m)} km/h</span>
              <span>${icon("i-droplet")}${Math.round(current.relative_humidity_2m)}%</span>
            </div>
          </div>
        </div>
      </div>
      <div class="weather-rest">
        <div class="postcard-divider">Forecast</div>
        ${tripBlock}
        <div class="forecast">
          <div class="forecast-label"><span>${escapeHtml(win.label)}</span><span>${escapeHtml(win.note)}</span></div>
          <div class="forecast-strip">${strip}</div>
        </div>
        <div class="postcard-foot"><span>Live · Open-Meteo</span><span>Updated ${escapeHtml(updated)}</span></div>
      </div>
    </div>`;
  }

  function boardPanelHtml() {
    const tabs = [
      ["upcoming", "Upcoming", `<span class="board-tab-count" id="countInfo"></span>`],
      ["memories", "Memories", `<span class="board-tab-count" id="pastCount"></span>`],
      ["home", "Home base", ""],
    ];
    return `<section class="board-panel" aria-label="Trips and home base">
      <div class="board-tabs" role="tablist" aria-label="Trips and home base">
        ${tabs
          .map(
            ([key, label, badge]) =>
              `<button class="board-tab" type="button" role="tab" data-action="board-tab" data-tab="${key}" id="boardTab-${key}" aria-controls="boardPane-${key}" aria-selected="${boardTab === key}">${label}${badge}</button>`,
          )
          .join("")}
      </div>
      <div class="board-pane" id="boardPane-upcoming" role="tabpanel" aria-labelledby="boardTab-upcoming"${boardTab === "upcoming" ? "" : " hidden"}>
        <div id="vacationBoard" class="board-list"></div>
      </div>
      <div class="board-pane" id="boardPane-memories" role="tabpanel" aria-labelledby="boardTab-memories"${boardTab === "memories" ? "" : " hidden"}>
        <div id="archivedGrid" class="past-list"></div>
      </div>
      <div class="board-pane board-pane-home" id="boardPane-home" role="tabpanel" aria-labelledby="boardTab-home"${boardTab === "home" ? "" : " hidden"}>
        <p class="homebase-lead" id="homeLead"></p>
        <div class="homebase-actions">
          <button class="btn btn-accent btn-sm" type="button" data-action="refresh-location" id="locationBtn">${icon("i-pin")}<span id="locationBtnLabel">Use my location</span></button>
          <span class="homebase-status" id="locationStatus" role="status"></span>
        </div>
        <div class="home-weather-card" id="homeWeather" aria-live="polite"></div>
      </div>
    </section>`;
  }

  function deckBarHtml() {
    const n = DECK_SLIDES.length;
    const idx = Math.max(0, DECK_SLIDES.findIndex((s) => s.key === deckSlide));
    const prev = idx > 0 ? DECK_SLIDES[idx - 1] : null;
    const next = idx < n - 1 ? DECK_SLIDES[idx + 1] : null;
    const cur = DECK_SLIDES[idx];
    return `<div class="deck-bar">
      <div class="deck-status">
        <span class="deck-count">${pad(idx + 1)} / ${pad(n)}</span>
        <span class="deck-name">${cur.label}</span>
      </div>
      <div class="deck-dots" role="group" aria-label="Slides">
        ${DECK_SLIDES.map(
          (s) =>
            `<button class="deck-dot${s.key === cur.key ? " is-active" : ""}" type="button" data-action="deck-go" data-slide="${s.key}" aria-label="Show ${s.label}"${s.key === cur.key ? ' aria-current="true"' : ""}></button>`,
        ).join("")}
      </div>
      <div class="deck-controls">
        ${prev ? `<button class="btn btn-on-sky deck-btn deck-prev" type="button" data-action="deck-prev" aria-label="Previous slide: ${prev.label}">${icon("i-arrow-left")}<span>${prev.short}</span></button>` : ""}
        ${next ? `<button class="btn btn-hero deck-btn deck-next" type="button" data-action="deck-next" aria-label="Next slide: ${next.label}"><span>${next.short}</span>${icon("i-arrow-right")}</button>` : ""}
      </div>
    </div>`;
  }

  function setDeckSlide(key, focusSelector) {
    if (!DECK_SLIDES.some((s) => s.key === key)) return;
    deckSlide = key;
    const deck = $(".workspace-deck");
    if (!deck) return;
    $$(".deck-slide", deck).forEach((slide) => {
      const on = slide.dataset.slide === key;
      slide.hidden = !on;
      slide.classList.toggle("is-active", on);
    });
    const bar = $(".deck-bar", deck);
    if (bar) {
      bar.outerHTML = deckBarHtml();
      if (focusSelector) {
        const target = $(".deck-bar " + focusSelector);
        if (target) target.focus();
      }
    }
  }

  function setBoardTab(tab, focusTab = false) {
    if (tab !== "upcoming" && tab !== "memories" && tab !== "home") return;
    boardTab = tab;
    $$(".board-tab").forEach((b) => {
      const on = b.dataset.tab === tab;
      b.setAttribute("aria-selected", String(on));
      if (on && focusTab) b.focus();
    });
    $$(".board-pane").forEach((p) => {
      p.hidden = p.id !== `boardPane-${tab}`;
    });
  }

  function hydrateHeroWeather(v) {
    if (!v) return;
    ensureWeather(`hero:${v.id}`, v.lat, v.lon, () => {
      const st = weatherStates.get(`hero:${v.id}`);
      if (st && st.status === "ready" && st.data && st.data.timezone && !v.timezone) {
        v.timezone = st.data.timezone;
        saveState();
      }
      const current = getActiveTrip();
      if (current && current.id === v.id) {
        render();
      }
    });
  }

  // ===== HERO =====
  function heroTripHtml(v) {
    const detailMode = view.type === "detail";
    const past = isTripPast(v);
    const t = past ? { days: 0, hours: 0, minutes: 0, seconds: 0 } : timeRemaining(v);
    const percent = progressPercent(v);
    const { main, sub } = splitDestination(v.destination);
    const title = `${escapeHtml(main)}${sub ? `<span class="hero-place-sub">, ${escapeHtml(sub)}</span>` : ""}`;
    const lt = getLocalTimeInfo(v.timezone || null);
    const km = distanceFromHome(v);
    const kicker = past ? "Trip memory" : detailMode ? "Trip details" : "Next departure";
    const actions = detailMode
      ? `<button class="btn btn-hero" type="button" data-action="go-home">${icon("i-arrow-left")}<span>All trips</span></button>
         <button class="btn btn-on-sky" type="button" data-action="share-trip" data-id="${v.id}">${icon("i-share")}<span>Share</span></button>`
      : `<button class="btn btn-hero" type="button" data-action="open-trip" data-id="${v.id}">${icon("i-arrow-right")}<span>Open trip</span></button>
         <button class="btn btn-on-sky" type="button" data-action="edit-trip" data-id="${v.id}">${icon("i-edit")}<span>Edit</span></button>
         <button class="icon-btn share-mobile" type="button" data-action="share-trip" data-id="${v.id}" aria-label="Share countdown">${icon("i-share")}</button>`;
    const ticket = ticketHtml(v, t);
    const journey = `<div class="journey">${progressBlockHtml(v, percent, { showScale: true })}</div>`;
    const notes = v.notes ? `<p class="hero-notes">${escapeHtml(v.notes)}</p>` : "";
    const slideHidden = (key) => (deckSlide === key ? "" : " hidden");
    const workspaceBody = detailMode
      ? `<div class="ws-main">
          ${ticket}
          ${journey}
          ${notes}
          <div class="hero-actions">${actions}</div>
        </div>
        <aside class="ws-side ws-side-detail" aria-label="Trip details"><div id="detailsView" class="detail-host"></div></aside>`
      : `<section class="deck-slide slide-main${deckSlide === "main" ? " is-active" : ""}" data-slide="main" aria-label="Countdown"${slideHidden("main")}>
          ${ticket}
          <div class="slide-main-foot">
            ${journey}
            <div class="slide-main-side">
              ${notes}
              <div class="hero-actions">${actions}</div>
            </div>
          </div>
        </section>
        <section class="deck-slide slide-weather${deckSlide === "weather" ? " is-active" : ""}" data-slide="weather" aria-label="Destination weather"${slideHidden("weather")}>
          ${weatherCardHtml(v)}
        </section>
        <section class="deck-slide slide-board${deckSlide === "board" ? " is-active" : ""}" data-slide="board" aria-label="Trips"${slideHidden("board")}>
          ${boardPanelHtml()}
        </section>
        ${deckBarHtml()}`;
    return `<div class="hero-head">
        <span class="hero-kicker">${kicker}</span>
        <h1 class="hero-title" id="heroTitle">${title}</h1>
        <div class="hero-meta">
          <span class="hero-meta-item">${icon("i-calendar")}<strong>${escapeHtml(formatDateLong(v.date))}</strong></span>
          <span class="hero-meta-sep"></span>
          <span class="hero-meta-item">${icon("i-clock")}<strong data-local-clock="${v.id}">${escapeHtml(`${lt.weekday.slice(0, 3)} ${lt.time}`)}</strong> local</span>
          ${v.timezone ? `<span class="hero-meta-sep"></span><span class="hero-meta-item">${icon("i-globe")}${escapeHtml(timeZoneLabel(v.timezone))}</span>` : ""}
          ${km != null ? `<span class="hero-meta-sep"></span><span class="hero-meta-item">${icon("i-route")}<strong data-km="${km}">${formatDistance(km)}</strong> from home</span>` : ""}
        </div>
      </div>
      <div class="workspace ${detailMode ? "workspace-detail" : "workspace-deck"}">
        ${workspaceBody}
      </div>`;
  }

  function sampleTicketHtml() {
    const units = [
      ["Days", "06"],
      ["Hours", "10"],
      ["Minutes", "57"],
      ["Seconds", "32"],
    ];
    const sep = `<span class="board-sep" aria-hidden="true"><i></i><i></i></span>`;
    return `<div class="ticket" aria-hidden="true">
      <div class="ticket-main">
        <div class="ticket-top"><span>Sample countdown</span><span>Kyoto, Japan</span></div>
        <div class="countdown-board">${units
          .map(
            (u, i) =>
              `${i ? sep : ""}<div class="board-unit"><span class="board-unit-value">${u[1]}</span><span class="board-unit-label">${u[0]}</span></div>`,
          )
          .join("")}</div>
      </div>
      <div class="ticket-stub">
        <span class="stub-label">Departs</span>
        <span class="stub-date">06<small>Apr</small></span>
        <span class="stub-year">2027</span>
      </div>
    </div>`;
  }

  function emptyHeroHtml() {
    const chips = Object.keys(QUICK_CITIES)
      .map(
        (name) =>
          `<button class="quick-chip" type="button" data-action="quick-dest" data-city="${escapeHtml(name)}">${escapeHtml(name)}</button>`,
      )
      .join("");
    return `<div class="hero-head hero-head-empty">
        <span class="hero-kicker">Nothing on the board</span>
        <h1 class="hero-title" id="heroTitle">Where to next?</h1>
        <p class="hero-lead">Pick a destination and a date. We'll count down to midnight there, show the weather for your trip day, and tell you how far it is from home.</p>
        <div class="hero-actions hero-empty-actions">
          <button class="btn btn-hero" type="button" data-action="add-trip">${icon("i-plus")}<span>Plan your first trip</span></button>
        </div>
        <div class="quick-starts">
          <span class="quick-label">Or start with a city</span>
          <div class="quick-chips">${chips}</div>
        </div>
      </div>
      <div class="workspace workspace-empty">
        <div class="ws-main ws-main-sample">
          <div class="sample-card">
            ${sampleTicketHtml()}
            <span class="sample-card-tag">${icon("i-compass")}<span>Sample countdown — yours in 30 seconds</span></span>
          </div>
        </div>
        <aside class="ws-side ws-side-empty" aria-label="Home base">
          <section class="board-panel board-panel-empty" aria-label="Home base">
            <div class="board-panel-head"><span class="postcard-label">Home base</span></div>
            <p class="homebase-lead" id="homeLead"></p>
            <div class="homebase-actions">
              <button class="btn btn-accent btn-sm" type="button" data-action="refresh-location" id="locationBtn">${icon("i-pin")}<span id="locationBtnLabel">Use my location</span></button>
              <span class="homebase-status" id="locationStatus" role="status"></span>
            </div>
            <div class="home-weather-card" id="homeWeather" aria-live="polite"></div>
          </section>
        </aside>
      </div>`;
  }

  function renderHero() {
    const el = $("#heroContent");
    if (!el) return;
    const active = getActiveTrip();
    const navLinks = $("#navLinks");
    if (navLinks) navLinks.hidden = !active;
    el.innerHTML = active ? heroTripHtml(active) : emptyHeroHtml();
    if (active) {
      if (view.type !== "detail") hydrateHeroWeather(active);
      updateRoutePlane(isTripPast(active) ? 0 : progressPercent(active), !isTripPast(active));
    } else {
      updateRoutePlane(0, false);
    }
  }

  function localClockText(v) {
    const lt = getLocalTimeInfo(v.timezone || null);
    return `${lt.weekday.slice(0, 3)} ${lt.time}`;
  }

  // ===== LIST: BOARD =====
  function boardCountHtml(v) {
    const t = timeRemaining(v);
    const units = [
      ["days", "Days"],
      ["hours", "Hours"],
      ["minutes", "Minutes"],
      ["seconds", "Seconds"],
    ];
    return `<div class="board-count" data-countdown-for="${escapeHtml(v.id)}" aria-label="Time remaining">${units
      .map(
        (u, i) =>
          `${i ? `<span class="board-count-dots" aria-hidden="true"><i></i><i></i></span>` : ""}<span class="board-count-unit"><span class="board-count-value" data-unit="${u[0]}">${pad(t[u[0]])}</span><span class="board-count-label">${u[1]}</span></span>`,
      )
      .join("")}</div>`;
  }

  function renderBoardRow(v) {
    const d = dateObjFromISO(v.date) || new Date();
    const day = pad(d.getDate());
    const mon = d.toLocaleDateString("en-US", { month: "short" }).toUpperCase();
    const { main, sub } = splitDestination(v.destination);
    const km = distanceFromHome(v);
    const percent = progressPercent(v);
    const t = timeRemaining(v);
    const units = [
      ["days", "d"],
      ["hours", "h"],
      ["minutes", "m"],
      ["seconds", "s"],
    ];
    return `<article class="trip-row" data-trip-card data-trip-id="${escapeHtml(v.id)}" tabindex="0" role="button" aria-label="Open trip to ${escapeHtml(v.destination)}">
      <div class="trip-date">
        <span class="trip-day">${day}</span>
        <span class="trip-mon">${mon}</span>
      </div>
      <div class="trip-body">
        <div class="trip-top">
          <h3 class="trip-dest">${escapeHtml(main)}${sub ? `<span>, ${escapeHtml(sub)}</span>` : ""}</h3>
          <div class="trip-count" data-countdown-for="${escapeHtml(v.id)}" aria-label="Time remaining">
            ${units
              .map(
                (u, i) =>
                  `${i ? `<i aria-hidden="true">:</i>` : ""}<span class="trip-count-cell"><b data-unit="${u[0]}">${pad(t[u[0]])}</b><small>${u[1]}</small></span>`,
              )
              .join("")}
          </div>
        </div>
        <div class="trip-sub">
          <span>${escapeHtml(weekdayShort(v.date))} · ${escapeHtml(formatDateCompact(v.date))}</span>
          ${km != null ? `<span data-km="${km}">${formatDistance(km)}</span>` : ""}
        </div>
        <div class="trip-progress" data-progress-for="${escapeHtml(v.id)}">
          <div class="progress-track trip-track" role="progressbar" aria-label="Trip progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${percent}">
            <div class="progress-run" data-progress-run data-empty="${percent <= 0}" style="width:${percent}%">
              <div class="progress-fill"></div>
              <span class="progress-knob" aria-hidden="true"></span>
            </div>
          </div>
          <div class="trip-progress-meta">
            <span data-progress-label>${escapeHtml(progressLabel(v, percent))}</span>
            <span class="trip-progress-caption" data-progress-caption>${escapeHtml(progressCaption(v, percent))}</span>
            <span class="trip-progress-pct"><b data-progress-percent>${percent}</b>%</span>
          </div>
        </div>
      </div>
      <div class="trip-actions">
        <button class="icon-btn" type="button" data-action="edit-trip" data-id="${escapeHtml(v.id)}" aria-label="Edit trip to ${escapeHtml(v.destination)}" title="Edit">${icon("i-edit")}</button>
        <button class="icon-btn" type="button" data-action="archive-trip" data-id="${escapeHtml(v.id)}" aria-label="Mark trip to ${escapeHtml(v.destination)} as done" title="Mark done">${icon("i-check")}</button>
        <button class="icon-btn is-danger" type="button" data-action="delete-trip" data-id="${escapeHtml(v.id)}" aria-label="Delete trip to ${escapeHtml(v.destination)}" title="Delete">${icon("i-trash")}</button>
      </div>
    </article>`;
  }

  function renderGrid() {
    const upcoming = getUpcoming();
    const board = $("#vacationBoard");
    const count = $("#countInfo");
    if (count) count.textContent = String(upcoming.length);
    if (!board) return;
    if (!upcoming.length) {
      board.innerHTML = `<div class="pane-empty">
        <p>No upcoming trips. Add a destination and date and it shows up here with a live countdown.</p>
        <button class="btn btn-accent btn-sm" type="button" data-action="add-trip">${icon("i-plus")}<span>Plan a trip</span></button>
      </div>`;
      return;
    }
    board.innerHTML = upcoming.map(renderBoardRow).join("");
  }

  // ===== MEMORIES =====
  function renderPastCard(v) {
    const { main, sub } = splitDestination(v.destination);
    const km = distanceFromHome(v);
    return `<article class="past-row" data-trip-card data-trip-id="${escapeHtml(v.id)}" tabindex="0" role="button" aria-label="Open past trip to ${escapeHtml(v.destination)}">
      <div class="past-body">
        <div class="past-top">
          <span class="past-stamp">Visited</span>
          <span class="past-date">${escapeHtml(formatDateShort(v.date))}</span>
        </div>
        <h3 class="past-dest">${escapeHtml(main)}${sub ? `<span>, ${escapeHtml(sub)}</span>` : ""}</h3>
        ${v.notes ? `<p class="past-notes">${escapeHtml(v.notes)}</p>` : ""}
        <span class="past-meta">${km != null ? `${icon("i-route")}<span data-km="${km}">${formatDistance(km)}</span> from home` : `${icon("i-check")}Trip complete`}</span>
      </div>
      <div class="past-actions">
        <button class="icon-btn" type="button" data-action="archive-trip" data-id="${escapeHtml(v.id)}" aria-label="Restore trip" title="Restore">${icon("i-refresh")}</button>
        <button class="icon-btn is-danger" type="button" data-action="delete-trip" data-id="${escapeHtml(v.id)}" aria-label="Delete trip" title="Delete">${icon("i-trash")}</button>
      </div>
    </article>`;
  }

  function renderMemories() {
    const past = getPast();
    const grid = $("#archivedGrid");
    const count = $("#pastCount");
    if (count) count.textContent = String(past.length);
    if (!grid) return;
    if (!past.length) {
      grid.innerHTML = `<div class="pane-empty"><p>No past trips yet. Trips move here after their date, or when you mark them done.</p></div>`;
      return;
    }
    grid.innerHTML = past.map(renderPastCard).join("");
  }

  // ===== HOME BASE =====
  function homeKey(loc) {
    return `home:${Number(loc.lat).toFixed(3)},${Number(loc.lon).toFixed(3)}`;
  }

  function hydrateHomeWeather(loc) {
    if (!loc) return;
    ensureWeather(homeKey(loc), loc.lat, loc.lon, () => {
      renderHomePanel();
      refreshSheetIfOpen("settings");
    });
  }

  function renderHomePanel() {
    const card = $("#homeWeather");
    if (!card) return;
    const loc = getSavedLocation();
    const lead = $("#homeLead");
    const btn = $("#locationBtn");
    const btnLabel = $("#locationBtnLabel");
    const status = $("#locationStatus");

    if (lead) {
      lead.textContent = loc
        ? `Distances are measured from ${loc.district || "your home base"}. Every trip shows how far you'll go.`
        : "Share your location once to see how far each trip is from home and get live weather where you are.";
    }
    if (btnLabel) btnLabel.textContent = loc ? "Update location" : "Use my location";
    if (btn) btn.disabled = locationBusy;
    if (status) {
      status.textContent = locationBusy ? "Finding your location…" : locError || "";
      status.classList.toggle("is-error", Boolean(locError) && !locationBusy);
    }

    if (!loc) {
      card.innerHTML = `<div class="weather-empty">${icon("i-pin")}<span>Save a home base to see live weather where you are and distances to every trip.</span></div>`;
      return;
    }
    const st = weatherStates.get(homeKey(loc));
    if (!st || st.status === "loading") {
      card.innerHTML = `<div class="weather-loading"><span class="spinner"></span><span>Loading weather at home…</span></div>`;
      hydrateHomeWeather(loc);
      return;
    }
    if (st.status === "error") {
      card.innerHTML = `<div class="weather-empty">${icon("i-cloud")}<span>Couldn't load home weather right now.</span><button class="btn btn-ghost" type="button" data-action="retry-home-weather">${icon("i-refresh")}<span>Try again</span></button></div>`;
      return;
    }
    const cur = st.data && st.data.current;
    if (!cur) {
      card.innerHTML = `<div class="weather-empty">${icon("i-cloud")}<span>No weather data at home yet.</span></div>`;
      return;
    }
    const info = weatherInfo(cur.weather_code, cur.is_day !== 0);
    card.innerHTML = `
      <div class="home-weather-main">
        <span class="weather-icon">${icon(info.icon)}</span>
        <div>
          <div class="home-weather-temp">${Math.round(cur.temperature_2m)}<small>°C</small></div>
          <div class="home-weather-title">${escapeHtml(info.label)} right now</div>
          <div class="home-weather-place">${escapeHtml(loc.district || "Your home base")}</div>
        </div>
      </div>
      <div class="home-weather-stats">
        <span>Feels like ${Math.round(cur.apparent_temperature)}°C</span>
        <span>${icon("i-wind")}${Math.round(cur.wind_speed_10m)} km/h</span>
        <span>${icon("i-droplet")}${Math.round(cur.relative_humidity_2m)}% humidity</span>
      </div>
      <p class="home-weather-note">Live from Open-Meteo. Distances on this page are measured from here.</p>`;
    hydrateHomeWeather(loc);
  }

  // ===== DETAIL VIEW =====
  function detailWeatherHtml(v) {
    const key = `detail:${v.id}`;
    const st = weatherStates.get(key);
    if (!st || st.status === "loading") {
      return `<div class="detail-weather"><div class="weather-loading"><span class="spinner"></span><span>Loading weather for ${escapeHtml(shortPlace(v.destination))}…</span></div></div>`;
    }
    if (st.status === "error") {
      return `<div class="detail-weather"><div class="weather-empty">${icon("i-cloud")}<span>Couldn't load weather for this destination.</span><button class="btn btn-ghost" type="button" data-action="retry-detail-weather" data-id="${escapeHtml(v.id)}">${icon("i-refresh")}<span>Try again</span></button></div></div>`;
    }
    const { current, daily } = st.data;
    if (!current || !daily || !Array.isArray(daily.time)) {
      return `<div class="detail-weather"><div class="weather-empty">${icon("i-cloud")}<span>No weather data for this destination.</span></div></div>`;
    }
    const nowInfo = weatherInfo(current.weather_code, current.is_day !== 0);
    const idx = daily.time.indexOf(v.date);
    let tripTile;
    if (idx >= 0) {
      const info = weatherInfo(daily.weather_code[idx], true);
      const pop = daily.precipitation_probability_max ? daily.precipitation_probability_max[idx] : null;
      tripTile = `<div class="weather-tile">
        <span class="weather-icon weather-icon-sm">${icon(info.icon)}</span>
        <div>
          <div class="detail-weather-label">On trip day</div>
          <div class="detail-weather-value">${Math.round(daily.temperature_2m_max[idx])}° / ${Math.round(daily.temperature_2m_min[idx])}°</div>
          <div class="detail-weather-desc">${escapeHtml(info.label)}${pop != null ? ` · ${Math.round(pop)}% precip` : ""}</div>
        </div>
      </div>`;
    } else {
      const pastDate = v.date < localISODate();
      tripTile = `<div class="weather-tile">
        <span class="weather-icon weather-icon-sm">${icon(pastDate ? "i-check" : "i-calendar")}</span>
        <div>
          <div class="detail-weather-label">On trip day</div>
          <div class="detail-weather-value is-text">${pastDate ? "Trip complete" : `Opens ${escapeHtml(formatDateCompact(forecastOpenDate(v.date)))}`}</div>
          <div class="detail-weather-desc">${pastDate ? "Forecast history is not included." : "Trip day is beyond the 16-day forecast window."}</div>
        </div>
      </div>`;
    }
    const win = selectForecastDays(daily, v.date, 7);
    const his = win.days.map((i) => daily.temperature_2m_max[i]);
    const los = win.days.map((i) => daily.temperature_2m_min[i]);
    const minLo = Math.min(...los);
    const maxHi = Math.max(...his);
    const span = Math.max(maxHi - minLo, 1);
    const cards = win.days
      .map((i) => {
        const info = weatherInfo(daily.weather_code[i], true);
        const day = daily.time[i];
        const isToday = day === localISODate();
        const label = isToday ? "Today" : weekdayShort(day);
        const hi = daily.temperature_2m_max[i];
        const lo = daily.temperature_2m_min[i];
        const width = Math.max(8, ((hi - lo) / span) * 100);
        const left = Math.max(0, Math.min(100 - width, ((lo - minLo) / span) * 100));
        return `<div class="fc-card${isToday ? " is-today" : ""}">
          <span class="fc-day">${escapeHtml(label)}</span>
          ${icon(info.icon)}
          <span class="fc-hi">${Math.round(hi)}°</span>
          <span class="fc-lo">${Math.round(lo)}°</span>
          <span class="fc-bar" aria-hidden="true"><i style="left:${left.toFixed(1)}%;width:${width.toFixed(1)}%"></i></span>
        </div>`;
      })
      .join("");
    return `<div class="detail-weather">
      <div class="detail-weather-grid">
        <div class="weather-tile">
          <span class="weather-icon weather-icon-sm">${icon(nowInfo.icon)}</span>
          <div>
            <div class="detail-weather-label">Right now</div>
            <div class="detail-weather-value">${Math.round(current.temperature_2m)}°C</div>
            <div class="detail-weather-desc">${escapeHtml(nowInfo.label)} · feels like ${Math.round(current.apparent_temperature)}°C</div>
          </div>
        </div>
        ${tripTile}
      </div>
      <div class="detail-forecast-head"><h3>${escapeHtml(win.label)}</h3><span>${escapeHtml(win.note)}</span></div>
      <div class="forecast-cards">${cards}</div>
    </div>`;
  }

  function hydrateDetailWeather(v) {
    if (!v) return;
    ensureWeather(`detail:${v.id}`, v.lat, v.lon, () => {
      const st = weatherStates.get(`detail:${v.id}`);
      if (st && st.status === "ready" && st.data && st.data.timezone && !v.timezone) {
        v.timezone = st.data.timezone;
        saveState();
      }
      if (view.type === "detail" && view.id === v.id) renderDetailsBody();
    });
  }

  function renderDetailsBody() {
    const host = $("#detailsView");
    if (!host) return;
    if (view.type !== "detail") {
      host.hidden = true;
      host.innerHTML = "";
      return;
    }
    const v = getVacation(view.id);
    if (!v) {
      view = { type: "list", id: null };
      host.hidden = true;
      host.innerHTML = "";
      return;
    }
    host.hidden = false;
    host.dataset.tripId = v.id;
    const { main, sub } = splitDestination(v.destination);
    const km = distanceFromHome(v);
    const loc = getSavedLocation();
    const clock = localClockText(v);
    const facts = [
      ["i-pin", "Destination", sub ? `${main}, ${sub}` : main],
      ["i-calendar", "Start date", formatDateLong(v.date)],
      ["i-clock", "Countdown target", `${formatDateShort(v.date)} · midnight ${timeZoneLabel(v.timezone) || "local time"}`],
      ["i-globe", "Local time", `<span data-local-clock="${escapeHtml(v.id)}">${escapeHtml(clock)}</span>`],
      [
        "i-route",
        "Distance from home",
        km != null
          ? `<span data-km="${km}">${formatDistance(km)}</span> from ${escapeHtml((loc && loc.district) || "home")}`
          : "Set a home base to measure",
      ],
      ["i-compass", "Timezone", v.timezone || "Not resolved yet"],
    ];
    host.innerHTML = `<div class="detail-panel" aria-label="Trip details">
      <div class="detail-panel-head">
        <div>
          <p class="eyebrow">Trip notes</p>
          <h2 class="detail-card-title">${escapeHtml(shortPlace(v.destination))} game plan</h2>
        </div>
        <button class="icon-btn" type="button" data-action="go-home" aria-label="Back to all trips" title="All trips">${icon("i-x")}</button>
      </div>
      ${v.notes ? `<p class="detail-notes">${escapeHtml(v.notes)}</p>` : `<p class="detail-notes-empty">No notes yet. Add packing lists, booking references or where to eat in Edit trip.</p>`}
      <div class="detail-actions">
        <button class="btn btn-accent btn-sm" type="button" data-action="edit-trip" data-id="${escapeHtml(v.id)}">${icon("i-edit")}<span>Edit trip</span></button>
        <button class="btn btn-ghost btn-sm" type="button" data-action="share-trip" data-id="${escapeHtml(v.id)}">${icon("i-share")}<span>Share</span></button>
        <button class="btn btn-ghost btn-sm" type="button" data-action="archive-trip" data-id="${escapeHtml(v.id)}">${icon(v.archived ? "i-refresh" : "i-check")}<span>${v.archived ? "Restore" : "Mark done"}</span></button>
        <button class="btn btn-danger-ghost btn-sm" type="button" data-action="delete-trip" data-id="${escapeHtml(v.id)}">${icon("i-trash")}<span>Delete</span></button>
      </div>
      <div class="postcard-divider">Trip facts</div>
      <div class="detail-facts">
        ${facts
          .map(
            (f) =>
              `<div class="fact"><span class="fact-icon">${icon(f[0])}</span><div><div class="fact-label">${f[1]}</div><div class="fact-value">${f[2]}</div></div></div>`,
          )
          .join("")}
      </div>
      ${detailWeatherHtml(v)}
    </div>`;
    hydrateDetailWeather(v);
  }

  // ===== RENDER ORCHESTRATION =====
  function updateDock() {
    const dot = $("#dockDot");
    if (dot) dot.hidden = getUpcoming().length === 0;
  }

  function render() {
    applyHeroSky(getActiveTrip());
    renderHero();
    renderGrid();
    renderMemories();
    renderHomePanel();
    renderDetailsBody();
    updateStorageInfo();
    applyUnit();
    refreshDistances();
    updateDock();
    refreshSheetIfOpen();
  }

  // ===== TICKER =====
  function updateClock() {
    for (const v of state.vacations) {
      if (!v) continue;
      const past = isTripPast(v);
      const t = timeRemaining(v);
      const vals = {
        days: pad(t.days),
        hours: pad(t.hours),
        minutes: pad(t.minutes),
        seconds: pad(t.seconds),
      };
      $$("[data-countdown-for]").forEach((wrap) => {
        if (wrap.dataset.countdownFor !== v.id) return;
        $$("[data-unit]", wrap).forEach((el) => {
          const next = past ? "00" : vals[el.dataset.unit];
          if (next != null && el.textContent !== next) {
            el.textContent = next;
            if (!past) {
              el.classList.remove("bump");
              void el.offsetWidth;
              el.classList.add("bump");
            }
          }
        });
      });
      if (!past) {
        const percent = progressPercent(v);
        $$("[data-progress-for]").forEach((block) => {
          if (block.dataset.progressFor !== v.id) return;
          const run = $("[data-progress-run]", block);
          if (!run) return;
          const pct = String(percent);
          if (run.dataset.pct === pct) return;
          run.style.width = `${percent}%`;
          run.dataset.empty = String(percent <= 0);
          run.dataset.pct = pct;
          const track = $(".progress-track", block);
          if (track) track.setAttribute("aria-valuenow", pct);
          const pctEl = $("[data-progress-percent]", block);
          if (pctEl) pctEl.textContent = pct;
          const labelEl = $("[data-progress-label]", block);
          if (labelEl) labelEl.textContent = progressLabel(v, percent);
          const capEl = $("[data-progress-caption]", block);
          if (capEl) capEl.textContent = progressCaption(v, percent);
        });
      }
    }
    // Clocks in destination timezones
    const clockIds = new Set();
    $$("[data-local-clock]").forEach((el) => clockIds.add(el.dataset.localClock));
    clockIds.forEach((id) => {
      const v = getVacation(id);
      if (!v) return;
      const text = localClockText(v);
      $$("[data-local-clock]").forEach((el) => {
        if (el.dataset.localClock === id && el.textContent !== text) el.textContent = text;
      });
    });
    const active = getActiveTrip();
    applyHeroSky(active);
    if (active && !isTripPast(active)) updateRoutePlane(progressPercent(active), true);
    else updateRoutePlane(0, false);
  }

  function startTicker() {
    if (countdownTimer) clearInterval(countdownTimer);
    countdownTimer = setInterval(updateClock, 1000);
  }

  // ===== LOCATION =====
  async function requestLocation() {
    if (locationBusy) return;
    if (!("geolocation" in navigator)) {
      locError = "Location is not available in this browser.";
      renderHomePanel();
      return;
    }
    locationBusy = true;
    locError = "";
    renderHomePanel();
    refreshSheetIfOpen("settings");
    try {
      const pos = await new Promise((resolve, reject) => {
        navigator.geolocation.getCurrentPosition(resolve, reject, {
          enableHighAccuracy: false,
          timeout: 10000,
          maximumAge: 300000,
        });
      });
      const lat = Number(pos.coords.latitude);
      const lon = Number(pos.coords.longitude);
      let district = "";
      try {
        district = await reverseGeocode(lat, lon);
      } catch (err) {
        district = "";
      }
      state.settings.currentLocation = {
        lat,
        lon,
        district: district || "Current location",
        fetchedAt: new Date().toISOString(),
      };
      saveState();
      toast(`Home base set to ${state.settings.currentLocation.district}`);
    } catch (err) {
      const code = err && err.code;
      locError =
        code === 1
          ? "Location permission was blocked. Allow it in your browser or keep planning without distance."
          : code === 2
            ? "Your location isn't available right now."
            : code === 3
              ? "Finding your location took too long. Try again."
              : "Couldn't get your location.";
    } finally {
      locationBusy = false;
      render();
    }
  }

  function forgetLocation() {
    state.settings.currentLocation = null;
    locError = "";
    saveState();
    toast("Home location removed");
    render();
  }

  // ===== CONFIRM DIALOG =====
  function askConfirm({ title = "Are you sure?", message = "", okText = "Confirm" } = {}) {
    return new Promise((resolve) => {
      const modal = $("#confirmModal");
      if (!modal) {
        resolve(false);
        return;
      }
      if (confirmResolver) {
        const prev = confirmResolver;
        confirmResolver = null;
        prev(false);
      }
      confirmResolver = resolve;
      confirmLastFocus = document.activeElement;
      const t = $("#confirmTitle");
      const m = $("#confirmMessage");
      const ok = $("#confirmOk");
      if (t) t.textContent = title;
      if (m) m.textContent = message;
      if (ok) ok.textContent = okText;
      modal.hidden = false;
      lockScroll();
      requestAnimationFrame(() => {
        const cancel = $("#confirmCancel");
        if (cancel) cancel.focus();
      });
    });
  }

  function closeConfirm(result) {
    const modal = $("#confirmModal");
    if (!modal || modal.hidden) return;
    modal.hidden = true;
    const resolver = confirmResolver;
    confirmResolver = null;
    unlockScrollIfNeeded();
    if (confirmLastFocus && document.contains(confirmLastFocus) && typeof confirmLastFocus.focus === "function") {
      confirmLastFocus.focus();
    }
    confirmLastFocus = null;
    if (resolver) resolver(Boolean(result));
  }

  // ===== EXPORT / IMPORT =====
  function exportTrips() {
    try {
      const blob = new Blob([JSON.stringify(state, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `when-is-my-trip-${localISODate()}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      toast("Backup downloaded");
    } catch (err) {
      toast("Couldn't export right now");
    }
  }

  function isValidISODate(s) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(s || ""))) return false;
    const [y, m, d] = String(s).split("-").map(Number);
    const dt = new Date(y, m - 1, d);
    return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
  }

  async function handleImportFile(event) {
    const input = event.target;
    const file = input.files && input.files[0];
    input.value = "";
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      const list = Array.isArray(parsed) ? parsed : parsed && Array.isArray(parsed.vacations) ? parsed.vacations : null;
      if (!list) throw new Error("Invalid backup");
      const imported = list
        .filter(
          (v) =>
            v &&
            typeof v.destination === "string" &&
            v.destination.trim() &&
            isValidISODate(v.date) &&
            Number.isFinite(Number(v.lat)) &&
            Number.isFinite(Number(v.lon)),
        )
        .map(normalizeVacation);
      if (!imported.length && list.length) throw new Error("No valid trips");
      state.vacations = imported;
      if (parsed && parsed.settings && typeof parsed.settings === "object" && !Array.isArray(parsed)) {
        const s = parsed.settings;
        if (s.theme === "light" || s.theme === "dark" || s.theme === null) state.settings.theme = s.theme;
        if (s.distanceUnit === "km" || s.distanceUnit === "mi") state.settings.distanceUnit = s.distanceUnit;
        const loc = s.currentLocation;
        if (loc && Number.isFinite(Number(loc.lat)) && Number.isFinite(Number(loc.lon))) {
          state.settings.currentLocation = {
            lat: Number(loc.lat),
            lon: Number(loc.lon),
            district: loc.district ? String(loc.district) : "",
            fetchedAt: loc.fetchedAt || new Date().toISOString(),
          };
        } else if (loc === null) {
          state.settings.currentLocation = null;
        }
      }
      saveState();
      applyTheme();
      applyUnit();
      view = { type: "list", id: null };
      render();
      toast(`Imported ${imported.length} ${imported.length === 1 ? "trip" : "trips"}`);
    } catch (err) {
      toast("That file isn't a valid trip backup");
    }
  }

  // ===== TRIP MODAL =====
  function anyOverlayOpen() {
    return $$(".overlay").some((o) => !o.hidden);
  }

  function lockScroll() {
    document.body.classList.add("no-scroll");
  }

  function unlockScrollIfNeeded() {
    if (!anyOverlayOpen()) document.body.classList.remove("no-scroll");
  }

  function clearFormError() {
    const err = $("#formError");
    if (err) {
      err.hidden = true;
      err.textContent = "";
    }
    const d = $("#destInput");
    const dt = $("#dateInput");
    if (d) d.removeAttribute("aria-invalid");
    if (dt) dt.removeAttribute("aria-invalid");
  }

  function showFormError(message, field) {
    const err = $("#formError");
    if (!err) return;
    err.textContent = message;
    err.hidden = false;
    if (field) {
      field.setAttribute("aria-invalid", "true");
      field.focus();
    }
  }

  function setDestStatus(text, isError = false) {
    const el = $("#destStatus");
    if (!el) return;
    el.textContent = text;
    el.classList.toggle("is-error", Boolean(isError));
  }

  function showSelectedPlace() {
    const meta = $("#selectedPlaceMeta");
    const input = $("#destInput");
    if (input) input.removeAttribute("aria-invalid");
    clearFormError();
    if (!selectedPlace) {
      if (meta) {
        meta.hidden = true;
        meta.innerHTML = "";
      }
      return;
    }
    if (meta) {
      meta.hidden = false;
      meta.innerHTML = `${icon("i-pin")}<span>${escapeHtml(selectedPlace.label)} · ${Number(selectedPlace.lat).toFixed(3)}, ${Number(selectedPlace.lon).toFixed(3)}</span>`;
    }
    setDestStatus("Place selected. You can save the trip.");
  }

  function openModal(vacation = null, prefillPlace = null) {
    const modal = $("#tripModal");
    const form = $("#tripForm");
    if (!modal || !form) return;
    form.reset();
    clearFormError();
    cancelSearch();
    closeSuggestions();
    const tripId = $("#tripId");
    const destInput = $("#destInput");
    const dateInput = $("#dateInput");
    const notesInput = $("#notesInput");
    const btn = $("#saveTripBtn");
    if (tripId) tripId.value = vacation ? vacation.id : "";
    const eyebrow = $("#modalEyebrow");
    const title = $("#modalTitle");
    if (eyebrow) eyebrow.textContent = vacation ? "Edit trip" : "New trip";
    if (title) title.textContent = vacation ? "Edit trip" : "Plan a trip";
    if (btn) btn.textContent = vacation ? "Save changes" : "Save trip";
    setDestStatus("Type at least 2 letters, then pick a place.");
    const meta = $("#selectedPlaceMeta");
    if (meta) {
      meta.hidden = true;
      meta.innerHTML = "";
    }
    const spinner = $("#comboSpinner");
    if (spinner) spinner.hidden = true;
    if (dateInput) dateInput.value = vacation ? vacation.date : addDaysISO(30);
    if (notesInput) notesInput.value = vacation ? vacation.notes : "";
    selectedPlace = null;
    if (vacation) {
      selectedPlace = {
        name: splitDestination(vacation.destination).main,
        label: vacation.destination,
        lat: vacation.lat,
        lon: vacation.lon,
        timezone: vacation.timezone || null,
        country: "",
        admin: "",
        cc: "",
        population: 0,
        source: "saved",
      };
      if (destInput) destInput.value = vacation.destination;
      showSelectedPlace();
    } else if (prefillPlace) {
      selectedPlace = { ...prefillPlace };
      if (destInput) destInput.value = prefillPlace.label;
      showSelectedPlace();
    } else if (destInput) {
      destInput.value = "";
    }
    tripModalLastFocus = document.activeElement;
    modal.hidden = false;
    lockScroll();
    requestAnimationFrame(() => {
      const target = vacation || prefillPlace ? dateInput : destInput;
      if (target) target.focus();
    });
  }

  function closeModal(restoreFocus = true) {
    const modal = $("#tripModal");
    if (!modal || modal.hidden) return;
    modal.hidden = true;
    cancelSearch();
    closeSuggestions();
    unlockScrollIfNeeded();
    if (restoreFocus && tripModalLastFocus && document.contains(tripModalLastFocus) && typeof tripModalLastFocus.focus === "function") {
      tripModalLastFocus.focus();
    }
    tripModalLastFocus = null;
  }

  // ===== PLACE AUTOCOMPLETE =====
  function cancelSearch() {
    clearTimeout(searchTimer);
    searchTimer = null;
    if (searchController) {
      try {
        searchController.abort();
      } catch (err) {
        /* ignore */
      }
      searchController = null;
    }
    const sp = $("#comboSpinner");
    if (sp) sp.hidden = true;
  }

  function closeSuggestions() {
    const box = $("#suggestions");
    const input = $("#destInput");
    if (box) {
      box.hidden = true;
      box.innerHTML = "";
    }
    if (input) {
      input.setAttribute("aria-expanded", "false");
      input.removeAttribute("aria-activedescendant");
    }
    suggestions = [];
    activeSuggestion = -1;
  }

  function renderSuggestions(list, query) {
    const box = $("#suggestions");
    const input = $("#destInput");
    if (!box || !input) return;
    suggestions = list;
    activeSuggestion = -1;
    input.removeAttribute("aria-activedescendant");
    if (!list.length) {
      box.innerHTML = `<div class="suggestion-note">${icon("i-search")}<span>No places match “<strong>${escapeHtml(query)}</strong>”. Try a nearby city or add a country.</span></div>`;
    } else {
      box.innerHTML = list
        .map((p, i) => {
          const badge = (p.cc || (p.country || p.name || "?").slice(0, 2)).toUpperCase().slice(0, 2);
          const meta = [p.admin, p.country].filter(Boolean).join(", ") || "Place";
          return `<button class="suggestion-item" type="button" role="option" id="sug-${i}" data-suggestion-index="${i}" aria-selected="false">
            <span class="suggestion-badge">${escapeHtml(badge)}</span>
            <span class="suggestion-text"><span class="suggestion-name">${escapeHtml(p.name)}</span><span class="suggestion-meta">${escapeHtml(meta)}</span></span>
            ${icon("i-arrow-right", "icon suggestion-go")}
          </button>`;
        })
        .join("");
    }
    box.hidden = false;
    input.setAttribute("aria-expanded", "true");
  }

  function setActiveSuggestion(index) {
    const box = $("#suggestions");
    if (!box) return;
    const items = $$(".suggestion-item", box);
    if (!items.length) return;
    activeSuggestion = ((index % items.length) + items.length) % items.length;
    items.forEach((el, i) => {
      const on = i === activeSuggestion;
      el.classList.toggle("is-active", on);
      el.setAttribute("aria-selected", String(on));
    });
    const active = items[activeSuggestion];
    const input = $("#destInput");
    if (input && active) input.setAttribute("aria-activedescendant", active.id);
    if (active && typeof active.scrollIntoView === "function") active.scrollIntoView({ block: "nearest" });
  }

  function chooseSuggestion(index) {
    const p = suggestions[index];
    if (!p) return;
    selectedPlace = { ...p };
    const input = $("#destInput");
    if (input) input.value = p.label;
    closeSuggestions();
    showSelectedPlace();
    if (input) input.focus();
  }

  async function performSearch(query) {
    const token = ++searchSeq;
    if (searchController) {
      try {
        searchController.abort();
      } catch (err) {
        /* ignore */
      }
    }
    searchController = new AbortController();
    const signal = searchController.signal;
    const spinner = $("#comboSpinner");
    if (spinner) spinner.hidden = false;
    setDestStatus("Searching places…");
    try {
      const results = await searchPlaces(query, signal);
      if (token !== searchSeq) return;
      lastSuggestionQuery = query;
      renderSuggestions(results, query);
      if (results.length) {
        setDestStatus(`${results.length} ${results.length === 1 ? "place" : "places"} found — use ↑ ↓ and Enter, or tap one.`);
      } else {
        setDestStatus(`No places match “${query}”. Try a nearby city or add a country.`);
      }
    } catch (err) {
      if (err && err.name === "AbortError") return;
      if (token !== searchSeq) return;
      suggestions = [];
      activeSuggestion = -1;
      const box = $("#suggestions");
      const input = $("#destInput");
      if (box) {
        box.innerHTML = `<div class="suggestion-note">${icon("i-cloud")}<span>Place search is offline. Check your connection and try again.</span></div>`;
        box.hidden = false;
      }
      if (input) input.setAttribute("aria-expanded", "true");
      setDestStatus("Place search is offline. Try again in a moment.", true);
    } finally {
      if (token === searchSeq) {
        const sp = $("#comboSpinner");
        if (sp) sp.hidden = true;
      }
    }
  }

  function onDestInput() {
    const input = $("#destInput");
    if (!input) return;
    const query = input.value.trim();
    if (selectedPlace && query !== selectedPlace.label) {
      selectedPlace = null;
      const meta = $("#selectedPlaceMeta");
      if (meta) meta.hidden = true;
    }
    clearFormError();
    if (query.length < 2) {
      cancelSearch();
      closeSuggestions();
      setDestStatus("Type at least 2 letters, then pick a place.");
      return;
    }
    cancelSearch();
    searchSeq += 1; // invalidate anything still in flight
    setDestStatus("Searching places…");
    const sp = $("#comboSpinner");
    if (sp) sp.hidden = false;
    searchTimer = setTimeout(() => {
      const current = input.value.trim();
      if (current.length >= 2) performSearch(current);
    }, 200);
  }

  function onDestKeydown(e) {
    const input = e.target;
    const box = $("#suggestions");
    const open = box && !box.hidden;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (!open) {
        const q = input.value.trim();
        if (q.length >= 2) {
          clearTimeout(searchTimer);
          performSearch(q);
        }
        return;
      }
      if (!suggestions.length) return;
      setActiveSuggestion(activeSuggestion < 0 ? 0 : activeSuggestion + 1);
    } else if (e.key === "ArrowUp") {
      if (!open || !suggestions.length) return;
      e.preventDefault();
      setActiveSuggestion(activeSuggestion <= 0 ? suggestions.length - 1 : activeSuggestion - 1);
    } else if (e.key === "Enter") {
      if (open) {
        e.preventDefault();
        if (suggestions.length) chooseSuggestion(activeSuggestion >= 0 ? activeSuggestion : 0);
      }
    } else if (e.key === "Escape") {
      if (open) {
        e.preventDefault();
        e.stopPropagation();
        closeSuggestions();
      }
    }
  }

  // ===== SAVE TRIP =====
  async function handleTripSubmit(e) {
    e.preventDefault();
    clearFormError();
    const destInput = $("#destInput");
    const dateInput = $("#dateInput");
    const notesInput = $("#notesInput");
    const saveBtn = $("#saveTripBtn");
    if (!destInput || !dateInput || !notesInput || !saveBtn) return;
    const query = (destInput.value || "").trim();
    if (!selectedPlace || !query) {
      showFormError(query ? "Pick a place from the suggestions so we know where it is." : "Add a destination to plan your trip.", destInput);
      return;
    }
    const date = dateInput.value;
    if (!isValidISODate(date)) {
      showFormError("Choose a trip start date.", dateInput);
      return;
    }
    const notes = (notesInput.value || "").trim().slice(0, 600);
    const editId = ($("#tripId") || {}).value || "";
    const existing = editId ? getVacation(editId) : null;
    const originalLabel = saveBtn.textContent;
    saveBtn.disabled = true;
    saveBtn.textContent = "Saving…";
    try {
      let tz = selectedPlace.timezone || null;
      if (!tz) {
        tz = await resolveTimezone(selectedPlace.lat, selectedPlace.lon);
        if (tz) selectedPlace.timezone = tz;
      }
      if (existing) {
        existing.destination = selectedPlace.label;
        existing.lat = Number(selectedPlace.lat);
        existing.lon = Number(selectedPlace.lon);
        existing.timezone = tz || existing.timezone || null;
        existing.date = date;
        existing.notes = notes;
        if (date >= localISODate()) {
          existing.archived = false;
          existing.completedAt = null;
        }
        weatherStates.delete(`hero:${existing.id}`);
        weatherStates.delete(`detail:${existing.id}`);
        saveState();
        closeModal(false);
        render();
        toast("Trip updated");
      } else {
        const past = date < localISODate();
        const trip = normalizeVacation({
          id: uuid(),
          destination: selectedPlace.label,
          lat: Number(selectedPlace.lat),
          lon: Number(selectedPlace.lon),
          timezone: tz,
          date,
          notes,
          archived: past,
          createdAt: localISODate(),
          startAt: new Date().toISOString(),
          completedAt: past ? new Date().toISOString() : null,
        });
        state.vacations.push(trip);
        saveState();
        closeModal(false);
        view = { type: "list", id: null };
        render();
        window.scrollTo({ top: 0, behavior: reduceMotion() ? "auto" : "smooth" });
        toast(past ? `Added ${shortPlace(trip.destination)} to memories` : `Added ${shortPlace(trip.destination)} to the board`);
      }
    } catch (err) {
      showFormError("Couldn't save this trip. Try again.");
    } finally {
      saveBtn.disabled = false;
      saveBtn.textContent = originalLabel;
    }
  }

  function quickStart(name) {
    const c = QUICK_CITIES[name];
    if (!c) return;
    openModal(null, {
      name,
      label: c.label,
      lat: c.lat,
      lon: c.lon,
      timezone: c.timezone,
      country: c.country || "",
      admin: "",
      cc: c.cc || "",
      population: 0,
      source: "quick",
    });
    const date = $("#dateInput");
    if (date) date.value = addDaysISO(30);
  }

  // ===== TRIP ACTIONS =====
  function archiveTrip(id) {
    const v = getVacation(id);
    if (!v) return;
    if (v.archived || v.date < localISODate()) {
      // Restore, or rebook a past trip for a month out
      if (v.date < localISODate()) {
        v.date = addDaysISO(30);
        v.createdAt = localISODate();
        v.startAt = new Date().toISOString();
        toast(`Rebooked for ${formatDateCompact(v.date)}`);
      } else {
        toast("Trip restored to the board");
      }
      v.archived = false;
      v.completedAt = null;
    } else {
      v.archived = true;
      v.completedAt = new Date().toISOString();
      toast("Moved to memories");
    }
    weatherStates.delete(`hero:${v.id}`);
    weatherStates.delete(`detail:${v.id}`);
    saveState();
    render();
  }

  function deleteTrip(id) {
    const v = getVacation(id);
    if (!v) return;
    askConfirm({
      title: "Delete this trip?",
      message: `"${v.destination}" and its notes will be removed from this browser. This can't be undone.`,
      okText: "Delete trip",
    }).then((ok) => {
      if (!ok) return;
      state.vacations = state.vacations.filter((x) => x.id !== id);
      weatherStates.delete(`hero:${id}`);
      weatherStates.delete(`detail:${id}`);
      if (view.type === "detail" && view.id === id) view = { type: "list", id: null };
      saveState();
      render();
      toast("Trip deleted");
    });
  }

  async function shareTrip(id) {
    const v = getVacation(id);
    if (!v) return;
    const t = timeRemaining(v);
    const parts = [];
    if (t.days > 0) parts.push(`${t.days} ${t.days === 1 ? "day" : "days"}`);
    if (t.hours > 0 || t.days === 0) parts.push(`${t.hours} ${t.hours === 1 ? "hour" : "hours"}`);
    parts.push(`${t.minutes} ${t.minutes === 1 ? "minute" : "minutes"}`);
    const text = isTripPast(v)
      ? `${v.destination} — trip complete. Countdown to ${formatDateLong(v.date)}.`
      : `${v.destination} is ${parts.join(", ")} away — counting down to midnight on ${formatDateLong(v.date)}${v.timezone ? ` (${timeZoneLabel(v.timezone)})` : ""}.`;
    const url = location.href.split("#")[0];
    try {
      if (navigator.share) {
        await navigator.share({ title: `Trip to ${shortPlace(v.destination)}`, text, url });
        return;
      }
    } catch (err) {
      if (err && err.name === "AbortError") return;
    }
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(`${text} ${url}`);
        toast("Countdown copied to clipboard");
        return;
      }
    } catch (err) {
      /* fall through */
    }
    toast("Sharing isn't available in this browser");
  }

  function openTrip(id) {
    const v = getVacation(id);
    if (!v) return;
    view = { type: "detail", id };
    render();
    window.scrollTo({ top: 0, behavior: reduceMotion() ? "auto" : "smooth" });
  }

  function goList(scrollTop = false) {
    view = { type: "list", id: null };
    render();
    if (scrollTop) window.scrollTo({ top: 0, behavior: reduceMotion() ? "auto" : "smooth" });
  }

  function scrollToSection(id) {
    const el = document.getElementById(id);
    if (!el) return;
    el.scrollIntoView({ behavior: reduceMotion() ? "auto" : "smooth", block: "start" });
  }

  // ===== SHEETS =====
  function settingsSheetHtml() {
    const theme = state.settings.theme;
    const unit = state.settings.distanceUnit;
    const loc = getSavedLocation();
    return `<div class="sheet-group">
        <div class="sheet-group-title">Appearance</div>
        <p class="sheet-group-desc">Follow your device, or lock the page to light or dark.</p>
        <div class="segmented" role="group" aria-label="Appearance">
          <button class="seg-btn" type="button" data-action="set-theme" data-theme-choice="system" aria-pressed="${theme === null}">${icon("i-monitor")}<span>System</span></button>
          <button class="seg-btn" type="button" data-action="set-theme" data-theme-choice="light" aria-pressed="${theme === "light"}">${icon("i-sun")}<span>Light</span></button>
          <button class="seg-btn" type="button" data-action="set-theme" data-theme-choice="dark" aria-pressed="${theme === "dark"}">${icon("i-moon")}<span>Dark</span></button>
        </div>
      </div>
      <div class="sheet-group">
        <div class="sheet-group-title">Distance</div>
        <div class="segmented" role="group" aria-label="Distance unit">
          <button class="seg-btn" type="button" data-action="set-unit" data-unit-choice="km" aria-pressed="${unit === "km"}">Kilometres</button>
          <button class="seg-btn" type="button" data-action="set-unit" data-unit-choice="mi" aria-pressed="${unit === "mi"}">Miles</button>
        </div>
      </div>
      <div class="sheet-group">
        <div class="sheet-group-title">Home base</div>
        <p class="sheet-group-desc">${loc ? `Saved as ${escapeHtml(loc.district || "your location")}. Used for trip distances and home weather.` : "Not set yet. Share your location once to measure distances and see weather at home."}</p>
        ${loc ? `<div class="sheet-row"><div><div class="sheet-row-label">${escapeHtml(loc.district || "Current location")}</div><div class="sheet-row-sub">${Number(loc.lat).toFixed(3)}, ${Number(loc.lon).toFixed(3)}</div></div></div>` : ""}
        <div class="sheet-actions">
          <button class="btn btn-accent" type="button" data-action="refresh-location">${icon("i-pin")}<span>${locationBusy ? "Finding location…" : loc ? "Update location" : "Use my location"}</span></button>
          ${loc ? `<button class="btn btn-danger-ghost" type="button" data-action="forget-location">${icon("i-trash")}<span>Forget</span></button>` : ""}
        </div>
      </div>
      <div class="sheet-group">
        <div class="sheet-group-title">Your data</div>
        <p class="sheet-group-desc">Trips and settings live in this browser's local storage. Export a backup before clearing site data.</p>
        <div class="sheet-actions">
          <button class="btn btn-ghost" type="button" data-action="export">${icon("i-download")}<span>Export trips</span></button>
          <button class="btn btn-ghost" type="button" data-action="import">${icon("i-upload")}<span>Import backup</span></button>
        </div>
      </div>`;
  }

  function helpSheetHtml() {
    return `<div class="sheet-group">
        <p class="sheet-group-desc">Everything here is built around one question: how long until I'm there?</p>
        <div class="faq-item"><div class="faq-q">${icon("i-clock")}<span>The countdown</span></div><div class="faq-a">Each trip counts down to midnight on its start date in the destination's timezone, so the last morning feels the same whether you fly east or west.</div></div>
        <div class="faq-item"><div class="faq-q">${icon("i-route")}<span>The progress bar</span></div><div class="faq-a">It fills from the moment you save the trip to departure day. While the countdown is still running it never reads 100% — that flips to Departure day when the clock hits zero.</div></div>
        <div class="faq-item"><div class="faq-q">${icon("i-globe")}<span>Weather postcard</span></div><div class="faq-a">Open-Meteo supplies live conditions at the destination and a 16-day forecast. If your trip is further out, the card shows the next few days there and tells you when the trip-day forecast opens.</div></div>
        <div class="faq-item"><div class="faq-q">${icon("i-search")}<span>Place search</span></div><div class="faq-a">Results merge Open-Meteo geocoding with Photon by Komoot, scored by accent-insensitive name match and population, with duplicates merged so you get the city you meant first.</div></div>
        <div class="faq-item"><div class="faq-q">${icon("i-pin")}<span>Home base</span></div><div class="faq-a">Share your location once using browser geolocation. Distances are measured as the crow flies, and you can forget the location anytime in Settings.</div></div>
        <div class="faq-item"><div class="faq-q">${icon("i-check")}<span>Memories</span></div><div class="faq-a">Trips move to Memories once their date passes or you mark them done. Restore brings them back; past trips get rebooked a month out.</div></div>
        <div class="faq-item"><div class="faq-q">${icon("i-keyboard")}<span>Keyboard</span></div><div class="faq-a">Press <kbd>Esc</kbd> to close dialogs and search results. In destination search, <kbd>↑</kbd> <kbd>↓</kbd> move through results and <kbd>Enter</kbd> picks one.</div></div>
      </div>`;
  }

  function privacySheetHtml() {
    return `<div class="sheet-group">
        <div class="sheet-group-title">How your data is handled</div>
        <div class="data-list">
          <div class="data-row">${icon("i-shield")}<div><strong>Local-first.</strong> Trips, settings and home base live only in this browser's <code>localStorage</code>. There is no account, server, analytics or advertising.</div></div>
          <div class="data-row">${icon("i-globe")}<div><strong>Network calls.</strong> Place search queries <code>geocoding-api.open-meteo.com</code> and <code>photon.komoot.io</code>. Weather uses <code>api.open-meteo.com</code>. Reverse geocoding uses <code>api.bigdatacloud.net</code>. Those services receive only the search text or coordinates needed to answer.</div></div>
          <div class="data-row">${icon("i-pin")}<div><strong>Location.</strong> Your browser asks permission before sharing coordinates. They are used to measure distances and load home weather, and you can forget them anytime in Settings.</div></div>
          <div class="data-row">${icon("i-download")}<div><strong>Backups.</strong> Export downloads a JSON file. Import reads it locally and rejects malformed files.</div></div>
        </div>
      </div>
      <div class="sheet-group">
        <div class="sheet-group-title">Clear things out</div>
        <p class="sheet-group-desc">Clearing site data in your browser removes trips, settings and your home base completely.</p>
        <div class="sheet-actions"><button class="btn btn-ghost" type="button" data-action="open-sheet" data-sheet="settings">${icon("i-settings")}<span>Open settings</span></button></div>
      </div>`;
  }

  function renderSheet() {
    const title = $("#sheetTitle");
    const eyebrow = $("#sheetEyebrow");
    const body = $("#sheetBody");
    if (!body) return;
    if (sheetKind === "help") {
      if (title) title.textContent = "How it works";
      if (eyebrow) eyebrow.textContent = "Field guide";
      body.innerHTML = helpSheetHtml();
    } else if (sheetKind === "privacy") {
      if (title) title.textContent = "Privacy & data";
      if (eyebrow) eyebrow.textContent = "Nothing to sign";
      body.innerHTML = privacySheetHtml();
    } else {
      if (title) title.textContent = "Settings";
      if (eyebrow) eyebrow.textContent = "Travel desk";
      body.innerHTML = settingsSheetHtml();
    }
  }

  function openSheet(kind) {
    const modal = $("#sheetModal");
    if (!modal) return;
    sheetKind = kind || "settings";
    sheetLastFocus = document.activeElement;
    renderSheet();
    modal.hidden = false;
    lockScroll();
    requestAnimationFrame(() => {
      const close = $(".sheet-head .icon-btn", modal);
      if (close) close.focus();
    });
  }

  function closeSheet() {
    const modal = $("#sheetModal");
    if (!modal || modal.hidden) return;
    modal.hidden = true;
    sheetKind = null;
    unlockScrollIfNeeded();
    if (sheetLastFocus && document.contains(sheetLastFocus) && typeof sheetLastFocus.focus === "function") {
      sheetLastFocus.focus();
    }
    sheetLastFocus = null;
  }

  function refreshSheetIfOpen(reason) {
    const modal = $("#sheetModal");
    if (!modal || modal.hidden) return;
    const active = document.activeElement;
    let sel = null;
    if (active && active.dataset) {
      if (active.dataset.action === "set-theme" && active.dataset.themeChoice) {
        sel = `[data-action="set-theme"][data-theme-choice="${active.dataset.themeChoice}"]`;
      } else if (active.dataset.action === "set-unit" && active.dataset.unitChoice) {
        sel = `[data-action="set-unit"][data-unit-choice="${active.dataset.unitChoice}"]`;
      } else if (active.dataset.action === "refresh-location") {
        sel = `[data-action="refresh-location"]`;
      }
    }
    renderSheet();
    if (sel) {
      const el = $(sel, $("#sheetBody"));
      if (el) el.focus();
    }
  }

  // ===== ACTION ROUTER =====
  function handleAction(action, el) {
    const id = (el && el.dataset && el.dataset.id) || "";
    switch (action) {
      case "go-home":
        goList(true);
        break;
      case "nav-trips":
      case "nav-memories":
      case "nav-home": {
        const tab = action === "nav-trips" ? "upcoming" : action === "nav-memories" ? "memories" : "home";
        deckSlide = "board";
        if (view.type !== "list") {
          view = { type: "list", id: null };
          boardTab = tab;
          render();
        } else {
          setBoardTab(tab);
          setDeckSlide("board");
        }
        window.scrollTo({ top: 0, behavior: reduceMotion() ? "auto" : "smooth" });
        break;
      }
      case "board-tab":
        setBoardTab(el.dataset.tab || "upcoming");
        break;
      case "deck-next": {
        const i = Math.max(0, DECK_SLIDES.findIndex((s) => s.key === deckSlide));
        if (i < DECK_SLIDES.length - 1) setDeckSlide(DECK_SLIDES[i + 1].key, '[data-action="deck-next"]');
        break;
      }
      case "deck-prev": {
        const i = Math.max(0, DECK_SLIDES.findIndex((s) => s.key === deckSlide));
        if (i > 0) setDeckSlide(DECK_SLIDES[i - 1].key, '[data-action="deck-prev"]');
        break;
      }
      case "deck-go": {
        const key = el.dataset.slide || "main";
        setDeckSlide(key, `[data-action="deck-go"][data-slide="${key}"]`);
        break;
      }
      case "nav-plan":
        openModal(null);
        break;
      case "add-trip":
        openModal(null);
        break;
      case "toggle-theme":
        toggleTheme();
        break;
      case "toggle-unit":
        state.settings.distanceUnit = state.settings.distanceUnit === "km" ? "mi" : "km";
        saveState();
        applyUnit();
        refreshDistances();
        refreshSheetIfOpen("set-unit");
        break;
      case "set-theme":
        setTheme(el.dataset.themeChoice === "light" || el.dataset.themeChoice === "dark" ? el.dataset.themeChoice : null);
        break;
      case "set-unit":
        state.settings.distanceUnit = el.dataset.unitChoice === "mi" ? "mi" : "km";
        saveState();
        applyUnit();
        refreshDistances();
        refreshSheetIfOpen("set-unit");
        break;
      case "open-trip":
        closeSuggestions();
        openTrip(id);
        break;
      case "edit-trip":
        openModal(getVacation(id));
        break;
      case "archive-trip":
        archiveTrip(id);
        break;
      case "delete-trip":
        deleteTrip(id);
        break;
      case "share-trip":
        shareTrip(id);
        break;
      case "dock-home":
        deckSlide = "main";
        if (view.type !== "list") goList(false);
        else setDeckSlide("main");
        window.scrollTo({ top: 0, behavior: reduceMotion() ? "auto" : "smooth" });
        break;
      case "dock-next": {
        const upcoming = getUpcoming();
        if (!upcoming.length) {
          openModal(null);
          break;
        }
        deckSlide = "board";
        if (view.type !== "list") {
          view = { type: "list", id: null };
          boardTab = "upcoming";
          render();
        } else {
          setBoardTab("upcoming");
          setDeckSlide("board");
        }
        window.scrollTo({ top: 0, behavior: reduceMotion() ? "auto" : "smooth" });
        break;
      }
      case "refresh-location":
        requestLocation();
        break;
      case "forget-location":
        forgetLocation();
        break;
      case "quick-dest":
        quickStart(el.dataset.city || "");
        break;
      case "quick-date": {
        const dateInput = $("#dateInput");
        if (dateInput) {
          dateInput.value = addDaysISO(el.dataset.days || 30);
          dateInput.removeAttribute("aria-invalid");
          clearFormError();
        }
        break;
      }
      case "close-modal":
        closeModal();
        break;
      case "close-sheet":
        closeSheet();
        break;
      case "open-sheet":
        openSheet(el.dataset.sheet || "settings");
        break;
      case "export":
        exportTrips();
        break;
      case "import": {
        const file = $("#importFile");
        if (file) file.click();
        break;
      }
      case "retry-hero-weather": {
        const v = getActiveTrip();
        if (v) {
          weatherStates.delete(`hero:${v.id}`);
          renderHero();
        }
        break;
      }
      case "retry-detail-weather": {
        const v = getVacation(id) || getActiveTrip();
        if (v) {
          weatherStates.delete(`detail:${v.id}`);
          renderDetailsBody();
        }
        break;
      }
      case "retry-home-weather": {
        const loc = getSavedLocation();
        if (loc) {
          weatherStates.delete(homeKey(loc));
          renderHomePanel();
        }
        break;
      }
      default:
        break;
    }
  }

  // ===== QUICK CITIES =====
  const QUICK_CITIES = {
    Paris: { label: "Paris, France", lat: 48.8566, lon: 2.3522, timezone: "Europe/Paris", country: "France", cc: "FR" },
    Tokyo: { label: "Tokyo, Japan", lat: 35.6762, lon: 139.6503, timezone: "Asia/Tokyo", country: "Japan", cc: "JP" },
    Lisbon: { label: "Lisbon, Portugal", lat: 38.7223, lon: -9.1393, timezone: "Europe/Lisbon", country: "Portugal", cc: "PT" },
    Bali: { label: "Bali, Indonesia", lat: -8.4095, lon: 115.1889, timezone: "Asia/Makassar", country: "Indonesia", cc: "ID" },
    "New York": { label: "New York, United States", lat: 40.7128, lon: -74.006, timezone: "America/New_York", country: "United States", cc: "US" },
  };

  // ===== EVENTS =====
  function bindEvents() {
    document.addEventListener("click", (e) => {
      const target = e.target;
      if (!target || !target.closest) return;
      const actionEl = target.closest("[data-action]");
      if (actionEl) {
        e.preventDefault();
        handleAction(actionEl.dataset.action, actionEl);
        return;
      }
      const card = target.closest("[data-trip-card]");
      if (card && !target.closest("button, a, input, textarea, select")) {
        openTrip(card.dataset.tripId);
      }
    });

    document.addEventListener("pointerdown", (e) => {
      const box = $("#suggestions");
      if (box && !box.hidden && e.target && e.target.closest && !e.target.closest(".combo")) {
        closeSuggestions();
      }
    });

    document.addEventListener("keydown", (e) => {
      const confirmOpen = !$("#confirmModal").hidden;
      const sheetOpen = !$("#sheetModal").hidden;
      const tripOpen = !$("#tripModal").hidden;
      if (!confirmOpen && !sheetOpen && !tripOpen) {
        const target = e.target;
        const typing =
          target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable);
        if (
          !typing &&
          view.type === "list" &&
          !e.altKey &&
          !e.ctrlKey &&
          !e.metaKey &&
          (e.key === "ArrowRight" || e.key === "ArrowLeft") &&
          $(".workspace-deck")
        ) {
          const i = Math.max(0, DECK_SLIDES.findIndex((s) => s.key === deckSlide));
          const nextIndex = i + (e.key === "ArrowRight" ? 1 : -1);
          if (nextIndex >= 0 && nextIndex < DECK_SLIDES.length) {
            e.preventDefault();
            const inBar = target && target.closest && target.closest(".deck-bar");
            setDeckSlide(
              DECK_SLIDES[nextIndex].key,
              inBar ? (e.key === "ArrowRight" ? '[data-action="deck-next"]' : '[data-action="deck-prev"]') : null,
            );
          }
        }
        const card = e.target && e.target.closest ? e.target.closest("[data-trip-card]") : null;
        if (card && e.target === card && (e.key === "Enter" || e.key === " ")) {
          e.preventDefault();
          openTrip(card.dataset.tripId);
        }
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        if (confirmOpen) closeConfirm(false);
        else if (sheetOpen) closeSheet();
        else if (tripOpen) closeModal();
        return;
      }
      if (e.key === "Tab") {
        const overlay = confirmOpen ? $("#confirmModal") : sheetOpen ? $("#sheetModal") : $("#tripModal");
        if (!overlay) return;
        const focusables = $$(
          "a[href], button:not([disabled]), input:not([disabled]):not([type='hidden']), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex='-1'])",
          overlay,
        ).filter((node) => node.offsetParent !== null && !node.closest("[hidden]"));
        if (!focusables.length) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement;
        if (e.shiftKey) {
          if (active === first || !overlay.contains(active)) {
            e.preventDefault();
            last.focus();
          }
        } else if (active === last || !overlay.contains(active)) {
          e.preventDefault();
          first.focus();
        }
      }
    });

    const form = $("#tripForm");
    if (form) form.addEventListener("submit", handleTripSubmit);

    const destInput = $("#destInput");
    if (destInput) {
      destInput.addEventListener("input", onDestInput);
      destInput.addEventListener("keydown", onDestKeydown);
      destInput.addEventListener("blur", () => {
        setTimeout(() => {
          const box = $("#suggestions");
          if (!box || box.hidden) return;
          const active = document.activeElement;
          if (active && (box.contains(active) || active === destInput)) return;
          closeSuggestions();
        }, 140);
      });
    }

    const dateInput = $("#dateInput");
    if (dateInput) {
      dateInput.addEventListener("change", () => {
        dateInput.removeAttribute("aria-invalid");
        clearFormError();
      });
    }

    const suggestionsBox = $("#suggestions");
    if (suggestionsBox) {
      suggestionsBox.addEventListener("mousedown", (e) => e.preventDefault());
      suggestionsBox.addEventListener("click", (e) => {
        const btn = e.target && e.target.closest ? e.target.closest("[data-suggestion-index]") : null;
        if (!btn) return;
        e.preventDefault();
        chooseSuggestion(Number(btn.dataset.suggestionIndex));
      });
    }

    const confirmOk = $("#confirmOk");
    const confirmCancel = $("#confirmCancel");
    if (confirmOk) confirmOk.addEventListener("click", () => closeConfirm(true));
    if (confirmCancel) confirmCancel.addEventListener("click", () => closeConfirm(false));

    const confirmModal = $("#confirmModal");
    if (confirmModal) {
      confirmModal.addEventListener("click", (e) => {
        if (e.target === confirmModal) closeConfirm(false);
      });
    }
    const tripModal = $("#tripModal");
    if (tripModal) {
      tripModal.addEventListener("click", (e) => {
        if (e.target === tripModal) closeModal();
      });
    }
    const sheetModal = $("#sheetModal");
    if (sheetModal) {
      sheetModal.addEventListener("click", (e) => {
        if (e.target === sheetModal) closeSheet();
      });
    }

    const importFile = $("#importFile");
    if (importFile) importFile.addEventListener("change", handleImportFile);

    if (window.matchMedia) {
      const mq = window.matchMedia("(prefers-color-scheme: dark)");
      const onSchemeChange = () => {
        if (state.settings.theme === null || state.settings.theme === undefined) applyTheme();
      };
      if (typeof mq.addEventListener === "function") mq.addEventListener("change", onSchemeChange);
      else if (typeof mq.addListener === "function") mq.addListener(onSchemeChange);
    }
  }

  function init() {
    migrateState();
    applyTheme();
    applyUnit();
    render();
    startTicker();
    bindEvents();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
