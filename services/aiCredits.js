'use strict';

const crypto = require('node:crypto');
const { pool } = require('../db');

const DEFAULT_PLAN_CREDITS = Object.freeze({
  starter: 20,
  professional: 200,
  enterprise: 1000,
});

const DEFAULT_OPERATION_COSTS = Object.freeze({
  simple_question: 1,
  erp_summary: 2,
  document_summary: 3,
  advanced_document_analysis: 5,
  image_analysis: 5,
  cnc_alarm_analysis: 8,
  advanced_business_analysis: 10,
});

function classifyOperationType({ fastPathIntentKey = null, modelScope = 'general', hasImage = false, includeDocuments = false } = {}) {
  if (hasImage) return 'image_analysis';
  if (modelScope === 'cnc') return 'cnc_alarm_analysis';
  if (includeDocuments) return 'advanced_document_analysis';
  if (['executive', 'finance', 'gst', 'payroll'].includes(modelScope)) return 'advanced_business_analysis';
  if (fastPathIntentKey && fastPathIntentKey !== 'general' && fastPathIntentKey !== 'support') return 'erp_summary';
  return 'simple_question';
}

async function getRuntimeConfig(client = pool) {
  try {
    const res = await client.query(
      `SELECT config_key, config_value FROM public.ai_runtime_config WHERE config_key IN ('plan_monthly_credits', 'operation_costs')`
    );
    const map = new Map(res.rows.map((r) => [r.config_key, r.config_value]));
    return {
      planCredits: { ...DEFAULT_PLAN_CREDITS, ...(map.get('plan_monthly_credits') || {}) },
      operationCosts: { ...DEFAULT_OPERATION_COSTS, ...(map.get('operation_costs') || {}) },
    };
  } catch (err) {
    if (err?.code === '42P01') {
      return { planCredits: { ...DEFAULT_PLAN_CREDITS }, operationCosts: { ...DEFAULT_OPERATION_COSTS } };
    }
    throw err;
  }
}

async function reserveCredits({
  companyId,
  userId,
  planTier = 'starter',
  operationType = 'simple_question',
  requestKey = null,
  db = pool,
}) {
  if (!companyId || !userId) {
    const error = new Error('Company and user context are required for AI credits.');
    error.code = 'AI_AUTH_CONTEXT_UNAVAILABLE';
    error.statusCode = 403;
    throw error;
  }

  const normalizedTier = DEFAULT_PLAN_CREDITS[planTier] !== undefined ? planTier : 'starter';
  const key = requestKey || `req_${crypto.randomUUID()}`;
  const client = await db.connect();

  try {
    await client.query('BEGIN');
    const { planCredits, operationCosts } = await getRuntimeConfig(client);
    const cost = Math.max(0, Number(operationCosts[operationType] ?? DEFAULT_OPERATION_COSTS.simple_question));
    const allocation = Math.max(0, Number(planCredits[normalizedTier] ?? DEFAULT_PLAN_CREDITS.starter));

    // Idempotency check
    let effectiveKey = key;
    const existingLedger = await client.query(
      `SELECT id, status, credits_delta FROM public.ai_credit_ledger
        WHERE company_id = $1 AND request_key = $2 LIMIT 1`,
      [String(companyId), effectiveKey]
    );
    if (existingLedger.rows[0]) {
      if (existingLedger.rows[0].status === 'refunded') {
        // Never grant a free replay on a refunded requestKey; treat as a new chargeable attempt.
        effectiveKey = `${key}:retry:${crypto.randomUUID().slice(0, 8)}`;
      } else {
        await client.query('COMMIT');
        return {
          reserved: true,
          replayed: true,
          requestKey: effectiveKey,
          operationType,
          cost: existingLedger.rows[0].credits_delta,
        };
      }
    }

    // Upsert & lock company balance row
    await client.query(
      `INSERT INTO public.ai_credit_balances (company_id, plan_tier, monthly_allocation, credits_used)
       VALUES ($1, $2, $3, 0)
       ON CONFLICT (company_id) DO NOTHING`,
      [String(companyId), normalizedTier, allocation]
    );

    const balRes = await client.query(
      `SELECT company_id, plan_tier, monthly_allocation, credits_used, daily_limit, per_user_daily_limit, period_start, period_end
         FROM public.ai_credit_balances
        WHERE company_id = $1
        FOR UPDATE`,
      [String(companyId)]
    );
    const bal = balRes.rows[0];
    let creditsUsed = Number(bal.credits_used || 0);
    let currentAllocation = allocation;

    // Monthly period rollover or plan change sync
    if (new Date() >= new Date(bal.period_end)) {
      creditsUsed = 0;
      await client.query(
        `UPDATE public.ai_credit_balances
            SET credits_used = 0,
                plan_tier = $2,
                monthly_allocation = $3,
                period_start = (date_trunc('month', NOW() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata'),
                period_end = ((date_trunc('month', NOW() AT TIME ZONE 'Asia/Kolkata') + INTERVAL '1 month') AT TIME ZONE 'Asia/Kolkata'),
                updated_at = NOW()
          WHERE company_id = $1`,
        [String(companyId), normalizedTier, currentAllocation]
      );
    } else if (bal.plan_tier !== normalizedTier || Number(bal.monthly_allocation) !== currentAllocation) {
      await client.query(
        `UPDATE public.ai_credit_balances
            SET plan_tier = $2,
                monthly_allocation = $3,
                updated_at = NOW()
          WHERE company_id = $1`,
        [String(companyId), normalizedTier, currentAllocation]
      );
    }

    // Check company-wide daily limit if configured (IST day boundary)
    if (bal.daily_limit) {
      const companyDayRes = await client.query(
        `SELECT COALESCE(SUM(credits_delta), 0)::int AS used_today
           FROM public.ai_credit_ledger
          WHERE company_id = $1 AND status <> 'refunded'
            AND created_at >= (date_trunc('day', NOW() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata')`,
        [String(companyId)]
      );
      if ((companyDayRes.rows[0]?.used_today || 0) + cost > Number(bal.daily_limit)) {
        await client.query('ROLLBACK');
        return {
          reserved: false,
          code: 'AI_COMPANY_DAILY_LIMIT_REACHED',
          message: 'Company daily AI credit limit reached. Please try again tomorrow.',
          creditsRemaining: Math.max(0, currentAllocation - creditsUsed),
          monthlyAllocation: currentAllocation,
        };
      }
    }

    // Check per-user daily limit if configured (IST day boundary)
    if (bal.per_user_daily_limit) {
      const userDayRes = await client.query(
        `SELECT COUNT(*)::int AS cnt
           FROM public.ai_credit_ledger
          WHERE company_id = $1 AND user_id = $2 AND status <> 'refunded'
            AND created_at >= (date_trunc('day', NOW() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata')`,
        [String(companyId), String(userId)]
      );
      if ((userDayRes.rows[0]?.cnt || 0) >= Number(bal.per_user_daily_limit)) {
        await client.query('ROLLBACK');
        return {
          reserved: false,
          code: 'AI_USER_DAILY_LIMIT_REACHED',
          message: 'Daily per-user AI request limit reached. Please try again tomorrow.',
          creditsRemaining: Math.max(0, currentAllocation - creditsUsed),
          monthlyAllocation: currentAllocation,
        };
      }
    }

    if (creditsUsed + cost > currentAllocation) {
      await client.query('ROLLBACK');
      return {
        reserved: false,
        code: 'AI_CREDITS_EXHAUSTED',
        message: `Monthly AI credits exhausted (${creditsUsed}/${currentAllocation} used). Upgrade your plan or wait for monthly renewal.`,
        creditsRemaining: Math.max(0, currentAllocation - creditsUsed),
        monthlyAllocation: currentAllocation,
      };
    }

    const updatedBal = await client.query(
      `UPDATE public.ai_credit_balances
          SET credits_used = $2, updated_at = NOW()
        WHERE company_id = $1
        RETURNING credits_used, monthly_allocation`,
      [String(companyId), creditsUsed + cost]
    );

    await client.query(
      `INSERT INTO public.ai_credit_ledger (company_id, user_id, request_key, operation_type, credits_delta, status)
       VALUES ($1, $2, $3, $4, $5, 'reserved')`,
      [String(companyId), String(userId), effectiveKey, operationType, cost]
    );

    await client.query('COMMIT');
    const row = updatedBal.rows[0];
    return {
      reserved: true,
      replayed: false,
      requestKey: effectiveKey,
      operationType,
      cost,
      creditsUsed: Number(row.credits_used),
      monthlyAllocation: Number(row.monthly_allocation),
      creditsRemaining: Math.max(0, Number(row.monthly_allocation) - Number(row.credits_used)),
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (err?.code === '42P01') {
      return { reserved: true, bypassed: true, requestKey: key, operationType, cost: 0 };
    }
    throw err;
  } finally {
    client.release();
  }
}

async function commitCredits({
  companyId,
  requestKey,
  promptTokens = 0,
  completionTokens = 0,
  estimatedCostUsd = 0,
  provider = null,
  model = null,
  db = pool,
}) {
  if (!companyId || !requestKey) return;
  try {
    await db.query(
      `UPDATE public.ai_credit_ledger
          SET status = 'committed',
              prompt_tokens = $3,
              completion_tokens = $4,
              estimated_cost_usd = $5,
              provider = $6,
              model = $7,
              updated_at = NOW()
        WHERE company_id = $1 AND request_key = $2 AND status = 'reserved'`,
      [
        String(companyId),
        String(requestKey),
        Number(promptTokens) || 0,
        Number(completionTokens) || 0,
        Number(estimatedCostUsd) || 0,
        provider ? String(provider).slice(0, 40) : null,
        model ? String(model).slice(0, 120) : null,
      ]
    );
  } catch (err) {
    if (err?.code !== '42P01') console.warn('AI credit commit warning:', err.message);
  }
}

async function refundCredits({ companyId, requestKey, reason = 'ai_request_failed', db = pool }) {
  if (!companyId || !requestKey) return;
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const ledgerRes = await client.query(
      `UPDATE public.ai_credit_ledger
          SET status = 'refunded',
              metadata = jsonb_set(COALESCE(metadata, '{}'::jsonb), '{refund_reason}', to_jsonb($3::text)),
              updated_at = NOW()
        WHERE company_id = $1 AND request_key = $2 AND status = 'reserved'
        RETURNING credits_delta`,
      [String(companyId), String(requestKey), String(reason).slice(0, 120)]
    );
    const delta = Number(ledgerRes.rows[0]?.credits_delta || 0);
    if (delta > 0) {
      await client.query(
        `UPDATE public.ai_credit_balances
            SET credits_used = GREATEST(0, credits_used - $2), updated_at = NOW()
          WHERE company_id = $1`,
        [String(companyId), delta]
      );
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (err?.code !== '42P01') console.warn('AI credit refund warning:', err.message);
  } finally {
    client.release();
  }
}

async function getCompanyCreditSummary({ companyId, planTier = 'starter', db = pool }) {
  const normalizedTier = DEFAULT_PLAN_CREDITS[planTier] !== undefined ? planTier : 'starter';
  const { planCredits, operationCosts } = await getRuntimeConfig(db);
  const allocation = Number(planCredits[normalizedTier] ?? DEFAULT_PLAN_CREDITS.starter);

  try {
    const [balRes, ledgerRes] = await Promise.all([
      db.query(
        `SELECT plan_tier, monthly_allocation, credits_used, daily_limit, per_user_daily_limit, period_start, period_end
           FROM public.ai_credit_balances WHERE company_id = $1 LIMIT 1`,
        [String(companyId)]
      ),
      db.query(
        `SELECT operation_type, credits_delta, prompt_tokens, completion_tokens, estimated_cost_usd, provider, model, status, created_at
           FROM public.ai_credit_ledger WHERE company_id = $1 ORDER BY created_at DESC LIMIT 20`,
        [String(companyId)]
      ),
    ]);

    const row = balRes.rows[0];
    const used = row && new Date() < new Date(row.period_end) ? Number(row.credits_used || 0) : 0;
    return {
      planTier: normalizedTier,
      monthlyAllocation: allocation,
      creditsUsed: used,
      creditsRemaining: Math.max(0, allocation - used),
      periodStart: row?.period_start || null,
      periodEnd: row?.period_end || null,
      operationCosts,
      recentUsage: ledgerRes.rows,
    };
  } catch (err) {
    if (err?.code === '42P01') {
      return {
        planTier: normalizedTier,
        monthlyAllocation: allocation,
        creditsUsed: 0,
        creditsRemaining: allocation,
        periodStart: null,
        periodEnd: null,
        operationCosts,
        recentUsage: [],
      };
    }
    throw err;
  }
}

module.exports = {
  DEFAULT_PLAN_CREDITS,
  DEFAULT_OPERATION_COSTS,
  classifyOperationType,
  getRuntimeConfig,
  reserveCredits,
  commitCredits,
  refundCredits,
  getCompanyCreditSummary,
};
