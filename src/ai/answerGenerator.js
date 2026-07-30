// Answer generation via the free-tier HTTP text model. The live session only
// transcribes; this module turns the accumulated transcript (or a typed
// message) into the formatted answer the user reads, with retry/backoff and
// multi-key fallback. Also owns the silence/turn-complete triggers that decide
// WHEN to answer.

const { GoogleGenAI } = require('@google/genai');
const { state } = require('./state');
const { sendToRenderer } = require('./bridge');
const { sleep, isQuotaGeminiError, isRetryableGeminiError, parseQuotaError } = require('./errors');
const { buildRecentConversationContext, saveConversationTurn } = require('./conversation');
const { getFastSystemPrompt } = require('../utils/prompts');
const { getApiKeysInOrder, recordUsage, getPreferences, getModelUsage, markDailyExhausted, markTempExhausted } = require('../storage');
const { buildKnowledgeContext } = require('../rag/context');
const { MODELS, TIMING } = require('../config/models');

const SILENCE_FALLBACK_MS = TIMING.silenceFallbackMs;

// Cached HTTP client, reused across turns unless the API key changes.
let httpAiClient = null;
let httpAiApiKey = null;

function getHttpAiClient(apiKey) {
    if (!httpAiClient || httpAiApiKey !== apiKey) {
        httpAiClient = new GoogleGenAI({ apiKey });
        httpAiApiKey = apiKey;
    }
    return httpAiClient;
}

function resetHttpAiClient() {
    httpAiClient = null;
    httpAiApiKey = null;
}

// Classify a question so we can route it to the right model. "complex" =
// coding/system-design/behavioral or simply long; everything else is "simple".
function classifyComplexity(question) {
    const t = (question || '').toLowerCase();
    const words = t.split(/\s+/).filter(Boolean).length;
    const technical =
        /\b(algorithm|implement|complexity|optimi[sz]|design|architecture|system|code|coding|function|leetcode|debug|refactor|trade-?off|scal(e|ing|ability)|database|concurren|api|data structure)\b/.test(
            t
        );
    const behavioral = /\b(tell me about a time|describe a (situation|time|challenge)|walk me through|give me an example|conflict|disagreement)\b/.test(t);
    return technical || behavioral || words > 25 ? 'complex' : 'simple';
}

// Choose the model try-order for a question. Simple questions go lite-first
// (fast/cheap); complex go flash-first (higher quality). Then nudge around
// free-tier exhaustion using the usage accountant.
function routeModels(question) {
    const order = classifyComplexity(question) === 'complex' ? [MODELS.flash, MODELS.flashLite] : [MODELS.flashLite, MODELS.flash];

    try {
        const firstOut = getModelUsage(order[0]).exhausted;
        const secondOut = getModelUsage(order[1]).exhausted;
        if (firstOut && !secondOut) return [order[1], order[0]];
    } catch (e) {
        // Accountant unavailable -> just use the type-based order.
    }
    return order;
}

// Models to try for HTTP answers (kept for callers/back-compat).
function getHttpAnswerModelCandidates() {
    return MODELS.answerCandidates;
}

function clearFallbackTimer() {
    if (state.answerSilenceTimer) {
        clearTimeout(state.answerSilenceTimer);
        state.answerSilenceTimer = null;
    }
}

// Called on each piece of interviewer speech. We do NOT answer on short pauses
// (that caused premature, half-question answers). Instead we (re)arm a long
// fallback timer; the candidate's voice cue or the manual hotkey normally fire
// first. The fallback only fires if the candidate stays silent.
function armFallbackTimer() {
    clearFallbackTimer();
    const prefs = getPreferences();
    if (prefs.answerFallbackEnabled === false) return; // user disabled the safety net
    state.answerSilenceTimer = setTimeout(() => {
        state.answerSilenceTimer = null;
        triggerAnswerFromTranscript('silence-fallback');
    }, SILENCE_FALLBACK_MS);
}

// Explicit request to answer now (candidate voice cue or manual hotkey).
function requestAnswer(reason = 'manual') {
    triggerAnswerFromTranscript(reason);
}

// Fire an answer from the accumulated interviewer transcript, if there's a fresh
// question to answer. Shared by the fallback timer, the voice cue, and the hotkey.
function triggerAnswerFromTranscript(reason = 'fallback') {
    clearFallbackTimer();

    const question = state.currentTranscription.trim();
    if (!question || state.isGeneratingAnswer) return;
    if (question === state.lastAnsweredQuestion) return;
    if (question.length < 12) return;

    console.log(`Answering (trigger: ${reason}) — "${question.slice(0, 60)}…"`);
    state.lastAnsweredQuestion = question;
    state.currentTranscription = '';

    sendToRenderer('update-status', 'Thinking...');
    const fastPrompt =
        state.currentFastSystemPrompt || getFastSystemPrompt(state.currentProfile || 'interview', state.currentCustomPrompt || '', true);
    generateAnswerFromQuestion(question, fastPrompt).catch(err => {
        console.error('Error generating answer:', err);
        sendToRenderer('update-status', 'Error generating answer');
    });
}

function quotaExhaustedMessage(untilMs) {
    if (untilMs && untilMs > Date.now()) {
        const mins = Math.max(1, Math.round((untilMs - Date.now()) / 60000));
        const when = mins < 60 ? `~${mins}m` : `~${Math.round(mins / 60)}h`;
        return `Daily free quota reached — resets in ${when}. Add an API key from a different Google Cloud project, or wait.`;
    }
    return 'Free quota reached — wait a bit, or use an API key from a different Google Cloud project.';
}

// Generate a formatted interview answer via the free-tier HTTP text model.
async function generateAnswerFromQuestion(question, systemPrompt) {
    const trimmed = question.trim();
    if (!trimmed) return;

    if (state.isGeneratingAnswer) {
        console.log('Answer generation already in progress, skipping duplicate turn');
        return;
    }

    const apiKeys = getApiKeysInOrder();
    if (apiKeys.length === 0) {
        sendToRenderer('update-status', 'Error: No API key configured');
        return;
    }

    const modelsToTry = routeModels(trimmed);

    // If every candidate model is already known-exhausted, don't make any call —
    // this is what stops the 429 storm across questions.
    if (modelsToTry.every(m => getModelUsage(m).exhausted)) {
        const until = Math.max(0, ...modelsToTry.map(m => getModelUsage(m).exhaustedUntil || 0));
        console.log('All candidate models exhausted; skipping API call.');
        sendToRenderer('update-status', quotaExhaustedMessage(until));
        return;
    }

    state.isGeneratingAnswer = true;
    state.messageBuffer = '';

    console.log(`Model route for "${trimmed.slice(0, 40)}…": ${modelsToTry.join(' -> ')}`);
    const maxAttemptsPerModel = TIMING.maxAttemptsPerModel;
    let lastError = null;

    try {
        // RAG: when enabled, retrieve relevant reference-corpus chunks for this
        // question and put them in the USER turn (NOT the system prompt — that
        // must stay stable so Gemini's implicit cache keeps hitting). Failures
        // here are non-fatal: we just answer without the extra context.
        let knowledgeBlock = '';
        try {
            const prefs = getPreferences();
            if (prefs.ragEnabled) {
                knowledgeBlock = buildKnowledgeContext(trimmed, { topK: prefs.ragTopK });
            }
        } catch (e) {
            console.error('RAG retrieval failed (continuing without it):', e.message);
        }

        const contextPrefix = buildRecentConversationContext();
        const userMessage = `${knowledgeBlock}${contextPrefix}Interviewer: "${trimmed}"\n\nAnswer now as the candidate (bullets, first person).`;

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

                        let fullText = '';
                        let isFirst = true;
                        let usageMetadata = null;
                        for await (const chunk of response) {
                            if (chunk.usageMetadata) usageMetadata = chunk.usageMetadata;
                            const chunkText = chunk.text;
                            if (chunkText) {
                                fullText += chunkText;
                                state.messageBuffer = fullText;
                                sendToRenderer(isFirst ? 'new-response' : 'update-response', fullText);
                                isFirst = false;
                            }
                        }

                        recordUsage(model, {
                            inputTokens: usageMetadata?.promptTokenCount || 0,
                            outputTokens: usageMetadata?.candidatesTokenCount || 0,
                        });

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
                            // Learn from the 429 and back this model off so we
                            // stop hammering. Daily -> until reset; per-minute ->
                            // short backoff. Either way, no retry of this model.
                            const q = parseQuotaError(error);
                            if (q.isDaily || (!q.isPerMinute && q.quotaValue != null)) {
                                markDailyExhausted(model, q.quotaValue);
                                console.log(`${model} daily quota reached (cap ${q.quotaValue ?? '?'}); backing off until reset`);
                            } else {
                                const backoff = q.retryDelayMs || 30000;
                                markTempExhausted(model, Date.now() + backoff);
                                console.log(`${model} rate-limited; backing off ${Math.round(backoff / 1000)}s`);
                            }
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
            // If we ran out because of quota, give the precise message instead of
            // a generic error.
            if (isQuotaGeminiError(lastError) || modelsToTry.every(m => getModelUsage(m).exhausted)) {
                const until = Math.max(0, ...modelsToTry.map(m => getModelUsage(m).exhaustedUntil || 0));
                sendToRenderer('update-status', quotaExhaustedMessage(until));
                return;
            }
            throw lastError || new Error('All models failed');
        }
    } catch (error) {
        console.error('Error generating answer from question:', error);
        const msg = error.message || String(error);
        if (isQuotaGeminiError(error)) {
            sendToRenderer('update-status', quotaExhaustedMessage(0));
        } else if (isRetryableGeminiError(error)) {
            sendToRenderer('update-status', 'Google API is busy — wait a few seconds and speak again');
        } else {
            sendToRenderer('update-status', `Error: ${msg.slice(0, 120)}`);
        }
    } finally {
        state.isGeneratingAnswer = false;
        state.messageBuffer = '';
    }
}

module.exports = {
    generateAnswerFromQuestion,
    armFallbackTimer,
    requestAnswer,
    triggerAnswerFromTranscript,
    getHttpAnswerModelCandidates,
    classifyComplexity,
    routeModels,
    resetHttpAiClient,
};
