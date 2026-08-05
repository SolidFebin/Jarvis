// Persistence + in-memory cache for the RAG reference corpus.
//
// Layout: <config>/knowledge/index.json (sources) and chunks.json (chunks).
// A `version` counter is bumped on every mutation so the retriever knows when to
// rebuild its BM25 index. This module owns no retrieval logic — just storage.

const fs = require('fs');
const path = require('path');
const { getConfigDir, registerClearHandler } = require('../storage');

function knowledgeDir() {
    return path.join(getConfigDir(), 'knowledge');
}
function indexPath() {
    return path.join(knowledgeDir(), 'index.json');
}
function chunksPath() {
    return path.join(knowledgeDir(), 'chunks.json');
}

let sources = null; // [{ id, name, type, sizeBytes, hash, addedAt, chunkCount, enabled, path }]
let chunks = null; // [{ id, sourceId, ord, text }]
let version = 0; // bumped on any mutation
let idSeq = 0;

function readJson(p, def) {
    try {
        if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf8'));
    } catch (e) {
        console.warn(`RAG store: failed to read ${p}:`, e.message);
    }
    return def;
}

function writeJson(p, data) {
    const dir = path.dirname(p);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(p, JSON.stringify(data, null, 2), 'utf8');
}

function ensureLoaded() {
    if (sources !== null && chunks !== null) return;
    sources = readJson(indexPath(), []);
    chunks = readJson(chunksPath(), []);
    if (!Array.isArray(sources)) sources = [];
    if (!Array.isArray(chunks)) chunks = [];
}

function persist() {
    writeJson(indexPath(), sources);
    writeJson(chunksPath(), chunks);
}

function newId() {
    idSeq += 1;
    return `${Date.now().toString(36)}-${idSeq}`;
}

// Add a source plus its chunk texts. Returns the created source record.
function addSource({ name, type, hash, sizeBytes, sourcePath = null, chunkTexts }) {
    ensureLoaded();
    const id = newId();
    const source = {
        id,
        name,
        type,
        sizeBytes: sizeBytes || 0,
        hash: hash || null,
        addedAt: Date.now(),
        chunkCount: chunkTexts.length,
        enabled: true,
        path: sourcePath,
    };
    sources.push(source);
    chunkTexts.forEach((text, ord) => {
        chunks.push({ id: `${id}:${ord}`, sourceId: id, ord, text });
    });
    persist();
    version += 1;
    return source;
}

function removeSource(id) {
    ensureLoaded();
    const before = sources.length;
    sources = sources.filter(s => s.id !== id);
    chunks = chunks.filter(c => c.sourceId !== id);
    if (sources.length !== before) {
        persist();
        version += 1;
        return true;
    }
    return false;
}

function setEnabled(id, enabled) {
    ensureLoaded();
    const source = sources.find(s => s.id === id);
    if (!source) return false;
    source.enabled = !!enabled;
    persist();
    version += 1;
    return true;
}

function clear() {
    ensureLoaded();
    sources = [];
    chunks = [];
    persist();
    version += 1;
}

function findByHash(hash) {
    ensureLoaded();
    return hash ? sources.find(s => s.hash === hash) || null : null;
}

// Public, serializable view of sources (no chunk text).
function listSources() {
    ensureLoaded();
    return sources.map(s => ({
        id: s.id,
        name: s.name,
        type: s.type,
        sizeBytes: s.sizeBytes,
        addedAt: s.addedAt,
        chunkCount: s.chunkCount,
        enabled: s.enabled,
    }));
}

// Chunks belonging to enabled sources (what retrieval searches over).
function getEnabledChunks() {
    ensureLoaded();
    const enabledIds = new Set(sources.filter(s => s.enabled).map(s => s.id));
    return chunks.filter(c => enabledIds.has(c.sourceId));
}

function getStats() {
    ensureLoaded();
    return {
        sourceCount: sources.length,
        chunkCount: chunks.length,
        enabledSourceCount: sources.filter(s => s.enabled).length,
    };
}

function getVersion() {
    return version;
}

// A global "clear all data" deletes the knowledge files underneath us; drop the
// in-memory arrays too, or the next mutation re-persists the deleted corpus.
registerClearHandler(() => {
    sources = null;
    chunks = null;
    version += 1;
});

module.exports = {
    addSource,
    removeSource,
    setEnabled,
    clear,
    findByHash,
    listSources,
    getEnabledChunks,
    getStats,
    getVersion,
};
