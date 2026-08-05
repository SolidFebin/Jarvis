// Transcript cleanup for interviewer ASR text, applied before the question is
// shown / answered. Four ordered stages, all local regex + map lookups (<1ms):
//
//   1. Junk strip      — ASR noise annotations, hallucinated phrases (local
//                        whisper only), repeated punctuation.
//   2. Disfluencies    — conservative filler removal (um/uh/...), stutter
//                        fragments ("w- wh- what"), adjacent word repeats.
//   3. Domain respell  — snap out-of-vocabulary words to near-identical terms
//                        from the user's OWN corpus (RAG chunks + custom
//                        prompt). This is what fixes "kubernetis"→"kubernetes":
//                        it repairs both the answer prompt AND BM25 retrieval,
//                        which is purely lexical. Deliberately conservative:
//                        misrecognized content words hurt; wrong "fixes" hurt
//                        more.
//   4. Normalize       — acronym casing from the corpus (aws→AWS), consecutive
//                        duplicate-sentence dedup, whitespace.
//
// No external dependencies, no API calls, no English dictionary: generic
// autocorrect would "fix" jargon into common words. The only correction source
// is vocabulary the user has actually loaded into Jarvis.

const store = require('../rag/store');
const { getPreferences } = require('../storage');

// ---------------------------------------------------------------------------
// Vocabulary cache (rebuilt when the knowledge store version or the custom
// prompt changes). Maps lowercase term -> { freq, canonical } where canonical
// is the most frequent surface form seen in the sources.
// ---------------------------------------------------------------------------

let vocabCache = null; // Map<lower, {freq, canonical}>
let vocabByFirstChar = null; // Map<char, string[]> for candidate narrowing
let vocabStoreVersion = -1;
let vocabPromptRef = null;

// Per-word respell results. The respell stage is the expensive one (bounded
// Levenshtein against every same-initial vocab term) and it runs over the WHOLE
// accumulated transcript on every transcription frame — so without memoization
// a long manual-mode session re-does the same work quadratically. Cleared
// whenever the vocabulary is rebuilt.
let respellMemo = new Map();

// Last full clean, keyed by input+options: consecutive frames often arrive with
// identical text (e.g. a turnComplete after the final word).
let lastClean = { key: null, value: '' };

// Words we must never respell: high-frequency English words where an
// edit-distance-1 neighbor in the corpus is usually a DIFFERENT real word
// ("know"→"now", "form"→"from"), plus everything short enough to be ambiguous.
const COMMON_WORDS = new Set(
    (
        'a an and are as at be been but by can could did do does for from had has have he her his how i if in into is it its ' +
        'me my no not of on or our out should so than that the their them then there these they this those to up us was we ' +
        'were what when where which who why will with would you your yours yourself about after again all also always am any ' +
        'ask asked back because before being below between big both came come day did down each even every few find first ' +
        'get give go going good got great here him himself home just keep kind know knew last left let like little long look ' +
        'made make many may men more most much must name need never new next now off old once one only other over own part ' +
        'people place put right said same say see she some still such take tell than thing think three time too two under ' +
        'until upon use used very want way well went were while work world year years yes yet lets want wants role roll ' +
        'team teams question questions answer answers talk speak start started stop really thanks thank please sure okay'
    ).split(/\s+/)
);

function tokenizeSurface(text) {
    return String(text || '').match(/[A-Za-z0-9][A-Za-z0-9'-]*/g) || [];
}

function buildVocab() {
    let version = -1;
    try {
        version = store.getVersion();
    } catch (e) {
        // Store unavailable — build from the prompt alone.
    }
    // Cheap guard first: only touch preferences when the corpus version moved
    // or we have no vocabulary yet.
    if (vocabCache && vocabStoreVersion === version && vocabPromptRef === (getPreferences().customPrompt || '')) return;

    const customPrompt = getPreferences().customPrompt || '';

    const counts = new Map(); // lower -> Map<surface, count>
    const addText = text => {
        for (const surface of tokenizeSurface(text)) {
            if (surface.length < 2) continue;
            const lower = surface.toLowerCase();
            let forms = counts.get(lower);
            if (!forms) counts.set(lower, (forms = new Map()));
            forms.set(surface, (forms.get(surface) || 0) + 1);
        }
    };

    try {
        for (const chunk of store.getEnabledChunks()) addText(chunk.text);
    } catch (e) {
        // No knowledge store yet — the custom prompt still provides vocab.
    }
    addText(customPrompt);

    vocabCache = new Map();
    vocabByFirstChar = new Map();
    for (const [lower, forms] of counts) {
        let canonical = lower;
        let best = 0;
        let freq = 0;
        for (const [surface, n] of forms) {
            freq += n;
            if (n > best) {
                best = n;
                canonical = surface;
            }
        }
        // Share of occurrences using the canonical form — casing is only
        // trusted when the corpus is consistent about it ("AWS" everywhere),
        // not when it's split ("join our team" vs SQL "JOIN").
        vocabCache.set(lower, { freq, canonical, dominance: best / freq });
        const c = lower[0];
        let bucket = vocabByFirstChar.get(c);
        if (!bucket) vocabByFirstChar.set(c, (bucket = []));
        bucket.push(lower);
    }

    vocabStoreVersion = version;
    vocabPromptRef = customPrompt;
    respellMemo = new Map(); // corrections are vocabulary-dependent
    lastClean = { key: null, value: '' };
    console.log(`Transcript cleaner vocab built: ${vocabCache.size} terms`);
}

// Banded Levenshtein with early exit; returns Infinity when > maxDist.
function editDistance(a, b, maxDist) {
    if (Math.abs(a.length - b.length) > maxDist) return Infinity;
    let prev = new Array(b.length + 1);
    let curr = new Array(b.length + 1);
    for (let j = 0; j <= b.length; j++) prev[j] = j;
    for (let i = 1; i <= a.length; i++) {
        curr[0] = i;
        let rowMin = i;
        for (let j = 1; j <= b.length; j++) {
            const cost = a[i - 1] === b[j - 1] ? 0 : 1;
            curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
            if (curr[j] < rowMin) rowMin = curr[j];
        }
        if (rowMin > maxDist) return Infinity;
        [prev, curr] = [curr, prev];
    }
    return prev[b.length] <= maxDist ? prev[b.length] : Infinity;
}

// ---------------------------------------------------------------------------
// Stage 1 — junk strip
// ---------------------------------------------------------------------------

// Whisper's best-documented hallucinations on non-speech audio. Only dropped
// when they form an ENTIRE sentence/segment (embedded matches are legitimate
// English), and only in local whisper mode — Gemini Live doesn't produce them.
const HALLUCINATED_SEGMENTS = [
    'thank you',
    'thank you very much',
    'thanks for watching',
    'thank you for watching',
    'please subscribe',
    'subscribe to my channel',
    'see you in the next video',
    'see you next time',
    'bye bye',
];

function stripJunk(text, engine) {
    let t = text;

    // Square/angle-bracket annotations are never real speech ([MUSIC], <noise>).
    t = t.replace(/\[[^\]]{0,60}\]/g, ' ');
    t = t.replace(/<[^>]{0,60}>/g, ' ');
    // Parentheses only when the content is a known noise annotation.
    t = t.replace(/\([^)]*(?:laugh|applause|music|noise|cough|inaudible|crosstalk|silence|sigh)[^)]*\)/gi, ' ');
    t = t.replace(/♪+/g, ' ');
    // Collapse repeated punctuation ("??", "..", ",,").
    t = t.replace(/([.,!?])\1+/g, '$1');

    if (engine === 'local') {
        const sentences = splitSentences(t);
        const kept = sentences.filter(s => {
            const norm = s.toLowerCase().replace(/[^a-z ]/g, '').replace(/\s+/g, ' ').trim();
            return !HALLUCINATED_SEGMENTS.includes(norm);
        });
        t = kept.join(' ');
    }

    return t;
}

// ---------------------------------------------------------------------------
// Stage 2 — disfluencies (conservative on purpose)
// ---------------------------------------------------------------------------

// Lowercase-only + sentence-initial capitalized variants, so real acronyms
// like "HMM" (hidden Markov model) survive. Ambiguous fillers ("like", "so",
// "well", "right", "you know") are deliberately NOT removed — in technical
// questions they carry meaning ("RIGHT join", "do you know SQL").
const FILLER_RE = /(?:\b|^)(?:[Mm]m-hmm|[Uu]hm+|[Uu]m+|[Uu]h+|[Ee]rm+|[Hh]m+|[Mm]hm|mm+|[Aa]h+)\b[,.]?\s*/g;

function stripDisfluencies(text) {
    let t = text;

    // Fillers.
    t = t.replace(FILLER_RE, ' ');
    // Dangling stutter fragments: "w- wh- what" -> "what".
    t = t.replace(/\b[A-Za-z]{1,3}-(?=\s)/g, ' ');
    // Adjacent repeats of 1-3 word groups: "can you can you" -> "can you",
    // including across a stutter comma ("organize, organize").
    // Applied twice so nested repeats collapse fully.
    const repeatRe = /\b([A-Za-z0-9'-]+(?:\s+[A-Za-z0-9'-]+){0,2})(?:[,;]?\s+\1\b)+/gi;
    t = t.replace(repeatRe, '$1');
    t = t.replace(repeatRe, '$1');

    return t;
}

// ---------------------------------------------------------------------------
// Stage 3 — domain-aware respell
// ---------------------------------------------------------------------------

function respellWord(lower) {
    if (respellMemo.has(lower)) return respellMemo.get(lower);
    const result = computeRespell(lower);
    respellMemo.set(lower, result);
    return result;
}

function computeRespell(lower) {
    // Distance budget scales with length; short words are too ambiguous.
    let maxDist;
    if (lower.length >= 8) maxDist = 2;
    else if (lower.length >= 5) maxDist = 1;
    else return null;

    // ASR errors almost always preserve the first letter — using it to narrow
    // candidates is both a speedup and a precision guard.
    const bucket = vocabByFirstChar.get(lower[0]);
    if (!bucket) return null;

    let best = null;
    let bestDist = maxDist + 1;
    let bestFreq = 0;
    for (const term of bucket) {
        if (COMMON_WORDS.has(term)) continue; // never "correct" into a common word
        const d = editDistance(lower, term, maxDist);
        if (d === Infinity || d === 0) continue;
        const freq = vocabCache.get(term).freq;
        if (d < bestDist || (d === bestDist && freq > bestFreq)) {
            best = term;
            bestDist = d;
            bestFreq = freq;
        }
    }
    return best;
}

// Respell out-of-vocabulary words against the corpus vocabulary. When
// `final` is false (live display), the last word is left untouched — it is
// usually still being spoken and would respell wrongly mid-stream.
function respellText(text, { final = true, log = false } = {}) {
    buildVocab();
    if (!vocabCache || vocabCache.size === 0) return text;

    const trailingBoundary = /[\s.,!?]$/.test(text);
    const corrections = [];
    let lastWordEnd = -1;
    if (!final && !trailingBoundary) {
        // Index where the (possibly partial) last word starts.
        const m = text.match(/[A-Za-z0-9'-]+$/);
        lastWordEnd = m ? text.length - m[0].length : -1;
    }

    const out = text.replace(/[A-Za-z][A-Za-z'-]*/g, (word, offset) => {
        if (lastWordEnd >= 0 && offset >= lastWordEnd) return word; // in-flight word
        const lower = word.toLowerCase();
        if (word.length < 5) return word;
        if (/\d/.test(word)) return word;
        if (COMMON_WORDS.has(lower)) return word;
        if (vocabCache.has(lower)) return word; // already a known term
        const fixed = respellWord(lower);
        if (!fixed) return word;
        corrections.push(`${word}→${fixed}`);
        const canonical = vocabCache.get(fixed).canonical;
        // Preserve simple sentence-initial capitalization for plain words.
        if (canonical === fixed && /^[A-Z]/.test(word)) {
            return fixed[0].toUpperCase() + fixed.slice(1);
        }
        return canonical;
    });

    if (log && corrections.length > 0) {
        console.log(`Transcript respell: ${corrections.join(', ')}`);
    }
    return out;
}

// ---------------------------------------------------------------------------
// Stage 4 — normalize
// ---------------------------------------------------------------------------

function splitSentences(text) {
    return String(text || '')
        .split(/(?<=[.!?])\s+/)
        .filter(s => s.trim().length > 0);
}

function isAcronymLike(surface) {
    // AWS, S3, SQL, DynamoDB, API — all-caps, or internal caps/digits.
    return surface !== surface.toLowerCase() && (surface === surface.toUpperCase() || /[A-Z0-9].*[A-Z0-9]/.test(surface.slice(1)));
}

function normalize(text) {
    buildVocab();
    let t = text;

    // Acronym casing from the corpus: "aws" -> "AWS" (never plain title-casing).
    // Requires the corpus to use that casing consistently (dominance) so a word
    // that is sometimes ordinary English ("join") is left alone.
    if (vocabCache && vocabCache.size > 0) {
        t = t.replace(/\b[a-z][a-z0-9]{1,14}\b/g, word => {
            const entry = vocabCache.get(word);
            if (!entry || !isAcronymLike(entry.canonical)) return word;
            return entry.freq >= 2 && entry.dominance >= 0.7 ? entry.canonical : word;
        });
    }

    // Drop consecutive duplicate sentences (Live re-emits partials sometimes).
    const sentences = splitSentences(t);
    const kept = [];
    for (const s of sentences) {
        const norm = s.toLowerCase().replace(/\s+/g, ' ').trim();
        const prevNorm = kept.length > 0 ? kept[kept.length - 1].toLowerCase().replace(/\s+/g, ' ').trim() : null;
        if (norm !== prevNorm) kept.push(s);
    }
    t = kept.length > 0 ? kept.join(' ') : t;

    // Whitespace: collapse runs, no space before punctuation.
    t = t.replace(/\s+([.,!?;:])/g, '$1').replace(/\s+/g, ' ').trim();
    return t;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

// opts.engine: 'cloud' | 'local' (hallucination filtering is local-only)
// opts.final:  true at answer time (full respell + logging); false for the
//              live transcript bar (skips the in-flight last word).
function cleanTranscript(text, opts = {}) {
    const engine = opts.engine === 'local' ? 'local' : 'cloud';
    const final = opts.final !== false;

    let t = String(text || '');
    if (!t.trim()) return '';

    const key = `${engine}|${final}|${t}`;
    if (lastClean.key === key) return lastClean.value;

    try {
        t = stripJunk(t, engine);
        t = stripDisfluencies(t);
        t = respellText(t, { final, log: final });
        t = normalize(t);
    } catch (e) {
        // Cleaning must never break answering — fall back to the raw text.
        console.error('Transcript cleaning failed (using raw text):', e.message);
        return String(text || '').trim();
    }

    lastClean = { key, value: t };
    return t;
}

module.exports = { cleanTranscript };
