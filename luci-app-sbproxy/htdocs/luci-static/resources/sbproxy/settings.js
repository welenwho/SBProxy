// SPDX-License-Identifier: GPL-2.0-only
'use strict';
'require baseclass';
'require dom';
'require form';
'require poll';
'require rpc';
'require ui';

const callServiceList = rpc.declare({
	object: 'service',
	method: 'list',
	params: ['name'],
	expect: { '': {} },
	reject: true
});

function activatePane(pane) {
	if (!pane?.matches('[data-tab-active="false"]'))
		return;

	const menu = pane.parentElement.previousElementSibling;
	const tab = menu?.querySelector('[data-tab="%s"]'.format(pane.dataset.tab));
	if (tab && tab.style.display !== 'none')
		tab.querySelector('a').click();
}

function revealInvalidField(root) {
	const invalid = Array.from(root.querySelectorAll('.cbi-input-invalid'))
		.find(field => !field.closest('.hidden, .inactive'));
	if (!invalid)
		return;

	for (let node = invalid.parentElement; node && node !== root; node = node.parentElement) {
		if (node.matches('details'))
			node.open = true;
		activatePane(node);
	}

	const focus = () => {
		const field = invalid.closest('[data-field]');
		const message = invalid.dataset.tooltip;
		if (field && message && !field.querySelector('.sbp-settings-error')) {
			const notice = E('p', {
				class: 'sbp-notice sbp-settings-error',
				role: 'alert',
				'data-state': 'error'
			}, [message]);
			(field.querySelector('.cbi-value-field') || field).appendChild(notice);
			const clear = () => {
				notice.remove();
				field.removeEventListener('input', clear);
				field.removeEventListener('widget-update', clear);
			};
			field.addEventListener('input', clear);
			field.addEventListener('widget-update', clear);
		}
		invalid.scrollIntoView({ block: 'nearest' });
		invalid.focus({ preventScroll: true });
	};
	requestAnimationFrame(() => {
		// Map.save() displays LuCI's error dialog on the main page.
		const dismiss = root.closest('.modal') ? null :
			document.querySelector('body.modal-overlay-active #modal_overlay [data-modal-cancel]');
		if (dismiss)
			dismiss.addEventListener('click', () => requestAnimationFrame(focus), { once: true });
		else
			focus();
	});
}

function formWidgets(root) {
	const widgets = new Map();
	for (const field of root.querySelectorAll('[data-field]')) {
		const id = field.dataset.field;
		const option = dom.findClassInstance(field);
		const widget = option?.getUIElement?.(id.split('.')[2]);
		if (widget)
			widgets.set(id, widget);
	}
	return widgets;
}

function updateDisclosures(root) {
	if (!root)
		return;

	for (const group of root.querySelectorAll('.sbp-settings-disclosure'))
		group.classList.toggle('hidden', !group.querySelector(':scope > [data-field]:not(.hidden)'));
	ui.tabs.updateTabs(null, root);
}

function mapLayout(map, view, arrange) {
	const renderContents = map.renderContents;
	const parse = map.parse;
	const checkDepends = map.checkDepends;

	if (arrange) {
		map.checkDepends = function(...args) {
			checkDepends.apply(this, args);
			updateDisclosures(this.root);
		};
	}

	map.renderContents = function() {
		const open = new Set(Array.from(this.root?.querySelectorAll('details[open]') || [], el => el.dataset.settingsGroup));
		const activeTabs = Array.from(this.root?.querySelectorAll('[data-tab-title][data-tab-active="true"]') || [], el => el.id);
		return renderContents.call(this).then(root => {
			root.classList.add('sbp-page', 'sbp-page--' + view);
			arrange?.(root, open);
			if (arrange)
				updateDisclosures(root);

			const widgets = formWidgets(root);
			this.settingsInitialValues = new Map(Array.from(widgets, ([id, widget]) => [id, JSON.stringify(widget.getValue())]));
			if (this.settingsDraft) {
				for (const [id, value] of this.settingsDraft)
					widgets.get(id)?.setValue(value);
				this.checkDepends();
				for (const id of activeTabs)
					activatePane(this.findElement('id', id));
			}
			return root;
		});
	};

	map.parse = function() {
		return parse.call(this).catch(error => {
			revealInvalidField(this.root);
			throw error;
		});
	};
}

return baseclass.extend({
	render(map, view, arrange) {
		mapLayout(map, view, arrange);
		return map.render().then(root => E('div', {}, [
			E('link', { rel: 'stylesheet', href: L.resource('sbproxy/settings.css') }),
			root
		]));
	},

	addStatus(map, instance, version, loadInfo) {
		let running;
		let info = '';
		let checked = false;
		const showStatus = summary => {
			if (!checked || !summary)
				return;
			const status = summary.querySelector('.sbp-status');
			const label = running == null ? _('Status unavailable') : running ? _('Running') : _('Not running');
			if (status.textContent !== String(label)) {
				status.dataset.state = running == null ? 'warning' : running ? 'success' : 'neutral';
				status.textContent = label;
			}
			const runtime = summary.querySelector('.sbp-settings-runtime');
			if (runtime.textContent !== String(info))
				runtime.textContent = info;
		};

		const section = map.section(form.TypedSection);
		section.render = () => {
			const summary = E('div', { class: 'sbp-summary sbp-settings-status' }, [
				E('p', { role: 'status' }, [
					E('strong', { class: 'sbp-status' }, [_('Collecting data...')]),
					E('span', { class: 'sbp-settings-runtime' }),
					E('span', { class: 'sbp-meta sbp-settings-version' }, [version ? 'sing-box ' + version : ''])
				])
			]);
			showStatus(summary);
			return summary;
		};

		poll.add(() => Promise.all([
			L.resolveDefault(callServiceList('sbproxy'), null),
			loadInfo ? L.resolveDefault(loadInfo(), '') : ''
		]).then(([services, current]) => {
			running = services == null ? null : services.sbproxy?.instances?.[instance]?.running === true;
			info = current;
			checked = true;
			showStatus(map.root?.querySelector('.sbp-settings-status'));
		}));
	},

	groupFields(pane, key, title, fields, open) {
		const rows = fields.map(option => Array.from(pane.children).find(row => row.dataset.name === option))
			.filter(Boolean);
		if (!rows.length)
			return;

		const group = E('details', {
			class: 'sbp-disclosure sbp-settings-disclosure',
			'data-settings-group': key,
			open: open.has(key) || null
		}, E('summary', {}, [title]));
		rows[0].before(group);
		group.append(...rows);
	},

	grid(grid, view, title, arrange) {
		const renderContents = grid.renderContents;
		const renderSectionAdd = grid.renderSectionAdd;
		const renderRowActions = grid.renderRowActions;
		const handleModalSave = grid.handleModalSave;

		grid.addbtntitle = title;
		grid.renderContents = function(...args) {
			const section = renderContents.apply(this, args);
			section.classList.add('sbp-section', 'sbp-settings-grid');
			const table = section.querySelector('.cbi-section-table');
			table.classList.add('sbp-list');
			table.before(section.querySelector('.sbp-settings-add'));
			return section;
		};
		grid.renderSectionAdd = function(...args) {
			const toolbar = renderSectionAdd.apply(this, args);
			toolbar.classList.add('sbp-toolbar', 'sbp-settings-add');
			const name = toolbar.querySelector('.cbi-section-create-name');
			if (name) {
				name.setAttribute('aria-label', _('UCI identifier'));
				name.placeholder = _('UCI identifier');
			}
			return toolbar;
		};
		grid.renderRowActions = function(...args) {
			const actions = renderRowActions.apply(this, args);
			const bar = actions.firstElementChild;
			bar.classList.add('sbp-actions');
			bar.prepend(bar.querySelector('.cbi-button-edit'));

			const handle = bar.querySelector('.drag-handle');
			if (this.map.readonly) {
				handle?.remove();
			}
			else if (handle) {
				const label = _('Reorder with Alt + Up or Down');
				handle.setAttribute('aria-label', label);
				handle.setAttribute('aria-keyshortcuts', 'Alt+ArrowUp Alt+ArrowDown');
				handle.title = _('Drag to reorder') + ' · ' + label;
				handle.addEventListener('keydown', ev => {
					if (!ev.altKey || !['ArrowUp', 'ArrowDown'].includes(ev.key))
						return;

					const row = actions.closest('[data-sid]');
					const down = ev.key === 'ArrowDown';
					const sibling = down ? row.nextElementSibling : row.previousElementSibling;
					ev.preventDefault();
					if (!sibling)
						return;

					this.map.data.move(this.uciconfig ?? this.map.config, row.dataset.sid, sibling.dataset.sid, down);
					row.parentElement.insertBefore(row, down ? sibling.nextElementSibling : sibling);
					handle.focus();
				});
			}
			return actions;
		};
		grid.addModalOptions = function(section) {
			mapLayout(section.map, view, arrange);
		};
		grid.handleModalSave = async function(...args) {
			const parent = this.map;
			parent.settingsDraft = new Map();
			for (const [id, widget] of formWidgets(parent.root)) {
				const value = widget.getValue();
				if (JSON.stringify(value) !== parent.settingsInitialValues.get(id))
					parent.settingsDraft.set(id, value);
			}
			try {
				await handleModalSave.apply(this, args);
			}
			finally {
				delete parent.settingsDraft;
			}
		};
		grid.handleRemove = function(id) {
			if (this.map.readonly)
				return;

			const name = this.titleFn('sectiontitle', id) || id;
			ui.showModal(_('Delete'), [
				E('p', { class: 'sbp-settings-confirm-label' }, [_('Delete “%s”?').format(name)]),
				E('div', { class: 'button-row' }, [
					E('button', { class: 'btn cbi-button', 'data-modal-cancel': true, click: ui.hideModal }, [_('Cancel')]),
					E('button', {
						class: 'btn cbi-button cbi-button-remove',
						click: ui.createHandlerFn(this, () => {
							ui.hideModal();
							const config = this.uciconfig ?? this.map.config;
							return this.map.save(() => this.map.data.remove(config, id));
						})
					}, [_('Delete')])
				])
			]);
		};
	},

	choiceLabel(option, sectionId) {
		const value = option.cfgvalue(sectionId) ?? option.default;
		const index = option.keylist?.indexOf(value) ?? -1;
		return index >= 0 ? option.vallist[index] : value ?? '—';
	},

	keepChoice(option, value, label) {
		if (value && !option.keylist?.includes(value))
			option.value(value, label.format(value));
	}
});
