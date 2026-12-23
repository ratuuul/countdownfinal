(() => {
  "use strict";

  const STORAGE_KEY = "vacationTracker_v1";
  const STORAGE_BACKUP_KEY = "vacationTracker_v1_backup";
  const WEATHER_TTL = 10 * 60 * 1000;

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  const icon = (name, cls = "icon") =>
    `<svg class="${cls}" aria-hidden="true"><use href="#${name}"></use></svg>`;

  function escapeHtml(value) {
    return String(value ?? "").replace(
      /[&<>"']/g,
      (c) =>
        ({
          "&": "&amp;",
          "<": "&lt;",
          ">": "&gt;",
          '"': "&quot;",
          "'": "&#39;",
        })[c],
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
              typeof v.date === "string" &&
              v.date,
          )
          .map(normalizeVacation)
      : [];
    state.settings = state.settings || {};
    if (state.settings.theme !== "light" && state.settings.theme !== "dark") {
      state.settings.theme = null;
    }
    state.settings.distanceUnit =
      state.settings.distanceUnit === "mi" ? "mi" : "km";
    const loc = state.settings.currentLocation;
    if (
      loc &&
      Number.isFinite(Number(loc.lat)) &&
      Number.isFinite(Number(loc.lon))
    ) {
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
  let activeSuggestion = -1;
  let searchController = null;
  let searchTimer = null;
  let searchSeq = 0;
  let countdownTimer = null;
  let toastTimer = null;
  let locationBusy = false;
  let locError = "";
  let homeData = null;
  let homeWeatherLoading = false;
  let homeWeatherError = "";
  let confirmResolver = null;
  let confirmLastFocus = null;
  let tripModalLastFocus = null;
  let weatherCache = new Map();

  // ===== THEME =====
  function preferredTheme() {
    if (state.settings.theme === "light" || state.settings.theme === "dark") {
      return state.settings.theme;
    }
    return window.matchMedia &&
      window.matchMedia("(prefers-color-scheme: dark)").matches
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
    if (meta) meta.setAttribute("content", theme === "dark" ? "#0b0a16" : "#1b1938");
  }

  function toggleTheme() {
    const next = preferredTheme() === "dark" ? "light" : "dark";
    state.settings.theme = next;
    saveState();
    applyTheme();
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
      for (const part of dtf.formatToParts(new Date(timestamp))) {
        map[part.type] = part.value;
      }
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

  function getLocalTimeInfo(timeZone) {
    const now = new Date();
    try {
      const opts = {
        hourCycle: "h23",
        hour: "2-digit",
        minute: "2-digit",
        weekday: "long",
      };
      if (timeZone) opts.timeZone = timeZone;
      const fmt = new Intl.DateTimeFormat("en-US", opts);
      const parts = {};
      for (const part of fmt.formatToParts(now)) parts[part.type] = part.value;
      return {
        hour: Number(parts.hour),
        minute: Number(parts.minute),
        time: `${parts.hour}:${parts.minute}`,
        weekday: parts.weekday,
      };
    } catch (err) {
      const h = now.getHours();
      return {
        hour: h,
        minute: now.getMinutes(),
        time: `${pad(h)}:${pad(now.getMinutes())}`,
        weekday: now.toLocaleDateString(undefined, { weekday: "long" }),
      };
    }
  }

  function timeZoneLabel(tz) {
    if (!tz) return "Local time";
    const tail = tz.split("/").pop() || tz;
    return tail.replace(/_/g, " ");
  }

  function formatDateLong(dateStr) {
    const d = new Date(`${dateStr}T12:00:00`);
    if (Number.isNaN(d.getTime())) return dateStr;
    return d.toLocaleDateString(undefined, {
      weekday: "long",
      month: "long",
      day: "numeric",
      year: "numeric",
    });
  }

  function formatDateShort(dateStr) {
    const d = new Date(`${dateStr}T12:00:00`);
    if (Number.isNaN(d.getTime())) return dateStr;
    return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  }

  function formatDateCompact(dateStr) {
    const d = new Date(`${dateStr}T12:00:00`);
    if (Number.isNaN(d.getTime())) return dateStr;
    return d.toLocaleDateString(undefined, {
      month: "short",
      day: "numeric",
      year: "numeric",
    });
  }

  function weekdayShort(dateStr) {
    const d = new Date(`${dateStr}T12:00:00`);
    if (Number.isNaN(d.getTime())) return dateStr;
    return d.toLocaleDateString(undefined, { weekday: "short" });
  }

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
    let created = new Date(v.startAt || Date.now()).getTime();
    if (!Number.isFinite(created)) {
      created = new Date(`${v.createdAt || localISODate()}T00:00:00`).getTime();
    }
    if (!Number.isFinite(created) || created >= target) created = Date.now() - 1;
    const total = Math.max(target - created, 1);
    const elapsed = Math.min(Math.max(Date.now() - created, 0), total);
    return Math.round((elapsed / total) * 100);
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

  function skyPeriodForTrip(v) {
    if (!v) return "dusk";
    const info = getLocalTimeInfo(v.timezone || null);
    const h = info.hour;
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

  // ===== DISTANCE =====
  function haversine(lat1, lon1, lat2, lon2) {
    const R = 6371;
    const toRad = (v) => (v * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const a =
      Math.sin(dLat / 2) ** 2 +
      Math.cos(toRad(lat1)) *
        Math.cos(toRad(lat2)) *
        Math.sin(dLon / 2) ** 2;
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return R * c;
  }

  function formatDistance(km) {
    const useMiles = state.settings.distanceUnit === "mi";
    const value = useMiles ? km * 0.621371 : km;
    const rounded = value < 10 ? Math.round(value * 10) / 10 : Math.round(value);
    return `${rounded.toLocaleString(undefined, { maximumFractionDigits: 1 })} ${useMiles ? "mi" : "km"}`;
  }

  function getSavedLocation() {
    const loc = state.settings && state.settings.currentLocation;
    if (loc && Number.isFinite(Number(loc.lat)) && Number.isFinite(Number(loc.lon))) {
      return { lat: Number(loc.lat), lon: Number(loc.lon), district: loc.district || "" };
    }
    return null;
  }

  function distanceChipHtml(v) {
    const loc = getSavedLocation();
    if (!loc) {
      return `<span class="chip">${icon("i-route")}<span>Distance needs location</span></span>`;
    }
    const km = haversine(loc.lat, loc.lon, v.lat, v.lon);
    return `<span class="chip">${icon("i-route")}<span><strong data-km="${km}">${formatDistance(km)}</strong> from home</span></span>`;
  }

  function distancePillHtml(v) {
    const loc = getSavedLocation();
    if (!loc) return "";
    const km = haversine(loc.lat, loc.lon, v.lat, v.lon);
    return `<span class="meta-pill">${icon("i-route")}<span data-km="${km}">${formatDistance(km)}</span></span>`;
  }

  // ===== WEATHER =====
  function weatherInfo(code, isDay = true) {
    const c = Number(code);
    if (c === 0) return { label: "Clear sky", icon: isDay ? "w-sun" : "w-moon" };
    if (c === 1) return { label: "Mainly clear", icon: isDay ? "w-sun" : "w-moon" };
    if (c === 2)
      return { label: "Partly cloudy", icon: isDay ? "w-partly" : "w-partly-night" };
    if (c === 3) return { label: "Overcast", icon: "w-cloud" };
    if (c === 45 || c === 48) return { label: "Fog", icon: "w-fog" };
    if ([51, 53, 55, 56, 57].includes(c)) return { label: "Drizzle", icon: "w-drizzle" };
    if ([61, 63, 65, 66, 67, 80, 81, 82].includes(c)) {
      return {
        label: [80, 81, 82].includes(c) ? "Rain showers" : "Rain",
        icon: "w-rain",
      };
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

  // ===== GEOCODING =====
  function normalizeOpenMeteoResult(r) {
    const name = r.name || "";
    const admin = r.admin1 || "";
    const country = r.country || "";
    const label = [name, country].filter(Boolean).join(", ");
    return {
      name,
      meta: [admin, country].filter(Boolean).join(", "),
      label,
      lat: Number(r.latitude),
      lon: Number(r.longitude),
      timezone: r.timezone || null,
    };
  }

  async function searchPlaces(query, signal) {
    const results = [];
    try {
      const data = await fetchJson(
        `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(query)}&count=6&language=en&format=json`,
        { signal, timeout: 8000 },
      );
      if (data && Array.isArray(data.results)) {
        for (const r of data.results) {
          if (!Number.isFinite(Number(r.latitude)) || !Number.isFinite(Number(r.longitude))) {
            continue;
          }
          results.push(normalizeOpenMeteoResult(r));
        }
      }
    } catch (err) {
      if (err && err.name === "AbortError") throw err;
    }

    if (!results.length) {
      try {
        const data = await fetchJson(
          `https://photon.komoot.io/api/?q=${encodeURIComponent(query)}&limit=6&lang=en`,
          { signal, timeout: 8000 },
        );
        const features = (data && data.features) || [];
        for (const f of features) {
          const p = f.properties || {};
          const coords = f.geometry && f.geometry.coordinates;
          if (!coords || coords.length < 2) continue;
          const name = p.name || p.city || "";
          const admin = p.state || p.city || "";
          const country = p.country || "";
          if (!name) continue;
          results.push({
            name,
            meta: [admin !== name ? admin : "", country].filter(Boolean).join(", "),
            label: [name, admin !== name ? admin : "", country].filter(Boolean).join(", "),
            lat: Number(coords[1]),
            lon: Number(coords[0]),
            timezone: null,
          });
        }
      } catch (err) {
        if (err && err.name === "AbortError") throw err;
      }
    }

    const seen = new Set();
    return results.filter((r) => {
      const key = `${r.lat.toFixed(2)},${r.lon.toFixed(2)}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).slice(0, 6);
  }

  async function reverseGeocode(lat, lon) {
    const fallback = `${Number(lat).toFixed(2)}, ${Number(lon).toFixed(2)}`;
    try {
      const data = await fetchJson(
        `https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=${encodeURIComponent(lat)}&longitude=${encodeURIComponent(lon)}&localityLanguage=en`,
        { timeout: 8000 },
      );
      return (
        data.city ||
        data.locality ||
        data.principalSubdivision ||
        data.countryName ||
        fallback
      );
    } catch (err) {
      return fallback;
    }
  }

  function shortPlace(destination) {
    return String(destination || "").split(",")[0].trim();
  }

  // ===== TOAST =====
  function toast(message) {
    const el = $("#toast");
    if (!el) return;
    el.textContent = message;
    el.classList.add("is-visible");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove("is-visible"), 2600);
  }

  function updateStorageInfo() {
    const el = $("#storageInfo");
    if (!el) return;
    const total = state.vacations.length;
    const upcoming = getUpcoming().length;
    const noun = total === 1 ? "trip" : "trips";
    const status = storageAvailable ? "saved in this browser" : "memory only";
    el.textContent = `${total} ${noun}, ${upcoming} upcoming, ${status}`;
  }

  // ===== RENDER: SHARED PIECES =====
  function progressBlockHtml(v, percent, variant) {
    const label = progressLabel(v, percent);
    const caption = progressCaption(v, percent);
    return `<div class="progress-block ${variant === "card" ? "card-progress" : ""}">
      <div class="progress-top">
        <strong data-progress-label="${v.id}">${escapeHtml(label)}</strong>
        <span><span data-progress-percent="${v.id}">${percent}</span>%</span>
      </div>
      <div class="progress-track" role="progressbar" aria-label="Countdown progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${percent}">
        <div class="progress-fill" data-progress-fill="${v.id}" style="transform:scaleX(${percent / 100})"></div>
      </div>
      ${variant === "hero" ? `<p class="progress-caption" data-progress-caption="${v.id}">${escapeHtml(caption)}</p>` : ""}
    </div>`;
  }

  function countdownUnitsHtml(v, t) {
    return [
      ["days", "Days"],
      ["hours", "Hours"],
      ["minutes", "Minutes"],
      ["seconds", "Seconds"],
    ]
      .map(
        ([unit, label]) => `<div class="unit">
          <div class="unit-value" data-trip-countdown="${v.id}" data-unit="${unit}">${pad(t[unit])}</div>
          <div class="unit-label">${label}</div>
        </div>`,
      )
      .join("");
  }

  function isTripPast(v) {
    return v.archived || v.date < localISODate();
  }

  function heroTripHtml(v, detailMode) {
    const t = timeRemaining(v);
    const p = progressPercent(v);
    const dateLong = formatDateLong(v.date);
    const clock = getLocalTimeInfo(v.timezone);
    const past = isTripPast(v);
    const chips = [
      past
        ? `<span class="chip">${icon("i-check")}<span>Trip complete</span></span>`
        : `<span class="chip">${icon("i-clock")}<span><strong>${t.days}</strong> ${t.days === 1 ? "day" : "days"} to go</span></span>`,
      distanceChipHtml(v),
      `<span class="chip" title="Destination coordinates">${icon("i-pin")}<span>${v.lat.toFixed(4)}, ${v.lon.toFixed(4)}</span></span>`,
    ].join("");

    const actions = detailMode
      ? `<button class="btn btn-hero" type="button" data-action="go-home">${icon("i-arrow-left")}<span>All trips</span></button>
         <button class="btn btn-on-dark" type="button" data-action="edit-trip" data-id="${v.id}">${icon("i-edit")}<span>Edit trip</span></button>
         <button class="icon-btn" type="button" data-action="share-trip" data-id="${v.id}" aria-label="Share countdown">${icon("i-share")}</button>`
      : `<button class="btn btn-hero" type="button" data-action="open-trip" data-id="${v.id}">${icon("i-arrow-right")}<span>Open trip</span></button>
         <button class="btn btn-on-dark" type="button" data-action="edit-trip" data-id="${v.id}">${icon("i-edit")}<span>Edit</span></button>
         <button class="icon-btn" type="button" data-action="share-trip" data-id="${v.id}" aria-label="Share countdown">${icon("i-share")}</button>`;

    return `<div class="hero-copy">
      <p class="hero-kicker">${detailMode ? "Trip details" : "Next departure"}</p>
      <h1 class="hero-title" id="heroTitle">${escapeHtml(v.destination)}</h1>
      <p class="hero-date">${icon("i-calendar")}<strong>${escapeHtml(dateLong)}</strong><span>·</span><span>${escapeHtml(timeZoneLabel(v.timezone))} time <span data-local-clock="${v.id}">${clock.time}</span></span></p>
      <div class="hero-chips">${chips}</div>
      <div class="countdown" aria-label="Countdown to ${escapeHtml(dateLong)}">${countdownUnitsHtml(v, t)}</div>
      ${progressBlockHtml(v, p, "hero")}
      ${v.notes ? `<blockquote class="hero-notes">${escapeHtml(v.notes)}</blockquote>` : ""}
      <div class="hero-actions">${actions}</div>
    </div>
    <aside class="hero-aside" aria-label="Destination weather">
      <div class="postcard" id="heroPostcard" data-trip-id="${v.id}">${renderPostcardLoading(v)}</div>
      <div class="home-card" id="heroHomeCard"></div>
    </aside>`;
  }

  function emptyHeroHtml() {
    const chips = Object.keys(QUICK_CITIES)
      .map(
        (name) =>
          `<button class="quick-chip" type="button" data-action="quick-dest" data-city="${escapeHtml(name)}">${escapeHtml(name)}</button>`,
      )
      .join("");
    return `<div class="hero-empty">
      <p class="hero-kicker">No trips on the calendar</p>
      <h1 class="hero-title" id="heroTitle">Where to next?</h1>
      <p class="hero-empty-copy">Add a destination and a date. We count down the days, watch the weather at your destination and show how far you are from home.</p>
      <div class="hero-empty-actions">
        <button class="btn btn-pill" type="button" data-action="add-trip">${icon("i-plus")}<span>Plan your first trip</span></button>
      </div>
      <div class="quick-starts">
        <span class="quick-label">Quick starts</span>
        <div class="quick-chips">${chips}</div>
      </div>
    </div>`;
  }

  function renderPostcardLoading(v) {
    const clock = getLocalTimeInfo(v.timezone);
    return `<div class="postcard-head">
      <div>
        <div class="postcard-label">Local weather</div>
        <div class="postcard-place">${escapeHtml(shortPlace(v.destination))}</div>
      </div>
      <div class="postcard-clock">${icon("i-clock")}<span data-local-clock="${v.id}">${clock.time}</span></div>
    </div>
    <div class="weather-loading"><span class="spinner"></span><span>Loading weather</span></div>`;
  }

  function renderPostcardInner(v, bundle) {
    const tz = bundle.timezone || v.timezone;
    const clock = getLocalTimeInfo(tz);
    const cur = bundle.current;
    const daily = bundle.daily;
    const past = isTripPast(v);

    const head = `<div class="postcard-head">
      <div>
        <div class="postcard-label">Local weather</div>
        <div class="postcard-place">${escapeHtml(shortPlace(v.destination))}</div>
      </div>
      <div class="postcard-clock">${icon("i-clock")}<span data-local-clock="${v.id}">${clock.time}</span></div>
    </div>`;

    let nowHtml;
    if (cur && Number.isFinite(Number(cur.temperature_2m))) {
      const info = weatherInfo(cur.weather_code, cur.is_day !== 0);
      const sub = [];
      if (Number.isFinite(Number(cur.apparent_temperature))) {
        sub.push(`<span>${icon("i-info")}Feels ${Math.round(cur.apparent_temperature)}°C</span>`);
      }
      if (Number.isFinite(Number(cur.wind_speed_10m))) {
        sub.push(`<span>${icon("i-wind")}${Math.round(cur.wind_speed_10m)} km/h</span>`);
      }
      if (Number.isFinite(Number(cur.relative_humidity_2m))) {
        sub.push(`<span>${icon("i-droplet")}${Math.round(cur.relative_humidity_2m)}%</span>`);
      }
      nowHtml = `<div class="weather-now">
        <div class="weather-icon">${icon(info.icon)}</div>
        <div>
          <div class="weather-temp">${Math.round(cur.temperature_2m)}<sup>°C</sup></div>
          <div class="weather-desc">${escapeHtml(info.label)}</div>
          <div class="weather-sub">${sub.join("")}</div>
        </div>
      </div>`;
    } else {
      nowHtml = `<div class="weather-empty">${icon("w-cloud")}<span>Current weather is not available.</span></div>`;
    }

    let tripHtml = "";
    if (daily && Array.isArray(daily.time)) {
      const idx = daily.time.indexOf(v.date);
      if (idx >= 0) {
        const info = weatherInfo(daily.weather_code[idx], true);
        const hi = Math.round(daily.temperature_2m_max[idx]);
        const lo = Math.round(daily.temperature_2m_min[idx]);
        const precip =
          daily.precipitation_probability_max &&
          daily.precipitation_probability_max[idx] != null
            ? Math.round(daily.precipitation_probability_max[idx])
            : null;
        tripHtml = `<div class="postcard-row">
          <div class="postcard-row-main">
            <div class="weather-icon weather-icon-sm">${icon(info.icon)}</div>
            <div>
              <div class="postcard-row-title">On ${escapeHtml(formatDateShort(v.date))}</div>
              <div class="postcard-row-value">${escapeHtml(info.label)}</div>
              <div class="postcard-row-meta">${precip != null ? `${precip}% chance of precipitation` : "Forecast for trip day"}</div>
            </div>
          </div>
          <div class="postcard-row-temp">${hi}° / ${lo}°</div>
        </div>`;
      } else {
        tripHtml = `<div class="postcard-row">
          <div class="postcard-row-main">
            <div class="weather-icon weather-icon-sm">${icon(past ? "i-check" : "i-calendar")}</div>
            <div>
              <div class="postcard-row-title">On ${escapeHtml(formatDateShort(v.date))}</div>
              <div class="postcard-row-value">${past ? "Trip day has passed" : "Forecast opens 16 days out"}</div>
              <div class="postcard-row-meta">${past ? "The trip is in your memories" : "Live day forecast appears closer to departure"}</div>
            </div>
          </div>
        </div>`;
      }
    }

    let strip = "";
    if (daily && Array.isArray(daily.time) && daily.time.length) {
      strip = `<div class="forecast-strip">${daily.time
        .slice(0, 5)
        .map((date, i) => {
          const info = weatherInfo(daily.weather_code[i], true);
          const hi = Math.round(daily.temperature_2m_max[i]);
          const lo = Math.round(daily.temperature_2m_min[i]);
          return `<div class="forecast-day">
            <span class="forecast-day-name">${i === 0 ? "Today" : escapeHtml(weekdayShort(date))}</span>
            ${icon(info.icon)}
            <span class="forecast-day-temps"><strong>${hi}°</strong> ${lo}°</span>
          </div>`;
        })
        .join("")}</div>`;
    }

    return head + nowHtml + tripHtml + strip;
  }

  async function hydrateHeroWeather(v) {
    const el = $("#heroPostcard");
    if (!el) return;
    el.dataset.tripId = v.id;
    try {
      const bundle = await fetchWeatherBundle(v.lat, v.lon);
      if (!el.isConnected || el.dataset.tripId !== v.id) return;
      if (!v.timezone && bundle.timezone) {
        v.timezone = bundle.timezone;
        saveState();
        applyHeroSky(v);
      }
      el.innerHTML = renderPostcardInner(v, bundle);
    } catch (err) {
      if (!el.isConnected || el.dataset.tripId !== v.id) return;
      el.innerHTML = `<div class="postcard-head">
        <div>
          <div class="postcard-label">Local weather</div>
          <div class="postcard-place">${escapeHtml(shortPlace(v.destination))}</div>
        </div>
      </div>
      <div class="weather-empty">${icon("w-cloud")}<span>Weather is not loading right now.</span></div>
      <button class="btn btn-on-dark" type="button" data-action="retry-hero-weather">${icon("i-refresh")}<span>Try again</span></button>`;
    }
  }

  // ===== RENDER: CARDS AND GRIDS =====
  function renderTripCard(v, archived) {
    const t = archived ? { days: 0, hours: 0, minutes: 0, seconds: 0 } : timeRemaining(v);
    const p = progressPercent(v);
    const past = isTripPast(v);
    const actions = archived
      ? `<button class="card-icon-btn" type="button" data-action="archive-trip" data-id="${v.id}" aria-label="Restore trip" title="Restore">${icon("i-refresh")}</button>
         <button class="card-icon-btn is-danger" type="button" data-action="delete-trip" data-id="${v.id}" aria-label="Delete trip" title="Delete">${icon("i-trash")}</button>`
      : `<button class="card-icon-btn" type="button" data-action="edit-trip" data-id="${v.id}" aria-label="Edit trip" title="Edit">${icon("i-edit")}</button>
         <button class="card-icon-btn" type="button" data-action="archive-trip" data-id="${v.id}" aria-label="Mark trip as done" title="Mark done">${icon("i-check")}</button>
         <button class="card-icon-btn is-danger" type="button" data-action="delete-trip" data-id="${v.id}" aria-label="Delete trip" title="Delete">${icon("i-trash")}</button>`;

    const meta = [];
    if (archived) {
      meta.push(`<span class="meta-pill">${icon("i-check")}<span>Trip complete</span></span>`);
    } else {
      meta.push(
        `<span class="meta-pill">${icon("i-clock")}<span><span data-local-clock="${v.id}">${getLocalTimeInfo(v.timezone).time}</span> local</span></span>`,
      );
      const dist = distancePillHtml(v);
      if (dist) meta.push(dist);
      meta.push(
        `<span class="meta-pill" data-card-weather="${v.id}">${icon("w-cloud")}<span>Loading weather</span></span>`,
      );
    }

    const sub = archived
      ? "In your memories"
      : `Starts at midnight, ${escapeHtml(timeZoneLabel(v.timezone))} time`;

    const units = [
      ["days", "Days"],
      ["hours", "Hours"],
      ["minutes", "Minutes"],
      ["seconds", "Seconds"],
    ];
    const countdown = units
      .map(
        ([unit, label]) => `<div class="card-count-unit">
          <div class="card-count-value"${
            archived ? "" : ` data-trip-countdown="${v.id}" data-unit="${unit}"`
          }>${archived ? "00" : pad(t[unit])}</div>
          <div class="card-count-label">${label}</div>
        </div>`,
      )
      .join("");

    return `<article class="trip-card ${past ? "is-past" : ""}" data-trip-card="${v.id}">
      <div class="trip-card-head">
        <span class="trip-card-date">${icon("i-calendar")}<span>${escapeHtml(formatDateCompact(v.date))}</span></span>
        <div class="card-actions">${actions}</div>
      </div>
      <h3 class="trip-card-title">${escapeHtml(v.destination)}</h3>
      <p class="trip-card-sub">${sub}</p>
      <div class="card-countdown">${countdown}</div>
      ${progressBlockHtml(v, p, "card")}
      <div class="card-meta">${meta.join("")}</div>
      <button class="card-open" type="button" data-action="open-trip" data-id="${v.id}"><span>View trip</span>${icon("i-arrow-right")}</button>
    </article>`;
  }

  async function hydrateCardWeather(el, v) {
    try {
      const bundle = await fetchWeatherBundle(v.lat, v.lon);
      if (!v.timezone && bundle.timezone) {
        v.timezone = bundle.timezone;
        saveState();
      }
      const cur = bundle.current;
      if (!cur || !Number.isFinite(Number(cur.temperature_2m))) {
        throw new Error("No current weather");
      }
      if (!el.isConnected) return;
      const info = weatherInfo(cur.weather_code, cur.is_day !== 0);
      el.innerHTML = `${icon(info.icon)}<span>${Math.round(cur.temperature_2m)}°C, ${escapeHtml(info.label)}</span>`;
    } catch (err) {
      if (el.isConnected) {
        el.innerHTML = `${icon("w-cloud")}<span>Weather unavailable</span>`;
      }
    }
  }

  function renderGrid() {
    const upcoming = getUpcoming();
    const grid = $("#vacationGrid");
    const count = $("#countInfo");
    if (!grid) return;
    if (count) {
      count.textContent = upcoming.length
        ? `${upcoming.length} ${upcoming.length === 1 ? "trip" : "trips"}`
        : "";
    }
    if (!upcoming.length) {
      grid.innerHTML = `<div class="empty-list">No trips queued yet. Add one to start a countdown.</div>`;
      return;
    }
    grid.innerHTML = upcoming.map((v) => renderTripCard(v, false)).join("");
    $$("[data-card-weather]", grid).forEach((el) => {
      const v = getVacation(el.dataset.cardWeather);
      if (v) hydrateCardWeather(el, v);
    });
  }

  function renderMemories() {
    const past = getPast();
    const section = $("#memories");
    const grid = $("#archivedGrid");
    const pastCount = $("#pastCount");
    if (!section || !grid) return;
    if (!past.length) {
      section.hidden = true;
      grid.innerHTML = "";
      if (pastCount) pastCount.textContent = "";
      return;
    }
    section.hidden = false;
    if (pastCount) {
      pastCount.textContent = `${past.length} ${past.length === 1 ? "trip" : "trips"}`;
    }
    grid.innerHTML = past.map((v) => renderTripCard(v, true)).join("");
  }

  // ===== RENDER: HOME LOCATION =====
  function updateHeroHomeCard() {
    const el = $("#heroHomeCard");
    if (!el) return;
    const loc = getSavedLocation();
    if (!loc) {
      el.innerHTML = `<div class="home-card-main">
        <div class="home-card-icon">${icon("i-home")}</div>
        <div>
          <div class="home-card-title">Home base</div>
          <div class="home-card-meta">Location not set</div>
        </div>
      </div>
      <button class="icon-btn" type="button" data-action="refresh-location" aria-label="Use my location">${icon("i-pin")}</button>`;
      return;
    }
    let meta = "Saved location";
    if (homeWeatherLoading) {
      meta = "Updating weather...";
    } else if (homeData && homeData.current) {
      const info = weatherInfo(homeData.current.weather_code, homeData.current.is_day !== 0);
      meta = `${Math.round(homeData.current.temperature_2m)}°C, ${info.label}`;
    } else if (homeWeatherError) {
      meta = "Weather unavailable";
    }
    el.innerHTML = `<div class="home-card-main">
      <div class="home-card-icon">${icon("i-home")}</div>
      <div>
        <div class="home-card-title">${escapeHtml(loc.district || "Home base")}</div>
        <div class="home-card-meta">${escapeHtml(meta)}</div>
      </div>
    </div>
    <button class="icon-btn" type="button" data-action="refresh-location" aria-label="Refresh home location">${icon("i-refresh")}</button>`;
  }

  function renderHomePanel() {
    const panel = $("#homeWeather");
    if (!panel) return;
    const btnLabel = $("#locationBtnLabel");
    const statusEl = $("#locationStatus");
    const lead = $("#homeLead");
    const loc = getSavedLocation();

    if (btnLabel) {
      btnLabel.textContent = locationBusy
        ? "Locating..."
        : loc
          ? "Update location"
          : "Use my location";
    }
    if (statusEl) {
      statusEl.textContent = locationBusy
        ? "Finding your location..."
        : locError
          ? locError
          : loc
            ? loc.district
              ? `Saved near ${loc.district}`
              : "Location saved"
            : "";
    }
    if (lead) {
      lead.textContent = loc
        ? "Distance to each trip and local weather come from this saved location. Update it any time."
        : "Share your location once to see how far each trip is from home and get live weather where you are.";
    }

    if (!loc) {
      panel.innerHTML = `<div class="home-weather-main">
        <div class="weather-icon">${icon("i-home")}</div>
        <div>
          <div class="home-weather-temp">Off</div>
          <div class="home-weather-place">Location is not set</div>
        </div>
      </div>
      <p class="home-weather-note">Distance and home weather appear after you allow location access in your browser.</p>`;
      return;
    }

    if (homeData && homeData.current) {
      const cur = homeData.current;
      const info = weatherInfo(cur.weather_code, cur.is_day !== 0);
      const bits = [];
      if (Number.isFinite(Number(cur.apparent_temperature))) {
        bits.push(`Feels ${Math.round(cur.apparent_temperature)}°C`);
      }
      if (Number.isFinite(Number(cur.wind_speed_10m))) {
        bits.push(`${Math.round(cur.wind_speed_10m)} km/h wind`);
      }
      panel.innerHTML = `<div class="home-weather-main">
        <div class="weather-icon">${icon(info.icon)}</div>
        <div>
          <div class="home-weather-temp">${Math.round(cur.temperature_2m)}<span style="font-size:0.55em">°C</span></div>
          <div class="home-weather-place">${escapeHtml(loc.district || "Home base")} · ${escapeHtml(info.label)}</div>
        </div>
      </div>
      <p class="home-weather-note">${bits.length ? escapeHtml(bits.join(" · ")) : "Live weather at your saved home location."}</p>`;
      return;
    }

    if (homeWeatherError && !homeWeatherLoading) {
      panel.innerHTML = `<div class="home-weather-main">
        <div class="weather-icon">${icon("w-cloud")}</div>
        <div>
          <div class="home-weather-temp" style="font-size:22px">Weather off</div>
          <div class="home-weather-place">${escapeHtml(homeWeatherError)}</div>
        </div>
      </div>`;
      return;
    }

    panel.innerHTML = `<div class="home-weather-main">
      <span class="spinner"></span>
      <div><div class="home-weather-place">Loading weather at ${escapeHtml(loc.district || "home")}...</div></div>
    </div>`;
    if (!homeWeatherLoading) loadHomeWeather();
  }

  async function loadHomeWeather(force = false) {
    const loc = getSavedLocation();
    if (!loc || homeWeatherLoading) return;
    if (
      !force &&
      homeData &&
      homeData.lat === loc.lat &&
      homeData.lon === loc.lon
    ) {
      return;
    }
    homeWeatherLoading = true;
    homeWeatherError = "";
    renderHomePanel();
    updateHeroHomeCard();
    try {
      const bundle = await fetchWeatherBundle(loc.lat, loc.lon);
      if (!bundle.current) throw new Error("No current weather");
      homeData = {
        lat: loc.lat,
        lon: loc.lon,
        current: bundle.current,
        timezone: bundle.timezone,
      };
    } catch (err) {
      homeData = null;
      homeWeatherError = "Home weather did not load. Try again in a moment.";
    }
    homeWeatherLoading = false;
    renderHomePanel();
    updateHeroHomeCard();
  }

  // ===== RENDER: DETAILS =====
  function renderDetailWeatherInner(v, bundle) {
    const cur = bundle.current;
    const daily = bundle.daily;
    const place = escapeHtml(shortPlace(v.destination));
    let tiles = "";

    if (cur && Number.isFinite(Number(cur.temperature_2m))) {
      const info = weatherInfo(cur.weather_code, cur.is_day !== 0);
      const bits = [];
      if (Number.isFinite(Number(cur.apparent_temperature))) {
        bits.push(`Feels ${Math.round(cur.apparent_temperature)}°C`);
      }
      if (Number.isFinite(Number(cur.wind_speed_10m))) {
        bits.push(`${Math.round(cur.wind_speed_10m)} km/h wind`);
      }
      tiles += `<div class="detail-weather-tile">
        <div class="weather-icon">${icon(info.icon)}</div>
        <div>
          <div class="detail-weather-label">Now in ${place}</div>
          <div class="detail-weather-value">${Math.round(cur.temperature_2m)}°C</div>
          <div class="detail-weather-desc">${escapeHtml(info.label)}${bits.length ? ` · ${escapeHtml(bits.join(" · "))}` : ""}</div>
        </div>
      </div>`;
    }

    if (daily && Array.isArray(daily.time)) {
      const idx = daily.time.indexOf(v.date);
      if (idx >= 0) {
        const info = weatherInfo(daily.weather_code[idx], true);
        const hi = Math.round(daily.temperature_2m_max[idx]);
        const lo = Math.round(daily.temperature_2m_min[idx]);
        const precip =
          daily.precipitation_probability_max &&
          daily.precipitation_probability_max[idx] != null
            ? Math.round(daily.precipitation_probability_max[idx])
            : null;
        tiles += `<div class="detail-weather-tile">
          <div class="weather-icon">${icon(info.icon)}</div>
          <div>
            <div class="detail-weather-label">On ${escapeHtml(formatDateShort(v.date))}</div>
            <div class="detail-weather-value">${hi}° / ${lo}°</div>
            <div class="detail-weather-desc">${escapeHtml(info.label)}${precip != null ? ` · ${precip}% precipitation` : ""}</div>
          </div>
        </div>`;
      } else {
        const past = v.date < localISODate();
        tiles += `<div class="detail-weather-tile">
          <div class="weather-icon">${icon(past ? "i-check" : "i-calendar")}</div>
          <div>
            <div class="detail-weather-label">On ${escapeHtml(formatDateShort(v.date))}</div>
            <div class="detail-weather-value" style="font-size:17px">${past ? "Trip day has passed" : "Forecast opens 16 days out"}</div>
            <div class="detail-weather-desc">${past ? "The trip is in your memories" : "Live day forecast appears closer to departure"}</div>
          </div>
        </div>`;
      }
    }

    let forecast = "";
    if (daily && Array.isArray(daily.time) && daily.time.length) {
      forecast = `<h3 class="detail-card-title" style="margin-top:26px">Next 7 days</h3>
        <div class="forecast-grid">${daily.time
          .slice(0, 7)
          .map((date, i) => {
            const info = weatherInfo(daily.weather_code[i], true);
            const hi = Math.round(daily.temperature_2m_max[i]);
            const lo = Math.round(daily.temperature_2m_min[i]);
            return `<div class="forecast-card">
              <span class="forecast-card-day">${i === 0 ? "Today" : escapeHtml(weekdayShort(date))}</span>
              ${icon(info.icon)}
              <span class="forecast-card-temp">${hi}° <span>${lo}°</span></span>
              <span class="forecast-card-desc">${escapeHtml(info.label)}</span>
            </div>`;
          })
          .join("")}</div>`;
    }

    if (!tiles && !forecast) {
      return `<div class="weather-empty" style="color:var(--text-mute)">${icon("w-cloud")}<span>No forecast data for this place right now.</span></div>`;
    }
    return `<div class="detail-weather-grid">${tiles}</div>${forecast}`;
  }

  async function hydrateDetailWeather(v) {
    const el = $("#detailWeather");
    if (!el) return;
    el.innerHTML = `<div class="weather-loading" style="color:var(--text-mute)"><span class="spinner"></span><span>Loading forecast</span></div>`;
    try {
      const bundle = await fetchWeatherBundle(v.lat, v.lon);
      if (!el.isConnected) return;
      el.innerHTML = renderDetailWeatherInner(v, bundle);
    } catch (err) {
      if (!el.isConnected) return;
      el.innerHTML = `<div class="weather-empty" style="color:var(--text-mute)">${icon("w-cloud")}<span>Weather did not load right now.</span></div>
        <button class="btn btn-ghost" type="button" data-action="retry-detail-weather" data-id="${v.id}">${icon("i-refresh")}<span>Try again</span></button>`;
    }
  }

  function renderDetailsBody() {
    const v = getVacation(view.id);
    const container = $("#detailsView");
    if (!container) return;
    if (!v) {
      container.innerHTML = "";
      return;
    }
    const past = isTripPast(v);
    const loc = getSavedLocation();
    let distanceFact = "Location not set";
    if (loc) {
      const km = haversine(loc.lat, loc.lon, v.lat, v.lon);
      distanceFact = `<span data-km="${km}">${formatDistance(km)}</span> from home`;
    }

    container.innerHTML = `<section class="detail-section">
      <div class="detail-grid">
        <div class="detail-card detail-card-soft">
          <h2 class="detail-card-title">Notes</h2>
          ${
            v.notes
              ? `<p class="detail-notes">${escapeHtml(v.notes)}</p>`
              : `<p class="detail-notes-empty">No notes yet. Add packing ideas, bookings or places to eat.</p>`
          }
          <div class="detail-actions">
            <button class="btn btn-dark" type="button" data-action="edit-trip" data-id="${v.id}">${icon("i-edit")}<span>Edit trip</span></button>
            <button class="btn btn-ghost" type="button" data-action="share-trip" data-id="${v.id}">${icon("i-share")}<span>Share countdown</span></button>
            <button class="btn btn-ghost" type="button" data-action="archive-trip" data-id="${v.id}">${icon(v.archived ? "i-refresh" : "i-check")}<span>${v.archived ? "Restore trip" : "Mark as done"}</span></button>
            <button class="btn btn-ghost" type="button" data-action="delete-trip" data-id="${v.id}" style="color:var(--danger)">${icon("i-trash")}<span>Delete</span></button>
          </div>
        </div>
        <div class="detail-card">
          <h2 class="detail-card-title">Trip facts</h2>
          <div class="detail-facts">
            <div class="fact"><span class="fact-icon">${icon("i-calendar")}</span><div><div class="fact-label">Start date</div><div class="fact-value">${escapeHtml(formatDateLong(v.date))}</div></div></div>
            <div class="fact"><span class="fact-icon">${icon("i-clock")}</span><div><div class="fact-label">Local time</div><div class="fact-value"><span data-local-clock="${v.id}">${getLocalTimeInfo(v.timezone).time}</span>, ${escapeHtml(timeZoneLabel(v.timezone))}</div></div></div>
            <div class="fact"><span class="fact-icon">${icon("i-route")}</span><div><div class="fact-label">Distance</div><div class="fact-value">${distanceFact}</div></div></div>
            <div class="fact"><span class="fact-icon">${icon("i-pin")}</span><div><div class="fact-label">Coordinates</div><div class="fact-value">${v.lat.toFixed(4)}, ${v.lon.toFixed(4)}</div></div></div>
            <div class="fact"><span class="fact-icon">${icon("i-check")}</span><div><div class="fact-label">Status</div><div class="fact-value">${past ? "Trip complete" : "Counting down"}</div></div></div>
          </div>
          ${!loc ? `<div class="detail-actions"><button class="btn btn-ghost" type="button" data-action="refresh-location">${icon("i-pin")}<span>Use my location for distance</span></button></div>` : ""}
        </div>
      </div>
      <div class="detail-card" style="margin-top:20px">
        <h2 class="detail-card-title">Weather outlook</h2>
        <div id="detailWeather"></div>
      </div>
    </section>`;
    hydrateDetailWeather(v);
  }

  // ===== RENDER ROOT =====
  function renderHero() {
    const container = $("#heroContent");
    if (!container) return;
    const trip = getActiveTrip();
    applyHeroSky(trip);
    if (view.type === "detail" && trip) {
      container.innerHTML = heroTripHtml(trip, true);
      hydrateHeroWeather(trip);
      updateHeroHomeCard();
      return;
    }
    const upcoming = getUpcoming();
    if (!upcoming.length) {
      container.innerHTML = emptyHeroHtml();
      return;
    }
    const v = upcoming[0];
    container.innerHTML = heroTripHtml(v, false);
    hydrateHeroWeather(v);
    updateHeroHomeCard();
  }

  function render() {
    applyTheme();
    applyUnit();
    updateStorageInfo();

    if (view.type === "detail" && !getVacation(view.id)) {
      view = { type: "list", id: null };
    }

    const listView = $("#listView");
    const detailsView = $("#detailsView");
    const detail = view.type === "detail" ? getVacation(view.id) : null;

    if (detail) {
      if (listView) listView.hidden = true;
      if (detailsView) detailsView.hidden = false;
      renderHero();
      renderDetailsBody();
    } else {
      if (listView) listView.hidden = false;
      if (detailsView) {
        detailsView.hidden = true;
        detailsView.innerHTML = "";
      }
      renderHero();
      renderGrid();
      renderMemories();
      renderHomePanel();
    }

    if (
      getSavedLocation() &&
      !homeData &&
      !homeWeatherLoading &&
      !homeWeatherError
    ) {
      loadHomeWeather();
    }
    startTicker();
  }

  // ===== TICKER =====
  function bump(el) {
    if (
      window.matchMedia &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    ) {
      return;
    }
    el.classList.remove("bump");
    void el.offsetWidth;
    el.classList.add("bump");
  }

  function updateClock() {
    const remainingCache = new Map();
    $$("[data-trip-countdown]").forEach((el) => {
      const v = getVacation(el.dataset.tripCountdown);
      if (!v) return;
      let t = remainingCache.get(v.id);
      if (!t) {
        t = timeRemaining(v);
        remainingCache.set(v.id, t);
      }
      const unit = el.dataset.unit;
      const val = pad(t[unit]);
      if (el.textContent !== val) {
        el.textContent = val;
        bump(el);
      }
    });

    const progressCache = new Map();
    $$("[data-progress-fill]").forEach((el) => {
      const v = getVacation(el.dataset.progressFill);
      if (!v) return;
      let p = progressCache.get(v.id);
      if (p == null) {
        p = progressPercent(v);
        progressCache.set(v.id, p);
      }
      const scale = `scaleX(${p / 100})`;
      if (el.style.transform !== scale) el.style.transform = scale;
      const track = el.closest(".progress-track");
      if (track && track.getAttribute("aria-valuenow") !== String(p)) {
        track.setAttribute("aria-valuenow", String(p));
      }
    });

    progressCache.forEach((p, id) => {
      const v = getVacation(id);
      if (!v) return;
      $$(`[data-progress-percent="${id}"]`).forEach((el) => {
        const val = String(p);
        if (el.textContent !== val) el.textContent = val;
      });
      const label = progressLabel(v, p);
      $$(`[data-progress-label="${id}"]`).forEach((el) => {
        if (el.textContent !== label) el.textContent = label;
      });
      const caption = progressCaption(v, p);
      $$(`[data-progress-caption="${id}"]`).forEach((el) => {
        if (el.textContent !== caption) el.textContent = caption;
      });
    });

    $$("[data-local-clock]").forEach((el) => {
      const v = getVacation(el.dataset.localClock);
      if (!v) return;
      const time = getLocalTimeInfo(v.timezone).time;
      if (el.textContent !== time) el.textContent = time;
    });

    const active = getActiveTrip();
    if (active) applyHeroSky(active);
  }

  function startTicker() {
    if (countdownTimer) clearInterval(countdownTimer);
    updateClock();
    countdownTimer = setInterval(updateClock, 1000);
  }

  // ===== LOCATION =====
  let locationPromise = null;

  function requestLocation(force = false) {
    const saved = getSavedLocation();
    if (!force && saved) {
      userLocation = { lat: saved.lat, lon: saved.lon };
      userPlace = saved.district || "";
      return Promise.resolve({
        lat: saved.lat,
        lon: saved.lon,
        district: saved.district || "",
      });
    }
    if (locationBusy && locationPromise) return locationPromise;
    if (!navigator.geolocation) {
      locError = "This browser does not support location.";
      renderHomePanel();
      updateHeroHomeCard();
      return Promise.resolve(null);
    }

    locationBusy = true;
    locError = "";
    homeWeatherError = "";
    renderHomePanel();
    updateHeroHomeCard();

    locationPromise = new Promise((resolve) => {
      navigator.geolocation.getCurrentPosition(
        async (pos) => {
          const lat = Number(pos.coords.latitude.toFixed(5));
          const lon = Number(pos.coords.longitude.toFixed(5));
          const place = await reverseGeocode(lat, lon);
          userLocation = { lat, lon };
          userPlace = place;
          state.settings.currentLocation = {
            lat,
            lon,
            district: place,
            fetchedAt: new Date().toISOString(),
          };
          homeData = null;
          homeWeatherError = "";
          locationBusy = false;
          locationPromise = null;
          saveState();
          resolve({ lat, lon, district: place });
          render();
          loadHomeWeather(true);
        },
        (err) => {
          locationBusy = false;
          locationPromise = null;
          if (err && err.code === 1) {
            locError =
              "Location permission is blocked. Allow location for this site in your browser settings.";
          } else if (err && err.code === 2) {
            locError = "Your location is not available right now.";
          } else if (err && err.code === 3) {
            locError = "Location request timed out. Try again.";
          } else {
            locError = "Could not read your location.";
          }
          renderHomePanel();
          updateHeroHomeCard();
          resolve(null);
        },
        { enableHighAccuracy: false, timeout: 10000, maximumAge: 300000 },
      );
    });
    return locationPromise;
  }

  // ===== QUICK CITIES =====
  const QUICK_CITIES = {
    Paris: {
      destination: "Paris, France",
      lat: 48.8566,
      lon: 2.3522,
      timezone: "Europe/Paris",
    },
    Tokyo: {
      destination: "Tokyo, Japan",
      lat: 35.6762,
      lon: 139.6503,
      timezone: "Asia/Tokyo",
    },
    Lisbon: {
      destination: "Lisbon, Portugal",
      lat: 38.7223,
      lon: -9.1393,
      timezone: "Europe/Lisbon",
    },
    Bali: {
      destination: "Bali, Indonesia",
      lat: -8.4095,
      lon: 115.1889,
      timezone: "Asia/Makassar",
    },
    "New York": {
      destination: "New York, New York, United States",
      lat: 40.7128,
      lon: -74.006,
      timezone: "America/New_York",
    },
  };

  // ===== MODAL AND SCROLL LOCK =====
  const tripModal = $("#tripModal");
  const confirmModal = $("#confirmModal");
  const importFileInput = $("#importFile");
  const tripForm = $("#tripForm");
  const destInput = $("#destInput");
  const suggestionsBox = $("#suggestions");
  const destStatus = $("#destStatus");
  const comboSpinner = $("#comboSpinner");
  const selectedPlaceMeta = $("#selectedPlaceMeta");
  const formError = $("#formError");
  const dateInput = $("#dateInput");
  const notesInput = $("#notesInput");
  const tripIdInput = $("#tripId");
  const saveTripBtn = $("#saveTripBtn");
  const modalTitle = $("#modalTitle");

  function lockScroll() {
    document.body.style.overflow = "hidden";
  }

  function unlockScrollIfNeeded() {
    const anyOpen =
      (tripModal && !tripModal.hidden) || (confirmModal && !confirmModal.hidden);
    if (!anyOpen) document.body.style.overflow = "";
  }

  function openModal(vacation = null) {
    tripModalLastFocus = document.activeElement;
    selectedPlace = null;
    suggestions = [];
    activeSuggestion = -1;
    if (searchController) {
      searchController.abort();
      searchController = null;
    }
    clearTimeout(searchTimer);
    searchSeq++;
    tripForm.reset();
    formError.hidden = true;
    formError.textContent = "";
    destInput.setAttribute("aria-invalid", "false");
    dateInput.setAttribute("aria-invalid", "false");
    closeSuggestions();
    comboSpinner.hidden = true;
    selectedPlaceMeta.hidden = true;
    selectedPlaceMeta.innerHTML = "";
    modalTitle.textContent = vacation ? "Edit trip" : "Plan a trip";
    saveTripBtn.textContent = vacation ? "Save changes" : "Save trip";
    tripIdInput.value = vacation ? vacation.id : "";
    dateInput.min = vacation ? "" : localISODate();

    if (vacation) {
      selectedPlace = {
        destination: vacation.destination,
        lat: vacation.lat,
        lon: vacation.lon,
        timezone: vacation.timezone || null,
      };
      destInput.value = vacation.destination;
      dateInput.value = vacation.date;
      notesInput.value = vacation.notes || "";
      showSelectedPlace();
      setSuggestionsStatus("Edit the destination or keep it as is.");
    } else {
      setSuggestionsStatus("Type at least 2 letters, then pick a place.");
    }

    tripModal.hidden = false;
    lockScroll();
    setTimeout(() => destInput.focus(), 60);
  }

  function closeModal() {
    if (!tripModal || tripModal.hidden) return;
    tripModal.hidden = true;
    if (searchController) {
      searchController.abort();
      searchController = null;
    }
    clearTimeout(searchTimer);
    searchSeq++;
    closeSuggestions();
    unlockScrollIfNeeded();
    if (tripModalLastFocus && tripModalLastFocus.isConnected) {
      tripModalLastFocus.focus();
    }
  }

  function askConfirm({ title, message, okText, danger = true }) {
    return new Promise((resolve) => {
      confirmLastFocus = document.activeElement;
      $("#confirmTitle").textContent = title || "Are you sure?";
      $("#confirmMessage").textContent = message || "";
      const ok = $("#confirmOk");
      ok.textContent = okText || "Confirm";
      ok.className = `btn ${danger ? "btn-danger" : "btn-dark"}`;
      confirmModal.hidden = false;
      lockScroll();
      setTimeout(() => ok.focus(), 40);
      confirmResolver = resolve;
    });
  }

  function closeConfirm(result) {
    if (!confirmResolver) return;
    const resolve = confirmResolver;
    confirmResolver = null;
    confirmModal.hidden = true;
    unlockScrollIfNeeded();
    if (confirmLastFocus && confirmLastFocus.isConnected) {
      confirmLastFocus.focus();
    }
    resolve(result);
  }

  function showFormError(message, field) {
    formError.textContent = message;
    formError.hidden = false;
    if (field) {
      field.setAttribute("aria-invalid", "true");
      field.focus();
    }
  }

  // ===== AUTOCOMPLETE =====
  function setSuggestionsStatus(text, isError = false) {
    if (!destStatus) return;
    destStatus.textContent = text;
    destStatus.classList.toggle("is-error", Boolean(isError));
  }

  function showSelectedPlace() {
    if (!selectedPlace) {
      selectedPlaceMeta.hidden = true;
      selectedPlaceMeta.innerHTML = "";
      return;
    }
    const tz = selectedPlace.timezone
      ? ` · ${timeZoneLabel(selectedPlace.timezone)} time`
      : "";
    selectedPlaceMeta.hidden = false;
    selectedPlaceMeta.innerHTML = `${icon("i-check")}<span>${escapeHtml(selectedPlace.destination)}${escapeHtml(tz)}</span>`;
  }

  function closeSuggestions() {
    if (!suggestionsBox) return;
    suggestionsBox.hidden = true;
    destInput.setAttribute("aria-expanded", "false");
    destInput.removeAttribute("aria-activedescendant");
    activeSuggestion = -1;
  }

  function renderSuggestions(list) {
    suggestions = list;
    activeSuggestion = -1;
    destInput.removeAttribute("aria-activedescendant");
    if (!list.length) {
      suggestionsBox.innerHTML = `<div class="suggestion-note">No places found. Try a nearby city or check the spelling.</div>`;
      suggestionsBox.hidden = false;
      destInput.setAttribute("aria-expanded", "true");
      return;
    }
    suggestionsBox.innerHTML = list
      .map(
        (r, i) => `<button type="button" class="suggestion-item" role="option" id="sug-${i}" data-idx="${i}" aria-selected="false">
          <span class="suggestion-pin">${icon("i-pin")}</span>
          <span class="suggestion-text">
            <span class="suggestion-name">${escapeHtml(r.name)}</span>
            <span class="suggestion-meta">${escapeHtml(r.meta || r.label)}</span>
          </span>
        </button>`,
      )
      .join("");
    suggestionsBox.hidden = false;
    destInput.setAttribute("aria-expanded", "true");
  }

  function setActiveSuggestion(index) {
    const items = $$(".suggestion-item", suggestionsBox);
    if (!items.length) return;
    activeSuggestion = (index + items.length) % items.length;
    items.forEach((el, i) => {
      const active = i === activeSuggestion;
      el.classList.toggle("is-active", active);
      el.setAttribute("aria-selected", active ? "true" : "false");
      if (active) {
        destInput.setAttribute("aria-activedescendant", el.id);
        el.scrollIntoView({ block: "nearest" });
      }
    });
  }

  function chooseSuggestion(index) {
    const r = suggestions[index];
    if (!r) return;
    selectedPlace = {
      destination: r.label,
      lat: r.lat,
      lon: r.lon,
      timezone: r.timezone || null,
    };
    destInput.value = r.label;
    destInput.setAttribute("aria-invalid", "false");
    formError.hidden = true;
    showSelectedPlace();
    closeSuggestions();
    comboSpinner.hidden = true;
    setSuggestionsStatus("Place selected. Add your start date.");
    if (!dateInput.value) {
      setTimeout(() => dateInput.focus(), 30);
    } else {
      destInput.blur();
    }
  }

  async function performSearch(query) {
    const seq = ++searchSeq;
    if (searchController) searchController.abort();
    searchController = new AbortController();
    comboSpinner.hidden = false;
    setSuggestionsStatus("Searching places...");
    try {
      const results = await searchPlaces(query, searchController.signal);
      if (seq !== searchSeq) return;
      comboSpinner.hidden = true;
      renderSuggestions(results);
      if (results.length) {
        setSuggestionsStatus("Matches ready. Use arrow keys and Enter to pick one.");
      } else {
        setSuggestionsStatus("No matches found. Check the spelling or try a nearby city.", true);
      }
    } catch (err) {
      if (err && err.name === "AbortError") return;
      if (seq !== searchSeq) return;
      comboSpinner.hidden = true;
      renderSuggestions([]);
      setSuggestionsStatus("Place search is not available right now. Try again in a moment.", true);
    }
  }

  destInput.addEventListener("input", () => {
    const query = destInput.value.trim();
    if (selectedPlace && query !== selectedPlace.destination) {
      selectedPlace = null;
      showSelectedPlace();
    }
    formError.hidden = true;
    destInput.setAttribute("aria-invalid", "false");
    clearTimeout(searchTimer);
    if (searchController) {
      searchController.abort();
      searchController = null;
    }
    searchSeq++;
    comboSpinner.hidden = true;
    if (query.length < 2) {
      suggestions = [];
      closeSuggestions();
      setSuggestionsStatus("Type at least 2 letters, then pick a place.");
      return;
    }
    setSuggestionsStatus("Searching places...");
    comboSpinner.hidden = false;
    searchTimer = setTimeout(() => performSearch(query), 280);
  });

  destInput.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (suggestionsBox.hidden || !suggestions.length) return;
      setActiveSuggestion(activeSuggestion + 1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (suggestionsBox.hidden || !suggestions.length) return;
      setActiveSuggestion(activeSuggestion - 1);
    } else if (e.key === "Enter") {
      if (
        !suggestionsBox.hidden &&
        activeSuggestion >= 0 &&
        suggestions[activeSuggestion]
      ) {
        e.preventDefault();
        chooseSuggestion(activeSuggestion);
      }
    } else if (e.key === "Escape") {
      if (!suggestionsBox.hidden) {
        e.preventDefault();
        e.stopPropagation();
        closeSuggestions();
        setSuggestionsStatus("Type at least 2 letters, then pick a place.");
      }
    } else if (e.key === "Tab") {
      closeSuggestions();
    }
  });

  suggestionsBox.addEventListener("mousedown", (e) => e.preventDefault());
  suggestionsBox.addEventListener("click", (e) => {
    const btn = e.target.closest(".suggestion-item");
    if (!btn) return;
    chooseSuggestion(Number(btn.dataset.idx));
  });

  destInput.addEventListener("blur", () => {
    setTimeout(() => {
      if (!suggestionsBox.contains(document.activeElement)) closeSuggestions();
    }, 150);
  });

  document.addEventListener("mousedown", (e) => {
    if (!suggestionsBox || suggestionsBox.hidden) return;
    if (!e.target.closest(".combo") && !e.target.closest("#suggestions")) {
      closeSuggestions();
    }
  });

  // ===== TRIP FORM =====
  function quickStart(name) {
    const city = QUICK_CITIES[name];
    openModal();
    if (city) {
      selectedPlace = { ...city };
      destInput.value = city.destination;
      showSelectedPlace();
      setSuggestionsStatus("City filled in. Choose your start date.");
      setTimeout(() => dateInput.focus(), 100);
    } else {
      setTimeout(() => destInput.focus(), 100);
    }
  }

  tripForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    formError.hidden = true;
    formError.textContent = "";
    const id = tripIdInput.value;
    const destValue = destInput.value.trim();
    const date = dateInput.value;
    const notes = notesInput.value.trim();

    if (!destValue) {
      showFormError("Add a destination first.", destInput);
      return;
    }
    if (!date) {
      showFormError("Choose a start date.", dateInput);
      return;
    }
    if (!id && date < localISODate()) {
      showFormError("Pick today or a later date.", dateInput);
      return;
    }

    let place = selectedPlace;
    if (!place || place.destination !== destValue) {
      const original = saveTripBtn.textContent;
      saveTripBtn.disabled = true;
      saveTripBtn.textContent = "Finding place...";
      try {
        if (searchController) searchController.abort();
        searchController = new AbortController();
        const results = await searchPlaces(destValue, searchController.signal);
        if (results.length) {
          place = {
            destination: results[0].label,
            lat: results[0].lat,
            lon: results[0].lon,
            timezone: results[0].timezone || null,
          };
        }
      } catch (err) {
        // handled below
      }
      saveTripBtn.disabled = false;
      saveTripBtn.textContent = original;
      if (!place) {
        showFormError(
          "Pick a destination from the suggestion list so weather and distance work.",
          destInput,
        );
        return;
      }
    }

    if (id) {
      const existing = getVacation(id);
      if (!existing) {
        showFormError("That trip no longer exists.", destInput);
        return;
      }
      existing.destination = place.destination;
      existing.lat = place.lat;
      existing.lon = place.lon;
      existing.timezone = place.timezone || existing.timezone || null;
      existing.date = date;
      existing.notes = notes;
    } else {
      state.vacations.push({
        id: uuid(),
        destination: place.destination,
        lat: place.lat,
        lon: place.lon,
        timezone: place.timezone || null,
        date,
        notes,
        archived: false,
        createdAt: localISODate(),
        startAt: new Date().toISOString(),
        completedAt: null,
      });
    }
    saveState();
    closeModal();
    toast(id ? "Trip updated" : "Trip saved. Countdown started.");
    render();
    if (!getSavedLocation()) requestLocation(false);
  });

  // ===== ACTIONS =====
  function setView(next, pushHistory = true) {
    view = next;
    if (pushHistory) {
      if (next.type === "detail") {
        const hash = `#trip=${encodeURIComponent(next.id)}`;
        if (location.hash !== hash) {
          history.pushState(null, "", location.pathname + location.search + hash);
        }
      } else if (location.hash) {
        history.pushState(null, "", location.pathname + location.search);
      }
    }
    render();
  }

  function openTrip(id) {
    if (!getVacation(id)) return;
    setView({ type: "detail", id });
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function goList(scrollTop) {
    setView({ type: "list", id: null });
    if (scrollTop) window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function scrollToSection(id) {
    const el = document.getElementById(id);
    if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  async function archiveTrip(id) {
    const v = getVacation(id);
    if (!v) return;
    v.archived = !v.archived;
    if (v.archived) v.completedAt = new Date().toISOString();
    else delete v.completedAt;
    saveState();
    toast(v.archived ? "Moved to past trips" : "Trip restored");
    if (v.archived && view.type === "detail" && view.id === id) {
      setView({ type: "list", id: null });
      return;
    }
    render();
  }

  async function deleteTrip(id) {
    const v = getVacation(id);
    if (!v) return;
    const ok = await askConfirm({
      title: "Delete this trip?",
      message: `This removes ${v.destination} from this browser. It cannot be undone.`,
      okText: "Delete trip",
      danger: true,
    });
    if (!ok) return;
    state.vacations = state.vacations.filter((x) => x.id !== id);
    saveState();
    toast("Trip deleted");
    if (view.type === "detail" && view.id === id) {
      setView({ type: "list", id: null });
      return;
    }
    render();
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (err) {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      let ok = false;
      try {
        ok = document.execCommand("copy");
      } catch (e) {
        ok = false;
      }
      ta.remove();
      return ok;
    }
  }

  async function shareTrip(id) {
    const v = getVacation(id);
    if (!v) return;
    const t = timeRemaining(v);
    let text;
    if (isTripPast(v)) {
      text = `I went to ${shortPlace(v.destination)} on ${formatDateCompact(v.date)}.`;
    } else if (t.total <= 0) {
      text = `Today is the day: ${shortPlace(v.destination)}.`;
    } else if (t.days === 0) {
      text = `${t.hours} ${t.hours === 1 ? "hour" : "hours"} until ${shortPlace(v.destination)}.`;
    } else {
      text = `${t.days} ${t.days === 1 ? "day" : "days"} until ${shortPlace(v.destination)}.`;
    }
    if (navigator.share) {
      try {
        await navigator.share({ title: "When is my trip", text });
        return;
      } catch (err) {
        if (err && err.name === "AbortError") return;
      }
    }
    const ok = await copyText(text);
    toast(ok ? "Countdown copied to clipboard" : "Could not copy the countdown");
  }

  function exportTrips() {
    const blob = new Blob([JSON.stringify(state, null, 2)], {
      type: "application/json",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `when-is-my-trip-${localISODate()}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast("Backup downloaded");
  }

  function isValidImport(data) {
    return Boolean(
      data &&
        Array.isArray(data.vacations) &&
        data.vacations.every(
          (v) =>
            v &&
            typeof v.destination === "string" &&
            v.destination.trim() &&
            typeof v.date === "string" &&
            v.date &&
            Number.isFinite(Number(v.lat)) &&
            Number.isFinite(Number(v.lon)),
        ),
    );
  }

  async function handleImportFile(file) {
    if (!file) return;
    try {
      const text = await file.text();
      const data = JSON.parse(text);
      if (!isValidImport(data)) {
        toast("That backup file is not valid");
        return;
      }
      const ok = await askConfirm({
        title: "Replace your trips?",
        message:
          "Importing this backup replaces the trips saved in this browser.",
        okText: "Import backup",
        danger: false,
      });
      if (!ok) return;
      const settings = data.settings || {};
      let currentLocation = null;
      if (
        settings.currentLocation &&
        Number.isFinite(Number(settings.currentLocation.lat)) &&
        Number.isFinite(Number(settings.currentLocation.lon))
      ) {
        currentLocation = {
          lat: Number(settings.currentLocation.lat),
          lon: Number(settings.currentLocation.lon),
          district: settings.currentLocation.district
            ? String(settings.currentLocation.district)
            : "",
          fetchedAt:
            settings.currentLocation.fetchedAt || new Date().toISOString(),
        };
      }
      state = {
        vacations: data.vacations.map(normalizeVacation),
        settings: {
          theme:
            settings.theme === "light" || settings.theme === "dark"
              ? settings.theme
              : state.settings.theme,
          distanceUnit: settings.distanceUnit === "mi" ? "mi" : "km",
          currentLocation,
        },
      };
      homeData = null;
      homeWeatherError = "";
      userLocation = currentLocation
        ? { lat: currentLocation.lat, lon: currentLocation.lon }
        : null;
      userPlace = currentLocation ? currentLocation.district : "";
      saveState();
      if (view.type === "detail" && !getVacation(view.id)) {
        view = { type: "list", id: null };
        if (location.hash) {
          history.pushState(null, "", location.pathname + location.search);
        }
      }
      render();
      toast("Backup imported");
    } catch (err) {
      toast("Could not read that backup file");
    }
  }

  // ===== EVENT LISTENERS =====
  document.addEventListener("click", (e) => {
    const actionEl = e.target.closest("[data-action]");
    if (actionEl) {
      const action = actionEl.dataset.action;
      const id = actionEl.dataset.id;
      switch (action) {
        case "add-trip":
          e.preventDefault();
          openModal();
          break;
        case "close-modal":
          e.preventDefault();
          closeModal();
          break;
        case "toggle-theme":
          e.preventDefault();
          toggleTheme();
          break;
        case "toggle-unit":
          e.preventDefault();
          state.settings.distanceUnit =
            state.settings.distanceUnit === "km" ? "mi" : "km";
          applyUnit();
          saveState();
          refreshDistances();
          break;
        case "refresh-location":
          e.preventDefault();
          requestLocation(true).then((loc) => {
            if (loc) toast("Location updated");
            else toast(locError || "Location unavailable");
          });
          break;
        case "export":
          e.preventDefault();
          exportTrips();
          break;
        case "import":
          e.preventDefault();
          importFileInput.click();
          break;
        case "go-home":
          e.preventDefault();
          goList(true);
          break;
        case "nav-trips":
          e.preventDefault();
          goList(false);
          setTimeout(() => scrollToSection("trips"), 0);
          break;
        case "nav-memories":
          e.preventDefault();
          goList(false);
          setTimeout(() => {
            const sec = $("#memories");
            scrollToSection(sec && !sec.hidden ? "memories" : "trips");
          }, 0);
          break;
        case "nav-plan":
          e.preventDefault();
          goList(false);
          setTimeout(() => scrollToSection("plan"), 0);
          break;
        case "open-trip":
          e.preventDefault();
          openTrip(id);
          break;
        case "edit-trip": {
          e.preventDefault();
          const v = getVacation(id);
          if (v) openModal(v);
          break;
        }
        case "share-trip":
          e.preventDefault();
          shareTrip(id);
          break;
        case "archive-trip":
          e.preventDefault();
          archiveTrip(id);
          break;
        case "delete-trip":
          e.preventDefault();
          deleteTrip(id);
          break;
        case "quick-dest":
          e.preventDefault();
          quickStart(actionEl.dataset.city);
          break;
        case "retry-hero-weather": {
          e.preventDefault();
          const v = getActiveTrip();
          if (v) {
            const el = $("#heroPostcard");
            if (el) el.innerHTML = renderPostcardLoading(v);
            hydrateHeroWeather(v);
          }
          break;
        }
        case "retry-detail-weather": {
          e.preventDefault();
          const v = getVacation(id) || getActiveTrip();
          if (v) hydrateDetailWeather(v);
          break;
        }
      }
      return;
    }
    const card = e.target.closest("[data-trip-card]");
    if (card && !e.target.closest("button") && !e.target.closest("a")) {
      openTrip(card.dataset.tripCard);
    }
  });

  tripModal.addEventListener("click", (e) => {
    if (e.target === tripModal) closeModal();
  });
  confirmModal.addEventListener("click", (e) => {
    if (e.target === confirmModal) closeConfirm(false);
  });
  $("#confirmOk").addEventListener("click", () => closeConfirm(true));
  $("#confirmCancel").addEventListener("click", () => closeConfirm(false));

  importFileInput.addEventListener("change", (e) => {
    const file = e.target.files && e.target.files[0];
    handleImportFile(file);
    e.target.value = "";
  });

  document.addEventListener("keydown", (e) => {
    const openModals = $$(".modal-backdrop").filter((m) => !m.hidden);
    if (!openModals.length) return;
    const top = openModals[openModals.length - 1];
    if (e.key === "Escape") {
      e.preventDefault();
      if (top.id === "confirmModal") closeConfirm(false);
      else if (top.id === "tripModal") closeModal();
      return;
    }
    if (e.key === "Tab") {
      const focusables = $$(
        'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
        top,
      ).filter((el) => el.offsetParent !== null);
      if (!focusables.length) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (!top.contains(document.activeElement)) {
        e.preventDefault();
        first.focus();
        return;
      }
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
  });

  function syncFromHash() {
    const m = location.hash.match(/^#trip=(.+)$/);
    if (m) {
      const id = decodeURIComponent(m[1]);
      if (getVacation(id)) {
        view = { type: "detail", id };
        return;
      }
    }
    view = { type: "list", id: null };
  }

  window.addEventListener("popstate", () => {
    syncFromHash();
    render();
  });

  if (window.matchMedia) {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onThemeChange = () => {
      if (!state.settings.theme) applyTheme();
    };
    if (mq.addEventListener) mq.addEventListener("change", onThemeChange);
    else if (mq.addListener) mq.addListener(onThemeChange);
  }

  // ===== START =====
  migrateState();
  const savedLocation = getSavedLocation();
  if (savedLocation) {
    userLocation = { lat: savedLocation.lat, lon: savedLocation.lon };
    userPlace = savedLocation.district || "";
  }
  syncFromHash();
  render();
})();
