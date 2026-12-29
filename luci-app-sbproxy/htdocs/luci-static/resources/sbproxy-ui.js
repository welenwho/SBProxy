/* SPDX-License-Identifier: GPL-2.0-only */

'use strict';
'require baseclass';

return baseclass.extend({
	loadStyles() {
		if (document.getElementById('sbproxy-ui-styles'))
			return;

		// Use the release suffix of versioned LuCI views when it is available.
		// Bump the stylesheet revision for changes outside a release bump.
		const release = L.env.nodespec?.action?.path?.match(/-(\d[\w-]*-r\d+)$/)?.[1];
		const version = release || L.env.resource_version;
		document.head.appendChild(E('link', {
			id: 'sbproxy-ui-styles',
			rel: 'stylesheet',
			href: L.resource('sbproxy-ui.css') + '?v=1' + (version ? '-' + encodeURIComponent(version) : '')
		}));
	}
});
