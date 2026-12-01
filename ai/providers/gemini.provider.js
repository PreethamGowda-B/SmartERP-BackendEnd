'use strict';

const BaseAIProvider = require('./provider.interface');
const { routeTask } = require('./model-registry');
const { withOutboundOperation } = require('../../utils/outboundBandwidth');
const { recordSuccess, recordFailure, isProviderAvailable } = require('./providerHealth');

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const DEFAULT_TIMEOUT_MS = 12000;

function toGeminiParts(content) {
  if (typeof content === 'string') {
    return content ? [{ text: content }] : [];
  }
  if (!Array.isArray(content)) return [];
  const parts = [];
  for (const part of content) {
    if (part?.type === 'text' && typeof part.text === 'string') {
      parts.push({ text: part.text });
    } else if (part?.type === 'image_url' && typeof part?.image_url?.url === 'string') {
      const match = part.image_url.url.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]+={0,2})$/i);
      if (match) {
        parts.push({
          inlineData: {
            mimeType: match[1].toLowerCase(),
            data: match[2],
          },
        });
      }
    }
  }
  return parts;
}

function toGeminiPayload({ messages = [], tools = [], temperature = 0.2 }) {
  const systemTexts = [];
  const contents = [];

  for (const msg of messages) {
    if (!msg) continue;
    if (msg.role === 'system') {
      if (typeof msg.content === 'string' && msg.content.trim()) {
        systemTexts.push(msg.content);
      }
      continue;
    }
    if (msg.role === 'tool') {
      contents.push({
        role: 'user',
        parts: [{
          functionResponse: {
            name: msg.name || 'erp_tool',
            response: { result: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content || {}) },
          },
        }],
      });
      continue;
    }

    const role = msg.role === 'assistant' ? 'model' : 'user';
    const parts = toGeminiParts(msg.content);
    if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
      for (const tc of msg.tool_calls) {
        let parsedArgs = {};
        try {
          parsedArgs = typeof tc.function?.arguments === 'string'
            ? JSON.parse(tc.function.arguments || '{}')
            : (tc.function?.arguments || {});
        } catch {
          parsedArgs = {};
        }
        parts.push({
          functionCall: {
            name: tc.function?.name,
            args: parsedArgs,
          },
        });
      }
    }
    if (parts.length > 0) contents.push({ role, parts });
  }

  const body = {
    contents,
    generationConfig: {
      temperature,
      maxOutputTokens: Number(process.env.GEMINI_MAX_TOKENS || 2048),
    },
  };

  if (systemTexts.length > 0) {
    body.systemInstruction = { parts: [{ text: systemTexts.join('\n\n') }] };
  }

  if (Array.isArray(tools) && tools.length > 0) {
    body.tools = [{
      functionDeclarations: tools
        .filter((t) => t?.function?.name)
        .map((t) => ({
          name: t.function.name,
          description: t.function.description || '',
          parameters: t.function.parameters || { type: 'OBJECT', properties: {} },
        })),
    }];
  }

  return body;
}

class GeminiProvider extends BaseAIProvider {
  constructor() {
    super('Gemini');
    const apiKey = (process.env.GEMINI_API_KEY || '').trim();
    if (!apiKey) {
      const error = new Error('The Gemini AI provider is not configured.');
      error.code = 'AI_PROVIDER_NOT_CONFIGURED';
      error.statusCode = 503;
      throw error;
    }
    this.apiKey = apiKey;
    this.defaultModel = 'gemini-2.5-flash';
  }

  getCapabilities() {
    return {
      text: true,
      structuredOutput: true,
      toolUse: true,
      vision: true,
      streaming: true,
      embeddings: true,
    };
  }

  async healthCheck() {
    return {
      provider: 'gemini',
      configured: Boolean((process.env.GEMINI_API_KEY || '').trim()),
      healthy: isProviderAvailable('gemini'),
      defaultModel: this.defaultModel,
      capabilities: this.getCapabilities(),
    };
  }

  async generateCompletion({ messages, tools = [], temperature = 0.2, model = null, task = 'general', planTier = null }) {
    const routed = routeTask({
      task: task === 'reasoning' && planTier === 'enterprise' ? 'reasoning' : 'general',
      modelOverride: model || (task === 'reasoning' && planTier === 'enterprise' ? 'gemini-2.5-pro' : 'gemini-2.5-flash'),
    });
    const modelId = routed.modelId || this.defaultModel;
    const body = toGeminiPayload({ messages, tools, temperature });
    const url = `${GEMINI_API_BASE}/${encodeURIComponent(modelId)}:generateContent?key=${encodeURIComponent(this.apiKey)}`;

    const start = Date.now();
    try {
      const data = await withOutboundOperation('gemini', `completion_${task}`, async () => {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
        });
        const json = await res.json().catch(() => ({}));
        if (!res.ok) {
          const err = new Error('Gemini provider request failed.');
          err.status = res.status;
          err.code = json?.error?.status || `HTTP_${res.status}`;
          throw err;
        }
        return json;
      }, { responsibleModule: 'ai/providers/gemini.provider' });

      recordSuccess('gemini', Date.now() - start);
      const candidate = data?.candidates?.[0] || {};
      const parts = candidate?.content?.parts || [];
      let content = '';
      const toolCalls = [];

      for (const part of parts) {
        if (typeof part?.text === 'string') {
          content += part.text;
        } else if (part?.functionCall?.name) {
          toolCalls.push({
            id: `call_${Math.random().toString(36).slice(2, 10)}`,
            type: 'function',
            function: {
              name: part.functionCall.name,
              arguments: JSON.stringify(part.functionCall.args || {}),
            },
          });
        }
      }

      const usageMeta = data?.usageMetadata || {};
      return {
        content: content.trim(),
        toolCalls,
        usage: {
          prompt_tokens: Number(usageMeta.promptTokenCount || 0),
          completion_tokens: Number(usageMeta.candidatesTokenCount || 0),
          total_tokens: Number(usageMeta.totalTokenCount || 0),
        },
        model: modelId,
        provider: 'gemini',
      };
    } catch (err) {
      recordFailure('gemini', err?.code || 'AI_PROVIDER_UNAVAILABLE');
      const error = new Error('The Gemini AI provider is temporarily unavailable.');
      error.code = 'AI_PROVIDER_UNAVAILABLE';
      error.statusCode = 503;
      if (err?.code) error.providerErrorCode = String(err.code).slice(0, 80);
      throw error;
    }
  }

  async generateEmbedding({ text, model = 'gemini-embedding-001', outputDimensionality = 768 }) {
    const clean = String(text || '').trim().slice(0, 8000);
    if (!clean) throw new Error('Text is required for embedding generation.');

    const url = `${GEMINI_API_BASE}/${encodeURIComponent(model)}:embedContent?key=${encodeURIComponent(this.apiKey)}`;
    const start = Date.now();
    try {
      const data = await withOutboundOperation('gemini', 'embed_content', async () => {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: `models/${model}`,
            content: { parts: [{ text: clean }] },
            outputDimensionality,
          }),
          signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
        });
        const json = await res.json().catch(() => ({}));
        if (!res.ok || !Array.isArray(json?.embedding?.values)) {
          const err = new Error('Gemini embedding request failed.');
          err.status = res.status;
          err.code = json?.error?.status || `HTTP_${res.status}`;
          throw err;
        }
        return json;
      }, { responsibleModule: 'ai/providers/gemini.provider' });

      recordSuccess('gemini', Date.now() - start);
      return {
        embedding: data.embedding.values,
        model,
        dimensions: data.embedding.values.length,
      };
    } catch (err) {
      recordFailure('gemini', err?.code || 'AI_EMBEDDING_UNAVAILABLE');
      const error = new Error('The AI embedding service is temporarily unavailable.');
      error.code = 'AI_PROVIDER_UNAVAILABLE';
      error.statusCode = 503;
      throw error;
    }
  }
}

module.exports = GeminiProvider;
