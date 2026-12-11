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
	try {
		var search = typeof window !== 'undefined' && window.location ? window.location.search : '';
		if (search && typeof URLSearchParams === 'function') {
			var params = new URLSearchParams(search);
			isMobileRequested = params.get('imcodes_mobile') === '1';
			isReadOnlyRequested = params.get('permission') === 'readonly';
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
				document.documentElement.classList.add('imcodes-collabora-mobile');
			}
		} catch (e) {
			// ignore
		}

		// Collabora's tablet/mobile setPermission() always starts view-first readonly with
		// #mobile-edit-button even when mode=edit and WOPI UserCanWrite=true. When edit mode is
		// explicitly permitted and not readonly, transition once into editable compact mode so users
		// do not face an extra modal lock step; strictly never trigger in readonly sessions.
		if (!isReadOnlyRequested && typeof document !== 'undefined') {
			var autoEditCompleted = false;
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
						stopAutoEditWatcher();
						return;
					}
					var appObj = window.app;
					var mapObj = appObj && appObj.map;
					if (!appObj || !mapObj || !mapObj.wopi) return;
					if (mapObj._docLoaded !== true || mapObj.wopi._appLoaded !== true) return;
					if (appObj.file && appObj.file.permission !== 'edit') return;
					if (mapObj.wopi.UserCanWrite !== true) return;
					if (typeof appObj.isReadOnly === 'function' && appObj.isReadOnly()) return;
					if (typeof mapObj._shouldStartReadOnly === 'function' && mapObj._shouldStartReadOnly()) return;
					var isCurrentlyReadonly = typeof mapObj.isReadOnlyMode === 'function'
						? mapObj.isReadOnlyMode()
						: mapObj._permission === 'readonly';
					if (!isCurrentlyReadonly) {
						autoEditCompleted = true;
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

	// 4. Viewport capture & restore bridge for seamless double-buffered reloads
	if (window.__imcodesViewportBridgeInstalled) return;
	window.__imcodesViewportBridgeInstalled = true;

	function resolveAllowedOrigins() {
		var origins = [];
		function addOrigin(raw) {
			if (!raw || typeof raw !== 'string') return;
			var trimmed = raw.trim();
			if (!trimmed || trimmed === '*') return;
			try {
				var parsed = new URL(trimmed, window.location.href);
				if (parsed && parsed.origin && parsed.origin !== 'null' && origins.indexOf(parsed.origin) === -1) {
					origins.push(parsed.origin);
				}
			} catch (e) {
				// ignore malformed origin
			}
		}
		try { addOrigin(window.postMessageOriginExt); } catch (e) {}
		try { addOrigin(window.postMessageOrigin); } catch (e) {}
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
				var st = Number(el.scrollTop) || 0;
				var sl = Number(el.scrollLeft) || 0;
				if (sh > ch || st > 0 || sl > 0) {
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
})();
