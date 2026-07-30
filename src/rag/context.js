// Build the token-capped "Knowledge" block injected into the USER turn of an
// answer request (never the system prompt — that must stay stable so Gemini's
// implicit cache keeps hitting). Returns '' when there's nothing relevant.

const { retrieve } = require('./retrieve');
const { RAG } = require('../config/rag');

function buildKnowledgeContext(query, opts = {}) {
    const hits = retrieve(query, opts);
    if (hits.length === 0) return '';

    const blocks = [];
    let used = 0;
    for (const h of hits) {
        const block = `[${h.sourceName}]: ${h.text.trim()}`;
        // Always include at least one; stop before exceeding the char budget.
        if (blocks.length > 0 && used + block.length > RAG.maxContextChars) break;
        blocks.push(block);
        used += block.length;
    }

    if (blocks.length === 0) return '';
    return `Relevant reference material (use only if helpful; do not quote verbatim or mention these notes):\n\n${blocks.join('\n\n')}\n\n---\n\n`;
}

module.exports = { buildKnowledgeContext };
