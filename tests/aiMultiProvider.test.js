'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const GeminiProvider = require('../ai/providers/gemini.provider');
const ProviderFactory = require('../ai/providers/provider.factory');
const { resetProviderHealth, recordFailure } = require('../ai/providers/providerHealth');

test('GeminiProvider reports missing GEMINI_API_KEY as 503 AI_PROVIDER_NOT_CONFIGURED', () => {
  const prev = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  try {
    assert.throws(() => new GeminiProvider(), (err) => {
      assert.equal(err.code, 'AI_PROVIDER_NOT_CONFIGURED');
      assert.equal(err.statusCode, 503);
      return true;
    });
  } finally {
    if (prev === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prev;
  }
});

test('GeminiProvider parses completion, toolCalls, and embeddings via fetch', async () => {
  const prevKey = process.env.GEMINI_API_KEY;
  const origFetch = global.fetch;
  process.env.GEMINI_API_KEY = 'test-gemini-key';
  resetProviderHealth();

  try {
    global.fetch = async (url) => {
      if (String(url).includes(':embedContent')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ embedding: { values: [0.1, 0.2, 0.3] } }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [{
            content: {
              parts: [
                { text: 'Analysis ready.' },
                { functionCall: { name: 'get_jobs', args: { status: 'open' } } },
              ],
            },
          }],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
        }),
      };
    };

    const provider = new GeminiProvider();
    const completion = await provider.generateCompletion({
      messages: [{ role: 'system', content: 'Be helpful.' }, { role: 'user', content: 'Check open jobs' }],
      task: 'general',
    });
    assert.equal(completion.provider, 'gemini');
    assert.equal(completion.content, 'Analysis ready.');
    assert.equal(completion.toolCalls.length, 1);
    assert.equal(completion.toolCalls[0].function.name, 'get_jobs');
    assert.equal(completion.usage.total_tokens, 15);

    const emb = await provider.generateEmbedding({ text: 'CNC alarm 1001' });
    assert.equal(emb.model, 'gemini-embedding-001');
    assert.deepEqual(emb.embedding, [0.1, 0.2, 0.3]);
    assert.equal(emb.dimensions, 3);
  } finally {
    global.fetch = origFetch;
    if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevKey;
    resetProviderHealth();
  }
});

test('ProviderFactory.getProviderForTask falls back to Groq when Gemini circuit is open', () => {
  const prevGemini = process.env.GEMINI_API_KEY;
  const prevGroq = process.env.GROQ_API_KEY;
  process.env.GEMINI_API_KEY = 'test-gemini';
  process.env.GROQ_API_KEY = 'test-groq';
  resetProviderHealth();

  try {
    for (let i = 0; i < 5; i += 1) recordFailure('gemini', 'HTTP_503');
    const selected = ProviderFactory.getProviderForTask({ task: 'general', planTier: 'enterprise', requiresLongContext: true });
    assert.equal(selected.name, 'Groq');
  } finally {
    resetProviderHealth();
    if (prevGemini === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevGemini;
    if (prevGroq === undefined) delete process.env.GROQ_API_KEY;
    else process.env.GROQ_API_KEY = prevGroq;
  }
});
