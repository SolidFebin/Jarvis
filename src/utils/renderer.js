// renderer.js
const { ipcRenderer } = require('electron');
// NOTE: renderer.js is loaded as a classic <script> from src/index.html, so
// relative require() resolves relative to the HTML file's directory (src/),
// NOT this file's directory. Hence './config/models' and './renderer/*'.
// (The required modules are real CommonJS modules and resolve normally.)
const { AUDIO, IMAGE } = require('./config/models');
const { KEYBIND_ACTIONS, getDefaultKeybinds, normalizeKeybinds } = require('./config/keybinds');
const { storage } = require('./renderer/storageClient');
const { theme } = require('./renderer/theme');
const { createVadGate } = require('./renderer/vad');

let mediaStream = null;
let audioContext = null;
let audioProcessor = null;
let micAudioContext = null;
let micAudioProcessor = null;
let micStream = null;
let candidateCueContext = null;
let candidateCueProcessor = null;
let candidateCueStream = null;
const SAMPLE_RATE = AUDIO.sampleRate;
const AUDIO_CHUNK_DURATION = AUDIO.chunkDurationSec; // seconds
const BUFFER_SIZE = AUDIO.bufferSize; // ScriptProcessor buffer size

let hiddenVideo = null;
let offscreenCanvas = null;
let offscreenContext = null;
let currentImageQuality = 'medium'; // Store current image quality for manual screenshots

const isLinux = process.platform === 'linux';
const isMacOS = process.platform === 'darwin';

// Cache for preferences to avoid async calls in hot paths
let preferencesCache = null;

async function loadPreferencesCache() {
    preferencesCache = await storage.getPreferences();
    return preferencesCache;
}

// Initialize preferences cache
loadPreferencesCache();

function convertFloat32ToInt16(float32Array) {
    const int16Array = new Int16Array(float32Array.length);
    for (let i = 0; i < float32Array.length; i++) {
        // Improved scaling to prevent clipping
        const s = Math.max(-1, Math.min(1, float32Array[i]));
        int16Array[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return int16Array;
}

function arrayBufferToBase64(buffer) {
    let binary = '';
    const bytes = new Uint8Array(buffer);
    const len = bytes.byteLength;
    for (let i = 0; i < len; i++) {
        binary += String.fromCharCode(bytes[i]);
    }
    return btoa(binary);
}

async function initializeGemini(profile = 'interview', language = 'en-US') {
    const apiKey = await storage.getApiKey();
    if (apiKey) {
        const prefs = await storage.getPreferences();
        const success = await ipcRenderer.invoke('initialize-gemini', apiKey, prefs.customPrompt || '', profile, language);
        if (success) {
            jarvis.setStatus('Live');
        } else {
            jarvis.setStatus('error');
        }
    }
}

// Listen for status updates
ipcRenderer.on('update-status', (event, status) => {
    console.log('Status update:', status);
    jarvis.setStatus(status);
});

// Global-shortcut dispatch from main. Replaces the old
// webContents.executeJavaScript('jarvis.handleShortcut(...)') string injection —
// same behavior, but no code-as-string crossing the process boundary.
ipcRenderer.on('trigger-shortcut', (event, shortcutKey) => {
    handleShortcut(shortcutKey);
});

async function startCapture(imageQuality = 'medium') {
    // Store the image quality for manual screenshots
    currentImageQuality = imageQuality;

    // Refresh preferences cache
    await loadPreferencesCache();
    const audioMode = preferencesCache.audioMode || 'speaker_only';
    const triggerMode = preferencesCache.triggerMode || 'candidate';

    try {
        if (isMacOS) {
            // On macOS, use SystemAudioDump for audio and getDisplayMedia for screen
            console.log('Starting macOS capture with SystemAudioDump...');

            // Start macOS audio capture
            const audioResult = await ipcRenderer.invoke('start-macos-audio');
            if (!audioResult.success) {
                throw new Error('Failed to start macOS audio capture: ' + audioResult.error);
            }

            // Get screen capture for screenshots
            mediaStream = await navigator.mediaDevices.getDisplayMedia({
                video: {
                    frameRate: 1,
                    width: { ideal: 1920 },
                    height: { ideal: 1080 },
                },
                audio: false, // Don't use browser audio on macOS
            });

            console.log('macOS screen capture started - audio handled by SystemAudioDump');

            if ((audioMode === 'mic_only' || audioMode === 'both') && triggerMode !== 'candidate') {
                let capturedMic = null;
                try {
                    capturedMic = await navigator.mediaDevices.getUserMedia({
                        audio: {
                            sampleRate: SAMPLE_RATE,
                            channelCount: 1,
                            echoCancellation: true,
                            noiseSuppression: true,
                            autoGainControl: true,
                        },
                        video: false,
                    });
                    console.log('macOS microphone capture started');
                    setupLinuxMicProcessing(capturedMic);
                } catch (micError) {
                    console.warn('Failed to get microphone access on macOS:', micError);
                }
            }
        } else if (isLinux) {
            // Linux - use display media for screen capture and try to get system audio
            try {
                // First try to get system audio via getDisplayMedia (works on newer browsers)
                mediaStream = await navigator.mediaDevices.getDisplayMedia({
                    video: {
                        frameRate: 1,
                        width: { ideal: 1920 },
                        height: { ideal: 1080 },
                    },
                    audio: {
                        sampleRate: SAMPLE_RATE,
                        channelCount: 1,
                        echoCancellation: false, // Don't cancel system audio
                        noiseSuppression: false,
                        autoGainControl: false,
                    },
                });

                console.log('Linux system audio capture via getDisplayMedia succeeded');

                // Setup audio processing for Linux system audio
                setupLinuxSystemAudioProcessing();
            } catch (systemAudioError) {
                console.warn('System audio via getDisplayMedia failed, trying screen-only capture:', systemAudioError);

                // Fallback to screen-only capture
                mediaStream = await navigator.mediaDevices.getDisplayMedia({
                    video: {
                        frameRate: 1,
                        width: { ideal: 1920 },
                        height: { ideal: 1080 },
                    },
                    audio: false,
                });
            }

            // Additionally get microphone input for Linux based on audio mode
            if ((audioMode === 'mic_only' || audioMode === 'both') && triggerMode !== 'candidate') {
                let capturedMic = null;
                try {
                    capturedMic = await navigator.mediaDevices.getUserMedia({
                        audio: {
                            sampleRate: SAMPLE_RATE,
                            channelCount: 1,
                            echoCancellation: true,
                            noiseSuppression: true,
                            autoGainControl: true,
                        },
                        video: false,
                    });

                    console.log('Linux microphone capture started');

                    // Setup audio processing for microphone on Linux
                    setupLinuxMicProcessing(capturedMic);
                } catch (micError) {
                    console.warn('Failed to get microphone access on Linux:', micError);
                    // Continue without microphone if permission denied
                }
            }

            console.log('Linux capture started - system audio:', mediaStream.getAudioTracks().length > 0, 'microphone mode:', audioMode);
        } else {
            // Windows - use display media with loopback for system audio
            mediaStream = await navigator.mediaDevices.getDisplayMedia({
                video: {
                    frameRate: 1,
                    width: { ideal: 1920 },
                    height: { ideal: 1080 },
                },
                audio: {
                    sampleRate: SAMPLE_RATE,
                    channelCount: 1,
                    echoCancellation: true,
                    noiseSuppression: true,
                    autoGainControl: true,
                },
            });

            console.log('Windows capture started with loopback audio');

            // Setup audio processing for Windows loopback audio only
            setupWindowsLoopbackProcessing();

            if ((audioMode === 'mic_only' || audioMode === 'both') && triggerMode !== 'candidate') {
                let capturedMic = null;
                try {
                    capturedMic = await navigator.mediaDevices.getUserMedia({
                        audio: {
                            sampleRate: SAMPLE_RATE,
                            channelCount: 1,
                            echoCancellation: true,
                            noiseSuppression: true,
                            autoGainControl: true,
                        },
                        video: false,
                    });
                    console.log('Windows microphone capture started');
                    setupLinuxMicProcessing(capturedMic);
                } catch (micError) {
                    console.warn('Failed to get microphone access on Windows:', micError);
                }
            }
        }

        console.log('MediaStream obtained:', {
            hasVideo: mediaStream.getVideoTracks().length > 0,
            hasAudio: mediaStream.getAudioTracks().length > 0,
            videoTrack: mediaStream.getVideoTracks()[0]?.getSettings(),
        });

        // Stall-and-Fetch: in candidate trigger mode, capture the mic LOCALLY to
        // detect when you start answering (the cue to generate). This mic is used
        // only for voice-onset detection — it is never transcribed, so the
        // question transcript stays clean (interviewer/system audio only).
        if (triggerMode === 'candidate') {
            try {
                const cueStream = await navigator.mediaDevices.getUserMedia({
                    audio: { sampleRate: SAMPLE_RATE, channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
                    video: false,
                });
                setupCandidateCueDetector(cueStream);
                console.log('Candidate voice-cue detector active (mic, local only)');
            } catch (cueErr) {
                console.warn('Candidate cue mic unavailable (manual hotkey/fallback still work):', cueErr);
            }
        }

        // Manual mode only - screenshots captured on demand via shortcut
        console.log('Manual mode enabled - screenshots will be captured on demand only');
        return true;
    } catch (err) {
        console.error('Error starting capture:', err);
        jarvis.setStatus('error');
        // Roll back any partially-acquired devices so the mic/screen aren't
        // held after a failed or cancelled start.
        stopCapture();
        return false;
    }
}

// Core audio pipeline: tap a MediaStream, downmix to mono PCM in fixed-size
// chunks, and stream each chunk to the main process on `ipcChannel`. Returns
// the created AudioContext + ScriptProcessor so callers can store them for
// cleanup. (Previously this exact logic was copy-pasted three times.)
function rmsInt16(int16) {
    let sum = 0;
    for (let i = 0; i < int16.length; i++) sum += int16[i] * int16[i];
    return int16.length ? Math.sqrt(sum / int16.length) : 0;
}

function createAudioProcessor(stream, ipcChannel) {
    const context = new AudioContext({ sampleRate: SAMPLE_RATE });
    const source = context.createMediaStreamSource(stream);
    const processor = context.createScriptProcessor(BUFFER_SIZE, 1, 1);

    let buffer = [];
    const samplesPerChunk = SAMPLE_RATE * AUDIO_CHUNK_DURATION;
    const chunkMs = AUDIO_CHUNK_DURATION * 1000;

    // Per-processor VAD gate (drops idle silence; keeps pre-roll + hangover).
    const vad = AUDIO.vad || {};
    const gate = createVadGate({
        rmsThreshold: vad.rmsThreshold,
        hangoverMs: vad.hangoverMs,
        prerollChunks: vad.prerollChunks,
        chunkMs,
    });

    const send = b64 => ipcRenderer.invoke(ipcChannel, { data: b64, mimeType: AUDIO.mimeType });

    processor.onaudioprocess = async e => {
        const inputData = e.inputBuffer.getChannelData(0);
        buffer.push(...inputData);

        // Process audio in chunks
        while (buffer.length >= samplesPerChunk) {
            const chunk = buffer.splice(0, samplesPerChunk);
            const pcmData16 = convertFloat32ToInt16(chunk);
            const base64Data = arrayBufferToBase64(pcmData16.buffer);

            // VAD off (config or user pref) -> stream everything, as before.
            const vadOn = vad.enabled && (preferencesCache ? preferencesCache.vadEnabled !== false : true);
            if (!vadOn) {
                await send(base64Data);
                continue;
            }

            for (const c of gate.push(base64Data, rmsInt16(pcmData16))) {
                await send(c);
            }
        }
    };

    source.connect(processor);
    processor.connect(context.destination);
    return { context, processor };
}

// Microphone capture — sent on its own channel so the main process can
// distinguish mic from system audio. The context AND stream are retained so
// stopCapture can actually release the microphone; without that the OS mic
// indicator stayed lit after the session ended and a context leaked per session.
function setupLinuxMicProcessing(stream) {
    const { context, processor } = createAudioProcessor(stream, 'send-mic-audio-content');
    micAudioContext = context;
    micAudioProcessor = processor;
    micStream = stream;
}

// System / loopback audio capture (Linux getDisplayMedia, Windows loopback).
function setupLinuxSystemAudioProcessing() {
    const { context, processor } = createAudioProcessor(mediaStream, 'send-audio-content');
    audioContext = context;
    audioProcessor = processor;
}

// Windows loopback uses the same system-audio pipeline.
const setupWindowsLoopbackProcessing = setupLinuxSystemAudioProcessing;

// Stall-and-Fetch candidate cue: watch the mic locally and fire a one-shot
// "candidate-voice-onset" to the main process when the user starts speaking.
// Audio is never sent anywhere — only the onset event. Debounced so continuous
// talking doesn't spam, and re-armed after a short silence.
function setupCandidateCueDetector(stream) {
    const context = new AudioContext({ sampleRate: SAMPLE_RATE });
    const source = context.createMediaStreamSource(stream);
    const processor = context.createScriptProcessor(BUFFER_SIZE, 1, 1);

    const threshold = (AUDIO.vad && AUDIO.vad.rmsThreshold) || 500;
    const chunkMs = AUDIO_CHUNK_DURATION * 1000;
    const samplesPerChunk = SAMPLE_RATE * AUDIO_CHUNK_DURATION;
    const ONSET_MIN_MS = 200; // sustained voice before it counts as onset
    const RESET_SILENCE_MS = 600; // silence needed to re-arm for the next onset
    const ONSET_DEBOUNCE_MS = 1500; // minimum gap between onset events

    let buffer = [];
    let voicedMs = 0;
    let silenceMs = 0;
    let speaking = false;
    let lastOnset = 0;

    processor.onaudioprocess = e => {
        const inputData = e.inputBuffer.getChannelData(0);
        buffer.push(...inputData);

        while (buffer.length >= samplesPerChunk) {
            const chunk = buffer.splice(0, samplesPerChunk);
            const energy = rmsInt16(convertFloat32ToInt16(chunk));

            if (energy >= threshold) {
                voicedMs += chunkMs;
                silenceMs = 0;
                if (!speaking && voicedMs >= ONSET_MIN_MS) {
                    speaking = true;
                    const now = Date.now();
                    if (now - lastOnset >= ONSET_DEBOUNCE_MS) {
                        lastOnset = now;
                        ipcRenderer.send('candidate-voice-onset');
                        console.log('Candidate voice onset → requesting answer');
                    }
                }
            } else {
                silenceMs += chunkMs;
                voicedMs = 0;
                if (speaking && silenceMs >= RESET_SILENCE_MS) speaking = false;
            }
        }
    };

    source.connect(processor);
    processor.connect(context.destination);
    candidateCueContext = context;
    candidateCueProcessor = processor;
    candidateCueStream = stream;
}

// Lazily create the hidden <video> + offscreen <canvas> bound to the capture
// stream, then confirm the video actually has frames. Returns false if there's
// no stream or the video isn't ready yet.
async function ensureCaptureSurface() {
    if (!mediaStream) {
        console.error('No media stream available');
        return false;
    }

    if (!hiddenVideo) {
        hiddenVideo = document.createElement('video');
        hiddenVideo.srcObject = mediaStream;
        hiddenVideo.muted = true;
        hiddenVideo.playsInline = true;
        await hiddenVideo.play();

        await new Promise(resolve => {
            if (hiddenVideo.readyState >= 2) return resolve();
            hiddenVideo.onloadedmetadata = () => resolve();
        });

        // Lazy init of canvas, downscaled so the longest side is at most
        // IMAGE.maxDimension (aspect ratio preserved). drawImage() scales the
        // full video frame into this smaller canvas, shrinking the payload and
        // vision-token cost. Frames already small enough are left as-is.
        const vw = hiddenVideo.videoWidth;
        const vh = hiddenVideo.videoHeight;
        const scale = Math.min(1, IMAGE.maxDimension / Math.max(vw, vh));
        offscreenCanvas = document.createElement('canvas');
        offscreenCanvas.width = Math.round(vw * scale);
        offscreenCanvas.height = Math.round(vh * scale);
        offscreenContext = offscreenCanvas.getContext('2d');
    }

    if (hiddenVideo.readyState < 2) {
        console.warn('Video not ready yet, skipping screenshot');
        return false;
    }

    return true;
}

function jpegQualityFor(quality) {
    return IMAGE.quality[quality] ?? IMAGE.quality[IMAGE.defaultQuality];
}

// Draw the current video frame and encode it to base64 JPEG at the given named
// quality. Resolves to null on any failure.
function captureFrameBase64(quality) {
    offscreenContext.drawImage(hiddenVideo, 0, 0, offscreenCanvas.width, offscreenCanvas.height);

    return new Promise(resolve => {
        offscreenCanvas.toBlob(
            blob => {
                if (!blob) {
                    console.error('Failed to create blob from canvas');
                    return resolve(null);
                }

                const reader = new FileReader();
                reader.onloadend = () => {
                    const base64data = reader.result.split(',')[1];
                    if (!base64data || base64data.length < 100) {
                        console.error('Invalid base64 data generated');
                        return resolve(null);
                    }
                    resolve(base64data);
                };
                reader.readAsDataURL(blob);
            },
            'image/jpeg',
            jpegQualityFor(quality)
        );
    });
}

const MANUAL_SCREENSHOT_PROMPT = `Help me on this page, give me the answer no bs, complete answer.
So if its a code question, give me the approach in few bullet points, then the entire code. Also if theres anything else i need to know, tell me.
If its a question about the website, give me the answer no bs, complete answer.
If its a mcq question, give me the answer no bs, complete answer.`;

// Tracks the last frame we sent, to skip accidental rapid duplicates.
let lastScreenshotData = null;
let lastScreenshotTs = 0;

async function captureManualScreenshot(imageQuality = null) {
    console.log('Manual screenshot triggered');
    const quality = imageQuality || currentImageQuality;

    if (!(await ensureCaptureSurface())) return;

    const base64data = await captureFrameBase64(quality);
    if (!base64data) return;

    // Dedupe: if this is the exact same frame as the last one and it was sent
    // very recently, skip it (a double-trigger on a static screen) so we don't
    // spend vision quota twice. Intentional re-asks after the window still go.
    const now = Date.now();
    if (base64data === lastScreenshotData && now - lastScreenshotTs < IMAGE.dedupeWindowMs) {
        console.log('Skipping duplicate screenshot (identical frame within dedupe window)');
        return;
    }
    lastScreenshotData = base64data;
    lastScreenshotTs = now;

    // Send image with prompt to HTTP API (response streams via IPC events)
    const result = await ipcRenderer.invoke('send-image-content', {
        data: base64data,
        prompt: MANUAL_SCREENSHOT_PROMPT,
    });

    if (result.success) {
        console.log(`Image response completed from ${result.model}`);
        // Response already displayed via streaming events (new-response/update-response)
    } else {
        console.error('Failed to get image response:', result.error);
        jarvis.addNewResponse(`Error: ${result.error}`);
    }
}

// Expose functions to global scope for external access
window.captureManualScreenshot = captureManualScreenshot;

function stopCapture() {
    if (audioProcessor) {
        audioProcessor.disconnect();
        audioProcessor = null;
    }

    // Release the microphone completely: processor, context, and tracks. Any
    // one of these left behind keeps the OS "mic in use" indicator on.
    if (micAudioProcessor) {
        micAudioProcessor.disconnect();
        micAudioProcessor = null;
    }
    if (micAudioContext) {
        micAudioContext.close();
        micAudioContext = null;
    }
    if (micStream) {
        micStream.getTracks().forEach(track => track.stop());
        micStream = null;
    }

    // Clean up the candidate voice-cue detector (Stall-and-Fetch)
    if (candidateCueProcessor) {
        candidateCueProcessor.disconnect();
        candidateCueProcessor = null;
    }
    if (candidateCueContext) {
        candidateCueContext.close();
        candidateCueContext = null;
    }
    if (candidateCueStream) {
        candidateCueStream.getTracks().forEach(track => track.stop());
        candidateCueStream = null;
    }

    if (audioContext) {
        audioContext.close();
        audioContext = null;
    }

    if (mediaStream) {
        mediaStream.getTracks().forEach(track => track.stop());
        mediaStream = null;
    }

    // Stop macOS audio capture if running
    if (isMacOS) {
        ipcRenderer.invoke('stop-macos-audio').catch(err => {
            console.error('Error stopping macOS audio:', err);
        });
    }

    // Clean up hidden elements
    if (hiddenVideo) {
        hiddenVideo.pause();
        hiddenVideo.srcObject = null;
        hiddenVideo = null;
    }
    offscreenCanvas = null;
    offscreenContext = null;
}

// Send text message to Gemini
async function sendTextMessage(text) {
    if (!text || text.trim().length === 0) {
        console.warn('Cannot send empty text message');
        return { success: false, error: 'Empty message' };
    }

    try {
        const result = await ipcRenderer.invoke('send-text-message', text);
        if (result.success) {
            console.log('Text message sent successfully');
        } else {
            console.error('Failed to send text message:', result.error);
        }
        return result;
    } catch (error) {
        console.error('Error sending text message:', error);
        return { success: false, error: error.message };
    }
}

// Listen for conversation data from main process and save to storage
ipcRenderer.on('save-conversation-turn', async (event, data) => {
    try {
        await storage.saveSession(data.sessionId, { conversationHistory: data.fullHistory });
        console.log('Conversation session saved:', data.sessionId);
    } catch (error) {
        console.error('Error saving conversation session:', error);
    }
});

// Listen for session context (profile info) when session starts
ipcRenderer.on('save-session-context', async (event, data) => {
    try {
        await storage.saveSession(data.sessionId, {
            profile: data.profile,
            customPrompt: data.customPrompt
        });
        console.log('Session context saved:', data.sessionId, 'profile:', data.profile);
    } catch (error) {
        console.error('Error saving session context:', error);
    }
});

// Listen for screen analysis responses (from ctrl+enter)
ipcRenderer.on('save-screen-analysis', async (event, data) => {
    try {
        await storage.saveSession(data.sessionId, {
            screenAnalysisHistory: data.fullHistory,
            profile: data.profile,
            customPrompt: data.customPrompt
        });
        console.log('Screen analysis saved:', data.sessionId);
    } catch (error) {
        console.error('Error saving screen analysis:', error);
    }
});

// Listen for emergency erase command from main process
ipcRenderer.on('clear-sensitive-data', async () => {
    console.log('Clearing all data...');
    await storage.clearAll();
});

// Handle shortcuts based on current view
function handleShortcut(shortcutKey) {
    const currentView = jarvis.getCurrentView();

    if (shortcutKey === 'ctrl+enter' || shortcutKey === 'cmd+enter') {
        if (currentView === 'main') {
            jarvis.element().handleStart();
        } else {
            captureManualScreenshot();
        }
    }
}

// Create reference to the main app element
const jarvisApp = document.querySelector('jarvis-app');

// Consolidated jarvis object - all functions in one place
const jarvis = {
    // App version
    getVersion: async () => ipcRenderer.invoke('get-app-version'),

    // Element access
    element: () => jarvisApp,
    e: () => jarvisApp,

    // App state functions - access properties directly from the app element
    getCurrentView: () => jarvisApp.currentView,
    getLayoutMode: () => jarvisApp.layoutMode,

    // Status and response functions
    setStatus: text => jarvisApp.setStatus(text),
    addNewResponse: response => jarvisApp.addNewResponse(response),
    updateCurrentResponse: response => jarvisApp.updateCurrentResponse(response),

    // Core functionality
    initializeGemini,
    startCapture,
    stopCapture,
    sendTextMessage,
    handleShortcut,

    // Storage API
    storage,

    // Theme API
    theme,

    // Keybinds — single source of truth shared with the main process
    // (src/config/keybinds.js). Views must NOT keep their own default tables:
    // the copies drifted and silently dropped the emergency-erase shortcut.
    keybinds: {
        actions: KEYBIND_ACTIONS,
        getDefaults: () => getDefaultKeybinds(isMacOS),
        normalize: saved => normalizeKeybinds(saved, isMacOS),
    },

    // Refresh preferences cache (call after updating preferences)
    refreshPreferencesCache: loadPreferencesCache,

    // Platform detection
    isLinux: isLinux,
    isMacOS: isMacOS,
};

// Make it globally available
window.jarvis = jarvis;

// Load theme after DOM is ready
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => theme.load());
} else {
    theme.load();
}
