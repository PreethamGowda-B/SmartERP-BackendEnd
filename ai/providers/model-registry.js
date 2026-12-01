'use strict';

// Curated models currently executed through Groq. Keep external IDs here so
// routing and fallback policy have one auditable source of truth.
const MODELS = Object.freeze({
  general: Object.freeze({
    provider: 'groq',
    modelId: 'openai/gpt-oss-20b',
    capabilities: Object.freeze(['text', 'tool_use', 'structured_output', 'streaming']),
    contextWindow: 131072,
    inputCostPer1M: 0.10,
    outputCostPer1M: 0.50,
    fallback: 'reasoning',
    active: true,
  }),
  reasoning: Object.freeze({
    provider: 'groq',
    modelId: 'openai/gpt-oss-120b',
    capabilities: Object.freeze(['text', 'reasoning', 'tool_use', 'structured_output', 'streaming']),
    contextWindow: 131072,
    inputCostPer1M: 0.15,
    outputCostPer1M: 0.75,
    fallback: 'general',
    active: true,
  }),
  // Groq currently lists Qwen 3.8 27B as a preview model with vision inputs.
  // Keep it isolated to image-capable requests and never use it as a text fallback.
  vision: Object.freeze({
    provider: 'groq',
    modelId: 'qwen/qwen3.8-27b',
    capabilities: Object.freeze(['text', 'vision']),
    contextWindow: 32768,
    inputCostPer1M: 0.25,
    outputCostPer1M: 0.50,
    fallback: null,
    active: true,
  }),
});

// Extended multi-provider model catalog (verified against official Groq & Gemini docs).
const EXTENDED_MODELS = Object.freeze({
  ...MODELS,
  groq_llama_70b: Object.freeze({
    provider: 'groq',
    modelId: 'llama-3.3-70b-versatile',
    capabilities: Object.freeze(['text', 'tool_use', 'structured_output', 'streaming']),
    contextWindow: 131072,
    inputCostPer1M: 0.59,
    outputCostPer1M: 0.79,
    fallback: 'reasoning',
    active: true,
  }),
  gemini_flash: Object.freeze({
    provider: 'gemini',
    modelId: 'gemini-2.5-flash',
    capabilities: Object.freeze(['text', 'vision', 'tool_use', 'structured_output', 'streaming', 'long_context']),
    contextWindow: 1048576,
    inputCostPer1M: 0.15,
    outputCostPer1M: 0.60,
    fallback: 'general',
    active: true,
  }),
  gemini_pro: Object.freeze({
    provider: 'gemini',
    modelId: 'gemini-2.5-pro',
    capabilities: Object.freeze(['text', 'reasoning', 'vision', 'tool_use', 'structured_output', 'streaming', 'long_context']),
    contextWindow: 1048576,
    inputCostPer1M: 1.25,
    outputCostPer1M: 10.00,
    fallback: 'gemini_flash',
    active: true,
  }),
  gemini_embedding: Object.freeze({
    provider: 'gemini',
    modelId: 'gemini-embedding-001',
    capabilities: Object.freeze(['embeddings']),
    contextWindow: 2048,
    inputCostPer1M: 0.00,
    outputCostPer1M: 0.00,
    fallback: null,
    active: true,
  }),
});

function resolveModel(alias = 'reasoning') {
  const model = MODELS[alias] || EXTENDED_MODELS[alias];
  if (!model?.active) {
    const error = new Error('The requested AI model capability is not configured.');
    error.code = 'AI_MODEL_NOT_CONFIGURED';
    error.statusCode = 503;
    throw error;
  }
  return model;
}

function routeTask({ task = 'general', modelOverride = null, planTier = null, requiresLongContext = false } = {}) {
  if (modelOverride) {
    const match = Object.entries(EXTENDED_MODELS).find(([, entry]) => entry.modelId === modelOverride);
    if (match) return { alias: match[0], ...match[1] };
    const error = new Error('The requested model is not in the approved model registry.');
    error.code = 'AI_MODEL_NOT_CONFIGURED';
    error.statusCode = 503;
    throw error;
  }

  // Long-context document or Pro multimodal tasks prefer Gemini when configured
  const geminiConfigured = Boolean((process.env.GEMINI_API_KEY || '').trim());
  if (geminiConfigured && (requiresLongContext || (task === 'reasoning' && planTier === 'enterprise' && process.env.AI_PREFER_GEMINI_FOR_PRO === 'true'))) {
    const alias = task === 'reasoning' ? 'gemini_pro' : 'gemini_flash';
    return { alias, ...resolveModel(alias) };
  }

  const alias = task === 'general' ? 'general' : task === 'vision' ? 'vision' : 'reasoning';
  return { alias, ...resolveModel(alias) };
}

function estimateTokenCostUsd({ modelId, promptTokens = 0, completionTokens = 0 }) {
  const entry = Object.values(EXTENDED_MODELS).find((m) => m.modelId === modelId);
  if (!entry) return 0;
  const inputCost = (Number(promptTokens) / 1_000_000) * (entry.inputCostPer1M || 0);
  const outputCost = (Number(completionTokens) / 1_000_000) * (entry.outputCostPer1M || 0);
  return Number((inputCost + outputCost).toFixed(6));
}

function listRegisteredModels() {
  return Object.entries(EXTENDED_MODELS).map(([alias, entry]) => ({
    alias,
    provider: entry.provider,
    modelId: entry.modelId,
    capabilities: [...entry.capabilities],
    contextWindow: entry.contextWindow,
    inputCostPer1M: entry.inputCostPer1M,
    outputCostPer1M: entry.outputCostPer1M,
    active: entry.active,
  }));
}

module.exports = {
  MODELS,
  EXTENDED_MODELS,
  resolveModel,
  routeTask,
  estimateTokenCostUsd,
  listRegisteredModels,
};
