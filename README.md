# doimus-adaptive-covers

A local Doimus **intelligence** for blinds and shutters. It uses the hub's sun
position, weather forecast and room temperatures to shade before a room
overheats, open for passive solar gain on a cold sunny day, close at night, and
optionally close while nobody is home. No hardware, account or cloud of its own.

## What it does

- **Solar shading.** When the sun is at least **Minimum sun altitude** (25°) and
  a room is at or above **Shade when a room reaches** (24 °C), or today's
  forecast high is at or above **Shade on a forecast** (27 °C), covers move to
  **Shading position** (20%).
- **Passive solar gain.** On a cold day (outside at or below **Open for solar
  gain below**, 15 °C) with sun up, covers open to **Daytime position** (100%)
  to let the sun warm the house.
- **Night closure.** After sunset (or the local **Night starts/ends** fallback
  when the Weather service is unavailable), covers close to **Night position**
  (0%).
- **Away privacy.** With **Close covers when nobody is home** on, covers close
  while the hub's `people-at-home` aggregate is 0.
- **Manual changes win.** A cover moved by hand is left alone for the override
  period; echoes of the planner's own commands are not counted.
- **Declared keys only.** It commands `position` on `blind` devices that
  declare it, with a **deadband** (5%) so small differences never cause churn.

Position convention across the fleet is **0 closed, 100 open**.

## Setup

1. Install the plugin with `devices:read`, `devices:write`, `devices:virtual`
   and `notifications`.
2. Assign your blinds, room temperature sensors and (optionally) presence
   sensors to their **rooms in the app**.
3. Enable the hub's **Weather** service for sun position and the daily forecast.
   Without it, only the local clock night/day plan and indoor temperature
   shading run.
4. Open **Intelligence → Adaptive Covers** and leave the card switch on.

## Configuration

| Setting | Default | Meaning |
|---|---|---|
| Shade when a room reaches | 24 °C | Indoor temperature that triggers shading. |
| Shade on a forecast at or above | 27 °C | Daily forecast that triggers shading in sun. |
| Shading / daytime / night position | 20 / 100 / 0 % | Cover positions per mode. |
| Minimum sun altitude | 25° | Sun height needed for combined shade. |
| Open for solar gain below | 15 °C | Cold-weather opening threshold. |
| Close covers when nobody is home | off | Away privacy mode. |
| Move only when more than | 5% | Deadband. |
| Send notifications | on | Push when the covers move. |
| Respect hand changes | 30 min | Pause after a manual move. |
| Excluded devices / check interval / timezone | — / 60 s / hub | Advanced options. |

## Limits

- Position semantics follow the hub convention 0 closed / 100 open; a device
  whose driver reports the opposite will move inverted.
- The daily forecast has no hourly curve, so shading starts as soon as the sun
  is high enough on a hot-forecast day.
- Covers are grouped only by their own room for temperature; a blind without a
  room falls back to the average indoor temperature.
- Wind and rain retraction are not included; they need a wind/rain sensor or
  forecast threshold, which the current weather service does not expose hourly.

## Development

```bash
npm test
node --check index.js
```

## License

MIT — see [LICENSE.md](LICENSE.md).
