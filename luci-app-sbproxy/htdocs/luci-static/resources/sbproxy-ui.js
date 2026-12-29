/* SPDX-License-Identifier: GPL-2.0-only */

'use strict';
'require baseclass';

const styles = {
	'sbproxy-ui': 3,
	'sbproxy-management': 1,
	'sbproxy/settings': 1,
	'view/sbproxy/node': 1
};

function handleApplyKey(event) {
	const button = event.target;
	if (!button.matches('#view:has(> .sbp-page) > .cbi-page-actions > .cbi-dropdown') ||
	    button.closest('[disabled], [inert]') || event.altKey || event.ctrlKey || event.metaKey)
		return;

	if (button.hasAttribute('open')) {
		// Some theme transitions never emit the transitionend that LuCI waits for before moving focus.
		if (event.defaultPrevented && event.key.startsWith('Arrow'))
			button.querySelector('ul.dropdown > li[selected]')?.focus({ preventScroll: true });
		return;
	}

	// Activate the current mode through LuCI's existing click handler.
	if (event.defaultPrevented || (event.key !== 'Enter' && event.key !== ' '))
		return;
	event.preventDefault();
	if (!event.repeat)
		button.click();
}

return baseclass.extend({
	loadStyles(...extra) {
		document.getElementById('view')?.addEventListener('keydown', handleApplyKey);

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
