// Routes interviewer system-audio PCM to the active transcription engine:
//   'cloud' -> the Gemini Live session (default)
//   'local' -> on-device whisper.cpp (localTranscriber)
// Both the macOS native helper and the renderer (Windows/Linux) audio paths
// feed audio through here, so the engine choice is honored everywhere.
//
// Cloud mode must not lose audio while the Live session is down — Google
// rotates live connections (~every 10 min, after a GoAway), and reconnecting
// takes a few seconds. Chunks arriving in that window are queued (bounded) and
// flushed in order once the session is back, so a question spoken across a
// session rotation still transcribes completely.

const { getPreferences } = require('../storage');
const { AUDIO } = require('../config/models');
const localTranscriber = require('./localTranscriber');

// ~2 minutes of 100ms chunks — far more than a reconnect (2s backoff + connect)
// ever needs, small enough to be harmless if reconnection fails outright.
const MAX_PENDING_CHUNKS = 1200;

const pending = [];
let sendChain = Promise.resolve(); // serializes sends so chunks never reorder
let wasBuffering = false;

function getMode() {
    return getPreferences().transcriptionMode === 'local' ? 'local' : 'cloud';
}

function enqueuePending(base64Data) {
    pending.push(base64Data);
    if (pending.length > MAX_PENDING_CHUNKS) pending.shift(); // drop oldest
    if (!wasBuffering) {
        wasBuffering = true;
        console.log('Live session unavailable — buffering system audio until it returns');
    }
}

// Drop any queued audio. Called on fresh (user-initiated) session starts and
// on close, so a stale backlog from a previous call never flushes into a new one.
function clearPendingAudio() {
    pending.length = 0;
    wasBuffering = false;
}

async function sendChunk(session, base64Data) {
    await session.sendRealtimeInput({
        audio: { data: base64Data, mimeType: AUDIO.mimeType },
    });
}

async function pump(geminiSessionRef, base64Data) {
    const session = geminiSessionRef && geminiSessionRef.current;
    if (!session || !session.sendRealtimeInput) {
        enqueuePending(base64Data);
        return;
    }

    // Flush the backlog first so the transcript keeps chronological order.
    while (pending.length > 0) {
        try {
            await sendChunk(session, pending[0]);
            pending.shift();
        } catch (error) {
            // Session died mid-flush — keep the backlog and queue the new chunk.
            enqueuePending(base64Data);
            return;
        }
    }

    if (wasBuffering) {
        wasBuffering = false;
        console.log('Live session back — buffered audio flushed');
    }

    try {
        await sendChunk(session, base64Data);
    } catch (error) {
        enqueuePending(base64Data);
    }
}

async function feedSystemAudio(base64Data, geminiSessionRef) {
    if (getMode() === 'local') {
        localTranscriber.feed(base64Data);
        return;
    }
    // Chain sends: chunks arrive every ~100ms and sendRealtimeInput is async,
    // so without serialization a slow send would let later chunks overtake it.
    sendChain = sendChain.then(() => pump(geminiSessionRef, base64Data)).catch(() => {});
    return sendChain;
}

module.exports = { getMode, feedSystemAudio, clearPendingAudio, localTranscriber };
