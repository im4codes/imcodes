/*
 * Copyright the IM.codes contributors.
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0 (MPL-2.0). If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/.
 * SPDX-License-Identifier: MPL-2.0
 */

/*
 * Pre-global.js bootstrap for Collabora Online (CODE).
 *
 * Loaded externally via <script src=".../branding-pre.js?v=..."> before global.js
 * (strictly CSP-compliant under `script-src 'self' 'unsafe-eval'`, zero inline script).
 *
 * On mobile/IM.codes compact sessions (`imcodes_mobile=1` or mobile narrow screen <= 768px):
 * 1. Marks <html> with `imcodes-collabora-mobile` (and `imcodes-collabora-readonly` when
 *    `permission=readonly`) before first paint so read-only chrome never flashes.
 * 2. Intercepts `window.mode` when global.js initializes BrowserProperties so global.js
 *    treats the session as `tablet` form factor (loading device-tablet.css instead of
 *    device-mobile.css and sending `deviceFormFactor=tablet` on initial WebSocket load),
 *    while leaving desktop viewports completely untouched.
 */
(function() {
	if (typeof window === 'undefined') return;

	var isMobileRequested = false;
	var isReadOnlyRequested = false;
	try {
		var search = window.location ? window.location.search : '';
		if (search && typeof URLSearchParams === 'function') {
			var params = new URLSearchParams(search);
			isMobileRequested = params.get('imcodes_mobile') === '1';
			isReadOnlyRequested = params.get('permission') === 'readonly';
		}
	} catch (e) {
		// ignore
	}

	var isNarrowMobileBrowser = false;
	try {
		var ua = typeof navigator !== 'undefined' && navigator.userAgent ? navigator.userAgent.toLowerCase() : '';
		var isMobileUa = typeof window.orientation !== 'undefined' || ua.indexOf('mobile') !== -1;
		if (isMobileUa) {
			var sw = window.screen && typeof window.screen.width === 'number' ? window.screen.width : 0;
			var sh = window.screen && typeof window.screen.height === 'number' ? window.screen.height : 0;
			var iw = typeof window.innerWidth === 'number' ? window.innerWidth : 0;
			if ((sw > 0 && sw < 768) || (sh > 0 && sh < 768) || (iw > 0 && iw <= 768)) {
				isNarrowMobileBrowser = true;
			}
		}
	} catch (e) {
		// ignore
	}

	if (!isMobileRequested && !isNarrowMobileBrowser) {
		return;
	}

	try {
		if (typeof document !== 'undefined' && document.documentElement && document.documentElement.classList) {
			document.documentElement.classList.add('imcodes-collabora-mobile');
			if (isReadOnlyRequested) {
				document.documentElement.classList.add('imcodes-collabora-readonly');
			}
		}
	} catch (e) {
		// ignore
	}

	function patchModeObject(modeObj) {
		if (!modeObj || typeof modeObj !== 'object') return modeObj;
		try {
			modeObj.isSmallScreenDevice = function() { return false; };
			modeObj.isTablet = function() { return true; };
			modeObj.getDeviceFormFactor = function() { return 'tablet'; };
		} catch (e) {
			// ignore
		}
		return modeObj;
	}

	try {
		var currentMode = window.mode ? patchModeObject(window.mode) : undefined;
		Object.defineProperty(window, 'mode', {
			configurable: true,
			enumerable: true,
			get: function() {
				return currentMode;
			},
			set: function(nextMode) {
				currentMode = patchModeObject(nextMode);
			},
		});
	} catch (e) {
		// ignore if non-configurable; branding.js will still sync post-global.js
	}
})();
