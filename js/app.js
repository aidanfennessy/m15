(function () {
  'use strict';

  var C = window.M15Core;
  var CFG = window.M15_CONFIG;
  var MIN = C.MIN;

  var POLL_MS = 30000;
  var STALE_MS = 90000;
  var STORE_KEY = 'm15flip.settings';

  var $ = function (id) { return document.getElementById(id); };

  var simMatch = /[?&]sim(?:=(\d+))?/.exec(location.search);
  var simSpeed = simMatch ? Number(simMatch[1] || 30) : 0;
  var t0 = Date.now();

  // Packaged KaiOS 3 apps are served from http://<id>.localhost, where the
  // soft keys belong to the app. In the phone's browser they belong to the
  // browser, so the labels name the digit keys instead.
  var packaged = /\.localhost$/.test(location.hostname);

  var settings = loadSettings();
  var buses = [];
  var lastOk = 0;
  var lastError = '';
  var loading = false;
  var skew = 0;
  var trackedId = null;
  var manualId = null;
  var fired = {};
  var view = 'main';
  var fieldIndex = 0;
  var audio = null;
  var alertTimer = null;
  var toastTimer = null;
  var screenLock = null;

  var minutes = function (v) { return v + ' min'; };
  var FIELDS = [
    { key: 'walkMin', label: 'Walk to stop', min: 1, max: 30, step: 1, fmt: minutes },
    { key: 'prepMin', label: 'Get ready', min: 0, max: 30, step: 1, fmt: minutes },
    { key: 'spareMin', label: 'Spare at stop', min: 0, max: 10, step: 1, fmt: minutes },
    { key: 'warnBlocks', label: 'Warn at', min: 1, max: 40, step: 1, fmt: function (v) { return v + ' blocks'; } },
    { key: 'usualMinutes', label: 'Usual bus', min: 0, max: 1435, step: 5, fmt: function (v) {
      var d = new Date(); d.setHours(0, v, 0, 0);
      return C.clockTime(d.getTime()) + (v < 720 ? ' am' : ' pm');
    } },
    { key: 'alerts', label: 'Alerts', toggle: true, fmt: function (v) { return v ? 'On' : 'Off'; } },
    { action: 'test', label: 'Test alert' }
  ];

  function loadSettings() {
    var s = {};
    var saved = {};
    try { saved = JSON.parse(localStorage.getItem(STORE_KEY)) || {}; } catch (e) {}
    Object.keys(C.DEFAULTS).forEach(function (k) {
      s[k] = typeof saved[k] === typeof C.DEFAULTS[k] ? saved[k] : C.DEFAULTS[k];
    });
    return s;
  }

  function saveSettings() {
    try { localStorage.setItem(STORE_KEY, JSON.stringify(settings)); } catch (e) {}
  }

  function now() {
    if (simSpeed) return t0 + (Date.now() - t0) * simSpeed;
    return Date.now() + skew;
  }

  function feedUrl() {
    if (CFG.apiKey) {
      return 'https://bustime.mta.info/api/siri/stop-monitoring.json?version=2' +
        '&key=' + encodeURIComponent(CFG.apiKey) +
        '&MonitoringRef=' + encodeURIComponent(CFG.stopId.replace(/^MTA_/, '')) +
        '&LineRef=' + encodeURIComponent(CFG.line) +
        '&DirectionRef=' + encodeURIComponent(CFG.direction) +
        '&MaximumStopVisits=8';
    }
    return 'https://bustime.mta.info/api/stop-for-id?stopId=' + encodeURIComponent(CFG.stopId);
  }

  function accept(payload) {
    var parsed = C.parseArrivals(payload, CFG.line, CFG.direction, CFG.destination);
    buses = parsed.buses;
    lastOk = Date.now();
    lastError = '';
    if (!simSpeed && parsed.serverTime) {
      var gap = parsed.serverTime - Date.now();
      // The MTA's CDN serves responses up to 30 s old, so only a larger gap
      // shows that the phone's clock is wrong.
      skew = Math.abs(gap) > 60000 ? gap : 0;
    }
  }

  function fail(message) {
    lastError = message;
    render();
  }

  function refresh() {
    if (simSpeed) {
      accept(C.simPayload(now(), t0));
      return;
    }
    if (loading) return;
    loading = true;
    var xhr = new XMLHttpRequest();
    xhr.open('GET', feedUrl());
    xhr.timeout = 15000;
    xhr.onload = function () {
      loading = false;
      if (xhr.status !== 200) return fail('MTA error ' + xhr.status);
      try {
        accept(JSON.parse(xhr.responseText));
        render();
      } catch (e) {
        fail(e.message);
      }
    };
    xhr.onerror = xhr.ontimeout = function () {
      loading = false;
      fail('No connection');
    };
    xhr.send();
  }

  function find(id) {
    for (var i = 0; i < buses.length; i++) if (buses[i].id === id) return buses[i];
    return null;
  }

  function tracked(t) {
    // After "leave now" she is walking to this bus; the next catchable bus
    // must not replace it before the blocks-away warning has had its turn.
    var committed = trackedId && fired[trackedId + ':leave'] ? trackedId : null;
    var hold = manualId || committed;
    if (hold) {
      var b = find(hold);
      if (b && b.eta > t - MIN) return b;
    }
    manualId = null;
    return C.pick(buses, t, settings, trackedId);
  }

  function countText(ms) {
    var n = C.wholeMinutes(ms);
    return n < 1 ? '<1 min' : n + ' min';
  }

  function whereText(bus) {
    if (!bus.enRoute) return 'Not on its way yet';
    if (bus.blocks === null) return '';
    if (bus.blocks < 1) return 'At the stop';
    return bus.blocks + (bus.blocks === 1 ? ' block away' : ' blocks away');
  }

  function setText(id, text) {
    var el = $(id);
    if (el.textContent !== text) el.textContent = text;
  }

  function renderHero(bus, p, t) {
    var action;
    var count;
    if (p.phase === 'relax') {
      action = settings.prepMin > 0 ? 'GET READY IN' : 'LEAVE IN';
      count = countText(p.readyAt - t);
    } else if (p.phase === 'ready') {
      action = 'LEAVE IN';
      count = countText(p.leaveAt - t);
    } else if (p.phase === 'go') {
      action = 'LEAVE NOW · BUS IN';
      count = countText(bus.eta - t);
    } else if (p.phase === 'late') {
      action = 'HURRY · BUS IN';
      count = countText(bus.eta - t);
    } else {
      action = 'BUS IS DUE';
      count = 'now';
    }
    setText('action', action);
    setText('count', count);
    setText('detail1', 'Bus ' + C.clockTime(bus.eta) + ' · ' + C.lateness(bus));
    var where = whereText(bus);
    setText('detail2', (where ? where + ' · ' : '') + 'walk ' + settings.walkMin + ' min');
  }

  function renderList(bus, t) {
    var upcoming = buses.filter(function (b) { return b.eta > t - MIN; });
    var sel = bus ? upcoming.indexOf(bus) : -1;
    var rows = upcoming.slice(Math.max(0, sel - 1));
    var list = $('list');
    while (list.firstChild) list.removeChild(list.firstChild);
    rows.forEach(function (b) {
      var li = document.createElement('li');
      if (b === bus) li.className = 'sel';
      else if (!C.catchable(b, t, settings)) li.className = 'miss';
      var cell = function (cls, text) {
        var span = document.createElement('span');
        span.className = cls;
        span.textContent = text;
        li.appendChild(span);
      };
      cell('t', C.clockTime(b.eta));
      cell('m', C.wholeMinutes(b.eta - t) + ' min');
      cell('l', C.lateness(b));
      cell('b', b.blocks === null ? '' : b.blocks + ' blk');
      li.onclick = function () { manualId = b.id; render(); };
      list.appendChild(li);
    });
  }

  function renderStatus() {
    var el = $('status');
    var age = Date.now() - lastOk;
    var bad = !!lastError || (lastOk > 0 && age > STALE_MS);
    var text;
    if (simSpeed) text = 'Rehearsal ×' + simSpeed + ' · not live data';
    else if (!lastOk) text = lastError || 'Loading';
    else if (bad) text = (lastError || 'No update') + ' · data ' + Math.round(age / 1000) + 's old';
    else text = 'Live · updated ' + Math.round(age / 1000) + 's ago';
    if (!settings.alerts) text += ' · alerts off';
    el.className = bad ? 'bad' : '';
    setText('status', text);
  }

  function render() {
    var t = now();
    setText('clock', C.clockTime(t));
    var bus = tracked(t);
    trackedId = bus ? bus.id : null;

    if (bus) {
      var p = C.plan(bus, t, settings);
      $('main').className = 'screen phase-' + p.phase;
      renderHero(bus, p, t);
      checkAlerts(bus, p, t);
    } else {
      $('main').className = 'screen phase-none';
      setText('action', lastOk ? 'NO BUSES LISTED' : (lastError ? 'NO CONNECTION' : 'LOADING'));
      setText('count', '–');
      setText('detail1', ' ');
      setText('detail2', 'walk ' + settings.walkMin + ' min');
    }
    renderList(bus, t);
    renderStatus();
    setText('sk-center', (packaged ? '' : '5 ') + (settings.alerts ? 'Alerts on' : 'Alerts off'));
  }

  function checkAlerts(bus, p, t) {
    var due = C.dueAlerts(bus, p, settings, fired);
    if (!due.length) return;
    due.forEach(function (kind) { fired[bus.id + ':' + kind] = true; });
    if (!settings.alerts) return;

    var busTime = C.clockTime(bus.eta);
    if (due.indexOf('leave') >= 0) {
      showAlert('leave', 'LEAVE NOW', 'Bus ' + busTime + ' · ' + countText(bus.eta - t) + ' away');
    } else if (due.indexOf('near') >= 0) {
      showAlert('near', 'Bus ' + whereText(bus).toLowerCase(), 'Arrives ' + busTime);
    } else {
      showAlert('ready', 'Get ready', 'Leave in ' + countText(p.leaveAt - t) + ' for the ' + busTime + ' bus');
    }
  }

  function buzz() {
    try { if (navigator.vibrate) navigator.vibrate([400, 150, 400, 150, 400]); } catch (e) {}
    if (!audio || audio.state !== 'running') return;
    var start = audio.currentTime;
    for (var i = 0; i < 3; i++) {
      var osc = audio.createOscillator();
      var gain = audio.createGain();
      osc.type = 'square';
      osc.frequency.value = 1320;
      gain.gain.value = 0.5;
      osc.connect(gain);
      gain.connect(audio.destination);
      osc.start(start + i * 0.3);
      osc.stop(start + i * 0.3 + 0.18);
    }
  }

  function showAlert(kind, title, sub) {
    closeAlert();
    $('alert').className = 'kind-' + kind;
    setText('alert-title', title);
    setText('alert-sub', sub);
    $('alert').hidden = false;
    var rings = 0;
    var ring = function () {
      buzz();
      rings += 1;
      if (rings >= 6) closeAlert();
    };
    ring();
    alertTimer = setInterval(ring, 2500);
  }

  function closeAlert() {
    if (alertTimer) clearInterval(alertTimer);
    alertTimer = null;
    $('alert').hidden = true;
    try { if (navigator.vibrate) navigator.vibrate(0); } catch (e) {}
  }

  function toast(text) {
    var el = $('toast');
    el.textContent = text;
    el.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.hidden = true; }, 1500);
  }

  function unlockAudio() {
    try {
      if (!audio) {
        var Ctx = window.AudioContext || window.webkitAudioContext;
        if (Ctx) audio = new Ctx();
      }
      if (audio && audio.state === 'suspended') audio.resume();
    } catch (e) {}
  }

  function keepAwake() {
    try {
      if (navigator.b2g && navigator.b2g.requestWakeLock) {
        if (!screenLock) screenLock = navigator.b2g.requestWakeLock('screen');
      } else if (navigator.requestWakeLock) {
        if (!screenLock) screenLock = navigator.requestWakeLock('screen');
      } else if (navigator.wakeLock && navigator.wakeLock.request) {
        navigator.wakeLock.request('screen').catch(function () {});
      }
    } catch (e) {}
  }

  function change(field, dir) {
    if (field.action === 'test') {
      showAlert('near', 'Bus ' + settings.warnBlocks + ' blocks away', 'This is a test');
      return;
    }
    if (field.toggle) {
      settings[field.key] = !settings[field.key];
    } else {
      var v = settings[field.key] + dir * field.step;
      settings[field.key] = Math.min(field.max, Math.max(field.min, v));
    }
    saveSettings();
  }

  function renderSettings() {
    var list = $('fields');
    while (list.firstChild) list.removeChild(list.firstChild);
    FIELDS.forEach(function (f, i) {
      var li = document.createElement('li');
      if (i === fieldIndex) li.className = 'sel';
      var label = document.createElement('span');
      label.textContent = f.label;
      li.appendChild(label);
      var pick = function (dir) {
        return function (e) {
          e.stopPropagation();
          fieldIndex = i;
          change(f, dir);
          renderSettings();
        };
      };
      if (f.action) {
        li.onclick = pick(1);
      } else {
        var value = document.createElement('span');
        value.className = 'v';
        var less = document.createElement('b');
        less.textContent = '‹';
        less.onclick = pick(-1);
        var text = document.createElement('span');
        text.textContent = f.fmt(settings[f.key]);
        var more = document.createElement('b');
        more.textContent = '›';
        more.onclick = pick(1);
        value.appendChild(less);
        value.appendChild(text);
        value.appendChild(more);
        li.appendChild(value);
      }
      list.appendChild(li);
      if (i === fieldIndex && li.scrollIntoView) li.scrollIntoView(false);
    });
  }

  function show(name) {
    view = name;
    $('toast').hidden = true;
    $('main').hidden = name !== 'main';
    $('settings').hidden = name !== 'settings';
    if (name === 'settings') renderSettings();
    else render();
  }

  function step(dir) {
    var t = now();
    var upcoming = buses.filter(function (b) { return b.eta > t - MIN; });
    if (!upcoming.length) return;
    var i = upcoming.indexOf(find(trackedId));
    var next = upcoming[Math.min(upcoming.length - 1, Math.max(0, i + dir))];
    manualId = next.id;
    render();
  }

  function toggleAlerts() {
    settings.alerts = !settings.alerts;
    saveSettings();
    toast(settings.alerts ? 'Alerts on' : 'Alerts off');
    render();
  }

  function manualRefresh() {
    toast('Refreshing');
    refresh();
    render();
  }

  var DIGITS = {
    '1': 'SoftLeft', '2': 'ArrowUp', '3': 'SoftRight',
    '4': 'ArrowLeft', '5': 'Enter', '6': 'ArrowRight', '8': 'ArrowDown'
  };

  function mainKey(k) {
    if (k === 'ArrowUp') step(-1);
    else if (k === 'ArrowDown') step(1);
    else if (k === 'ArrowLeft' || k === 'ArrowRight') {
      change(FIELDS[0], k === 'ArrowRight' ? 1 : -1);
      toast('Walk ' + settings.walkMin + ' min');
      render();
    }
    else if (k === 'Enter') toggleAlerts();
    else if (k === 'SoftLeft') show('settings');
    else if (k === 'SoftRight') manualRefresh();
    else return false;
    return true;
  }

  function settingsKey(k) {
    var field = FIELDS[fieldIndex];
    if (k === 'ArrowUp') fieldIndex = (fieldIndex + FIELDS.length - 1) % FIELDS.length;
    else if (k === 'ArrowDown') fieldIndex = (fieldIndex + 1) % FIELDS.length;
    else if (k === 'ArrowLeft') change(field, -1);
    else if (k === 'ArrowRight') change(field, 1);
    else if (k === 'Enter' && field.action) change(field, 1);
    else if (k === 'Enter' || k === 'SoftLeft' || k === 'Backspace') { show('main'); return true; }
    else return false;
    renderSettings();
    return true;
  }

  document.addEventListener('keydown', function (e) {
    unlockAudio();
    if (!$('alert').hidden) {
      closeAlert();
      e.preventDefault();
      return;
    }
    var k = DIGITS[e.key] || e.key;
    var handled = view === 'settings' ? settingsKey(k) : mainKey(k);
    if (handled) e.preventDefault();
  });

  document.addEventListener('click', unlockAudio);
  $('alert').onclick = closeAlert;
  $('sk-left').onclick = function () { show('settings'); };
  $('sk-center').onclick = toggleAlerts;
  $('sk-right').onclick = manualRefresh;
  $('set-done').onclick = function () { show('main'); };

  document.addEventListener('visibilitychange', function () {
    if (document.hidden) return;
    keepAwake();
    refresh();
    render();
  });

  setText('stop', CFG.stopName);
  if (!packaged) {
    setText('sk-left', '1 Setup');
    setText('sk-right', '3 Refresh');
    setText('set-done', '1 Done');
  }

  unlockAudio();
  keepAwake();
  refresh();
  render();

  setInterval(function () {
    if (document.hidden) return;
    if (simSpeed) refresh();
    if (view === 'main') render();
  }, 1000);

  setInterval(function () {
    if (!document.hidden) refresh();
  }, POLL_MS);
})();
