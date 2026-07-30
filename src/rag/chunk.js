// Boundary-aware text chunking. Splits text into ~chunkChars-sized pieces with
// overlap, preferring to break on paragraph/sentence boundaries so chunks stay
// semantically coherent rather than cutting mid-sentence.

const { RAG } = require('../config/rag');

function normalize(text) {
    return String(text || '')
        .replace(/\r\n/g, '\n')
        .replace(/ /g, ' ')
        .replace(/[ \t]+\n/g, '\n')
        .trim();
}

// Split into paragraphs, then greedily pack paragraphs into chunks up to
// chunkChars. Paragraphs longer than chunkChars are hard-split. Consecutive
// chunks share `overlapChars` of trailing text for context continuity.
function chunkText(text, opts = {}) {
    const chunkChars = opts.chunkChars || RAG.chunkChars;
    const overlapChars = opts.overlapChars ?? RAG.overlapChars;

    const clean = normalize(text);
    if (!clean) return [];

    // Break into paragraphs (blank-line separated), then further split any
    // oversized paragraph into chunkChars-sized slices.
    const paragraphs = clean.split(/\n{2,}/).flatMap(p => {
        const t = p.trim();
        if (!t) return [];
        if (t.length <= chunkChars) return [t];
        const pieces = [];
        for (let i = 0; i < t.length; i += chunkChars) {
            pieces.push(t.slice(i, i + chunkChars));
        }
        return pieces;
    });

    const chunks = [];
    let current = '';

    for (const para of paragraphs) {
        if (!current) {
            current = para;
        } else if (current.length + 2 + para.length <= chunkChars) {
            current += '\n\n' + para;
        } else {
            chunks.push(current);
            // Start next chunk with an overlap tail of the previous one.
            const tail = overlapChars > 0 ? current.slice(-overlapChars) : '';
            current = tail ? `${tail}\n\n${para}` : para;
        }
    }
    if (current) chunks.push(current);

    return chunks;
}

module.exports = { chunkText, normalize };
