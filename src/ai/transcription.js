// Routes interviewer system-audio PCM to the active transcription engine:
//   'cloud' -> the Gemini Live session (default)
//   'local' -> on-device whisper.cpp (localTranscriber)
// Both the macOS native helper and the renderer (Windows/Linux) audio paths
// feed audio through here, so the engine choice is honored everywhere.

const { getPreferences } = require('../storage');
const { AUDIO } = require('../config/models');
const localTranscriber = require('./localTranscriber');

function getMode() {
    return getPreferences().transcriptionMode === 'local' ? 'local' : 'cloud';
}

async function feedSystemAudio(base64Data, geminiSessionRef) {
    if (getMode() === 'local') {
        localTranscriber.feed(base64Data);
        return;
    }
    // Cloud: stream to the Gemini Live transcription session.
    if (!geminiSessionRef || !geminiSessionRef.current || !geminiSessionRef.current.sendRealtimeInput) return;
    try {
        await geminiSessionRef.current.sendRealtimeInput({
            audio: { data: base64Data, mimeType: AUDIO.mimeType },
        });
    } catch (error) {
        console.error('Error streaming audio to Gemini:', error);
    }
}

module.exports = { getMode, feedSystemAudio, localTranscriber };
