const test = require('node:test');
const assert = require('node:assert');
const { createVadGate } = require('../src/renderer/vad');

const CFG = { rmsThreshold: 500, hangoverMs: 300, prerollChunks: 2, chunkMs: 100 };
const LOUD = 900;
const QUIET = 100;

test('idle silence is dropped', () => {
    const gate = createVadGate(CFG);
    for (let i = 0; i < 10; i++) {
        assert.deepStrictEqual(gate.push(`s${i}`, QUIET), []);
    }
});

test('speech onset flushes buffered pre-roll so the first syllable survives', () => {
    const gate = createVadGate(CFG);
    gate.push('quiet-1', QUIET);
    gate.push('quiet-2', QUIET);
    const out = gate.push('speech', LOUD);
    assert.deepStrictEqual(out, ['quiet-1', 'quiet-2', 'speech']);
});

test('pre-roll is bounded to the configured chunk count', () => {
    const gate = createVadGate(CFG);
    for (let i = 0; i < 8; i++) gate.push(`q${i}`, QUIET);
    const out = gate.push('speech', LOUD);
    assert.strictEqual(out.length, CFG.prerollChunks + 1);
    assert.deepStrictEqual(out, ['q6', 'q7', 'speech']);
});

test('hangover keeps streaming briefly after speech stops, then closes', () => {
    const gate = createVadGate(CFG);
    gate.push('speech', LOUD);

    // 300ms hangover at 100ms/chunk => trailing chunks still stream.
    assert.deepStrictEqual(gate.push('tail-1', QUIET), ['tail-1']);
    assert.deepStrictEqual(gate.push('tail-2', QUIET), ['tail-2']);
    assert.deepStrictEqual(gate.push('tail-3', QUIET), ['tail-3']);

    // Past the hangover window the gate closes again.
    assert.deepStrictEqual(gate.push('tail-4', QUIET), []);
});

test('speech resuming during hangover does not re-emit pre-roll', () => {
    const gate = createVadGate(CFG);
    gate.push('speech-1', LOUD);
    gate.push('gap', QUIET);
    assert.deepStrictEqual(gate.push('speech-2', LOUD), ['speech-2']);
});
