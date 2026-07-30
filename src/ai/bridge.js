// Thin bridge from the main process to the renderer. Centralized so every AI
// module sends UI updates the same way without each importing electron.

const { BrowserWindow } = require('electron');

function sendToRenderer(channel, data) {
    const windows = BrowserWindow.getAllWindows();
    if (windows.length > 0) {
        windows[0].webContents.send(channel, data);
    }
}

module.exports = { sendToRenderer };
