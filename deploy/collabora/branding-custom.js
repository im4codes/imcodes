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
	// 1. Update initial-variables dataset in DOM if present
	try {
		var initVars = document.getElementById('initial-variables');
		if (initVars && initVars.dataset) {
			initVars.dataset.autoShowWelcome = 'false';
			initVars.dataset.enableWelcomeMessage = 'false';
		}
	} catch (e) {
		// ignore
	}

	// 2. Set window-level welcome configuration to false
	window.autoShowWelcome = false;
	window.enableWelcomeMessage = false;
})();
