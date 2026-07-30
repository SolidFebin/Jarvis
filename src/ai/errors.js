// Gemini error classification + small async helpers shared by the answer and
// vision paths.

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

// Pull structured info out of a Gemini 429. The error body tells us the real
// per-model cap (quotaValue), whether it's a per-day or per-minute limit, and a
// suggested retry delay.
function parseQuotaError(error) {
    const msg = error?.message || String(error || '');
    const quota = msg.match(/"quotaValue":\s*"?(\d+)"?/);
    const retry = msg.match(/"retryDelay":\s*"(\d+(?:\.\d+)?)s"/) || msg.match(/retry in ([\d.]+)s/i);
    return {
        quotaValue: quota ? parseInt(quota[1], 10) : null,
        retryDelayMs: retry ? Math.round(parseFloat(retry[1]) * 1000) : null,
        isDaily: /PerDay|RequestsPerDay|free_tier_requests/i.test(msg),
        isPerMinute: /PerMinute|RequestsPerMinute/i.test(msg),
    };
}

module.exports = { sleep, isQuotaGeminiError, isRetryableGeminiError, parseQuotaError };
