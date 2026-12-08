(function (root) {
  'use strict';

  var MIN = 60000;

  // Manhattan avenues run 20 north-south blocks to the mile.
  var METERS_PER_BLOCK = 80.5;

  var DEFAULTS = {
    walkMin: 5,
    prepMin: 5,
    spareMin: 2,
    warnBlocks: 10,
    usualMinutes: 7 * 60 + 40,
    alerts: true
  };

  function first(v) {
    return Array.isArray(v) ? v[0] : v;
  }

  function toMs(iso) {
    if (!iso) return null;
    var t = Date.parse(iso);
    return isNaN(t) ? null : t;
  }

  function errorText(delivery) {
    var keys = ['StopMonitoringDelivery', 'VehicleMonitoringDelivery'];
    for (var i = 0; i < keys.length; i++) {
      var d = first(delivery[keys[i]]);
      if (d && d.ErrorCondition) {
        return d.ErrorCondition.Description || 'MTA error';
      }
    }
    return null;
  }

  // Accepts both the keyless bustime.mta.info/api/stop-for-id payload, which
  // wraps SIRI in {siri: ...}, and the keyed SIRI StopMonitoring payload.
  function parseArrivals(payload, line, direction, destination) {
    var siri = payload && (payload.siri || payload);
    var delivery = siri && siri.Siri && siri.Siri.ServiceDelivery;
    if (!delivery) throw new Error('Unexpected response');
    var err = errorText(delivery);
    if (err) throw new Error(err);

    var sm = first(delivery.StopMonitoringDelivery) || {};
    var visits = sm.MonitoredStopVisit || [];
    var buses = [];
    var wanted = destination ? String(destination).toUpperCase() : '';

    for (var i = 0; i < visits.length; i++) {
      var j = visits[i].MonitoredVehicleJourney;
      if (!j || !j.MonitoredCall) continue;
      if (line && j.LineRef !== line) continue;
      if (direction && String(j.DirectionRef) !== String(direction)) continue;
      var headsign = first(j.DestinationName) || '';
      if (wanted && headsign.toUpperCase().indexOf(wanted) < 0) continue;

      var call = j.MonitoredCall;
      var aimed = toMs(call.AimedArrivalTime) || toMs(call.AimedDepartureTime);
      var expected = toMs(call.ExpectedArrivalTime) || toMs(call.ExpectedDepartureTime);
      var eta = expected || aimed;
      if (!eta) continue;

      var dist = (call.Extensions && call.Extensions.Distances) || {};
      var meters = typeof dist.DistanceFromCall === 'number' ? dist.DistanceFromCall : null;
      var status = [].concat(j.ProgressStatus || []).join(',');
      // A bus still finishing its previous trip reports distance by way of
      // the terminal, so that distance says nothing about blocks up 2 Av.
      var enRoute = !/prevTrip|layover/.test(status);
      var trip = j.FramedVehicleJourneyRef && j.FramedVehicleJourneyRef.DatedVehicleJourneyRef;

      buses.push({
        id: trip || j.VehicleRef || String(eta),
        line: first(j.PublishedLineName) || '',
        destination: headsign,
        aimed: aimed,
        expected: expected,
        eta: eta,
        live: expected !== null,
        lateMin: expected !== null && aimed !== null ? Math.round((expected - aimed) / MIN) : null,
        meters: meters,
        stops: typeof dist.StopsFromCall === 'number' ? dist.StopsFromCall : null,
        blocks: enRoute && meters !== null ? Math.round(meters / METERS_PER_BLOCK) : null,
        enRoute: enRoute,
        recordedAt: toMs(visits[i].RecordedAtTime)
      });
    }

    buses.sort(function (a, b) { return a.eta - b.eta; });
    return { serverTime: toMs(delivery.ResponseTimestamp), buses: buses };
  }

  function plan(bus, now, s) {
    var lastCall = bus.eta - s.walkMin * MIN;
    var leaveAt = lastCall - s.spareMin * MIN;
    var readyAt = leaveAt - s.prepMin * MIN;
    var phase;
    if (now < readyAt) phase = 'relax';
    else if (now < leaveAt) phase = 'ready';
    else if (now < lastCall) phase = 'go';
    else if (now < bus.eta) phase = 'late';
    else phase = 'gone';
    return { readyAt: readyAt, leaveAt: leaveAt, lastCall: lastCall, phase: phase };
  }

  function catchable(bus, now, s) {
    return bus.eta - s.walkMin * MIN >= now;
  }

  // The usual bus only steers the choice during the 90 minutes before it;
  // at any other hour the first catchable bus is the useful one.
  function usualTarget(now, usualMinutes) {
    var d = new Date(now);
    d.setHours(0, usualMinutes, 0, 0);
    var t = d.getTime();
    return t > now && t - now <= 90 * MIN ? t : null;
  }

  function pick(buses, now, s, currentId) {
    var upcoming = buses.filter(function (b) { return b.eta > now; });
    if (!upcoming.length) return null;
    var ok = upcoming.filter(function (b) { return catchable(b, now, s); });
    if (!ok.length) return upcoming[0];

    var target = usualTarget(now, s.usualMinutes);
    if (target === null) return ok[0];

    var gap = function (b) { return Math.abs(b.eta - target); };
    var best = ok.reduce(function (a, b) { return gap(b) < gap(a) ? b : a; });
    var current = ok.filter(function (b) { return b.id === currentId; })[0];
    // Two buses equally far from 7:40 would otherwise trade places on every
    // poll as their predictions drift.
    if (current && gap(current) <= gap(best) + 2 * MIN) return current;
    return best;
  }

  function dueAlerts(bus, p, s, fired) {
    var due = [];
    var add = function (kind) {
      if (!fired[bus.id + ':' + kind]) due.push(kind);
    };
    if (p.phase === 'gone') return due;
    if (p.phase === 'ready' && s.prepMin > 0) add('ready');
    if (p.phase === 'go' || p.phase === 'late') add('leave');
    if (bus.live && bus.blocks !== null && bus.blocks <= s.warnBlocks) add('near');
    return due;
  }

  function wholeMinutes(ms) {
    return Math.max(0, Math.floor(ms / MIN));
  }

  function clockTime(ms) {
    var d = new Date(ms);
    var h = d.getHours() % 12 || 12;
    var m = d.getMinutes();
    return h + ':' + (m < 10 ? '0' : '') + m;
  }

  function lateness(bus) {
    if (!bus.live) return 'scheduled';
    if (bus.lateMin === null) return 'live';
    if (bus.lateMin >= 1) return bus.lateMin + ' min late';
    if (bus.lateMin <= -1) return -bus.lateMin + ' min early';
    return 'on time';
  }

  // A rehearsal feed: one late bus coming down 2 Av at 12 km/h, two behind it.
  function simPayload(now, t0) {
    var iso = function (ms) { return new Date(ms).toISOString(); };
    var visit = function (n, etaMin, lateMin, live) {
      var eta = t0 + etaMin * MIN;
      var meters = Math.max(0, (eta - now) / 1000 * 3.3);
      var call = {
        AimedArrivalTime: iso(eta - lateMin * MIN),
        Extensions: { Distances: { DistanceFromCall: meters, StopsFromCall: Math.round(meters / 230) } }
      };
      if (live) call.ExpectedArrivalTime = iso(eta);
      return {
        RecordedAtTime: iso(now),
        MonitoredVehicleJourney: {
          LineRef: 'MTA NYCT_M15',
          DirectionRef: '1',
          PublishedLineName: 'M15',
          DestinationName: 'SOUTH FERRY via 2 AV',
          FramedVehicleJourneyRef: { DatedVehicleJourneyRef: 'SIM_' + n },
          MonitoredCall: call
        }
      };
    };
    var visits = [visit(1, 14, 3, true), visit(2, 23, 0, true), visit(3, 33, 0, false)]
      .filter(function (v) { return toMs(v.MonitoredVehicleJourney.MonitoredCall.AimedArrivalTime) > now - 10 * MIN; });
    return {
      Siri: {
        ServiceDelivery: {
          ResponseTimestamp: iso(now),
          StopMonitoringDelivery: [{ MonitoredStopVisit: visits }]
        }
      }
    };
  }

  var api = {
    MIN: MIN,
    DEFAULTS: DEFAULTS,
    parseArrivals: parseArrivals,
    plan: plan,
    catchable: catchable,
    usualTarget: usualTarget,
    pick: pick,
    dueAlerts: dueAlerts,
    wholeMinutes: wholeMinutes,
    clockTime: clockTime,
    lateness: lateness,
    simPayload: simPayload
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.M15Core = api;
})(this);
