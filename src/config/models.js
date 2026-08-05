// Central configuration for Jarvis.
//
// Single source of truth for every model id, rate limit, timing constant, and
// audio/image parameter. Nothing AI- or capture-related should hardcode these
// values inline — import them from here so behavior is tunable in one place.
//
// CommonJS so it can be required from both the main process and the renderer
// (the renderer runs with nodeIntegration enabled).

// ============ MODELS ============

const MODELS = {
    // Free-tier native-audio Live model. Used ONLY to transcribe the other
    // speaker's audio in real time (it supports bidiGenerateContent). It does
    // not generate the answer the user reads.
    liveTranscription: 'gemini-2.5-flash-native-audio-preview-12-2025',

    // HTTP text models tried in order when generating the formatted answer.
    // Lite first for lower latency (less "thinking"); flash as fallback.
    answerCandidates: ['gemini-2.5-flash-lite', 'gemini-2.5-flash'],

    // Models referenced by the rate-limit accountant / vision path.
    flash: 'gemini-2.5-flash',
    flashLite: 'gemini-2.5-flash-lite',

    // OpenAI-compatible free-tier answer models (see PROVIDERS / ANSWER_CHAIN).
    groqPrimary: 'openai/gpt-oss-120b',
    groqLlama70b: 'llama-3.3-70b-versatile',
    groqLlama8b: 'llama-3.1-8b-instant',
    cerebrasPrimary: 'llama-3.3-70b',
};

// ============ ANSWER PROVIDERS (OpenAI-compatible) ============
// Free-tier providers used for answer generation alongside Gemini. Both speak
// the OpenAI chat-completions protocol (streaming SSE), so one client
// (src/ai/providers.js) serves them all. Keys live in credentials.json.
const PROVIDERS = {
    groq: {
        name: 'Groq',
        baseUrl: 'https://api.groq.com/openai/v1',
        keyCredential: 'groqApiKey',
    },
    cerebras: {
        name: 'Cerebras',
        baseUrl: 'https://api.cerebras.ai/v1',
        keyCredential: 'cerebrasApiKey',
    },
};

// The answer cascade, tried in order (legs without an API key are skipped, as
// are legs the usage accountant knows are exhausted). Gemini sits in the
// middle as `{ provider: 'gemini' }` — that leg runs the existing multi-key
// flash/flash-lite logic in answerGenerator.
//
// `lean: true` legs get a trimmed system prompt: Groq/Cerebras free tiers have
// small token-per-minute windows (8-12K) that the full resume+JD prompt
// (~8K tokens) would blow on every request. Gemini keeps the full prompt (its
// 250K TPM tolerates it, and its implicit caching rewards a stable prompt).
const ANSWER_CHAIN = [
    { provider: 'groq', model: MODELS.groqPrimary, lean: true, extraBody: { reasoning_effort: 'low' } },
    { provider: 'cerebras', model: MODELS.cerebrasPrimary, lean: true },
    { provider: 'gemini' },
    { provider: 'groq', model: MODELS.groqLlama70b, lean: true },
    { provider: 'groq', model: MODELS.groqLlama8b, lean: true },
];

// Max characters of the user's custom prompt (resume/JD/notes) included on
// lean legs. ~6K chars ≈ 1.5K tokens; the rest of that material is in the RAG
// store and gets retrieved per-question instead.
const LEAN_PROMPT_MAX_CHARS = 6000;

// ============ RATE LIMITS ============
// Best-effort free-tier ceilings per model: requests/min (rpm), tokens/min
// (tpm), and requests/day (rpd). These are NOT guaranteed by Google and change
// over time — they exist so the usage accountant (storage.js) can report
// remaining quota and route around an exhausted model. Adjust to match your
// tier; paid keys effectively ignore these.
// NOTE: free-tier RPD is commonly 20/day/model on current projects (the API
// reports the real number in 429 errors, which the accountant learns and
// persists per model — see storage.markDailyExhausted). These are conservative
// defaults so we stop proactively instead of hammering into a 429.
const LIMITS = {
    [MODELS.flash]: { rpm: 10, tpm: 250000, rpd: 20 },
    [MODELS.flashLite]: { rpm: 15, tpm: 250000, rpd: 20 },
    // Groq free tier (official docs, Aug 2026). Limits are per-org; tokens/day
    // is the binding constraint for our request sizes.
    [MODELS.groqPrimary]: { rpm: 30, tpm: 8000, rpd: 1000, tpd: 200000 },
    [MODELS.groqLlama70b]: { rpm: 30, tpm: 12000, rpd: 1000, tpd: 100000 },
    [MODELS.groqLlama8b]: { rpm: 30, tpm: 6000, rpd: 14400, tpd: 500000 },
    // Cerebras free tier: 1M tokens/day, 30 RPM, ~60K TPM, 8K context cap.
    [MODELS.cerebrasPrimary]: { rpm: 30, tpm: 60000, rpd: 14400, tpd: 1000000 },
};

// ============ TIMING (ms) ============
const TIMING = {
    // Fallback: if the candidate doesn't start speaking (no mic cue) and no
    // manual trigger, answer this long after the interviewer's last speech.
    // Long on purpose (interviewers pause mid-question); the candidate voice cue
    // or the manual hotkey normally fire first.
    silenceFallbackMs: 3000,
    // (legacy) kept for reference; no longer used for premature auto-fire.
    answerSilenceMs: 700,
    turnCompleteDelayMs: 150,
    // Live-session reconnection backoff and attempt cap.
    reconnectDelayMs: 2000,
    maxReconnectAttempts: 3,
    // Per-model retry attempts for transient HTTP errors.
    maxAttemptsPerModel: 3,
};

// ============ AUDIO ============
// Shared PCM format. Both macOS native helpers and the renderer-side capture
// paths produce/consume 16-bit little-endian PCM at this sample rate.
const AUDIO = {
    sampleRate: 24000,
    bytesPerSample: 2,
    // The macOS helpers emit interleaved stereo; renderer capture is mono.
    helperChannels: 2,
    chunkDurationSec: 0.1,
    // ScriptProcessor buffer size for renderer-side capture.
    bufferSize: 4096,
    mimeType: 'audio/pcm;rate=24000',
    // Voice Activity Detection: skip streaming clearly-silent audio to the
    // transcription model (saves a large share of free-tier input on the dead
    // air of a typical call). Tuned conservatively so speech is never clipped.
    vad: {
        enabled: true,
        // Int16 RMS energy below this counts as silence. Low on purpose — better
        // to send a little near-silence than to cut a quiet word.
        rmsThreshold: 500,
        // Keep streaming this long after energy drops, so trailing words aren't
        // cut and the model still sees the turn end.
        hangoverMs: 800,
        // Buffer this many pre-onset chunks (~100ms each) and flush them when
        // speech starts, so the first syllable isn't lost.
        prerollChunks: 3,
    },
};

// ============ LOCAL TRANSCRIPTION (Whisper) ============
// Used only when transcriptionMode === 'local'. Audio is segmented into
// utterances locally (VAD), resampled to 16 kHz, and transcribed by whisper.cpp
// via nodejs-whisper — no transcription API calls.
const TRANSCRIPTION = {
    localModel: 'base.en', // nodejs-whisper model name (balanced default)
    whisperSampleRate: 16000, // whisper.cpp expects 16 kHz mono
    utteranceSilenceMs: 700, // trailing silence that ends an utterance
    minUtteranceMs: 400, // ignore utterances shorter than this (noise)
    maxUtteranceMs: 25000, // force-flush very long utterances
};

// ============ IMAGE / SCREENSHOTS ============
const IMAGE = {
    // JPEG quality per named level.
    quality: {
        high: 0.9,
        medium: 0.7,
        low: 0.5,
    },
    defaultQuality: 'medium',
    // Longest-side pixel cap applied to screenshots before sending to the vision
    // model. Lower = cheaper/faster but can hurt reading dense code. 1280
    // balances cost vs legibility; drop toward 720 for max savings on simple
    // screens. Frames already smaller than this are sent untouched.
    maxDimension: 1280,
    // Skip re-sending a byte-identical frame captured within this window (ms),
    // so an accidental double-trigger doesn't burn vision quota twice.
    dedupeWindowMs: 2000,
};

module.exports = {
    MODELS,
    LIMITS,
    TIMING,
    AUDIO,
    IMAGE,
    TRANSCRIPTION,
    PROVIDERS,
    ANSWER_CHAIN,
    LEAN_PROMPT_MAX_CHARS,
};
