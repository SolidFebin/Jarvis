// Minimal OpenAI-compatible chat-completions client (streaming SSE) used for
// the Groq and Cerebras answer legs. Plain fetch — no SDK dependency; both
// providers implement the OpenAI wire protocol.

// Error carrying enough context for the caller to decide quota-vs-transient.
class ProviderHttpError extends Error {
    constructor(status, message, retryAfterMs) {
        super(message);
        this.name = 'ProviderHttpError';
        this.status = status;
        this.retryAfterMs = retryAfterMs || null;
    }
}

function isQuotaProviderError(err) {
    return err instanceof ProviderHttpError && (err.status === 429 || err.status === 413);
}

function isRetryableProviderError(err) {
    if (err instanceof ProviderHttpError) return err.status >= 500 || err.status === 408;
    // Network-level failures (fetch TypeError, socket resets) are retryable.
    return true;
}

// Best-effort backoff duration for a 429/413. Prefers the retry-after header;
// falls back to the "try again in 7m30s" phrasing in provider error messages.
function parseRetryMs(headers, bodyText) {
    const header = headers && headers.get && headers.get('retry-after');
    if (header) {
        const secs = parseFloat(header);
        if (Number.isFinite(secs)) return Math.ceil(secs * 1000);
    }
    const m = String(bodyText || '').match(/try again in\s+(?:(\d+)h)?(?:(\d+)m)?([\d.]+)?s?/i);
    if (m && (m[1] || m[2] || m[3])) {
        const h = parseInt(m[1] || '0', 10);
        const min = parseInt(m[2] || '0', 10);
        const s = parseFloat(m[3] || '0');
        const ms = ((h * 60 + min) * 60 + s) * 1000;
        if (ms > 0) return Math.ceil(ms);
    }
    return null;
}

// Parse one SSE frame body (the JSON after "data: "). Returns { delta, usage }.
function parseSseData(json) {
    let delta = '';
    let usage = null;
    const choice = json.choices && json.choices[0];
    if (choice && choice.delta && typeof choice.delta.content === 'string') {
        delta = choice.delta.content;
    }
    // Standard location (stream_options.include_usage) and Groq's legacy spot.
    if (json.usage) usage = json.usage;
    else if (json.x_groq && json.x_groq.usage) usage = json.x_groq.usage;
    return { delta, usage };
}

// Stream a chat completion. Calls onDelta(fullTextSoFar) as tokens arrive.
// Resolves { text, usage: { inputTokens, outputTokens } }; throws
// ProviderHttpError on non-2xx.
async function streamOpenAIChat({ baseUrl, apiKey, model, systemPrompt, userMessage, extraBody = {}, onDelta }) {
    const body = {
        model,
        stream: true,
        stream_options: { include_usage: true },
        messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userMessage },
        ],
        ...extraBody,
    };

    let res = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(body),
    });

    // Defensive: if a provider rejects stream_options, retry once without it.
    if (res.status === 400) {
        const errText = await res.text();
        if (/stream_options/i.test(errText)) {
            const { stream_options, ...rest } = body;
            res = await fetch(`${baseUrl}/chat/completions`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
                body: JSON.stringify(rest),
            });
        } else {
            throw new ProviderHttpError(400, extractErrorMessage(errText), null);
        }
    }

    if (!res.ok) {
        const errText = await res.text();
        throw new ProviderHttpError(res.status, extractErrorMessage(errText), parseRetryMs(res.headers, errText));
    }

    const decoder = new TextDecoder();
    let buffer = '';
    let text = '';
    let usage = null;

    for await (const chunk of res.body) {
        buffer += decoder.decode(chunk, { stream: true });
        let idx;
        while ((idx = buffer.indexOf('\n')) !== -1) {
            const line = buffer.slice(0, idx).trim();
            buffer = buffer.slice(idx + 1);
            if (!line.startsWith('data:')) continue;
            const data = line.slice(5).trim();
            if (data === '[DONE]') continue;
            try {
                const parsed = parseSseData(JSON.parse(data));
                if (parsed.usage) usage = parsed.usage;
                if (parsed.delta) {
                    text += parsed.delta;
                    if (onDelta) onDelta(text);
                }
            } catch (e) {
                // Partial/garbled frame — skip it rather than kill the stream.
            }
        }
    }

    return {
        text,
        usage: {
            // Fall back to a chars/4 estimate so the accountant still learns.
            inputTokens: usage?.prompt_tokens ?? Math.ceil((systemPrompt.length + userMessage.length) / 4),
            outputTokens: usage?.completion_tokens ?? Math.ceil(text.length / 4),
        },
    };
}

function extractErrorMessage(bodyText) {
    try {
        const parsed = JSON.parse(bodyText);
        return parsed.error?.message || parsed.message || bodyText.slice(0, 200);
    } catch (e) {
        return String(bodyText).slice(0, 200);
    }
}

module.exports = {
    streamOpenAIChat,
    ProviderHttpError,
    isQuotaProviderError,
    isRetryableProviderError,
    parseSseData,
    parseRetryMs,
};
