'use strict';

const GroqProvider = require('./groq.provider');
const GeminiProvider = require('./gemini.provider');
const { routeTask } = require('./model-registry');
const { getProviderHealthSnapshot, isProviderAvailable } = require('./providerHealth');

class ProviderFactory {
  static isProviderConfigured(providerName) {
    const name = String(providerName || '').toLowerCase();
    if (name === 'groq') return Boolean((process.env.GROQ_API_KEY || '').trim());
    if (name === 'gemini') return Boolean((process.env.GEMINI_API_KEY || '').trim());
    return false;
  }

  static getProvider(providerName = null) {
    const selected = (providerName || process.env.AI_PROVIDER || 'groq').toLowerCase();

    switch (selected) {
      case 'gemini':
        return new GeminiProvider();
      case 'groq':
      default:
        return new GroqProvider();
    }
  }

  /**
   * Intelligent model & provider router with circuit-breaker fallback.
   */
  static getProviderForTask({ task = 'general', planTier = 'starter', requiresLongContext = false, preferredProvider = null } = {}) {
    if (preferredProvider && ProviderFactory.isProviderConfigured(preferredProvider) && isProviderAvailable(preferredProvider)) {
      return ProviderFactory.getProvider(preferredProvider);
    }

    const routed = routeTask({ task, planTier, requiresLongContext });
    if (routed.provider === 'gemini' && ProviderFactory.isProviderConfigured('gemini') && isProviderAvailable('gemini')) {
      return new GeminiProvider();
    }
    if (ProviderFactory.isProviderConfigured('groq') && isProviderAvailable('groq')) {
      return new GroqProvider();
    }
    if (ProviderFactory.isProviderConfigured('gemini') && isProviderAvailable('gemini')) {
      return new GeminiProvider();
    }
    return ProviderFactory.getProvider();
  }

  static getHealthSnapshot() {
    return {
      configured: {
        groq: ProviderFactory.isProviderConfigured('groq'),
        gemini: ProviderFactory.isProviderConfigured('gemini'),
      },
      runtime: getProviderHealthSnapshot(),
    };
  }
}

module.exports = ProviderFactory;
