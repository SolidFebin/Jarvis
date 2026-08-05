// Screenshot / coding-question analysis via the HTTP vision model. Streams the
// answer to the renderer and records usage; falls back across API keys on quota.

const { GoogleGenAI } = require('@google/genai');
const { sendToRenderer } = require('./bridge');
const { isQuotaGeminiError, parseQuotaError } = require('./errors');
const { saveScreenAnalysis } = require('./conversation');
const { getAvailableModel, getApiKeysInOrder, recordUsage, markDailyExhausted, markTempExhausted, getModelUsage } = require('../storage');

async function sendImageToGeminiHttp(base64Data, prompt) {
    const model = getAvailableModel();
    const apiKeys = getApiKeysInOrder();
    if (apiKeys.length === 0) {
        return { success: false, error: 'No API key configured' };
    }

    // Respect what the accountant already learned from the answer path —
    // this used to keep hammering a model known to be out of quota.
    if (getModelUsage(model).exhausted) {
        const msg = 'Daily quota reached for screen analysis — try again after reset';
        sendToRenderer('update-status', msg);
        return { success: false, error: msg };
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
                // Match the answer path: no extended thinking, so a coding
                // screenshot streams its first tokens immediately.
                config: { thinkingConfig: { thinkingBudget: 0 } },
            });

            let fullText = '';
            let isFirst = true;
            let usageMetadata = null;
            for await (const chunk of response) {
                if (chunk.usageMetadata) usageMetadata = chunk.usageMetadata;
                const chunkText = chunk.text;
                if (chunkText) {
                    fullText += chunkText;
                    sendToRenderer(isFirst ? 'new-response' : 'update-response', fullText);
                    isFirst = false;
                }
            }

            recordUsage(model, {
                inputTokens: usageMetadata?.promptTokenCount || 0,
                outputTokens: usageMetadata?.candidatesTokenCount || 0,
            });

            console.log(`Image response completed from ${model}`);
            saveScreenAnalysis(prompt, fullText, model);

            return { success: true, text: fullText, model: model };
        } catch (error) {
            lastError = error;
            console.error('Error sending image to Gemini HTTP:', error);
            if (isQuotaGeminiError(error)) {
                // Teach the shared accountant so the answer path stops trying
                // this model too (previously only answers recorded exhaustion).
                const q = parseQuotaError(error);
                if (q.isDaily || (!q.isPerMinute && q.quotaValue != null)) {
                    markDailyExhausted(model, q.quotaValue);
                } else {
                    markTempExhausted(model, Date.now() + (q.retryDelayMs || 30000));
                }
                if (keyIndex < apiKeys.length - 1) continue;
            }
            return { success: false, error: error.message };
        }
    }

    return { success: false, error: lastError?.message || 'All API keys failed' };
}

module.exports = { sendImageToGeminiHttp };
