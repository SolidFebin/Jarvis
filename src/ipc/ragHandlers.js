// IPC surface for the RAG reference corpus: add (file picker / drag-drop paths /
// pasted text), list, enable/disable, remove, clear, and a debug query preview.
// All handlers return { success, ... } and never throw across the boundary.

const path = require('path');
const { ipcMain, dialog, BrowserWindow } = require('electron');
const store = require('../rag/store');
const ingest = require('../rag/ingest');
const { retrieve } = require('../rag/retrieve');
const { RAG } = require('../config/rag');

function snapshot() {
    return { data: store.listSources(), stats: store.getStats() };
}

// Everything below crosses the renderer -> main boundary, so it is untrusted
// input: validate types, cap sizes, and only accept absolute paths whose
// extension we actually support (ingest reads these files off disk).
const MAX_PATHS_PER_DROP = 50;
const ALLOWED_EXTENSIONS = new Set(RAG.textExtensions.concat(RAG.pdfExtensions));

function sanitizePaths(paths) {
    if (!Array.isArray(paths)) return [];
    return paths
        .filter(p => typeof p === 'string' && p.length > 0 && p.length < 4096)
        .filter(p => path.isAbsolute(p) && !p.includes('\0'))
        .filter(p => ALLOWED_EXTENSIONS.has(path.extname(p).toLowerCase()))
        .slice(0, MAX_PATHS_PER_DROP);
}

function asId(id) {
    return typeof id === 'string' && id.length > 0 && id.length <= 128 ? id : null;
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
            const win = BrowserWindow.getAllWindows()[0] || null;
            const extensions = RAG.textExtensions.concat(RAG.pdfExtensions).map(e => e.replace('.', ''));
            const dialogOpts = {
                title: 'Add knowledge files',
                properties: ['openFile', 'multiSelections'],
                filters: [{ name: 'Documents', extensions }],
            };
            const res = win ? await dialog.showOpenDialog(win, dialogOpts) : await dialog.showOpenDialog(dialogOpts);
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
            const safe = sanitizePaths(paths);
            if (safe.length === 0) {
                return { success: false, error: 'No supported files in drop', results: [], ...snapshot() };
            }
            const results = await ingest.ingestPaths(safe);
            return { success: true, results, ...snapshot() };
        } catch (error) {
            console.error('rag:add-paths error:', error);
            return { success: false, error: error.message };
        }
    });

    // Ingest pasted text directly.
    ipcMain.handle('rag:add-text', async (event, name, text) => {
        try {
            if (typeof text !== 'string' || !text.trim()) {
                return { success: false, error: 'Empty text', ...snapshot() };
            }
            const safeName = typeof name === 'string' && name.trim() ? name.trim().slice(0, 200) : 'Pasted text';
            const result = ingest.ingestText(safeName, text);
            return { success: result.success, result, error: result.error, ...snapshot() };
        } catch (error) {
            console.error('rag:add-text error:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('rag:remove', async (event, id) => {
        try {
            const safeId = asId(id);
            if (!safeId) return { success: false, error: 'Invalid source id', ...snapshot() };
            store.removeSource(safeId);
            return { success: true, ...snapshot() };
        } catch (error) {
            console.error('rag:remove error:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('rag:set-enabled', async (event, id, enabled) => {
        try {
            const safeId = asId(id);
            if (!safeId) return { success: false, error: 'Invalid source id', ...snapshot() };
            store.setEnabled(safeId, !!enabled);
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
