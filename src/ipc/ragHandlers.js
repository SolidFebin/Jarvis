// IPC surface for the RAG reference corpus: add (file picker / drag-drop paths /
// pasted text), list, enable/disable, remove, clear, and a debug query preview.
// All handlers return { success, ... } and never throw across the boundary.

const { ipcMain, dialog, BrowserWindow } = require('electron');
const store = require('../rag/store');
const ingest = require('../rag/ingest');
const { retrieve } = require('../rag/retrieve');
const { RAG } = require('../config/rag');

function snapshot() {
    return { data: store.listSources(), stats: store.getStats() };
}

function setupRagIpcHandlers() {
    ipcMain.handle('rag:list', async () => {
        try {
            return { success: true, ...snapshot() };
        } catch (error) {
            console.error('rag:list error:', error);
            return { success: false, error: error.message };
        }
    });

    // Open a native file picker, then ingest the chosen files.
    ipcMain.handle('rag:add-files', async () => {
        try {
            const win = BrowserWindow.getAllWindows()[0];
            const extensions = RAG.textExtensions.concat(RAG.pdfExtensions).map(e => e.replace('.', ''));
            const res = await dialog.showOpenDialog(win, {
                title: 'Add knowledge files',
                properties: ['openFile', 'multiSelections'],
                filters: [{ name: 'Documents', extensions }],
            });
            if (res.canceled || !res.filePaths.length) {
                return { success: true, results: [], ...snapshot() };
            }
            const results = await ingest.ingestPaths(res.filePaths);
            return { success: true, results, ...snapshot() };
        } catch (error) {
            console.error('rag:add-files error:', error);
            return { success: false, error: error.message };
        }
    });

    // Ingest already-known paths (drag-and-drop from the renderer).
    ipcMain.handle('rag:add-paths', async (event, paths) => {
        try {
            const results = await ingest.ingestPaths(Array.isArray(paths) ? paths : []);
            return { success: true, results, ...snapshot() };
        } catch (error) {
            console.error('rag:add-paths error:', error);
            return { success: false, error: error.message };
        }
    });

    // Ingest pasted text directly.
    ipcMain.handle('rag:add-text', async (event, name, text) => {
        try {
            const result = ingest.ingestText(name, text);
            return { success: result.success, result, error: result.error, ...snapshot() };
        } catch (error) {
            console.error('rag:add-text error:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('rag:remove', async (event, id) => {
        try {
            store.removeSource(id);
            return { success: true, ...snapshot() };
        } catch (error) {
            console.error('rag:remove error:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('rag:set-enabled', async (event, id, enabled) => {
        try {
            store.setEnabled(id, enabled);
            return { success: true, ...snapshot() };
        } catch (error) {
            console.error('rag:set-enabled error:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('rag:clear', async () => {
        try {
            store.clear();
            return { success: true, ...snapshot() };
        } catch (error) {
            console.error('rag:clear error:', error);
            return { success: false, error: error.message };
        }
    });

    // Debug/preview: see what a query would retrieve.
    ipcMain.handle('rag:query', async (event, query) => {
        try {
            return { success: true, data: retrieve(query) };
        } catch (error) {
            console.error('rag:query error:', error);
            return { success: false, error: error.message };
        }
    });
}

module.exports = { setupRagIpcHandlers };
