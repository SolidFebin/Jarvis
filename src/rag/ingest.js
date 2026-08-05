// Ingestion: turn a file path or pasted text into stored, chunked source.
// Text/code/JSON are read as UTF-8 (no dependency). PDF uses pdf-parse, required
// lazily so the rest of ingestion works even if that package isn't installed.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { chunkText } = require('./chunk');
const store = require('./store');
const { RAG } = require('../config/rag');

function hashText(text) {
    return crypto.createHash('sha256').update(text).digest('hex');
}

function detectType(ext) {
    if (RAG.pdfExtensions.includes(ext)) return 'pdf';
    if (RAG.textExtensions.includes(ext)) return 'text';
    return null;
}

// PDF extraction interleaves page furniture ("-- 3 of 26 --", bare page numbers,
// form feeds) with real prose. Left in, it pollutes BM25 term statistics and
// wastes context budget once a chunk is retrieved.
function stripPageFurniture(text) {
    return String(text || '')
        .replace(/\f/g, '\n')
        .replace(/^[ \t]*-{1,3}\s*\d+\s+of\s+\d+\s*-{1,3}[ \t]*$/gim, '')
        .replace(/^[ \t]*Page\s+\d+(\s+of\s+\d+)?[ \t]*$/gim, '')
        .replace(/^[ \t]*\d{1,4}[ \t]*$/gm, '')
        .replace(/\n{3,}/g, '\n\n');
}

async function parseFile(filePath) {
    const ext = path.extname(filePath).toLowerCase();

    if (RAG.pdfExtensions.includes(ext)) {
        let PDFParse;
        try {
            ({ PDFParse } = require('pdf-parse'));
        } catch (e) {
            throw new Error('PDF support needs the "pdf-parse" package (npm install pdf-parse)');
        }
        const buf = fs.readFileSync(filePath);
        const parser = new PDFParse({ data: buf });
        const result = await parser.getText();
        return stripPageFurniture((result && result.text) || '');
    }

    return fs.readFileSync(filePath, 'utf8');
}

// Ingest a single file path. Returns { success, name, source?, skipped?, error? }.
async function ingestPath(filePath) {
    const name = path.basename(filePath);
    const ext = path.extname(filePath).toLowerCase();
    const type = detectType(ext);
    if (!type) return { success: false, name, error: `Unsupported file type: ${ext || '(none)'}` };

    let text;
    try {
        text = await parseFile(filePath);
    } catch (e) {
        return { success: false, name, error: e.message };
    }

    text = (text || '').slice(0, RAG.maxSourceChars);
    if (!text.trim()) return { success: false, name, error: 'No extractable text found' };

    const hash = hashText(text);
    const existing = store.findByHash(hash);
    if (existing) return { success: true, skipped: true, name: existing.name, source: existing };

    const chunks = chunkText(text);
    if (chunks.length === 0) return { success: false, name, error: 'No chunks produced' };

    const source = store.addSource({
        name,
        type,
        hash,
        sizeBytes: Buffer.byteLength(text),
        sourcePath: filePath,
        chunkTexts: chunks,
    });
    return { success: true, name: source.name, source };
}

async function ingestPaths(paths) {
    const results = [];
    for (const p of paths) {
        results.push(await ingestPath(p)); // sequential: avoids hammering disk + keeps order
    }
    return results;
}

// Ingest pasted text directly (no parser needed).
function ingestText(name, text) {
    const clean = String(text || '').slice(0, RAG.maxSourceChars);
    if (!clean.trim()) return { success: false, name, error: 'Empty text' };

    const hash = hashText(clean);
    const existing = store.findByHash(hash);
    if (existing) return { success: true, skipped: true, name: existing.name, source: existing };

    const chunks = chunkText(clean);
    if (chunks.length === 0) return { success: false, name, error: 'No chunks produced' };

    const source = store.addSource({
        name: name || 'Pasted text',
        type: 'text',
        hash,
        sizeBytes: Buffer.byteLength(clean),
        sourcePath: null,
        chunkTexts: chunks,
    });
    return { success: true, name: source.name, source };
}

module.exports = { ingestPath, ingestPaths, ingestText, parseFile, stripPageFurniture };
