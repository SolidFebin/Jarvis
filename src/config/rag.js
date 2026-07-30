// Configuration for the RAG (retrieval-augmented generation) subsystem.
//
// RAG grounds answers in a personal reference corpus (company policies, vision,
// past-question banks, handbooks, etc.) — the "reference" tier. The "core" tier
// (resume / job description / persona) is NOT handled here; it lives in the
// Custom AI Instruction (customPrompt) and rides Gemini's implicit caching.
//
// Token counts are estimated from character length (~4 chars/token) so we avoid
// pulling in a tokenizer dependency.

const RAG = {
    // Chunking. Kept modest so individual chunks are focused and a handful fit
    // comfortably in the per-answer context budget.
    chunkChars: 1000, // ~250 tokens per chunk
    overlapChars: 150, // sliding-window overlap to avoid splitting mid-thought

    // Retrieval.
    topK: 4, // chunks injected per question
    minScore: 0, // drop chunks scoring at/below this (BM25 score)
    // Drop chunks matching fewer than this many distinct query terms (capped at
    // the query's own term count, so single-word queries still work). Keeps a
    // lone incidental word from injecting an irrelevant chunk.
    minTermMatches: 2,

    // Context budget for the injected "Knowledge" block (chars; ~4 chars/token).
    // ~6000 chars ≈ 1500 tokens — small enough to keep latency/TPM low.
    maxContextChars: 6000,

    // Default on/off. Off by default: nothing changes until the user opts in.
    enabledByDefault: false,

    // File extensions parsed as plain UTF-8 text (no dependency needed).
    textExtensions: [
        '.txt', '.md', '.markdown', '.json', '.csv', '.log', '.rtf',
        '.js', '.ts', '.jsx', '.tsx', '.py', '.java', '.go', '.rb', '.rs',
        '.c', '.h', '.cpp', '.cs', '.php', '.swift', '.kt', '.sh', '.yaml', '.yml',
        '.html', '.css', '.xml', '.sql',
    ],
    // Extensions that need a parser (handled lazily in ingest.js).
    pdfExtensions: ['.pdf'],

    // Hard cap on a single source's extracted text (chars) to avoid pathological
    // inputs blowing up memory. ~2.5M chars ≈ ~625k tokens.
    maxSourceChars: 2_500_000,
};

module.exports = { RAG };
