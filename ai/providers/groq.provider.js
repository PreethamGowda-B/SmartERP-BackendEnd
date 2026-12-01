const BaseAIProvider = require("./provider.interface");
const Groq = require("groq-sdk");
const { groqConcurrencyLimiter } = require("../../utils/asyncLimiter");
const { routeTask } = require("./model-registry");
const { withOutboundOperation } = require('../../utils/outboundBandwidth');
const { recordSuccess, recordFailure, isProviderAvailable } = require('./providerHealth');

function sanitizeToolArgs(rawArgs) {
  let args = {};
  if (typeof rawArgs === "string") {
    try {
      args = JSON.parse(rawArgs);
    } catch (e) {
      return rawArgs;
    }
  } else if (typeof rawArgs === "object" && rawArgs !== null) {
    args = { ...rawArgs };
  } else {
    return rawArgs;
  }

  for (const key of Object.keys(args)) {
    if (typeof args[key] === "string" && !isNaN(args[key]) && args[key].trim() !== "") {
      const num = Number(args[key]);
      if (!isNaN(num)) {
        args[key] = num;
      }
    }
  }
  return typeof rawArgs === "string" ? JSON.stringify(args) : args;
}

function parsePseudoToolCalls(str) {
  if (!str || typeof str !== "string") return [];
  const toolCalls = [];
  const regex = /<function=(\w+)\s*(\{[\s\S]*?\})?\s*<\/function>/g;
  let match;
  while ((match = regex.exec(str)) !== null) {
    const fnName = match[1];
    const rawArgs = match[2] || "{}";
    toolCalls.push({
      id: `call_${Math.random().toString(36).substring(2, 9)}`,
      type: "function",
      function: {
        name: fnName,
        arguments: sanitizeToolArgs(rawArgs),
      },
    });
  }
  return toolCalls;
}

function containsImageInput(messages = []) {
  return messages.some((message) => Array.isArray(message?.content)
    && message.content.some((part) => part?.type === 'image_url'));
}

function validateImageInput(messages = [], routedModel) {
  const imageParts = messages.flatMap((message) => Array.isArray(message?.content)
    ? message.content.filter((part) => part?.type === 'image_url')
    : []);
  if (!imageParts.length) return;
  if (!routedModel.capabilities.includes('vision')) {
    const error = new Error('Image input requires a configured vision-capable model.');
    error.code = 'AI_MODEL_CAPABILITY_MISMATCH';
    error.statusCode = 400;
    throw error;
  }
  for (const part of imageParts) {
    const url = part?.image_url?.url;
    const match = typeof url === 'string' && url.match(/^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/i);
    if (!match || Buffer.from(match[2], 'base64').length > 20 * 1024 * 1024) {
      const error = new Error('Image input must be a supported, bounded data URL.');
      error.code = 'AI_IMAGE_INPUT_INVALID';
      error.statusCode = 400;
      throw error;
    }
  }
}

class GroqProvider extends BaseAIProvider {
  constructor() {
    super("Groq");
    if (!process.env.GROQ_API_KEY || !process.env.GROQ_API_KEY.trim()) {
      const error = new Error("The AI provider is not configured.");
      error.code = "AI_PROVIDER_NOT_CONFIGURED";
      error.statusCode = 503;
      throw error;
    }
    this.client = new Groq({
      apiKey: process.env.GROQ_API_KEY,
      // Keep provider latency bounded. The SDK defaults to 60 seconds and two
      // retries, which can outlive the browser request and multiply load when
      // the user retries an unanswered prompt.
      timeout: 10000,
      maxRetries: 0,
    });
    if (process.env.GROQ_MODEL) {
      const configuredModel = routeTask({ task: 'general', modelOverride: process.env.GROQ_MODEL });
      if (configuredModel.alias !== 'general') {
        const error = new Error('GROQ_MODEL must identify the registered general model.');
        error.code = 'AI_MODEL_NOT_CONFIGURED';
        error.statusCode = 503;
        throw error;
      }
      this.defaultModel = configuredModel.modelId;
    } else {
      this.defaultModel = routeTask({ task: 'reasoning' }).modelId;
    }
  }

  getCapabilities() {
    return {
      text: true,
      structuredOutput: true,
      toolUse: true,
      vision: true,
      streaming: true,
      embeddings: false,
    };
  }

  async healthCheck() {
    return {
      provider: 'groq',
      configured: Boolean((process.env.GROQ_API_KEY || '').trim()),
      healthy: isProviderAvailable('groq'),
      defaultModel: this.defaultModel,
      limiter: groqConcurrencyLimiter.stats,
      capabilities: this.getCapabilities(),
    };
  }

  async generateCompletion({ messages, tools = [], temperature = 0.2, model = null, task = 'general' }) {
    return groqConcurrencyLimiter.run(async () => {
      // Clean up previous assistant messages in trajectory to strip raw pseudo-XML tags
      const sanitizedMessages = messages.map((m) => {
        if (m.role === "assistant" && typeof m.content === "string") {
          const cleaned = m.content.replace(/<function=\w+\s*\{[\s\S]*?\}<\/function>/g, "").trim();
          return { ...m, content: cleaned };
        }
        return m;
      });

      // One fallback is enough for a model-specific issue. Trying every model
      // in sequence made a single prompt wait through several provider calls.
      const routedModel = routeTask({ task, modelOverride: model });
      const hasImageInput = containsImageInput(sanitizedMessages);
      if (hasImageInput && task !== 'vision') {
        const error = new Error('Image input must use the vision task route.');
        error.code = 'AI_MODEL_CAPABILITY_MISMATCH';
        error.statusCode = 400;
        throw error;
      }
      validateImageInput(sanitizedMessages, routedModel);
      const selected = model || (task === 'general' && process.env.GROQ_MODEL ? this.defaultModel : routedModel.modelId);
      const fallbackModel = routedModel.fallback ? routeTask({ task: routedModel.fallback }).modelId : null;
      const candidateModels = [...new Set([selected, fallbackModel].filter(Boolean))];
      let lastError = null;

      for (const [retryCount, modelToTry] of candidateModels.entries()) {
        const payload = {
          model: modelToTry,
          messages: sanitizedMessages,
          temperature,
          max_tokens: Number(process.env.GROQ_MAX_TOKENS || 2048),
        };

        if (tools && tools.length > 0) {
          payload.tools = tools;
          payload.tool_choice = "auto";
        }

        try {
          const callStart = Date.now();
          const response = await withOutboundOperation(
            'groq',
            `completion_${task}`,
            () => this.client.chat.completions.create(payload),
            { responsibleModule: 'ai/providers/groq.provider', retryCount },
          );
          recordSuccess('groq', Date.now() - callStart);
          const choice = response.choices[0];
          const message = choice.message;

          let content = message.content || "";
          let toolCalls = message.tool_calls || [];

        // Sanitize any tool call arguments returned directly by Groq
        if (toolCalls && toolCalls.length > 0) {
          toolCalls = toolCalls.map((tc) => {
            if (tc.function && tc.function.arguments) {
              return {
                ...tc,
                function: {
                  ...tc.function,
                  arguments: sanitizeToolArgs(tc.function.arguments),
                },
              };
            }
            return tc;
          });
        }

        // Check if Llama returned pseudo-XML function call in content
        if (content.includes("<function=")) {
          const parsedCalls = parsePseudoToolCalls(content);
          if (parsedCalls.length > 0) {
            toolCalls = [...toolCalls, ...parsedCalls];
            content = content.replace(/<function=\w+\s*\{[\s\S]*?\}<\/function>/g, "").trim();
          }
        }

        return {
          content,
          toolCalls,
          usage: response.usage || {},
          model: response.model,
          provider: 'groq',
        };
      } catch (err) {
        lastError = err;
        const errStr = JSON.stringify(err || {});
        const errMsg = err?.message || String(err || "");
        const status = Number(err?.status || err?.statusCode || err?.error?.status || 0);
        const isTimeout = err?.name === "AbortError" || err?.name === "TimeoutError" || err?.code === "ETIMEDOUT";

        // Intercept failed_generation 400 errors containing tool call pseudo-XML or JSON output
        if (err?.error?.error?.failed_generation || errStr.includes("failed_generation") || errStr.includes("tool_<function") || errMsg.includes("<function=") || errStr.includes("tool call validation failed")) {
          const rawGen = err?.error?.error?.failed_generation || "";
          if (rawGen) {
            try {
              const parsedGen = JSON.parse(rawGen);
              const extractedText = parsedGen?.arguments?.text || parsedGen?.text;
              if (extractedText) {
                return {
                  content: extractedText,
                  toolCalls: [],
                  usage: {},
                  model: modelToTry,
                  provider: 'groq',
                };
              }
            } catch (_) {}
          }

          const parsedCalls = parsePseudoToolCalls(errStr + " " + errMsg + " " + rawGen);
          if (parsedCalls.length > 0) {
            return {
              content: "",
              toolCalls: parsedCalls,
              usage: {},
              model: modelToTry,
              provider: 'groq',
            };
          }
        }
        // Credentials, account quota, and timeouts affect the provider/account,
        // not just the selected model. Trying another model cannot resolve them.
        if (status === 401 || status === 403 || status === 429 || isTimeout) break;
        console.warn(`⚠️ Groq model '${modelToTry}' failed (code=${String(err?.code || status || 'provider_error').slice(0, 60)}) — trying next candidate...`);
      }
    }
    const error = new Error("The AI provider is temporarily unavailable.");
    error.code = "AI_PROVIDER_UNAVAILABLE";
    error.statusCode = 503;
    // Keep only a provider error code for diagnostics; do not attach or return
    // request/configuration data that could contain sensitive information.
    if (lastError?.code) error.providerErrorCode = String(lastError.code).slice(0, 80);
    recordFailure('groq', lastError?.code || 'AI_PROVIDER_UNAVAILABLE');
    throw error;
  });
}

  async *generateStream({ messages, tools = [], temperature = 0.2, model = null, task = 'general', signal = null }) {
    const routedModel = routeTask({ task, modelOverride: model });
    const selected = model || (task === 'general' && process.env.GROQ_MODEL ? this.defaultModel : routedModel.modelId);
    const sanitizedMessages = messages.map((m) => {
      if (m.role === "assistant" && typeof m.content === "string") {
        return { ...m, content: m.content.replace(/<function=\w+\s*\{[\s\S]*?\}<\/function>/g, "").trim() };
      }
      return m;
    });
    const hasImageInput = containsImageInput(sanitizedMessages);
    if (hasImageInput && task !== 'vision') {
      const error = new Error('Image input must use the vision task route.');
      error.code = 'AI_MODEL_CAPABILITY_MISMATCH';
      error.statusCode = 400;
      throw error;
    }
    validateImageInput(sanitizedMessages, routedModel);

    // If tools are supplied, use buffered generateCompletion so tool calls & pseudo-XML are parsed cleanly
    if (tools && tools.length > 0) {
      const result = await this.generateCompletion({ messages: sanitizedMessages, tools, temperature, model: selected, task });
      if (result.content) yield { type: 'token', delta: result.content };
      if (result.toolCalls?.length) yield { type: 'tool_calls', toolCalls: result.toolCalls };
      yield { type: 'done', ...result };
      return;
    }

    const callStart = Date.now();
    const stream = await groqConcurrencyLimiter.run(() =>
      withOutboundOperation(
        'groq',
        `stream_${task}`,
        () => this.client.chat.completions.create({
          model: selected,
          messages: sanitizedMessages,
          temperature,
          max_tokens: Number(process.env.GROQ_MAX_TOKENS || 2048),
          stream: true,
        }, signal ? { signal } : undefined),
        { responsibleModule: 'ai/providers/groq.provider' },
      )
    );

    let fullContent = '';
    let finalUsage = {};
    let resolvedModel = selected;

    try {
      for await (const chunk of stream) {
        if (signal?.aborted) break;
        if (chunk?.model) resolvedModel = chunk.model;
        if (chunk?.x_groq?.usage) finalUsage = chunk.x_groq.usage;
        if (chunk?.usage) finalUsage = chunk.usage;
        const delta = chunk?.choices?.[0]?.delta?.content;
        if (typeof delta === 'string' && delta.length > 0) {
          fullContent += delta;
          yield { type: 'token', delta };
        }
      }
      recordSuccess('groq', Date.now() - callStart);
      yield {
        type: 'done',
        content: fullContent,
        toolCalls: [],
        usage: finalUsage,
        model: resolvedModel,
        provider: 'groq',
      };
    } catch (err) {
      recordFailure('groq', err?.code || 'stream_error');
      const error = new Error('The AI provider stream was interrupted.');
      error.code = 'AI_PROVIDER_UNAVAILABLE';
      error.statusCode = 503;
      if (err?.code) error.providerErrorCode = String(err.code).slice(0, 80);
      throw error;
    }
  }
}

module.exports = GroqProvider;
module.exports.validateImageInput = validateImageInput;
