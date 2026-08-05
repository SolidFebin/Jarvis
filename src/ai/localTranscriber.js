// On-device transcription via whisper.cpp (nodejs-whisper). Active only when
// transcriptionMode === 'local'. Incoming system-audio PCM (24 kHz mono Int16,
// base64) is segmented into utterances by a simple energy VAD; each completed
// utterance is resampled to 16 kHz, written to a temp WAV, transcribed locally,
// and the resulting text is fed into the same accumulate -> trigger flow the
// cloud path uses. No transcription API calls are made.

const fs = require('fs');
const path = require('path');
const os = require('os');
const { state } = require('./state');
const { sendToRenderer } = require('./bridge');
const { armFallbackTimer } = require('./answerGenerator');
const { cleanTranscript: cleanQuestionText } = require('./transcriptCleaner');
const { pcmToWav } = require('../audioUtils');
const { AUDIO, TRANSCRIPTION } = require('../config/models');

const SRC_RATE = AUDIO.sampleRate; // 24000
const DST_RATE = TRANSCRIPTION.whisperSampleRate; // 16000
const THRESHOLD = (AUDIO.vad && AUDIO.vad.rmsThreshold) || 500;

let utterance = []; // accumulated Int16 samples for the current utterance
let hasSpeech = false;
let silenceMs = 0;
let active = false;
let transcribing = false;
const queue = []; // pending utterances (Int16Array) awaiting transcription
let tmpSeq = 0;
let warnedMissing = false;

function rmsInt16(int16) {
    let sum = 0;
    for (let i = 0; i < int16.length; i++) sum += int16[i] * int16[i];
    return int16.length ? Math.sqrt(sum / int16.length) : 0;
}

// Linear-interpolation resample (24 kHz -> 16 kHz). Fine for speech.
function resample(int16, fromRate, toRate) {
    if (fromRate === toRate) return int16;
    const ratio = toRate / fromRate;
    const outLen = Math.floor(int16.length * ratio);
    const out = new Int16Array(outLen);
    for (let i = 0; i < outLen; i++) {
        const srcPos = i / ratio;
        const i0 = Math.floor(srcPos);
        const i1 = Math.min(i0 + 1, int16.length - 1);
        const frac = srcPos - i0;
        out[i] = (int16[i0] * (1 - frac) + int16[i1] * frac) | 0;
    }
    return out;
}

function start() {
    utterance = [];
    hasSpeech = false;
    silenceMs = 0;
    active = true;
    transcribing = false;
    queue.length = 0;
    console.log('Local transcriber started (whisper.cpp, model:', TRANSCRIPTION.localModel + ')');
}

function stop() {
    active = false;
    utterance = [];
    hasSpeech = false;
    silenceMs = 0;
    queue.length = 0;
}

// Feed one base64 PCM chunk (24 kHz mono Int16).
function feed(base64) {
    if (!active) return;
    const buf = Buffer.from(base64, 'base64');
    const samples = new Int16Array(buf.buffer, buf.byteOffset, Math.floor(buf.length / 2));
    if (samples.length === 0) return;

    const chunkMs = (samples.length / SRC_RATE) * 1000;
    const energy = rmsInt16(samples);

    for (let i = 0; i < samples.length; i++) utterance.push(samples[i]);

    if (energy >= THRESHOLD) {
        hasSpeech = true;
        silenceMs = 0;
    } else if (hasSpeech) {
        silenceMs += chunkMs;
    } else {
        // Idle silence before any speech: keep only a short pre-roll so the
        // utterance buffer doesn't grow unbounded during quiet stretches.
        const prerollSamples = Math.floor(SRC_RATE * 0.3);
        if (utterance.length > prerollSamples) utterance = utterance.slice(-prerollSamples);
    }

    const utteranceMs = (utterance.length / SRC_RATE) * 1000;
    const ended = hasSpeech && silenceMs >= TRANSCRIPTION.utteranceSilenceMs;
    const tooLong = utteranceMs >= TRANSCRIPTION.maxUtteranceMs;

    if (ended || tooLong) {
        if (utteranceMs >= TRANSCRIPTION.minUtteranceMs) {
            queue.push(Int16Array.from(utterance));
            drainQueue();
        }
        utterance = [];
        hasSpeech = false;
        silenceMs = 0;
    }
}

async function drainQueue() {
    if (transcribing || queue.length === 0) return;
    transcribing = true;
    const samples = queue.shift();
    try {
        const text = await transcribeUtterance(samples);
        if (text && active) {
            state.currentTranscription += (state.currentTranscription ? ' ' : '') + text;
            sendToRenderer('transcription-update', cleanQuestionText(state.currentTranscription, { engine: 'local', final: false }));
            armFallbackTimer();
        }
    } catch (e) {
        console.error('Local transcription failed:', e.message);
        if (/cannot find module|nodejs-whisper/i.test(e.message) && !warnedMissing) {
            warnedMissing = true;
            sendToRenderer('update-status', 'Local transcription unavailable — install nodejs-whisper or switch to cloud');
        }
    } finally {
        transcribing = false;
        if (queue.length > 0) drainQueue();
    }
}

function cleanTranscript(raw) {
    // nodejs-whisper output lines look like "[00:00:00.000 --> 00:00:02.000]  text".
    return String(raw || '')
        .split('\n')
        .map(l => l.replace(/^\s*\[[^\]]*\]\s*/, '').trim())
        .filter(Boolean)
        .join(' ')
        .trim();
}

async function transcribeUtterance(int16) {
    let nodewhisper;
    try {
        ({ nodewhisper } = require('nodejs-whisper'));
    } catch (e) {
        throw new Error('nodejs-whisper not installed');
    }

    const resampled = resample(int16, SRC_RATE, DST_RATE);
    const pcmBuffer = Buffer.from(resampled.buffer, resampled.byteOffset, resampled.byteLength);

    tmpSeq += 1;
    const wavPath = path.join(os.tmpdir(), `jarvis-utt-${Date.now()}-${tmpSeq}.wav`);
    pcmToWav(pcmBuffer, wavPath, DST_RATE, 1, 16);

    try {
        const raw = await nodewhisper(wavPath, {
            modelName: TRANSCRIPTION.localModel,
            autoDownloadModelName: TRANSCRIPTION.localModel, // fetch on first use
            removeWavFileAfterTranscription: true,
            whisperOptions: { outputInText: true, language: 'en' },
        });
        return cleanTranscript(raw);
    } finally {
        try {
            if (fs.existsSync(wavPath)) fs.unlinkSync(wavPath);
        } catch (_) {}
    }
}

module.exports = { start, stop, feed, resample, cleanTranscript };
