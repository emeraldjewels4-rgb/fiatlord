/*
 * Shared server-sent-events client for the web9999 and mining pages.
 *
 * The host has no push source: live.php is a bounded cache relay. This file
 * owns the one connection, its reconnect/backoff, the quiet-feed watchdog and
 * the offline/hidden-tab behaviour so both pages do not carry separate copies.
 * A page supplies only the snapshot handler and its two wording choices.
 */
(function (global) {
  'use strict';

  function start(options) {
    if (!options || !options.url) throw new Error('FatlordLive.start needs a url');
    var staleMs = Number(options.staleMs) > 0 ? Number(options.staleMs) : 45_000;
    var onState = typeof options.onState === 'function' ? options.onState : function () {};
    var onSnapshot = typeof options.onSnapshot === 'function' ? options.onSnapshot : function () {};
    var offlineText = typeof options.offlineText === 'function'
      ? options.offlineText
      : function () { return options.offlineText || 'offline — last snapshot'; };
    var reconnectText = typeof options.reconnectText === 'function'
      ? options.reconnectText
      : function (delay) { return 'reconnecting in ' + Math.ceil(delay / 1000) + 's — last snapshot'; };

    var source = null;
    var attempt = 0;
    var reconnectTimer = null;
    var watchdog = null;
    var revision = null;
    var stopped = false;

    function state(text, tone) {
      try {
        onState(text, tone);
      } catch (error) {
        // A page's badge code must not take down the stream.
      }
    }

    function clearWatchdog() {
      if (watchdog !== null) {
        clearTimeout(watchdog);
        watchdog = null;
      }
    }

    function armWatchdog() {
      clearWatchdog();
      watchdog = setTimeout(function () {
        watchdog = null;
        if (stopped || !source || !navigator.onLine) return;
        state(options.staleText || 'stale — no update from the live feed', 'warn');
      }, staleMs);
    }

    function closeSource() {
      if (!source) return;
      source.close();
      source = null;
      clearWatchdog();
    }

    function schedule(delay) {
      clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(function () {
        reconnectTimer = null;
        connect();
      }, delay);
    }

    function connect() {
      if (stopped || source) return;
      if (document.visibilityState === 'hidden') return;
      if (!('EventSource' in global)) {
        state('live updates unavailable — loaded once', 'warn');
        return;
      }
      if (!navigator.onLine) {
        state(offlineText(), 'bad');
        return;
      }

      source = new EventSource(options.url);
      var current = source;
      current.onopen = function () {
        if (source !== current) return;
        attempt = 0;
        armWatchdog();
        state('live', 'ok');
      };
      current.addEventListener('snapshot', function (event) {
        if (source !== current) return;
        armWatchdog();
        var snapshot;
        try {
          snapshot = JSON.parse(event.data);
        } catch (error) {
          return;
        }
        if (!snapshot || snapshot.ok !== true) return;
        if (snapshot.revision && snapshot.revision === revision) return;
        revision = snapshot.revision || null;
        try {
          onSnapshot(snapshot);
        } catch (error) {
          // The data is still valid for the badge even if one page render fails.
        }
        if (snapshot.stale) {
          var failed = Object.keys(snapshot.errors || {});
          state(
            'stale — ' + (failed.length ? failed.join(', ') + ' did not refresh' : 'last good reading'),
            'warn',
          );
        } else if (typeof options.telemetryStale === 'function' && options.telemetryStale(snapshot)) {
          state(options.telemetryStaleText || 'stream live · telemetry stale', 'warn');
        } else {
          var when = snapshot.generatedAt
            ? new Date(snapshot.generatedAt).toLocaleTimeString()
            : 'now';
          state('live · ' + when, 'ok');
        }
      });
      current.addEventListener('ping', function () {
        if (source === current) armWatchdog();
      });
      current.addEventListener('bye', function (event) {
        if (source !== current) return;
        var reason = 'rotate';
        var retryMs = 250;
        try {
          var bye = JSON.parse(event.data || '{}');
          if (bye && bye.reason) reason = String(bye.reason);
          if (bye && Number(bye.retryMs) > 0) retryMs = Number(bye.retryMs);
        } catch (error) {
          // Keep the rotation default.
        }
        closeSource();
        schedule(Math.max(250, Math.min(30_000, retryMs)));
        if (reason === 'busy') {
          state('reconnecting in ' + Math.ceil(Math.max(250, Math.min(30_000, retryMs)) / 1000) + 's — server busy', 'warn');
        }
      });
      current.onerror = function () {
        if (source !== current) return;
        closeSource();
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
        if (stopped) return;
        if (!navigator.onLine) {
          state(offlineText(), 'bad');
          return;
        }
        var delay = Math.min(30_000, 1_000 * Math.pow(2, Math.min(attempt, 5))) + Math.floor(Math.random() * 250);
        attempt += 1;
        state(reconnectText(delay), 'warn');
        schedule(delay);
      };
    }

    function stop() {
      stopped = true;
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
      closeSource();
    }

    function offline() {
      closeSource();
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
      clearWatchdog();
      state(offlineText(), 'bad');
    }

    function online() {
      attempt = 0;
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
      connect();
    }

    function visibility() {
      if (document.visibilityState === 'hidden') {
        closeSource();
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
        return;
      }
      if (!source) {
        attempt = 0;
        connect();
      }
    }

    global.addEventListener('online', online);
    global.addEventListener('offline', offline);
    global.addEventListener('pagehide', stop);
    global.addEventListener('pageshow', function () {
      if (!stopped) return;
      stopped = false;
      attempt = 0;
      connect();
    });
    document.addEventListener('visibilitychange', visibility);

    return { connect: connect, stop: stop };
  }

  global.FatlordLive = { start: start };
})(window);
