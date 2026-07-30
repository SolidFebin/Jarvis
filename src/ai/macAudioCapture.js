// macOS system-audio capture. Spawns one of the native helper binaries
// (SystemAudioCapture preferred, SystemAudioDump fallback) and pipes its PCM
// output to the live Gemini session. Self-contained: the only mutable state is
// the current helper process, kept module-local.

const { spawn } = require('child_process');
const { saveDebugAudio } = require('../audioUtils');
const { AUDIO } = require('../config/models');
const transcription = require('./transcription');

let systemAudioProc = null;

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

    const CHUNK_DURATION = AUDIO.chunkDurationSec;
    const SAMPLE_RATE = AUDIO.sampleRate;
    const BYTES_PER_SAMPLE = AUDIO.bytesPerSample;
    const CHANNELS = AUDIO.helperChannels;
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
                // Route to the active engine (cloud Gemini Live or local whisper).
                transcription.feedSystemAudio(base64Data, geminiSessionRef);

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
                mimeType: AUDIO.mimeType,
            },
        });
    } catch (error) {
        console.error('Error sending audio to Gemini:', error);
    }
}

module.exports = {
    killExistingSystemAudioDump,
    startMacOSAudioCapture,
    stopMacOSAudioCapture,
    convertStereoToMono,
    sendAudioToGemini,
};
