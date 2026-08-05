const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const {
    streamOpenAIChat,
    isQuotaProviderError,
    isRetryableProviderError,
    parseSseData,
    parseRetryMs,
    ProviderHttpError,
} = require('../src/ai/providers');

function sse(obj) {
    return `data: ${JSON.stringify(obj)}\n\n`;
}

// Mock provider speaking the OpenAI streaming protocol.
function startMockServer() {
    return new Promise(resolve => {
        const server = http.createServer((req, res) => {
            let body = '';
            req.on('data', d => (body += d));
            req.on('end', () => {
                const { model } = JSON.parse(body);
                if (model === 'mock-429') {
                    res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '42' });
                    res.end(JSON.stringify({ error: { message: 'Rate limit reached. Please try again in 7m30s.' } }));
                    return;
                }
                if (model === 'mock-500') {
                    res.writeHead(500, { 'content-type': 'application/json' });
                    res.end(JSON.stringify({ error: { message: 'upstream boom' } }));
                    return;
                }
                res.writeHead(200, { 'content-type': 'text/event-stream' });
                res.write(sse({ choices: [{ delta: { content: 'Hello ' } }] }));
                res.write(sse({ choices: [{ delta: { content: 'world' } }] }));
                if (model === 'mock-xgroq') {
                    res.write(sse({ choices: [{ delta: {} }], x_groq: { usage: { prompt_tokens: 111, completion_tokens: 22 } } }));
                } else {
                    res.write(sse({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 20 } }));
                }
                res.write('data: [DONE]\n\n');
                res.end();
            });
        });
        server.listen(0, () => resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}` }));
    });
}

test('streams deltas cumulatively and reports usage', async t => {
    const { server, baseUrl } = await startMockServer();
    t.after(() => server.close());

    const deltas = [];
    const result = await streamOpenAIChat({
        baseUrl,
        apiKey: 'k',
        model: 'mock-ok',
        systemPrompt: 'sys',
        userMessage: 'q',
        onDelta: text => deltas.push(text),
    });

    assert.strictEqual(result.text, 'Hello world');
    assert.deepStrictEqual(deltas, ['Hello ', 'Hello world']);
    assert.deepStrictEqual(result.usage, { inputTokens: 100, outputTokens: 20 });
});

test("reads Groq's legacy x_groq.usage location", async t => {
    const { server, baseUrl } = await startMockServer();
    t.after(() => server.close());

    const result = await streamOpenAIChat({ baseUrl, apiKey: 'k', model: 'mock-xgroq', systemPrompt: 's', userMessage: 'q' });
    assert.deepStrictEqual(result.usage, { inputTokens: 111, outputTokens: 22 });
});

test('429 surfaces as a quota error carrying retry-after', async t => {
    const { server, baseUrl } = await startMockServer();
    t.after(() => server.close());

    await assert.rejects(
        () => streamOpenAIChat({ baseUrl, apiKey: 'k', model: 'mock-429', systemPrompt: 's', userMessage: 'q' }),
        error => {
            assert.strictEqual(error.status, 429);
            assert.strictEqual(error.retryAfterMs, 42000);
            assert.ok(isQuotaProviderError(error));
            return true;
        }
    );
});

test('5xx is retryable, 4xx is not', () => {
    assert.ok(isRetryableProviderError(new ProviderHttpError(503, 'unavailable')));
    assert.ok(!isRetryableProviderError(new ProviderHttpError(400, 'bad request')));
    // Network-level failures carry no status and must stay retryable.
    assert.ok(isRetryableProviderError(new TypeError('fetch failed')));
});

test('retry delay falls back to parsing the message text', () => {
    assert.strictEqual(parseRetryMs(new Map(), 'Please try again in 7m30s.'), 450000);
    assert.strictEqual(parseRetryMs(new Map(), 'no delay mentioned'), null);
});

test('malformed SSE frames do not throw', () => {
    assert.deepStrictEqual(parseSseData({}), { delta: '', usage: null });
    assert.deepStrictEqual(parseSseData({ choices: [{}] }), { delta: '', usage: null });
});
