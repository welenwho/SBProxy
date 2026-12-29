import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../htdocs/luci-static/resources/sbproxy-ui.js', import.meta.url), 'utf8');
const scope = '#view:has(> .sbp-page) > .cbi-page-actions > .cbi-dropdown';
const keyHandlers = new Set();
const links = new Map();
const view = {
	addEventListener(type, handler) {
		assert.equal(type, 'keydown');
		keyHandlers.add(handler);
	}
};
const document = {
	getElementById(id) { return id === 'view' ? view : links.get(id); },
	head: { appendChild(link) { links.set(link.id, link); } }
};
const L = {
	env: { nodespec: { action: { path: 'sbproxy/node-1-2-1-r1' } }, resource_version: 'base-build' },
	resource: path => '/luci-static/resources/' + path
};
const ui = Function('baseclass', 'document', 'L', 'E', source)(
	{ extend: methods => methods }, document, L, (_tag, attrs) => attrs);
ui.loadStyles();
ui.loadStyles('view/sbproxy/node');
assert.equal(keyHandlers.size, 1, 'Repainting must not add a duplicate activation handler');
assert.equal(links.size, 2);
for (const { href } of links.values())
	assert.match(href, /-1-2-1-r1$/);

const [handleKey] = keyHandlers;
function dispatch(key, { open = false, disabled = false, inScope = true, ...eventState } = {}) {
	const result = { clicked: false, focused: false, prevented: false };
	handleKey({
		key,
		...eventState,
		target: {
			matches(selector) { return inScope && selector === scope; },
			closest() { return disabled ? this : null; },
			hasAttribute(name) { return name === 'open' && open; },
			click() { result.clicked = true; },
			querySelector(selector) {
				assert.equal(selector, 'ul.dropdown > li[selected]');
				return { focus() { result.focused = true; } };
			}
		},
		preventDefault() { result.prevented = true; }
	});
	return result;
}

const ignored = { clicked: false, focused: false, prevented: false };
for (const key of ['Enter', ' '])
	assert.deepEqual(dispatch(key), { ...ignored, clicked: true, prevented: true });
assert.deepEqual(dispatch('Enter', { repeat: true }), { ...ignored, prevented: true });
assert.deepEqual(dispatch('Enter', { open: true }), ignored);
assert.deepEqual(dispatch('Enter', { disabled: true }), ignored);
assert.deepEqual(dispatch('Enter', { inScope: false }), ignored);
assert.deepEqual(dispatch('Enter', { ctrlKey: true }), ignored);
assert.deepEqual(dispatch('Enter', { defaultPrevented: true }), ignored);
assert.deepEqual(dispatch('ArrowDown', { open: true, defaultPrevented: true }), { ...ignored, focused: true });

console.log('SBProxy native apply keyboard activation, scope and versioned styles passed');
