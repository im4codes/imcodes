/**
 * The local panel's client script, as plain ES2019-level JavaScript in one string (no imports: the page is one document).
 *
 * It is concatenated, in the page, after: `var B = <bootstrap>;`, the shared system-language resolver (shared/ui-locale.ts) and the
 * shared strings table plus `localPanelText` (shared/local-panel-strings.ts). It assumes those names exist and nothing else.
 *
 * Data from the node (host name, ids, labels) is only ever put on the page with `textContent`/attributes, never as markup.
 */
export const LOCAL_PANEL_PAGE_SCRIPT = String.raw`
(function () {
  'use strict';
  var state = null;
  var offline = false;
  var pref = 'system';
  var locale = 'en';
  var currentPage = 'home';
  var pendingAction = null;
  var lastFocus = null;
  var listSignature = '';
  var permSignature = '';
  var permGuideDismissed = false;
  var toastTimer = null;
  var remoteBusyCount = 0;
  var daemonBusyCount = 0;
  var setupBusy = false;
  var setupManualOpen = false;
  var setupRelayEdited = false;
  var setupPrefillDone = false;
  var setupLocalError = '';
  var setupQrBusy = false;
  var claimQrBusy = false;
  var claimLocalError = '';
  var wasUnclaimed = false;
  var wasInSetup = false;
  var loadSeq = 0;
  var appliedLoadSeq = 0;
  var localPwBusy = false;
  var localPwVisible = false;
  var localPwRevealedFromServer = false;
  var localPwRevealedGen = null;
  var localPwRevealReq = null;
  var localPwErrorKey = '';
  var localPwServerError = '';
  var pwRequestSeq = 0;
  var consentBusy = false;
  var activeConsentId = '';
  var SESSION_RELOAD_KEY = 'aidesk-local-session-reload';
  var SESSION_RELOAD_COOLDOWN_MS = 5000;
  var HISTORY_RELOAD_FIELD = '__imcodesPanelReloadAt';
  function isRemoteBusy() { return remoteBusyCount > 0; }
  function isDaemonBusy() { return daemonBusyCount > 0; }

  function $(id) { return document.getElementById(id); }
  function T(key, params) { return localPanelText(locale, key, params); }
  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  // ---- language ---------------------------------------------------------
  function readPref() {
    try { return localStorage.getItem(B.langKey) || UI_LOCALE_FOLLOW_SYSTEM; } catch (e) { return UI_LOCALE_FOLLOW_SYSTEM; }
  }
  function writePref(value) {
    try {
      if (value === UI_LOCALE_FOLLOW_SYSTEM) localStorage.removeItem(B.langKey);
      else localStorage.setItem(B.langKey, value);
    } catch (e) { /* storage unavailable: the choice just is not remembered */ }
  }
  function resolveLocale() { return uiLocaleFromPreference(pref, systemLanguagesOf(navigator)); }

  function applyLocale() {
    document.documentElement.lang = locale;
    var nodes = document.querySelectorAll('[data-t]');
    for (var i = 0; i < nodes.length; i += 1) nodes[i].textContent = T(nodes[i].getAttribute('data-t'));
    var labelled = document.querySelectorAll('[data-t-label]');
    for (var j = 0; j < labelled.length; j += 1) labelled[j].setAttribute('aria-label', T(labelled[j].getAttribute('data-t-label')));
    var titled = document.querySelectorAll('[data-t-title]');
    for (var k = 0; k < titled.length; k += 1) titled[k].setAttribute('title', T(titled[k].getAttribute('data-t-title')));
    var placeholdered = document.querySelectorAll('[data-t-placeholder]');
    for (var p = 0; p < placeholdered.length; p += 1) placeholdered[p].setAttribute('placeholder', T(placeholdered[p].getAttribute('data-t-placeholder')));
    buildLanguageOptions();
  }

  function buildLanguageOptions() {
    var select = $('langSelect');
    select.textContent = '';
    var follow = el('option', '', T('languageSystem'));
    follow.value = UI_LOCALE_FOLLOW_SYSTEM;
    select.appendChild(follow);
    for (var i = 0; i < UI_LOCALES.length; i += 1) {
      var option = el('option', '', UI_LOCALE_AUTONYMS[UI_LOCALES[i]]);
      option.value = UI_LOCALES[i];
      select.appendChild(option);
    }
    select.value = pref;
  }

  // ---- helpers ----------------------------------------------------------
  function fmtId(id) {
    var digits = String(id);
    return /^\d{10}$/.test(digits) ? digits.slice(0, 3) + ' ' + digits.slice(3, 6) + ' ' + digits.slice(6) : digits;
  }
  function fmtDuration(ms) {
    var s = Math.max(0, Math.floor(ms / 1000));
    var h = Math.floor(s / 3600);
    var m = Math.floor((s % 3600) / 60);
    var pad = function (n) { return String(n).padStart(2, '0'); };
    return h ? pad(h) + ':' + pad(m) + ':' + pad(s % 60) : pad(m) + ':' + pad(s % 60);
  }
  function fmtClock(ms) {
    try { return new Date(ms).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' }); }
    catch (e) { return new Date(ms).toLocaleTimeString(); }
  }
  function toast(message) {
    var node = $('toast');
    node.textContent = message;
    node.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { node.hidden = true; }, 2200);
  }
  function renderQrSvg(container, qr) {
    if (!container) return;
    container.textContent = '';
    if (!qr || !qr.qrPath || !qr.qrSize) {
      container.hidden = true;
      return;
    }
    var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 ' + String(qr.qrSize) + ' ' + String(qr.qrSize));
    svg.setAttribute('width', '168');
    svg.setAttribute('height', '168');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-hidden', 'true');
    var path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', String(qr.qrPath));
    path.setAttribute('fill', 'currentColor');
    svg.appendChild(path);
    container.appendChild(svg);
    container.hidden = false;
  }

  // ---- rendering --------------------------------------------------------
  function isRemoteControlLocked() {
    if (!state) return false;
    if (state.localPassword && state.localPassword.remoteControlLocked) return true;
    if (state.connections) {
      for (var i = 0; i < state.connections.length; i += 1) {
        if (state.connections[i] && state.connections[i].mode === B.modes.CONTROL) return true;
      }
    }
    return false;
  }
  function renderStatus() {
    var paused = !!(state && state.paused);
    var remoteLocked = isRemoteControlLocked();
    // Until the node has answered once there is nothing true to say about the state.
    $('statusPill').hidden = !state && !offline;
    var live = state ? state.connections.length : 0;
    var controlling = false;
    if (state) for (var i = 0; i < state.connections.length; i += 1) if (state.connections[i].mode === B.modes.CONTROL) controlling = true;
    var pill = $('statusPill');
    var cls = offline ? 'pill' : paused ? 'pill paused' : live ? 'pill busy' : 'pill online';
    pill.className = cls;
    $('statusText').textContent = offline ? T('statusOffline') : paused ? T('statusPaused') : live ? T('statusBusy') : T('statusOnline');
    $('pausedBanner').hidden = !paused || offline;
    $('offlineBanner').hidden = !offline;
    // The node is fine but cannot reach its server: say which address and why (host and reason only; the node sends nothing else).
    var serverConnection = state && state.serverConnection ? state.serverConnection : null;
    $('serverBanner').hidden = !serverConnection || offline;
    if (serverConnection) {
      var reasonKeys = { tcp_timeout: 'reasonTimeout', refused: 'reasonRefused', dns: 'reasonDns', tls: 'reasonTls', reset: 'reasonReset', rejected: 'reasonRejected' };
      $('serverText').textContent = T('serverText', { host: serverConnection.target, reason: T(reasonKeys[serverConnection.reason] || 'reasonOther') });
    }
    var sw = $('allowSwitch');
    sw.setAttribute('aria-checked', String(!paused));
    // Never disabled while an action runs: a disabled button loses keyboard focus. The click handler ignores clicks meanwhile.
    sw.disabled = !state || (!paused && remoteLocked);
    sw.setAttribute('aria-busy', String(isRemoteBusy()));
    $('swOn').textContent = T('switchOn');
    $('swOff').textContent = T('switchOff');
    $('allowHelp').textContent = paused ? T('allowOff') : remoteLocked ? T('allowRemoteLockedHint') : T('allowOn');
    var badge = $('navBadge');
    badge.hidden = !live;
    badge.textContent = String(live);
    badge.className = controlling ? 'badge ctl' : 'badge';
    var count = $('count');
    count.textContent = String(live);
    count.className = live ? 'count live' : 'count';
    count.setAttribute('aria-label', T('connectionsActive', { n: live }));
    $('stopAll').disabled = !live;
    var name = state && state.deviceName ? state.deviceName : T('thisComputer');
    $('deviceName').textContent = name;
    $('deviceName').title = name;
    $('aboutVersion').textContent = state && state.version ? state.version : '-';
    $('aboutDevice').textContent = name;
  }

  function renderPermissions() {
    var card = $('permsCard');
    var permissions = state && state.permissions ? state.permissions : null;
    var daemonFda = state && state.daemonFullDiskAccess ? state.daemonFullDiskAccess : '';
    var setupActive = state ? isSetupActive() : !B.publicNodeId;
    var topGrid = $('topGrid');
    var setupGrid = $('setupGrid');
    if (permissions && setupActive && setupGrid) {
      if (card.parentNode !== setupGrid) setupGrid.appendChild(card);
    } else if (topGrid && card.parentNode !== topGrid) {
      topGrid.appendChild(card);
    }
    var signature = JSON.stringify([permissions, daemonFda, permGuideDismissed, locale]);
    card.hidden = !permissions;
    if (setupGrid) setupGrid.className = permissions && setupActive ? 'setup-grid has-perms' : 'setup-grid';
    if (topGrid) topGrid.className = permissions && !setupActive ? 'top has-perms' : 'top';
    if (!permissions || signature === permSignature) return;
    permSignature = signature;
    var rows = $('permRows');
    rows.textContent = '';
    var defs = [
      ['screenRecording', 'permScreen', 'permHelpScreen'],
      ['accessibility', 'permAccessibility', 'permHelpAccessibility'],
      ['fullDiskAccess', 'permDisk', 'permHelpDisk']
    ];
    var activeIndex = -1;
    var presentCount = 0;
    var grantedCount = 0;
    for (var idx = 0; idx < defs.length; idx += 1) {
      var pVal = permissions[defs[idx][0]];
      if (!pVal) continue;
      presentCount += 1;
      if (pVal === 'granted') grantedCount += 1;
      else if (activeIndex === -1) activeIndex = idx;
    }
    var allGranted = permissions.screenRecording === 'granted'
      && permissions.accessibility === 'granted'
      && permissions.fullDiskAccess === 'granted';
    var badge = $('permGuideBadge');
    var toggleBtn = $('permGuideToggleBtn');
    var banner = $('permGuideBanner');
    if (allGranted) {
      badge.textContent = T('permGuideDone');
      badge.className = 'chip perm-done';
      badge.hidden = false;
      toggleBtn.hidden = true;
      banner.hidden = true;
    } else if (activeIndex >= 0) {
      var stepNum = 0;
      for (var s = 0; s <= activeIndex; s += 1) if (permissions[defs[s][0]]) stepNum += 1;
      badge.textContent = String(grantedCount) + ' / ' + String(presentCount);
      badge.className = 'chip';
      badge.hidden = false;
      toggleBtn.textContent = permGuideDismissed ? T('permGuideResume') : T('permGuideSkip');
      toggleBtn.hidden = false;
      toggleBtn.onclick = function () {
        permGuideDismissed = !permGuideDismissed;
        renderPermissions();
      };
      if (!permGuideDismissed) {
        banner.textContent = T('permGuideStep', { n: stepNum, name: T(defs[activeIndex][1]) });
        banner.hidden = false;
      } else {
        banner.hidden = true;
      }
    } else {
      badge.hidden = true;
      badge.textContent = '';
      toggleBtn.hidden = true;
      banner.hidden = true;
    }
    var stepCounter = 0;
    for (var i = 0; i < defs.length; i += 1) {
      var key = defs[i][0];
      var value = permissions[key];
      if (!value) continue;
      stepCounter += 1;
      var ok = value === 'granted';
      var isActive = !permGuideDismissed && i === activeIndex;
      var row = el('div', ok ? 'perm ok' : (isActive ? 'perm bad active' : 'perm bad'));
      var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('viewBox', '0 0 24 24');
      svg.setAttribute('fill', 'none');
      svg.setAttribute('stroke', 'currentColor');
      svg.setAttribute('stroke-width', '2');
      svg.setAttribute('stroke-linecap', 'round');
      svg.setAttribute('stroke-linejoin', 'round');
      svg.setAttribute('aria-hidden', 'true');
      svg.innerHTML = ok
        ? '<path d="M20 6L9 17l-5-5"/>'
        : '<path d="M12 9v4M12 17h.01"/><path d="M10.3 3.9L1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/>';
      row.appendChild(svg);
      row.appendChild(el('div', 't', String(stepCounter) + '. ' + T(defs[i][1])));
      row.appendChild(el('div', 's', ok ? T('permGranted') : value === 'denied' ? T('permDenied') : T('permUnknown')));
      if (!ok) {
        var button = el('button', isActive ? 'btn small primary' : 'btn small', T('openSettings'));
        button.type = 'button';
        button.setAttribute('data-target', key);
        button.onclick = openSettings.bind(null, key);
        row.appendChild(button);
        if (value === 'denied' || isActive) row.appendChild(el('div', 'help', T(defs[i][2])));
      }
      if (key === 'fullDiskAccess' && daemonFda === 'denied') {
        row.appendChild(el('div', 'help', T('permHelpNodeDisk')));
      }
      rows.appendChild(row);
    }
  }

  function renderConnections() {
    var list = $('list');
    var connections = state ? state.connections : [];
    var signature = JSON.stringify([connections.map(function (c) { return [c.id, c.label, c.mode, c.connectedAt]; }), locale]);
    if (signature === listSignature) return;
    listSignature = signature;
    list.textContent = '';
    if (!connections.length) {
      var empty = el('div', 'empty');
      var inner = el('div');
      inner.innerHTML = '<svg viewBox="0 0 64 64" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="8" y="10" width="48" height="32" rx="4"/><path d="M22 54h20M32 42v12"/></svg>';
      inner.appendChild(el('b', '', T('emptyTitle')));
      inner.appendChild(el('span', '', T('emptySub')));
      empty.appendChild(inner);
      list.appendChild(empty);
      return;
    }
    for (var i = 0; i < connections.length; i += 1) {
      var c = connections[i];
      var control = c.mode === B.modes.CONTROL;
      var row = el('div', control ? 'conn ctl' : 'conn');
      row.appendChild(el('div', 'avatar', String(c.label)));
      var main = el('div', 'main');
      var name = el('div', 'name', T('user') + ' #' + c.label + ' ');
      name.appendChild(el('span', control ? 'chip ctl' : 'chip', control ? T('control') : T('view')));
      var meta = el('div', 'meta', T('since') + ' ' + fmtClock(c.connectedAt) + ' · ');
      var duration = el('span');
      duration.setAttribute('data-since', String(c.connectedAt));
      meta.appendChild(duration);
      main.appendChild(name);
      main.appendChild(meta);
      var traffic = el('div', 'meta');
      traffic.setAttribute('data-traffic-id', c.id);
      main.appendChild(traffic);
      var button = el('button', 'btn danger', T('disconnect'));
      button.type = 'button';
      button.onclick = (function (connId) {
        return function () { if (!isRemoteBusy()) ask(B.actions.DISCONNECT, connId); };
      })(c.id);
      row.appendChild(main);
      row.appendChild(button);
      list.appendChild(row);
    }
    tick();
  }

  function trafficText(value) {
    return T('trafficUsage', { sent: formatRemoteDesktopBytes(value.bytesSent), received: formatRemoteDesktopBytes(value.bytesReceived), total: formatRemoteDesktopBytes(Math.min(Number.MAX_SAFE_INTEGER, value.bytesSent + value.bytesReceived)) });
  }
  function renderTraffic() {
    var traffic = state && state.traffic;
    $('trafficTotal').textContent = traffic ? T('trafficTotal') + ' · ' + trafficText(traffic.total) : T('trafficPending');
    $('trafficHomeTotal').textContent = $('trafficTotal').textContent;
    $('trafficError').hidden = !traffic || !traffic.persistenceError;
    var active = state ? state.connections : [];
    var labels = document.querySelectorAll('[data-traffic-id]');
    for (var i = 0; i < labels.length; i += 1) {
      var id = labels[i].getAttribute('data-traffic-id');
      var connection = active.find(function (c) { return c.id === id; });
      labels[i].textContent = connection && connection.traffic ? trafficText(connection.traffic) : T('trafficPending');
    }
    var history = $('trafficHistory');
    history.textContent = '';
    if (!traffic) return;
    for (var j = 0; j < traffic.connections.length; j += 1) {
      var record = traffic.connections[j];
      var row = el('div', 'conn');
      var main = el('div', 'main');
      main.appendChild(el('div', 'name', record.label + ' · ' + new Date(record.connectedAt).toLocaleString(locale)));
      main.appendChild(el('div', 'meta', record.measured ? trafficText(record) : T('trafficPending')));
      main.appendChild(el('div', 'meta', record.endedAt ? T('trafficEnded') + ' ' + new Date(record.endedAt).toLocaleString(locale) : T('trafficActive')));
      row.appendChild(main);
      history.appendChild(row);
    }
  }

  function renderDaemon() {
    var card = $('daemonCard');
    var d = state && state.daemon ? state.daemon : null;
    if (!d) { card.hidden = true; return; }
    card.hidden = false;

    var pill = $('daemonPill');
    var statusText = $('daemonStatusText');
    if (d.reason === B.daemonReason.NO_ACTIVE_USER) {
      pill.className = 'pill';
      statusText.textContent = T('daemonNoActiveUser');
    } else if (!d.installed) {
      pill.className = 'pill';
      statusText.textContent = T('daemonNotInstalled');
    } else if (d.running) {
      pill.className = 'pill online';
      statusText.textContent = T('daemonRunning');
    } else if (!d.bound) {
      pill.className = 'pill paused';
      statusText.textContent = T('daemonUnbound');
    } else {
      pill.className = 'pill paused';
      statusText.textContent = T('daemonStopped');
    }

    var srcBadge = $('daemonSourceBadge');
    if (d.runtimeSource === B.daemonSource.BUNDLE) {
      srcBadge.hidden = false;
      srcBadge.textContent = T('daemonSourceBundle');
    } else if (d.runtimeSource === B.daemonSource.CLI) {
      srcBadge.hidden = false;
      srcBadge.textContent = T('daemonSourceCli');
    } else {
      srcBadge.hidden = true;
    }

    var connBadge = $('daemonConnBadge');
    if (d.bound && d.running && d.connectionState !== B.daemonConn.UNKNOWN) {
      connBadge.hidden = false;
      if (d.connectionState === B.daemonConn.CONNECTED) {
        connBadge.className = 'chip';
        connBadge.textContent = T('daemonConnected');
      } else if (d.connectionState === B.daemonConn.CONNECTING) {
        connBadge.className = 'chip';
        connBadge.textContent = T('daemonConnecting');
      } else {
        connBadge.className = 'chip ctl';
        connBadge.textContent = T('daemonDisconnected');
      }
    } else {
      connBadge.hidden = true;
    }

    var dBusy = isDaemonBusy();
    $('daemonStart').disabled = dBusy || !d.canControl || d.running;
    $('daemonStop').disabled = dBusy || !d.running;
    $('daemonRestart').disabled = dBusy || !d.canControl || !d.bound;
    $('daemonLogsBtn').disabled = dBusy || !d.canViewLogs;
    var bindBtn = $('daemonBindBtn');
    bindBtn.textContent = T(d.bound ? 'daemonRebind' : 'daemonBind');
    bindBtn.disabled = dBusy || !d.canBind;
    var openWebBtn = $('daemonOpenWeb');
    openWebBtn.hidden = !(d.bound && d.serverOrigin);
    openWebBtn.disabled = dBusy;

    var autoKnown = d.autostart !== B.daemonAutostart.UNAVAILABLE && d.installed && d.canBind;
    $('daemonAutostartWrap').hidden = !autoKnown;
    var autoSw = $('daemonAutostartSwitch');
    autoSw.setAttribute('aria-checked', String(d.autostart === B.daemonAutostart.ENABLED));
    autoSw.disabled = !autoKnown;
    autoSw.setAttribute('aria-busy', String(dBusy));
    $('daemonSwOn').textContent = T('switchOn');
    $('daemonSwOff').textContent = T('switchOff');

    var parts = [];
    if (d.userName) parts.push(T('daemonUser') + ': ' + d.userName);
    if (d.serverHost) parts.push(T('daemonServer') + ': ' + d.serverHost);
    if (d.version) parts.push('v' + d.version);
    if (d.pid) parts.push('PID ' + String(d.pid));
    $('daemonMeta').textContent = parts.join(' · ');

    var hint = $('daemonHint');
    if (d.lastError) {
      hint.hidden = false;
      hint.textContent = d.lastError;
    } else if (d.reason === B.daemonReason.NO_ACTIVE_USER) {
      hint.hidden = false;
      hint.textContent = T('daemonNoActiveUserHint');
    } else if (d.reason === B.daemonReason.NOT_INSTALLED) {
      hint.hidden = false;
      hint.textContent = T('daemonNotInstalledHint');
    } else {
      hint.hidden = true;
      hint.textContent = '';
    }
  }

  function isSetupActive() {
    return Boolean(state && state.setup && state.setup.setupRequired);
  }
  function isValidHttpUrl(raw) {
    var trimmed = String(raw || '').trim();
    if (!trimmed) return false;
    var parsed;
    try { parsed = new URL(trimmed); } catch (e) { return false; }
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && Boolean(parsed.host);
  }
  function setupStepLabel(step) {
    if (!step || !B.setupSteps) return '';
    if (step === B.setupSteps.EXCHANGING_NONCE) return T('setupStepExchanging');
    if (step === B.setupSteps.BINDING_DAEMON) return T('setupStepBindingDaemon');
    if (step === B.setupSteps.ENROLLING_NODE) return T('setupStepEnrollingNode');
    if (step === B.setupSteps.ANONYMOUS_ENROLLING) return T('setupStepAnonymous');
    if (step === B.setupSteps.STARTING_RUNTIME) return T('setupStepStartingRuntime');
    if (step === B.setupSteps.COMPLETED) return T('setupComplete');
    return '';
  }
  function setupErrorLabel(code) {
    if (!code) return '';
    if (code === 'setup_relay_invalid') return T('setupRelayInvalid');
    if (code === 'setup_bind_invalid') return T('setupBindInvalid');
    if (code === 'setup_server_unsupported') return T('setupServerUnsupported');
    if (code === 'setup_qr_failed') return T('setupQrFailed');
    if (code === 'daemon_not_installed') return T('daemonNotInstalledHint');
    if (code === 'daemon_no_active_user') return T('daemonNoActiveUserHint');
    return T('setupBindFailed');
  }
  function renderSetup() {
    var active = state ? isSetupActive() : !B.publicNodeId;
    var navSetup = $('navSetup');
    var navHome = $('navHome');
    var navTraffic = $('navTraffic');
    if (navSetup) navSetup.hidden = !active;
    if (navHome) navHome.hidden = active;
    if (navTraffic) navTraffic.hidden = active;
    if (state && state.publicNodeId && state.publicNodeId !== B.publicNodeId) {
      B.publicNodeId = state.publicNodeId;
      $('nodeId').textContent = fmtId(B.publicNodeId);
      $('aboutId').textContent = fmtId(B.publicNodeId);
    }
    if (state && state.manageUrl) B.manageUrl = state.manageUrl;
    if (state && state.shareUrl) B.shareUrl = state.shareUrl;
    if (active) {
      wasInSetup = true;
      if (currentPage !== 'setup' && currentPage !== 'settings' && currentPage !== 'about') {
        showPage('setup');
      }
    } else if (state !== null && (wasInSetup || currentPage === 'setup')) {
      wasInSetup = false;
      if (currentPage === 'setup') showPage('home');
    }
    var viewSetup = $('viewSetup');
    if (!viewSetup) return;
    var s = state && state.setup ? state.setup : null;
    if (s && !setupRelayEdited && !setupPrefillDone && s.prefilledRelayUrl) {
      $('setupRelayInput').value = s.prefilledRelayUrl;
      setupPrefillDone = true;
    }
    $('setupPrefillNote').hidden = !(s && s.existingDaemonBound);
    var awaiting = Boolean(s && s.browserAuthPending);
    $('setupAwaitBanner').hidden = !awaiting;
    var stepText = s ? setupStepLabel(s.step) : '';
    $('setupStepText').hidden = !stepText;
    $('setupStepText').textContent = stepText;
    var errText = setupLocalError ? setupErrorLabel(setupLocalError) : (s && s.error ? setupErrorLabel(s.error) : '');
    $('setupError').hidden = !errText;
    $('setupError').textContent = errText;
    $('setupManualForm').hidden = !setupManualOpen;
    $('setupManualToggleBtn').textContent = T(setupManualOpen ? 'setupManualHide' : 'setupManualToggle');
    var qrLogin = s && s.qrLogin ? s.qrLogin : null;
    var qrPanel = $('setupQrPanel');
    var qrBtn = $('setupQrBtn');
    var qrCancelBtn = $('setupQrCancelBtn');
    if (qrPanel && qrBtn && qrCancelBtn) {
      if (qrLogin && qrLogin.status === 'pending' && qrLogin.qrPath) {
        qrPanel.hidden = false;
        renderQrSvg($('setupQrSvg'), qrLogin);
        $('setupQrStatus').textContent = T('setupQrWaiting');
        qrBtn.textContent = T('setupQrRefresh');
        qrCancelBtn.hidden = false;
      } else if (qrLogin && qrLogin.status === 'expired') {
        qrPanel.hidden = false;
        renderQrSvg($('setupQrSvg'), null);
        $('setupQrStatus').textContent = T('setupQrExpired');
        qrBtn.textContent = T('setupQrRefresh');
        qrCancelBtn.hidden = false;
      } else if (qrLogin && qrLogin.status === 'error') {
        qrPanel.hidden = false;
        renderQrSvg($('setupQrSvg'), null);
        $('setupQrStatus').textContent = T('setupQrFailed');
        qrBtn.textContent = T('setupQrRefresh');
        qrCancelBtn.hidden = false;
      } else {
        qrPanel.hidden = true;
        renderQrSvg($('setupQrSvg'), null);
        qrBtn.textContent = T('setupQrStart');
        qrCancelBtn.hidden = true;
      }
    }
    var inProgress = setupBusy || awaiting || (s && B.setupSteps && (
      s.step === B.setupSteps.EXCHANGING_NONCE ||
      s.step === B.setupSteps.BINDING_DAEMON ||
      s.step === B.setupSteps.ENROLLING_NODE ||
      s.step === B.setupSteps.ANONYMOUS_ENROLLING ||
      s.step === B.setupSteps.STARTING_RUNTIME
    ));
    $('setupRelayInput').disabled = Boolean(inProgress);
    $('setupBrowserBtn').disabled = Boolean(inProgress);
    $('setupBindSubmitBtn').disabled = Boolean(inProgress);
    if ($('setupQrBtn')) $('setupQrBtn').disabled = Boolean(inProgress || setupQrBusy);
    if ($('setupQrCancelBtn')) $('setupQrCancelBtn').disabled = Boolean(setupQrBusy);
    if ($('setupAnonBtn')) $('setupAnonBtn').disabled = Boolean(inProgress || setupQrBusy);
  }

  function renderClaimCard() {
    var banner = $('claimBanner');
    var card = $('claimCard');
    if (!banner || !card) return;
    if (!state || isSetupActive() || offline) {
      banner.hidden = true;
      card.hidden = true;
      renderQrSvg($('claimQrSvg'), null);
      return;
    }
    if (state.claimState === 'unclaimed') {
      wasUnclaimed = true;
      banner.hidden = false;
      if (state.connections && state.connections.length > 0) {
        card.hidden = true;
        renderQrSvg($('claimQrSvg'), null);
        return;
      }
      card.hidden = false;
      var qc = state.qrClaim || null;
      var body = $('claimQrBody');
      var status = $('claimQrStatus');
      var startBtn = $('claimQrStartBtn');
      var cancelBtn = $('claimQrCancelBtn');
      var errEl = $('claimQrErr');
      if (qc && qc.status === 'pending' && qc.qrPath) {
        body.hidden = false;
        renderQrSvg($('claimQrSvg'), qc);
        status.textContent = T('claimQrWaiting');
        startBtn.textContent = T('claimQrRefresh');
        cancelBtn.hidden = false;
      } else if (qc && qc.status === 'expired') {
        body.hidden = false;
        renderQrSvg($('claimQrSvg'), null);
        status.textContent = T('claimQrExpired');
        startBtn.textContent = T('claimQrRefresh');
        cancelBtn.hidden = false;
      } else {
        body.hidden = true;
        renderQrSvg($('claimQrSvg'), null);
        status.textContent = '';
        startBtn.textContent = T('claimQrStart');
        cancelBtn.hidden = true;
      }
      var errMsg = claimLocalError || (qc && qc.error ? qc.error : '');
      errEl.hidden = !errMsg;
      errEl.textContent = errMsg ? T('claimQrFailed') : '';
      startBtn.disabled = Boolean(claimQrBusy);
      cancelBtn.disabled = Boolean(claimQrBusy);
      return;
    }
    banner.hidden = true;
    card.hidden = true;
    renderQrSvg($('claimQrSvg'), null);
    if (wasUnclaimed) {
      wasUnclaimed = false;
      claimLocalError = '';
      toast(T('claimQrSuccess'));
    }
  }

  function clearLocalPasswordCopy() {
    if (localPwRevealedFromServer) {
      if ($('localPwInput')) $('localPwInput').value = '';
      localPwVisible = false;
    }
    localPwRevealedFromServer = false;
    localPwRevealedGen = null;
  }
  function isLocalPasswordExpired(lp) {
    return Boolean(lp && lp.enabled && typeof lp.expiresAt === 'number' && lp.expiresAt <= Date.now());
  }
  function resolveAcceptedLocalPasswordReveal(myReq, reqGen, data) {
    var curLp = state && state.localPassword ? state.localPassword : null;
    if (
      myReq !== pwRequestSeq ||
      offline ||
      isRemoteControlLocked() ||
      !curLp ||
      !curLp.enabled ||
      isLocalPasswordExpired(curLp) ||
      !curLp.hasStoredPassword ||
      !data ||
      typeof data.password !== 'string' ||
      !data.password ||
      (typeof data.expiresAt === 'number' && data.expiresAt <= Date.now())
    ) {
      return null;
    }
    var curGen = typeof curLp.generation === 'number' ? curLp.generation : null;
    var respGen = typeof data.generation === 'number' ? data.generation : curGen;
    if (
      (curGen !== null && respGen !== null && curGen !== respGen) ||
      (reqGen !== null && curGen !== null && reqGen !== curGen)
    ) {
      return null;
    }
    return {
      password: data.password,
      generation: respGen !== null ? respGen : curGen
    };
  }
  function canCopyLocalPassword() {
    if (!state || state.setup || offline) return false;
    if (isRemoteControlLocked()) return false;
    var lp = state.localPassword || null;
    return Boolean(lp && lp.enabled && !isLocalPasswordExpired(lp) && lp.hasStoredPassword);
  }
  function renderLocalPassword() {
    var card = $('localPwCard');
    if (!card) return;
    if (!state || state.setup) {
      clearLocalPasswordCopy();
      localPwRevealReq = null;
      localPwVisible = false;
      card.hidden = true;
      return;
    }
    card.hidden = false;
    var lp = state.localPassword || null;
    var expiredLocally = isLocalPasswordExpired(lp);
    var enabled = Boolean(lp && lp.enabled && !expiredLocally);
    var remoteLocked = isRemoteControlLocked();
    var liveGen = lp && typeof lp.generation === 'number' ? lp.generation : null;
    var revealStillValid = Boolean(
      enabled &&
      lp &&
      lp.hasStoredPassword &&
      !offline &&
      !remoteLocked &&
      (localPwRevealedGen === null || liveGen === localPwRevealedGen)
    );
    if (remoteLocked) {
      pwRequestSeq += 1;
      localPwRevealReq = null;
      clearLocalPasswordCopy();
      if ($('localPwInput')) $('localPwInput').value = '';
      localPwVisible = false;
    } else if (!revealStillValid) {
      if (localPwRevealedFromServer) {
        clearLocalPasswordCopy();
      }
      if (
        localPwRevealReq &&
        (!enabled || !lp || !lp.hasStoredPassword || offline || (localPwRevealReq.gen !== null && liveGen !== localPwRevealReq.gen))
      ) {
        pwRequestSeq += 1;
        localPwRevealReq = null;
      }
    }
    var busy = localPwBusy || Boolean(lp && lp.busy);
    var pill = $('localPwPill');
    var statusEl = $('localPwStatusText');
    if (!enabled) {
      pill.className = 'pill';
      statusEl.textContent = T('localPwInactive');
    } else if (lp.policy === 'once') {
      pill.className = lp.claimed ? 'pill busy' : 'pill online';
      statusEl.textContent = T(lp.claimed ? 'localPwOnceClaimed' : 'localPwOncePending');
    } else if (lp.policy === 'permanent') {
      pill.className = 'pill online';
      statusEl.textContent = T('localPwPermanentActive');
    } else {
      pill.className = 'pill online';
      var pLabel = lp.policy === '1h' ? T('localPwPolicy1h') : lp.policy === '1d' ? T('localPwPolicy1d') : String(lp.policy || '');
      var rem = lp.expiresAt ? fmtDuration(Math.max(0, Number(lp.expiresAt) - Date.now())) : '00:00';
      statusEl.textContent = T('localPwTimedActive', { policy: pLabel, remaining: rem });
    }
    if (lp && lp.policy && !$('localPwInput').value && !busy) {
      $('localPwPolicy').value = lp.policy;
    }
    var errText = '';
    if (localPwErrorKey) errText = T(localPwErrorKey);
    else if (localPwServerError) errText = localPwServerError;
    else if (lp && lp.lastError) errText = mapLocalPwError(lp.lastError);
    if ($('localPwLockedHint')) {
      $('localPwLockedHint').hidden = !remoteLocked;
      $('localPwLockedHint').textContent = remoteLocked ? T('localPwRemoteLockedHint') : '';
    }
    $('localPwErr').hidden = !errText;
    $('localPwErr').textContent = errText;
    $('localPwPolicy').disabled = busy || remoteLocked;
    $('localPwInput').disabled = busy || remoteLocked;
    $('localPwToggleBtn').textContent = T(localPwVisible ? 'localPwHide' : 'localPwShow');
    $('localPwToggleBtn').disabled = busy || remoteLocked;
    $('localPwInput').type = localPwVisible ? 'text' : 'password';
    $('localPwSetBtn').textContent = T(enabled ? 'localPwUpdate' : 'localPwSet');
    $('localPwSetBtn').disabled = busy || offline || remoteLocked;
    $('localPwGenBtn').disabled = busy || remoteLocked;
    $('localPwClearBtn').hidden = !enabled;
    $('localPwClearBtn').disabled = busy || offline || remoteLocked;
    var copyAllowed = canCopyLocalPassword();
    $('localPwCopyBtn').hidden = !copyAllowed;
    $('localPwCopyBtn').disabled = busy || !copyAllowed || remoteLocked;
  }

  function renderConsentModal() {
    var modal = $('consentModal');
    if (!modal) return;
    var list = state && Array.isArray(state.pendingConsents) ? state.pendingConsents : [];
    var current = list.length ? list[0] : null;
    if (!current) {
      if (!modal.hidden) {
        modal.hidden = true;
        activeConsentId = '';
        if (lastFocus && lastFocus.focus) lastFocus.focus();
      }
      return;
    }
    $('consentRequester').textContent = String(current.requesterLabel || '');
    var isCtl = current.mode === B.modes.CONTROL;
    var badge = $('consentModeBadge');
    badge.className = isCtl ? 'chip ctl' : 'chip';
    badge.textContent = T(isCtl ? 'consentModeControl' : 'consentModeView');
    var timer = $('consentTimer');
    var deadline = Number(current.deadlineAt || (Date.now() + Number(current.remainingMs || 0)));
    timer.setAttribute('data-consent-deadline', String(deadline));
    timer.textContent = T('consentRemaining', { remaining: fmtDuration(Math.max(0, deadline - Date.now())) });
    $('consentAllowBtn').disabled = consentBusy;
    $('consentDenyBtn').disabled = consentBusy;
    var openedNew = modal.hidden || activeConsentId !== current.approvalId;
    activeConsentId = current.approvalId;
    if (openedNew) {
      if (modal.hidden) lastFocus = document.activeElement;
      modal.hidden = false;
      $('consentDenyBtn').focus();
    }
  }

  var settingsServerEdited = false;
  var settingsServerBusy = false;
  var settingsServerError = '';
  function renderSettingsServer() {
    var form = $('settingsServerForm');
    if (!form) return;
    var curEl = $('settingsServerCurrent');
    var inputEl = $('settingsServerInput');
    var errEl = $('settingsServerErr');
    var btnEl = $('settingsServerBtn');
    var claimSrv = $('claimBannerServer');
    var serverUrl = state && state.serverUrl ? state.serverUrl : '';
    if (curEl) {
      curEl.textContent = serverUrl ? T('settingsServerCurrent', { url: serverUrl }) : '';
      curEl.hidden = !serverUrl;
    }
    if (claimSrv) {
      claimSrv.textContent = serverUrl ? T('settingsServerCurrent', { url: serverUrl }) : '';
      claimSrv.hidden = !serverUrl;
    }
    if (inputEl && !settingsServerEdited && serverUrl) {
      inputEl.value = serverUrl;
    }
    var locked = isRemoteControlLocked();
    var busy = settingsServerBusy || locked || offline;
    if (inputEl) inputEl.disabled = Boolean(busy);
    if (btnEl) btnEl.disabled = Boolean(busy);
    if (errEl) {
      var errMsg = settingsServerError
        ? T(settingsServerError === 'invalid_server_url' ? 'setupRelayInvalid' : settingsServerError === 'remote_control_locked' ? 'localPwErrorRemoteLocked' : 'switchServerFailed')
        : (locked ? T('localPwRemoteLockedHint') : '');
      errEl.textContent = errMsg;
      errEl.hidden = !errMsg;
    }
  }
  function submitOpenRebindPortal(targetUrl) {
    if (settingsServerBusy || isRemoteControlLocked()) return;
    settingsServerBusy = true;
    settingsServerError = '';
    renderSettingsServer();
    var reloading = false;
    post(B.actionPath, { action: B.actions.OPEN_REBIND_PORTAL, serverUrl: targetUrl }).then(function (response) {
      if (response && response.status === 401 && recoverExpiredSession()) { reloading = true; return null; }
      if (response.ok) {
        settingsServerEdited = false;
        toast(T('switchServerSuccess', { url: targetUrl }));
        return null;
      }
      return response.json().catch(function () { return null; }).then(function (data) {
        settingsServerError = data && data.error ? data.error : 'open_rebind_portal_failed';
      });
    }).catch(function () {
      settingsServerError = 'open_rebind_portal_failed';
    }).then(function () {
      settingsServerBusy = false;
      if (reloading) return;
      return load();
    });
  }

  function renderAll() {
    renderSetup();
    renderClaimCard();
    renderStatus();
    renderPermissions();
    renderLocalPassword();
    renderDaemon();
    renderConnections();
    renderTraffic();
    renderSettingsServer();
    renderConsentModal();
  }
  function hasActiveDom() {
    return typeof document !== 'undefined' && Boolean(document) && Boolean(document.body);
  }
  function tick() {
    if (!hasActiveDom()) return;
    var nodes = document.querySelectorAll('[data-since]');
    for (var i = 0; i < nodes.length; i += 1) nodes[i].textContent = fmtDuration(Date.now() - Number(nodes[i].getAttribute('data-since')));
    var cTimer = $('consentTimer');
    if (cTimer && $('consentModal') && !$('consentModal').hidden) {
      var dl = Number(cTimer.getAttribute('data-consent-deadline') || 0);
      cTimer.textContent = T('consentRemaining', { remaining: fmtDuration(Math.max(0, dl - Date.now())) });
    }
    if (state && state.localPassword && state.localPassword.enabled && state.localPassword.expiresAt) {
      renderLocalPassword();
    }
  }

  // ---- talking to the node ----------------------------------------------
  function makeSessionReloadError() {
    var err = new Error('reloading');
    err.name = 'SessionReloadError';
    return err;
  }
  function isSessionReloadError(err) {
    return Boolean(err && err.name === 'SessionReloadError');
  }
  function readSessionReloadAt() {
    var best = 0;
    try {
      if (typeof sessionStorage !== 'undefined' && sessionStorage && typeof sessionStorage.getItem === 'function') {
        var storedTs = Number(sessionStorage.getItem(SESSION_RELOAD_KEY));
        if (Number.isFinite(storedTs) && storedTs > best) best = storedTs;
      }
    } catch (e) { /* storage unavailable; try history.state below */ }
    try {
      if (typeof history !== 'undefined' && history && history.state && typeof history.state === 'object') {
        var histTs = Number(history.state[HISTORY_RELOAD_FIELD]);
        if (Number.isFinite(histTs) && histTs > best) best = histTs;
      }
    } catch (e2) { /* history.state unavailable */ }
    return best;
  }
  function writeSessionReloadAt(now) {
    try {
      if (typeof sessionStorage !== 'undefined' && sessionStorage && typeof sessionStorage.setItem === 'function' && typeof sessionStorage.getItem === 'function') {
        var token = String(now);
        sessionStorage.setItem(SESSION_RELOAD_KEY, token);
        if (sessionStorage.getItem(SESSION_RELOAD_KEY) === token) return true;
      }
    } catch (e) { /* storage unavailable; fall back to same-origin history.state */ }
    try {
      if (typeof history !== 'undefined' && history && typeof history.replaceState === 'function') {
        var nextState = {};
        var prev = history.state;
        if (prev && typeof prev === 'object' && !Array.isArray(prev)) {
          for (var k in prev) {
            if (Object.prototype.hasOwnProperty.call(prev, k)) nextState[k] = prev[k];
          }
        }
        nextState[HISTORY_RELOAD_FIELD] = now;
        history.replaceState(nextState, '');
        if (history.state && typeof history.state === 'object' && Number(history.state[HISTORY_RELOAD_FIELD]) === now) {
          return true;
        }
      }
    } catch (e2) { /* history.replaceState unavailable */ }
    return false;
  }
  function recoverExpiredSession() {
    var now = Date.now();
    var lastAt = readSessionReloadAt();
    if (lastAt > 0 && Math.abs(now - lastAt) < SESSION_RELOAD_COOLDOWN_MS) return false;
    if (!writeSessionReloadAt(now)) return false;
    try {
      if (typeof window !== 'undefined' && window.location && typeof window.location.reload === 'function') {
        window.location.reload();
        return true;
      }
    } catch (e) { /* reload blocked */ }
    return false;
  }
  function load() {
    if (!hasActiveDom()) return Promise.resolve();
    var seq = ++loadSeq;
    return fetch(B.statePath, { cache: 'no-store' }).then(function (response) {
      if (response && response.status === 401 && recoverExpiredSession()) throw makeSessionReloadError();
      if (!response.ok) throw new Error('state');
      return response.json();
    }).then(function (next) {
      if (!hasActiveDom() || seq < appliedLoadSeq) return;
      appliedLoadSeq = seq;
      state = next;
      offline = false;
      renderAll();
    }).catch(function (err) {
      if (!hasActiveDom() || seq < appliedLoadSeq) return;
      if (isSessionReloadError(err)) return;
      appliedLoadSeq = seq;
      offline = true;
      clearLocalPasswordCopy();
      renderStatus();
      renderLocalPassword();
    });
  }
  function post(path, body) {
    return fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [B.csrfHeader]: B.csrf },
      body: JSON.stringify(body)
    });
  }
  function runDomainAct(domain, action, id, extra) {
    if (domain === 'daemon') {
      daemonBusyCount += 1;
      if (hasActiveDom()) renderDaemon();
    } else {
      remoteBusyCount += 1;
      if (hasActiveDom()) renderStatus();
    }
    var body = { action: action };
    if (id !== undefined) body.id = id;
    if (extra) {
      for (var k in extra) if (Object.prototype.hasOwnProperty.call(extra, k)) body[k] = extra[k];
    }
    var reloading = false;
    return post(B.actionPath, body).then(function (response) {
      if (response && response.status === 401 && recoverExpiredSession()) {
        reloading = true;
        return false;
      }
      if (!response.ok && hasActiveDom()) toast(T('actionFailed'));
      return response.ok;
    }).catch(function () {
      if (hasActiveDom()) toast(T('actionFailed'));
      return false;
    }).then(function (ok) {
      if (domain === 'daemon') {
        daemonBusyCount = Math.max(0, daemonBusyCount - 1);
        if (hasActiveDom()) renderDaemon();
      } else {
        remoteBusyCount = Math.max(0, remoteBusyCount - 1);
        if (hasActiveDom()) renderStatus();
      }
      if (reloading) return ok;
      return load().then(function () { return ok; });
    });
  }
  function remoteAct(action, id, extra) { return runDomainAct('remote', action, id, extra); }
  function daemonAct(action, extra) { return runDomainAct('daemon', action, undefined, extra); }
  function isValidBindInput(raw) {
    var trimmed = String(raw || '').trim();
    if (!trimmed) return false;
    var parsed;
    try { parsed = new URL(trimmed); } catch (e) { return false; }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    var segs = parsed.pathname.split('/').filter(Boolean);
    return segs.length === 2 && segs[0] === 'bind' && segs[1].length >= 4;
  }
  function loadDaemonLogs() {
    var pre = $('daemonLogsPre');
    var meta = $('daemonLogsMeta');
    pre.textContent = '...';
    meta.textContent = '';
    return fetch(B.daemonLogsPath, { cache: 'no-store' }).then(function (response) {
      if (response && response.status === 401 && recoverExpiredSession()) throw makeSessionReloadError();
      if (!response.ok) throw new Error('logs');
      return response.json();
    }).then(function (data) {
      pre.textContent = data && data.text ? data.text : T('daemonLogsEmpty');
      meta.textContent = data && data.truncated ? T('daemonLogsTruncated') : (data && data.source ? data.source : '');
    }).catch(function (err) {
      if (isSessionReloadError(err)) return;
      pre.textContent = T('actionFailed');
    });
  }
  function openExternal(target, fallbackUrl) {
    post(B.externalPath, { target: target }).then(function (response) {
      if (response && response.status === 401) recoverExpiredSession();
      if (!response.ok) window.open(fallbackUrl, '_blank', 'noopener,noreferrer');
    }).catch(function () { window.open(fallbackUrl, '_blank', 'noopener,noreferrer'); });
  }
  function openSettings(target) {
    post(B.settingsPath, { target: target }).then(function (response) {
      if (response && response.status === 401 && recoverExpiredSession()) return;
      if (!response.ok) toast(T('actionFailed'));
    }).catch(function () { toast(T('actionFailed')); });
  }

  // ---- confirm & daemon modals -----------------------------------------
  function activeModal() {
    if ($('consentModal') && !$('consentModal').hidden) return { modal: $('consentModal'), box: $('consentDialog'), close: function () {} };
    if (!$('modal').hidden) return { modal: $('modal'), box: $('dialog'), close: closeModal };
    if (!$('daemonBindModal').hidden) return { modal: $('daemonBindModal'), box: $('daemonBindForm'), close: closeBindModal };
    if (!$('daemonLogsModal').hidden) return { modal: $('daemonLogsModal'), box: $('daemonLogsDialog'), close: closeLogsModal };
    return null;
  }
  function focusables(box) {
    return (box || $('dialog')).querySelectorAll('button,input,select');
  }
  function ask(action, id) {
    pendingAction = { action: action, id: id };
    if (action === B.actions.OPEN_REBIND_PORTAL) {
      $('confirmTitle').textContent = T('switchServerConfirmTitle');
      $('confirmText').textContent = T('switchServerConfirmText', { url: id });
    } else {
      var single = action === B.actions.DISCONNECT;
      $('confirmTitle').textContent = T(single ? 'disconnectTitle' : 'stopTitle');
      $('confirmText').textContent = T(single ? 'disconnectText' : 'stopText');
    }
    lastFocus = document.activeElement;
    $('modal').hidden = false;
    $('cancel').focus();
  }
  function closeModal() {
    pendingAction = null;
    $('modal').hidden = true;
    if (lastFocus && lastFocus.focus) lastFocus.focus();
  }
  function openBindModal() {
    lastFocus = document.activeElement;
    $('daemonBindInput').value = '';
    $('daemonBindErr').hidden = true;
    $('daemonBindErr').textContent = '';
    $('daemonBindModal').hidden = false;
    $('daemonBindInput').focus();
  }
  function closeBindModal() {
    $('daemonBindInput').value = '';
    $('daemonBindErr').hidden = true;
    $('daemonBindErr').textContent = '';
    $('daemonBindModal').hidden = true;
    if (lastFocus && lastFocus.focus) lastFocus.focus();
  }
  function openLogsModal() {
    lastFocus = document.activeElement;
    $('daemonLogsModal').hidden = false;
    loadDaemonLogs();
    $('daemonLogsClose').focus();
  }
  function closeLogsModal() {
    $('daemonLogsModal').hidden = true;
    if (lastFocus && lastFocus.focus) lastFocus.focus();
  }

  // ---- copy -------------------------------------------------------------
  function copyTextToClipboard(text, button, okToastKey) {
    var done = function () {
      if (button) {
        var base = button.className.replace(/\bdone\b/g, '').trim();
        button.className = base ? base + ' done' : 'done';
        setTimeout(function () { button.className = base; }, 1200);
      }
      toast(T(okToastKey || 'copied'));
    };
    var fallback = function () {
      var area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      var ok = false;
      try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
      document.body.removeChild(area);
      if (ok) done(); else toast(T('actionFailed'));
    };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, fallback);
    else fallback();
  }
  function copyId() {
    copyTextToClipboard(B.publicNodeId, $('copy'), 'copied');
  }
  function randomCharFrom(pool) {
    var buf = new Uint32Array(1);
    var limit = Math.floor(0x100000000 / pool.length) * pool.length;
    while (true) {
      window.crypto.getRandomValues(buf);
      if (buf[0] < limit) return pool.charAt(buf[0] % pool.length);
    }
  }
  function randomIntBelow(max) {
    var buf = new Uint32Array(1);
    var limit = Math.floor(0x100000000 / max) * max;
    while (true) {
      window.crypto.getRandomValues(buf);
      if (buf[0] < limit) return buf[0] % max;
    }
  }
  function countDistinctChars(str) {
    var seen = {};
    var count = 0;
    for (var i = 0; i < str.length; i += 1) {
      var ch = str.charAt(i);
      if (!Object.prototype.hasOwnProperty.call(seen, ch)) {
        seen[ch] = true;
        count += 1;
      }
    }
    return count;
  }
  function generateRandomPassword() {
    if (!window.crypto || typeof window.crypto.getRandomValues !== 'function') return '';
    var upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
    var lower = 'abcdefghijkmnopqrstuvwxyz';
    var digits = '23456789';
    var all = upper + lower + digits;
    for (var attempt = 0; attempt < 16; attempt += 1) {
      var arr = [randomCharFrom(upper), randomCharFrom(lower), randomCharFrom(digits)];
      while (arr.length < 12) arr.push(randomCharFrom(all));
      for (var i = arr.length - 1; i > 0; i -= 1) {
        var j = randomIntBelow(i + 1);
        var tmp = arr[i];
        arr[i] = arr[j];
        arr[j] = tmp;
      }
      var candidate = arr.join('');
      if (countDistinctChars(candidate) >= 8) return candidate;
    }
    return '';
  }
  function mapLocalPwError(code) {
    if (code === 'password_too_short') return T('localPwTooShort');
    if (code === 'password_too_long') return T('localPwTooLong');
    if (code === 'password_invalid_chars') return T('localPwInvalidChars');
    if (code === 'remote_control_locked') return T('localPwErrorRemoteLocked');
    if (code === 'not_ready' || code === 'offline' || code === 'disconnected') return T('localPwErrorNotReady');
    if (code === 'timeout') return T('localPwErrorTimeout');
    return T('actionFailed');
  }
  function respondConsent(decision) {
    if (consentBusy || !activeConsentId) return;
    var approvalId = activeConsentId;
    consentBusy = true;
    renderConsentModal();
    var reloading = false;
    post(B.actionPath, { action: 'consent_decision', approvalId: approvalId, decision: decision }).then(function (response) {
      if (response && response.status === 401 && recoverExpiredSession()) { reloading = true; return null; }
      if (!response.ok) {
        return response.json().catch(function () { return null; }).then(function (data) {
          var code = data && data.error ? data.error : '';
          if (response.status === 404 || code === 'consent_expired') toast(T('consentExpired'));
          else toast(T('actionFailed'));
        });
      }
      return null;
    }).catch(function () {
      toast(T('actionFailed'));
    }).then(function () {
      consentBusy = false;
      if (reloading) return;
      return load();
    });
  }

  // ---- navigation -------------------------------------------------------
  function showPage(name) {
    currentPage = name;
    var pages = document.querySelectorAll('.page');
    for (var i = 0; i < pages.length; i += 1) pages[i].hidden = pages[i].getAttribute('data-page') !== name;
    var navs = document.querySelectorAll('.nav');
    for (var j = 0; j < navs.length; j += 1) {
      if (navs[j].getAttribute('data-page') === name) navs[j].setAttribute('aria-current', 'page');
      else navs[j].removeAttribute('aria-current');
    }
  }

  // ---- wiring -----------------------------------------------------------
  function init() {
    pref = readPref();
    if (pref !== UI_LOCALE_FOLLOW_SYSTEM && !isUiLocale(pref)) pref = UI_LOCALE_FOLLOW_SYSTEM;
    locale = resolveLocale();
    $('nodeId').textContent = fmtId(B.publicNodeId);
    $('aboutId').textContent = fmtId(B.publicNodeId);
    applyLocale();
    var navs = document.querySelectorAll('.nav');
    for (var i = 0; i < navs.length; i += 1) navs[i].onclick = showPage.bind(null, navs[i].getAttribute('data-page'));
    $('copy').onclick = copyId;
    if ($('consentAllowBtn')) $('consentAllowBtn').onclick = function () { respondConsent('approved'); };
    if ($('consentDenyBtn')) $('consentDenyBtn').onclick = function () { respondConsent('denied'); };
    if ($('localPwInput')) {
      $('localPwInput').oninput = function () {
        localPwRevealedFromServer = false;
        localPwRevealedGen = null;
      };
    }
    if ($('localPwToggleBtn')) {
      $('localPwToggleBtn').onclick = function () {
        if (localPwBusy || isRemoteControlLocked()) return;
        if (localPwVisible) {
          localPwVisible = false;
          if (localPwRevealedFromServer && $('localPwInput')) {
            $('localPwInput').value = '';
            localPwRevealedFromServer = false;
            localPwRevealedGen = null;
          }
          renderLocalPassword();
          return;
        }
        var lp = state && state.localPassword ? state.localPassword : null;
        if (!$('localPwInput').value && lp && lp.enabled && !isLocalPasswordExpired(lp) && lp.hasStoredPassword && !offline) {
          var myReq = ++pwRequestSeq;
          var reqGen = typeof lp.generation === 'number' ? lp.generation : null;
          localPwRevealReq = { seq: myReq, gen: reqGen };
          localPwBusy = true;
          localPwErrorKey = '';
          localPwServerError = '';
          renderLocalPassword();
          var reloading = false;
          return post(B.actionPath, { action: 'local_password_reveal' }).then(function (response) {
            if (response && response.status === 401 && recoverExpiredSession()) { reloading = true; return null; }
            if (response.ok) {
              return response.json().catch(function () { return null; }).then(function (data) {
                var accepted = resolveAcceptedLocalPasswordReveal(myReq, reqGen, data);
                if (accepted) {
                  $('localPwInput').value = accepted.password;
                  localPwRevealedFromServer = true;
                  localPwRevealedGen = accepted.generation;
                  localPwVisible = true;
                }
              });
            }
            return response.json().catch(function () { return null; }).then(function (data) {
              if (myReq !== pwRequestSeq) return;
              var code = data && data.error ? data.error : '';
              localPwServerError = mapLocalPwError(code);
            });
          }).catch(function () {
            if (myReq === pwRequestSeq) localPwServerError = T('actionFailed');
          }).then(function () {
            if (localPwRevealReq && localPwRevealReq.seq === myReq) localPwRevealReq = null;
            localPwBusy = false;
            if (reloading) return;
            return load();
          });
        }
        localPwVisible = true;
        renderLocalPassword();
      };
    }
    if ($('localPwGenBtn')) {
      $('localPwGenBtn').onclick = function () {
        if (localPwBusy || isRemoteControlLocked()) return;
        var pw = generateRandomPassword();
        if (!pw) { toast(T('actionFailed')); return; }
        $('localPwInput').value = pw;
        localPwRevealedFromServer = false;
        localPwRevealedGen = null;
        localPwErrorKey = '';
        localPwServerError = '';
        localPwVisible = true;
        renderLocalPassword();
      };
    }
    if ($('localPwCopyBtn')) {
      $('localPwCopyBtn').onclick = function () {
        if (!canCopyLocalPassword()) {
          clearLocalPasswordCopy();
          renderLocalPassword();
          return;
        }
        var lp = state && state.localPassword ? state.localPassword : null;
        if (localPwBusy || !lp || !lp.hasStoredPassword) return;
        var myReq = ++pwRequestSeq;
        var reqGen = typeof lp.generation === 'number' ? lp.generation : null;
        localPwRevealReq = { seq: myReq, gen: reqGen };
        localPwBusy = true;
        localPwErrorKey = '';
        localPwServerError = '';
        renderLocalPassword();
        var reloading = false;
        return post(B.actionPath, { action: 'local_password_reveal' }).then(function (response) {
          if (response && response.status === 401 && recoverExpiredSession()) { reloading = true; return null; }
          if (response.ok) {
            return response.json().catch(function () { return null; }).then(function (data) {
              var accepted = resolveAcceptedLocalPasswordReveal(myReq, reqGen, data);
              if (accepted) {
                var copyMsg = T('localPwCopyTemplate', { id: fmtId(B.publicNodeId), password: accepted.password });
                copyTextToClipboard(copyMsg, $('localPwCopyBtn'), 'copied');
              }
            });
          }
          return response.json().catch(function () { return null; }).then(function (data) {
            if (myReq !== pwRequestSeq) return;
            var code = data && data.error ? data.error : '';
            localPwServerError = mapLocalPwError(code);
          });
        }).catch(function () {
          if (myReq === pwRequestSeq) localPwServerError = T('actionFailed');
        }).then(function () {
          if (localPwRevealReq && localPwRevealReq.seq === myReq) localPwRevealReq = null;
          localPwBusy = false;
          if (reloading) return;
          return load();
        });
      };
    }
    if ($('localPwSetBtn')) {
      $('localPwSetBtn').onclick = function () {
        if (localPwBusy || isRemoteControlLocked()) return;
        var pw = String($('localPwInput').value || '');
        var charLen = pw.length;
        localPwErrorKey = '';
        localPwServerError = '';
        if (charLen < 8) {
          localPwErrorKey = 'localPwTooShort';
          renderLocalPassword();
          $('localPwInput').focus();
          return;
        }
        if (charLen > 32) {
          localPwErrorKey = 'localPwTooLong';
          renderLocalPassword();
          $('localPwInput').focus();
          return;
        }
        if (!/^[A-Za-z0-9]+$/.test(pw)) {
          localPwErrorKey = 'localPwInvalidChars';
          renderLocalPassword();
          $('localPwInput').focus();
          return;
        }
        var policy = $('localPwPolicy').value || 'once';
        var myReq = ++pwRequestSeq;
        clearLocalPasswordCopy();
        localPwBusy = true;
        renderLocalPassword();
        var reloading = false;
        post(B.actionPath, { action: 'local_password_set', password: pw, policy: policy }).then(function (response) {
          if (response && response.status === 401 && recoverExpiredSession()) { reloading = true; return null; }
          if (response.ok) {
            return response.json().catch(function () { return null; }).then(function () {
              if (myReq === pwRequestSeq && !offline && !isRemoteControlLocked()) {
                localPwRevealedFromServer = false;
                $('localPwInput').value = '';
              }
            });
          }
          return response.json().catch(function () { return null; }).then(function (data) {
            var code = data && data.error ? data.error : '';
            localPwServerError = mapLocalPwError(code);
          });
        }).catch(function () {
          localPwServerError = T('actionFailed');
        }).then(function () {
          localPwBusy = false;
          if (reloading) return;
          return load();
        });
      };
    }
    if ($('localPwClearBtn')) {
      $('localPwClearBtn').onclick = function () {
        if (localPwBusy || isRemoteControlLocked()) return;
        var myReq = ++pwRequestSeq;
        clearLocalPasswordCopy();
        localPwBusy = true;
        localPwErrorKey = '';
        localPwServerError = '';
        renderLocalPassword();
        var reloading = false;
        post(B.actionPath, { action: 'local_password_clear' }).then(function (response) {
          if (response && response.status === 401 && recoverExpiredSession()) { reloading = true; return null; }
          if (response.ok) {
            if (myReq === pwRequestSeq && !offline && !isRemoteControlLocked()) {
              clearLocalPasswordCopy();
              localPwRevealedFromServer = false;
              $('localPwInput').value = '';
            }
            return null;
          }
          return response.json().catch(function () { return null; }).then(function (data) {
            if (myReq !== pwRequestSeq) return;
            var code = data && data.error ? data.error : '';
            localPwServerError = mapLocalPwError(code);
          });
        }).catch(function () {
          if (myReq === pwRequestSeq) localPwServerError = T('actionFailed');
        }).then(function () {
          localPwBusy = false;
          if (reloading) return;
          return load();
        });
      };
    }
    $('allowSwitch').onclick = function () {
      if (!state || isRemoteBusy()) return;
      if (!state.paused && isRemoteControlLocked()) return;
      remoteAct(state.paused ? B.actions.RESUME : B.actions.PAUSE);
    };
    $('resume').onclick = function () { if (!isRemoteBusy()) remoteAct(B.actions.RESUME); };
    $('stopAll').onclick = function () { if (!isRemoteBusy()) ask(B.actions.STOP_ALL); };
    $('share').onclick = function () { openExternal('share', B.shareUrl); };
    $('manage').onclick = function () { openExternal('manage', B.manageUrl); };
    $('cancel').onclick = closeModal;
    $('confirmAction').onclick = function () {
      var chosen = pendingAction;
      closeModal();
      if (!chosen) return;
      if (chosen.action === B.actions.OPEN_REBIND_PORTAL) {
        submitOpenRebindPortal(chosen.id);
      } else if (!isRemoteBusy()) {
        remoteAct(chosen.action, chosen.id);
      }
    };
    $('modal').addEventListener('mousedown', function (event) { if (event.target === $('modal')) closeModal(); });
    $('daemonStart').onclick = function () { if (!isDaemonBusy()) daemonAct(B.daemonActions.START); };
    $('daemonStop').onclick = function () { if (!isDaemonBusy()) daemonAct(B.daemonActions.STOP); };
    $('daemonRestart').onclick = function () { if (!isDaemonBusy()) daemonAct(B.daemonActions.RESTART); };
    $('daemonAutostartSwitch').onclick = function () {
      if (!state || !state.daemon || isDaemonBusy()) return;
      var enabled = state.daemon.autostart === B.daemonAutostart.ENABLED;
      daemonAct(enabled ? B.daemonActions.DISABLE_AUTOSTART : B.daemonActions.ENABLE_AUTOSTART);
    };
    $('daemonBindBtn').onclick = function () { if (!isDaemonBusy()) openBindModal(); };
    $('daemonBindCancel').onclick = closeBindModal;
    $('daemonBindModal').addEventListener('mousedown', function (event) { if (event.target === $('daemonBindModal')) closeBindModal(); });
    $('daemonBindForm').onsubmit = function (event) {
      event.preventDefault();
      if (isDaemonBusy()) return;
      var input = $('daemonBindInput');
      var raw = input.value;
      input.value = '';
      if (!isValidBindInput(raw)) {
        $('daemonBindErr').textContent = T('daemonBindInvalid');
        $('daemonBindErr').hidden = false;
        input.focus();
        return;
      }
      closeBindModal();
      daemonAct(B.daemonActions.BIND, { bindUrl: raw.trim() });
    };
    $('daemonLogsBtn').onclick = openLogsModal;
    $('daemonLogsRefresh').onclick = loadDaemonLogs;
    $('daemonLogsClose').onclick = closeLogsModal;
    $('daemonLogsModal').addEventListener('mousedown', function (event) { if (event.target === $('daemonLogsModal')) closeLogsModal(); });
    $('daemonOpenWeb').onclick = function () {
      var d = state && state.daemon ? state.daemon : null;
      if (!d || !d.serverOrigin) return;
      try {
        if (new URL(B.manageUrl).origin === d.serverOrigin) {
          openExternal('manage', B.manageUrl);
          return;
        }
      } catch (e) { /* fall through to direct window.open */ }
      window.open(d.serverOrigin, '_blank', 'noopener,noreferrer');
    };
    document.addEventListener('keydown', function (event) {
      var cur = activeModal();
      if (!cur) return;
      if (event.key === 'Escape') { event.preventDefault(); cur.close(); return; }
      if (event.key !== 'Tab') return;
      var items = focusables(cur.box);
      var first = items[0];
      var last = items[items.length - 1];
      if (!first || !last) return;
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    });
    if ($('setupRelayInput')) {
      $('setupRelayInput').oninput = function () {
        setupRelayEdited = true;
        setupLocalError = '';
      };
    }
    if ($('setupBrowserBtn')) {
      $('setupBrowserBtn').onclick = function () {
        if (setupBusy || !B.setupActions) return;
        var relay = String($('setupRelayInput').value || '').trim();
        if (!isValidHttpUrl(relay)) {
          setupLocalError = 'setup_relay_invalid';
          renderSetup();
          $('setupRelayInput').focus();
          return;
        }
        setupLocalError = '';
        setupBusy = true;
        renderSetup();
        var reloading = false;
        post(B.actionPath, { action: B.setupActions.START_BROWSER_AUTH, relayUrl: relay, locale: locale }).then(function (response) {
          if (response && response.status === 401 && recoverExpiredSession()) { reloading = true; return null; }
          if (response.ok) return null;
          return response.json().catch(function () { return null; }).then(function (data) {
            setupLocalError = data && data.error ? data.error : 'setup_bind_failed';
          });
        }).catch(function () {
          setupLocalError = 'setup_bind_failed';
        }).then(function () {
          setupBusy = false;
          if (reloading) return;
          return load();
        });
      };
    }
    if ($('setupCancelBrowser')) {
      $('setupCancelBrowser').onclick = function () {
        if (!B.setupActions) return;
        post(B.actionPath, { action: B.setupActions.CANCEL_BROWSER_AUTH }).then(function (response) {
          if (response && response.status === 401 && recoverExpiredSession()) return;
          setupLocalError = '';
          return load();
        });
      };
    }
    if ($('setupManualToggleBtn')) {
      $('setupManualToggleBtn').onclick = function () {
        setupManualOpen = !setupManualOpen;
        setupLocalError = '';
        renderSetup();
      };
    }
    if ($('setupManualForm')) {
      $('setupManualForm').onsubmit = function (event) {
        event.preventDefault();
        if (setupBusy || !B.setupActions) return;
        var input = $('setupBindInput');
        var raw = String(input.value || '').trim();
        if (!isValidBindInput(raw)) {
          setupLocalError = 'setup_bind_invalid';
          renderSetup();
          input.focus();
          return;
        }
        input.value = '';
        setupLocalError = '';
        setupBusy = true;
        renderSetup();
        var reloading = false;
        post(B.actionPath, { action: B.setupActions.BIND_MANUAL, bindUrl: raw }).then(function (response) {
          if (response && response.status === 401 && recoverExpiredSession()) { reloading = true; return null; }
          if (response.ok) return null;
          return response.json().catch(function () { return null; }).then(function (data) {
            setupLocalError = data && data.error ? data.error : 'setup_bind_failed';
          });
        }).catch(function () {
          setupLocalError = 'setup_bind_failed';
        }).then(function () {
          setupBusy = false;
          if (reloading) return;
          return load();
        });
      };
    }
    if ($('setupQrBtn')) {
      $('setupQrBtn').onclick = function () {
        if (setupBusy || setupQrBusy || !B.setupActions) return;
        var relay = String($('setupRelayInput').value || '').trim();
        if (!isValidHttpUrl(relay)) {
          setupLocalError = 'setup_relay_invalid';
          renderSetup();
          $('setupRelayInput').focus();
          return;
        }
        setupLocalError = '';
        setupQrBusy = true;
        renderSetup();
        var reloading = false;
        post(B.actionPath, { action: B.setupActions.START_QR_LOGIN, relayUrl: relay, locale: locale }).then(function (response) {
          if (response && response.status === 401 && recoverExpiredSession()) { reloading = true; return null; }
          if (response.ok) return null;
          return response.json().catch(function () { return null; }).then(function (data) {
            setupLocalError = data && data.error ? data.error : 'setup_qr_failed';
          });
        }).catch(function () {
          setupLocalError = 'setup_qr_failed';
        }).then(function () {
          setupQrBusy = false;
          if (reloading) return;
          return load();
        });
      };
    }
    if ($('setupQrCancelBtn')) {
      $('setupQrCancelBtn').onclick = function () {
        if (setupQrBusy || !B.setupActions) return;
        setupQrBusy = true;
        renderSetup();
        post(B.actionPath, { action: B.setupActions.CANCEL_QR_LOGIN }).then(function (response) {
          if (response && response.status === 401 && recoverExpiredSession()) return null;
          setupLocalError = '';
          return null;
        }).catch(function () {
          return null;
        }).then(function () {
          setupQrBusy = false;
          return load();
        });
      };
    }
    if ($('setupAnonBtn')) {
      $('setupAnonBtn').onclick = function () {
        if (setupBusy || setupQrBusy || !B.setupActions) return;
        var relay = String($('setupRelayInput').value || '').trim();
        if (!isValidHttpUrl(relay)) {
          setupLocalError = 'setup_relay_invalid';
          renderSetup();
          $('setupRelayInput').focus();
          return;
        }
        setupLocalError = '';
        setupBusy = true;
        renderSetup();
        var reloading = false;
        post(B.actionPath, { action: B.setupActions.ANONYMOUS_EXPERIENCE, relayUrl: relay, locale: locale }).then(function (response) {
          if (response && response.status === 401 && recoverExpiredSession()) { reloading = true; return null; }
          if (response.ok) return null;
          return response.json().catch(function () { return null; }).then(function (data) {
            setupLocalError = data && data.error ? data.error : 'setup_bind_failed';
          });
        }).catch(function () {
          setupLocalError = 'setup_bind_failed';
        }).then(function () {
          setupBusy = false;
          if (reloading) return;
          return load();
        });
      };
    }
    if ($('claimQrStartBtn')) {
      $('claimQrStartBtn').onclick = function () {
        if (claimQrBusy) return;
        claimQrBusy = true;
        claimLocalError = '';
        renderClaimCard();
        var reloading = false;
        post(B.actionPath, { action: B.actions.QR_CLAIM_START }).then(function (response) {
          if (response && response.status === 401 && recoverExpiredSession()) { reloading = true; return null; }
          if (response.ok) return null;
          return response.json().catch(function () { return null; }).then(function (data) {
            claimLocalError = data && data.error ? data.error : 'qr_claim_failed';
          });
        }).catch(function () {
          claimLocalError = 'qr_claim_failed';
        }).then(function () {
          claimQrBusy = false;
          if (reloading) return;
          return load();
        });
      };
    }
    if ($('claimQrCancelBtn')) {
      $('claimQrCancelBtn').onclick = function () {
        if (claimQrBusy) return;
        claimQrBusy = true;
        claimLocalError = '';
        renderClaimCard();
        post(B.actionPath, { action: B.actions.QR_CLAIM_CANCEL }).then(function (response) {
          if (response && response.status === 401 && recoverExpiredSession()) return null;
          return null;
        }).catch(function () {
          return null;
        }).then(function () {
          claimQrBusy = false;
          return load();
        });
      };
    }
    if ($('claimSwitchServerBtn')) {
      $('claimSwitchServerBtn').onclick = function () {
        showPage('settings');
        if ($('settingsServerInput')) $('settingsServerInput').focus();
      };
    }
    if ($('settingsServerInput')) {
      $('settingsServerInput').oninput = function () {
        settingsServerEdited = true;
        settingsServerError = '';
        renderSettingsServer();
      };
    }
    if ($('settingsServerForm')) {
      $('settingsServerForm').onsubmit = function (event) {
        event.preventDefault();
        if (settingsServerBusy || isRemoteControlLocked()) return;
        var raw = String($('settingsServerInput').value || '').trim();
        if (!isValidHttpUrl(raw)) {
          settingsServerError = 'invalid_server_url';
          renderSettingsServer();
          $('settingsServerInput').focus();
          return;
        }
        ask(B.actions.OPEN_REBIND_PORTAL, raw);
      };
    }
    $('langSelect').onchange = function (event) {
      pref = event.target.value;
      writePref(pref);
      locale = resolveLocale();
      listSignature = '';
      permSignature = '';
      applyLocale();
      renderAll();
    };
    if (!B.publicNodeId) wasInSetup = true;
    showPage(B.publicNodeId ? 'home' : 'setup');
    renderAll();
    setInterval(tick, 1000);
    setInterval(load, 2000);
    load();
  }
  init();
})();
`;
