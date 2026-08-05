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
const {
    getApiKeysInOrder,
    recordUsage,
    getPreferences,
    getModelUsage,
    markDailyExhausted,
    markTempExhausted,
    getProviderApiKey,
    registerClearHandler,
} = require('../storage');
const { buildKnowledgeContext } = require('../rag/context');
const { cleanTranscript } = require('./transcriptCleaner');
const { streamOpenAIChat, isQuotaProviderError, isRetryableProviderError } = require('./providers');
const { MODELS, TIMING, PROVIDERS, ANSWER_CHAIN, LEAN_PROMPT_MAX_CHARS } = require('../config/models');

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

// After a data wipe the cached client still holds the deleted API key.
registerClearHandler(resetHttpAiClient);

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
    // Manual trigger mode: NEVER auto-answer. The transcript just accumulates
    // until the user explicitly asks (hotkey / double-tap Space / UI button).
    if (prefs.triggerMode === 'manual') return;
    if (prefs.answerFallbackEnabled === false) return; // user disabled the safety net
    state.answerSilenceTimer = setTimeout(() => {
        state.answerSilenceTimer = null;
        triggerAnswerFromTranscript('silence-fallback');
    }, SILENCE_FALLBACK_MS);
}

// Explicit request to answer now (candidate voice cue or manual hotkey).
function requestAnswer(reason = 'manual') {
    // In manual mode only the user's explicit action may fire an answer —
    // ignore the mic voice-onset cue (it false-triggers on backchannels like
    // "mm-hmm", coughs, or speaker bleed, answering half a question).
    if (reason === 'candidate-cue' && getPreferences().triggerMode === 'manual') return;
    triggerAnswerFromTranscript(reason);
}

// Fire an answer from the accumulated interviewer transcript, if there's a fresh
// question to answer. Shared by the fallback timer, the voice cue, and the hotkey.
function triggerAnswerFromTranscript(reason = 'fallback') {
    clearFallbackTimer();

    // Clean the raw ASR text (fillers, stutters, corpus-aware respelling)
    // before it becomes the question — this is also what RAG retrieval sees.
    const engine = getPreferences().transcriptionMode === 'local' ? 'local' : 'cloud';
    const question = cleanTranscript(state.currentTranscription, { engine, final: true }).trim();
    if (!question || state.isGeneratingAnswer) return;
    if (question === state.lastAnsweredQuestion) return;
    if (question.length < 12) return;

    console.log(`Answering (trigger: ${reason}) — "${question.slice(0, 60)}…"`);
    const rawTranscript = state.currentTranscription;
    state.lastAnsweredQuestion = question;
    state.currentTranscription = '';
    sendToRenderer('transcription-update', '');

    // If generation fails on every provider, put the question back so the user
    // can simply trigger again — previously the transcript was already gone and
    // the retry silently did nothing.
    const restoreTranscript = () => {
        if (!state.currentTranscription) {
            state.currentTranscription = rawTranscript;
            state.lastAnsweredQuestion = '';
            sendToRenderer('transcription-update', cleanTranscript(rawTranscript, { engine, final: false }));
        }
    };

    sendToRenderer('update-status', 'Thinking...');
    const fastPrompt =
        state.currentFastSystemPrompt || getFastSystemPrompt(state.currentProfile || 'interview', state.currentCustomPrompt || '', true);
    generateAnswerFromQuestion(question, fastPrompt)
        .then(result => {
            if (result === false) restoreTranscript();
        })
        .catch(err => {
            console.error('Error generating answer:', err);
            restoreTranscript();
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

// ---------- OpenAI-compatible legs (Groq / Cerebras) ----------

// Lean system prompt for small-TPM providers: the custom prompt (resume/JD/
// notes, ~8K tokens in full) is trimmed so a request fits Groq's 8K-token
// minute window. The trimmed tail lives in the RAG store and is retrieved
// per-question via the knowledge block instead. Gemini keeps the full prompt.
let leanPromptCache = { source: null, prompt: '' };

function buildLeanSystemPrompt() {
    const custom = state.currentCustomPrompt || '';
    // The prompt only changes when the custom context changes (once per
    // session), so don't rebuild ~6KB of string on every answer.
    if (leanPromptCache.source === custom) return leanPromptCache.prompt;

    let trimmedCustom = custom;
    if (custom.length > LEAN_PROMPT_MAX_CHARS) {
        const cut = custom.lastIndexOf('\n\n', LEAN_PROMPT_MAX_CHARS);
        trimmedCustom =
            custom.slice(0, cut > LEAN_PROMPT_MAX_CHARS / 2 ? cut : LEAN_PROMPT_MAX_CHARS) +
            '\n\n[Additional background trimmed — rely on the "Relevant reference material" block when present.]';
    }
    // googleSearchEnabled = false: these providers have no search tool, so the
    // "ALWAYS use Google search" section is both wasted tokens and an
    // instruction the model cannot satisfy.
    const prompt = getFastSystemPrompt(state.currentProfile || 'interview', trimmedCustom, false);
    leanPromptCache = { source: custom, prompt };
    return prompt;
}

// Try one Groq/Cerebras leg of the chain. Returns true when an answer was
// fully streamed to the renderer.
async function tryOpenAICompatLeg(leg, systemPrompt, userMessage, question, failures) {
    const providerCfg = PROVIDERS[leg.provider];
    const apiKey = getProviderApiKey(providerCfg.keyCredential);
    if (!apiKey) return false; // leg not configured — skip silently

    const label = `${providerCfg.name} ${leg.model}`;
    try {
        if (getModelUsage(leg.model).exhausted) {
            console.log(`${label} exhausted/backing off — skipping`);
            return false;
        }
    } catch (e) {
        // Accountant unavailable — just try the call.
    }

    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            if (attempt > 0) await sleep(600);
            console.log(`Generating answer via ${label} (attempt ${attempt + 1})...`);
            sendToRenderer('update-status', 'Thinking...');

            let isFirst = true;
            const result = await streamOpenAIChat({
                baseUrl: providerCfg.baseUrl,
                apiKey,
                model: leg.model,
                systemPrompt,
                userMessage,
                extraBody: leg.extraBody || {},
                onDelta: full => {
                    state.messageBuffer = full;
                    sendToRenderer(isFirst ? 'new-response' : 'update-response', full);
                    isFirst = false;
                },
            });

            recordUsage(leg.model, result.usage);

            if (result.text.trim() === '') {
                console.log(`${label} returned empty text — trying next leg`);
                return false;
            }

            sendToRenderer('update-response', result.text);
            saveConversationTurn(question, result.text);
            console.log(`Answer generated successfully via ${label}`);
            sendToRenderer('update-status', 'Listening...');
            return true;
        } catch (error) {
            console.error(`Error with ${label} (attempt ${attempt + 1}):`, error.message || error);
            failures.push({ label, error });

            if (isQuotaProviderError(error)) {
                // 429/413: honor retry-after (works for minute AND day windows —
                // Groq/Cerebras use rolling resets, not UTC midnight).
                const backoff = error.retryAfterMs || 60000;
                markTempExhausted(leg.model, Date.now() + backoff);
                console.log(`${label} rate-limited; backing off ${Math.round(backoff / 1000)}s — trying next leg`);
                return false;
            }
            if (!isRetryableProviderError(error)) {
                console.log(`${label} failed (${error.status || 'error'}) — trying next leg`);
                return false;
            }
            // Transient (5xx / network): retry once, then fall through the chain.
        }
    }
    return false;
}

// ---------- Gemini leg (existing multi-key flash/flash-lite logic) ----------

async function tryGeminiLeg(trimmed, systemPrompt, userMessage, failures) {
    const apiKeys = getApiKeysInOrder();
    if (apiKeys.length === 0) return false;

    const modelsToTry = routeModels(trimmed);

    // If every Gemini model is already known-exhausted, skip the leg without
    // making any call — this is what stops the 429 storm across questions.
    if (modelsToTry.every(m => getModelUsage(m).exhausted)) {
        console.log('Gemini models exhausted — skipping leg.');
        return false;
    }

    console.log(`Gemini route for "${trimmed.slice(0, 40)}…": ${modelsToTry.join(' -> ')}`);
    const maxAttemptsPerModel = TIMING.maxAttemptsPerModel;
    let lastError = null;
    let succeeded = false;

    try {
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
    } catch (error) {
        lastError = error;
        console.error('Gemini leg error:', error.message || error);
    }

    if (!succeeded && lastError) failures.push({ label: 'Gemini', error: lastError });
    return succeeded;
}

// ---------- Chain walker ----------

// Every model in the chain, for "when does something free up" reporting.
function chainModels() {
    return [MODELS.groqPrimary, MODELS.cerebrasPrimary, ...MODELS.answerCandidates, MODELS.groqLlama70b, MODELS.groqLlama8b];
}

// Generate a formatted interview answer by walking the free-provider chain:
// Groq gpt-oss-120b → Cerebras → Gemini (flash-lite/flash, multi-key) →
// Groq llama-3.3-70b → Groq llama-3.1-8b. Legs without keys are skipped;
// exhausted legs are skipped without an API call.
// Resolves true when an answer was produced, false when every leg failed (the
// caller uses that to restore the question so it isn't lost).
async function generateAnswerFromQuestion(question, systemPrompt) {
    const trimmed = question.trim();
    if (!trimmed) return false;

    if (state.isGeneratingAnswer) {
        console.log('Answer generation already in progress, skipping duplicate turn');
        return false;
    }

    state.isGeneratingAnswer = true;
    state.messageBuffer = '';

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
        const leanSystemPrompt = buildLeanSystemPrompt();

        const failures = [];
        for (const leg of ANSWER_CHAIN) {
            const ok =
                leg.provider === 'gemini'
                    ? await tryGeminiLeg(trimmed, systemPrompt, userMessage, failures)
                    : await tryOpenAICompatLeg(leg, leanSystemPrompt, userMessage, trimmed, failures);
            if (ok) return true;
        }

        // Nothing worked. Distinguish "no keys at all" / quota / real error.
        const anyKeyConfigured =
            getApiKeysInOrder().length > 0 || Object.values(PROVIDERS).some(p => getProviderApiKey(p.keyCredential));
        if (!anyKeyConfigured) {
            sendToRenderer('update-status', 'Error: No API key configured');
            return false;
        }

        const quotaFailure = failures.some(f => isQuotaProviderError(f.error) || isQuotaGeminiError(f.error));
        const nonQuota = failures.find(f => !(isQuotaProviderError(f.error) || isQuotaGeminiError(f.error)));
        if (!quotaFailure && nonQuota) {
            const msg = nonQuota.error.message || String(nonQuota.error);
            sendToRenderer('update-status', `Error (${nonQuota.label}): ${msg.slice(0, 100)}`);
            return false;
        }

        let until = 0;
        for (const m of chainModels()) {
            try {
                until = Math.max(until, getModelUsage(m).exhaustedUntil || 0);
            } catch (e) {
                // ignore accountant errors here
            }
        }
        console.log('All chain legs exhausted or failed.');
        sendToRenderer('update-status', quotaExhaustedMessage(until));
        return false;
    } catch (error) {
        console.error('Error generating answer from question:', error);
        const msg = error.message || String(error);
        if (isQuotaGeminiError(error)) {
            sendToRenderer('update-status', quotaExhaustedMessage(0));
        } else if (isRetryableGeminiError(error)) {
            sendToRenderer('update-status', 'Provider busy — wait a few seconds and speak again');
        } else {
            sendToRenderer('update-status', `Error: ${msg.slice(0, 120)}`);
        }
        return false;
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
    classifyComplexity,
    routeModels,
    resetHttpAiClient,
};
