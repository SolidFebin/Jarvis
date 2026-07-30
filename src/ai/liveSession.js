// The Gemini Live session used purely as a real-time transcriber for the other
// speaker's audio, plus session setup, tool selection, and reconnection. The
// formatted answer is produced separately by answerGenerator.

const { GoogleGenAI, Modality } = require('@google/genai');
const { state } = require('./state');
const { sendToRenderer } = require('./bridge');
const { formatSpeakerResults, initializeNewSession } = require('./conversation');
const { armFallbackTimer } = require('./answerGenerator');
const localTranscriber = require('./localTranscriber');
const { getSystemPrompt, getFastSystemPrompt } = require('../utils/prompts');
const { getPreferences } = require('../storage');
const { MODELS, TIMING } = require('../config/models');

const MAX_RECONNECT_ATTEMPTS = TIMING.maxReconnectAttempts;
const RECONNECT_DELAY = TIMING.reconnectDelayMs;

function getEnabledTools() {
    const tools = [];

    // Read straight from the file-based preference store (single source of
    // truth). Previously this reached into renderer localStorage via
    // executeJavaScript, but nothing ever wrote that key — so the main process
    // silently ignored the user's toggle and always enabled search.
    const googleSearchEnabled = getPreferences().googleSearchEnabled;
    console.log('Google Search enabled:', googleSearchEnabled);

    if (googleSearchEnabled) {
        tools.push({ googleSearch: {} });
        console.log('Added Google Search tool');
    } else {
        console.log('Google Search tool disabled');
    }

    return tools;
}

async function initializeGeminiSession(apiKey, customPrompt = '', profile = 'interview', language = 'en-US', isReconnect = false) {
    if (state.isInitializingSession) {
        console.log('Session initialization already in progress');
        return false;
    }

    state.isInitializingSession = true;
    if (!isReconnect) {
        sendToRenderer('session-initializing', true);
    }

    // Store params for reconnection
    if (!isReconnect) {
        state.sessionParams = { apiKey, customPrompt, profile, language };
        state.reconnectAttempts = 0;
    }

    const client = new GoogleGenAI({
        vertexai: false,
        apiKey: apiKey,
        // The native-audio Live model is used ONLY to transcribe the
        // interviewer's speech (it's the free-tier model that supports
        // bidiGenerateContent). The actual formatted answer is generated
        // separately via the HTTP text model (see answerGenerator).
        // It is served on v1beta.
        httpOptions: { apiVersion: 'v1beta' },
    });

    // Get enabled tools first to determine Google Search status
    const enabledTools = getEnabledTools();
    const googleSearchEnabled = enabledTools.some(tool => tool.googleSearch);

    const systemPrompt = getSystemPrompt(profile, customPrompt, googleSearchEnabled);
    state.currentSystemPrompt = systemPrompt;
    state.currentFastSystemPrompt = getFastSystemPrompt(profile, customPrompt, googleSearchEnabled);
    state.lastAnsweredQuestion = '';
    console.log('--- SYSTEM PROMPT START ---');
    console.log(systemPrompt);
    console.log('--- SYSTEM PROMPT END ---');

    // Initialize new conversation session only on first connect
    if (!isReconnect) {
        initializeNewSession(profile, customPrompt);
    }

    // LOCAL transcription mode: skip the Gemini Live connection entirely.
    // System audio is routed to whisper.cpp (see transcription router); answers
    // still come from the HTTP model. Return a lightweight session sentinel so
    // the rest of the app (capture start, close) works unchanged.
    if (getPreferences().transcriptionMode === 'local') {
        localTranscriber.start();
        state.isInitializingSession = false;
        if (!isReconnect) sendToRenderer('session-initializing', false);
        sendToRenderer('update-status', 'Listening (local transcription)…');
        console.log('Local transcription mode — Gemini Live session NOT started.');
        return {
            localMode: true,
            close: async () => {
                localTranscriber.stop();
            },
        };
    }

    try {
        const session = await client.live.connect({
            // Free-tier native-audio model: used ONLY as a real-time speech
            // transcriber for the interviewer's audio. It does NOT generate
            // the answer — that is done by generateAnswerFromQuestion() via
            // the HTTP text model (gemini-2.5-flash) so the system prompt's
            // formatting (bullets, code blocks, bold, STAR) is preserved.
            model: MODELS.liveTranscription,
            callbacks: {
                onopen: function () {
                    sendToRenderer('update-status', 'Listening...');
                },
                onmessage: function (message) {
                    // The native-audio model also emits its own spoken-answer
                    // turn (modelTurn), which we discard — only its transcription
                    // is used. Don't log every frame; it floods the terminal.
                    // Set DEBUG_LIVE=1 to see raw messages.
                    if (process.env.DEBUG_LIVE) console.log('----------------', message);

                    // Accumulate what the interviewer said. We do NOT answer on
                    // short pauses anymore; instead we (re)arm a long fallback
                    // timer. The candidate's voice cue or the manual hotkey
                    // normally fire the answer first (see answerGenerator).
                    if (message.serverContent?.inputTranscription?.results) {
                        state.currentTranscription += formatSpeakerResults(message.serverContent.inputTranscription.results);
                        armFallbackTimer();
                    } else if (message.serverContent?.inputTranscription?.text) {
                        const text = message.serverContent.inputTranscription.text;
                        if (text.trim() !== '') {
                            state.currentTranscription += text;
                            armFallbackTimer();
                        }
                    }

                    // turnComplete = interviewer paused. Just (re)arm the fallback
                    // window from this point; don't fire immediately (their pauses
                    // are often mid-question).
                    if (message.serverContent?.turnComplete) {
                        armFallbackTimer();
                        if (!state.isGeneratingAnswer) {
                            sendToRenderer('update-status', 'Listening...');
                        }
                    }
                },
                onerror: function (e) {
                    console.log('Session error:', e.message);
                    sendToRenderer('update-status', 'Error: ' + e.message);
                },
                onclose: function (e) {
                    console.log('Session closed:', e.reason);

                    // Don't reconnect if user intentionally closed
                    if (state.isUserClosing) {
                        state.isUserClosing = false;
                        sendToRenderer('update-status', 'Session closed');
                        return;
                    }

                    // Attempt reconnection
                    if (state.sessionParams && state.reconnectAttempts < MAX_RECONNECT_ATTEMPTS) {
                        attemptReconnect();
                    } else {
                        sendToRenderer('update-status', 'Session closed');
                    }
                },
            },
            config: {
                // AUDIO modality: the Live session is a transcriber only — we
                // ignore any audio output. Answers come from the HTTP text model.
                responseModalities: [Modality.AUDIO],
                // Plain transcription (no diarization) — faster turn detection
                inputAudioTranscription: {},
                contextWindowCompression: { slidingWindow: {} },
                speechConfig: { languageCode: language },
                // Minimal instruction: this session only transcribes speech.
                systemInstruction: {
                    parts: [
                        {
                            text: 'You are a speech transcription service. Transcribe all incoming audio accurately. Do not respond verbally.',
                        },
                    ],
                },
            },
        });

        state.isInitializingSession = false;
        if (!isReconnect) {
            sendToRenderer('session-initializing', false);
        }
        return session;
    } catch (error) {
        console.error('Failed to initialize Gemini session:', error);
        state.isInitializingSession = false;
        if (!isReconnect) {
            sendToRenderer('session-initializing', false);
        }
        return null;
    }
}

async function attemptReconnect() {
    state.reconnectAttempts++;
    console.log(`Reconnection attempt ${state.reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS}`);

    // Clear stale buffers
    state.messageBuffer = '';
    state.currentTranscription = '';
    state.lastAnsweredQuestion = '';
    if (state.answerSilenceTimer) {
        clearTimeout(state.answerSilenceTimer);
        state.answerSilenceTimer = null;
    }

    sendToRenderer('update-status', `Reconnecting... (${state.reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS})`);

    // Wait before attempting
    await new Promise(resolve => setTimeout(resolve, RECONNECT_DELAY));

    try {
        const session = await initializeGeminiSession(
            state.sessionParams.apiKey,
            state.sessionParams.customPrompt,
            state.sessionParams.profile,
            state.sessionParams.language,
            true // isReconnect
        );

        if (session && global.geminiSessionRef) {
            global.geminiSessionRef.current = session;

            // Conversation context is carried by conversationHistory and
            // included in each HTTP answer request — no Live-session restore.

            // Don't reset reconnectAttempts here - let it reset on next fresh session
            sendToRenderer('update-status', 'Reconnected! Listening...');
            console.log('Session reconnected successfully');
            return true;
        }
    } catch (error) {
        console.error(`Reconnection attempt ${state.reconnectAttempts} failed:`, error);
    }

    // If we still have attempts left, try again
    if (state.reconnectAttempts < MAX_RECONNECT_ATTEMPTS) {
        return attemptReconnect();
    }

    // Max attempts reached - notify frontend
    console.log('Max reconnection attempts reached');
    sendToRenderer('reconnect-failed', {
        message: 'Tried 3 times to reconnect. Must be upstream/network issues. Try restarting or download updated app from site.',
    });
    state.sessionParams = null;
    return false;
}

module.exports = {
    getEnabledTools,
    initializeGeminiSession,
    attemptReconnect,
};
