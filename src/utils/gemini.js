const { GoogleGenAI, Modality } = require('@google/genai');
const { BrowserWindow, ipcMain } = require('electron');
const { spawn } = require('child_process');
const { saveDebugAudio } = require('../audioUtils');
const { getSystemPrompt, getFastSystemPrompt } = require('./prompts');
const { getAvailableModel, incrementLimitCount, getApiKey, getApiKeysInOrder } = require('../storage');

// Conversation tracking variables
let currentSessionId = null;
let currentTranscription = '';
let conversationHistory = [];
let screenAnalysisHistory = [];
let currentProfile = null;
let currentCustomPrompt = null;
let isInitializingSession = false;
let currentSystemPrompt = '';
let currentFastSystemPrompt = '';
let isGeneratingAnswer = false;
let turnCompleteTimer = null;
let answerSilenceTimer = null;
let lastAnsweredQuestion = '';
let httpAiClient = null;
let httpAiApiKey = null;

const ANSWER_SILENCE_MS = 700;
const TURN_COMPLETE_DELAY_MS = 150;

function getHttpAiClient(apiKey) {
    if (!httpAiClient || httpAiApiKey !== apiKey) {
        httpAiClient = new GoogleGenAI({ apiKey });
        httpAiApiKey = apiKey;
    }
    return httpAiClient;
}

function scheduleAnswerIfReady(systemPrompt) {
    if (answerSilenceTimer) clearTimeout(answerSilenceTimer);
    answerSilenceTimer = setTimeout(() => {
        answerSilenceTimer = null;
        triggerAnswerFromTranscript(systemPrompt);
    }, ANSWER_SILENCE_MS);
}

function triggerAnswerFromTranscript(systemPrompt) {
    const question = currentTranscription.trim();
    if (!question || isGeneratingAnswer) return;
    if (question === lastAnsweredQuestion) return;
    if (question.length < 12) return;

    lastAnsweredQuestion = question;
    currentTranscription = '';

    sendToRenderer('update-status', 'Thinking...');
    const fastPrompt = currentFastSystemPrompt || getFastSystemPrompt(currentProfile || 'interview', currentCustomPrompt || '', true);
    generateAnswerFromQuestion(question, fastPrompt).catch(err => {
        console.error('Error generating answer:', err);
        sendToRenderer('update-status', 'Error generating answer');
    });
}

function formatSpeakerResults(results) {
    let text = '';
    for (const result of results) {
        if (result.transcript && result.speakerId) {
            const speakerLabel = result.speakerId === 1 ? 'Interviewer' : 'Candidate';
            text += `[${speakerLabel}]: ${result.transcript}\n`;
        }
    }
    return text;
}

module.exports.formatSpeakerResults = formatSpeakerResults;

// Audio capture variables
let systemAudioProc = null;
let messageBuffer = '';

// Reconnection variables
let isUserClosing = false;
let sessionParams = null;
let reconnectAttempts = 0;
const MAX_RECONNECT_ATTEMPTS = 3;
const RECONNECT_DELAY = 2000;

function sendToRenderer(channel, data) {
    const windows = BrowserWindow.getAllWindows();
    if (windows.length > 0) {
        windows[0].webContents.send(channel, data);
    }
}

// Build context message for session restoration
function buildContextMessage() {
    const lastTurns = conversationHistory.slice(-20);
    const validTurns = lastTurns.filter(turn => turn.transcription?.trim() && turn.ai_response?.trim());

    if (validTurns.length === 0) return null;

    const contextLines = validTurns.map(turn => `[Interviewer]: ${turn.transcription.trim()}\n[Your answer]: ${turn.ai_response.trim()}`);

    return `Session reconnected. Here's the conversation so far:\n\n${contextLines.join('\n\n')}\n\nContinue from here.`;
}

// Conversation management functions
function initializeNewSession(profile = null, customPrompt = null) {
    currentSessionId = Date.now().toString();
    currentTranscription = '';
    conversationHistory = [];
    screenAnalysisHistory = [];
    currentProfile = profile;
    currentCustomPrompt = customPrompt;
    console.log('New conversation session started:', currentSessionId, 'profile:', profile);

    // Save initial session with profile context
    if (profile) {
        sendToRenderer('save-session-context', {
            sessionId: currentSessionId,
            profile: profile,
            customPrompt: customPrompt || '',
        });
    }
}

function saveConversationTurn(transcription, aiResponse) {
    if (!currentSessionId) {
        initializeNewSession();
    }

    const conversationTurn = {
        timestamp: Date.now(),
        transcription: transcription.trim(),
        ai_response: aiResponse.trim(),
    };

    conversationHistory.push(conversationTurn);
    console.log('Saved conversation turn:', conversationTurn);

    // Send to renderer to save in IndexedDB
    sendToRenderer('save-conversation-turn', {
        sessionId: currentSessionId,
        turn: conversationTurn,
        fullHistory: conversationHistory,
    });
}

function saveScreenAnalysis(prompt, response, model) {
    if (!currentSessionId) {
        initializeNewSession();
    }

    const analysisEntry = {
        timestamp: Date.now(),
        prompt: prompt,
        response: response.trim(),
        model: model,
    };

    screenAnalysisHistory.push(analysisEntry);
    console.log('Saved screen analysis:', analysisEntry);

    // Send to renderer to save
    sendToRenderer('save-screen-analysis', {
        sessionId: currentSessionId,
        analysis: analysisEntry,
        fullHistory: screenAnalysisHistory,
        profile: currentProfile,
        customPrompt: currentCustomPrompt,
    });
}

function getCurrentSessionData() {
    return {
        sessionId: currentSessionId,
        history: conversationHistory,
    };
}

async function getEnabledTools() {
    const tools = [];

    // Check if Google Search is enabled (default: true)
    const googleSearchEnabled = await getStoredSetting('googleSearchEnabled', 'true');
    console.log('Google Search enabled:', googleSearchEnabled);

    if (googleSearchEnabled === 'true') {
        tools.push({ googleSearch: {} });
        console.log('Added Google Search tool');
    } else {
        console.log('Google Search tool disabled');
    }

    return tools;
}

async function getStoredSetting(key, defaultValue) {
    try {
        const windows = BrowserWindow.getAllWindows();
        if (windows.length > 0) {
            // Wait a bit for the renderer to be ready
            await new Promise(resolve => setTimeout(resolve, 100));

            // Try to get setting from renderer process localStorage
            const value = await windows[0].webContents.executeJavaScript(`
                (function() {
                    try {
                        if (typeof localStorage === 'undefined') {
                            console.log('localStorage not available yet for ${key}');
                            return '${defaultValue}';
                        }
                        const stored = localStorage.getItem('${key}');
                        console.log('Retrieved setting ${key}:', stored);
                        return stored || '${defaultValue}';
                    } catch (e) {
                        console.error('Error accessing localStorage for ${key}:', e);
                        return '${defaultValue}';
                    }
                })()
            `);
            return value;
        }
    } catch (error) {
        console.error('Error getting stored setting for', key, ':', error.message);
    }
    console.log('Using default value for', key, ':', defaultValue);
    return defaultValue;
}

async function initializeGeminiSession(apiKey, customPrompt = '', profile = 'interview', language = 'en-US', isReconnect = false) {
    if (isInitializingSession) {
        console.log('Session initialization already in progress');
        return false;
    }

    isInitializingSession = true;
    if (!isReconnect) {
        sendToRenderer('session-initializing', true);
    }

    // Store params for reconnection
    if (!isReconnect) {
        sessionParams = { apiKey, customPrompt, profile, language };
        reconnectAttempts = 0;
    }

    const client = new GoogleGenAI({
        vertexai: false,
        apiKey: apiKey,
        // The native-audio Live model is used ONLY to transcribe the
        // interviewer's speech (it's the free-tier model that supports
        // bidiGenerateContent). The actual formatted answer is generated
        // separately via the HTTP text model (see generateAnswerFromQuestion).
        // It is served on v1beta.
        httpOptions: { apiVersion: 'v1beta' },
    });

    // Get enabled tools first to determine Google Search status
    const enabledTools = await getEnabledTools();
    const googleSearchEnabled = enabledTools.some(tool => tool.googleSearch);

    const systemPrompt = getSystemPrompt(profile, customPrompt, googleSearchEnabled);
    currentSystemPrompt = systemPrompt;
    currentFastSystemPrompt = getFastSystemPrompt(profile, customPrompt, googleSearchEnabled);
    lastAnsweredQuestion = '';
    console.log('--- SYSTEM PROMPT START ---');
    console.log(systemPrompt);
    console.log('--- SYSTEM PROMPT END ---');

    // Initialize new conversation session only on first connect
    if (!isReconnect) {
        initializeNewSession(profile, customPrompt);
    }

    try {
        const session = await client.live.connect({
            // Free-tier native-audio model: used ONLY as a real-time speech
            // transcriber for the interviewer's audio. It does NOT generate
            // the answer — that is done by generateAnswerFromQuestion() via
            // the HTTP text model (gemini-2.5-flash) so the system prompt's
            // formatting (bullets, code blocks, bold, STAR) is preserved.
            model: 'gemini-2.5-flash-native-audio-preview-12-2025',
            callbacks: {
                onopen: function () {
                    sendToRenderer('update-status', 'Listening...');
                },
                onmessage: function (message) {
                    console.log('----------------', message);

                    // Accumulate what the interviewer said (input transcription)
                    if (message.serverContent?.inputTranscription?.results) {
                        currentTranscription += formatSpeakerResults(message.serverContent.inputTranscription.results);
                        scheduleAnswerIfReady(systemPrompt);
                    } else if (message.serverContent?.inputTranscription?.text) {
                        const text = message.serverContent.inputTranscription.text;
                        if (text.trim() !== '') {
                            currentTranscription += text;
                            scheduleAnswerIfReady(systemPrompt);
                        }
                    }

                    // Fallback if silence-based trigger has not fired yet
                    if (message.serverContent?.turnComplete) {
                        if (turnCompleteTimer) clearTimeout(turnCompleteTimer);
                        turnCompleteTimer = setTimeout(() => {
                            turnCompleteTimer = null;
                            triggerAnswerFromTranscript(systemPrompt);
                            if (!isGeneratingAnswer) {
                                sendToRenderer('update-status', 'Listening...');
                            }
                        }, TURN_COMPLETE_DELAY_MS);
                    }
                },
                onerror: function (e) {
                    console.log('Session error:', e.message);
                    sendToRenderer('update-status', 'Error: ' + e.message);
                },
                onclose: function (e) {
                    console.log('Session closed:', e.reason);

                    // Don't reconnect if user intentionally closed
                    if (isUserClosing) {
                        isUserClosing = false;
                        sendToRenderer('update-status', 'Session closed');
                        return;
                    }

                    // Attempt reconnection
                    if (sessionParams && reconnectAttempts < MAX_RECONNECT_ATTEMPTS) {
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

        isInitializingSession = false;
        if (!isReconnect) {
            sendToRenderer('session-initializing', false);
        }
        return session;
    } catch (error) {
        console.error('Failed to initialize Gemini session:', error);
        isInitializingSession = false;
        if (!isReconnect) {
            sendToRenderer('session-initializing', false);
        }
        return null;
    }
}

async function attemptReconnect() {
    reconnectAttempts++;
    console.log(`Reconnection attempt ${reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS}`);

    // Clear stale buffers
    messageBuffer = '';
    currentTranscription = '';
    lastAnsweredQuestion = '';
    if (answerSilenceTimer) {
        clearTimeout(answerSilenceTimer);
        answerSilenceTimer = null;
    }

    sendToRenderer('update-status', `Reconnecting... (${reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS})`);

    // Wait before attempting
    await new Promise(resolve => setTimeout(resolve, RECONNECT_DELAY));

    try {
        const session = await initializeGeminiSession(
            sessionParams.apiKey,
            sessionParams.customPrompt,
            sessionParams.profile,
            sessionParams.language,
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
        console.error(`Reconnection attempt ${reconnectAttempts} failed:`, error);
    }

    // If we still have attempts left, try again
    if (reconnectAttempts < MAX_RECONNECT_ATTEMPTS) {
        return attemptReconnect();
    }

    // Max attempts reached - notify frontend
    console.log('Max reconnection attempts reached');
    sendToRenderer('reconnect-failed', {
        message: 'Tried 3 times to reconnect. Must be upstream/network issues. Try restarting or download updated app from site.',
    });
    sessionParams = null;
    return false;
}

function killExistingSystemAudioDump() {
    return new Promise(resolve => {
        console.log('Checking for existing audio-capture helper processes...');

        // Kill any leftover instances of either helper from a previous run.
        const killProc = spawn('pkill', ['-f', 'SystemAudioDump|SystemAudioCapture'], {
            stdio: 'ignore',
        });

        killProc.on('close', code => {
            if (code === 0) {
                console.log('Killed existing audio-capture helper processes');
            } else {
                console.log('No existing audio-capture helper processes found');
            }
            resolve();
        });

        killProc.on('error', err => {
            console.log('Error checking for existing processes (this is normal):', err.message);
            resolve();
        });

        // Timeout after 2 seconds
        setTimeout(() => {
            killProc.kill();
            resolve();
        }, 2000);
    });
}

function getMacAudioHelperPath(name) {
    const { app } = require('electron');
    const path = require('path');
    if (app.isPackaged) {
        return path.join(process.resourcesPath, name);
    }
    return path.join(__dirname, '../assets', name);
}

// Spawn one of the macOS audio helpers and wire its PCM output to Gemini.
// Returns the child process plus a Promise<boolean> that resolves true once
// the helper has produced its first chunk of audio (so callers can fall
// back to a different helper if it stays silent). The format is identical
// for both helpers: 16-bit LE PCM, 24 kHz, 2 channels interleaved.
function spawnMacAudioHelper(binaryPath, geminiSessionRef, label, options = {}) {
    const fs = require('fs');
    if (!fs.existsSync(binaryPath)) {
        return { proc: null, firstAudio: Promise.resolve(false) };
    }

    const args = options.args || [];
    const proc = spawn(binaryPath, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env },
    });

    if (!proc.pid) {
        console.error(`Failed to start ${label}`);
        return { proc: null, firstAudio: Promise.resolve(false) };
    }
    console.log(`${label} started with PID:`, proc.pid);

    const CHUNK_DURATION = 0.1;
    const SAMPLE_RATE = 24000;
    const BYTES_PER_SAMPLE = 2;
    const CHANNELS = 2;
    const CHUNK_SIZE = SAMPLE_RATE * BYTES_PER_SAMPLE * CHANNELS * CHUNK_DURATION;

    let audioBuffer = Buffer.alloc(0);
    let resolvedFirstAudio = false;
    const firstAudio = new Promise(resolve => {
        proc.stdout.on('data', data => {
            audioBuffer = Buffer.concat([audioBuffer, data]);

            while (audioBuffer.length >= CHUNK_SIZE) {
                const chunk = audioBuffer.slice(0, CHUNK_SIZE);
                audioBuffer = audioBuffer.slice(CHUNK_SIZE);

                const monoChunk = CHANNELS === 2 ? convertStereoToMono(chunk) : chunk;
                const base64Data = monoChunk.toString('base64');
                sendAudioToGemini(base64Data, geminiSessionRef);

                if (process.env.DEBUG_AUDIO) {
                    console.log(`[${label}] Processed audio chunk: ${chunk.length} bytes`);
                    saveDebugAudio(monoChunk, 'system_audio');
                }
            }

            // Resolve as soon as the helper produces any output: it tells us
            // the binary launched, registered its IOProc and is delivering
            // audio frames (silent or not). That's the signal we need to
            // commit to this helper vs. falling back to another one.
            if (!resolvedFirstAudio && data.length > 0) {
                resolvedFirstAudio = true;
                resolve(true);
            }

            const maxBufferSize = SAMPLE_RATE * BYTES_PER_SAMPLE * 1;
            if (audioBuffer.length > maxBufferSize) {
                audioBuffer = audioBuffer.slice(-maxBufferSize);
            }
        });

        proc.on('close', code => {
            console.log(`${label} process closed with code:`, code);
            if (!resolvedFirstAudio) {
                resolvedFirstAudio = true;
                resolve(false);
            }
        });

        proc.on('error', err => {
            console.error(`${label} process error:`, err);
            if (!resolvedFirstAudio) {
                resolvedFirstAudio = true;
                resolve(false);
            }
        });
    });

    proc.stderr.on('data', data => {
        console.error(`${label} stderr:`, data.toString().trimEnd());
    });

    return { proc, firstAudio };
}

async function startMacOSAudioCapture(geminiSessionRef) {
    if (process.platform !== 'darwin') return false;

    await killExistingSystemAudioDump();

    // Prefer the Core Audio Process Tap helper (SystemAudioCapture). It
    // captures *all* speaker audio, including iPhone Continuity / FaceTime
    // / CallKit calls that ScreenCaptureKit silently filters out. If it
    // fails to produce audio within a short window (typically because the
    // user has not granted "System Audio Recording" permission), fall back
    // to the legacy ScreenCaptureKit helper (SystemAudioDump) so browser
    // / app calls keep working.
    const capturePath = getMacAudioHelperPath('SystemAudioCapture');
    const dumpPath = getMacAudioHelperPath('SystemAudioDump');

    console.log('Trying Core Audio Process Tap helper:', capturePath);
    const captureHelper = spawnMacAudioHelper(capturePath, geminiSessionRef, 'SystemAudioCapture');

    if (captureHelper.proc) {
        // Wait up to 3 s for the helper to start producing audio. If the
        // process exits early or never emits data, fall back.
        const ok = await Promise.race([captureHelper.firstAudio, new Promise(resolve => setTimeout(() => resolve(false), 3000))]);
        if (ok && !captureHelper.proc.killed && captureHelper.proc.exitCode === null) {
            systemAudioProc = captureHelper.proc;
            console.log('Using SystemAudioCapture (Core Audio Process Tap).');
            return true;
        }
        console.warn('SystemAudioCapture did not produce audio; falling back to SystemAudioDump.');
        try {
            captureHelper.proc.kill('SIGTERM');
        } catch (_) {}
    }

    console.log('Starting macOS audio capture with SystemAudioDump:', dumpPath);
    const dumpHelper = spawnMacAudioHelper(dumpPath, geminiSessionRef, 'SystemAudioDump');
    if (!dumpHelper.proc) {
        console.error('No working macOS audio-capture helper available.');
        return false;
    }
    systemAudioProc = dumpHelper.proc;
    return true;
}

function convertStereoToMono(stereoBuffer) {
    const samples = stereoBuffer.length / 4;
    const monoBuffer = Buffer.alloc(samples * 2);

    for (let i = 0; i < samples; i++) {
        const leftSample = stereoBuffer.readInt16LE(i * 4);
        monoBuffer.writeInt16LE(leftSample, i * 2);
    }

    return monoBuffer;
}

function stopMacOSAudioCapture() {
    if (systemAudioProc) {
        console.log('Stopping SystemAudioDump...');
        systemAudioProc.kill('SIGTERM');
        systemAudioProc = null;
    }
}

async function sendAudioToGemini(base64Data, geminiSessionRef) {
    if (!geminiSessionRef.current) return;

    try {
        process.stdout.write('.');
        await geminiSessionRef.current.sendRealtimeInput({
            audio: {
                data: base64Data,
                mimeType: 'audio/pcm;rate=24000',
            },
        });
    } catch (error) {
        console.error('Error sending audio to Gemini:', error);
    }
}

function buildRecentConversationContext() {
    const lastTurns = conversationHistory.slice(-3);
    const validTurns = lastTurns.filter(turn => turn.transcription?.trim() && turn.ai_response?.trim());
    if (validTurns.length === 0) return '';

    const lines = validTurns.map(turn => `[Interviewer]: ${turn.transcription.trim()}\n[Your answer]: ${turn.ai_response.trim()}`);
    return `Recent conversation for context:\n\n${lines.join('\n\n')}\n\n---\n\n`;
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function isQuotaGeminiError(error) {
    const msg = (error?.message || String(error)).toLowerCase();
    return (
        msg.includes('quota') ||
        msg.includes('429') ||
        msg.includes('resource_exhausted') ||
        msg.includes('rate limit') ||
        msg.includes('exceeded your current')
    );
}

function isRetryableGeminiError(error) {
    const msg = (error?.message || String(error)).toLowerCase();
    return (
        isQuotaGeminiError(error) ||
        msg.includes('503') ||
        msg.includes('unavailable') ||
        msg.includes('high demand') ||
        msg.includes('overloaded')
    );
}

function resetHttpAiClient() {
    httpAiClient = null;
    httpAiApiKey = null;
}

// Models to try for HTTP answers — lite first for lower latency (less "thinking").
function getHttpAnswerModelCandidates() {
    return ['gemini-2.5-flash-lite', 'gemini-2.5-flash'];
}

// Generate a formatted interview answer via the free-tier HTTP text model.
// The Live session only transcribes audio; this function produces the answer
// the user reads (bullets, code, STAR, etc.).
async function generateAnswerFromQuestion(question, systemPrompt) {
    const trimmed = question.trim();
    if (!trimmed) return;

    if (isGeneratingAnswer) {
        console.log('Answer generation already in progress, skipping duplicate turn');
        return;
    }

    const apiKeys = getApiKeysInOrder();
    if (apiKeys.length === 0) {
        sendToRenderer('update-status', 'Error: No API key configured');
        return;
    }

    isGeneratingAnswer = true;
    messageBuffer = '';

    const modelsToTry = getHttpAnswerModelCandidates();
    const maxAttemptsPerModel = 3;
    let lastError = null;

    try {
        const contextPrefix = buildRecentConversationContext();
        const userMessage = `${contextPrefix}Interviewer: "${trimmed}"\n\nAnswer now as the candidate (bullets, first person).`;

        let succeeded = false;

        for (let keyIndex = 0; keyIndex < apiKeys.length; keyIndex++) {
            const apiKey = apiKeys[keyIndex];
            const isFallbackKey = keyIndex > 0;

            if (isFallbackKey) {
                console.log('Primary API key quota/limit hit — switching to backup key');
                sendToRenderer('update-status', 'Using backup API key...');
                resetHttpAiClient();
            }

            const ai = getHttpAiClient(apiKey);
            let keySucceeded = false;

            for (const model of modelsToTry) {
                for (let attempt = 0; attempt < maxAttemptsPerModel; attempt++) {
                    try {
                        if (attempt > 0) {
                            const delayMs = Math.min(500 * 2 ** (attempt - 1), 4000);
                            console.log(`Retrying ${model} in ${delayMs}ms (attempt ${attempt + 1}/${maxAttemptsPerModel})`);
                            sendToRenderer('update-status', `Model busy — retrying in ${Math.round(delayMs / 1000)}s...`);
                            await sleep(delayMs);
                        }

                        console.log(
                            `Generating answer via ${model} (streaming, key ${keyIndex + 1}/${apiKeys.length}, attempt ${attempt + 1})...`
                        );
                        sendToRenderer('update-status', 'Thinking...');

                        const response = await ai.models.generateContentStream({
                            model,
                            contents: [{ role: 'user', parts: [{ text: userMessage }] }],
                            config: {
                                systemInstruction: { parts: [{ text: systemPrompt }] },
                                thinkingConfig: { thinkingBudget: 0 },
                            },
                        });

                        incrementLimitCount(model);

                        let fullText = '';
                        let isFirst = true;
                        for await (const chunk of response) {
                            const chunkText = chunk.text;
                            if (chunkText) {
                                fullText += chunkText;
                                messageBuffer = fullText;
                                sendToRenderer(isFirst ? 'new-response' : 'update-response', fullText);
                                isFirst = false;
                            }
                        }

                        if (fullText.trim() !== '') {
                            sendToRenderer('update-response', fullText);
                            saveConversationTurn(trimmed, fullText);
                            console.log(`Answer generated successfully via ${model}`);
                        }

                        sendToRenderer('update-status', 'Listening...');
                        keySucceeded = true;
                        succeeded = true;
                        break;
                    } catch (error) {
                        lastError = error;
                        console.error(`Error with ${model} (attempt ${attempt + 1}):`, error.message || error);

                        if (isQuotaGeminiError(error)) {
                            break;
                        }
                        if (!isRetryableGeminiError(error)) {
                            throw error;
                        }
                        if (attempt === maxAttemptsPerModel - 1) {
                            console.log(`${model} still unavailable after ${maxAttemptsPerModel} attempts, trying next model...`);
                        }
                    }
                }
                if (keySucceeded) break;
            }

            if (keySucceeded) break;
            if (isQuotaGeminiError(lastError) && keyIndex < apiKeys.length - 1) {
                continue;
            }
            break;
        }

        if (!succeeded) {
            throw lastError || new Error('All models failed');
        }
    } catch (error) {
        console.error('Error generating answer from question:', error);
        const msg = error.message || String(error);
        if (isQuotaGeminiError(error)) {
            sendToRenderer('update-status', 'API quota exceeded on all keys — check Google AI Studio or wait');
        } else if (isRetryableGeminiError(error)) {
            sendToRenderer('update-status', 'Google API is busy — wait a few seconds and speak again');
        } else {
            sendToRenderer('update-status', `Error: ${msg.slice(0, 120)}`);
        }
    } finally {
        isGeneratingAnswer = false;
        messageBuffer = '';
    }
}

async function sendImageToGeminiHttp(base64Data, prompt) {
    const model = getAvailableModel();
    const apiKeys = getApiKeysInOrder();
    if (apiKeys.length === 0) {
        return { success: false, error: 'No API key configured' };
    }

    const contents = [
        {
            inlineData: {
                mimeType: 'image/jpeg',
                data: base64Data,
            },
        },
        { text: prompt },
    ];

    let lastError = null;

    for (let keyIndex = 0; keyIndex < apiKeys.length; keyIndex++) {
        const apiKey = apiKeys[keyIndex];
        try {
            if (keyIndex > 0) {
                console.log('Image request: switching to backup API key');
                sendToRenderer('update-status', 'Using backup API key for screenshot...');
            }

            const ai = new GoogleGenAI({ apiKey });

            console.log(`Sending image to ${model} (streaming, key ${keyIndex + 1})...`);
            const response = await ai.models.generateContentStream({
                model: model,
                contents: contents,
            });

            incrementLimitCount(model);

            let fullText = '';
            let isFirst = true;
            for await (const chunk of response) {
                const chunkText = chunk.text;
                if (chunkText) {
                    fullText += chunkText;
                    sendToRenderer(isFirst ? 'new-response' : 'update-response', fullText);
                    isFirst = false;
                }
            }

            console.log(`Image response completed from ${model}`);
            saveScreenAnalysis(prompt, fullText, model);

            return { success: true, text: fullText, model: model };
        } catch (error) {
            lastError = error;
            console.error('Error sending image to Gemini HTTP:', error);
            if (isQuotaGeminiError(error) && keyIndex < apiKeys.length - 1) {
                continue;
            }
            return { success: false, error: error.message };
        }
    }

    return { success: false, error: lastError?.message || 'All API keys failed' };
}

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

    ipcMain.handle('send-audio-content', async (event, { data, mimeType }) => {
        if (!geminiSessionRef.current) return { success: false, error: 'No active Gemini session' };
        try {
            process.stdout.write('.');
            await geminiSessionRef.current.sendRealtimeInput({
                audio: { data: data, mimeType: mimeType },
            });
            return { success: true };
        } catch (error) {
            console.error('Error sending system audio:', error);
            return { success: false, error: error.message };
        }
    });

    // Handle microphone audio on a separate channel
    ipcMain.handle('send-mic-audio-content', async (event, { data, mimeType }) => {
        if (!geminiSessionRef.current) return { success: false, error: 'No active Gemini session' };
        try {
            process.stdout.write(',');
            await geminiSessionRef.current.sendRealtimeInput({
                audio: { data: data, mimeType: mimeType },
            });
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

    ipcMain.handle('send-text-message', async (event, text) => {
        if (!geminiSessionRef.current) return { success: false, error: 'No active Gemini session' };

        try {
            if (!text || typeof text !== 'string' || text.trim().length === 0) {
                return { success: false, error: 'Invalid text message' };
            }

            console.log('Sending text message:', text);
            const prompt =
                currentFastSystemPrompt ||
                getFastSystemPrompt(currentProfile || 'interview', currentCustomPrompt || '', true);
            lastAnsweredQuestion = text.trim();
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

            // Set flag to prevent reconnection attempts
            isUserClosing = true;
            sessionParams = null;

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
            return { success: true, sessionId: currentSessionId };
        } catch (error) {
            console.error('Error starting new session:', error);
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('update-google-search-setting', async (event, enabled) => {
        try {
            console.log('Google Search setting updated to:', enabled);
            // The setting is already saved in localStorage by the renderer
            // This is just for logging/confirmation
            return { success: true };
        } catch (error) {
            console.error('Error updating Google Search setting:', error);
            return { success: false, error: error.message };
        }
    });
}

module.exports = {
    initializeGeminiSession,
    getEnabledTools,
    getStoredSetting,
    sendToRenderer,
    initializeNewSession,
    saveConversationTurn,
    getCurrentSessionData,
    killExistingSystemAudioDump,
    startMacOSAudioCapture,
    convertStereoToMono,
    stopMacOSAudioCapture,
    sendAudioToGemini,
    sendImageToGeminiHttp,
    setupGeminiIpcHandlers,
    formatSpeakerResults,
};
