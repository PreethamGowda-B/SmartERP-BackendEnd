'use strict';

/**
 * Abstract Base Class for AI Model Providers.
 * Provides a unified API interface across Groq, Google Gemini, etc.
 */
class BaseAIProvider {
  constructor(name) {
    this.name = name;
  }

  /**
   * Returns static capability flags supported by this provider adapter.
   */
  getCapabilities() {
    return {
      text: true,
      structuredOutput: false,
      toolUse: false,
      vision: false,
      streaming: false,
      embeddings: false,
    };
  }

  /**
   * Generates text completion / tool-call response.
   * @param {Object} params
   * @returns {Promise<{ content: string, toolCalls: Array, usage: Object, model: string, provider: string }>}
   */
  async generateCompletion(_params) {
    throw new Error(`generateCompletion must be implemented by ${this.name} provider`);
  }

  /**
   * Streams incremental tokens / tool calls.
   * Yields events: { type: 'token', delta } | { type: 'tool_calls', toolCalls } | { type: 'done', content, toolCalls, usage, model, provider }
   */
  async *generateStream(params) {
    const result = await this.generateCompletion(params);
    if (result.content) {
      yield { type: 'token', delta: result.content };
    }
    if (Array.isArray(result.toolCalls) && result.toolCalls.length > 0) {
      yield { type: 'tool_calls', toolCalls: result.toolCalls };
    }
    yield { type: 'done', ...result };
  }

  /**
   * Generates dense vector embeddings for text chunks / queries.
   */
  async generateEmbedding(_params) {
    const error = new Error(`Embeddings are not supported by ${this.name} provider.`);
    error.code = 'AI_CAPABILITY_UNSUPPORTED';
    error.statusCode = 501;
    throw error;
  }

  /**
   * Lightweight health snapshot for Super Admin monitoring.
   */
  async healthCheck() {
    return {
      provider: String(this.name || 'unknown').toLowerCase(),
      configured: true,
      healthy: true,
      capabilities: this.getCapabilities(),
    };
  }
}

module.exports = BaseAIProvider;
