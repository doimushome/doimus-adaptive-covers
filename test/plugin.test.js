"use strict";

const { test, describe, after } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const plugin = require("../index.js");

const STATUS_ID = "doimus-adaptive-covers";
const T0 = Date.UTC(2026, 11, 20, 10, 0, 0) / 1000;

const dirs = [];
const previousDataDir = process.env.DOIMUS_DATA;
after(() => {
  plugin.stop();
  plugin.__setNow(null);
  if (previousDataDir === undefined) delete process.env.DOIMUS_DATA;
  else process.env.DOIMUS_DATA = previousDataDir;
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

function freshDataDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adaptive-covers-"));
  dirs.push(dir);
  process.env.DOIMUS_DATA = dir;
  return dir;
}

function harness(config, devices = []) {
  const h = {
    registered: [],
    updates: [],
    commands: [],
    disposed: 0,
    logs: [],
    notifications: [],
    subscribed: 0,
    handlers: { snapshot: null, event: null, command: null, action: null },
  };
  const slot = (name) => (fn) => {
    h.handlers[name] = fn;
    return () => {
      if (h.handlers[name] === fn) {
        h.handlers[name] = null;
        h.disposed++;
      }
    };
  };
  h.api = {
    registerDevice: (device) => h.registered.push(device),
    updateDeviceState: (id, state) => h.updates.push({ id, state: { ...state } }),
    setDeviceValue: (id, key, value) => h.commands.push({ id, key, value }),
    subscribeDeviceEvents: () => {
      h.subscribed++;
      if (h.handlers.snapshot) h.handlers.snapshot(devices);
    },
    onDeviceSnapshot: slot("snapshot"),
    onDeviceEvent: slot("event"),
    onCommand: slot("command"),
    onAction: slot("action"),
    getConfig: () => config,
    log: (level, message) => h.logs.push({ level, message }),
    notify: (title, body, data) => h.notifications.push({ title, body, data }),
  };
  h.emit = (ev) => h.handlers.event && h.handlers.event(ev);
  h.command = (...args) => h.handlers.command && h.handlers.command(...args);
  h.action = (...args) => h.handlers.action && h.handlers.action(...args);
  h.status = () => h.updates.filter((u) => u.id === STATUS_ID).pop().state;
  h.card = () => h.registered.filter((d) => d.id === STATUS_ID).pop();
  h.subtitle = () => h.card().metadata.subtitle;
  return h;
}

function device(id, name, type, room, state, caps) {
  return {
    id,
    name,
    type,
    room,
    plugin_id: "test",
    capabilities: caps || Object.keys(state),
    state,
  };
}

function blind(position = 100) {
  return device("blind-1", "Living blind", "blind", "Living room", { position }, ["position"]);
}

function weather(temp = 30, alt = 50, day = true) {
  return device("weather-core", "Weather", "sensor", "", {
    temperature: temp,
    sun_altitude: alt,
    is_daytime: day,
  }, ["temperature", "sun_altitude", "is_daytime"]);
}

function forecast(max = 31) {
  return device("weather-core-forecast-1", "Forecast Day 1", "sensor", "", { temperature_max: max }, ["temperature_max"]);
}

function roomSensor(temp = 26) {
  return device("temp-1", "Living sensor", "sensor", "Living room", { temperature: temp }, ["temperature"]);
}

const BASE = {
  shade_temp_c: 24,
  hot_forecast_c: 27,
  shade_position: 20,
  min_sun_altitude: 25,
  cold_outside_c: 15,
  open_position: 100,
  night_position: 0,
  night_start: "21:00",
  night_end: "07:00",
  close_when_away: false,
  away_position: 0,
  deadband_percent: 5,
  override_minutes: 30,
  excluded_devices: [],
  interval_seconds: 60,
  timezone: "UTC",
};

function boot(config = BASE, devices = [], at = T0) {
  freshDataDir();
  plugin.__setNow(() => at * 1000);
  const h = harness(config, devices);
  plugin.start(config, h.api);
  return h;
}

describe("virtual card", () => {
  test("registers one intelligence card with declarative rows", () => {
    const h = boot(BASE, []);
    const card = h.card();
    assert.strictEqual(card.id, STATUS_ID);
    assert.strictEqual(card.metadata.virtual, true);
    assert.strictEqual(card.metadata.kind, "intelligence");
    assert.strictEqual(card.metadata.icon, "blinds");
    assert.deepStrictEqual(card.capabilities, ["on"]);
    assert.deepStrictEqual(
      card.metadata.ui.sections[0].rows.map((r) => [r.type, r.key]),
      [
        ["value", "status_text"],
        ["value", "mode"],
        ["value", "outdoor_temp"],
        ["value", "covers_count"],
        ["value", "details"],
      ],
    );
    assert.match(h.status().status_text, /No blinds or covers found/);
    assert.deepStrictEqual(h.commands, []);
    plugin.stop();
  });
});

describe("shading and solar gain", () => {
  test("shades a hot room", () => {
    const h = boot(BASE, [weather(30, 50, true), forecast(31), roomSensor(26), blind(100)]);
    assert.deepStrictEqual(h.commands, [{ id: "blind-1", key: "position", value: 20 }]);
    assert.strictEqual(h.status().mode, "shading");
    assert.match(h.status().status_text, /Living blind set to 20% — room 26°C — keep the heat out/);
    plugin.stop();
  });

  test("shades before a hot forecast while the sun is high", () => {
    const h = boot(BASE, [weather(26, 45, true), forecast(30), roomSensor(21), blind(100)]);
    assert.deepStrictEqual(h.commands, [{ id: "blind-1", key: "position", value: 20 }]);
    assert.match(h.status().details, /forecast 30°C — shade before the heat/);
    plugin.stop();
  });

  test("does not shade on a hot forecast with the sun too low", () => {
    const h = boot(BASE, [weather(26, 15, true), forecast(30), roomSensor(21), blind(100)]);
    assert.deepStrictEqual(h.commands, []);
    assert.strictEqual(h.status().mode, "day");
    plugin.stop();
  });

  test("opens for passive solar gain on a cold sunny day", () => {
    const h = boot(BASE, [weather(5, 30, true), forecast(8), roomSensor(18), blind(0)]);
    assert.deepStrictEqual(h.commands, [{ id: "blind-1", key: "position", value: 100 }]);
    assert.strictEqual(h.status().mode, "solar_gain");
    assert.match(h.status().details, /cold outside 5°C — let the sun in/);
    plugin.stop();
  });

  test("closes at night", () => {
    const h = boot(BASE, [weather(12, -10, false), forecast(15), roomSensor(20), blind(100)]);
    assert.deepStrictEqual(h.commands, [{ id: "blind-1", key: "position", value: 0 }]);
    assert.strictEqual(h.status().mode, "night");
    assert.match(h.status().status_text, /Living blind set to 0% — night/);
    plugin.stop();
  });

  test("falls back to the local clock when weather is missing", () => {
    const night = Date.UTC(2026, 11, 20, 22, 0, 0) / 1000;
    const h = boot(BASE, [blind(100)], night);
    assert.deepStrictEqual(h.commands, [{ id: "blind-1", key: "position", value: 0 }]);
    assert.match(h.status().details, /no reading — using the local clock \(night\)/);
    plugin.stop();
  });

  test("closes while away when enabled", () => {
    const config = { ...BASE, close_when_away: true };
    const h = boot(config, [
      weather(26, 45, true), forecast(24), roomSensor(21),
      device("people-at-home", "People", "sensor", "", { people_home: 0 }, ["people_home"]),
      blind(100),
    ]);
    assert.deepStrictEqual(h.commands, [{ id: "blind-1", key: "position", value: 0 }]);
    assert.strictEqual(h.status().mode, "away");
    assert.match(h.status().status_text, /nobody is home/);
    h.emit({ deviceId: "people-at-home", state: { people_home: 1 } });
    assert.deepStrictEqual(h.commands.slice(-1), [{ id: "blind-1", key: "position", value: 100 }]);
    plugin.stop();
  });
});

describe("manual override, deadband and capabilities", () => {
  test("respects a hand move for the override period", () => {
    const h = boot(BASE, [weather(30, 50, true), forecast(31), roomSensor(26), blind(100)]);
    assert.equal(h.commands.length, 1);
    plugin.__setNow(() => (T0 + 60) * 1000); // past the command grace window
    h.emit({ deviceId: "blind-1", state: { position: 80 } });
    plugin.__tick();
    assert.equal(h.commands.length, 1);
    assert.match(h.status().details, /left alone after a hand change/);
    plugin.__setNow(() => (T0 + 60 + 31 * 60) * 1000);
    plugin.__tick();
    assert.equal(h.commands.length, 2);
    assert.strictEqual(h.commands[1].value, 20);
    plugin.stop();
  });

  test("intermediate position echoes do not re-command, re-notify or look like a hand move", () => {
    const h = boot(BASE, [weather(30, 50, true), forecast(31), roomSensor(26), blind(100)]);
    assert.strictEqual(h.notifications.length, 1);
    assert.equal(h.commands.length, 1);
    plugin.__setNow(() => (T0 + 5) * 1000);
    h.emit({ deviceId: "blind-1", state: { position: 60 } });
    plugin.__setNow(() => (T0 + 12) * 1000);
    h.emit({ deviceId: "blind-1", state: { position: 35 } });
    assert.equal(h.commands.length, 1);
    assert.strictEqual(h.notifications.length, 1);
    assert.doesNotMatch(h.status().details, /left alone after a hand change/);
    h.emit({ deviceId: "blind-1", state: { position: 20 } });
    plugin.__setNow(() => (T0 + 40) * 1000);
    plugin.__tick();
    assert.equal(h.commands.length, 1);
    assert.strictEqual(h.notifications.length, 1);
    plugin.stop();
  });

  test("re-issues the same target without a second notification", () => {
    const h = boot({ ...BASE, override_minutes: 0 }, [
      weather(30, 50, true), forecast(31), roomSensor(26), blind(100),
    ]);
    assert.strictEqual(h.notifications.length, 1);
    plugin.__setNow(() => (T0 + 40) * 1000);
    h.emit({ deviceId: "blind-1", state: { position: 70 } });
    assert.equal(h.commands.length, 2);
    assert.strictEqual(h.commands[1].value, 20);
    assert.strictEqual(h.notifications.length, 1);
    plugin.stop();
  });

  test("stays inside the deadband", () => {
    const h = boot(BASE, [weather(30, 50, true), forecast(31), roomSensor(26), blind(18)]);
    assert.deepStrictEqual(h.commands, []);
    plugin.stop();
  });

  test("skips a blind without a position control", () => {
    const odd = device("blind-1", "Odd blind", "blind", "Living room", { position: 100 }, []);
    const h = boot(BASE, [weather(30, 50, true), forecast(31), roomSensor(26), odd]);
    assert.deepStrictEqual(h.commands, []);
    plugin.stop();
  });
});

describe("actions and persistence", () => {
  test("testConfig reports covers and weather", () => {
    const h = boot(BASE, [weather(30, 50, true), forecast(31), roomSensor(26), blind(100)]);
    const result = h.action("testConfig");
    assert.strictEqual(result.ok, true);
    assert.match(result.message, /1 cover\(s\) ready, outside 30°C, sun 50°/);
    plugin.stop();
  });

  test("persists the master switch across restarts", () => {
    const h = boot(BASE, [weather(30, 50, true), forecast(31), roomSensor(26), blind(100)]);
    h.command(STATUS_ID, "on", false);
    assert.match(h.status().status_text, /paused/);
    plugin.stop();
    const h2 = harness(BASE, [weather(30, 50, true), forecast(31), roomSensor(26), blind(100)]);
    plugin.__setNow(() => T0 * 1000);
    plugin.start(BASE, h2.api);
    assert.strictEqual(h2.status().on, false);
    assert.deepStrictEqual(h2.commands, []);
    plugin.stop();
  });
});
