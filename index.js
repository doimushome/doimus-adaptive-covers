"use strict";

const fs = require("node:fs");
const path = require("node:path");

// doimus-adaptive-covers — local blinds and cover intelligence. Position is
// 0 closed / 100 open across the fleet. It shades when a room is hot or a hot
// forecast arrives in strong sun, opens for passive solar gain on a cold sunny
// day, closes at night, and optionally closes while nobody is home.

const STATUS_ID = "doimus-adaptive-covers";
const WEATHER_ID = "weather-core";
const FORECAST_ID = "weather-core-forecast-1";
const PEOPLE_ID = "people-at-home";
const DATA_FILE = "doimus-adaptive-covers.json";
// A cover takes a while to travel: position reports during that window are
// echoes of our own command, not a hand move, and must not re-command.
const COMMAND_GRACE_MS = 30 * 1000;

const STATUS_UI = {
  sections: [
    {
      rows: [
        { type: "value", key: "status_text", label: "Status" },
        { type: "value", key: "mode", label: "Mode" },
        { type: "value", key: "outdoor_temp", label: "Outside", unit: "°C" },
        { type: "value", key: "covers_count", label: "Covers" },
        { type: "value", key: "details", label: "Covers and weather", format: "long_text" },
      ],
    },
  ],
};

let state = null;
let clockOverride = null;

function nowMs() {
  return clockOverride ? clockOverride() : Date.now();
}

function log(level, message) {
  if (state && state.api && typeof state.api.log === "function") {
    state.api.log(level, `[Adaptive Covers] ${message}`);
  }
}

function notify(current, body) {
  if (!current || !current.cfg.notify) return;
  if (typeof current.api.notify !== "function") return;
  current.api.notify("Adaptive Covers", body, { deviceId: STATUS_ID });
}

function dataFile() {
  const dir = process.env.DOIMUS_DATA || path.join(process.env.HOME || ".", ".doimus");
  return path.join(dir, DATA_FILE);
}

function readEnabled() {
  try {
    const saved = JSON.parse(fs.readFileSync(dataFile(), "utf8"));
    return typeof saved.enabled === "boolean" ? saved.enabled : true;
  } catch {
    return true;
  }
}

function writeEnabled(enabled) {
  const file = dataFile();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ enabled }), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    log("warn", `could not persist the master switch: ${error.message}`);
  }
}

function num(value, fallback) {
  if (value === "" || value === null || value === undefined) return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n));
}

function round1(n) {
  return Math.round(n * 10) / 10;
}

function parseClock(text) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(text || "").trim());
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return null;
  return hour * 60 + minute;
}

function localMinutes(now, timezone) {
  try {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: timezone,
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).formatToParts(new Date(now));
    const hour = Number(parts.find((p) => p.type === "hour").value) % 24;
    return hour * 60 + Number(parts.find((p) => p.type === "minute").value);
  } catch {
    const d = new Date(now);
    return d.getHours() * 60 + d.getMinutes();
  }
}

function readConfig(raw) {
  const cfg = raw && typeof raw === "object" ? raw : {};
  const defaultTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const excluded = Array.isArray(cfg.excluded_devices) ? cfg.excluded_devices : [];
  return {
    shadeTemp: clamp(num(cfg.shade_temp_c, 24), 10, 40),
    hotForecast: clamp(num(cfg.hot_forecast_c, 27), 10, 50),
    shadePosition: clamp(Math.round(num(cfg.shade_position, 20)), 0, 100),
    minSunAltitude: clamp(num(cfg.min_sun_altitude, 25), 5, 80),
    coldOutside: clamp(num(cfg.cold_outside_c, 15), -20, 30),
    openPosition: clamp(Math.round(num(cfg.open_position, 100)), 0, 100),
    nightPosition: clamp(Math.round(num(cfg.night_position, 0)), 0, 100),
    nightStart: parseClock(cfg.night_start === undefined ? "21:00" : cfg.night_start),
    nightEnd: parseClock(cfg.night_end === undefined ? "07:00" : cfg.night_end),
    closeWhenAway: cfg.close_when_away === true,
    awayPosition: clamp(Math.round(num(cfg.away_position, 0)), 0, 100),
    deadband: clamp(Math.round(num(cfg.deadband_percent, 5)), 0, 30),
    overrideMs: clamp(num(cfg.override_minutes, 30), 0, 480) * 60000,
    notify: cfg.notify !== false,
    excluded: new Set(excluded.map((v) => String(v).trim()).filter(Boolean)),
    intervalMs: clamp(num(cfg.interval_seconds, 60), 15, 3600) * 1000,
    timezone: String(cfg.timezone || "").trim() || defaultTz,
  };
}

function noteMirror(current, device) {
  const id = device && (device.id || device.deviceId);
  if (!id || id === STATUS_ID) return null;
  let entry = current.mirror.get(id);
  if (!entry) {
    entry = { id, name: "", type: "", room: "", capabilities: [], state: {}, virtual: false };
    current.mirror.set(id, entry);
  }
  if (device.name !== undefined) entry.name = String(device.name);
  if (device.type !== undefined) entry.type = String(device.type);
  if (typeof device.room === "string") entry.room = device.room.trim();
  if (device.metadata && device.metadata.virtual !== undefined) entry.virtual = Boolean(device.metadata.virtual);
  if (Array.isArray(device.capabilities)) entry.capabilities = device.capabilities.slice();
  if (device.state && typeof device.state === "object") {
    for (const [key, value] of Object.entries(device.state)) {
      if (value !== null && value !== undefined) entry.state[key] = value;
    }
  }
  return entry;
}

function labelFor(entry) {
  return (entry && (entry.name || entry.id)) || "";
}

function isCover(entry) {
  return Boolean(entry) && !entry.virtual && entry.id !== STATUS_ID &&
    entry.type === "blind" && entry.capabilities.includes("position");
}

function peopleHome(current) {
  const direct = current.mirror.get(PEOPLE_ID);
  const candidates = direct ? [direct] : [...current.mirror.values()];
  for (const entry of candidates) {
    if (entry.id !== PEOPLE_ID && !entry.capabilities.includes("people_home")) continue;
    const value = num(entry.state.people_home, null);
    if (value !== null) return Math.round(value);
  }
  return null;
}

function roomTemperatures(current) {
  const byRoom = new Map();
  const all = [];
  for (const entry of current.mirror.values()) {
    if (!entry || entry.virtual || entry.id === STATUS_ID) continue;
    if (entry.type === "thermostat" || entry.type === "air_conditioner") continue;
    if (entry.type === "blind") continue;
    const t = num(entry.state.temperature, null);
    if (t === null) continue;
    all.push(t);
    if (!entry.room) continue;
    if (!byRoom.has(entry.room)) byRoom.set(entry.room, []);
    byRoom.get(entry.room).push(t);
  }
  const avg = (list) => (list.length ? list.reduce((a, b) => a + b, 0) / list.length : null);
  const byRoomAvg = new Map();
  for (const [room, list] of byRoom) byRoomAvg.set(room, avg(list));
  return { byRoom: byRoomAvg, global: avg(all) };
}

function inNightWindow(now, cfg) {
  if (cfg.nightStart === null || cfg.nightEnd === null) return false;
  const minutes = localMinutes(now, cfg.timezone);
  if (cfg.nightStart <= cfg.nightEnd) return minutes >= cfg.nightStart && minutes < cfg.nightEnd;
  return minutes >= cfg.nightStart || minutes < cfg.nightEnd;
}

function evaluate(current) {
  if (!current || current.stopped) return;
  const now = Number(current.now());
  const cfg = current.cfg;
  const weather = current.mirror.get(WEATHER_ID);
  const forecast = current.mirror.get(FORECAST_ID);
  const outdoor = weather ? num(weather.state.temperature, null) : null;
  const forecastHigh = forecast ? num(forecast.state.temperature_max, null) : null;
  const altitude = weather ? num(weather.state.sun_altitude, null) : null;
  const daylight = weather && typeof weather.state.is_daytime === "boolean"
    ? weather.state.is_daytime
    : altitude !== null ? altitude >= 0 : null;
  const night = daylight !== null ? !daylight : inNightWindow(now, cfg);
  const temps = roomTemperatures(current);
  const home = peopleHome(current);
  const covers = [...current.mirror.values()].filter(isCover);

  const statuses = [];
  let changedText = "";
  const codes = new Set();

  for (const cover of covers) {
    if (cfg.excluded.has(cover.id)) continue;
    const currentPosition = num(cover.state.position, null);
    const overrideUntil = current.overrides.get(cover.id) || 0;
    if (!current.enabled) {
      statuses.push({ cover, code: "paused", current: currentPosition, target: currentPosition, reason: "planning paused" });
      continue;
    }
    if (overrideUntil > now) {
      codes.add("manual");
      statuses.push({ cover, code: "manual", current: currentPosition, target: currentPosition, reason: "left alone after a hand change" });
      continue;
    }
    const roomTemp = cover.room ? temps.byRoom.get(cover.room) : null;
    const indoor = roomTemp !== null && roomTemp !== undefined ? roomTemp : temps.global;
    let target = cfg.openPosition;
    let code = "day";
    let reason = "daytime";

    if (cfg.closeWhenAway && home === 0) {
      target = cfg.awayPosition;
      code = "away";
      reason = "nobody is home";
    } else if (night) {
      target = cfg.nightPosition;
      code = "night";
      reason = "night";
    } else {
      const sunHighEnough = altitude === null || altitude >= cfg.minSunAltitude;
      const sunForWarmth = altitude === null || altitude >= 10;
      if (sunHighEnough && indoor !== null && indoor >= cfg.shadeTemp) {
        target = cfg.shadePosition;
        code = "shading";
        reason = `room ${round1(indoor)}°C — keep the heat out`;
      } else if (sunHighEnough && forecastHigh !== null && forecastHigh >= cfg.hotForecast) {
        target = cfg.shadePosition;
        code = "shading";
        reason = `forecast ${round1(forecastHigh)}°C — shade before the heat`;
      } else if (sunForWarmth && outdoor !== null && outdoor <= cfg.coldOutside) {
        target = cfg.openPosition;
        code = "solar_gain";
        reason = `cold outside ${round1(outdoor)}°C — let the sun in`;
      }
    }
    codes.add(code);
    if (currentPosition === null || Math.abs(currentPosition - target) > cfg.deadband) {
      const issued = current.lastIssued.get(cover.id);
      const inFlight = issued && issued.value === target && now >= issued.at &&
        now - issued.at < COMMAND_GRACE_MS;
      if (!inFlight) {
        current.api.setDeviceValue(cover.id, "position", target);
        cover.state.position = target;
        current.lastIssued.set(cover.id, { value: target, at: now });
        log("info", `${labelFor(cover)}: position ${target}% (${reason})`);
        if (!issued || issued.value !== target) {
          const movedText = `${labelFor(cover)} set to ${target}% — ${reason}`;
          if (!changedText) changedText = movedText;
          notify(current, movedText);
        }
      }
      statuses.push({ cover, code, current: currentPosition, target, reason, moved: true });
    } else {
      statuses.push({ cover, code, current: currentPosition, target, reason, moved: false });
    }
  }

  const active = statuses.filter((s) => s.code !== "paused");
  const mode = !current.enabled
    ? "paused"
    : !covers.length || active.length === 0
      ? "idle"
      : codes.size > 1
        ? "mixed"
        : [...codes][0] || "day";

  let statusText = "No blinds or covers found";
  if (!current.enabled) statusText = "Cover automation paused";
  else if (!covers.length) statusText = "No blinds or covers found";
  else if (changedText) statusText = changedText;
  else {
    const first = statuses[0];
    const holding = statuses.every((s) => s.target === s.current || Math.abs((s.current ?? 0) - s.target) <= cfg.deadband);
    if (holding) {
      const byCode = codes.size === 1 ? [...codes][0] : "mixed";
      if (byCode === "manual") {
        statusText = "Paused — cover changed by hand";
      } else {
        const label = { shading: "Shading", solar_gain: "Solar gain", night: "Night", away: "Away", day: "Daytime" }[byCode] || "Cover plan";
        statusText = `${label} — ${covers.length} cover${covers.length === 1 ? "" : "s"}`;
      }
    } else {
      statusText = `${labelFor(first.cover)} — ${first.reason}`;
    }
  }

  const lines = [];
  if (weather) {
    const bits = [];
    if (outdoor !== null) bits.push(`${round1(outdoor)}°C`);
    if (forecastHigh !== null) bits.push(`forecast high ${round1(forecastHigh)}°C`);
    if (altitude !== null) bits.push(`sun ${Math.round(altitude)}°`);
    if (daylight !== null) bits.push(daylight ? "day" : "night");
    lines.push(`Weather: ${bits.join(", ") || "reading"}`);
  } else {
    lines.push(`Weather: no reading — using the local clock (${night ? "night" : "day"})`);
  }
  for (const [room, value] of temps.byRoom) lines.push(`Indoor ${room}: ${round1(value)}°C`);
  for (const status of statuses) {
    const currentText = status.current === null ? "—" : `${Math.round(status.current)}%`;
    const move = status.moved ? `set to ${status.target}%` : `holding ${status.target}%`;
    lines.push(`${labelFor(status.cover)} (${status.cover.room || "no room"}): ${currentText} → ${move} — ${status.reason}`);
  }
  const details = lines.join("\n");

  const subtitle = !current.enabled
    ? "Paused — cover automation is off"
    : covers.length ? statusText : "Waiting for blinds or covers";

  const patch = {
    on: current.enabled,
    status_text: statusText,
    mode,
    outdoor_temp: outdoor === null ? "" : round1(outdoor),
    covers_count: covers.length,
    details,
  };
  current.api.updateDeviceState(STATUS_ID, patch);
  if (subtitle !== current.subtitle) {
    current.subtitle = subtitle;
    current.api.registerDevice(statusDevice(patch, subtitle));
  }
}

function statusDevice(statePatch, subtitle) {
  return {
    id: STATUS_ID,
    name: "Adaptive Covers",
    type: "sensor",
    capabilities: ["on"],
    state: statePatch,
    metadata: {
      virtual: true,
      kind: "intelligence",
      icon: "blinds",
      subtitle,
      ui: STATUS_UI,
    },
  };
}

function initialState() {
  return {
    on: true,
    status_text: "No blinds or covers found",
    mode: "idle",
    outdoor_temp: "",
    covers_count: 0,
    details: "No covers or weather readings yet.",
  };
}

function start(config, api) {
  stop();
  const runtime = (typeof api.getConfig === "function" && api.getConfig()) || config;
  const cfg = readConfig(runtime);
  state = {
    api,
    cfg,
    mirror: new Map(),
    overrides: new Map(),
    lastIssued: new Map(),
    enabled: readEnabled(),
    subtitle: null,
    timer: null,
    disposers: [],
    stopped: false,
    now: nowMs,
  };

  const patch = { ...initialState(), on: state.enabled };
  state.api.registerDevice(statusDevice(
    patch,
    state.enabled ? "Waiting for blinds or covers" : "Paused — cover automation is off",
  ));

  state.disposers.push(
    api.onCommand((id, key, value) => {
      const current = state;
      if (!current || current.stopped || id !== STATUS_ID || key !== "on") return;
      current.enabled = Boolean(value);
      writeEnabled(current.enabled);
      evaluate(current);
      log("info", current.enabled ? "Cover automation enabled from the app" : "Cover automation paused from the app");
    }),
  );

  state.disposers.push(
    api.onAction((action) => {
      const current = state;
      if (action !== "testConfig") throw new Error(`unknown action: ${action}`);
      if (!current) return { ok: false, message: "Plugin is not running." };
      if (!current.enabled) return { ok: false, message: "Adaptive Covers is paused — switch it on first." };
      const covers = [...current.mirror.values()].filter(isCover);
      if (!covers.length) return { ok: false, message: "No blinds or covers with a position control found yet." };
      const weather = current.mirror.get(WEATHER_ID);
      const outside = weather ? num(weather.state.temperature, null) : null;
      const sun = weather ? num(weather.state.sun_altitude, null) : null;
      return {
        ok: true,
        message: `${covers.length} cover(s) ready${outside === null ? "" : `, outside ${round1(outside)}°C`}${sun === null ? "" : `, sun ${Math.round(sun)}°`}.`,
      };
    }),
  );

  state.disposers.push(
    api.onDeviceSnapshot((devices) => {
      const current = state;
      if (!current || current.stopped) return;
      current.mirror.clear();
      for (const device of Array.isArray(devices) ? devices : []) noteMirror(current, device);
      log("info", `Mirrored ${current.mirror.size} devices from the hub snapshot`);
      evaluate(current);
    }),
  );

  state.disposers.push(
    api.onDeviceEvent((event) => {
      const current = state;
      if (!current || current.stopped || !event || !event.deviceId) return;
      const id = String(event.deviceId);
      const before = current.mirror.get(id);
      const previousPosition = before && before.state ? before.state.position : undefined;
      const entry = noteMirror(current, event);
      if (!entry) return;
      if (isCover(entry) && event.state && "position" in event.state) {
        const incoming = num(event.state.position, null);
        const prior = num(previousPosition, null);
        const issued = current.lastIssued.get(id);
        const now = Number(current.now());
        const echo = issued && issued.value === incoming;
        const inFlight = issued && now >= issued.at && now - issued.at < COMMAND_GRACE_MS;
        if (prior !== null && incoming !== null && incoming !== prior && !echo) {
          if (inFlight) {
            entry.state.position = previousPosition;
          } else {
            current.overrides.set(id, now + current.cfg.overrideMs);
            log("info", `${labelFor(entry)}: moved by hand — leaving it alone`);
          }
        }
      }
      const relevant = id === WEATHER_ID || id === FORECAST_ID || id === PEOPLE_ID ||
        isCover(entry) || entry.state.temperature !== undefined || entry.state.people_home !== undefined;
      if (relevant) evaluate(current);
    }),
  );

  api.subscribeDeviceEvents();
  state.timer = setInterval(() => evaluate(state), cfg.intervalMs);
  state.timer.unref();
}

function setConfig(config) {
  const api = state && state.api;
  if (!api) return;
  stop();
  start(config, api);
}

function stop() {
  if (!state) return;
  const current = state;
  current.stopped = true;
  if (current.timer) clearInterval(current.timer);
  current.timer = null;
  while (current.disposers.length) current.disposers.pop()();
  if (state === current) state = null;
}

function __tick() {
  evaluate(state);
}
function __setNow(fn) {
  clockOverride = fn || null;
}

module.exports = { start, setConfig, stop, __tick, __setNow };
