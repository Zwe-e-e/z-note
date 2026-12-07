'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../app/js/shell.js'), 'utf8');
const start = source.indexOf('  function toggleSidebar('), end = source.indexOf('  function isAncestor(', start);
assert.ok(start >= 0 && end > start);
const mobileMode = source.match(/  const isMobile = [^\n]+/);
assert.ok(mobileMode);
function harness(mobile, collapsed = false, android = false) {
  const classes = new Set(), writes = [], focus = [];
  const main = {}, backdrop = {}, sidebar = { attributes: {}, setAttribute(k, v) { this.attributes[k] = v; },
    querySelector: () => ({ focus: () => focus.push('close') }) };
  const state = { mobileOpen: false, mobileQuery: { matches: mobile }, drawerBackdrop: backdrop, sideEl: sidebar,
    appEl: { classList: { toggle(k, on = !classes.has(k)) { if (on) classes.add(k); else classes.delete(k); return on; } } },
    topEl: { querySelector: () => ({ focus: () => focus.push('open') }) },
    document: { getElementById: () => main }, renderTopbar() {}, ZN: android ? { android: {} } : {},
    S: { settings: { sidebarCollapsed: collapsed }, setSetting(k, v) { this.settings[k] = v; writes.push([k, v]); } }
  };
  vm.createContext(state); vm.runInContext(mobileMode[0] + '\n' + source.slice(start, end), state);
  return { state, classes, writes, focus, sidebar, main, backdrop };
}
test('a phone starts with a hidden inert drawer and fully usable page regardless of desktop preference', () => {
  for (const preference of [false, true]) {
    const h = harness(true, preference, true); h.state.updateSidebarMode();
    assert.equal(h.sidebar.inert, true); assert.equal(h.main.inert, false);
    assert.equal(h.backdrop.hidden, true); assert.ok(h.classes.has('side-off'));
    assert.deepEqual(h.writes, []);
  }
});
test('opening and dismissing the phone drawer changes focus and never overwrites desktop preference', () => {
  const h = harness(true, false, true); h.state.toggleSidebar();
  assert.equal(h.main.inert, true); assert.equal(h.sidebar.inert, false); assert.equal(h.backdrop.hidden, false);
  assert.equal(h.state.closeMobileSidebar(), true);
  assert.equal(h.main.inert, false); assert.equal(h.sidebar.inert, true); assert.equal(h.backdrop.hidden, true);
  assert.equal(h.state.closeMobileSidebar(), false);
  assert.deepEqual(h.focus, ['close', 'open']); assert.deepEqual(h.writes, []);
});
test('navigation closes the mobile drawer without stealing focus from the page editor', () => {
  const h = harness(true, false, true); h.state.toggleSidebar(); h.focus.length = 0;
  assert.equal(h.state.closeMobileSidebar(false), true); assert.deepEqual(h.focus, []);
});
test('desktop collapse and reopen keep the sidebar interactive when visible', () => {
  const h = harness(false, true); h.state.updateSidebarMode(); h.state.toggleSidebar();
  assert.equal(h.sidebar.inert, false); assert.equal(h.main.inert, false); assert.equal(h.backdrop.hidden, true);
  h.state.toggleSidebar(); assert.equal(h.sidebar.inert, true);
  assert.deepEqual(h.writes, [['sidebarCollapsed', false], ['sidebarCollapsed', true]]);
});
test('returning from phone layout restores the saved desktop preference and releases the main page', () => {
  const h = harness(true, true, true); h.state.toggleSidebar();
  h.state.mobileQuery.matches = false; h.state.mobileOpen = false; h.state.updateSidebarMode();
  assert.equal(h.main.inert, false); assert.equal(h.backdrop.hidden, true); assert.equal(h.sidebar.inert, true);
  assert.deepEqual(h.writes, []);
});

test('a narrow desktop window retains legacy sidebar behavior without Android mobile styles', () => {
  for (const preference of [false, true]) {
    const h = harness(true, preference); h.state.updateSidebarMode();
    assert.equal(h.classes.has('side-off'), preference);
    assert.equal(h.sidebar.inert, preference); assert.equal(h.main.inert, false);
    assert.equal(h.backdrop.hidden, true); assert.equal(h.state.closeMobileSidebar(), false);
    h.state.toggleSidebar();
    assert.deepEqual(h.writes, [['sidebarCollapsed', !preference]]);
    assert.equal(h.classes.has('side-off'), !preference);
    assert.equal(h.classes.has('mobile-drawer-open'), false);
    assert.equal(h.main.inert, false); assert.equal(h.backdrop.hidden, true);
    assert.deepEqual(h.focus, []);
  }
});

test('the iPhone bridge enables the phone drawer without an Android namespace', () => {
  const h = harness(true);
  h.state.ZN.mobile = { platform: 'ios' };
  h.state.updateSidebarMode();
  assert.equal(h.sidebar.inert, true);
  h.state.toggleSidebar();
  assert.equal(h.main.inert, true);
  assert.equal(h.backdrop.hidden, false);
  assert.equal(h.state.closeMobileSidebar(), true);
  assert.deepEqual(h.writes, []);
});

test('phone top bars omit keep-awake while desktop keeps it and connected phones retain Sync', () => {
  const renderer = source.slice(source.indexOf('  function renderTopbar()'), source.indexOf('  function showSave('));
  for (const platform of ['ios', 'android', 'desktop']) {
    const calls = [];
    const node = (tag, ...children) => ({ tag, children, append(...items) { this.children.push(...items); } });
    const state = { h: node, U: { clear(el) { el.children = []; }, frame: fn => fn },
      appEl: { classList: { contains: () => false } }, topEl: node('top'), saveEl: null,
      route: { name: 'home' }, ROUTES: { home: { icon: 'home', title: 'Home' } },
      S: { hasUnsaved: () => false }, document: {},
      ZN: { icon: () => node('svg'),
        awake: { button() { calls.push('awake'); return node('awake'); } },
        sync: { dir: {}, chip() { calls.push('sync'); return node('sync'); } } }
    };
    if (platform !== 'desktop') state.ZN.mobile = { platform };
    vm.runInNewContext(renderer + '\nrenderTopbar();', state);
    assert.deepEqual(calls, platform === 'desktop' ? ['sync', 'awake'] : ['sync']);
  }
});
