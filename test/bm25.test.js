const test = require('node:test');
const assert = require('node:assert');
const bm25 = require('../src/rag/bm25');

const CHUNKS = [
    { id: 'a', text: 'Images live in S3 while metadata lives in a queryable database for governance.' },
    { id: 'b', text: 'Your 90-second intro: a data platform engineer with a product background based in Austin.' },
    { id: 'c', text: 'Kafka and Spark power the real-time fraud detection pipeline with a monitoring dashboard.' },
];

test('tokenize drops stopwords and single characters', () => {
    const tokens = bm25.tokenize('The a of I S3 metadata');
    assert.deepStrictEqual(tokens, ['s3', 'metadata']);
});

test('search ranks the topically matching chunk first', () => {
    const index = bm25.buildIndex(CHUNKS);
    const [top] = bm25.search(index, 'where should image metadata live', 3);
    assert.strictEqual(top.id, 'a');
});

test('search reports how many distinct query terms each hit matched', () => {
    const index = bm25.buildIndex(CHUNKS);
    const hits = bm25.search(index, 'kafka spark', 3);
    assert.strictEqual(hits[0].id, 'c');
    assert.strictEqual(hits[0].matched, 2, 'both query terms occur in chunk c');
});

test('empty query and empty index are safe', () => {
    const index = bm25.buildIndex(CHUNKS);
    assert.deepStrictEqual(bm25.search(index, '', 3), []);
    assert.deepStrictEqual(bm25.search(bm25.buildIndex([]), 'anything', 3), []);
});

test('a query with no corpus overlap returns nothing', () => {
    const index = bm25.buildIndex(CHUNKS);
    assert.deepStrictEqual(bm25.search(index, 'zebra parachute', 3), []);
});
