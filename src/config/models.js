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
};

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
};
