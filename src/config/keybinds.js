// Single source of truth for keyboard shortcuts.
//
// This table used to be duplicated in three places (main-process window.js,
// CustomizeView, HelpView) and had already drifted: the two renderer copies
// omitted `emergencyErase`, so saving ANY shortcut persisted a table without
// it — and since the main process re-registers from scratch on every save
// (`unregisterAll()` first), the panic key was silently gone for the rest of
// the app's life. Keep every consumer importing from here.
//
// CommonJS so both the main process and the renderer (nodeIntegration) can use
// it; the renderer reaches it through the `jarvis.keybinds` facade.

// Actions in display order, with the labels/descriptions the settings and help
// screens render. `mac`/`other` are the default accelerators per platform.
const KEYBIND_ACTIONS = [
    { key: 'moveUp', name: 'Move Window Up', description: 'Move the application window up', mac: 'Alt+Up', other: 'Ctrl+Up' },
    { key: 'moveDown', name: 'Move Window Down', description: 'Move the application window down', mac: 'Alt+Down', other: 'Ctrl+Down' },
    { key: 'moveLeft', name: 'Move Window Left', description: 'Move the application window left', mac: 'Alt+Left', other: 'Ctrl+Left' },
    { key: 'moveRight', name: 'Move Window Right', description: 'Move the application window right', mac: 'Alt+Right', other: 'Ctrl+Right' },
    {
        key: 'toggleVisibility',
        name: 'Toggle Window Visibility',
        description: 'Show/hide the application window',
        mac: 'Cmd+\\',
        other: 'Ctrl+\\',
    },
    {
        key: 'toggleClickThrough',
        name: 'Toggle Click-through Mode',
        description: 'Enable/disable click-through functionality',
        mac: 'Cmd+M',
        other: 'Ctrl+M',
    },
    {
        key: 'nextStep',
        name: 'Ask Next Step',
        description: 'Take screenshot and ask AI for the next step suggestion',
        mac: 'Cmd+Enter',
        other: 'Ctrl+Enter',
    },
    {
        key: 'answerNow',
        name: 'Answer Now',
        description: 'Answer the interviewer question captured so far (also: double-tap Space in the app)',
        // NOT Cmd+Space — macOS Spotlight owns that, so registration silently
        // never fires.
        mac: 'Cmd+Shift+Space',
        other: 'Ctrl+Space',
    },
    { key: 'previousResponse', name: 'Previous Response', description: 'Navigate to the previous AI response', mac: 'Cmd+[', other: 'Ctrl+[' },
    { key: 'nextResponse', name: 'Next Response', description: 'Navigate to the next AI response', mac: 'Cmd+]', other: 'Ctrl+]' },
    {
        key: 'scrollUp',
        name: 'Scroll Response Up',
        description: 'Scroll the AI response content up',
        mac: 'Cmd+Shift+Up',
        other: 'Ctrl+Shift+Up',
    },
    {
        key: 'scrollDown',
        name: 'Scroll Response Down',
        description: 'Scroll the AI response content down',
        mac: 'Cmd+Shift+Down',
        other: 'Ctrl+Shift+Down',
    },
    {
        key: 'emergencyErase',
        name: 'Emergency Erase',
        description: 'Immediately wipe all local data and quit',
        mac: 'Cmd+Shift+E',
        other: 'Ctrl+Shift+E',
    },
];

function getDefaultKeybinds(isMac) {
    const mac = isMac === undefined ? process.platform === 'darwin' : !!isMac;
    const defaults = {};
    for (const action of KEYBIND_ACTIONS) {
        defaults[action.key] = mac ? action.mac : action.other;
    }
    return defaults;
}

// Merge saved values over the defaults, dropping unknown keys so a stale or
// tampered file can never register something unexpected — and so a missing
// action always falls back to its default rather than vanishing.
function normalizeKeybinds(saved, isMac) {
    const defaults = getDefaultKeybinds(isMac);
    if (!saved || typeof saved !== 'object') return defaults;
    const merged = { ...defaults };
    for (const action of KEYBIND_ACTIONS) {
        const value = saved[action.key];
        if (typeof value === 'string' && value.trim()) merged[action.key] = value.trim();
    }
    return merged;
}

module.exports = { KEYBIND_ACTIONS, getDefaultKeybinds, normalizeKeybinds };
