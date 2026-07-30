// Minimal in-house BM25 ranking — no dependencies. Strong, fast lexical search
// for a personal-size corpus; IDF naturally downweights common words, so we skip
// an explicit stopword list.

const K1 = 1.5;
const B = 0.75;

// Stopwords matter on a *small* corpus: with few documents, IDF can't suppress
// common words, so "is"/"the"/"what" would create spurious weak matches.
const STOPWORDS = new Set(
    ('a an and are as at be been but by can could did do does for from had has have he her his how i if in into is it its ' +
        'me my no not of on or our out should so than that the their them then there these they this those to up us was we ' +
        'were what when where which who why will with would you your').split(' ')
);

function tokenize(text) {
    const raw = String(text || '').toLowerCase().match(/[a-z0-9]+/g) || [];
    return raw.filter(t => t.length > 1 && !STOPWORDS.has(t));
}

// Build an index from [{ id, text }].
function buildIndex(chunks) {
    const docs = [];
    const termFreqs = [];
    const docLen = [];
    const df = new Map();
    let totalLen = 0;

    for (const c of chunks) {
        const tokens = tokenize(c.text);
        const tf = new Map();
        for (const t of tokens) tf.set(t, (tf.get(t) || 0) + 1);
        for (const t of tf.keys()) df.set(t, (df.get(t) || 0) + 1);

        docs.push({ id: c.id });
        termFreqs.push(tf);
        docLen.push(tokens.length);
        totalLen += tokens.length;
    }

    const N = docs.length;
    return { docs, termFreqs, docLen, df, N, avgdl: N ? totalLen / N : 0 };
}

// Return [{ id, score, matched }] for the top-K matches, where `matched` is how
// many distinct query terms the document contains (lets callers drop docs that
// only share a single incidental word with the query).
function search(index, query, topK) {
    const qTokens = tokenize(query);
    if (qTokens.length === 0 || index.N === 0) return [];

    const scores = new Array(index.N).fill(0);
    const matched = new Array(index.N).fill(0);
    // Unique query terms (repeats don't add signal in this scoring).
    for (const t of new Set(qTokens)) {
        const n = index.df.get(t);
        if (!n) continue;
        const idf = Math.log(1 + (index.N - n + 0.5) / (n + 0.5));
        for (let i = 0; i < index.N; i++) {
            const f = index.termFreqs[i].get(t);
            if (!f) continue;
            const denom = f + K1 * (1 - B + B * (index.docLen[i] / (index.avgdl || 1)));
            scores[i] += idf * ((f * (K1 + 1)) / denom);
            matched[i] += 1;
        }
    }

    const ranked = [];
    for (let i = 0; i < index.N; i++) {
        if (scores[i] > 0) ranked.push({ id: index.docs[i].id, score: scores[i], matched: matched[i] });
    }
    ranked.sort((a, b) => b.score - a.score);
    return ranked.slice(0, topK);
}

module.exports = { buildIndex, search, tokenize };
