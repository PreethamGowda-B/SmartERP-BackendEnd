'use strict';

const DEFAULT_FAILURE_THRESHOLD = 5;
const DEFAULT_COOLDOWN_MS = 30_000;

const providerStates = new Map();

function getOrCreateState(provider) {
  const key = String(provider || 'unknown').toLowerCase();
  if (!providerStates.has(key)) {
    providerStates.set(key, {
      provider: key,
      circuit: 'closed',
      consecutiveFailures: 0,
      totalRequests: 0,
      totalFailures: 0,
      lastFailureAt: null,
      lastSuccessAt: null,
      lastErrorCode: null,
      avgLatencyMs: null,
      openedAt: null,
    });
  }
  return providerStates.get(key);
}

function isProviderAvailable(provider, { cooldownMs = DEFAULT_COOLDOWN_MS } = {}) {
  const state = getOrCreateState(provider);
  if (state.circuit === 'closed') return true;
  if (state.circuit === 'open' && state.openedAt && (Date.now() - state.openedAt) >= cooldownMs) {
    state.circuit = 'half_open';
    return true;
  }
  return state.circuit === 'half_open';
}

function recordSuccess(provider, latencyMs = null) {
  const state = getOrCreateState(provider);
  state.totalRequests += 1;
  state.consecutiveFailures = 0;
  state.circuit = 'closed';
  state.openedAt = null;
  state.lastSuccessAt = new Date().toISOString();
  if (typeof latencyMs === 'number' && Number.isFinite(latencyMs) && latencyMs >= 0) {
    state.avgLatencyMs = state.avgLatencyMs === null
      ? Math.round(latencyMs)
      : Math.round((state.avgLatencyMs * 0.7) + (latencyMs * 0.3));
  }
}

function recordFailure(provider, errorCode = 'provider_error', { failureThreshold = DEFAULT_FAILURE_THRESHOLD } = {}) {
  const state = getOrCreateState(provider);
  state.totalRequests += 1;
  state.totalFailures += 1;
  state.consecutiveFailures += 1;
  state.lastFailureAt = new Date().toISOString();
  state.lastErrorCode = String(errorCode || 'provider_error').slice(0, 80);
  if (state.consecutiveFailures >= failureThreshold) {
    state.circuit = 'open';
    state.openedAt = Date.now();
  }
}

function getProviderHealthSnapshot() {
  const snapshot = {};
  for (const [key, state] of providerStates.entries()) {
    snapshot[key] = { ...state };
  }
  return snapshot;
}

function resetProviderHealth() {
  providerStates.clear();
}

module.exports = {
  isProviderAvailable,
  recordSuccess,
  recordFailure,
  getProviderHealthSnapshot,
  resetProviderHealth,
};
