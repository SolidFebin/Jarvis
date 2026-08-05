const test = require('node:test');
const assert = require('node:assert');
const { KEYBIND_ACTIONS, getDefaultKeybinds, normalizeKeybinds } = require('../src/config/keybinds');

test('every declared action has a default on both platforms', () => {
    for (const platformIsMac of [true, false]) {
        const defaults = getDefaultKeybinds(platformIsMac);
        for (const action of KEYBIND_ACTIONS) {
            assert.ok(defaults[action.key], `${action.key} missing for isMac=${platformIsMac}`);
        }
    }
});

// The regression this whole module exists to prevent: renderer copies of the
// table omitted emergencyErase, so saving any shortcut unregistered the panic key.
test('normalize backfills actions missing from a saved table', () => {
    const partial = { moveUp: 'Alt+Up' };
    const merged = normalizeKeybinds(partial, true);
    assert.strictEqual(merged.moveUp, 'Alt+Up', 'keeps the saved value');
    assert.strictEqual(merged.emergencyErase, 'Cmd+Shift+E', 'restores the missing action');
    assert.strictEqual(Object.keys(merged).length, KEYBIND_ACTIONS.length);
});

test('normalize drops unknown keys and ignores non-string values', () => {
    const merged = normalizeKeybinds({ bogusAction: 'Cmd+X', moveUp: 42, moveDown: '  ' }, true);
    assert.ok(!('bogusAction' in merged));
    assert.strictEqual(merged.moveUp, 'Alt+Up', 'non-string falls back to default');
    assert.strictEqual(merged.moveDown, 'Alt+Down', 'blank falls back to default');
});

test('normalize tolerates null/undefined saved state', () => {
    assert.deepStrictEqual(normalizeKeybinds(null, true), getDefaultKeybinds(true));
    assert.deepStrictEqual(normalizeKeybinds(undefined, false), getDefaultKeybinds(false));
});

test('answerNow never defaults to the Spotlight-owned Cmd+Space on macOS', () => {
    assert.notStrictEqual(getDefaultKeybinds(true).answerNow, 'Cmd+Space');
});
