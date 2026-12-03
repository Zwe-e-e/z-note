'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../app/js/board.js'), 'utf8');
function section(start, end) {
  const from = source.indexOf(start), to = source.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from);
  return source.slice(from, to);
}
const routines = section('    function begin(', '    /* true on the second click') +
  section('    function panGesture(', '    function moveGesture(') +
  section('    function onDown(', '    function onLeave(') +
  section('    function onBlur(', '    function onCopy(');

function harness() {
  const classes = new Set(), captures = new Set(), trace = [];
  const board = { classList: { add: (...names) => names.forEach(n => classes.add(n)), remove: (...names) => names.forEach(n => classes.delete(n)) },
    setPointerCapture: id => captures.add(id), releasePointerCapture: id => captures.delete(id), focus() {} };
  const target = { closest: () => null };
  const state = { board, tool: 'select', sel: new Set(), editing: null, gesture: null, gesturePointer: null, gestureEvent: null,
    pinch: null, touchHold: false, touches: new Map(), spaceDown: false, lastClick: {}, pointer: {},
    view: { x: 30, y: -10, k: 1 }, document: { activeElement: board },
    eraserEl: { style: {} }, hit: null,
    local: e => ({ sx: e.clientX, sy: e.clientY, x: (e.clientX - state.view.x) / state.view.k, y: (e.clientY - state.view.y) / state.view.k }),
    clamp: (x, min, max) => Math.min(max, Math.max(min, x)),
    applyView: () => trace.push('view'), clearSnapGuides: () => trace.push('clear'),
    itemUnder: () => state.hit, select: ids => { state.sel = new Set(ids); },
    SHAPES: ['rect'], afterSel() {}, commitEdit() {},
    moveGesture: () => editGesture('move'), inkGesture: () => editGesture('ink'),
    drawGesture: () => editGesture('shape'), marqueeGesture: () => editGesture('marquee')
  };
  function editGesture(name) { return { move: e => trace.push([name, 'move', e.pointerId]), end: (e, p, cancelled) => trace.push([name, 'end', e.pointerId, cancelled]) }; }
  vm.createContext(state); vm.runInContext(routines, state);
  function fire(type, id, x, y, extra) {
    const e = { type, pointerId: id, pointerType: 'touch', clientX: x, clientY: y, button: 0, target,
      preventDefault() { this.defaultPrevented = true; }, ...extra };
    state[type === 'pointerdown' ? 'onDown' : type === 'pointermove' ? 'onMove' : 'onUp'](e);
    return e;
  }
  return { state, trace, captures, classes, fire };
}

test('one finger pans empty canvas instead of drawing a selection box', () => {
  const h = harness(); h.fire('pointerdown', 1, 80, 90); h.fire('pointermove', 1, 110, 130);
  assert.deepEqual(h.state.view, { x: 60, y: 30, k: 1 });
  h.fire('pointerup', 1, 110, 130); assert.equal(h.state.gesture, null); assert.equal(h.captures.size, 0);
  assert.ok(!h.trace.some(t => Array.isArray(t) && t[0] === 'marquee'));
});
test('pinch zoom preserves the world point under the moving finger midpoint', () => {
  const h = harness(); h.state.view.k = 2;
  h.fire('pointerdown', 1, 100, 100); h.fire('pointerdown', 2, 200, 100);
  const wx = (150 - 30) / 2, wy = (100 + 10) / 2;
  h.fire('pointermove', 2, 300, 100);
  assert.equal(h.state.view.k, 4);
  assert.equal((200 - h.state.view.x) / 4, wx); assert.equal((100 - h.state.view.y) / 4, wy);
  h.fire('pointermove', 1, 110, 110); h.fire('pointermove', 2, 310, 110);
  assert.equal((210 - h.state.view.x) / 4, wx); assert.equal((110 - h.state.view.y) / 4, wy);
});
test('pinch clamps to existing zoom limits and stays finite for nearly coincident fingers', () => {
  const h = harness(); h.fire('pointerdown', 1, 0, 0); h.fire('pointerdown', 2, 100, 0);
  h.fire('pointermove', 2, 0, 0); assert.equal(h.state.view.k, 0.1);
  h.fire('pointermove', 2, 10000, 0); assert.equal(h.state.view.k, 4);
  assert.ok(Number.isFinite(h.state.view.x) && Number.isFinite(h.state.view.y));
});
test('a third finger cannot change the active pinch or end it', () => {
  const h = harness(); h.fire('pointerdown', 1, 100, 100); h.fire('pointerdown', 2, 200, 100);
  h.fire('pointerdown', 3, 500, 500); const before = { ...h.state.view };
  h.fire('pointermove', 3, 800, 800); h.fire('pointerup', 3, 800, 800);
  assert.deepEqual(h.state.view, before); assert.notEqual(h.state.pinch, null);
});
test('after a pinch, remaining fingers cannot accidentally move or create content', () => {
  const h = harness(); h.fire('pointerdown', 1, 100, 100); h.fire('pointerdown', 2, 200, 100);
  h.fire('pointerup', 2, 200, 100); const before = { ...h.state.view };
  h.fire('pointermove', 1, 800, 800); assert.deepEqual(h.state.view, before);
  h.fire('pointerup', 1, 800, 800); assert.equal(h.state.touchHold, false);
  assert.equal(h.state.pinch, null); assert.equal(h.captures.size, 0);
  h.fire('pointerdown', 4, 100, 100); assert.equal(h.state.gesturePointer, 4);
});
test('secondary fingers cannot move, cancel or finish a note drag or a drawing gesture', () => {
  for (const tool of ['select', 'pen', 'rect']) {
    const h = harness(); h.state.tool = tool; h.state.hit = { id: 'existing-note' };
    h.fire('pointerdown', 1, 100, 100); h.fire('pointerdown', 2, 200, 100);
    h.fire('pointermove', 2, 400, 500); h.fire('pointercancel', 2, 400, 500);
    assert.equal(h.state.gesturePointer, 1); assert.equal(h.state.pinch, null);
    assert.equal(h.trace.filter(Array.isArray).length, 0);
    h.fire('pointermove', 1, 130, 130); h.fire('pointerup', 1, 130, 130);
    assert.equal(h.trace.filter(Array.isArray).length, 2);
    assert.equal(h.trace.filter(Array.isArray)[1][2], 1);
  }
});
test('mouse gestures remain mouse-owned and do not become a touch pinch', () => {
  const h = harness(); h.fire('pointerdown', 5, 10, 10, { pointerType: 'mouse' });
  h.fire('pointerdown', 6, 20, 20); h.fire('pointermove', 6, 100, 100); h.fire('pointerup', 6, 100, 100);
  assert.equal(h.state.gesturePointer, 5); assert.equal(h.trace.filter(Array.isArray).length, 0);
  h.fire('pointerup', 5, 10, 10, { pointerType: 'mouse' });
  assert.equal(h.trace.filter(Array.isArray)[0][0], 'marquee');
});
test('Hand tool supports pinch over existing content without invoking edit routines', () => {
  const h = harness(); h.state.tool = 'hand'; h.state.hit = { id: 'existing-note' };
  h.fire('pointerdown', 1, 100, 100); h.fire('pointerdown', 2, 200, 100); h.fire('pointermove', 2, 250, 100);
  assert.equal(h.state.view.k, 1.5); assert.equal(h.trace.filter(Array.isArray).length, 0);
});
test('blur releases every pointer and cancels the owned gesture only once', () => {
  const h = harness(); h.state.tool = 'pen'; h.fire('pointerdown', 1, 100, 100); h.fire('pointerdown', 2, 200, 100);
  h.state.onBlur(); h.state.onBlur();
  assert.deepEqual(h.trace.filter(Array.isArray), [['ink', 'end', 1, true]]);
  assert.equal(h.state.gesture, null); assert.equal(h.state.pinch, null); assert.equal(h.captures.size, 0);
  assert.equal(h.state.touches.size, 0); assert.equal(h.state.touchHold, false);
});
