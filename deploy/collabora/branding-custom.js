/*
 * Copyright the IM.codes contributors.
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0 (MPL-2.0). If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/.
 * SPDX-License-Identifier: MPL-2.0
 */

/*
 * Collabora Online (CODE) custom branding overrides and welcome suppression.
 *
 * Loaded by coolwsd via /usr/share/coolwsd/browser/dist/branding.js.
 *
 * 1. Suppresses welcome dialog / tour popup and update notifications by:
 *    - Setting runtime window flags (autoShowWelcome = false, enableWelcomeMessage = false).
 *    - Updating initial-variables dataset in DOM if present.
 * 2. Neutralizes default Collabora branding URLs, promotional links, and about dialog extras.
 * 3. Preserves menubar file icon (.document-logo / createDocument action) untouched.
 */

var brandProductName = '';
var brandProductURL = '';
var brandProductFAQURL = '';

(function() {
	var isMobileRequested = false;
	var isReadOnlyRequested = false;
	var isRestorePending = false;
	try {
		var search = typeof window !== 'undefined' && window.location ? window.location.search : '';
		if (search && typeof URLSearchParams === 'function') {
			var params = new URLSearchParams(search);
			isMobileRequested = params.get('imcodes_mobile') === '1';
			isReadOnlyRequested = params.get('permission') === 'readonly';
			isRestorePending = params.get('imcodes_restore_pending') === '1';
		}
	} catch (e) {
		// ignore
	}

	var isSmallScreenMobile = false;
	try {
		if (typeof window !== 'undefined' && window.mode && typeof window.mode.isSmallScreenDevice === 'function') {
			isSmallScreenMobile = Boolean(window.mode.isSmallScreenDevice());
		}
		if (!isSmallScreenMobile && typeof window !== 'undefined' && window.L && window.L.Browser && window.L.Browser.mobile) {
			var vw = window.innerWidth || (window.screen && window.screen.width) || 0;
			if (vw > 0 && vw <= 768) {
				isSmallScreenMobile = true;
			}
		}
	} catch (e) {
		// ignore
	}

	var shouldUseTabletCompact = isMobileRequested || isSmallScreenMobile;

	// 1. Update initial-variables dataset in DOM if present
	try {
		var initVars = document.getElementById('initial-variables');
		if (initVars && initVars.dataset) {
			initVars.dataset.autoShowWelcome = 'false';
			initVars.dataset.enableWelcomeMessage = 'false';
			if (shouldUseTabletCompact) {
				initVars.dataset.userInterfaceMode = 'classic';
			}
		}
	} catch (e) {
		// ignore
	}

	// 2. Set window-level welcome configuration to false
	window.autoShowWelcome = false;
	window.enableWelcomeMessage = false;

	// 3. On mobile/narrow viewports, override Collabora's phone-only UI mode AND sync globals/stylesheets
	//    populated by synchronous global.js before deferred bundle.js executes, while preserving
	//    L.Browser.mobile touch scrolling, caret selection, and visualViewport handling.
	if (shouldUseTabletCompact && typeof window !== 'undefined') {
		if (!window.mode || typeof window.mode !== 'object') {
			window.mode = {};
		}
		window.mode.isSmallScreenDevice = function() { return false; };
		window.mode.isTablet = function() { return true; };
		window.mode.getDeviceFormFactor = function() { return 'tablet'; };
		window.deviceFormFactor = 'tablet';
		window.userInterfaceMode = 'classic';
		try {
			if (!window.uiDefaults || typeof window.uiDefaults !== 'object') {
				window.uiDefaults = {};
			}
			window.uiDefaults.compactMode = 'true';
			window.uiDefaults.smartZoom = 'true';
			window.uiDefaults.textSidebar = 'false';
			window.uiDefaults.spreadsheetSidebar = 'false';
			window.uiDefaults.presentationSidebar = 'false';
			window.uiDefaults.textRuler = 'false';
			window.uiDefaults.presentation = window.uiDefaults.presentation && typeof window.uiDefaults.presentation === 'object'
				? window.uiDefaults.presentation
				: {};
			window.uiDefaults.presentation.ShowNavigator = 'false';
			window.uiDefaults.drawing = window.uiDefaults.drawing && typeof window.uiDefaults.drawing === 'object'
				? window.uiDefaults.drawing
				: {};
			window.uiDefaults.drawing.ShowNavigator = 'false';
			if (window.prefs && window.prefs._localStorageCache && typeof window.prefs._localStorageCache === 'object') {
				window.prefs._localStorageCache.compactMode = 'true';
				window.prefs._localStorageCache.smartZoom = 'true';
				window.prefs._localStorageCache['presentation.ShowNavigator'] = 'false';
				window.prefs._localStorageCache['drawing.ShowNavigator'] = 'false';
			}
		} catch (e) {
			// ignore
		}
		try {
			if (document && typeof document.querySelectorAll === 'function') {
				var styleLinks = document.querySelectorAll('link[rel="stylesheet"]');
				for (var i = 0; i < styleLinks.length; i++) {
					var linkEl = styleLinks[i];
					var href = linkEl && typeof linkEl.getAttribute === 'function' ? linkEl.getAttribute('href') : '';
					if (!href) continue;
					if (href.indexOf('device-mobile.css') !== -1) {
						linkEl.setAttribute('href', href.replace('device-mobile.css', 'device-tablet.css'));
					} else if (href.indexOf('branding-mobile.css') !== -1) {
						linkEl.setAttribute('href', href.replace('branding-mobile.css', 'branding-tablet.css'));
					}
				}
			}
		} catch (e) {
			// ignore
		}
		try {
			if (document && document.documentElement && document.documentElement.classList) {
				if (typeof document.documentElement.classList.add === 'function') {
					document.documentElement.classList.add('imcodes-collabora-mobile');
					if (isReadOnlyRequested) {
						document.documentElement.classList.add('imcodes-collabora-readonly');
					}
				}
			}
		} catch (e) {
			// ignore
		}

		var setMobileReadOnlyClass = function(isReadOnly) {
			try {
				var cls = document && document.documentElement ? document.documentElement.classList : null;
				if (!cls) return;
				if (isReadOnly) {
					if (typeof cls.add === 'function') cls.add('imcodes-collabora-readonly');
				} else {
					if (typeof cls.remove === 'function') cls.remove('imcodes-collabora-readonly');
				}
			} catch (e) {
				// ignore
			}
		};

		// On phone (<768px) classic-tablet mode, Collabora may hide or omit the hamburger label inside #toolbar-hamburger.
		// Sync a dedicated proxy label inside #toolbar-hamburger reactively across the 767px/768px breakpoint without moving nav.main-nav's own button.
		var isNarrowPhoneViewport = function() {
			try {
				if (typeof window.matchMedia === 'function') {
					var mql = window.matchMedia('(max-width: 767px)');
					if (mql && typeof mql.matches === 'boolean') return mql.matches;
				}
			} catch (e) {
				// ignore
			}
			try {
				var vw = Number(window.innerWidth) || (document.documentElement && Number(document.documentElement.clientWidth)) || 0;
				return vw > 0 && vw <= 767;
			} catch (e) {
				return false;
			}
		};

		var syncPhoneMenuHamburger = function() {
			try {
				if (typeof document === 'undefined' || !document.getElementById) return;
				var menuState = document.getElementById('main-menu-state');
				var hamburgerHost = document.getElementById('toolbar-hamburger');
				if (!isNarrowPhoneViewport()) {
					if (hamburgerHost && typeof hamburgerHost.querySelectorAll === 'function') {
						var injected = hamburgerHost.querySelectorAll('.imcodes-mobile-menu-btn');
						for (var hi = 0; hi < injected.length; hi++) {
							var node = injected[hi];
							if (node && typeof node.remove === 'function') {
								node.remove();
							} else if (node && node.parentNode && typeof node.parentNode.removeChild === 'function') {
								node.parentNode.removeChild(node);
							}
						}
					}
					if (menuState && menuState.checked) menuState.checked = false;
					return;
				}
				if (!menuState || !hamburgerHost) return;
				var existing = typeof hamburgerHost.querySelector === 'function'
					? hamburgerHost.querySelector('.main-menu-btn, #main-menu-btn')
					: null;
				if (existing) return;
				if (typeof document.createElement === 'function' && typeof hamburgerHost.appendChild === 'function') {
					var label = document.createElement('label');
					label.className = 'main-menu-btn imcodes-mobile-menu-btn';
					label.setAttribute('for', 'main-menu-state');
					label.setAttribute('role', 'button');
					label.setAttribute('aria-label', 'Menu');
					var icon = document.createElement('span');
					icon.className = 'main-menu-btn-icon';
					label.appendChild(icon);
					hamburgerHost.appendChild(label);
				}
			} catch (e) {
				// ignore
			}
		};

		if (typeof window.matchMedia === 'function') {
			try {
				var phoneMenuMql = window.matchMedia('(max-width: 767px)');
				if (phoneMenuMql) {
					if (typeof phoneMenuMql.addEventListener === 'function') {
						phoneMenuMql.addEventListener('change', syncPhoneMenuHamburger);
					} else if (typeof phoneMenuMql.addListener === 'function') {
						phoneMenuMql.addListener(syncPhoneMenuHamburger);
					}
				}
			} catch (e) {
				// ignore
			}
		}
		if (typeof window.addEventListener === 'function') {
			window.addEventListener('resize', syncPhoneMenuHamburger);
		}

		if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
			document.addEventListener('DOMContentLoaded', syncPhoneMenuHamburger);
			document.addEventListener('click', function(ev) {
				try {
					if (!isNarrowPhoneViewport()) return;
					var menuState = typeof document.getElementById === 'function' ? document.getElementById('main-menu-state') : null;
					if (!menuState || !menuState.checked) return;
					var target = ev && ev.target;
					if (!target || typeof target.closest !== 'function') return;
					if (target.closest('#main-menu') || target.closest('#toolbar-hamburger') || target.closest('.main-menu-btn') || target.id === 'main-menu-state') {
						return;
					}
					menuState.checked = false;
				} catch (e) {
					// ignore
				}
			}, true);
			setTimeout(syncPhoneMenuHamburger, 0);
			setTimeout(syncPhoneMenuHamburger, 400);
		}

		var autoEditCompleted = false;
		var isWaitingAutoEditTransition = function() {
			if (isReadOnlyRequested || autoEditCompleted) return false;
			try {
				var appObj = window.app;
				var mapObj = appObj && appObj.map;
				if (!appObj || !mapObj || !mapObj.wopi) return false;
				if (appObj.file && appObj.file.permission === 'readonly') return false;
				if (mapObj.wopi.UserCanWrite === false) return false;
				if (typeof appObj.isReadOnly === 'function' && appObj.isReadOnly()) return false;
				return true;
			} catch (e) {
				return false;
			}
		};

		var syncMobileReadOnlyClass = function(permHint) {
			if (permHint === 'edit') {
				autoEditCompleted = true;
				setMobileReadOnlyClass(false);
				syncPhoneMenuHamburger();
				return;
			}
			if (permHint === 'readonly' || permHint === 'view') {
				if (!isWaitingAutoEditTransition()) {
					setMobileReadOnlyClass(true);
				}
				return;
			}
			try {
				var appObj = window.app;
				var mapObj = appObj && appObj.map;
				if (!appObj || !mapObj) {
					if (isReadOnlyRequested) setMobileReadOnlyClass(true);
					return;
				}
				if (isReadOnlyRequested || (typeof appObj.isReadOnly === 'function' && appObj.isReadOnly()) || (mapObj.wopi && mapObj.wopi.UserCanWrite === false)) {
					setMobileReadOnlyClass(true);
					return;
				}
				var isCurrentlyReadonly = typeof mapObj.isReadOnlyMode === 'function'
					? mapObj.isReadOnlyMode()
					: mapObj._permission === 'readonly';
				if (!isCurrentlyReadonly) {
					setMobileReadOnlyClass(false);
					syncPhoneMenuHamburger();
				} else if (!isWaitingAutoEditTransition()) {
					setMobileReadOnlyClass(true);
				}
			} catch (e) {
				// ignore
			}
		};

		// Collabora's tablet/mobile setPermission() always starts view-first readonly with
		// #mobile-edit-button even when mode=edit and WOPI UserCanWrite=true. When edit mode is
		// explicitly permitted and not readonly, transition once into editable compact mode so users
		// do not face an extra modal lock step; strictly never trigger in readonly sessions.
		if (!isReadOnlyRequested && typeof document !== 'undefined') {
			var lastClickAt = 0;
			var observer = null;
			var pollTimer = null;
			var stopAutoEditWatcher = function() {
				if (observer && typeof observer.disconnect === 'function') {
					observer.disconnect();
					observer = null;
				}
				if (pollTimer !== null) {
					clearInterval(pollTimer);
					pollTimer = null;
				}
			};
			var tryEnterMobileEditMode = function() {
				if (autoEditCompleted) {
					stopAutoEditWatcher();
					return;
				}
				try {
					var searchNow = window.location ? window.location.search : '';
					if (searchNow && typeof URLSearchParams === 'function' && new URLSearchParams(searchNow).get('permission') === 'readonly') {
						autoEditCompleted = true;
						syncMobileReadOnlyClass('readonly');
						stopAutoEditWatcher();
						return;
					}
					var appObj = window.app;
					var mapObj = appObj && appObj.map;
					if (!appObj || !mapObj || !mapObj.wopi) return;
					if (mapObj._docLoaded !== true || mapObj.wopi._appLoaded !== true) return;
					if (appObj.file && appObj.file.permission !== 'edit') {
						autoEditCompleted = true;
						syncMobileReadOnlyClass();
						stopAutoEditWatcher();
						return;
					}
					if (mapObj.wopi.UserCanWrite !== true) {
						autoEditCompleted = true;
						syncMobileReadOnlyClass('readonly');
						stopAutoEditWatcher();
						return;
					}
					if (typeof appObj.isReadOnly === 'function' && appObj.isReadOnly()) {
						autoEditCompleted = true;
						syncMobileReadOnlyClass('readonly');
						stopAutoEditWatcher();
						return;
					}
					if (typeof mapObj._shouldStartReadOnly === 'function' && mapObj._shouldStartReadOnly()) return;
					var isCurrentlyReadonly = typeof mapObj.isReadOnlyMode === 'function'
						? mapObj.isReadOnlyMode()
						: mapObj._permission === 'readonly';
					if (!isCurrentlyReadonly) {
						autoEditCompleted = true;
						setMobileReadOnlyClass(false);
						stopAutoEditWatcher();
						return;
					}
					var editBtn = document.getElementById('mobile-edit-button');
					if (!editBtn) return;
					var btnDisplay = editBtn.style ? editBtn.style.display : '';
					if (btnDisplay === 'none') return;
					var now = Date.now();
					if (now - lastClickAt < 250) return;
					lastClickAt = now;
					if (typeof editBtn.click === 'function') {
						editBtn.click();
					} else if (typeof mapObj._switchToEditMode === 'function') {
						mapObj._switchToEditMode();
					}
					setMobileReadOnlyClass(false);
				} catch (e) {
					// ignore
				}
			};
			if (typeof MutationObserver === 'function' && document.documentElement) {
				try {
					observer = new MutationObserver(tryEnterMobileEditMode);
					observer.observe(document.documentElement, {
						childList: true,
						subtree: true,
						attributes: true,
						attributeFilter: ['style', 'class'],
					});
				} catch (e) {
					// ignore
				}
			}
			var attempts = 0;
			pollTimer = setInterval(function() {
				attempts++;
				tryEnterMobileEditMode();
				if (attempts >= 120) {
					stopAutoEditWatcher();
				}
			}, 100);
			setTimeout(tryEnterMobileEditMode, 0);
		}
	}

	// 4. Mobile Writer auto fit-width + Viewport capture & restore bridge for seamless double-buffered reloads
	if (window.__imcodesViewportBridgeInstalled) return;
	window.__imcodesViewportBridgeInstalled = true;

	var hasRestoredViewport = isRestorePending;
	var userInteractedZoom = false;
	var initialFitWidthApplied = false;
	var applyingAutoFitZoom = false;
	var fitWidthTimer = null;
	var centerScrollTimer = null;
	var fitWidthRetries = 0;

	function clearScheduledFitWidth() {
		if (fitWidthTimer !== null) {
			clearTimeout(fitWidthTimer);
			fitWidthTimer = null;
		}
		if (centerScrollTimer !== null) {
			clearTimeout(centerScrollTimer);
			centerScrollTimer = null;
		}
	}

	function resolveAllowedOrigins() {
		var origins = [];
		function addOrigin(raw) {
			if (!raw || typeof raw !== 'string') return;
			var trimmed = raw.trim();
			if (!trimmed || trimmed === '*') return;
			try {
				var parsed = new URL(trimmed, window.location.href);
				if (!parsed || parsed.username || parsed.password) return;
				var normalizedOrigin = null;
				if (parsed.origin && parsed.origin !== 'null') {
					normalizedOrigin = parsed.origin;
				} else if (
					(parsed.protocol === 'capacitor:' ||
						parsed.protocol === 'ionic:' ||
						parsed.protocol === 'app:' ||
						parsed.protocol === 'tauri:') &&
					parsed.hostname &&
					parsed.hostname.toLowerCase() === 'localhost' &&
					!parsed.port
				) {
					normalizedOrigin = parsed.protocol + '//localhost';
				}
				if (normalizedOrigin && origins.indexOf(normalizedOrigin) === -1) {
					origins.push(normalizedOrigin);
				}
			} catch (e) {
				// ignore malformed origin
			}
		}
		try { addOrigin(window.postMessageOriginExt); } catch (e) {}
		try { addOrigin(window.postMessageOrigin); } catch (e) {}
		try { addOrigin(window.app && window.app.map && window.app.map.wopi && window.app.map.wopi.PostMessageOrigin); } catch (e) {}
		try { addOrigin(document.referrer); } catch (e) {}
		if (origins.length === 0) {
			try {
				if (window.location && window.location.origin && window.location.origin !== 'null') {
					origins.push(window.location.origin);
				}
			} catch (e) {}
		}
		return origins;
	}

	function parseMessagePayload(data) {
		if (!data) return null;
		if (typeof data === 'string') {
			try {
				var parsed = JSON.parse(data);
				return parsed && typeof parsed === 'object' ? parsed : null;
			} catch (e) {
				return null;
			}
		}
		return typeof data === 'object' ? data : null;
	}

	function getScrollContainer() {
		var selectors = [
			function() { return document.getElementById('document-container'); },
			function() { return document.querySelector('.leaflet-container'); },
			function() { return document.getElementById('map'); },
			function() { return document.scrollingElement || document.documentElement || document.body; }
		];
		var firstFound = null;
		for (var i = 0; i < selectors.length; i += 1) {
			try {
				var el = selectors[i]();
				if (!el) continue;
				if (!firstFound) firstFound = el;
				var sh = Number(el.scrollHeight) || 0;
				var ch = Number(el.clientHeight) || 0;
				var sw = Number(el.scrollWidth) || 0;
				var cw = Number(el.clientWidth) || 0;
				var st = Number(el.scrollTop) || 0;
				var sl = Number(el.scrollLeft) || 0;
				if (sh > ch || sw > cw || st > 0 || sl > 0) {
					return el;
				}
			} catch (e) {
				// ignore selector failure
			}
		}
		return firstFound;
	}

	function getDocLayer() {
		try {
			return window.app && window.app.map ? window.app.map._docLayer : null;
		} catch (e) {
			return null;
		}
	}

	function getDocType() {
		var docLayer = getDocLayer();
		try {
			if (docLayer && typeof docLayer._docType === 'string') return docLayer._docType;
		} catch (e) {}
		try {
			if (document.querySelector('.spreadsheet-tab')) return 'spreadsheet';
			if (document.querySelector('.preview-frame')) return 'presentation';
		} catch (e) {}
		return '';
	}

	function isValidZoomLevel(z) {
		return typeof z === 'number' && isFinite(z) && z > 0 && z <= 40;
	}

	function isValidZoomPercent(p) {
		return typeof p === 'number' && isFinite(p) && p >= 10 && p <= 1000;
	}

	function captureCollaboraZoom(docLayer) {
		var out = {};
		try {
			var map = window.app && window.app.map ? window.app.map : null;
			if (map && typeof map.getZoom === 'function') {
				var z = map.getZoom();
				if (isValidZoomLevel(z)) out.zoom = z;
			}
			if (map && typeof map.zoomToFactor === 'function' && isValidZoomLevel(out.zoom)) {
				var factor = map.zoomToFactor(out.zoom);
				if (typeof factor === 'number' && isFinite(factor) && factor > 0) {
					var pct = Math.round(factor * 100);
					if (isValidZoomPercent(pct)) out.zoomPercent = pct;
				}
			}
		} catch (e) {}
		try {
			if (!isValidZoomPercent(out.zoomPercent)) {
				var zoomEl = document.querySelector('#zoom-input, #tb_actionbar_item_zoom .w2ui-tb-caption, #zoom .ui-combobox-input');
				var rawZoomText = zoomEl ? (zoomEl.value !== undefined ? zoomEl.value : zoomEl.textContent) : '';
				var match = String(rawZoomText || '').match(/(\d+(?:\.\d+)?)\s*%/);
				if (match && match[1]) {
					var parsedPct = parseFloat(match[1]);
					if (isValidZoomPercent(parsedPct)) out.zoomPercent = parsedPct;
				}
			}
		} catch (e) {}
		if (!isValidZoomPercent(out.zoomPercent) && docLayer && isValidZoomLevel(docLayer._zoom)) {
			// Ignore synthetic negative/zero _zoom; keep valid level only
			if (!isValidZoomLevel(out.zoom)) out.zoom = docLayer._zoom;
		}
		return out;
	}

	function captureViewportSnapshot() {
		var sc = getScrollContainer();
		var scrollTop = sc ? Math.max(0, Number(sc.scrollTop) || 0) : 0;
		var scrollLeft = sc ? Math.max(0, Number(sc.scrollLeft) || 0) : 0;
		var maxScrollTop = sc ? Math.max(0, (Number(sc.scrollHeight) || 0) - (Number(sc.clientHeight) || 0)) : 0;
		var maxScrollLeft = sc ? Math.max(0, (Number(sc.scrollWidth) || 0) - (Number(sc.clientWidth) || 0)) : 0;
		var scrollHeight = sc ? Math.max(0, Number(sc.scrollHeight) || 0) : 0;

		var docLayer = getDocLayer();
		var zoomInfo = captureCollaboraZoom(docLayer);

		var snapshot = {
			kind: 'collabora',
			scrollTop: scrollTop,
			scrollLeft: scrollLeft,
			scrollHeight: scrollHeight,
			scrollRatioY: maxScrollTop > 0 ? Math.max(0, Math.min(1, scrollTop / maxScrollTop)) : 0,
			scrollRatioX: maxScrollLeft > 0 ? Math.max(0, Math.min(1, scrollLeft / maxScrollLeft)) : 0
		};
		if (isValidZoomLevel(zoomInfo.zoom)) snapshot.zoom = zoomInfo.zoom;
		if (isValidZoomPercent(zoomInfo.zoomPercent)) snapshot.zoomPercent = zoomInfo.zoomPercent;

		var docType = getDocType();

		// Sheet / slide index & name
		try {
			if (docLayer && typeof docLayer._selectedPart === 'number' && isFinite(docLayer._selectedPart)) {
				if (docType === 'presentation') {
					snapshot.slideIndex = docLayer._selectedPart;
				} else if (docType !== 'text') {
					snapshot.sheetIndex = docLayer._selectedPart;
					if (Array.isArray(docLayer._partNames) && typeof docLayer._partNames[docLayer._selectedPart] === 'string') {
						snapshot.sheetName = docLayer._partNames[docLayer._selectedPart];
					}
				}
			}
		} catch (e) {}

		// DOM fallback for Calc tabs
		try {
			var selectedTab = document.querySelector('.spreadsheet-tab-selected');
			if (selectedTab) {
				var tabText = (selectedTab.textContent || '').trim();
				if (tabText && !snapshot.sheetName) snapshot.sheetName = tabText;
				var allTabs = document.querySelectorAll('.spreadsheet-tab');
				for (var ti = 0; ti < allTabs.length; ti += 1) {
					if (allTabs[ti] === selectedTab) {
						if (typeof snapshot.sheetIndex !== 'number') snapshot.sheetIndex = ti;
						break;
					}
				}
			}
		} catch (e) {}

		// DOM fallback for Impress slide thumbnails
		try {
			if (typeof snapshot.slideIndex !== 'number') {
				var selectedSlide = document.querySelector('.preview-frame-selected');
				if (selectedSlide) {
					var allSlides = document.querySelectorAll('.preview-frame');
					for (var si = 0; si < allSlides.length; si += 1) {
						if (allSlides[si] === selectedSlide) {
							snapshot.slideIndex = si;
							break;
						}
					}
				}
			}
		} catch (e) {}

		// Calc active cell ref from formula name box
		try {
			if (docType !== 'text' && docType !== 'presentation') {
				var addrInput = document.querySelector('#addressInput input, input#addressInput, #sc-inputbar input[aria-label]');
				if (addrInput && typeof addrInput.value === 'string') {
					var addr = addrInput.value.trim();
					if (/^\$?[A-Z]{1,3}\$?\d+(?::\$?[A-Z]{1,3}\$?\d+)?$/i.test(addr)) {
						snapshot.cellRef = addr;
					}
				}
			}
		} catch (e) {}

		// Writer / PDF page index
		try {
			if (docLayer && typeof docLayer._currentPage === 'number' && isFinite(docLayer._currentPage)) {
				snapshot.pageIndex = docLayer._currentPage;
				if (typeof docLayer._pages === 'number' && isFinite(docLayer._pages) && docLayer._pages > 0) {
					snapshot.pageCount = docLayer._pages;
				}
			} else {
				var pageStatusEl = document.getElementById('StatePageNumber') || document.getElementById('PageStatus');
				var statusText = pageStatusEl && pageStatusEl.textContent ? pageStatusEl.textContent : '';
				var pageMatch = statusText.match(/\b(\d+)\s*(?:\/|of)\s*(\d+)\b/i);
				if (pageMatch && pageMatch[1]) {
					snapshot.pageIndex = Math.max(0, parseInt(pageMatch[1], 10) - 1);
					if (pageMatch[2]) {
						var parsedCount = parseInt(pageMatch[2], 10);
						if (isFinite(parsedCount) && parsedCount > 0) snapshot.pageCount = parsedCount;
					}
				}
			}
		} catch (e) {}

		return snapshot;
	}

	function applyZoomFirst(snapshot) {
		if (!snapshot || typeof snapshot !== 'object') return false;
		var map = null;
		try { map = window.app && window.app.map ? window.app.map : null; } catch (e) {}
		if (!map) return false;
		try {
			if (isValidZoomLevel(snapshot.zoom) && typeof map.setZoom === 'function') {
				var curZoom = typeof map.getZoom === 'function' ? map.getZoom() : null;
				if (!isValidZoomLevel(curZoom) || Math.abs(curZoom - snapshot.zoom) > 0.001) {
					map.setZoom(snapshot.zoom, { animate: false });
					return true;
				}
				return false;
			}
			if (isValidZoomPercent(snapshot.zoomPercent) && typeof map.sendUnoCommand === 'function') {
				map.sendUnoCommand('.uno:ScalingFactor', {
					ScalingFactor: { type: 'long', value: Math.round(snapshot.zoomPercent) }
				});
				return true;
			}
		} catch (e) {}
		return false;
	}

	function restorePartAndCell(snapshot) {
		var navResult = { pageNavigated: false, pageMovedScroll: false };
		if (!snapshot || typeof snapshot !== 'object') return navResult;
		var docLayer = getDocLayer();
		var map = null;
		try { map = window.app && window.app.map ? window.app.map : null; } catch (e) {}

		// 1. Restore Calc sheet or Impress slide part
		try {
			var targetPart = null;
			if (typeof snapshot.slideIndex === 'number' && isFinite(snapshot.slideIndex)) {
				targetPart = Math.max(0, Math.floor(snapshot.slideIndex));
			} else {
				if (typeof snapshot.sheetName === 'string' && snapshot.sheetName) {
					if (docLayer && Array.isArray(docLayer._partNames)) {
						var byName = docLayer._partNames.indexOf(snapshot.sheetName);
						if (byName >= 0) targetPart = byName;
					}
					if (targetPart === null) {
						var tabs = document.querySelectorAll('.spreadsheet-tab');
						for (var i = 0; i < tabs.length; i += 1) {
							if ((tabs[i].textContent || '').trim() === snapshot.sheetName) {
								targetPart = i;
								break;
							}
						}
					}
				}
				if (targetPart === null && typeof snapshot.sheetIndex === 'number' && isFinite(snapshot.sheetIndex)) {
					targetPart = Math.max(0, Math.floor(snapshot.sheetIndex));
				}
			}

			if (targetPart !== null) {
				var currentPart = (docLayer && typeof docLayer._selectedPart === 'number') ? docLayer._selectedPart : null;
				if (map && typeof map.setPart === 'function') {
					if (currentPart === null || currentPart !== targetPart) {
						map.setPart(targetPart);
					}
				} else if (typeof snapshot.slideIndex !== 'number') {
					var domTabs = document.querySelectorAll('.spreadsheet-tab');
					var targetTab = domTabs && domTabs[targetPart];
					if (targetTab && (!targetTab.classList || !targetTab.classList.contains('spreadsheet-tab-selected'))) {
						if (typeof targetTab.click === 'function') targetTab.click();
					}
				} else {
					var domSlides = document.querySelectorAll('.preview-frame');
					var targetSlide = domSlides && domSlides[targetPart];
					if (targetSlide && (!targetSlide.classList || !targetSlide.classList.contains('preview-frame-selected'))) {
						if (typeof targetSlide.click === 'function') targetSlide.click();
					}
				}
			}
		} catch (e) {}

		// 2. Restore Writer / PDF page anchor after zoom stabilization when available
		try {
			var isWriterCandidate = typeof snapshot.slideIndex !== 'number' && typeof snapshot.sheetIndex !== 'number' && typeof snapshot.sheetName !== 'string';
			if (isWriterCandidate && typeof snapshot.pageIndex === 'number' && isFinite(snapshot.pageIndex) && snapshot.pageIndex >= 0) {
				var targetPage = Math.max(0, Math.floor(snapshot.pageIndex));
				if (docLayer && typeof docLayer._pages === 'number' && isFinite(docLayer._pages) && docLayer._pages > 0) {
					targetPage = Math.min(Math.floor(docLayer._pages) - 1, targetPage);
				}
				var curPage = (docLayer && typeof docLayer._currentPage === 'number' && isFinite(docLayer._currentPage))
					? docLayer._currentPage
					: null;
				if (targetPage > 0 || (curPage !== null && curPage !== targetPage)) {
					var scBefore = getScrollContainer();
					var topBefore = scBefore ? (Number(scBefore.scrollTop) || 0) : 0;
					if (map && typeof map.goToPage === 'function') {
						map.goToPage(targetPage);
						navResult.pageNavigated = true;
					} else if (docLayer && typeof docLayer.goToPage === 'function') {
						docLayer.goToPage(targetPage);
						navResult.pageNavigated = true;
					} else if (map && typeof map.sendUnoCommand === 'function') {
						map.sendUnoCommand('.uno:GotoPage', {
							Page: { type: 'unsigned short', value: targetPage + 1 }
						});
						navResult.pageNavigated = true;
					}
					if (navResult.pageNavigated && scBefore) {
						var topAfter = Number(scBefore.scrollTop) || 0;
						if (topAfter !== topBefore) {
							navResult.pageMovedScroll = true;
						}
					}
				}
			}
		} catch (e) {}

		// 3. Restore Calc selected cell when safe and available
		try {
			if (typeof snapshot.cellRef === 'string' && /^\$?[A-Z]{1,3}\$?\d+(?::\$?[A-Z]{1,3}\$?\d+)?$/i.test(snapshot.cellRef)) {
				if (map && typeof map.sendUnoCommand === 'function') {
					map.sendUnoCommand('.uno:GoToCell', {
						ToPoint: { type: 'string', value: snapshot.cellRef }
					});
				}
			}
		} catch (e) {}

		return navResult;
	}

	function computeTargetOffset(wanted, ratio, maxScroll, zeroSizedDom, preferRatio) {
		if (preferRatio && typeof ratio === 'number' && isFinite(ratio) && ratio >= 0 && maxScroll > 0) {
			return Math.round(Math.max(0, Math.min(1, ratio)) * maxScroll);
		}
		if (typeof wanted === 'number' && isFinite(wanted) && wanted >= 0) {
			if (maxScroll > 0) return Math.min(maxScroll, wanted);
			if (zeroSizedDom) return wanted;
			return 0;
		}
		if (typeof ratio === 'number' && isFinite(ratio) && maxScroll > 0) {
			return Math.round(Math.max(0, Math.min(1, ratio)) * maxScroll);
		}
		return 0;
	}

	function applyScrollPosition(snapshot, partNavResult) {
		var sc = getScrollContainer();
		if (!sc) return { applied: false, ready: true };
		var sh = Number(sc.scrollHeight) || 0;
		var ch = Number(sc.clientHeight) || 0;
		var sw = Number(sc.scrollWidth) || 0;
		var cw = Number(sc.clientWidth) || 0;
		var maxTop = Math.max(0, sh - ch);
		var maxLeft = Math.max(0, sw - cw);
		var zeroSizedDom = sh === 0 && ch === 0 && sw === 0 && cw === 0;

		var isWriterRestore = typeof snapshot.slideIndex !== 'number'
			&& typeof snapshot.sheetIndex !== 'number'
			&& typeof snapshot.sheetName !== 'string'
			&& typeof snapshot.cellRef !== 'string';
		var heightChangedSignificant = isWriterRestore
			&& typeof snapshot.scrollHeight === 'number'
			&& isFinite(snapshot.scrollHeight)
			&& snapshot.scrollHeight > 0
			&& sh > 0
			&& Math.abs(sh - snapshot.scrollHeight) / snapshot.scrollHeight > 0.15;

		var hasPositiveScrollTop = typeof snapshot.scrollTop === 'number' && isFinite(snapshot.scrollTop) && snapshot.scrollTop > 0;
		var hasPositiveRatioY = typeof snapshot.scrollRatioY === 'number' && isFinite(snapshot.scrollRatioY) && snapshot.scrollRatioY > 0;

		var keepPageAnchoredTop = Boolean(
			partNavResult && (
				(partNavResult.pageMovedScroll && (heightChangedSignificant || !hasPositiveScrollTop))
				|| (partNavResult.pageNavigated && !hasPositiveScrollTop && !hasPositiveRatioY)
			)
		);

		var targetTop = keepPageAnchoredTop
			? (Number(sc.scrollTop) || 0)
			: computeTargetOffset(snapshot.scrollTop, snapshot.scrollRatioY, maxTop, zeroSizedDom, heightChangedSignificant);
		var targetLeft = computeTargetOffset(snapshot.scrollLeft, snapshot.scrollRatioX, maxLeft, zeroSizedDom, false);

		try {
			if (typeof sc.scrollTo === 'function') {
				sc.scrollTo({ top: targetTop, left: targetLeft, behavior: 'auto' });
			}
		} catch (e) {}
		if (!keepPageAnchoredTop) {
			try { sc.scrollTop = targetTop; } catch (e) {}
		}
		try { sc.scrollLeft = targetLeft; } catch (e) {}
		try {
			if (typeof Event === 'function' && typeof sc.dispatchEvent === 'function') {
				sc.dispatchEvent(new Event('scroll'));
			}
		} catch (e) {}

		var needsVerticalScroll = !keepPageAnchoredTop && (hasPositiveScrollTop || hasPositiveRatioY);
		var scrollableReady = zeroSizedDom || !needsVerticalScroll || maxTop > 0;
		return { applied: true, ready: scrollableReady };
	}

	function scheduleFrame(fn) {
		if (typeof window.requestAnimationFrame === 'function') {
			window.requestAnimationFrame(fn);
		} else {
			window.setTimeout(fn, 16);
		}
	}

	if (typeof window.addEventListener !== 'function') return;

	window.addEventListener('message', function(event) {
		try {
			if (!window.parent || window.parent === window || event.source !== window.parent) return;
			var allowedOrigins = resolveAllowedOrigins();
			if (!event.origin || allowedOrigins.indexOf(event.origin) === -1) return;
			var msg = parseMessagePayload(event.data);
			if (!msg || typeof msg.type !== 'string') return;

			if (msg.type === 'imcodes_capture_viewport') {
				var snap = captureViewportSnapshot();
				event.source.postMessage({
					type: 'imcodes_viewport_snapshot',
					requestId: msg.requestId,
					snapshot: snap
				}, event.origin);
				return;
			}

			if (msg.type === 'imcodes_restore_viewport') {
				hasRestoredViewport = true;
				clearScheduledFitWidth();
				var targetSnap = msg.snapshot && typeof msg.snapshot === 'object' ? msg.snapshot : {};
				var zoomChanged = applyZoomFirst(targetSnap);
				var partRestored = false;
				var partNavResult = null;
				var attempts = 0;
				var maxAttempts = zoomChanged ? 6 : 5;
				var finishRestore = function(restored) {
					try {
						event.source.postMessage({
							type: 'imcodes_viewport_restored',
							requestId: msg.requestId,
							restored: Boolean(restored)
						}, event.origin);
					} catch (e) {}
				};
				var step = function() {
					if (!partRestored) {
						partNavResult = restorePartAndCell(targetSnap);
						partRestored = true;
					}
					attempts += 1;
					var res = applyScrollPosition(targetSnap, partNavResult);
					if ((res.ready && attempts >= 2) || attempts >= maxAttempts) {
						finishRestore(res.applied);
						return;
					}
					scheduleFrame(step);
				};
				if (zoomChanged) {
					// Wait at least 1 layout frame after zoom change so post-zoom scrollHeight & canvas settle before restoring scroll.
					scheduleFrame(step);
				} else {
					step();
				}
			}
		} catch (e) {
			// Fail soft; never disrupt Collabora UI
		}
	});

	if (shouldUseTabletCompact) {
		var lastAutoFitZoom = null;
		var lastAutoFitAvailW = 0;
		var lastAutoFitSource = null;
		var lastAutoFitPageW = 0;
		var autoFitRefZoom = null;
		var autoFitZoomStep = null;

		var clampZoomValue = function(mapObj, z) {
			var minZ = 1;
			var maxZ = 13;
			try {
				if (mapObj && typeof mapObj.getMinZoom === 'function') {
					var mMin = Number(mapObj.getMinZoom());
					if (isFinite(mMin) && mMin > 0) minZ = Math.max(0.5, mMin);
				}
				if (mapObj && typeof mapObj.getMaxZoom === 'function') {
					var mMax = Number(mapObj.getMaxZoom());
					if (isFinite(mMax) && mMax > minZ) maxZ = Math.min(13, mMax);
				}
			} catch (e) {}
			return Math.round(Math.min(maxZ, Math.max(minZ, z)) * 100) / 100;
		};

		var resolveCurrentDocType = function(appObj, mapObj) {
			var docType = getDocType();
			if (!docType && mapObj && typeof mapObj.getDocType === 'function') {
				docType = mapObj.getDocType() || '';
			}
			if (!docType && appObj && appObj.activeDocument && appObj.activeDocument.activeLayout && appObj.activeDocument.activeLayout.type === 'ViewLayoutWriter') {
				docType = 'text';
			}
			return docType;
		};

		var refreshMobileWriterLayout = function(appObj, activeLayout) {
			try {
				if (activeLayout && typeof activeLayout.refreshVisibleAreaRectangle === 'function') {
					activeLayout.refreshVisibleAreaRectangle();
				}
			} catch (e) {}
			try {
				if (activeLayout && typeof activeLayout.rebuildSingleWindowView === 'function') {
					activeLayout.rebuildSingleWindowView();
				}
			} catch (e) {}
			try {
				if (appObj && appObj.sectionContainer && typeof appObj.sectionContainer.requestReDraw === 'function') {
					appObj.sectionContainer.requestReDraw();
				}
			} catch (e) {}
		};

		var installMobileWriterTopAnchor = function(appObj, mapObj) {
			try {
				if (!appObj || !appObj.activeDocument || !appObj.activeDocument.activeLayout) return false;
				var docType = resolveCurrentDocType(appObj, mapObj);
				if (docType !== 'text') return false;
				var activeLayout = appObj.activeDocument.activeLayout;
				if (!activeLayout || activeLayout.type !== 'ViewLayoutWriter') return false;
				if (typeof activeLayout.getCenteringOffset !== 'function') return false;
				if (activeLayout.getCenteringOffset.__imcodesTopAnchored) return false;

				var origGetCenteringOffset = activeLayout.getCenteringOffset;
				var wrappedGetCenteringOffset = function() {
					var offset = origGetCenteringOffset.apply(this, arguments);
					try {
						var appNow = window.app;
						var mapNow = appNow && appNow.map ? appNow.map : null;
						var docTypeNow = resolveCurrentDocType(appNow, mapNow);
						var layoutNow = appNow && appNow.activeDocument ? appNow.activeDocument.activeLayout : null;
						if (
							docTypeNow === 'text'
							&& layoutNow === this
							&& layoutNow.type === 'ViewLayoutWriter'
							&& Array.isArray(offset)
							&& offset.length >= 2
						) {
							var dprNow = Number(appNow && appNow.dpiScale) || 1;
							var maxTopOffset = Math.round(8 * dprNow);
							var curY = Number(offset[1]);
							if (isFinite(curY) && curY > maxTopOffset) {
								return [offset[0], maxTopOffset].concat(offset.slice(2));
							}
						}
					} catch (e) {}
					return offset;
				};
				wrappedGetCenteringOffset.__imcodesTopAnchored = true;
				activeLayout.getCenteringOffset = wrappedGetCenteringOffset;
				refreshMobileWriterLayout(appObj, activeLayout);
				return true;
			} catch (e) {
				return false;
			}
		};

		var centerMobileWriterHorizontally = function(onlyIfAtStart) {
			if (hasRestoredViewport || userInteractedZoom) return false;
			try {
				var sc = getScrollContainer();
				if (!sc) return false;
				var sw = Number(sc.scrollWidth) || 0;
				var cw = Number(sc.clientWidth) || 0;
				if (sw > cw && cw > 0) {
					if (onlyIfAtStart && (Number(sc.scrollLeft) || 0) > 0) {
						return true;
					}
					sc.scrollLeft = Math.max(0, Math.round((sw - cw) / 2));
					return true;
				}
			} catch (e) {}
			return false;
		};

		var scheduleMobileWriterCenter = function() {
			if (centerScrollTimer !== null) {
				clearTimeout(centerScrollTimer);
				centerScrollTimer = null;
			}
			if (hasRestoredViewport || userInteractedZoom) return;
			if (centerMobileWriterHorizontally(false)) return;
			centerScrollTimer = setTimeout(function() {
				centerScrollTimer = null;
				if (!hasRestoredViewport && !userInteractedZoom) {
					centerMobileWriterHorizontally(true);
				}
			}, 60);
		};

		var measureMobileWriterFitWidth = function(appObj, mapObj, activeLayout) {
			var canScale = Boolean(appObj.activeDocument && typeof appObj.activeDocument.getScaleZoom === 'function');
			if (!canScale) return { status: 'unsupported' };

			var dpr = Number(appObj.dpiScale) || 1;
			var marginCorePx = Math.round(8 * dpr);
			var anchor = activeLayout && typeof activeLayout.getDocumentAnchorSection === 'function'
				? activeLayout.getDocumentAnchorSection()
				: null;
			var sc = getScrollContainer();
			var cw = sc && Number(sc.clientWidth) > 0 ? Number(sc.clientWidth) : (Number(window.innerWidth) || 0);

			var availCoreW = 0;
			var availCssW = 0;
			if (anchor && Array.isArray(anchor.size) && Number(anchor.size[0]) > marginCorePx) {
				availCoreW = Number(anchor.size[0]) - marginCorePx;
				availCssW = Math.round(Number(anchor.size[0]) / dpr) - 8;
			} else if (cw > 16) {
				availCssW = cw - 8;
				availCoreW = Math.round(availCssW * dpr);
			}

			if (!(availCoreW > 0)) {
				return { status: 'wait' };
			}

			// 1) Actual single-row page width via app.file.writer.pageRectangleList * twipsToPixels (matches real ViewLayoutWriter)
			var pagesCoreW = 0;
			var measureSource = null;
			var rectList = appObj.file && appObj.file.writer && Array.isArray(appObj.file.writer.pageRectangleList)
				? appObj.file.writer.pageRectangleList
				: null;
			var t2p = Number(appObj.twipsToPixels);
			if (rectList && rectList.length > 0 && isFinite(t2p) && t2p > 0) {
				var maxPageTwipsW = 0;
				for (var ri = 0; ri < rectList.length; ri++) {
					var rect = rectList[ri];
					if (Array.isArray(rect) && isFinite(Number(rect[2])) && Number(rect[2]) > maxPageTwipsW) {
						maxPageTwipsW = Number(rect[2]);
					}
				}
				if (maxPageTwipsW > 0) {
					pagesCoreW = maxPageTwipsW * t2p;
					measureSource = 'pageRects';
				}
			}

			// 2) Layout getPagesWidth() (present on ViewLayoutMultiPage / mocks)
			if (!(pagesCoreW > 0) && activeLayout && typeof activeLayout.getPagesWidth === 'function') {
				var layoutPagesW = Number(activeLayout.getPagesWidth()) || 0;
				if (layoutPagesW > 0) {
					pagesCoreW = layoutPagesW;
					measureSource = 'layout';
				}
			}

			// 3) activeDocument.fileSize.pX (core pixels)
			if (
				!(pagesCoreW > 0)
				&& appObj.activeDocument
				&& appObj.activeDocument.fileSize
				&& Number(appObj.activeDocument.fileSize.pX) > 0
			) {
				pagesCoreW = Number(appObj.activeDocument.fileSize.pX);
				measureSource = 'fileSize';
			}

			var ratio = null;
			var measuredPageW = 0;
			var measuredAvailW = availCoreW;
			if (pagesCoreW > 0) {
				ratio = availCoreW / pagesCoreW;
				measuredPageW = pagesCoreW;
			} else if (typeof mapObj.getDocSize === 'function' && availCssW > 8) {
				// 4) Fallback to map.getDocSize().x (CSS px)
				var docSize = mapObj.getDocSize();
				if (docSize && Number(docSize.x) > 0) {
					ratio = availCssW / Number(docSize.x);
					measuredPageW = Number(docSize.x);
					measureSource = 'docSize';
				}
			}

			if (ratio === null || !isFinite(ratio) || ratio <= 0) {
				return { status: 'wait' };
			}

			var rawRatio = ratio;
			var currentMapZoom = typeof mapObj.getZoom === 'function' ? Number(mapObj.getZoom()) : NaN;
			if (!isFinite(currentMapZoom)) {
				try {
					var zProbe = Number(appObj.activeDocument.getScaleZoom(1));
					if (isFinite(zProbe)) currentMapZoom = zProbe;
				} catch (e) {}
			}
			var currentFactor = (typeof mapObj.zoomToFactor === 'function' && isFinite(currentMapZoom))
				? Number(mapObj.zoomToFactor(currentMapZoom))
				: NaN;
			var hasFactor = isFinite(currentFactor) && currentFactor > 0;
			if (!hasFactor) {
				try {
					if (autoFitZoomStep === null) {
						var z1 = Number(appObj.activeDocument.getScaleZoom(1));
						var z2 = Number(appObj.activeDocument.getScaleZoom(2));
						if (isFinite(z1) && isFinite(z2) && z2 - z1 > 1e-6) {
							autoFitZoomStep = z2 - z1;
						}
					}
					if (autoFitRefZoom !== null && isFinite(currentMapZoom) && autoFitZoomStep !== null) {
						currentFactor = Math.pow(2, (currentMapZoom - autoFitRefZoom) / autoFitZoomStep);
						hasFactor = isFinite(currentFactor) && currentFactor > 0;
					} else {
						var uiZoomInfo = captureCollaboraZoom(getDocLayer());
						if (isValidZoomPercent(uiZoomInfo.zoomPercent)) {
							currentFactor = uiZoomInfo.zoomPercent / 100;
							hasFactor = true;
							if (isFinite(currentMapZoom) && autoFitZoomStep !== null) {
								autoFitRefZoom = currentMapZoom - (Math.log(currentFactor) / Math.LN2) * autoFitZoomStep;
							}
						} else if (isFinite(currentMapZoom) && autoFitZoomStep !== null) {
							autoFitRefZoom = (
								availCssW > 0
								&& availCssW <= 540
								&& currentMapZoom <= 7
								&& rawRatio >= 0.88
								&& rawRatio <= 1.08
							) ? 10 : currentMapZoom;
							currentFactor = Math.pow(2, (currentMapZoom - autoFitRefZoom) / autoFitZoomStep);
							hasFactor = isFinite(currentFactor) && currentFactor > 0;
						}
					}
				} catch (e) {}
			}
			var fullPageScale = hasFactor ? (currentFactor * rawRatio) : rawRatio;
			var effectiveRatio = rawRatio;
			var contentZoomed = false;

			// On narrow portrait Writer viewports (< ~540px CSS), fitting 100% of A4 paper margins
			// shrinks body text to ~45-48%. Fit printable content width (~68% of paper) within a
			// readable 68-76% range so text is clear on open while margins bleed symmetrically.
			if (availCssW > 0 && availCssW <= 540 && fullPageScale < 0.72) {
				var targetScale = Math.max(0.68, Math.min(0.76, fullPageScale / 0.68));
				effectiveRatio = hasFactor ? (targetScale / currentFactor) : targetScale;
				contentZoomed = targetScale > fullPageScale + 0.005;
			}

			return {
				status: 'ready',
				source: measureSource,
				availW: measuredAvailW,
				pageW: measuredPageW,
				ratio: effectiveRatio,
				contentZoomed: contentZoomed,
			};
		};

		var applyMobileWriterFitWidthOnce = function(forceRecheck) {
			fitWidthTimer = null;
			if (hasRestoredViewport || userInteractedZoom) return false;
			if (initialFitWidthApplied && forceRecheck !== true) return false;
			try {
				var appObj = window.app;
				var mapObj = appObj && appObj.map ? appObj.map : null;
				if (!appObj || !mapObj) return false;
				var docType = resolveCurrentDocType(appObj, mapObj);
				if (docType !== 'text') {
					if (docType) initialFitWidthApplied = true;
					return false;
				}

				var activeLayout = appObj.activeDocument && appObj.activeDocument.activeLayout
					? appObj.activeDocument.activeLayout
					: null;
				if (activeLayout && (activeLayout.type === 'ViewLayoutMultiPage' || activeLayout.theUserChoseTheView === true)) {
					initialFitWidthApplied = true;
					return false;
				}

				installMobileWriterTopAnchor(appObj, mapObj);

				var measured = measureMobileWriterFitWidth(appObj, mapObj, activeLayout);
				if (measured.status === 'wait') {
					if (!initialFitWidthApplied && fitWidthRetries < 15) {
						fitWidthRetries += 1;
						fitWidthTimer = setTimeout(applyMobileWriterFitWidthOnce, 100);
					}
					return false;
				}
				if (measured.status !== 'ready') {
					if (
						!initialFitWidthApplied
						&& mapObj.uiManager
						&& mapObj.uiManager.actionsMap
						&& typeof mapObj.uiManager.actionsMap.fitwidthzoom === 'function'
					) {
						applyingAutoFitZoom = true;
						try {
							mapObj.uiManager.actionsMap.fitwidthzoom();
						} finally {
							applyingAutoFitZoom = false;
						}
						initialFitWidthApplied = true;
						refreshMobileWriterLayout(appObj, activeLayout);
						return true;
					}
					return false;
				}

				var availChanged = !(lastAutoFitAvailW > 0)
					|| Math.abs(measured.availW - lastAutoFitAvailW) > Math.max(2, lastAutoFitAvailW * 0.02);
				var sourceChanged = measured.source !== lastAutoFitSource;
				var pageWChanged = !(lastAutoFitPageW > 0)
					|| Math.abs(measured.pageW - lastAutoFitPageW) > Math.max(2, lastAutoFitPageW * 0.02);
				var currentMapZoom = typeof mapObj.getZoom === 'function' ? Number(mapObj.getZoom()) : NaN;
				var zoomDriftedFromTarget = lastAutoFitZoom !== null
					&& isFinite(currentMapZoom)
					&& Math.abs(currentMapZoom - lastAutoFitZoom) > 0.02;

				if (initialFitWidthApplied && !availChanged && !sourceChanged && !pageWChanged && !zoomDriftedFromTarget) {
					return Math.abs(measured.ratio - 1) <= 0.02 || !isFinite(currentMapZoom) || Math.abs(currentMapZoom - lastAutoFitZoom) <= 0.02;
				}

				lastAutoFitAvailW = measured.availW;
				lastAutoFitSource = measured.source;
				lastAutoFitPageW = measured.pageW;
				var wasInitialFitApplied = initialFitWidthApplied;
				if (Math.abs(measured.ratio - 1) <= 0.02) {
					if (isFinite(currentMapZoom)) {
						lastAutoFitZoom = currentMapZoom;
					}
					initialFitWidthApplied = true;
					refreshMobileWriterLayout(appObj, activeLayout);
					if (measured.contentZoomed && !wasInitialFitApplied) {
						scheduleMobileWriterCenter();
					}
					return true;
				}

				var targetZoom = clampZoomValue(mapObj, appObj.activeDocument.getScaleZoom(measured.ratio));
				if (!isValidZoomLevel(targetZoom)) {
					return false;
				}

				applyingAutoFitZoom = true;
				try {
					if (activeLayout && typeof activeLayout.applyZoom === 'function') {
						activeLayout.applyZoom(targetZoom);
					} else if (typeof mapObj.setZoom === 'function') {
						mapObj.setZoom(targetZoom, { animate: false });
					}
				} finally {
					applyingAutoFitZoom = false;
				}
				lastAutoFitZoom = targetZoom;
				initialFitWidthApplied = true;
				refreshMobileWriterLayout(appObj, activeLayout);
				if (measured.contentZoomed) {
					scheduleMobileWriterCenter();
				}
				return true;
			} catch (e) {
				// Fail soft
				return false;
			}
		};

		var scheduleMobileWriterFitWidth = function(forceRecheck) {
			if (hasRestoredViewport || userInteractedZoom) return;
			if (initialFitWidthApplied && forceRecheck !== true) return;
			if (forceRecheck === true) {
				clearScheduledFitWidth();
				fitWidthTimer = setTimeout(function() {
					applyMobileWriterFitWidthOnce(true);
				}, 80);
				return;
			}
			if (fitWidthTimer !== null) return;
			fitWidthTimer = setTimeout(applyMobileWriterFitWidthOnce, 80);
		};

		var wrapCollaboraFitWidthZoom = function(appObj, mapObj) {
			try {
				var docLayer = mapObj && mapObj._docLayer;
				if (!docLayer || typeof docLayer._fitWidthZoom !== 'function') return;
				if (docLayer._fitWidthZoom.__imcodesWrapped) return;
				var origFitWidthZoom = docLayer._fitWidthZoom;
				var wrappedFitWidthZoom = function() {
					try {
						var appNow = window.app || appObj;
						var mapNow = (appNow && appNow.map) || mapObj;
						var docTypeNow = resolveCurrentDocType(appNow, mapNow);
						var activeLayoutNow = appNow && appNow.activeDocument ? appNow.activeDocument.activeLayout : null;
						if (
							docTypeNow === 'text'
							&& !(activeLayoutNow && (activeLayoutNow.type === 'ViewLayoutMultiPage' || activeLayoutNow.theUserChoseTheView === true))
						) {
							if (hasRestoredViewport || userInteractedZoom) {
								return;
							}
							if (applyMobileWriterFitWidthOnce(true)) {
								return;
							}
							applyingAutoFitZoom = true;
							try {
								return origFitWidthZoom.apply(this, arguments);
							} finally {
								applyingAutoFitZoom = false;
							}
						}
					} catch (e) {}
					return origFitWidthZoom.apply(this, arguments);
				};
				wrappedFitWidthZoom.__imcodesWrapped = true;
				docLayer._fitWidthZoom = wrappedFitWidthZoom;
			} catch (e) {
				// ignore
			}
		};

		if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
			document.addEventListener('touchstart', function(ev) {
				if (ev && ev.touches && ev.touches.length >= 2) {
					userInteractedZoom = true;
					clearScheduledFitWidth();
				}
			}, { passive: true, capture: true });
			document.addEventListener('wheel', function(ev) {
				if (ev && ev.ctrlKey) {
					userInteractedZoom = true;
					clearScheduledFitWidth();
				}
			}, { passive: true, capture: true });
		}

		var eventsBound = false;
		var mapBound = false;
		var resizeListenerBound = false;
		var runtimeBindAttempts = 0;
		var runtimeBindTimer = null;

		var bindRuntimeHooks = function() {
			var appObj = window.app;
			if (!appObj) return;

			if (!eventsBound && appObj.events && typeof appObj.events.on === 'function') {
				eventsBound = true;
				appObj.events.on('updatepermission', function(ev) {
					var perm = ev && ev.detail && typeof ev.detail.perm === 'string'
						? ev.detail.perm
						: (ev && typeof ev.perm === 'string' ? ev.perm : undefined);
					if (typeof syncMobileReadOnlyClass === 'function') {
						syncMobileReadOnlyClass(perm);
					}
					var curMap = appObj.map || null;
					wrapCollaboraFitWidthZoom(appObj, curMap);
					installMobileWriterTopAnchor(appObj, curMap);
					scheduleMobileWriterFitWidth(initialFitWidthApplied);
				});
			}

			var mapObj = appObj.map;
			if (mapObj) {
				wrapCollaboraFitWidthZoom(appObj, mapObj);
			}
			if (!mapBound && mapObj && typeof mapObj.on === 'function') {
				mapBound = true;
				mapObj.on('zoomstart', function() {
					if (!applyingAutoFitZoom && mapObj._docLoaded === true) {
						userInteractedZoom = true;
						clearScheduledFitWidth();
					}
				});
				mapObj.on('docloaded', function() {
					if (typeof syncMobileReadOnlyClass === 'function') {
						syncMobileReadOnlyClass();
					}
					wrapCollaboraFitWidthZoom(appObj, mapObj);
					installMobileWriterTopAnchor(appObj, mapObj);
					scheduleMobileWriterFitWidth();
				});
				mapObj.on('resize', function() {
					wrapCollaboraFitWidthZoom(appObj, mapObj);
					installMobileWriterTopAnchor(appObj, mapObj);
					scheduleMobileWriterFitWidth(initialFitWidthApplied);
				});
			}

			if (!resizeListenerBound && typeof window.addEventListener === 'function') {
				resizeListenerBound = true;
				window.addEventListener('resize', function() {
					var curApp = window.app;
					var curMap = curApp && curApp.map ? curApp.map : null;
					if (curApp && curMap && curMap._docLoaded === true) {
						scheduleMobileWriterFitWidth(initialFitWidthApplied);
					}
				});
			}

			if (mapObj && mapObj._docLoaded === true) {
				if (typeof syncMobileReadOnlyClass === 'function') {
					syncMobileReadOnlyClass();
				}
				wrapCollaboraFitWidthZoom(appObj, mapObj);
				installMobileWriterTopAnchor(appObj, mapObj);
				scheduleMobileWriterFitWidth();
			}

			if (eventsBound && mapBound && runtimeBindTimer !== null) {
				clearInterval(runtimeBindTimer);
				runtimeBindTimer = null;
			}
		};

		bindRuntimeHooks();
		if (!eventsBound || !mapBound) {
			runtimeBindTimer = setInterval(function() {
				runtimeBindAttempts += 1;
				bindRuntimeHooks();
				if (runtimeBindAttempts >= 150 && runtimeBindTimer !== null) {
					clearInterval(runtimeBindTimer);
					runtimeBindTimer = null;
				}
			}, 100);
		}
	}
})();
