/*
 * Corridor backup-link model for drone logistics (feasibility tool).
 *
 * Question this model answers:
 *   If the mobile network (LTE) fails along a medical drone corridor, can an
 *   operator-owned DECT NR+ backup link keep command & control (C2), and what
 *   ground infrastructure would that take?
 *
 * Everything that is an assumption lives in ASSUMPTIONS and is shown in the UI.
 * Nothing here is measured data. The numbers are first-order estimates that a
 * field test with real radios must replace.
 *
 * Runs in the browser (window.CorridorModel) and in Node (require) for tests.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CorridorModel = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /* ------------------------------------------------------------------ *
   * 1. ASSUMPTIONS (every number the result depends on)
   * ------------------------------------------------------------------ */
  const ASSUMPTIONS = {
    freqMHz: 1900, // DECT NR+ license-exempt band in Europe (1880-1900 MHz)
    dect: {
      txDbm: 23,            // transmit power (assumed, check regulatory limit)
      gainDroneDbi: 0,      // small omni antenna on the airframe
      gainGroundDbi: 5,     // roof/mast antenna at a ground station
      noiseFigureDb: 7,
      bandwidthHz: 1.728e6, // one DECT NR+ channel
      minSnrDb: 2,          // lowest usable modulation (assumed)
      fadeMarginDb: 10,
      nAirGround: 2.2,      // path-loss exponent, drone at altitude <-> ground (near line of sight)
      nGroundGround: 3.0,   // ground station <-> ground station (no terrain model!)
      efficiency: 0.35,     // share of Shannon capacity reached in practice
      maxKbps: 1000,        // practical cap per link (assumed)
    },
    lte: {
      rsrpAirDbm: -85,      // typical received LTE signal at 50-80 m altitude (assumed)
      minSinrDb: -3,
    },
    gnss: {
      signalDbm: -128,
      jsToleranceDb: 30,    // receiver survives jammer-to-signal up to this
    },
    nav: {
      insDriftMps: 0.5,     // position error growth without GNSS (IMU + visual odometry; pure IMU is far worse)
      navLimitM: 50,        // above this the drone cannot safely follow the corridor
      spoofDetectM: 30,     // GNSS-vs-INS mismatch that flags a spoofed fix
    },
    ops: {
      cruiseAltM: 70,       // Morpheus publicly cites 50-80 m
      speedMps: 20,         // assumed cruise speed
      lostLinkTimeoutS: 10, // no C2 for this long -> lost-link procedure
      groundStationHeightM: 30,
      dwellS: 40,           // time on the ground at each site
      maxHops: 4,
    },
    demandKbps: { c2: 10, telemetry: 20, video: 1500 },
    linkBudgetOffsetDb: 0,  // UI slider: pessimistic (-) / optimistic (+)
  };

  function cloneAssumptions() { return JSON.parse(JSON.stringify(ASSUMPTIONS)); }

  /* ------------------------------------------------------------------ *
   * 2. SITES (real public addresses; flight paths are NOT known, assumed straight)
   * ------------------------------------------------------------------ */
  const SITES = {
    CC:  { id: 'CC',  name: 'Morpheus control centre, Dortmund', short: 'Control centre', lat: 51.48718, lon: 7.47149, kind: 'control' },
    SCH: { id: 'SCH', name: 'Marienkrankenhaus Schwerte',        short: 'Schwerte',       lat: 51.44363, lon: 7.56716, kind: 'hospital' },
    LAB: { id: 'LAB', name: 'Eurofins lab Iserlohn (Bethanien)', short: 'Lab Iserlohn',   lat: 51.37145, lon: 7.69253, kind: 'lab' },
    MEN: { id: 'MEN', name: 'St. Vincenz-Krankenhaus Menden',    short: 'Menden',         lat: 51.43707, lon: 7.80101, kind: 'hospital' },
  };

  const ROUTES = [
    { id: 'SCH-LAB', a: 'SCH', b: 'LAB', name: 'Schwerte <-> Lab Iserlohn' },
    { id: 'MEN-LAB', a: 'MEN', b: 'LAB', name: 'Menden <-> Lab Iserlohn' },
  ];

  const FLEET = [
    { id: 'MX-1', route: 'SCH-LAB', startFrac: 0.05, dir: 1 },
    { id: 'MX-2', route: 'SCH-LAB', startFrac: 0.55, dir: -1 },
    { id: 'MX-3', route: 'MEN-LAB', startFrac: 0.20, dir: 1 },
    { id: 'MX-4', route: 'MEN-LAB', startFrac: 0.70, dir: -1 },
  ];

  /* ------------------------------------------------------------------ *
   * 3. GEO + RADIO HELPERS
   * ------------------------------------------------------------------ */
  const ORIGIN = { lat: 51.43, lon: 7.64 };
  const M_PER_DEG_LAT = 111132;
  const M_PER_DEG_LON = 111320 * Math.cos(ORIGIN.lat * Math.PI / 180);
  const toXY = (lat, lon) => ({ x: (lon - ORIGIN.lon) * M_PER_DEG_LON, y: (lat - ORIGIN.lat) * M_PER_DEG_LAT });
  const toLL = (x, y) => ({ lat: ORIGIN.lat + y / M_PER_DEG_LAT, lon: ORIGIN.lon + x / M_PER_DEG_LON });
  const dist2 = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const dist3 = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, (a.alt || 0) - (b.alt || 0));
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const dbSum = (...dbms) => 10 * Math.log10(dbms.reduce((s, v) => s + Math.pow(10, v / 10), 0));

  function fspl1m(freqMHz) {
    const lambda = 299.792458 / freqMHz;
    return 20 * Math.log10(4 * Math.PI / lambda);
  }
  function pathLoss(dM, n, freqMHz) {
    return fspl1m(freqMHz) + 10 * n * Math.log10(Math.max(dM, 1));
  }
  function noiseFloorDbm(A) {
    return -174 + 10 * Math.log10(A.dect.bandwidthHz) + A.dect.noiseFigureDb;
  }
  const isAirborne = n => n.kind === 'drone' && (n.alt || 0) >= 20;

  /** Received jammer power at a node, summed over jammers that hit this band. */
  function interferenceDbm(node, jammers, band, freqMHz) {
    const hits = [];
    for (const j of jammers) {
      if (!j.active || !j.bands.includes(band)) continue;
      const d = Math.hypot(node.x - j.x, node.y - j.y, (node.alt || 0) - 2);
      const n = isAirborne(node) ? 2.2 : 3.0;
      hits.push(j.powerDbm - pathLoss(d, n, freqMHz));
    }
    return hits.length ? dbSum(...hits) : -Infinity;
  }

  /** DECT NR+ link between two nodes. Returns SINR (worst end), capacity and ok flag. */
  function dectLink(a, b, jammers, A) {
    const d = dist3(a, b);
    const air = isAirborne(a) || isAirborne(b);
    const n = air ? A.dect.nAirGround : A.dect.nGroundGround;
    const g = x => (x.kind === 'drone' ? A.dect.gainDroneDbi : A.dect.gainGroundDbi);
    const rx = A.dect.txDbm + g(a) + g(b) - pathLoss(d, n, A.freqMHz) - A.dect.fadeMarginDb + A.linkBudgetOffsetDb;
    const N = noiseFloorDbm(A);
    const sinrAt = node => {
      const I = interferenceDbm(node, jammers, 'DECT', A.freqMHz);
      return rx - (I === -Infinity ? N : dbSum(N, I));
    };
    const sinr = Math.min(sinrAt(a), sinrAt(b));
    const ok = sinr >= A.dect.minSnrDb;
    const shannon = A.dect.bandwidthHz * Math.log2(1 + Math.pow(10, sinr / 10)) * A.dect.efficiency / 1000;
    return { d, sinr, ok, capKbps: ok ? Math.min(A.dect.maxKbps, shannon) : 0 };
  }

  /** Max distance for a usable DECT link with no jamming (for the assumptions panel). */
  function maxRangeM(A, airGround) {
    const N = noiseFloorDbm(A);
    const gains = airGround ? A.dect.gainDroneDbi + A.dect.gainGroundDbi : 2 * A.dect.gainGroundDbi;
    const allowedPl = A.dect.txDbm + gains - A.dect.fadeMarginDb + A.linkBudgetOffsetDb - (N + A.dect.minSnrDb);
    const n = airGround ? A.dect.nAirGround : A.dect.nGroundGround;
    return Math.pow(10, (allowedPl - fspl1m(A.freqMHz)) / (10 * n));
  }

  /* ------------------------------------------------------------------ *
   * 4. ROUTING over the backup network
   *    nodes: CC (control centre), ground stations (wired backhaul to CC), drones
   * ------------------------------------------------------------------ */
  function buildGraph(nodes, jammers, A) {
    const adj = new Map(nodes.map(n => [n.id, []]));
    const links = [];
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        const a = nodes[i], b = nodes[j];
        if (a.kind === 'control' || b.kind === 'control') {
          const gs = a.kind === 'gs' ? a : b.kind === 'gs' ? b : null;
          if (gs && gs.backhaul) {
            const l = { a: a.id, b: b.id, type: 'WIRED', capKbps: 10000, cost: 0.05 };
            links.push(l); adj.get(a.id).push({ to: b.id, l }); adj.get(b.id).push({ to: a.id, l });
          }
          continue;
        }
        if (a.kind === 'gs' && b.kind === 'gs' && a.backhaul && b.backhaul) continue; // both wired already
        const r = dectLink(a, b, jammers, A);
        if (!r.ok) continue;
        const l = { a: a.id, b: b.id, type: 'DECT', capKbps: r.capKbps, sinr: r.sinr, d: r.d, cost: 1 + 50 / Math.max(r.capKbps, 1) };
        links.push(l); adj.get(a.id).push({ to: b.id, l }); adj.get(b.id).push({ to: a.id, l });
      }
    }
    return { adj, links };
  }

  /** Dijkstra from the control centre; returns prev map and hop counts (DECT hops limited). */
  function shortestPaths(graph, A) {
    const dist = new Map(), prev = new Map(), hops = new Map(), done = new Set();
    for (const id of graph.adj.keys()) { dist.set(id, Infinity); hops.set(id, 0); }
    dist.set('CC', 0);
    for (;;) {
      let u = null, best = Infinity;
      for (const [id, dv] of dist) if (!done.has(id) && dv < best) { best = dv; u = id; }
      if (u === null) break;
      done.add(u);
      for (const e of graph.adj.get(u)) {
        const h = hops.get(u) + (e.l.type === 'DECT' ? 1 : 0);
        if (h > A.ops.maxHops) continue;
        const nd = best + e.l.cost;
        if (nd < dist.get(e.to)) { dist.set(e.to, nd); prev.set(e.to, { from: u, l: e.l }); hops.set(e.to, h); }
      }
    }
    return { dist, prev, hops };
  }

  function pathTo(sp, id) {
    if (sp.dist.get(id) === Infinity) return null;
    const ids = [id], links = [];
    let c = id, guard = 0;
    while (c !== 'CC') {
      const p = sp.prev.get(c);
      if (!p || ++guard > 32) return null;
      links.push(p.l); ids.push(p.from); c = p.from;
    }
    const dectHops = links.filter(l => l.type === 'DECT').length;
    const minCap = Math.min(...links.map(l => l.capKbps));
    // half-duplex relaying: each extra radio hop roughly divides throughput
    return { ids, links, dectHops, capKbps: dectHops > 0 ? minCap / dectHops : minCap };
  }

  /* ------------------------------------------------------------------ *
   * 5. WORLD STATE
   * ------------------------------------------------------------------ */
  function routeGeom(route) {
    const a = toXY(SITES[route.a].lat, SITES[route.a].lon);
    const b = toXY(SITES[route.b].lat, SITES[route.b].lon);
    return { a, b, len: dist2(a, b) };
  }

  function defaultGroundStations(A) {
    return ['SCH', 'LAB', 'MEN'].map(id => {
      const s = SITES[id], p = toXY(s.lat, s.lon);
      return { id: `GS-${id}`, kind: 'gs', name: `${s.short} (roof)`, x: p.x, y: p.y, alt: A.ops.groundStationHeightM, backhaul: true, site: id };
    });
  }

  function createWorld(opts = {}) {
    const A = opts.assumptions || cloneAssumptions();
    const cc = toXY(SITES.CC.lat, SITES.CC.lon);
    const world = {
      A,
      t: 0,
      backupEnabled: true,
      spoofCheck: true,
      lteNetworkUp: true,
      cellOutages: [],   // { id, x, y, radiusM, active }
      jammers: [],       // { id, name, x, y, powerDbm, bands:[], active }
      spoofers: [],      // { id, x, y, radiusM, driftMps, active }
      control: { id: 'CC', kind: 'control', x: cc.x, y: cc.y, alt: 20 },
      groundStations: opts.groundStations || defaultGroundStations(A),
      drones: [],
      links: [],
      events: [],
      stats: { lostLinkEvents: 0, contingencyLandings: 0, deliveries: 0, c2Seconds: 0, totalSeconds: 0, backupSeconds: 0 },
    };
    for (const f of FLEET) {
      const route = ROUTES.find(r => r.id === f.route);
      world.drones.push({
        id: f.id, kind: 'drone', route, geom: routeGeom(route),
        s: f.startFrac, dir: f.dir, x: 0, y: 0, alt: A.ops.cruiseAltM,
        phase: 'CRUISE', dwellLeft: 0,
        status: 'MISSION',      // MISSION | LOST_LINK | CONTINGENCY | LANDED_OFFSITE
        link: 'LTE',            // LTE | BACKUP | NONE
        lte: 'OK', lteSinr: 20, lteNoiseRise: 0,
        dectNoiseRise: 0,
        gnss: 'OK', gnssJs: -99, spoofOffsetM: 0, spoofDetected: false,
        navErrM: 2, noLinkS: 0,
        path: null, pathCapKbps: 0, diagnosis: 'Nominal',
      });
    }
    placeDrones(world);
    return world;
  }

  function placeDrones(world) {
    for (const d of world.drones) {
      const g = d.geom;
      d.x = g.a.x + (g.b.x - g.a.x) * d.s;
      d.y = g.a.y + (g.b.y - g.a.y) * d.s;
    }
  }

  function log(world, level, msg) {
    world.events.push({ t: world.t, level, msg });
    if (world.events.length > 300) world.events.shift();
  }

  /* ------------------------------------------------------------------ *
   * 6. SIMULATION STEP
   * ------------------------------------------------------------------ */
  function step(world, dt) {
    const A = world.A;
    world.t += dt;

    // 6a. motion along the corridor (straight line between sites)
    for (const d of world.drones) {
      if (d.status === 'LANDED_OFFSITE') continue;
      if (d.status === 'CONTINGENCY') {
        d.alt = Math.max(0, d.alt - 3 * dt);
        if (d.alt === 0) {
          d.status = 'LANDED_OFFSITE';
          world.stats.contingencyLandings++;
          log(world, 'CRIT', `${d.id} landed off-site (contingency). Mission aborted, recovery crew needed.`);
        }
        continue;
      }
      if (d.phase === 'DWELL') {
        d.dwellLeft -= dt;
        d.alt = 0;
        if (d.dwellLeft <= 0) { d.phase = 'CRUISE'; d.dir *= -1; }
        continue;
      }
      d.s += d.dir * (A.ops.speedMps * dt) / d.geom.len;
      if (d.s >= 1 || d.s <= 0) {
        d.s = clamp(d.s, 0, 1);
        d.phase = 'DWELL'; d.dwellLeft = A.ops.dwellS; d.alt = 0;
        world.stats.deliveries++;
        const site = SITES[d.s >= 1 ? d.route.b : d.route.a];
        log(world, 'OK', `${d.id} landed at ${site.short}.`);
        if (d.status === 'LOST_LINK') { d.status = 'MISSION'; }
        d.navErrM = 2; d.spoofOffsetM = 0; d.spoofDetected = false;
      } else {
        // climb/descend over the first and last 400 m
        const fromEnd = Math.min(d.s, 1 - d.s) * d.geom.len;
        d.alt = A.ops.cruiseAltM * clamp(fromEnd / 400, 0.15, 1);
      }
    }
    placeDrones(world);

    // 6b. per-drone LTE + GNSS state
    const flying = world.drones.filter(d => d.phase === 'CRUISE' && (d.status === 'MISSION' || d.status === 'LOST_LINK'));
    for (const d of flying) {
      const Ilte = interferenceDbm(d, world.jammers, 'LTE', 1800);
      const lteNoise = -105;
      d.lteNoiseRise = Ilte === -Infinity ? 0 : Math.max(0, dbSum(lteNoise, Ilte) - lteNoise);
      d.lteSinr = A.lte.rsrpAirDbm - (Ilte === -Infinity ? lteNoise : dbSum(lteNoise, Ilte));
      const inCellOutage = world.cellOutages.some(c => c.active && Math.hypot(d.x - c.x, d.y - c.y) <= c.radiusM);
      d.lte = !world.lteNetworkUp ? 'NETWORK_DOWN'
        : inCellOutage ? 'CELL_DOWN'
        : d.lteSinr < A.lte.minSinrDb ? 'JAMMED' : 'OK';

      const N = noiseFloorDbm(A);
      const Idect = interferenceDbm(d, world.jammers, 'DECT', A.freqMHz);
      d.dectNoiseRise = Idect === -Infinity ? 0 : Math.max(0, dbSum(N, Idect) - N);

      const Ign = interferenceDbm(d, world.jammers, 'GNSS', 1575);
      d.gnssJs = Ign === -Infinity ? -99 : Ign - A.gnss.signalDbm;
      const spoofer = world.spoofers.find(s => s.active && Math.hypot(d.x - s.x, d.y - s.y) <= s.radiusM);
      const prevGnss = d.gnss;
      d.gnss = d.gnssJs > A.gnss.jsToleranceDb ? 'JAMMED' : spoofer ? 'SPOOFED' : 'OK';
      if (d.gnss !== prevGnss) {
        if (d.gnss === 'JAMMED') log(world, 'WARN', `${d.id} lost GNSS (interference). Navigating on inertial/visual odometry.`);
        if (d.gnss === 'OK' && prevGnss !== 'OK') log(world, 'OK', `${d.id} GNSS fix restored.`);
      }

      // Inertial/visual odometry runs in parallel; its error grows with time since the last trusted fix.
      if (d.gnss === 'OK') d.noFixS = 0; else d.noFixS = (d.noFixS || 0) + dt;
      const insErr = 2 + A.nav.insDriftMps * d.noFixS;
      if (d.gnss === 'JAMMED') {
        d.navErrM = insErr;
      } else if (d.gnss === 'SPOOFED') {
        d.spoofOffsetM += spoofer.driftMps * dt;
        if (world.spoofCheck && !d.spoofDetected && d.spoofOffsetM > A.nav.spoofDetectM) {
          d.spoofDetected = true;
          log(world, 'WARN', `${d.id} GNSS disagrees with inertial by ${d.spoofOffsetM.toFixed(0)} m. Fix rejected (possible spoofing).`);
        }
        // Before detection the autopilot follows the fake fix; after, it falls back to the inertial solution.
        d.navErrM = d.spoofDetected ? insErr : Math.max(insErr, d.spoofOffsetM);
      } else {
        d.navErrM = Math.max(2, d.navErrM - 2 * dt);
        d.spoofOffsetM = 0; d.spoofDetected = false;
      }

      if (d.navErrM > A.nav.navLimitM && d.status !== 'CONTINGENCY') {
        d.status = 'CONTINGENCY';
        log(world, 'CRIT', `${d.id} position uncertainty ${d.navErrM.toFixed(0)} m > ${A.nav.navLimitM} m. Contingency landing.`);
      }
    }

    // 6c. backup network routing
    const airborne = flying.filter(d => d.status !== 'CONTINGENCY');
    let sp = null;
    if (world.backupEnabled) {
      const nodes = [world.control, ...world.groundStations, ...airborne];
      const graph = buildGraph(nodes, world.jammers, A);
      sp = shortestPaths(graph, A);
      world.links = graph.links;
    } else {
      world.links = [];
    }

    // 6d. C2 decision per drone: LTE first, backup second
    for (const d of airborne) {
      const prevLink = d.link;
      if (d.lte === 'OK') { d.link = 'LTE'; d.path = null; d.pathCapKbps = 0; }
      else {
        const p = sp ? pathTo(sp, d.id) : null;
        if (p) { d.link = 'BACKUP'; d.path = p; d.pathCapKbps = p.capKbps; }
        else { d.link = 'NONE'; d.path = null; d.pathCapKbps = 0; }
      }
      if (d.link !== prevLink) {
        if (d.link === 'BACKUP') log(world, 'WARN', `${d.id} LTE unavailable. C2 via DECT NR+ backup (${d.path.dectHops} hop${d.path.dectHops > 1 ? 's' : ''}, ~${Math.round(d.pathCapKbps)} kbit/s).`);
        else if (d.link === 'NONE') log(world, 'CRIT', `${d.id} no command link (LTE ${d.lte.toLowerCase().replace('_', ' ')}, no backup path).`);
        else if (d.link === 'LTE' && prevLink !== 'LTE' && prevLink !== 'GROUND') log(world, 'OK', `${d.id} back on LTE.`);
      }

      if (d.link === 'NONE') {
        d.noLinkS += dt;
        if (d.noLinkS >= A.ops.lostLinkTimeoutS && d.status === 'MISSION') {
          d.status = 'LOST_LINK';
          world.stats.lostLinkEvents++;
          log(world, 'CRIT', `${d.id} lost link for ${A.ops.lostLinkTimeoutS}s. Running pre-programmed lost-link procedure (assumed: continue to destination).`);
        }
      } else {
        d.noLinkS = 0;
        if (d.status === 'LOST_LINK') { d.status = 'MISSION'; log(world, 'OK', `${d.id} link restored, pilot back in control.`); }
      }

      world.stats.totalSeconds += dt;
      if (d.link !== 'NONE') world.stats.c2Seconds += dt;
      if (d.link === 'BACKUP') world.stats.backupSeconds += dt;
      d.diagnosis = diagnose(d, world);
    }
    for (const d of world.drones) {
      if (!airborne.includes(d)) {
        d.link = d.phase === 'DWELL' ? 'GROUND' : 'NONE';
        d.path = null; d.pathCapKbps = 0;
        d.diagnosis = d.phase === 'DWELL' ? 'On the ground' : d.status === 'LANDED_OFFSITE' ? 'Landed off-site' : d.status === 'CONTINGENCY' ? 'Contingency landing' : '-';
      }
    }
    return world;
  }

  /* ------------------------------------------------------------------ *
   * 7. RULE-BASED LINK DIAGNOSIS
   *    Tells the pilot WHY a link is degraded. Plain rules, no machine learning.
   *    Uses only quantities a real radio reports: link status, in-band noise rise,
   *    GNSS jammer-to-signal estimate, GNSS vs inertial disagreement.
   * ------------------------------------------------------------------ */
  function diagnose(d, world) {
    const findings = [];
    const lteDown = d.lte !== 'OK';
    const lteNoise = d.lteNoiseRise > 6;
    const dectNoise = d.dectNoiseRise > 6;
    if (lteDown) {
      const airborne = world.drones.filter(x => x.phase === 'CRUISE' && x.status !== 'LANDED_OFFSITE');
      const allDown = airborne.length > 1 && airborne.every(x => x.lte !== 'OK');
      if (lteNoise && dectNoise) findings.push('Wideband RF interference (LTE + backup band)');
      else if (lteNoise) findings.push('RF interference on LTE');
      else if (allDown) findings.push('Mobile network outage (all drones)');
      else findings.push('Local cell outage / coverage gap');
    } else if (dectNoise) {
      findings.push('Interference on backup band');
    }
    if (d.gnss === 'JAMMED') findings.push('GNSS interference (no fix)');
    if (d.gnss === 'SPOOFED' && d.spoofDetected) findings.push('GNSS inconsistent with inertial (possible spoofing)');
    return findings.length ? findings.join(' · ') : 'Nominal';
  }

  /* ------------------------------------------------------------------ *
   * 8. PLANNING: coverage of the corridor by ground stations alone
   * ------------------------------------------------------------------ */
  function analyzeCoverage(world, { stepM = 100, withJammers = false } = {}) {
    const A = world.A;
    const jammers = withJammers ? world.jammers : [];
    const results = [];
    let okTotal = 0, nTotal = 0;
    for (const route of ROUTES) {
      const g = routeGeom(route);
      const n = Math.max(2, Math.ceil(g.len / stepM));
      const samples = [];
      for (let i = 0; i <= n; i++) {
        const f = i / n;
        const fromEnd = Math.min(f, 1 - f) * g.len;
        if (fromEnd < 400) continue; // take-off/landing at a site: on the ground station's doorstep
        const probe = { id: '__probe', kind: 'drone', x: g.a.x + (g.b.x - g.a.x) * f, y: g.a.y + (g.b.y - g.a.y) * f, alt: A.ops.cruiseAltM };
        const graph = buildGraph([world.control, ...world.groundStations, probe], jammers, A);
        const sp = shortestPaths(graph, A);
        const p = pathTo(sp, '__probe');
        const ok = !!p && p.capKbps >= A.demandKbps.c2 + A.demandKbps.telemetry;
        samples.push({ f, km: (f * g.len) / 1000, x: probe.x, y: probe.y, ok, capKbps: p ? p.capKbps : 0, hops: p ? p.dectHops : 0 });
      }
      const ok = samples.filter(s => s.ok).length;
      okTotal += ok; nTotal += samples.length;
      const gaps = [];
      let open = null;
      for (const s of samples) {
        if (!s.ok && !open) open = { fromKm: s.km, toKm: s.km };
        else if (!s.ok && open) open.toKm = s.km;
        else if (s.ok && open) { gaps.push(open); open = null; }
      }
      if (open) gaps.push(open);
      results.push({ route: route.id, name: route.name, lengthKm: g.len / 1000, coveredPct: samples.length ? (100 * ok) / samples.length : 0, gaps, samples });
    }
    return { routes: results, coveredPct: nTotal ? (100 * okTotal) / nTotal : 0 };
  }

  /** Greedy placement of extra ground stations (with wired backhaul) to close coverage gaps. */
  function planGroundStations(world, { maxAdd = 8, candidateStepM = 250 } = {}) {
    const A = world.A;
    const added = [];
    for (let k = 0; k < maxAdd; k++) {
      const cov = analyzeCoverage(world);
      const uncovered = cov.routes.flatMap(r => r.samples.filter(s => !s.ok));
      if (!uncovered.length) break;
      let best = null, bestGain = 0;
      for (const route of ROUTES) {
        const g = routeGeom(route);
        const n = Math.ceil(g.len / candidateStepM);
        for (let i = 1; i < n; i++) {
          const f = i / n;
          const cand = { id: '__cand', kind: 'gs', x: g.a.x + (g.b.x - g.a.x) * f, y: g.a.y + (g.b.y - g.a.y) * f, alt: A.ops.groundStationHeightM, backhaul: true };
          // score: samples newly covered first, then link margin (prefer a station close to the gap)
          let gain = 0, margin = 0;
          for (const s of uncovered) {
            const r = dectLink({ kind: 'drone', x: s.x, y: s.y, alt: A.ops.cruiseAltM }, cand, [], A);
            if (r.ok && r.capKbps >= A.demandKbps.c2 + A.demandKbps.telemetry) { gain++; margin += r.sinr - A.dect.minSnrDb; }
          }
          const score = gain * 1000 + margin / Math.max(gain, 1);
          if (gain > 0 && score > bestGain) { bestGain = score; best = cand; }
        }
      }
      if (!best) break;
      const id = `GS-NEW-${world.groundStations.filter(s => !s.site).length + 1}`;
      const gs = { ...best, id, name: `Planned station ${id.slice(-1)} (needs roof/mast, power, wired internet)` };
      world.groundStations.push(gs);
      added.push(gs);
    }
    return added;
  }

  /* ------------------------------------------------------------------ *
   * 9. SCENARIO HELPERS (positions chosen on the corridors)
   * ------------------------------------------------------------------ */
  function pointOnRoute(routeId, f, offsetM = 0) {
    const g = routeGeom(ROUTES.find(r => r.id === routeId));
    const ux = (g.b.x - g.a.x) / g.len, uy = (g.b.y - g.a.y) / g.len;
    return { x: g.a.x + (g.b.x - g.a.x) * f - uy * offsetM, y: g.a.y + (g.b.y - g.a.y) * f + ux * offsetM };
  }

  const SCENARIOS = {
    nominal: {
      title: 'Normal operations',
      apply(w) { w.lteNetworkUp = true; w.cellOutages = []; w.jammers = []; w.spoofers = []; },
    },
    operatorOutage: {
      title: 'Mobile operator outage',
      note: 'The whole LTE network is down, as in the Kyivstar attack (Dec 2023). The most likely serious case.',
      apply(w) { w.lteNetworkUp = false; },
    },
    cellOutage: {
      title: 'Local cell outage',
      note: 'One area loses LTE (cell site failure, power cut, handover trouble at altitude).',
      apply(w) { const p = pointOnRoute('MEN-LAB', 0.5); w.cellOutages = [{ id: 'cell-1', x: p.x, y: p.y, radiusM: 2500, active: true }]; },
    },
    gnssJammer: {
      title: 'GNSS jammer on a road below',
      note: 'Illegal cheap "privacy" jammer in a vehicle (about 1 mW; stronger ones exist). Affects GNSS only.',
      apply(w) { const p = pointOnRoute('SCH-LAB', 0.35, 150); w.jammers = w.jammers.filter(j => j.id !== 'ppd'); w.jammers.push({ id: 'ppd', name: 'GNSS privacy jammer (1 mW)', x: p.x, y: p.y, powerDbm: 0, bands: ['GNSS'], active: true }); },
    },
    wideband: {
      title: 'Deliberate jammer on the radio links',
      note: 'Unlikely in peacetime. A 2 W jammer on LTE and the 1.9 GHz backup band: near it, no link survives and the lost-link procedure takes over. (If it also hit GNSS, every drone within more than 15 km would lose its fix.)',
      apply(w) { const p = pointOnRoute('SCH-LAB', 0.6, 300); w.jammers = w.jammers.filter(j => j.id !== 'wb'); w.jammers.push({ id: 'wb', name: 'Jammer (2 W, LTE + 1.9 GHz)', x: p.x, y: p.y, powerDbm: 33, bands: ['LTE', 'DECT'], active: true }); },
    },
    spoofing: {
      title: 'GNSS spoofing',
      note: 'Least likely for a civil courier. Shown to explain the GNSS-vs-inertial check.',
      apply(w) { const p = pointOnRoute('MEN-LAB', 0.4); w.spoofers = [{ id: 'sp-1', x: p.x, y: p.y, radiusM: 800, driftMps: 2, active: true }]; },
    },
  };

  return {
    ASSUMPTIONS, cloneAssumptions, SITES, ROUTES, FLEET, SCENARIOS,
    toXY, toLL, dist2, dist3, pathLoss, noiseFloorDbm, interferenceDbm,
    dectLink, maxRangeM, buildGraph, shortestPaths, pathTo,
    createWorld, step, diagnose, analyzeCoverage, planGroundStations, pointOnRoute,
  };
});
