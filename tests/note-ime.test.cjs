'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Run the production event handlers; replace caret/DOM painting with observable
// boundaries so IME events can be tested without touching a real notebook.
const source = fs.readFileSync(path.join(__dirname, '../app/js/note.js'), 'utf8');
function section(start, end) {
  const from = source.indexOf(start), to = source.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from);
  return source.slice(from, to);
}
const handlers = section('    function onKeyDown(', '    function toggleCheck(') +
  section('    function onBeforeInput(', '    function onInput(');
function harness(type = 'p') {
  const block = { id: 'one', t: type }, trace = [];
  const text = { closest: () => text }, selection = { isCollapsed: true };
  const state = {
    composing: false, handledInput: '', typing: false, hi: -1, hist: [], sel: new Set(), slash: { open: false },
    Date: { now: () => state.now }, now: 1000,
    window: { getSelection: () => selection }, document: { execCommand: command => trace.push(command) },
    blockOfText: () => block, C: { atStart: () => state.start, atEnd: () => state.end }, start: false, end: false,
    enter: () => trace.push('split'), backspaceAtStart: () => trace.push('join-back'), deleteAtEnd: () => trace.push('join-next'),
    caretState: () => ({}), undo: () => trace.push('undo'), redo: () => trace.push('redo')
  };
  vm.createContext(state); vm.runInContext(handlers, state);
  function event(extra) {
    return { target: text, cancelable: true, isComposing: false, key: 'Unidentified',
      defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...extra };
  }
  return { state, trace, selection,
    input: (inputType, extra) => { const e = event({ inputType, ...extra }); state.onBeforeInput(e); return e; },
    key: (key, extra) => { const e = event({ key, ...extra }); state.onKeyDown(e); return e; } };
}
test('soft-keyboard Enter splits paragraphs and list blocks without a keydown event', () => {
  for (const type of ['p', 'ul', 'ol', 'todo', 'quote', 'h1']) {
    const h = harness(type); assert.equal(h.input('insertParagraph').defaultPrevented, true);
    assert.deepEqual(h.trace, ['split']);
  }
});
test('IME composition is never intercepted as structural Enter or deletion', () => {
  const h = harness(); h.state.start = true;
  h.input('insertParagraph', { isComposing: true }); h.input('deleteContentBackward', { isComposing: true });
  h.key('Enter', { keyCode: 229 }); h.key('Enter', { isComposing: true });
  h.state.composing = true; h.input('insertParagraph'); h.key('Enter');
  assert.deepEqual(h.trace, []);
});
test('soft Backspace and Delete join only at a collapsed block boundary', () => {
  const h = harness();
  assert.equal(h.input('deleteContentBackward').defaultPrevented, false);
  h.state.start = true; assert.equal(h.input('deleteContentBackward').defaultPrevented, true);
  h.state.end = true; assert.equal(h.input('deleteContentForward').defaultPrevented, true);
  h.selection.isCollapsed = false; assert.equal(h.input('deleteContentBackward').defaultPrevented, false);
  assert.deepEqual(h.trace, ['join-back', 'join-next']);
});
test('a duplicate beforeinput after an already-handled Enter or boundary deletion cannot edit twice', () => {
  for (const [key, inputType, result] of [['Enter', 'insertParagraph', 'split'], ['Backspace', 'deleteContentBackward', 'join-back'], ['Delete', 'deleteContentForward', 'join-next']]) {
    const h = harness(); h.state.start = h.state.end = true;
    assert.equal(h.key(key).defaultPrevented, true);
    assert.equal(h.input(inputType).defaultPrevented, true);
    assert.deepEqual(h.trace, [result]);
  }
});
test('a missing keyup cannot suppress a later independent soft-keyboard edit', () => {
  const h = harness(); h.key('Enter'); h.state.now += 500; h.input('insertParagraph');
  assert.deepEqual(h.trace, ['split', 'split']);
});
test('code newlines, Shift Enter, normal typing, and non-cancelable IME edits keep browser behavior', () => {
  const code = harness('code'); assert.equal(code.input('insertParagraph').defaultPrevented, false);
  assert.deepEqual(code.trace, []);
  const h = harness(); h.key('Enter', { shiftKey: true });
  assert.equal(h.input('insertLineBreak').defaultPrevented, false);
  assert.equal(h.input('insertText').defaultPrevented, false);
  assert.equal(h.input('insertParagraph', { cancelable: false }).defaultPrevented, false);
  assert.deepEqual(h.trace, ['insertLineBreak']);
});
test('native undo and redo continue to use note history', () => {
  const h = harness(); h.input('historyUndo'); h.input('historyRedo');
  assert.deepEqual(h.trace, ['undo', 'redo']);
});
