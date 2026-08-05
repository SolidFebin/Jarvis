// IPC surface for the AI subsystem: session lifecycle, audio/image/text input,
// and conversation queries. Wires renderer requests to the ai/ modules.

const { ipcMain } = require('electron');
const { state } = require('../ai/state');
const { initializeGeminiSession } = require('../ai/liveSession');
const { generateAnswerFromQuestion, requestAnswer } = require('../ai/answerGenerator');
const { sendImageToGeminiHttp } = require('../ai/visionAnalyzer');
const { startMacOSAudioCapture, stopMacOSAudioCapture } = require('../ai/macAudioCapture');
const { getCurrentSessionData, initializeNewSession } = require('../ai/conversation');
const { feedSystemAudio, clearPendingAudio } = require('../ai/transcription');
const { getFastSystemPrompt } = require('../utils/prompts');
const { sendToRenderer } = require('../ai/bridge');

function setupGeminiIpcHandlers(geminiSessionRef) {
    // Store the geminiSessionRef globally for reconnection access
    global.geminiSessionRef = geminiSessionRef;

    ipcMain.handle('initialize-gemini', async (event, apiKey, customPrompt, profile = 'interview', language = 'en-US') => {
        const session = await initializeGeminiSession(apiKey, customPrompt, profile, language);
        if (session) {
            geminiSessionRef.current = session;
            return true;
        }
        return false;
    });

    ipcMain.handle('send-audio-content', async (event, { data }) => {
        try {
            process.stdout.write('.');
            // Route to the active engine (cloud Gemini Live or local whisper).
            await feedSystemAudio(data, geminiSessionRef);
            return { success: true };
        } catch (error) {
            console.error('Error sending system audio:', error);
            return { success: false, error: error.message };
        }
    });

    // Microphone audio on a separate channel (only sent when mic transcription
    // is enabled and not in candidate-cue mode). Same routing.
    ipcMain.handle('send-mic-audio-content', async (event, { data }) => {
        try {
            process.stdout.write(',');
            await feedSystemAudio(data, geminiSessionRef);
            return { success: true };
        } catch (error) {
            console.error('Error sending mic audio:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('send-image-content', async (event, { data, prompt }) => {
        try {
            if (!data || typeof data !== 'string') {
                console.error('Invalid image data received');
                return { success: false, error: 'Invalid image data' };
            }

            const buffer = Buffer.from(data, 'base64');

            if (buffer.length < 1000) {
                console.error(`Image buffer too small: ${buffer.length} bytes`);
                return { success: false, error: 'Image buffer too small' };
            }

            process.stdout.write('!');

            // Use HTTP API instead of realtime session
            const result = await sendImageToGeminiHttp(data, prompt);
            return result;
        } catch (error) {
            console.error('Error sending image:', error);
            return { success: false, error: error.message };
        }
    });

    // The candidate started speaking (mic voice-onset detected in the renderer)
    // -> generate the answer from the accumulated interviewer transcript.
    ipcMain.on('candidate-voice-onset', () => {
        requestAnswer('candidate-cue');
    });

    // Manual "answer now" trigger (global hotkey or UI).
    ipcMain.handle('request-answer', async () => {
        try {
            requestAnswer('manual');
            return { success: true };
        } catch (error) {
            console.error('Error handling request-answer:', error);
            return { success: false, error: error.message };
        }
    });

    // Discard the accumulated interviewer transcript (e.g. small talk you don't
    // want answered) without generating anything.
    ipcMain.handle('clear-transcript', async () => {
        state.currentTranscription = '';
        sendToRenderer('transcription-update', '');
        return { success: true };
    });

    ipcMain.handle('send-text-message', async (event, text) => {
        if (!geminiSessionRef.current) return { success: false, error: 'No active Gemini session' };

        try {
            if (!text || typeof text !== 'string' || text.trim().length === 0) {
                return { success: false, error: 'Invalid text message' };
            }

            console.log('Sending text message:', text);
            const prompt =
                state.currentFastSystemPrompt ||
                getFastSystemPrompt(state.currentProfile || 'interview', state.currentCustomPrompt || '', true);
            state.lastAnsweredQuestion = text.trim();
            await generateAnswerFromQuestion(text.trim(), prompt);
            return { success: true };
        } catch (error) {
            console.error('Error sending text:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('start-macos-audio', async event => {
        if (process.platform !== 'darwin') {
            return {
                success: false,
                error: 'macOS audio capture only available on macOS',
            };
        }

        try {
            const success = await startMacOSAudioCapture(geminiSessionRef);
            return { success };
        } catch (error) {
            console.error('Error starting macOS audio capture:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('stop-macos-audio', async event => {
        try {
            stopMacOSAudioCapture();
            return { success: true };
        } catch (error) {
            console.error('Error stopping macOS audio capture:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('close-session', async event => {
        try {
            stopMacOSAudioCapture();
            clearPendingAudio();

            // Set flag to prevent reconnection attempts
            state.isUserClosing = true;
            state.sessionParams = null;

            // Cleanup session
            if (geminiSessionRef.current) {
                await geminiSessionRef.current.close();
                geminiSessionRef.current = null;
            }

            return { success: true };
        } catch (error) {
            console.error('Error closing session:', error);
            return { success: false, error: error.message };
        }
    });

    // Conversation history IPC handlers
    ipcMain.handle('get-current-session', async event => {
        try {
            return { success: true, data: getCurrentSessionData() };
        } catch (error) {
            console.error('Error getting current session:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('start-new-session', async event => {
        try {
            initializeNewSession();
            return { success: true, sessionId: state.currentSessionId };
        } catch (error) {
            console.error('Error starting new session:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('update-google-search-setting', async (event, enabled) => {
        try {
            console.log('Google Search setting updated to:', enabled);
            // The setting is persisted to file preferences by the renderer
            // (storage.updatePreference). This handler is just for confirmation;
            // getEnabledTools() reads the value fresh from storage on each session.
            return { success: true };
        } catch (error) {
            console.error('Error updating Google Search setting:', error);
            return { success: false, error: error.message };
        }
    });
}

module.exports = { setupGeminiIpcHandlers };
