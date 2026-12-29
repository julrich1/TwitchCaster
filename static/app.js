/* TwitchCaster channel list.
 *
 * The server answers /gui/cast/ with 200 and an empty body *before* it does any
 * work — the cast runs in a goroutine — so the response says nothing about
 * whether a stream actually started. Confirmation instead comes from polling
 * /current-stream/{device-id}, which the Go side publishes only once the
 * pipeline is up and segments exist. That is the earliest honest "the picture
 * is arriving" signal available.
 */
(function () {
  'use strict';

  var CAST_TIMEOUT_MS = 45000;   // generous: streamlink + ffmpeg startup on a Pi
  var POLL_MS = 1000;
  var STALE_MS = 60000;          // list older than this → refresh on return
  var REFRESH_TIMEOUT_MS = 10000; // generous: the server calls Twitch to render
  var PROBE_MIN_GAP_MS = 5000;   // focus can fire in bursts; don't re-probe each time
  var RETRY_BASE_MS = 5000;      // first retry after a failed refresh
  var RETRY_MAX_MS = 60000;      // backoff ceiling while the server stays unreachable
  var ERROR_CLEAR_MS = 8000;
  var SEARCH_DEBOUNCE_MS = 350;  // typing settles before we bother Twitch
  var SEARCH_MIN_CHARS = 3;      // the server rejects anything shorter
  var SYNC_STEP_MS = 50;
  var SYNC_MAX_MS = 1000;        // matches maxAudioOffsetMs on the server
  var SYNC_SEND_DELAY_MS = 700;  // each change rebuilds the TV's player; batch taps
  var VOLUME_STEP = 5;           // percentage points per tap
  var ROOM_KEY = 'twitchcaster.room';

  var CAST_URL = document.body.dataset.castUrl || '/gui/cast/';

  var roomsEl = document.getElementById('rooms');
  var onairEl = document.getElementById('onair');
  var onairText = document.getElementById('onairText');
  var syncToggle = document.getElementById('syncToggle');
  var syncToggleLabel = document.getElementById('syncToggleLabel');
  var syncPanel = document.getElementById('syncPanel');
  var syncReset = document.getElementById('syncReset');
  var syncEarlier = document.getElementById('syncEarlier');
  var syncLater = document.getElementById('syncLater');
  var syncValue = document.getElementById('syncValue');
  var volumeEl = document.getElementById('volume');
  var volumeDown = document.getElementById('volumeDown');
  var volumeUp = document.getElementById('volumeUp');
  var volumeValue = document.getElementById('volumeValue');
  var stopBtn = document.getElementById('stopBtn');
  var finderEl = document.getElementById('finder');
  var finderInput = document.getElementById('finderInput');
  var finderToggle = document.getElementById('finderToggle');
  var finderClear = document.getElementById('finderClear');
  var manualEl = document.getElementById('manual');
  var refreshBtn = document.getElementById('refreshBtn');
  var mainEl = document.querySelector('main');
  var searchEl = document.getElementById('searchResults');
  var searchGrid = document.getElementById('searchGrid');
  var searchStatus = document.getElementById('searchStatus');
  var searchTitle = searchEl.querySelector('.section-title');

  // Bumping this cancels any in-flight confirmation poll, so tapping a second
  // card (or Stop) never lets a stale poll overwrite the newer state.
  var castGen = 0;
  var onAirByID = {};   // device ID → login currently published for it
  var offsetByID = {};  // device ID → audio offset in ms (+ = audio later)
  var syncTimers = {};  // device ID → pending save, so taps batch into one
  var volumeByID = {};       // device ID → { level, muted, adjustable }
  var volumePending = {};    // device ID → change tapped in but not yet sent
  var volumeSending = {};    // device ID → a change is on its way to the device
  var volumeTaps = {};       // device ID → tap count, to spot outdated reads
  var lastProbeAt = 0;
  var errorTimer = null;

  // Same idea as castGen, for searches: only the newest one may render.
  var searchGen = 0;
  var searchTimer = null;
  var searchAbort = null;
  var searchCache = {};   // query → fragment HTML, so backspacing is instant

  /* ── helpers ─────────────────────────────────────────────────── */

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  // cards() is every card on the page — followed and searched alike — so cast
  // state (sending / on air / error) lands on whichever one was tapped. The
  // finder's text filter only ever applies to localCards().
  function cards() { return Array.prototype.slice.call(document.querySelectorAll('.card')); }
  function localCards() { return Array.prototype.slice.call(document.querySelectorAll('#grid .card')); }
  function searchCards() { return Array.prototype.slice.call(searchGrid.querySelectorAll('.card')); }
  function roomButtons() { return Array.prototype.slice.call(roomsEl.querySelectorAll('.room')); }
  function selectedRoom() { return roomsEl.querySelector('.room[aria-checked="true"]'); }

  function buzz(pattern) {
    try { if (navigator.vibrate) navigator.vibrate(pattern); } catch (e) { /* unsupported */ }
  }

  function currentStream(id) {
    return fetch('/current-stream/' + id, { cache: 'no-store' })
      .then(function (res) { return res.ok && res.status !== 204 ? res.json() : null; })
      .catch(function () { return null; });
  }

  /* ── rooms ───────────────────────────────────────────────────── */

  function selectRoom(btn) {
    roomButtons().forEach(function (b) { b.setAttribute('aria-checked', String(b === btn)); });
    try { localStorage.setItem(ROOM_KEY, btn.dataset.id); } catch (e) { /* private mode */ }
    openSync(false);
    clearTransmitStates();
    syncCastUI();
    refreshVolume();
    applyFilter();
  }

  function restoreRoom() {
    var buttons = roomButtons();
    if (!buttons.length) return;
    var saved = null;
    try { saved = localStorage.getItem(ROOM_KEY); } catch (e) { /* private mode */ }
    var match = buttons.filter(function (b) { return b.dataset.id === saved; })[0];
    (match || buttons[0]).setAttribute('aria-checked', 'true');
  }

  /* ── card state ──────────────────────────────────────────────── */

  function setBadge(card, text) {
    var label = card.querySelector('.badge-label');
    if (label) label.textContent = text;
  }

  function setCardState(card, state, text) {
    card.classList.remove('is-sending', 'is-onair', 'is-error');
    if (state) card.classList.add('is-' + state);
    var status = card.querySelector('.status');
    if (status) status.textContent = text || '';
  }

  function clearTransmitStates() {
    if (errorTimer) { clearTimeout(errorTimer); errorTimer = null; }
    document.querySelectorAll('.grid').forEach(function (g) { g.classList.remove('is-transmitting'); });
    cards().forEach(function (c) { c.classList.remove('is-sending', 'is-error'); });
  }

  // Rebuilds every piece of cast UI from onAirByID + the selected room, so the
  // same code path serves initial load, a successful cast, Stop, and a refresh.
  function syncCastUI() {
    roomButtons().forEach(function (b) {
      b.classList.toggle('is-casting', !!onAirByID[b.dataset.id]);
    });

    var room = selectedRoom();
    var login = room ? onAirByID[room.dataset.id] : null;

    cards().forEach(function (c) {
      if (c.classList.contains('is-sending') || c.classList.contains('is-error')) return;
      var on = !!login && c.dataset.login === login;
      c.classList.toggle('is-onair', on);
      setBadge(c, on ? 'On air · ' + room.dataset.name : 'Live');
    });

    if (!login || !room) {
      onairEl.hidden = true;
      openSync(false);
      return;
    }
    var card = cards().filter(function (c) { return c.dataset.login === login; })[0];
    onairText.textContent = (card ? card.dataset.name : login) + ' · ';
    var where = document.createElement('span');
    where.className = 'room-name';
    where.textContent = room.dataset.name;
    onairText.appendChild(where);
    onairEl.hidden = false;
    renderSync();
    renderVolume();
  }

  /* ── volume ──────────────────────────────────────────────────── */

  function renderVolume(error) {
    var room = selectedRoom();
    var vol = room && volumeByID[room.dataset.id];
    volumeEl.hidden = !vol || !vol.adjustable;
    if (volumeEl.hidden) return;
    volumeValue.textContent = error || (vol.muted ? 'Muted' : 'Volume ' + vol.level + '%');
    volumeDown.disabled = vol.level <= 0;
    volumeUp.disabled = vol.level >= 100 && !vol.muted;
  }

  function volumeRequest(id, options) {
    return fetch('/gui/volume/' + encodeURIComponent(id), options).then(function (res) {
      if (!res.ok) throw new Error('volume ' + res.status);
      return res.json();
    });
  }

  // Asks the selected room's device, since the TV's own remote changes it too.
  function refreshVolume() {
    var room = selectedRoom();
    var id = room && room.dataset.id;
    if (!id || !onAirByID[id] || volumeSending[id]) return;
    var taps = volumeTaps[id];
    volumeRequest(id, { cache: 'no-store' }).then(function (vol) {
      if (volumeTaps[id] !== taps) return;   // changed since we asked
      volumeByID[id] = vol;
      renderVolume();
    }).catch(function () { /* keep what we last knew */ });
  }

  function nudgeVolume(delta) {
    var room = selectedRoom();
    var vol = room && volumeByID[room.dataset.id];
    if (!vol) return;
    var id = room.dataset.id;
    volumeTaps[id] = (volumeTaps[id] || 0) + 1;
    volumePending[id] = (volumePending[id] || 0) + delta;
    // Show the result right away; the device's answer corrects it.
    volumeByID[id] = {
      level: Math.max(0, Math.min(100, vol.level + delta)),
      muted: vol.muted && delta < 0,
      adjustable: true
    };
    renderVolume();
    sendVolume(id);
  }

  // One request at a time per device: taps made meanwhile add up and go out
  // together when it returns, so they can't overtake each other.
  function sendVolume(id) {
    var delta = volumePending[id];
    if (volumeSending[id] || !delta) return;
    volumePending[id] = 0;
    volumeSending[id] = true;
    volumeRequest(id, {
      method: 'POST',
      body: new URLSearchParams({ delta: delta })
    }).then(function (vol) {
      volumeSending[id] = false;
      if (volumePending[id]) { sendVolume(id); return; }
      volumeByID[id] = vol;
      renderVolume();
    }).catch(function () {
      volumeSending[id] = false;
      volumePending[id] = 0;
      var room = selectedRoom();
      if (room && room.dataset.id === id) renderVolume('Couldn’t change volume');
      setTimeout(refreshVolume, 3000);   // back to the real level
    });
  }

  /* ── audio sync ──────────────────────────────────────────────── */

  function openSync(open) {
    syncPanel.hidden = !open;
    syncToggle.setAttribute('aria-expanded', String(open));
  }

  function renderSync(error) {
    var room = selectedRoom();
    var ms = (room && offsetByID[room.dataset.id]) || 0;
    var offset = ms ? Math.abs(ms) + ' ms ' + (ms > 0 ? 'later' : 'earlier') : '';
    syncValue.textContent = error || (offset ? 'Audio ' + offset : 'Audio sync: default');
    syncToggle.classList.toggle('has-offset', !!ms);
    syncToggleLabel.textContent = 'Audio sync' + (offset ? ', ' + offset : '');
    syncReset.disabled = !ms;
    syncEarlier.disabled = ms <= -SYNC_MAX_MS;
    syncLater.disabled = ms >= SYNC_MAX_MS;
  }

  function setSync(ms) {
    var room = selectedRoom();
    if (!room) return;
    var id = room.dataset.id;
    offsetByID[id] = Math.max(-SYNC_MAX_MS, Math.min(SYNC_MAX_MS, ms));
    renderSync();
    clearTimeout(syncTimers[id]);
    syncTimers[id] = setTimeout(function () {
      fetch('/gui/av-sync/' + encodeURIComponent(id), {
        method: 'POST',
        body: new URLSearchParams({ ms: offsetByID[id] })
      }).then(function (res) {
        if (!res.ok) throw new Error('sync ' + res.status);
        delete syncTimers[id];
      }).catch(function () {
        delete syncTimers[id];
        if (selectedRoom() === room) {
          renderSync('Couldn’t change audio sync');
          openSync(true);
        }
      });
    }, SYNC_SEND_DELAY_MS);
  }

  function nudgeSync(delta) {
    var room = selectedRoom();
    if (room) setSync((offsetByID[room.dataset.id] || 0) + delta);
  }

  // Don't let a poll overwrite a value the user is still tapping in.
  function noteOffset(id, stream) {
    if (!syncTimers[id]) offsetByID[id] = stream.audioOffsetMs || 0;
  }

  function probeRooms() {
    lastProbeAt = Date.now();
    return Promise.all(roomButtons().map(function (b) {
      return currentStream(b.dataset.id).then(function (s) {
        if (s) noteOffset(b.dataset.id, s);
        if (s && s.login) onAirByID[b.dataset.id] = s.login;
        else delete onAirByID[b.dataset.id];
      });
    })).then(function () {
      syncCastUI();
      refreshVolume();
    });
  }

  /* ── casting ─────────────────────────────────────────────────── */

  // Manual casts have no card to annotate, so their progress and failures are
  // reported in the finder's own row instead.
  function setManualStatus(text, isError) {
    if (!text) { renderManual(); return; }
    manualEl.textContent = '';
    var msg = document.createElement('p');
    msg.className = 'manual-msg' + (isError ? ' is-error' : '');
    msg.textContent = text;
    manualEl.appendChild(msg);
    manualEl.hidden = false;
  }

  function failCast(card, roomName, message) {
    document.querySelectorAll('.grid').forEach(function (g) { g.classList.remove('is-transmitting'); });
    if (!card) {
      setManualStatus(message, true);
      errorTimer = setTimeout(function () { setManualStatus(''); }, ERROR_CLEAR_MS);
      return;
    }
    setCardState(card, 'error', message);
    errorTimer = setTimeout(function () {
      setCardState(card, null, '');
      syncCastUI();
    }, ERROR_CLEAR_MS);
  }

  function castChannel(login, card) {
    var room = selectedRoom();
    if (!room || !login) return;
    var id = room.dataset.id;
    var roomName = room.dataset.name;
    var gen = ++castGen;

    buzz(15);
    clearTransmitStates();
    if (card) {
      // Every grid, not just the card's own: with search results on screen the
      // followed list would otherwise stay bright beside the sending card.
      document.querySelectorAll('.grid').forEach(function (g) { g.classList.add('is-transmitting'); });
      setCardState(card, 'sending', 'Sending → ' + roomName);
    } else {
      setManualStatus('Sending ' + login + ' → ' + roomName, false);
    }

    // Remember what the device was publishing first: the seq comparison below
    // is what lets a re-cast of the channel already playing there still confirm.
    currentStream(id).then(function (before) {
      if (gen !== castGen) return;
      return fetch(CAST_URL + encodeURIComponent(login) + '/' + encodeURIComponent(id), { cache: 'no-store' })
        .then(function (res) {
          if (gen !== castGen) return;
          if (!res.ok) {
            failCast(card, roomName, res.status === 404
              ? roomName + ' is not a known device'
              : 'Cast request failed (' + res.status + ') · tap to retry');
            return;
          }
          return confirmCast(login, id, roomName, card, before, gen);
        }, function () {
          if (gen !== castGen) return;
          failCast(card, roomName, 'Server unreachable · tap to retry');
        });
    });
  }

  function confirmCast(login, id, roomName, card, before, gen) {
    var deadline = Date.now() + CAST_TIMEOUT_MS;

    function tick() {
      if (gen !== castGen) return;
      if (Date.now() > deadline) {
        failCast(card, roomName, 'No picture on ' + roomName + ' · tap to retry');
        return;
      }
      return sleep(POLL_MS).then(function () {
        if (gen !== castGen) return;
        return currentStream(id);
      }).then(function (s) {
        if (gen !== castGen) return;
        if (s && s.login === login && (!before || s.seq > before.seq)) {
          buzz([12, 55, 12]);
          onAirByID[id] = login;
          noteOffset(id, s);
          document.querySelectorAll('.grid').forEach(function (g) { g.classList.remove('is-transmitting'); });
          if (card) setCardState(card, null, '');
          else setManualStatus('');
          syncCastUI();
          refreshVolume();
          return;
        }
        return tick();
      });
    }
    return tick();
  }

  function stopCast() {
    var room = selectedRoom();
    if (!room) return;
    castGen++;                       // cancel any confirmation still polling
    var id = room.dataset.id;
    stopBtn.disabled = true;
    fetch('/stop-cast/' + id, { cache: 'no-store' })
      .catch(function () { /* the watchdog will clean up regardless */ })
      .then(function () {
        delete onAirByID[id];
        stopBtn.disabled = false;
        clearTransmitStates();
        cards().forEach(function (c) { c.classList.remove('is-onair'); });
        syncCastUI();
      });
  }

  /* ── finder: filters the list, and casts what it can't find ──── */

  function visibleLocalCards() {
    return localCards().filter(function (c) { return !c.classList.contains('is-hidden'); });
  }

  // Offered only when neither the filter nor the Twitch search turned up the
  // typed channel — while there are matches the user is browsing, not naming a
  // channel, and the row would just be noise. It stays reachable for offline
  // channels, which the live-only search never returns.
  function renderManual() {
    var query = finderInput.value.trim();
    var room = selectedRoom();
    var valid = /^[a-zA-Z0-9_]{2,25}$/.test(query);
    var matches = visibleLocalCards().length;
    var searched = searchCards().some(function (c) {
      return c.dataset.login === query.toLowerCase();
    });

    manualEl.textContent = '';
    if (!valid || matches > 0 || searched || !room) { manualEl.hidden = true; return; }

    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'manual-btn';
    btn.appendChild(document.createTextNode('Cast '));
    var name = document.createElement('strong');
    name.textContent = query;
    btn.appendChild(name);
    btn.appendChild(document.createTextNode(' to ' + room.dataset.name));
    var arrow = document.createElement('span');
    arrow.className = 'arrow';
    arrow.textContent = '→';
    btn.appendChild(arrow);
    btn.addEventListener('click', function () { castChannel(query.toLowerCase(), null); });

    manualEl.appendChild(btn);
    manualEl.hidden = false;
  }

  function applyFilter() {
    var query = finderInput.value.trim();
    var q = query.toLowerCase();
    var all = localCards();
    var shown = 0;

    all.forEach(function (c) {
      var hay = (c.dataset.login + ' ' + c.dataset.name + ' ' + c.dataset.game).toLowerCase();
      var hit = !q || hay.indexOf(q) !== -1;
      c.classList.toggle('is-hidden', !hit);
      if (hit) shown++;
    });

    scheduleSearch(query);
    renderFallbacks(shown, all.length, q);
  }

  // The manual row and the Twitch results both answer "the list doesn't have
  // it", so the plain no-match line only speaks when neither of them does.
  function renderFallbacks(shown, total, q) {
    renderManual();
    var noMatch = document.getElementById('noMatch');
    if (noMatch) {
      noMatch.hidden = !(q && shown === 0 && total > 0 && manualEl.hidden && !searchCards().length);
    }
  }

  /* ── Twitch search: what the local list couldn't answer ───────── */

  // The heading names a group of cards, so it only appears once there are some.
  function setSearchStatus(text) {
    searchStatus.textContent = text || '';
    searchStatus.hidden = !text;
    searchTitle.hidden = !searchCards().length;
  }

  function clearSearch() {
    searchGen++;
    if (searchTimer) { clearTimeout(searchTimer); searchTimer = null; }
    if (searchAbort) { searchAbort.abort(); searchAbort = null; }
    searchGrid.textContent = '';
    setSearchStatus('');
    searchEl.hidden = true;
  }

  function scheduleSearch(query) {
    if (searchTimer) { clearTimeout(searchTimer); searchTimer = null; }
    if (query.length < SEARCH_MIN_CHARS) { clearSearch(); return; }

    var cached = searchCache[query.toLowerCase()];
    if (cached !== undefined) {
      // Claim the generation so a slower request still in flight can't land on
      // top of what we're about to render.
      searchGen++;
      if (searchAbort) { searchAbort.abort(); searchAbort = null; }
      renderSearch(cached, query);
      return;
    }

    searchTimer = setTimeout(function () { runSearch(query); }, SEARCH_DEBOUNCE_MS);
  }

  function runSearch(query) {
    var gen = ++searchGen;
    if (searchAbort) searchAbort.abort();
    searchAbort = typeof AbortController === 'function' ? new AbortController() : null;

    searchEl.hidden = false;
    setSearchStatus('Searching Twitch…');

    fetch('/gui/search?q=' + encodeURIComponent(query), {
      cache: 'no-store',
      signal: searchAbort ? searchAbort.signal : undefined
    }).then(function (res) {
      if (!res.ok) throw new Error('search failed: ' + res.status);
      return res.text();
    }).then(function (html) {
      if (gen !== searchGen) return;
      searchCache[query.toLowerCase()] = html;
      renderSearch(html, query);
    }).catch(function (err) {
      // An aborted request is a newer search taking over, not a failure.
      if (gen !== searchGen || (err && err.name === 'AbortError')) return;
      searchGrid.textContent = '';
      setSearchStatus('Twitch search is unavailable right now.');
      searchEl.hidden = false;
    });
  }

  function renderSearch(html, query) {
    var doc = new DOMParser().parseFromString(html, 'text/html');
    var found = Array.prototype.slice.call(doc.querySelectorAll('.card'));

    // Anyone already in the followed list is on screen above; showing them
    // twice just makes the results look padded.
    var known = {};
    localCards().forEach(function (c) { known[c.dataset.login] = true; });

    searchGrid.textContent = '';
    found.forEach(function (c) {
      if (known[c.dataset.login]) return;
      searchGrid.appendChild(document.importNode(c, true));
    });

    var count = searchCards().length;
    var localMatches = visibleLocalCards().length;

    // Coming up empty is only worth saying when the list didn't answer either;
    // otherwise the user already has what they were looking for.
    if (!count && localMatches) {
      searchEl.hidden = true;
      setSearchStatus('');
    } else {
      searchEl.hidden = false;
      setSearchStatus(count ? '' : 'Nobody live on Twitch matches “' + query + '”.');
    }

    renderUptimes();
    syncCastUI();
    renderFallbacks(localMatches, localCards().length, query.toLowerCase());
  }

  function toggleFinder(open) {
    finderEl.hidden = !open;
    finderToggle.setAttribute('aria-expanded', String(open));
    if (open) {
      finderInput.focus();
    } else {
      finderInput.value = '';
      applyFilter();
    }
  }

  /* ── uptime ──────────────────────────────────────────────────── */

  function formatUptime(iso) {
    if (!iso) return '';
    var started = Date.parse(iso);
    if (isNaN(started)) return '';
    var minutes = Math.floor((Date.now() - started) / 60000);
    if (minutes < 0) return '';
    if (minutes < 60) return minutes + 'm';
    return Math.floor(minutes / 60) + 'h ' + (minutes % 60) + 'm';
  }

  function renderUptimes() {
    document.querySelectorAll('.uptime').forEach(function (el) {
      el.textContent = formatUptime(el.dataset.started);
    });
  }

  /* ── refresh ─────────────────────────────────────────────────── */

  var refreshing = false;
  // When the list was last known good. The server stamps its render time into
  // <body>, so HTML replayed from the browser's HTTP cache ages correctly
  // instead of counting as fresh just because this script re-ran. Clamped to
  // now: a server clock running ahead must not push freshness into the future.
  var listFreshAt = Math.min(Date.now(),
    parseInt(document.body.dataset.renderedAt, 10) || Date.now());

  var retryDelayMs = RETRY_BASE_MS;
  var retryTimer = null;

  // A refresh that fails (wifi still re-associating after wake, server mid-
  // restart) used to fail silently and stay failed until the next lifecycle
  // event. Retry on a doubling backoff while the page is visible; a successful
  // refresh resets it. A retry that lands while hidden just skips — the
  // visibilitychange on return triggers the refetch instead.
  function scheduleRetry() {
    if (retryTimer) return;
    retryTimer = setTimeout(function () {
      retryTimer = null;
      if (!document.hidden) refreshList();
    }, retryDelayMs);
    retryDelayMs = Math.min(retryDelayMs * 2, RETRY_MAX_MS);
  }

  function refreshList() {
    if (refreshing) return Promise.resolve();
    refreshing = true;
    refreshBtn.classList.add('is-spinning');

    // Without a deadline, a request that never settles (dropped wifi, server
    // restarting) leaves `refreshing` stuck true. The guard above then rejects
    // every later refresh for the life of the page and the button spins forever,
    // with a reload the only way out.
    var ctl = new AbortController();
    var expiry = setTimeout(function () { ctl.abort(); }, REFRESH_TIMEOUT_MS);
    var ok = false;

    return fetch(location.href, { cache: 'no-store', headers: { Accept: 'text/html' }, signal: ctl.signal })
      .then(function (res) {
        // A 401 login page or the /auth/twitch bounce means the session or the
        // Twitch token needs attention — hand the whole page over to the server.
        if (!res.ok || res.redirected) { ok = true; location.reload(); return null; }
        return res.text();
      })
      .then(function (html) {
        if (html === null) return;
        var doc = new DOMParser().parseFromString(html, 'text/html');
        var freshMain = doc.querySelector('main');
        if (!freshMain) { location.reload(); return; }

        castGen++;                    // any in-flight confirm refers to dead nodes
        mainEl.replaceChildren.apply(
          mainEl,
          Array.prototype.slice.call(document.importNode(freshMain, true).childNodes)
        );

        listFreshAt = Date.now();
        ok = true;
        renderUptimes();
        applyFilter();
        return probeRooms();
      })
      .catch(function () { /* keep the list we already have */ })
      .then(function () {
        clearTimeout(expiry);
        refreshing = false;
        refreshBtn.classList.remove('is-spinning');
        if (ok) {
          retryDelayMs = RETRY_BASE_MS;
          if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
        } else {
          scheduleRetry();
        }
      });
  }

  /* ── wiring ──────────────────────────────────────────────────── */

  roomsEl.addEventListener('click', function (e) {
    var btn = e.target.closest('.room');
    if (btn) selectRoom(btn);
  });

  // Delegated so the handlers survive a refresh swapping out <main>.
  function closestFrom(e, selector) {
    return e.target && e.target.closest ? e.target.closest(selector) : null;
  }

  document.addEventListener('click', function (e) {
    if (closestFrom(e, '#emptyRefresh')) { refreshList(); return; }
    var card = closestFrom(e, '.card');
    if (card) castChannel(card.dataset.login, card);
  });

  document.addEventListener('keydown', function (e) {
    var card = closestFrom(e, '.card');
    if (card && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault();
      castChannel(card.dataset.login, card);
    }
  });

  // Press feedback lands before any network call, so the tap registers
  // instantly even when the server is slow. Cleanup listeners are bound to the
  // card itself so the state can't stick when the finger slides off.
  document.addEventListener('pointerdown', function (e) {
    var card = closestFrom(e, '.card');
    if (!card) return;
    card.classList.add('is-pressed');
    var events = ['pointerup', 'pointercancel', 'pointerleave'];
    var release = function () {
      card.classList.remove('is-pressed');
      events.forEach(function (evt) { card.removeEventListener(evt, release); });
    };
    events.forEach(function (evt) { card.addEventListener(evt, release); });
  });

  stopBtn.addEventListener('click', stopCast);
  volumeDown.addEventListener('click', function () { nudgeVolume(-VOLUME_STEP); });
  volumeUp.addEventListener('click', function () { nudgeVolume(VOLUME_STEP); });
  syncEarlier.addEventListener('click', function () { nudgeSync(-SYNC_STEP_MS); });
  syncLater.addEventListener('click', function () { nudgeSync(SYNC_STEP_MS); });
  syncToggle.addEventListener('click', function () { openSync(syncPanel.hidden); });
  syncReset.addEventListener('click', function () { setSync(0); });
  refreshBtn.addEventListener('click', function () { refreshList(); });
  finderToggle.addEventListener('click', function () { toggleFinder(finderEl.hidden); });
  finderClear.addEventListener('click', function () { toggleFinder(false); });
  finderInput.addEventListener('input', applyFilter);

  finderInput.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') { toggleFinder(false); return; }
    if (e.key !== 'Enter') return;
    e.preventDefault();
    // A unique hit is worth casting wherever it came from — the followed list
    // or the Twitch results.
    var visible = visibleLocalCards().concat(searchCards());
    var typed = finderInput.value.trim();
    var exact = visible.filter(function (c) { return c.dataset.login === typed.toLowerCase(); })[0];
    if (exact) castChannel(exact.dataset.login, exact);
    else if (visible.length === 1) castChannel(visible[0].dataset.login, visible[0]);
    else if (!manualEl.hidden) castChannel(typed.toLowerCase(), null);
  });

  // Coming back to the app has to re-check the world. This used to be gated on
  // hiddenAt, stamped when the page went hidden — but an app frozen or restored
  // without dispatching that event arrives with hiddenAt still 0, so the gate
  // fell through to probeRooms(), which only syncs cast state and never refetches
  // the channel list. Keying off when the list was last known fresh drops the
  // dependency on having caught the outbound event at all.
  function resume() {
    if (document.hidden) return;
    if (Date.now() - listFreshAt > STALE_MS) { refreshList(); return; }
    if (Date.now() - lastProbeAt > PROBE_MIN_GAP_MS) probeRooms();
  }

  document.addEventListener('visibilitychange', resume);
  // visibilitychange alone isn't enough: an installed PWA restored from the
  // back/forward cache can come back without firing it. pageshow does fire on
  // that path, and focus covers switching windows on the desktop, where the page
  // never became hidden in the first place.
  window.addEventListener('pageshow', resume);
  window.addEventListener('focus', resume);
  window.addEventListener('online', resume);
  // Page Lifecycle: a tab unfrozen without a visibility change (frozen while
  // visible) fires only this. Costs nothing to cover.
  document.addEventListener('resume', resume);

  restoreRoom();
  renderUptimes();
  probeRooms();
  // With nobody live, casting by name is the only thing left to do — so put the
  // field in front of the user rather than behind a button.
  if (!localCards().length) toggleFinder(true);
  setInterval(renderUptimes, 60000);
})();
