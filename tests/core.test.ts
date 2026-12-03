import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';

import {
  buildActionReceipt,
  parseAxtSnapshot,
  validateNavigationUrlProvenance,
} from '../actionVerification.ts';
import {
  createCoreAuthMiddleware,
  getCoreAuthConfig,
  isAllowedOrigin,
  signCoreJwt,
  verifyCoreJwt,
} from '../coreAuth.ts';
import {
  beginAgentTask,
  getActivityStatus,
  markActivity,
} from '../coreActivity.ts';
import {
  AGENT_MEMORY_LIMITS,
  extractNormalizedHost,
  findMatchingFailedRoute,
  normalizeAndBoundAgentMemory,
} from '../server/agent/memory.ts';
import { resolveRequestedTabId } from '../server/agent/actionExecutor.ts';
import {
  buildAgentResponseSchema,
  buildSystemInstruction,
} from '../server/agent/promptBuilder.ts';
import {
  normalizeAgentDecision,
  updateTaskProgressAndCaptureFailedRoutes,
} from '../server/agent/decisionGuardrails.ts';

test('URL provenance blocks unverified deep paths and dangerous schemes while allowing roots & observed URLs', () => {
  const jsBlocked = validateNavigationUrlProvenance('javascript:alert(1)', {});
  assert.equal(jsBlocked.allowed, false);

  const fileBlocked = validateNavigationUrlProvenance('file:///etc/passwd', {});
  assert.equal(fileBlocked.allowed, false);

  const rootAllowed = validateNavigationUrlProvenance('https://example.com/', {});
  assert.equal(rootAllowed.allowed, true);

  const guessedDeepPath = validateNavigationUrlProvenance('https://example.com/products/secret-item?id=99', {
    userPrompt: 'Search example.com for widgets',
  });
  assert.equal(guessedDeepPath.allowed, false);
  assert.equal(guessedDeepPath.suggestedRoot, 'https://example.com/');

  const observedAllowed = validateNavigationUrlProvenance('https://example.com/products/item-1?utm_source=nav', {
    observedUrls: ['https://example.com/products/item-1'],
  });
  assert.equal(observedAllowed.allowed, true);
});

test('AXT receipt builder detects confirmed updates, combobox popups, and reverted fields', () => {
  const preTree = '- [el-1] combobox "City" (value: "") [focused: true] @ (120, 200)';
  const popupTree = [
    '- [el-1] combobox "City" (value: "San") [expanded: true, focused: true] @ (120, 200)',
    '- [el-2] option "San Francisco" @ (120, 240)',
  ].join('\n');

  const snap = parseAxtSnapshot(popupTree);
  assert.equal(snap.options.length, 1);
  assert.equal(snap.expandedComboboxes.length, 1);

  const popupReceipt = buildActionReceipt(
    { type: 'type', target: 'el-1', value: 'San', submit: false, summary: 'Type San' },
    { url: 'https://example.com', accessibilityTree: preTree },
    {
      failed: false,
      executionResult: { beforeValue: '', afterValue: 'San', popupOpen: true },
      updatedBrowserState: { url: 'https://example.com', accessibilityTree: popupTree },
    }
  );
  assert.equal(popupReceipt.tag, 'POPUP_OPENED_UNCONFIRMED');

  const revertedReceipt = buildActionReceipt(
    { type: 'type', target: 'el-1', value: 'San', submit: true, summary: 'Type San' },
    { url: 'https://example.com', accessibilityTree: preTree },
    {
      failed: false,
      executionResult: { beforeValue: '', afterValue: '', reverted: true },
      updatedBrowserState: { url: 'https://example.com', accessibilityTree: preTree },
    }
  );
  assert.equal(revertedReceipt.tag, 'REVERTED_OR_UNCHANGED');
});

test('Core auth signs/verifies HS256 JWTs, normalizes origins, and fails closed without secret', async () => {
  const prevRequire = process.env.REQUIRE_CORE_AUTH;
  const prevSecret = process.env.CORE_SIGNING_SECRET;
  const prevOrigins = process.env.ALLOWED_FRAME_ORIGINS;

  try {
    process.env.REQUIRE_CORE_AUTH = 'true';
    process.env.CORE_SIGNING_SECRET = '';
    process.env.ALLOWED_FRAME_ORIGINS = 'https://app.example.com/, http://localhost:3000/ ';

    const cfg = getCoreAuthConfig();
    assert.equal(cfg.requireAuth, true);
    assert.deepEqual(cfg.allowedOrigins, ['https://app.example.com', 'http://localhost:3000']);
    assert.equal(isAllowedOrigin('https://app.example.com', cfg.allowedOrigins), true);
    assert.equal(isAllowedOrigin('https://evil.example.com', cfg.allowedOrigins), false);

    const appFailClosed = express();
    appFailClosed.use(createCoreAuthMiddleware());
    appFailClosed.get('/api/health', (_req, res) => res.json({ ok: true }));
    appFailClosed.get('/api/activity', (_req, res) => res.json({ ok: true }));

    const srv1 = http.createServer(appFailClosed);
    await new Promise<void>((resolve) => srv1.listen(0, '127.0.0.1', resolve));
    const port1 = (srv1.address() as any).port;
    try {
      const health = await fetch(`http://127.0.0.1:${port1}/api/health`);
      assert.equal(health.status, 200);
      const blocked = await fetch(`http://127.0.0.1:${port1}/api/activity`);
      assert.equal(blocked.status, 503);
    } finally {
      srv1.close();
    }

    const secret = 'unit-test-core-signing-secret-0123456789';
    process.env.CORE_SIGNING_SECRET = secret;
    const token = signCoreJwt({ sub: 'tester' }, secret, 60);
    assert.equal(verifyCoreJwt(token, secret)?.sub, 'tester');
    assert.equal(verifyCoreJwt(`${token}tampered`, secret), null);
    assert.equal(verifyCoreJwt(token, 'wrong-secret'), null);

    const srv2 = http.createServer(appFailClosed);
    await new Promise<void>((resolve) => srv2.listen(0, '127.0.0.1', resolve));
    const port2 = (srv2.address() as any).port;
    try {
      const unauth = await fetch(`http://127.0.0.1:${port2}/api/activity`);
      assert.equal(unauth.status, 401);
      const authed = await fetch(`http://127.0.0.1:${port2}/api/activity`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(authed.status, 200);
    } finally {
      srv2.close();
    }
  } finally {
    if (prevRequire === undefined) delete process.env.REQUIRE_CORE_AUTH;
    else process.env.REQUIRE_CORE_AUTH = prevRequire;
    if (prevSecret === undefined) delete process.env.CORE_SIGNING_SECRET;
    else process.env.CORE_SIGNING_SECRET = prevSecret;
    if (prevOrigins === undefined) delete process.env.ALLOWED_FRAME_ORIGINS;
    else process.env.ALLOWED_FRAME_ORIGINS = prevOrigins;
  }
});

test('Activity tracker marks tasks busy idempotently and resets idle clock after VM snapshot freeze', () => {
  const realNow = Date.now;
  try {
    const t0 = realNow();
    markActivity(t0);
    const end = beginAgentTask();
    assert.equal(getActivityStatus().busy, true);
    assert.equal(getActivityStatus().activeTasks, 1);
    assert.equal(getActivityStatus().idleMs, 0);
    end();
    end();
    assert.equal(getActivityStatus().busy, false);
    assert.equal(getActivityStatus().activeTasks, 0);

    markActivity(t0);
    Date.now = () => t0 + 20 * 60 * 1000;
    const resumed = getActivityStatus();
    assert.equal(resumed.resumedFromFreeze, true);
    assert.equal(resumed.idleMs, 0);
  } finally {
    Date.now = realNow;
    markActivity(realNow());
  }
});

test('Agent memory normalizes hosts, preserves failed_routes within char budget, and enforces failed-route blocks', () => {
  assert.equal(extractNormalizedHost('https://www.Example.COM/path?x=1'), 'example.com');
  assert.equal(extractNormalizedHost('javascript:alert(1)'), '');

  const oversizedNotes = Array.from({ length: 20 }, (_, i) => `Note ${i}: ${'x'.repeat(280)}`);
  const normalized = normalizeAndBoundAgentMemory({
    scratchpad: 'Line 1\nLine 2',
    working_notes: oversizedNotes,
    facts: [{ key: 'budget', value: '$500' }],
    failed_routes: [{ route: 'https://www.blocked-site.com/gate', reason: '403 Forbidden' }],
  });

  assert.ok(normalized.stats.totalChars <= AGENT_MEMORY_LIMITS.MAX_TOTAL_CHARS);
  assert.equal(normalized.memory.failed_routes.length, 1);
  assert.equal(normalized.memory.failed_routes[0].route, 'blocked-site.com');
  assert.ok(normalized.stats.trimmedCount > 0);

  const blocked = findMatchingFailedRoute(
    'https://sub.blocked-site.com/deals',
    normalized.memory.failed_routes,
    'Find laptops anywhere',
    true
  );
  assert.equal(blocked?.route, 'blocked-site.com');

  const explicitOverride = findMatchingFailedRoute(
    'https://blocked-site.com/',
    normalized.memory.failed_routes,
    'Please check blocked-site.com specifically',
    false
  );
  assert.equal(explicitOverride, null);
});

test('Tab resolver matches exact IDs, bracketed IDs, numeric indices, and summary tokens', () => {
  const preState = {
    activeTabId: 'tab-1',
    tabs: [
      { id: 'tab-1', title: 'Google Search', url: 'https://www.google.com/' },
      { id: 'tab-2', title: 'Notion Workspace Pricing', url: 'https://www.notion.so/pricing' },
    ],
  };

  assert.equal(resolveRequestedTabId({ tab_id: '[tab-2]' }, preState), 'tab-2');
  assert.equal(resolveRequestedTabId({ target: '2' }, preState), 'tab-2');
  assert.equal(
    resolveRequestedTabId({ type: 'switch_tab', summary: 'Switch back to Notion pricing tab' }, preState),
    'tab-2'
  );
  assert.equal(resolveRequestedTabId({ tab_id: 'tab-99' }, preState), null);
});

test('Prompt builder and decision guardrails preserve vision schema rules and stagnation tracking', () => {
  const sysTextOnly = buildSystemInstruction(false);
  assert.ok(sysTextOnly.includes("Do NOT call 'request_screenshot'"));
  const schemaNative = buildAgentResponseSchema(true);
  assert.ok(!schemaNative.required.includes('thought'));
  const schemaStandard = buildAgentResponseSchema(false);
  assert.ok(schemaStandard.required.includes('thought'));

  const mem = normalizeAndBoundAgentMemory(null);
  const normalized = normalizeAgentDecision({
    llmResult: {
      parsed: {
        agent_text: 'Clicking next button',
        action: { type: 'click', target: 'el-4', summary: 'Click Next' },
        task_status: 'processing',
        should_call_myself: true,
        task: { title: 'Test', summary: 'Test', approach: 'Test', status: 'processing' },
      },
    },
    active_task: null,
    agent_memory: null,
    incomingMemoryState: mem,
    visionAvailable: true,
    hasScreenshot: false,
  });
  assert.equal(normalized.actionTypeFinal, 'click');
  assert.equal(normalized.decision.should_call_myself, true);

  updateTaskProgressAndCaptureFailedRoutes({
    decision: normalized.decision,
    active_task: { last_action_key: 'click:el-4:"Next"', stagnant_count: 1 },
    actionTypeFinal: normalized.actionTypeFinal,
    execOutcome: {
      executionResult: { success: true },
      updatedBrowserState: {
        url: 'https://example.com/step1',
        activeTabId: 'tab-1',
        accessibilityTree: '- [el-4] button "Next" @ (100, 100)',
      },
      failed: false,
    },
    currentLiveState: {
      url: 'https://example.com/step1',
      activeTabId: 'tab-1',
      accessibilityTree: '- [el-4] button "Next" @ (100, 100)',
    },
    currentUrl: 'https://example.com/step1',
    currentTitle: 'Step 1',
    activeTabId: 'tab-1',
    currentPathKey: 'https://example.com/step1',
    pageTextDigest: 'Step 1 content',
    totalPageChars: 14,
    aboveCount: 0,
    belowCount: 0,
    visionAvailable: true,
    prevSamePathTurns: 1,
    prevStagnantCount: 1,
    prevConsecutiveScrolls: 0,
    prevSingleGridTypes: 0,
    prevCopyReads: 0,
  });
  assert.equal(normalized.decision.task.stagnant_count, 2);
  assert.ok(normalized.decision.task.attempted_action_keys.includes('click:el-4:"Next"'));
});

