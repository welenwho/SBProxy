/* SPDX-License-Identifier: GPL-2.0-only */

'use strict';
'require baseclass';

const styles = {
	'sbproxy-ui': 3,
	'sbproxy-management': 1,
	'sbproxy/settings': 1,
	'view/sbproxy/node': 1
};

return baseclass.extend({
	loadStyles(...extra) {
		// Use the release suffix of versioned LuCI views when it is available.
		// Bump the stylesheet revision for changes outside a release bump.
		const release = L.env.nodespec?.action?.path?.match(/-(\d[\w-]*-r\d+)$/)?.[1];
		const version = release || L.env.resource_version;
		for (const name of ['sbproxy-ui', ...extra]) {
			const id = name.replace(/\//g, '-') + '-styles';
			if (document.getElementById(id))
				continue;

			document.head.appendChild(E('link', {
				id,
				rel: 'stylesheet',
				href: L.resource(name + '.css') + '?v=' + styles[name] + (version ? '-' + encodeURIComponent(version) : '')
			}));
		}
	}
});
