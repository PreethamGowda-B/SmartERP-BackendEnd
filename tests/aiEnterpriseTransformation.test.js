'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const ContextEngine = require('../ai/context/context.engine');
const JobsPlugin = require('../ai/plugins/jobs.plugin');
const CncPlugin = require('../ai/plugins/cnc.plugin');
const { AI_PRODUCT_TIERS, MODEL_SCOPES_BY_TIER } = require('../services/aiModelEntitlements');

test('ContextEngine unifies identity to SmartERP AI and includes follow-up memory rules', () => {
  const ctx = ContextEngine.buildContext(
    { user: { id: 'u-1', name: 'Test User', email: 't@example.com', role: 'employee', companyId: 'c-1' } },
    { currentPortal: 'employee', currentModule: 'jobs', currentPagePath: '/employee/jobs' },
    'professional'
  );
  const prompt = ContextEngine.generateSystemPrompt(ctx, 'general');
  assert.match(prompt, /You are operating as \*\*SmartERP AI\*\*/);
  assert.match(prompt, /Never refer to yourself as "ChatGPT", "SmartERP Intelligence"/);
  assert.match(prompt, /CONVERSATION MEMORY & FOLLOW-UPS/);
  assert.match(prompt, /get_job_details/);
  assert.match(prompt, /status: "accepted"/);
});

test('ContextEngine extracts active job, alarm code, and controller from conversation history', () => {
  const history = [
    { role: 'user', text: 'Tell me about job titled "Hhhj"' },
    { role: 'assistant', text: 'Job Hhhj is in progress.' },
    { role: 'user', text: 'My FANUC machine shows alarm 401.' },
  ];
  const entities = ContextEngine.extractConversationEntityContext(history);
  assert.ok(entities, 'expected extracted entities');
  assert.equal(entities.lastAlarmCode, '401');
  assert.match(entities.lastController, /fanuc/i);
  assert.ok(entities.lastJobRef && entities.lastJobRef.toLowerCase().includes('hhhj'));
});

test('JobsPlugin exposes search_jobs and get_job_details alongside get_jobs', () => {
  const plugin = new JobsPlugin();
  assert.ok(plugin.tools.get_jobs);
  assert.ok(plugin.tools.search_jobs);
  assert.ok(plugin.tools.get_job_details);
  assert.ok(plugin.tools.search_jobs.allowedRoles.includes('employee'));
  assert.ok(plugin.tools.get_job_details.allowedRoles.includes('employee'));
  assert.equal(plugin.tools.search_jobs.isDestructive, false);
  assert.equal(plugin.tools.get_job_details.isDestructive, false);
});

test('AI_PRODUCT_TIERS maps Basic AI, Pro AI, Enterprise AI cleanly to existing subscription tiers', () => {
  assert.equal(AI_PRODUCT_TIERS.basic.label, 'Basic AI');
  assert.equal(AI_PRODUCT_TIERS.basic.planTier, 'starter');
  assert.deepEqual(AI_PRODUCT_TIERS.basic.allowedScopes, MODEL_SCOPES_BY_TIER.starter);

  assert.equal(AI_PRODUCT_TIERS.pro.label, 'Pro AI');
  assert.equal(AI_PRODUCT_TIERS.pro.planTier, 'professional');
  assert.deepEqual(AI_PRODUCT_TIERS.pro.allowedScopes, MODEL_SCOPES_BY_TIER.professional);

  assert.equal(AI_PRODUCT_TIERS.enterprise.label, 'Enterprise AI');
  assert.equal(AI_PRODUCT_TIERS.enterprise.planTier, 'enterprise');
  assert.deepEqual(AI_PRODUCT_TIERS.enterprise.allowedScopes, MODEL_SCOPES_BY_TIER.enterprise);
});

test('CncPlugin escalates immediate safety hazards before diagnostic steps', async () => {
  const plugin = new CncPlugin();
  const result = await plugin.tools.decode_cnc_alarm.execute(
    {
      alarmCode: '401',
      controllerType: 'FANUC',
      symptoms: 'burning smell and smoke coming from electrical cabinet',
    },
    { user: { id: 'u-1', role: 'employee', companyId: 'c-1' } }
  );
  assert.equal(result.safetyEscalation, true);
  assert.equal(result.confidenceLevel, 'CRITICAL_SAFETY');
  assert.match(result.notice, /IMMEDIATE SAFETY HAZARD/i);
  assert.match(result.data.safetyWarning, /LOTO/i);
});

test('CncPlugin refuses to guess controller for ambiguous shared alarm code 401', async () => {
  const plugin = new CncPlugin();
  const ambiguous = await plugin.tools.decode_cnc_alarm.execute(
    { alarmCode: '401' },
    { user: { id: 'u-1', role: 'employee', companyId: 'c-1' } }
  );
  assert.equal(ambiguous.isVerified, false);
  assert.equal(ambiguous.needsClarification, true);
  assert.equal(ambiguous.confidenceLevel, 'UNKNOWN');
  assert.ok(Array.isArray(ambiguous.data.matchingControllers));
  assert.ok(ambiguous.data.matchingControllers.length >= 2);

  const fanuc = await plugin.tools.decode_cnc_alarm.execute(
    { alarmCode: '401', controllerType: 'FANUC 0i-MF' },
    { user: { id: 'u-1', role: 'employee', companyId: 'c-1' } }
  );
  assert.equal(fanuc.isVerified, true);
  assert.equal(fanuc.confidenceLevel, 'CONFIRMED');
  assert.match(fanuc.data.controller, /Fanuc/i);
});
