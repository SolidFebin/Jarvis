// Retrieval over the enabled reference corpus. Caches the BM25 index and only
// rebuilds it when the store's version counter changes (i.e. after add/remove/
// toggle), so per-question retrieval is just a fast search.

const store = require('./store');
const bm25 = require('./bm25');
const { RAG } = require('../config/rag');

let cachedIndex = null;
let cachedVersion = -1;
let chunkById = null;
let sourceNameById = null;

// Spoken interview meta-questions ("introduce yourself") rarely share any
// vocabulary with the document sections that answer them ("Your 90-second
// intro"), so pure lexical search misses them entirely. Expand the known
// phrasings with the words those sections actually use.
const INTRO_PATTERNS = [
    /\bintroduce\s+(yourself|myself|you)\b/,
    /\btell\s+(me|us)\b.*\babout\s+(yourself|you)\b/,
    /\b(walk|take)\s+(me|us)\s+through\s+your\s+(background|resume|cv|experience|career)\b/,
    /\babout\s+your\s+(background|experience|career|journey|story)\b/,
    /\byour\s+background\b/,
    /\belevator\s+pitch\b/,
    /\bwho\s+are\s+you\b/,
];
const INTRO_EXPANSION = 'intro introduction background summary experience elevator pitch 90 second';

function expandQuery(query) {
    const q = String(query).toLowerCase();
    if (INTRO_PATTERNS.some(p => p.test(q))) return `${query} ${INTRO_EXPANSION}`;
    return query;
}

function ensureIndex() {
    const v = store.getVersion();
    if (cachedIndex && cachedVersion === v) return;

    const chunks = store.getEnabledChunks();
    cachedIndex = bm25.buildIndex(chunks);
    chunkById = new Map(chunks.map(c => [c.id, c]));
    sourceNameById = new Map(store.listSources().map(s => [s.id, s.name]));
    cachedVersion = v;
}

// Return [{ id, sourceId, sourceName, text, score }] for the top matches.
function retrieve(query, opts = {}) {
    if (!query || !String(query).trim()) return [];
    ensureIndex();
    if (cachedIndex.N === 0) return [];

    const topK = opts.topK || RAG.topK;
    const expanded = expandQuery(query);

    // Coverage gate: a chunk sharing only one incidental word with a multi-word
    // question is noise, not context — drop it rather than mislead the model.
    // Single-word queries are exempt (they can only ever match one term).
    const uniqueTerms = new Set(bm25.tokenize(expanded)).size;
    const minMatches = Math.min(RAG.minTermMatches, uniqueTerms);

    const hits = bm25.search(cachedIndex, expanded, topK).filter(h => h.score > RAG.minScore && h.matched >= minMatches);

    return hits.map(h => {
        const c = chunkById.get(h.id);
        return {
            id: h.id,
            sourceId: c.sourceId,
            sourceName: sourceNameById.get(c.sourceId) || 'source',
            text: c.text,
            score: h.score,
        };
    });
}

module.exports = { retrieve };
