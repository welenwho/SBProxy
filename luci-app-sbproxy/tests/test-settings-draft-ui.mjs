import fs from 'node:fs';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const settingsPath = fileURLToPath(new URL('../htdocs/luci-static/resources/sbproxy/settings.js', import.meta.url));
const source = fs.readFileSync(settingsPath, 'utf8');

// Verify 23.05 modal compatibility in settings.js (Esc cancel via .right first button + data-modal-cancel + focus return)
const removeStart = source.indexOf('grid.handleRemove = function(');
const removeEnd = source.indexOf('};', source.indexOf('sbp-dialog', removeStart)) + 2;
assert.ok(removeStart > 0 && removeEnd > removeStart, 'grid.handleRemove missing in settings.js');
const removeBlock = source.slice(removeStart, removeEnd);
assert.match(removeBlock, /class:\s*'button-row right'/, 'Delete confirmation button container must keep .right for LuCI 23.05 Esc cancel');
const cancelPos = removeBlock.indexOf("'data-modal-cancel': true");
const deletePos = removeBlock.indexOf('cbi-button-remove');
assert.ok(cancelPos > 0 && deletePos > cancelPos, 'Cancel button must precede Delete button inside .right for LuCI 23.05 Esc cancel');
assert.match(removeBlock, /trigger\.focus\(\)/, 'Cancelling delete confirmation must return focus to the trigger button');
assert.match(source, /#modal_overlay \.right > button/, 'Invalid-field reveal must recognize LuCI 23.05 Save error Dismiss buttons');

// Extract draft helpers directly from settings.js
const start = source.indexOf('function isDynamicList(');
const end = source.indexOf('/* Draft helpers end */', start);
assert.ok(start > 0 && end > start, 'Draft helpers block missing in settings.js');

class FakeDynamicList {
	constructor(initialItems = [], { mode = 'plain', validator = null } = {}) {
		this.items = [...initialItems];
		this.setValueCalls = [];
		this.input = {
			value: '',
			invalid: false,
			events: [],
			dispatchEvent(ev) {
				this.events.push(ev.type);
				if (validator) this.invalid = this.value.length > 0 && !validator(this.value);
			}
		};
		this.node = {
			classList: { contains: (cls) => cls === 'cbi-dynlist' },
			querySelector: (sel) => {
				if (mode === 'plain' && sel.includes('input[type="text"]')) return this.input;
				if (mode === 'combobox' && sel.includes('.create-item-input')) return this.input;
				return null;
			},
			querySelectorAll: (sel) => {
				if (sel.includes('.item > input[type="hidden"]'))
					return this.items.map((value) => ({ value }));
				return [];
			}
		};
	}

	// Mirrors LuCI UIDynamicList.prototype.getValue()
	getValue() {
		const out = [...this.items];
		if (this.input.value && /\S/.test(this.input.value) && !this.input.invalid && !out.includes(this.input.value))
			out.push(this.input.value);
		return out;
	}

	setValue(values) {
		this.setValueCalls.push([...values]);
		this.items = [...values];
	}
}

class FakeSimpleWidget {
	constructor(value) {
		this.value = value;
		this.setValueCalls = [];
	}
	getValue() { return this.value; }
	setValue(v) { this.setValueCalls.push(v); this.value = v; }
}

const uiStub = { DynamicList: FakeDynamicList };
const helpers = Function('ui', 'Event', source.slice(start, end) + '\nreturn { readWidgetState, captureDraft, restoreDraft };')(
	uiStub,
	class FakeEvent { constructor(type) { this.type = type; } }
);

const isCidr4 = (v) => /^\d{1,3}(?:\.\d{1,3}){3}(?:\/(?:[0-9]|[12][0-9]|3[0-2]))?$/.test(v);

// Case 1: Incomplete CIDR 198.51.100.0/ is preserved in input, marked invalid, not added to items, and excluded from Save.
{
	const beforeList = new FakeDynamicList(['192.0.2.0/24'], { validator: isCidr4 });
	const beforeMode = new FakeSimpleWidget('bypass_mainland_china');
	const beforeWidgets = new Map([['tun4', beforeList], ['mode', beforeMode]]);
	const initial = new Map(Array.from(beforeWidgets, ([id, w]) => [id, helpers.readWidgetState(w)]));

	beforeMode.value = 'custom';
	beforeList.items.push('203.0.113.0/24');
	beforeList.input.value = '198.51.100.0/';
	beforeList.input.dispatchEvent({ type: 'keyup' });
	assert.equal(beforeList.input.invalid, true);

	const draft = helpers.captureDraft(beforeWidgets, initial);
	assert.deepEqual(draft.get('tun4'), {
		dynamicList: true,
		items: ['192.0.2.0/24', '203.0.113.0/24'],
		itemsChanged: true,
		input: '198.51.100.0/',
		inputChanged: true
	});

	// Simulate redraw from UCI
	const afterList = new FakeDynamicList(['192.0.2.0/24'], { validator: isCidr4 });
	const afterMode = new FakeSimpleWidget('bypass_mainland_china');
	const afterWidgets = new Map([['tun4', afterList], ['mode', afterMode]]);
	const restoredInputs = helpers.restoreDraft(afterWidgets, draft);
	assert.equal(restoredInputs.length, 1);
	assert.equal(afterMode.value, 'custom');
	assert.deepEqual(afterList.items, ['192.0.2.0/24', '203.0.113.0/24']);
	assert.equal(afterList.input.value, '198.51.100.0/');
	assert.equal(afterList.input.invalid, true, 'Invalid incomplete CIDR must stay invalid after restore');
	assert.deepEqual(afterList.getValue(), ['192.0.2.0/24', '203.0.113.0/24'], 'Invalid input must not be written on Save');
}

// Case 2: Complete uncommitted CIDR 198.51.100.0/24 stays in input and is NOT auto-committed into items.
{
	const beforeList = new FakeDynamicList(['192.0.2.0/24'], { validator: isCidr4 });
	const widgets = new Map([['tun4', beforeList]]);
	const initial = new Map(Array.from(widgets, ([id, w]) => [id, helpers.readWidgetState(w)]));

	beforeList.input.value = '198.51.100.0/24';
	beforeList.input.dispatchEvent({ type: 'keyup' });
	assert.equal(beforeList.input.invalid, false);

	const draft = helpers.captureDraft(widgets, initial);
	assert.deepEqual(draft.get('tun4'), {
		dynamicList: true,
		items: ['192.0.2.0/24'],
		itemsChanged: false,
		input: '198.51.100.0/24',
		inputChanged: true
	});

	const afterList = new FakeDynamicList(['192.0.2.0/24'], { validator: isCidr4 });
	helpers.restoreDraft(new Map([['tun4', afterList]]), draft);
	assert.deepEqual(afterList.setValueCalls, [], 'Untouched committed items must not trigger setValue');
	assert.deepEqual(afterList.items, ['192.0.2.0/24'], 'Complete uncommitted CIDR must not be auto-added');
	assert.equal(afterList.input.value, '198.51.100.0/24');
	assert.equal(afterList.input.invalid, false);
	assert.deepEqual(afterList.getValue(), ['192.0.2.0/24', '198.51.100.0/24'], 'Normal Save writes uncommitted valid entry once');
}

// Case 3: Duplicate text matching an already-committed item does not duplicate items or Save output.
{
	const beforeList = new FakeDynamicList(['198.51.100.0/24'], { validator: isCidr4 });
	const widgets = new Map([['tun4', beforeList]]);
	const initial = new Map(Array.from(widgets, ([id, w]) => [id, helpers.readWidgetState(w)]));

	beforeList.input.value = '198.51.100.0/24';
	const draft = helpers.captureDraft(widgets, initial);
	const afterList = new FakeDynamicList(['198.51.100.0/24'], { validator: isCidr4 });
	helpers.restoreDraft(new Map([['tun4', afterList]]), draft);
	assert.deepEqual(afterList.items, ['198.51.100.0/24']);
	assert.equal(afterList.input.value, '198.51.100.0/24');
	assert.deepEqual(afterList.getValue(), ['198.51.100.0/24']);
}

// Case 4: Deleting a committed item while keeping empty input preserves the deletion.
{
	const beforeList = new FakeDynamicList(['192.0.2.0/24'], { validator: isCidr4 });
	const widgets = new Map([['tun4', beforeList]]);
	const initial = new Map(Array.from(widgets, ([id, w]) => [id, helpers.readWidgetState(w)]));

	beforeList.items = [];
	const draft = helpers.captureDraft(widgets, initial);
	assert.equal(draft.get('tun4').itemsChanged, true);
	assert.equal(draft.get('tun4').inputChanged, false);

	const afterList = new FakeDynamicList(['192.0.2.0/24'], { validator: isCidr4 });
	helpers.restoreDraft(new Map([['tun4', afterList]]), draft);
	assert.deepEqual(afterList.items, []);
	assert.equal(afterList.input.value, '');
}

// Case 5: Choice-backed DynamicList (.create-item-input, e.g., LAN MAC/IP lists) preserves raw create input separately.
{
	const beforeList = new FakeDynamicList([], { mode: 'combobox', validator: (v) => /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(v) });
	const widgets = new Map([['lan_mac', beforeList]]);
	const initial = new Map(Array.from(widgets, ([id, w]) => [id, helpers.readWidgetState(w)]));

	beforeList.input.value = '02:00:00:00:00:';
	const draft = helpers.captureDraft(widgets, initial);
	const afterList = new FakeDynamicList([], { mode: 'combobox', validator: (v) => /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(v) });
	helpers.restoreDraft(new Map([['lan_mac', afterList]]), draft);
	assert.deepEqual(afterList.items, []);
	assert.equal(afterList.input.value, '02:00:00:00:00:');
	assert.equal(afterList.input.invalid, true);
}

console.log('Settings dynamic list draft preservation and LuCI 23.05 modal tests passed');
