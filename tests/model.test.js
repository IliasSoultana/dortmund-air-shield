// Run with: node --test tests/
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const M = require('../sim/model.js');

const runFor = (w, seconds, dt = 0.5) => { for (let i = 0; i < seconds / dt; i++) M.step(w, dt); return w; };
const availability = w => w.stats.c2Seconds / w.stats.totalSeconds;

test('routes have realistic lengths (straight line between real sites)', () => {
  for (const r of M.ROUTES) {
    const a = M.toXY(M.SITES[r.a].lat, M.SITES[r.a].lon), b = M.toXY(M.SITES[r.b].lat, M.SITES[r.b].lon);
    const km = M.dist2(a, b) / 1000;
    assert.ok(km > 8 && km < 15, `${r.id} is ${km.toFixed(1)} km`);
  }
});

test('path loss grows with distance and exponent', () => {
  assert.ok(M.pathLoss(2000, 2.2, 1900) > M.pathLoss(1000, 2.2, 1900));
  assert.ok(M.pathLoss(1000, 3.0, 1900) > M.pathLoss(1000, 2.2, 1900));
  // free space at 1 m, 1.9 GHz is about 38 dB
  assert.ok(Math.abs(M.pathLoss(1, 2, 1900) - 38) < 0.5);
});

test('air-to-ground range is km-scale, ground-to-ground is far shorter', () => {
  const A = M.cloneAssumptions();
  const air = M.maxRangeM(A, true), ground = M.maxRangeM(A, false);
  assert.ok(air > 3000 && air < 10000, `air ${air}`);
  assert.ok(ground < air / 3, `ground ${ground}`);
});

test('a pessimistic link budget lowers corridor coverage', () => {
  const base = M.analyzeCoverage(M.createWorld()).coveredPct;
  const w = M.createWorld(); w.A.linkBudgetOffsetDb = -6;
  const worse = M.analyzeCoverage(w).coveredPct;
  assert.ok(worse < base - 10, `base ${base} worse ${worse}`);
});

test('planner closes coverage gaps by adding ground stations', () => {
  const w = M.createWorld(); w.A.linkBudgetOffsetDb = -6;
  const before = M.analyzeCoverage(w).coveredPct;
  const added = M.planGroundStations(w);
  const after = M.analyzeCoverage(w).coveredPct;
  assert.ok(added.length > 0);
  assert.ok(after > before);
  assert.ok(after >= 99, `after ${after}`);
});

test('nominal operation keeps every drone on LTE', () => {
  const w = runFor(M.createWorld(), 300);
  assert.strictEqual(w.stats.backupSeconds, 0);
  assert.strictEqual(availability(w), 1);
  assert.strictEqual(w.stats.contingencyLandings, 0);
});

test('operator outage: without backup there is no command link at all', () => {
  const w = M.createWorld(); w.backupEnabled = false;
  M.SCENARIOS.operatorOutage.apply(w);
  runFor(w, 300);
  assert.strictEqual(availability(w), 0);
  assert.ok(w.stats.lostLinkEvents > 0);
});

test('operator outage: backup keeps command link for most of the time', () => {
  const w = M.createWorld();
  M.planGroundStations(w); // close the small mid-route gap first
  M.SCENARIOS.operatorOutage.apply(w);
  runFor(w, 600);
  assert.ok(availability(w) > 0.98, `availability ${availability(w)}`);
  assert.strictEqual(w.stats.lostLinkEvents, 0);
});

test('backup path capacity carries commands and telemetry but not live video', () => {
  const w = M.createWorld();
  M.SCENARIOS.operatorOutage.apply(w);
  runFor(w, 30);
  const onBackup = w.drones.filter(d => d.link === 'BACKUP');
  assert.ok(onBackup.length > 0);
  for (const d of onBackup) {
    assert.ok(d.pathCapKbps >= w.A.demandKbps.c2 + w.A.demandKbps.telemetry, `${d.id} ${d.pathCapKbps}`);
    assert.ok(d.pathCapKbps < w.A.demandKbps.video, `${d.id} ${d.pathCapKbps}`);
  }
});

test('a wideband jammer also kills the backup band near it', () => {
  const w = M.createWorld();
  M.SCENARIOS.operatorOutage.apply(w);
  M.SCENARIOS.wideband.apply(w);
  const j = w.jammers.find(x => x.id === 'wb');
  const probe = { id: 'p', kind: 'drone', x: j.x + 500, y: j.y, alt: 70 };
  const gs = w.groundStations[0];
  const clean = M.dectLink(probe, gs, [], w.A);
  const jammed = M.dectLink(probe, gs, w.jammers, w.A);
  assert.ok(jammed.sinr < clean.sinr - 20);
  assert.strictEqual(jammed.ok, false);
});

test('diagnosis tells operator outage apart from interference', () => {
  const w = M.createWorld();
  M.SCENARIOS.operatorOutage.apply(w);
  runFor(w, 5);
  const flying = w.drones.filter(d => d.phase === 'CRUISE');
  assert.ok(flying.every(d => d.diagnosis.includes('Mobile network outage')));

  const w2 = M.createWorld();
  M.SCENARIOS.wideband.apply(w2);
  runFor(w2, 5);
  assert.ok(w2.drones.some(d => d.diagnosis.includes('Wideband RF interference')));
});

test('low-power GNSS jammer: inertial navigation bridges the gap, no landing', () => {
  const w = M.createWorld();
  M.SCENARIOS.gnssJammer.apply(w);
  let sawJammed = false;
  for (let i = 0; i < 1600; i++) { M.step(w, 0.5); if (w.drones.some(d => d.gnss === 'JAMMED')) sawJammed = true; }
  assert.ok(sawJammed);
  assert.strictEqual(w.stats.contingencyLandings, 0);
  assert.strictEqual(availability(w), 1);
});

test('spoofing is caught by the GNSS-vs-inertial check', () => {
  const w = M.createWorld();
  M.SCENARIOS.spoofing.apply(w);
  let detected = false;
  for (let i = 0; i < 1600; i++) { M.step(w, 0.5); if (w.drones.some(d => d.spoofDetected)) detected = true; }
  assert.ok(detected);
  assert.strictEqual(w.stats.contingencyLandings, 0);
});

test('drones relay for each other when a ground station is out of reach', () => {
  const w = M.createWorld();
  w.lteNetworkUp = false;
  // put two drones on the same route: one mid-gap, one closer to a station
  const [d1, d2] = w.drones;
  d1.s = 0.5; d2.s = 0.32; d2.dir = 1;
  w.A.linkBudgetOffsetDb = -3;
  M.step(w, 0.5);
  const viaDrone = w.drones.some(d => d.path && d.path.ids.some((id, i) => i > 0 && id.startsWith('MX-')));
  assert.ok(viaDrone, 'expected at least one multi-hop path through another drone');
});
