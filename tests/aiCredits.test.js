'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  DEFAULT_PLAN_CREDITS,
  DEFAULT_OPERATION_COSTS,
  classifyOperationType,
  reserveCredits,
  commitCredits,
  refundCredits,
} = require('../services/aiCredits');

function createMockDb({ initialUsed = 0, allocation = 20, planTier = 'starter', periodEnd = new Date(Date.now() + 86400000).toISOString() } = {}) {
  const state = {
    balance: {
      company_id: 'comp-1',
      plan_tier: planTier,
      monthly_allocation: allocation,
      credits_used: initialUsed,
      daily_limit: null,
      per_user_daily_limit: null,
      period_start: new Date().toISOString(),
      period_end: periodEnd,
    },
    ledger: [],
  };

  const queryHandler = async (sql, params = []) => {
    const text = String(sql).replace(/\s+/g, ' ').trim();
    if (text === 'BEGIN' || text === 'COMMIT' || text === 'ROLLBACK') return { rows: [] };
    if (text.includes('FROM public.ai_runtime_config')) return { rows: [] };
    if (text.includes('FROM public.ai_credit_ledger WHERE company_id = $1 AND request_key = $2')) {
      const found = state.ledger.find((r) => r.company_id === params[0] && r.request_key === params[1]);
      return { rows: found ? [found] : [] };
    }
    if (text.startsWith('INSERT INTO public.ai_credit_balances')) return { rows: [] };
    if (text.includes('FROM public.ai_credit_balances WHERE company_id = $1 FOR UPDATE')) {
      return { rows: [{ ...state.balance }] };
    }
    if (text.startsWith('UPDATE public.ai_credit_balances SET credits_used = $2')) {
      state.balance.credits_used = params[1];
      return { rows: [{ credits_used: state.balance.credits_used, monthly_allocation: state.balance.monthly_allocation }] };
    }
    if (text.startsWith('UPDATE public.ai_credit_balances SET credits_used = 0')) {
      state.balance.credits_used = 0;
      state.balance.plan_tier = params[1];
      state.balance.monthly_allocation = params[2];
      return { rows: [] };
    }
    if (text.startsWith('UPDATE public.ai_credit_balances SET plan_tier = $2')) {
      state.balance.plan_tier = params[1];
      state.balance.monthly_allocation = params[2];
      return { rows: [] };
    }
    if (text.startsWith('INSERT INTO public.ai_credit_ledger')) {
      state.ledger.push({
        id: `led-${state.ledger.length + 1}`,
        company_id: params[0],
        user_id: params[1],
        request_key: params[2],
        operation_type: params[3],
        credits_delta: params[4],
        status: 'reserved',
      });
      return { rows: [] };
    }
    if (text.startsWith('UPDATE public.ai_credit_ledger SET status = \'committed\'')) {
      const row = state.ledger.find((r) => r.company_id === params[0] && r.request_key === params[1] && r.status === 'reserved');
      if (row) {
        row.status = 'committed';
        row.prompt_tokens = params[2];
        row.completion_tokens = params[3];
      }
      return { rows: [] };
    }
    if (text.startsWith('UPDATE public.ai_credit_ledger SET status = \'refunded\'')) {
      const row = state.ledger.find((r) => r.company_id === params[0] && r.request_key === params[1] && r.status === 'reserved');
      if (row) {
        row.status = 'refunded';
        return { rows: [{ credits_delta: row.credits_delta }] };
      }
      return { rows: [] };
    }
    if (text.startsWith('UPDATE public.ai_credit_balances SET credits_used = GREATEST(0, credits_used - $2)')) {
      state.balance.credits_used = Math.max(0, state.balance.credits_used - params[1]);
      return { rows: [] };
    }
    return { rows: [] };
  };

  return {
    state,
    query: queryHandler,
    connect: async () => ({ query: queryHandler, release: () => {} }),
  };
}

test('classifyOperationType maps AI operations to configured credit tiers', () => {
  assert.equal(classifyOperationType({}), 'simple_question');
  assert.equal(classifyOperationType({ fastPathIntentKey: 'active_jobs' }), 'erp_summary');
  assert.equal(classifyOperationType({ includeDocuments: true }), 'advanced_document_analysis');
  assert.equal(classifyOperationType({ hasImage: true }), 'image_analysis');
  assert.equal(classifyOperationType({ modelScope: 'cnc' }), 'cnc_alarm_analysis');
  assert.equal(classifyOperationType({ modelScope: 'finance' }), 'advanced_business_analysis');
  assert.equal(DEFAULT_PLAN_CREDITS.starter, 20);
  assert.equal(DEFAULT_PLAN_CREDITS.professional, 200);
  assert.equal(DEFAULT_PLAN_CREDITS.enterprise, 1000);
  assert.equal(DEFAULT_OPERATION_COSTS.cnc_alarm_analysis, 8);
});

test('reserveCredits enforces allocation, supports idempotent replay, and refunds on failure', async () => {
  const db = createMockDb({ initialUsed: 15, allocation: 20, planTier: 'starter' });

  const res1 = await reserveCredits({
    companyId: 'comp-1',
    userId: 'user-1',
    planTier: 'starter',
    operationType: 'image_analysis',
    requestKey: 'key-1',
    db,
  });
  assert.equal(res1.reserved, true);
  assert.equal(res1.cost, 5);
  assert.equal(res1.creditsRemaining, 0);

  // Idempotent replay with same key does not double-charge
  const replay = await reserveCredits({
    companyId: 'comp-1',
    userId: 'user-1',
    planTier: 'starter',
    operationType: 'image_analysis',
    requestKey: 'key-1',
    db,
  });
  assert.equal(replay.replayed, true);
  assert.equal(db.state.balance.credits_used, 20);

  // Exhausted balance blocks new operation
  const exhausted = await reserveCredits({
    companyId: 'comp-1',
    userId: 'user-1',
    planTier: 'starter',
    operationType: 'simple_question',
    requestKey: 'key-2',
    db,
  });
  assert.equal(exhausted.reserved, false);
  assert.equal(exhausted.code, 'AI_CREDITS_EXHAUSTED');

  // Refund restores credits on failed AI operation
  await refundCredits({ companyId: 'comp-1', requestKey: 'key-1', reason: 'provider_down', db });
  assert.equal(db.state.balance.credits_used, 15);
  assert.equal(db.state.ledger[0].status, 'refunded');
});

test('commitCredits records token usage and provider metadata', async () => {
  const db = createMockDb({ initialUsed: 0, allocation: 200, planTier: 'professional' });
  await reserveCredits({
    companyId: 'comp-1',
    userId: 'user-1',
    planTier: 'professional',
    operationType: 'erp_summary',
    requestKey: 'key-commit',
    db,
  });
  await commitCredits({
    companyId: 'comp-1',
    requestKey: 'key-commit',
    promptTokens: 120,
    completionTokens: 80,
    estimatedCostUsd: 0.00012,
    provider: 'groq',
    model: 'openai/gpt-oss-20b',
    db,
  });
  assert.equal(db.state.ledger[0].status, 'committed');
  assert.equal(db.state.ledger[0].prompt_tokens, 120);
});

test('Migration 057 defines RLS policies, IST rollover, and smarterp_app grants', () => {
  const sql = fs.readFileSync(path.join(__dirname, '..', 'migrations', '057_ai_credits_and_config.sql'), 'utf8');
  assert.match(sql, /ENABLE ROW LEVEL SECURITY/);
  assert.match(sql, /Asia\/Kolkata/);
  assert.match(sql, /GRANT SELECT, INSERT, UPDATE ON public\.ai_credit_balances, public\.ai_credit_ledger TO smarterp_app/);
  assert.match(sql, /GRANT SELECT ON public\.ai_runtime_config TO smarterp_app/);
});
