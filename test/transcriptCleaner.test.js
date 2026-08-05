// The cleaner reads the knowledge store + preferences for its correction
// vocabulary, so point the config dir at a throwaway location before requiring
// anything that touches storage.
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const tmpConfig = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-test-'));
process.env.JARVIS_CONFIG_DIR = tmpConfig;

const test = require('node:test');
const assert = require('node:assert');
const storage = require('../src/storage');
const { cleanTranscript } = require('../src/ai/transcriptCleaner');

// Domain vocabulary the respell stage corrects against.
storage.setPreferences({
    customPrompt: 'Experience with AWS, S3, Athena, Glue, DynamoDB, Kubernetes, Kafka, Spark streaming and biometric metadata governance.',
});

test('removes fillers, stutters, and bracketed noise', () => {
    const out = cleanTranscript('Um, uh, tell me about about yourself [MUSIC]', { engine: 'cloud' });
    assert.strictEqual(out, 'tell me about yourself');
});

test('collapses repeated phrases across a stutter comma', () => {
    const out = cleanTranscript('So how would you organize, organize millions of images?', { engine: 'cloud' });
    assert.strictEqual(out, 'So how would you organize millions of images?');
});

test('respells misheard domain terms using the corpus vocabulary', () => {
    const out = cleanTranscript('How would you use kubernetis and Athina for the archive?', { engine: 'cloud' });
    assert.match(out, /Kubernetes/);
    assert.match(out, /Athena/);
});

test('does not corrupt ordinary English near domain terms', () => {
    const out = cleanTranscript('I want to form a new team, is that a role you would take?', { engine: 'cloud' });
    assert.strictEqual(out, 'I want to form a new team, is that a role you would take?');
});

test('leaves the in-flight last word alone while streaming', () => {
    const partial = cleanTranscript('tell me about kuberneti', { engine: 'cloud', final: false });
    const complete = cleanTranscript('tell me about kuberneti', { engine: 'cloud', final: true });
    assert.strictEqual(partial, 'tell me about kuberneti');
    assert.match(complete, /Kubernetes/);
});

test('drops Whisper hallucination phrases only in local mode', () => {
    const question = 'Thanks for watching. How would you delete biometric data?';
    assert.strictEqual(cleanTranscript(question, { engine: 'local' }), 'How would you delete biometric data?');
    assert.match(cleanTranscript(question, { engine: 'cloud' }), /^Thanks for watching\./);
});

test('empty and whitespace input return empty string', () => {
    assert.strictEqual(cleanTranscript('', { engine: 'cloud' }), '');
    assert.strictEqual(cleanTranscript('   \n ', { engine: 'cloud' }), '');
});

test('repeated identical input is served from cache with identical output', () => {
    const input = 'Um, how do you secure aws pipelines?';
    assert.strictEqual(cleanTranscript(input, { engine: 'cloud' }), cleanTranscript(input, { engine: 'cloud' }));
});

test.after(() => fs.rmSync(tmpConfig, { recursive: true, force: true }));
