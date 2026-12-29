/*
 * SPDX-License-Identifier: GPL-2.0-only
 *
 * Copyright (C) 2022-2025 ImmortalWrt.org
 */

'use strict';
'require dom';
'require form';
'require poll';
'require rpc';
'require uci';
'require ui';
'require view';

/* Thanks to luci-app-aria2 */
const css = '				\
#log_textarea {				\
	padding: 10px;			\
	text-align: left;		\
}					\
#log_textarea pre {			\
	padding: .5rem;			\
	word-break: break-all;		\
	margin: 0;			\
}					\
.description {				\
	background-color: #33ccff;	\
}';

const connectionSites = [
	{ type: 'baidu', name: _('Baidu'), url: 'https://www.baidu.com/' },
	{ type: 'bilibili', name: _('Bilibili'), url: 'https://www.bilibili.com/' },
	{ type: 'jd', name: _('JD'), url: 'https://www.jd.com/' },
	{ type: 'google', name: _('Google'), url: 'https://www.google.com/' },
	{ type: 'github', name: _('GitHub'), url: 'https://github.com/' },
	{ type: 'youtube', name: _('YouTube'), url: 'https://www.youtube.com/' }
];

const connectionTestTimeout = 10000;

function getConnectionStatus() {
	const callConnStat = rpc.declare({
		object: 'luci.sbproxy',
		method: 'connection_check',
		params: ['site'],
		expect: { '': {} }
	});

	const table = E('table', { 'class': 'table' }, [
		E('tr', { 'class': 'tr table-titles' }, [
			E('th', { 'class': 'th' }, _('Website')),
			E('th', { 'class': 'th' }, _('URL')),
			E('th', { 'class': 'th' }, _('Connectivity')),
			E('th', { 'class': 'th' }, _('Latency'))
		])
	]);
	const statusElements = {};
	const rows = connectionSites.map((site) => {
		const state = E('strong', { 'style': 'color:gray' }, '-');
		const latency = E('span', {}, '-');
		statusElements[site.type] = { state, latency };

		return [
			site.name,
			E('a', {
				'href': site.url,
				'target': '_blank',
				'rel': 'noreferrer noopener',
				'style': 'word-break:break-all'
			}, site.url),
			state,
			latency
		];
	});
	cbi_update_table(table, rows);

	let running = false;
	let generation = 0;
	let testButton;

	const updateResult = (site, result) => {
		const elements = statusElements[site];
		if (!elements)
			return;

		if (result?.result) {
			elements.state.style.setProperty('color', 'green');
			dom.content(elements.state, _('Success'));
			dom.content(elements.latency, _('%s ms').format(result.latency_ms));
		} else {
			elements.state.style.setProperty('color', 'red');
			dom.content(elements.state, result?.timed_out ? _('Timed out') : _('Failed'));
			dom.content(elements.latency, '-');
		}
	};

	const runAllTests = () => {
		if (running)
			return Promise.resolve();

		running = true;
		testButton.disabled = true;
		const currentGeneration = ++generation;
		connectionSites.forEach((site) => {
			const elements = statusElements[site.type];
			elements.state.style.setProperty('color', 'gray');
			dom.content(elements.state, _('Testing...'));
			dom.content(elements.latency, '-');
		});

		return new Promise((resolve) => {
			let settled = false;
			const finish = (result) => {
				if (settled)
					return;

				settled = true;
				resolve(result);
			};
			const timer = window.setTimeout(() => finish({ timed_out: true }), connectionTestTimeout);

			L.resolveDefault(callConnStat('all'), { results: [] }).then((result) => {
				window.clearTimeout(timer);
				finish(result);
			});
		}).then((result) => {
			if (currentGeneration !== generation)
				return;

			const results = {};
			(result.results || []).forEach((siteResult) => {
				results[siteResult.site] = siteResult;
			});
			connectionSites.forEach((site) => {
				updateResult(site.type, results[site.type] || {
					result: false,
					timed_out: !!result.timed_out
				});
			});
		}).finally(() => {
			if (currentGeneration === generation) {
				running = false;
				testButton.disabled = false;
			}
		});
	};

	testButton = E('button', {
		'class': 'btn cbi-button cbi-button-action',
		'style': 'margin-left:4px',
		'click': ui.createHandlerFn(this, runAllTests)
	}, [ _('Test all') ]);

	const view = E('div', { 'class': 'cbi-map' }, [
		E('h3', { 'name': 'content', 'style': 'align-items:center;display:flex' }, [
			_('Connection Status'),
			testButton
		]),
		E('div', { 'class': 'cbi-section' }, [ table ])
	]);

	return view;
}

function getRuntimeLog(o, name, _option_index, section_id, _in_table) {
	const filename = o.option.split('_')[1];

	let section, log_level_el;
	switch (filename) {
	case 'sbproxy':
		section = null;
		break;
	case 'sing-box-c':
		section = 'config';
		break;
	case 'sing-box-s':
		section = 'server';
		break;
	}

	if (section) {
		const selected = uci.get('sbproxy', section, 'log_level') || 'warn';
		const choices = {
			trace: _('Trace'),
			debug: _('Debug'),
			info: _('Info'),
			warn: _('Warn'),
			error: _('Error'),
			fatal: _('Fatal'),
			panic: _('Panic')
		};

		log_level_el = E('select', {
			'id': o.cbid(section_id),
			'class': 'cbi-input-select',
			'style': 'margin-left: 4px; width: 6em;',
			'change': ui.createHandlerFn(this, (ev) => {
				uci.set('sbproxy', section, 'log_level', ev.target.value);
				return o.map.save(null, true).then(() => {
					ui.changes.apply(true);
				});
			})
		});

		Object.keys(choices).forEach((v) => {
			log_level_el.appendChild(E('option', {
				'value': v,
				'selected': (v === selected) ? '' : null
			}, [ choices[v] ]));
		});
	}

	const callLogTail = rpc.declare({
		object: 'luci.sbproxy',
		method: 'log_tail',
		params: ['type', 'token'],
		expect: { '': {} },
		reject: true
	});

	const callLogClean = rpc.declare({
		object: 'luci.sbproxy',
		method: 'log_clean',
		params: ['type'],
		expect: { '': {} },
		reject: true
	});

	const log_textarea = E('div', { 'id': 'log_textarea' },
		E('img', {
			'src': L.resource('icons/loading.svg'),
			'alt': _('Loading'),
			'style': 'vertical-align:middle'
		}, _('Collecting data...'))
	);

	const interval = Math.max(10, L.env.pollinterval);
	let token = '', shown, generation = 0, cleaning = false;
	function showLog(text) {
		if (shown === text) return;
		shown = text;
		dom.content(log_textarea, E('pre', { 'wrap': 'pre' }, [text]));
	}
	function showLogError(error) {
		token = '';
		showLog(_('Unknown error: %s.').format(error));
	}
	poll.add(async () => {
		if (document.hidden || cleaning) return;
		const requested = generation;
		try {
			const result = await callLogTail(filename, token);
			if (document.hidden || requested !== generation || result.busy || result.unchanged) return;
			if (result.missing) {
				token = '';
				showLog(_('Log file does not exist.'));
			} else if (typeof result.text === 'string' && result.token) {
				token = result.token;
				showLog(result.text.trim() || _('Log is empty.'));
			} else {
				showLogError(result.error || _('Failed'));
			}
		} catch (error) {
			if (!document.hidden && requested === generation)
				showLogError(error);
		}
	}, interval);

	async function cleanLog() {
		generation++;
		cleaning = true;
		try {
			const result = await callLogClean(filename);
			if (!result.result) {
				showLogError(result.error || _('Failed'));
				return;
			}
			token = '';
			showLog(_('Log is empty.'));
		} catch (error) {
			showLogError(error);
		} finally {
			cleaning = false;
		}
	}

	return E([
		E('style', [ css ]),
		E('div', {'class': 'cbi-map'}, [
			E('h3', {'name': 'content', 'style': 'align-items: center; display: flex;'}, [
				_('%s Log').format(name),
				log_level_el || '',
				E('button', {
					'class': 'btn cbi-button cbi-button-action',
					'style': 'margin-left: 4px;',
					'click': ui.createHandlerFn(this, cleanLog)
				}, [ _('Clean log') ])
			]),
			E('div', {'class': 'cbi-section'}, [
				log_textarea,
				E('div', {'style': 'text-align:right'},
					E('small', {}, _('Refresh every %s seconds.').format(interval))
				)
			])
		])
	]);
}

return view.extend({
	render() {
		let m, s, o;

		m = new form.Map('sbproxy');

		s = m.section(form.NamedSection, 'config', 'sbproxy');
		s.anonymous = true;

		o = s.option(form.DummyValue, '_connection_status');
		o.render = L.bind(getConnectionStatus, this);

		s = m.section(form.NamedSection, 'config', 'sbproxy');
		s.anonymous = true;

		o = s.option(form.DummyValue, '_sbproxy_logview');
		o.render = L.bind(getRuntimeLog, this, o, _('SBProxy'));

		o = s.option(form.DummyValue, '_sing-box-c_logview');
		o.render = L.bind(getRuntimeLog, this, o, _('sing-box Client'));

		o = s.option(form.DummyValue, '_sing-box-s_logview');
		o.render = L.bind(getRuntimeLog, this, o, _('sing-box Server'));

		return m.render();
	},

	handleSaveApply: null,
	handleSave: null,
	handleReset: null
});
