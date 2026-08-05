const { BrowserWindow, globalShortcut, ipcMain, screen } = require('electron');
const path = require('node:path');
const storage = require('../storage');
const { requestAnswer } = require('../ai/answerGenerator');
const { getDefaultKeybinds, normalizeKeybinds } = require('../config/keybinds');

let mouseEventsIgnored = false;
let windowResizing = false;
let resizeAnimation = null;
let pendingResizeResolve = null;
let windowIpcHandlersRegistered = false;
const RESIZE_ANIMATION_DURATION = 500; // milliseconds

function createWindow(sendToRenderer, geminiSessionRef) {
    // Get layout preference (default to 'normal')
    let windowWidth = 1100;
    let windowHeight = 800;

    const mainWindow = new BrowserWindow({
        width: windowWidth,
        height: windowHeight,
        frame: false,
        transparent: true,
        hasShadow: false,
        alwaysOnTop: true,
        webPreferences: {
            nodeIntegration: true,
            contextIsolation: false, // TODO: change to true
            backgroundThrottling: false,
            enableBlinkFeatures: 'GetDisplayMedia',
            webSecurity: true,
            allowRunningInsecureContent: false,
        },
        backgroundColor: '#00000000',
    });

    const { session, desktopCapturer } = require('electron');
    session.defaultSession.setDisplayMediaRequestHandler(
        (request, callback) => {
            desktopCapturer.getSources({ types: ['screen'] }).then(sources => {
                callback({ video: sources[0], audio: 'loopback' });
            });
        },
        { useSystemPicker: true }
    );

    mainWindow.setResizable(false);
    mainWindow.setContentProtection(true);
    mainWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });

    // Hide from Windows taskbar
    if (process.platform === 'win32') {
        try {
            mainWindow.setSkipTaskbar(true);
            console.log('Hidden from Windows taskbar');
        } catch (error) {
            console.warn('Could not hide from taskbar:', error.message);
        }
    }

    // Hide from Mission Control on macOS
    if (process.platform === 'darwin') {
        try {
            mainWindow.setHiddenInMissionControl(true);
            console.log('Hidden from macOS Mission Control');
        } catch (error) {
            console.warn('Could not hide from Mission Control:', error.message);
        }
    }

    // Center window at the top of the screen
    const primaryDisplay = screen.getPrimaryDisplay();
    const { width: screenWidth } = primaryDisplay.workAreaSize;
    const x = Math.floor((screenWidth - windowWidth) / 2);
    const y = 0;
    mainWindow.setPosition(x, y);

    if (process.platform === 'win32') {
        mainWindow.setAlwaysOnTop(true, 'screen-saver', 1);
    }

    mainWindow.loadFile(path.join(__dirname, '../index.html'));

    // Register global shortcuts once the window can receive them. normalize
    // fills in any action missing from the saved file (see config/keybinds.js).
    mainWindow.webContents.once('dom-ready', () => {
        const savedKeybinds = storage.getKeybinds();
        const keybinds = normalizeKeybinds(savedKeybinds);

        // Migration: the old macOS default (Cmd+Space) is owned by Spotlight,
        // so the answer-now hotkey silently never fired. Upgrade it.
        if (process.platform === 'darwin' && keybinds.answerNow === 'Cmd+Space') {
            keybinds.answerNow = getDefaultKeybinds(true).answerNow;
        }
        // Persist repairs so the settings UI and disk agree with what's live.
        if (JSON.stringify(savedKeybinds) !== JSON.stringify(keybinds)) {
            storage.setKeybinds(keybinds);
        }

        updateGlobalShortcuts(keybinds, mainWindow, sendToRenderer, geminiSessionRef);
    });

    setupWindowIpcHandlers(mainWindow, sendToRenderer, geminiSessionRef);

    return mainWindow;
}

function updateGlobalShortcuts(rawKeybinds, mainWindow, sendToRenderer, geminiSessionRef) {
    // Always normalize: a partial table from an older build (or a hand-edited
    // file) must not silently drop actions like emergencyErase.
    const keybinds = normalizeKeybinds(rawKeybinds);
    console.log('Updating global shortcuts with:', keybinds);

    // Unregister all existing shortcuts
    globalShortcut.unregisterAll();

    const primaryDisplay = screen.getPrimaryDisplay();
    const { width, height } = primaryDisplay.workAreaSize;
    const moveIncrement = Math.floor(Math.min(width, height) * 0.1);

    // Register window movement shortcuts
    const movementActions = {
        moveUp: () => {
            if (!mainWindow.isVisible()) return;
            const [currentX, currentY] = mainWindow.getPosition();
            mainWindow.setPosition(currentX, currentY - moveIncrement);
        },
        moveDown: () => {
            if (!mainWindow.isVisible()) return;
            const [currentX, currentY] = mainWindow.getPosition();
            mainWindow.setPosition(currentX, currentY + moveIncrement);
        },
        moveLeft: () => {
            if (!mainWindow.isVisible()) return;
            const [currentX, currentY] = mainWindow.getPosition();
            mainWindow.setPosition(currentX - moveIncrement, currentY);
        },
        moveRight: () => {
            if (!mainWindow.isVisible()) return;
            const [currentX, currentY] = mainWindow.getPosition();
            mainWindow.setPosition(currentX + moveIncrement, currentY);
        },
    };

    // Register one accelerator. Every handler is guarded: globalShortcut
    // registrations outlive the window, so without this an Alt+Arrow press
    // after the window closes throws "Object has been destroyed" in main.
    const alive = () => mainWindow && !mainWindow.isDestroyed();
    const register = (action, handler) => {
        const accelerator = keybinds[action];
        if (!accelerator) return;
        try {
            const ok = globalShortcut.register(accelerator, () => {
                if (!alive()) return;
                try {
                    handler();
                } catch (error) {
                    console.error(`Error in ${action} shortcut:`, error);
                }
            });
            if (ok) {
                console.log(`Registered ${action}: ${accelerator}`);
            } else {
                console.warn(`${action} hotkey ${accelerator} is taken by another app — rebind it in settings`);
            }
        } catch (error) {
            console.error(`Failed to register ${action} (${accelerator}):`, error);
        }
    };

    Object.keys(movementActions).forEach(action => register(action, movementActions[action]));

    register('toggleVisibility', () => {
        if (mainWindow.isVisible()) {
            mainWindow.hide();
        } else {
            mainWindow.showInactive();
        }
    });

    register('toggleClickThrough', () => {
        mouseEventsIgnored = !mouseEventsIgnored;
        mainWindow.setIgnoreMouseEvents(mouseEventsIgnored, { forward: true });
        console.log(mouseEventsIgnored ? 'Mouse events ignored' : 'Mouse events enabled');
        mainWindow.webContents.send('click-through-toggled', mouseEventsIgnored);
    });

    // Either starts the session or takes a screenshot, depending on the view.
    register('nextStep', () => {
        const shortcutKey = process.platform === 'darwin' ? 'cmd+enter' : 'ctrl+enter';
        mainWindow.webContents.send('trigger-shortcut', shortcutKey);
    });

    // Force-generate an answer from the current interviewer transcript
    // (Stall-and-Fetch manual override). Double-tapping Space with the Jarvis
    // window focused does the same thing (see JarvisApp) — a plain global Space
    // hook would swallow every Space press system-wide, so it can only be in-app.
    register('answerNow', () => requestAnswer('manual'));

    register('previousResponse', () => sendToRenderer('navigate-previous-response'));
    register('nextResponse', () => sendToRenderer('navigate-next-response'));
    register('scrollUp', () => sendToRenderer('scroll-response-up'));
    register('scrollDown', () => sendToRenderer('scroll-response-down'));

    register('emergencyErase', () => {
        console.log('Emergency Erase triggered!');
        mainWindow.hide();

        if (geminiSessionRef.current) {
            try {
                geminiSessionRef.current.close();
            } catch (error) {
                console.error('Error closing session during erase:', error.message);
            }
            geminiSessionRef.current = null;
        }

        // Wipe synchronously HERE rather than waiting on a renderer round-trip:
        // the previous version raced an async IPC wipe against a 300ms quit
        // timer, so a large history could survive the "erase".
        try {
            storage.clearAllData();
            console.log('Emergency erase: local data wiped');
        } catch (error) {
            console.error('Emergency erase failed:', error.message);
        }

        sendToRenderer('clear-sensitive-data');
        const { app } = require('electron');
        app.quit();
    });
}

// NOTE: on macOS, closing the window doesn't quit the app — clicking the dock
// icon fires 'activate' and rebuilds the window. Re-running ipcMain.handle()
// for an already-registered channel THROWS, which used to leave the rebuilt
// window with no working size/visibility handlers. Register once per process
// and keep the handlers pointed at the current window.
let currentWindowRef = null;

function setupWindowIpcHandlers(mainWindow, sendToRenderer, geminiSessionRef) {
    currentWindowRef = mainWindow;
    if (windowIpcHandlersRegistered) return;
    windowIpcHandlersRegistered = true;

    // Handlers resolve the window lazily so they keep working after a macOS
    // dock-icon reactivate replaces it.
    const win = () => (currentWindowRef && !currentWindowRef.isDestroyed() ? currentWindowRef : null);

    ipcMain.on('view-changed', (event, view) => {
        if (view !== 'assistant' && win()) {
            win().setIgnoreMouseEvents(false);
        }
    });

    ipcMain.handle('window-minimize', () => {
        if (win()) win().minimize();
    });

    ipcMain.on('update-keybinds', (event, newKeybinds) => {
        if (!win()) return;
        // Persist first so disk, UI, and the live registration agree — the
        // renderer sends a full table, but normalize() backfills anything
        // missing (see config/keybinds.js).
        const normalized = normalizeKeybinds(newKeybinds);
        storage.setKeybinds(normalized);
        updateGlobalShortcuts(normalized, win(), sendToRenderer, geminiSessionRef);
    });

    ipcMain.handle('toggle-window-visibility', async event => {
        try {
            const w = win();
            if (!w) {
                return { success: false, error: 'Window has been destroyed' };
            }

            if (w.isVisible()) {
                w.hide();
            } else {
                w.showInactive();
            }
            return { success: true };
        } catch (error) {
            console.error('Error toggling window visibility:', error);
            return { success: false, error: error.message };
        }
    });

    function animateWindowResize(mainWindow, targetWidth, targetHeight, layoutMode) {
        return new Promise(resolve => {
            // Check if window is destroyed before starting animation
            if (mainWindow.isDestroyed()) {
                console.log('Cannot animate resize: window has been destroyed');
                resolve();
                return;
            }

            // Cancel any in-flight animation AND settle its promise. Previously
            // the interval was cleared without resolving, so the superseded
            // `update-sizes` invoke never returned and the renderer awaited it
            // forever — one dangling promise per rapid view switch.
            if (resizeAnimation) {
                clearInterval(resizeAnimation);
                resizeAnimation = null;
                if (pendingResizeResolve) {
                    pendingResizeResolve();
                    pendingResizeResolve = null;
                }
            }
            pendingResizeResolve = resolve;

            const [startWidth, startHeight] = mainWindow.getSize();

            // If already at target size, no need to animate
            if (startWidth === targetWidth && startHeight === targetHeight) {
                console.log(`Window already at target size for ${layoutMode} mode`);
                pendingResizeResolve = null;
                resolve();
                return;
            }

            console.log(`Starting animated resize from ${startWidth}x${startHeight} to ${targetWidth}x${targetHeight}`);

            windowResizing = true;
            mainWindow.setResizable(true);

            const frameRate = 60; // 60 FPS
            const totalFrames = Math.floor(RESIZE_ANIMATION_DURATION / (1000 / frameRate));
            let currentFrame = 0;
            // Hoisted: the work area can't change mid-animation, so there's no
            // reason to query the display on all ~30 frames.
            const { width: screenWidth } = screen.getPrimaryDisplay().workAreaSize;

            const widthDiff = targetWidth - startWidth;
            const heightDiff = targetHeight - startHeight;

            resizeAnimation = setInterval(() => {
                currentFrame++;
                const progress = currentFrame / totalFrames;

                // Use easing function (ease-out)
                const easedProgress = 1 - Math.pow(1 - progress, 3);

                const currentWidth = Math.round(startWidth + widthDiff * easedProgress);
                const currentHeight = Math.round(startHeight + heightDiff * easedProgress);

                if (!mainWindow || mainWindow.isDestroyed()) {
                    clearInterval(resizeAnimation);
                    resizeAnimation = null;
                    windowResizing = false;
                    pendingResizeResolve = null;
                    resolve();
                    return;
                }
                mainWindow.setSize(currentWidth, currentHeight);

                // Re-center the window during animation
                mainWindow.setPosition(Math.floor((screenWidth - currentWidth) / 2), 0);

                if (currentFrame >= totalFrames) {
                    clearInterval(resizeAnimation);
                    resizeAnimation = null;
                    windowResizing = false;

                    // Check if window is still valid before final operations
                    if (!mainWindow.isDestroyed()) {
                        mainWindow.setResizable(false);

                        // Ensure final size is exact
                        mainWindow.setSize(targetWidth, targetHeight);
                        mainWindow.setPosition(Math.floor((screenWidth - targetWidth) / 2), 0);
                    }

                    console.log(`Animation complete: ${targetWidth}x${targetHeight}`);
                    pendingResizeResolve = null;
                    resolve();
                }
            }, 1000 / frameRate);
        });
    }

    ipcMain.handle('update-sizes', async event => {
        try {
            if (mainWindow.isDestroyed()) {
                return { success: false, error: 'Window has been destroyed' };
            }

            // Get current view and layout mode from renderer
            let viewName, layoutMode;
            try {
                viewName = await event.sender.executeJavaScript('jarvis.getCurrentView()');
                layoutMode = await event.sender.executeJavaScript('jarvis.getLayoutMode()');
            } catch (error) {
                console.warn('Failed to get view/layout from renderer, using defaults:', error);
                viewName = 'main';
                layoutMode = 'normal';
            }

            console.log('Size update requested for view:', viewName, 'layout:', layoutMode);

            let targetWidth, targetHeight;

            // Determine base size from layout mode
            const baseWidth = layoutMode === 'compact' ? 700 : 900;
            const baseHeight = layoutMode === 'compact' ? 500 : 600;

            // Adjust height based on view
            switch (viewName) {
                case 'main':
                    targetWidth = baseWidth;
                    targetHeight = layoutMode === 'compact' ? 320 : 400;
                    break;
                case 'customize':
                case 'settings':
                    targetWidth = baseWidth;
                    targetHeight = layoutMode === 'compact' ? 700 : 800;
                    break;
                case 'help':
                    targetWidth = baseWidth;
                    targetHeight = layoutMode === 'compact' ? 650 : 750;
                    break;
                case 'history':
                    targetWidth = baseWidth;
                    targetHeight = layoutMode === 'compact' ? 650 : 750;
                    break;
                case 'knowledge':
                    targetWidth = baseWidth;
                    targetHeight = layoutMode === 'compact' ? 700 : 800;
                    break;
                case 'assistant':
                case 'onboarding':
                default:
                    targetWidth = baseWidth;
                    targetHeight = baseHeight;
                    break;
            }

            const [currentWidth, currentHeight] = mainWindow.getSize();
            console.log('Current window size:', currentWidth, 'x', currentHeight);

            // If currently resizing, the animation will start from current position
            if (windowResizing) {
                console.log('Interrupting current resize animation');
            }

            await animateWindowResize(mainWindow, targetWidth, targetHeight, `${viewName} view (${layoutMode})`);

            return { success: true };
        } catch (error) {
            console.error('Error updating sizes:', error);
            return { success: false, error: error.message };
        }
    });
}

module.exports = {
    createWindow,
    updateGlobalShortcuts,
};
