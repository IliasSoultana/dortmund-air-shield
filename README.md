# Backup command link for corridor drone logistics: feasibility tool

**Question:** Morpheus Logistik flies medical samples between hospitals and labs and controls every drone over the mobile network (two Telekom IoT SIMs per drone). If that network fails, can an **operator-owned DECT NR+ backup link** keep the pilot in control? What ground infrastructure would it take, and where does it stop working?

This is a planning and discussion tool. It is **not** a product and **not** measured data. Every number the results depend on is listed below and shown in the tool, so it can be challenged and later replaced with field measurements.

> The original hackathon version (DO-DATA-HACKATHON 2026, Challenge 02) is preserved unchanged on the [`hackathon-2026`](../../tree/hackathon-2026) branch.

![Operator outage: all drones on the backup link](docs/img/operator-outage.png)

## Run it

Open `index.html` in a browser, or serve the folder:

```bash
python3 -m http.server 8000   # then open http://localhost:8000
```

No build step and no backend. The map library is in `vendor/`, so the tool also works offline; the dark basemap only loads when online.

Tests for the model:

```bash
node --test tests/*.test.js
```

## What it shows

- **Two real Morpheus routes** (public information): Marienkrankenhaus Schwerte ↔ Eurofins lab Iserlohn (11.8 km) and St. Vincenz Menden ↔ Eurofins lab Iserlohn (10.5 km). The real approved flight corridors are not public, so straight lines are assumed.
- **Four drones** flying those routes at 70 m. Each one's command link is on LTE, on the backup, or gone.
- **Backup network:** DECT NR+ radios on the roofs of the three sites, each with a wired internet line to the control centre. Drones can relay for each other (multi-hop mesh, shortest-path routing).
- **What goes wrong**, ordered by how likely it is for a civil operator:
  1. **Mobile operator outage** (the whole LTE network; compare Kyivstar, Dec 2023)
  2. **Local cell outage** (one area)
  3. **GNSS jammer on a road below** (cheap illegal "privacy" jammer)
  4. **Deliberate jammer on the radio links** (2 W, LTE + 1.9 GHz)
  5. **GNSS spoofing**
- **Lost-link behaviour:** after 10 s without any command link, the drone runs its lost-link procedure. Without GNSS, it navigates on inertial/visual odometry. If its position uncertainty passes 50 m, it lands where it is.
- **Rule-based link diagnosis:** tells the pilot *why* a link is degraded (operator outage vs. local outage vs. interference vs. GNSS problem), using only values a real radio reports. No machine learning.
- **Coverage planning:** how much of each route is covered by ground stations alone, where the gaps are, and how many extra stations close them. The link-budget slider shows how much the answer depends on the radio assumptions.

## What the model says (under its assumptions)

| Finding | Why it matters |
|---|---|
| Drone-to-station range is about **5.7 km**; station-to-station without cable only about **0.8 km** | Ground relays without their own wired line are close to useless. Every station needs power, a roof or mast, **and** an internet line. |
| With the three existing sites, the Schwerte route has a **small gap mid-route**; one extra station closes it | A backup only helps if it covers the whole route. During an outage, a 300 m gap means about 15 s without control. |
| If real-world links are **6 dB worse** than assumed, coverage drops to about **50%** | The single most important unknown. It has to be measured. |
| The backup carries **commands and telemetry, not live video** (about 1 Mbit/s per link, less over several hops) | The pilot keeps control but loses the video feed. |
| A deliberate jammer on 1.9 GHz kills the backup too | No radio backup defends against a determined jammer. The lost-link procedure is the real last line. |
| A jammer that also hits GNSS affects drones more than 15 km away | GNSS robustness (inertial/visual navigation) matters more than any link. |

## Assumptions (to be replaced with measurements)

| Parameter | Value |
|---|---|
| Backup radio | DECT NR+ (ETSI TS 103 636), 1.9 GHz licence-exempt band, one 1.728 MHz channel |
| Transmit power | 23 dBm (check regulatory limit for airborne use) |
| Antenna gain drone / station | 0 / 5 dBi |
| Noise figure, min. SNR, fade margin | 7 dB, 2 dB, 10 dB |
| Path-loss exponent air-ground / ground-ground | 2.2 / 3.0 (no terrain model) |
| Practical throughput cap per link | 1000 kbit/s |
| Traffic need: commands / telemetry / video | 10 / 20 / 1500 kbit/s |
| Cruise altitude / speed | 70 m / 20 m/s |
| Lost-link timeout and procedure | 10 s, "continue to destination" (placeholder) |
| Inertial drift without GNSS | 0.5 m/s |
| Typical LTE signal at altitude | −85 dBm |

## Not modelled (known limitations)

- **Terrain and buildings.** The Sauerland hills between Iserlohn and Menden will shadow some links; real coverage will be worse.
- **Real LTE coverage** at 50–80 m altitude along the routes.
- **Morpheus' actual corridors, lost-link procedure and SORA requirements** for the command link.
- **Regulation.** Whether DECT NR+ may be used airborne in that band, and how a second command link fits into an existing SAIL III approval.
- **Security of the ground side** (control centre, SIM management portal), which was the attack path in the 2022 Viasat incident.

## Open questions for Morpheus

1. What does a drone do today when both SIMs lose signal?
2. Have you had link outages in operation, and where?
3. What does your SORA approval require from the command link and its backup?
4. Would a station on the roof of each hospital and lab be possible (power, internet line, access)?

## Next step that would make this real

Two DECT NR+ development kits (Nordic nRF91 series), one on a roof and one raised or on a drone, to measure range and throughput along one real route. That single measurement replaces the most important assumption in this model.

## Files

| Path | Content |
|---|---|
| `index.html` | The live tool (map, fleet, scenarios, planning) |
| `sim/model.js` | Radio, routing, navigation and planning model (browser + Node) |
| `tests/model.test.js` | Unit tests for the model |
| `vendor/` | MapLibre GL JS 4.7.1 (BSD-3-Clause), for offline use |
