/*
 * SPDX-License-Identifier: GPL-2.0-only
 */

'use strict';
'require dom';
'require poll';
'require rpc';
'require ui';
'require view';
'require sbproxy-ui as sbpUI';

function sortCoreAssets(assets) {
	return assets.slice().sort((a, b) => {
		const alphaA = /-alpha\./.test(a.package_version);
		const alphaB = /-alpha\./.test(b.package_version);
		return Number(alphaA) - Number(alphaB) ||
			b.package_version.localeCompare(a.package_version, undefined, { numeric: true });
	});
}

const callCoreStatus = rpc.declare({
	object: 'luci.sbproxy',
	method: 'core_status',
	expect: { '': {} }
});

const callCoreCheckUpdate = rpc.declare({
	object: 'luci.sbproxy',
	method: 'core_check_update',
	expect: { '': {} }
});

const callCoreUpgrade = rpc.declare({
	object: 'luci.sbproxy',
	method: 'core_upgrade',
	params: [ 'target', 'operation_id' ],
	expect: { '': {} }
});

const callCoreRollback = rpc.declare({
	object: 'luci.sbproxy',
	method: 'core_rollback',
	params: [ 'target', 'operation_id' ],
	expect: { '': {} }
});

const callPluginCheckUpdate = rpc.declare({
	object: 'luci.sbproxy', method: 'plugin_check_update', expect: { '': {} }
});
const callPluginUpgrade = rpc.declare({
	object: 'luci.sbproxy', method: 'plugin_upgrade',
	params: [ 'target', 'operation_id' ], expect: { '': {} }
});

const callCoreOperationStatus = rpc.declare({
	object: 'luci.sbproxy',
	method: 'core_operation_status',
	params: [ 'operation_id' ],
	reject: true,
	nobatch: true,
	expect: { '': {} }
});

const operationStages = {
	queued: _('Preparing the update...'),
	querying: _('Querying published packages...'),
	downloading: _('Downloading packages...'),
	validating: _('Verifying the package and current configuration...'),
	installing: _('Installing packages...'),
	restarting: _('Restarting SBProxy; network access may pause briefly...'),
	checking_health: _('Checking service health...'),
	restoring_config: _('Restoring the configuration...')
};

// Never infer success from a version match: reinstall and failed health checks
// can both leave that version installed. Only this job's terminal result counts.
function operationOutcome(result, id) {
	if (!id || result?.code || result?.operation_id !== id)
		return 'unknown';
	if (result.operation_state === 'running')
		return 'running';
	if (result.operation_state === 'succeeded' && result.result_code === 0 &&
		(result.upgraded || result.rolled_back))
		return 'success';
	if (result.operation_state === 'failed')
		return 'failure';
	return 'unknown';
}

const coreErrors = {
	worker_unavailable: _('This firmware cannot start an isolated update worker.'),
	plugin_dependencies: _('This plugin version needs other packages, such as a newer sing-box core, to be installed or upgraded first. Plugin updates never change the core.'),
	plugin_upgrade_failed: _('The plugin update failed; the configuration was restored, but the packages were not rolled back. Retry or install another version.'),
	plugin_config_restore_failed: _('The plugin update failed, and restoring the configuration or restarting SBProxy also failed. Check the update log.'),
	health_snapshot_failed: _('Unable to capture the expected core instances.'),
	candidate_rejected: _('The downloaded package failed metadata, feature, or configuration validation.'),
	checksum_mismatch: _('The downloaded core package failed SHA-256 verification.'),
	current_version_unknown: _('Unable to determine the installed core package version.'),
	download_failed: _('Unable to download the selected core package.'),
	insufficient_storage: _('Not enough persistent storage is available for this update.'),
	invalid_target: _('Invalid core package selection.'),
	not_an_upgrade: _('The selected package is not newer than the installed core.'),
	operation_in_progress: _('Another update is already in progress.'),
	release_query_failed: _('Unable to query the SBProxy package release.'),
	target_unavailable: _('The selected core package is no longer available.'),
	temporary_directory_failed: _('Unable to create a temporary directory.'),
	unsupported_architecture: _('Core updates are not available for this architecture.'),
	upgrade_failed: _('The selected core failed to install or start. Check the core manager log, then install another version.')
};

function resultMessage(result) {
	if (result?.error_code && coreErrors[result.error_code])
		return coreErrors[result.error_code];
	if (result?.error)
		return result.error;
	if (result?.output)
		return result.output;
	return _('Unknown error.');
}

const resources = [
	{ type: 'geoip_cn', name: _('China IP rules (IPv4 and IPv6)') },
	{ type: 'geosite_cn', name: _('China domain rule set') },
	{ type: 'dashboard', name: _('sing-box dashboard') },
	{ type: 'yacd', name: _('Yacd-meta') },
	{ type: 'metacubexd', name: _('MetaCubeXD') }
];

const callResStatus = rpc.declare({
	object: 'luci.sbproxy',
	method: 'resources_get',
	expect: { '': {} }
});

const callResUpdate = rpc.declare({
	object: 'luci.sbproxy',
	method: 'resources_update',
	params: [ 'target' ],
	expect: { '': {} }
});

// Rule sets and dashboards are versioned independently of the plugin and core.
function resourceSection(initial, canWrite) {
	const status = E('p', { 'role': 'status' });
	const buttons = [];
	const versions = {};
	let operation = null;
	let submitting = false;
	let generation = 0;
	let submissionFailed = false;

	function nameFor(target) {
		return resources.find((resource) => resource.type === target)?.name || _('All resources');
	}

	function showStatus() {
		buttons.forEach((button) => { button.disabled = !canWrite || submitting || !!operation?.running; });
		let message = '';
		if (submissionFailed) {
			message = _('Could not start the resource update.');
		} else if (operation) {
			if (operation.running)
				message = _('Updating…');
			else if (operation.interrupted)
				message = _('The update was interrupted.');
			else if (operation.apply_failed)
				message = _('Resources were updated, but SBProxy failed to reload. Check the log for details.');
			else
				message = [
					_('Successfully updated.'),
					_('Update failed.'),
					_('Update already in progress.'),
					_('Already at the latest version.'),
					_('Some resources failed to update. Check the log for details.')
				][operation.status] || _('Unknown error.');
			message = '%s — %s'.format(nameFor(operation.target), message);
			if (operation.target === 'all' && operation.failed?.length)
				message += ' ' + _('Failed resources: %s').format(operation.failed.map(nameFor).join(', '));
		}
		if (status.textContent !== message)
			dom.content(status, message);
	}

	function showResources(result) {
		if (!result.resources)
			return;
		result.resources.forEach(({ type, version }) => {
			const element = versions[type];
			if (element) {
				if (element.textContent !== (version || '-')) dom.content(element, version || '-');
			}
		});
		operation = result.operation;
		if (operation?.running)
			submissionFailed = false;
		showStatus();
	}

	async function refresh() {
		if (submitting)
			return;
		const currentGeneration = ++generation;
		const result = await L.resolveDefault(callResStatus(), {});
		if (currentGeneration === generation)
			showResources(result);
	}

	async function update(target) {
		if (!canWrite || submitting || operation?.running)
			return;
		submitting = true;
		submissionFailed = false;
		generation++;
		showStatus();
		const result = await L.resolveDefault(callResUpdate(target), {});
		submitting = false;
		submissionFailed = !result.accepted && !result.operation?.running;
		operation = result.operation;
		showStatus();
		return refresh();
	}

	function updateButton(target, label) {
		const button = E('button', {
			'type': 'button',
			'class': 'btn cbi-button cbi-button-action',
			'click': () => update(target)
		}, [ label ]);
		buttons.push(button);
		return button;
	}

	const sources = {};
	(initial.resources || []).forEach(({ type, source }) => { sources[type] = source; });
	const rows = resources.map(({ type, name }) => {
		const source = sources[type];
		const version = E('span', {}, '-');
		versions[type] = version;
		return E('li', { 'class': 'sbp-management-row' }, [
			E('div', {}, [
				E('strong', {}, name),
				E('div', { 'class': 'sbp-meta' }, version),
				source && /^https?:\/\//i.test(source) ? E('details', { 'class': 'sbp-disclosure' }, [
					E('summary', {}, _('Source')),
					E('a', { 'href': source, 'target': '_blank', 'rel': 'noreferrer noopener' }, source)
				]) : null
			].filter(Boolean)),
			canWrite ? actions(updateButton(type, _('Update'))) : null
		].filter(Boolean));
	});
	const updateAll = canWrite ? updateButton('all', _('Update all')) : null;
	showResources(initial);
	poll.add(refresh);

	return E('details', { 'class': 'sbp-section sbp-disclosure' }, [
		E('summary', {}, _('Resource Management')),
		status,
		updateAll ? actions(updateAll) : null,
		E('ul', { 'class': 'sbp-list sbp-management-list', 'role': 'list' }, rows)
	].filter(Boolean));
}

function button(label, click, style) {
	return E('button', {
		'type': 'button',
		'class': 'btn cbi-button' + (style ? ' ' + style : ''),
		click
	}, label);
}

function actions(children) {
	return E('div', { 'class': 'sbp-actions sbp-management-actions' }, children);
}

function operationLabel(asset) {
	return asset?.relation === 'older' ? _('Roll back') :
		asset?.relation === 'current' ? _('Reinstall') :
		asset?.relation === 'newer' ? _('Update') : _('Install');
}

function assetLabel(asset) {
	return asset.package_version + (/-alpha\./.test(asset.package_version) ? ' (Alpha)' : '');
}

function assetRelation(asset) {
	switch (asset.relation) {
	case 'newer': return _('Newer version');
	case 'current': return _('Installed version');
	case 'older': return _('Older version');
	default: return _('Current version unknown');
	}
}

// Retain an attempted job in this tab if the router restarts before acknowledging it.
const pendingKey = 'sbproxy-pending-version-operation';
function pendingOperation(value) {
	try {
		if (value === null) {
			window.sessionStorage.removeItem(pendingKey);
		} else if (value) {
			window.sessionStorage.setItem(pendingKey, JSON.stringify(value));
		} else {
			const saved = JSON.parse(window.sessionStorage.getItem(pendingKey));
			if (/^[a-f0-9]{32}$/.test(saved?.operation_id || '') && typeof saved.operation_target === 'string')
				return saved;
		}
	} catch (error) {
		// The router's latest operation remains available without browser storage.
	}
	return null;
}

const unavailableStatus = { code: 1 };

return view.extend({
	load() {
		return Promise.all([
			L.resolveDefault(callCoreStatus(), unavailableStatus),
			L.resolveDefault(callCoreOperationStatus(''), null),
			L.resolveDefault(callResStatus(), {})
		]);
	},

	confirmOperation(plugin, current, asset, opener) {
		if (this.operationBusy || !this.canWrite || opener.disabled) return;
		const title = plugin ? _('SBProxy plugin') : _('sing-box core');
		const label = operationLabel(asset);
		const cancel = button(_('Cancel'), () => {
			ui.hideModal();
			opener.focus();
		});
		const proceed = button(label, () => {
			if (this.operationBusy || proceed.disabled) return;
			proceed.disabled = true;
			ui.hideModal();
			this.runOperation(plugin ? callPluginUpgrade :
				asset.relation === 'older' ? callCoreRollback : callCoreUpgrade, asset.filename);
		}, asset.relation === 'older' ? 'cbi-button-negative important' : 'cbi-button-action important');
		cancel.setAttribute('data-modal-cancel', '');
		ui.showModal(title, [
			E('dl', { 'class': 'sbp-management-facts' }, [
				E('dt', {}, _('Installed version')), E('dd', {}, current || '-'),
				E('dt', {}, _('Target version')), E('dd', {}, assetLabel(asset))
			]),
			E('p', {}, plugin ?
				_('Installs the selected plugin version and the matching Chinese language pack if present.') :
				_('The manager checks the selected core and current configuration before installation. To recover from a failed update, select a published core version.')),
			plugin ? E('p', {}, _('If installation fails, the manager attempts to restore the configuration. The installed plugin packages may have changed.')) : null,
			E('p', { 'class': 'alert-message warning' },
				_('SBProxy will be restarted if it is currently running. Network access may pause briefly.')),
			E('div', { 'class': 'right sbp-actions sbp-management-actions' }, [cancel, proceed])
		].filter(Boolean), 'sbp-management-modal', 'sbp-dialog');
		cancel.focus();
	},

	renderOperation(result, connectionMessage) {
		this.operation = result;
		const running = result?.operation_state === 'running';
		const outcome = operationOutcome(result, result?.operation_id);
		let summary = connectionMessage || '';
		if (!summary && result) {
			switch (outcome) {
			case 'running':
				summary = operationStages[result.operation_stage] || _('Running');
				break;
			case 'failure':
				summary = _('Failed') + ' · ' + resultMessage(result);
				break;
			case 'success':
				summary = _('Completed');
				break;
			default:
				summary = result.rejected ? resultMessage(result) : _('Result unconfirmed');
			}
		}
		const target = result?.operation_target || '';
		const title = target.startsWith('luci-app-sbproxy-') ? _('SBProxy plugin') :
			target.startsWith('sing-box-') ? _('sing-box core') : '';
		const version = result?.package_version || target.replace(/^(luci-app-sbproxy|sing-box)-|\.apk$/g, '');
		const heading = [title, version].filter(Boolean).join(' · ');
		if (this.operationTitle.textContent !== heading)
			dom.content(this.operationTitle, heading);
		if (this.operationMessage.textContent !== summary)
			dom.content(this.operationMessage, summary);
		this.operationHelp.hidden = !running && (!result || !result.operation_id || outcome !== 'unknown');
		this.operationSection.dataset.state = outcome === 'failure' || result?.rejected ? 'error' :
			(outcome === 'unknown' && !!result?.operation_id) ? 'warning' : '';
		this.operationSection.hidden = !summary;
		this.retryOperation.hidden = running ||
			(!this.operationBusy && (!result?.operation_id || outcome !== 'unknown'));
		this.retryOperation.disabled = this.refreshing;
		this.refreshButtons();
	},

	async monitorOperation(id) {
		const token = ++this.monitorToken;
		const deadline = Date.now() + 30 * 60 * 1000;
		while (this.monitorToken === token && Date.now() < deadline) {
			let result;
			try {
				result = await callCoreOperationStatus(id);
			} catch (error) {
				if (this.monitorToken !== token) return;
				this.renderOperation(this.operation,
					_('Connection interrupted. Waiting for the router to reconnect; the update may still be running...'));
				await new Promise(resolve => setTimeout(resolve, 2000));
				continue;
			}
			if (this.monitorToken !== token) return;
			switch (operationOutcome(result, id)) {
			case 'running':
				this.renderOperation(result);
				await new Promise(resolve => setTimeout(resolve, 2000));
				break;
			case 'success':
			case 'failure':
				pendingOperation(null);
				this.renderOperation(result);
				await this.readInstalledStatus();
				if (this.monitorToken !== token) return;
				this.operationBusy = false;
				this.renderOperation(result);
				return;
			default:
				this.renderOperation({ ...this.operation, operation_state: 'unknown' });
				return;
			}
		}
		if (this.monitorToken === token)
			this.renderOperation({ ...this.operation, operation_state: 'unknown' });
	},

	async readInstalledStatus() {
		const status = await L.resolveDefault(callCoreStatus(), unavailableStatus);
		this.status = status;
		for (const component of this.components)
			component.updateInstalled(status);
		this.refreshButtons();
		return status;
	},

	async refreshOperation() {
		if (this.refreshing) return;
		this.refreshing = true;
		this.operationBusy = true;
		const previous = this.operation;
		this.renderOperation(previous, _('Reading operation status...'));
		const [status, latest] = await Promise.all([
			this.readInstalledStatus(),
			L.resolveDefault(callCoreOperationStatus(''), null)
		]);
		this.refreshing = false;
		if (latest?.operation_state === 'running') {
			this.renderOperation(latest);
			return this.monitorOperation(latest.operation_id);
		}
		this.operationBusy = status.code !== 0 || status.busy || !latest;
		const sameJob = latest?.operation_id && latest.operation_id === previous?.operation_id;
		const result = sameJob || (!previous?.operation_id && latest?.operation_id) ? latest : previous;
		if (!this.operationBusy)
			pendingOperation(null);
		this.renderOperation(result, this.operationBusy ?
			(status.busy ? _('Another update is already in progress.') : _('Unable to read core status.')) : '');
	},

	async runOperation(operation, target) {
		if (this.operationBusy || !this.canWrite) return;
		// Generate the ID before submission so a lost response never requires resubmitting.
		const id = Array.from(window.crypto.getRandomValues(new Uint8Array(16)),
			byte => byte.toString(16).padStart(2, '0')).join('');
		const queued = { operation_id: id, operation_target: target,
			operation_state: 'running', operation_stage: 'queued' };
		this.operationBusy = true;
		pendingOperation(queued);
		this.renderOperation(queued);
		this.operationSection.focus();
		const token = this.monitorToken;
		let result;
		try {
			result = await operation(target, id);
		} catch (error) {
			if (this.monitorToken === token)
				return this.monitorOperation(id);
			return;
		}
		if (this.monitorToken !== token) return;
		if (result?.code) {
			pendingOperation(null);
			this.operationBusy = result.error_code === 'operation_in_progress';
			this.renderOperation({ ...result, operation_target: target, rejected: true });
			if (this.operationBusy)
				return this.refreshOperation();
			return;
		}
		return this.monitorOperation(id);
	},

	component(plugin) {
		const title = plugin ? _('SBProxy plugin') : _('sing-box core');
		let current, assets = [], selected, recommended, checking = false, checked = false, failed = false;

		const installedVersion = E('span');
		const notice = E('p', { 'class': 'sbp-notice sbp-management-message', 'role': 'status' });
		const catalog = E('p', { 'class': 'sbp-meta sbp-management-message' });
		const select = E('select', { 'class': 'cbi-input-select sbp-management-select', 'aria-label': _('Target version') });
		const install = button(_('Install'), () => {
			if (selected) this.confirmOperation(plugin, current, selected, install);
		});
		const upgrade = button(_('Update'), () => {
			if (recommended) this.confirmOperation(plugin, current, recommended, upgrade);
		}, 'cbi-button-action important');
		const other = E('details', { 'class': 'sbp-disclosure', 'hidden': '' }, [
			E('summary', {}, _('Other versions')), catalog, actions([select, install])
		]);

		function message(text) {
			dom.content(notice, text);
		}

		const check = button(_('Check for updates'), async () => {
			if (check.disabled) return;
			checking = true;
			refresh();
			message(_('Checking for updates...'));
			const installed = current;
			const result = await L.resolveDefault((plugin ? callPluginCheckUpdate : callCoreCheckUpdate)(), null);
			checking = false;
			if (installed !== current) {
				refresh();
				return;
			}
			failed = result?.code !== 0;
			checked = true;
			assets = failed ? [] : sortCoreAssets(result.assets || []);
			selected = assets.find(asset => asset.filename === selected?.filename) ||
				assets.find(asset => asset.relation === 'current') || assets[0] || null;
			// Keep stable installations on stable releases unless the user selects Alpha.
			const onAlpha = /-alpha\./.test(current || '');
			recommended = assets.find(asset => asset.relation === 'newer' &&
				(plugin || /-alpha\./.test(asset.package_version) === onAlpha));
			dom.content(select, assets.map(asset => E('option', { 'value': asset.filename },
				assetLabel(asset) + ' · ' + assetRelation(asset))));
			select.value = selected?.filename || '';
			dom.content(catalog, !plugin && !failed ?
				_('Stable: %s · Alpha: %s').format(result.latest_package_version || '-', result.latest_alpha_package_version || '-') : '');
			notice.dataset.state = failed ? 'error' : '';
			message(failed ? (result ? resultMessage(result) : _('Unable to check for updates. Please try again.')) :
				recommended ? _('Update available: %s').format(assetLabel(recommended)) :
				!assets.length ? _('No available versions') :
				assets.some(asset => asset.relation === 'unknown') ? _('Current version unknown') :
				assets.some(asset => asset.relation === 'newer') ? _('Updates are available on another release channel.') :
				_('No updates available'));
			refresh();
		});
		select.onchange = () => {
			selected = assets.find(asset => asset.filename === select.value);
			refresh();
		};

		const refresh = () => {
			const blocked = checking || this.operationBusy || this.status.code !== 0 || this.status.manager_supported === false;
			check.disabled = blocked;
			const checkLabel = checking ? _('Checking for updates...') : failed ? _('Retry') : _('Check for updates');
			if (check.textContent !== checkLabel) dom.content(check, checkLabel);
			check.classList.toggle('important', !checked);
			select.disabled = blocked;
			const canInstall = this.canWrite && !!this.status.package_version && !!current;
			install.disabled = blocked || !canInstall || selected?.relation === 'unknown';
			upgrade.disabled = blocked || !canInstall;
			install.title = upgrade.title = this.canWrite && !canInstall ? _('Current version unknown') : '';
			install.classList.toggle('cbi-button-negative', selected?.relation === 'older');
			const label = operationLabel(selected);
			if (install.textContent !== label) dom.content(install, label);
			upgrade.hidden = !recommended || !this.canWrite;
			install.hidden = !this.canWrite;
			other.hidden = !assets.length;
		};

		return {
			updateInstalled(status) {
				const installed = plugin ? status.plugin_version : status.package_version || status.version;
				if (current !== installed) {
					current = installed;
					assets = [];
					selected = recommended = null;
					checked = failed = false;
					other.open = false;
					notice.dataset.state = '';
					message('');
				}
				dom.content(installedVersion, _('Current version: %s').format(installed || '-'));
			},
			refresh,
			node: E('section', { 'class': 'sbp-section cbi-section' }, [
				E('div', { 'class': 'sbp-summary sbp-toolbar' }, [
					E('div', {}, [E('h3', {}, title), installedVersion]),
					actions([upgrade, check])
				]),
				notice, other
			])
		};
	},

	render([status, latest, resourceStatus]) {
		sbpUI.loadStyles('sbproxy-management');
		this.status = status;
		this.canWrite = !!L.hasViewPermission();
		this.monitorToken = 0;
		this.refreshing = false;
		const saved = pendingOperation();
		const running = latest?.operation_state === 'running';
		const known = latest?.operation_id ? latest : null;
		const active = running || !saved || known?.operation_id === saved.operation_id ? known : saved;
		if (active && operationOutcome(active, active.operation_id) !== 'running')
			pendingOperation(null);
		this.operationBusy = !!(status.busy || running || (active && active === saved) || !latest);
		this.operationTitle = E('strong');
		this.operationMessage = E('p', { 'class': 'sbp-management-message', 'role': 'status' });
		this.operationHelp = E('p', { 'class': 'sbp-meta' },
			_('The update continues on the router when you leave this page. Keep the router powered on.'));
		this.retryOperation = button(_('Check operation status'), () => this.refreshOperation());
		this.operationSection = E('section', { 'class': 'sbp-section sbp-notice cbi-section', 'tabindex': '-1' }, [
			E('h3', {}, _('Update progress')),
			this.operationTitle, this.operationMessage, this.operationHelp, actions(this.retryOperation)
		]);
		const availability = E('p', { 'class': 'sbp-notice', 'role': 'status' });
		const source = E('p', { 'class': 'sbp-meta' });
		const refresh = button(_('Refresh status'), () => this.refreshOperation());
		this.components = [this.component(true), this.component(false)];
		this.refreshButtons = () => {
			const { code, manager_supported: supported, repository } = this.status;
			const message = code !== 0 ? _('Unable to read core status.') :
				supported === false ? _('Online updates are not available on this architecture.') :
				!this.canWrite ? _('Read-only access') : '';
			if (availability.textContent !== message) dom.content(availability, message);
			availability.hidden = !message;
			const origin = repository ? _('Package source: %s').format(repository) : '';
			if (source.textContent !== origin) dom.content(source, origin);
			source.hidden = !origin;
			refresh.hidden = code === 0 || (!this.operationSection.hidden && !this.retryOperation.hidden);
			refresh.disabled = this.refreshing;
			this.components.forEach(component => component.refresh());
		};
		this.components.forEach(component => component.updateInstalled(status));
		this.renderOperation(active, !latest && !running ? _('Result unconfirmed') :
			status.busy && !running ? _('Another update is already in progress.') : '');
		if (active?.operation_state === 'running')
			setTimeout(() => this.monitorOperation(active.operation_id), 0);
		window.addEventListener('pagehide', () => this.monitorToken++);
		window.addEventListener('pageshow', event => {
			if (!event.persisted) return;
			if (this.operation?.operation_state === 'running')
				this.monitorOperation(this.operation.operation_id);
			else
				this.refreshOperation();
		});

		return E('div', { 'class': 'sbp-page sbp-page--core' }, [
			E('h2', {}, _('Version Management')),
			source, availability, actions(refresh), this.operationSection,
			...this.components.map(component => component.node),
			resourceSection(resourceStatus || {}, this.canWrite)
		]);
	},

	handleSaveApply: null,
	handleSave: null,
	handleReset: null
});
