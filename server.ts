import express from 'express';
import type { Request, Response } from 'express';
import { createServer as createViteServer } from 'vite';
import http from 'http';
import { WebSocketServer, WebSocket } from 'ws';
import dotenv from 'dotenv';
import path from 'path';
import AdmZip from 'adm-zip';
import { chromiumManager } from './chromiumManager.ts';
import { extensionManager } from './extensionManager.ts';
import { llmGateway, LlmDiagnosticError, type LlmTurnMessage } from './llmProvider.ts';
import type { ActionReceipt, UiProfile } from './src/types/browser.ts';
import {
  isGenericSearchHost,
  validateNavigationUrlProvenance,
  buildActionReceipt,
  parseAxtSnapshot,
} from './actionVerification.ts';
import {
  createCoreAuthMiddleware,
  getCoreAuthConfig,
  isAllowedOrigin,
  verifyCoreWsUpgrade,
} from './coreAuth.ts';
import { beginAgentTask, getActivityStatus, markActivity } from './coreActivity.ts';

dotenv.config();

const app = express();
const server = http.createServer(app);
const PORT = 3000;

app.use(express.json({ limit: '25mb' }));

// Allow Firefox extension sidebar and popup to communicate freely with CORS + credentials
app.use((req, res, next) => {
  res.removeHeader('X-Frame-Options');
  const origin = req.headers.origin;
  const { allowedOrigins } = getCoreAuthConfig();
  if (origin) {
    if (isAllowedOrigin(origin, allowedOrigins, req)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Vary', 'Origin');
    }
  } else {
    res.setHeader('Access-Control-Allow-Origin', '*');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }
  next();
});

app.use(createCoreAuthMiddleware());

// Helper to determine the active browser target (Local Firefox via Extension vs Cloud Chromium)
function getActiveBrowserManager() {
  if (extensionManager.getActiveTarget() === 'extension' && extensionManager.isConnected()) {
    return extensionManager;
  }
  return chromiumManager;
}

// --- Firefox Extension Bridge Endpoints ---

// Check connection status & active target
app.get('/api/extension/status', (_req: Request, res: Response) => {
  return res.json({
    connected: extensionManager.isConnected(),
    target: extensionManager.getActiveTarget(),
    clientInfo: extensionManager.getClientInfo(),
  });
});

// Toggle target (Cloud Chromium vs Local Firefox)
app.post('/api/extension/target', (req: Request, res: Response) => {
  const { target } = req.body;
  if (target === 'cloud' || target === 'extension') {
    extensionManager.setActiveTarget(target);
  }
  return res.json({
    success: true,
    target: extensionManager.getActiveTarget(),
    connected: extensionManager.isConnected(),
    clientInfo: extensionManager.getClientInfo(),
  });
});

// Long-polling endpoint for Firefox Extension background script
app.post('/api/extension/poll', async (req: Request, res: Response) => {
  try {
    extensionManager.registerClient(req.body);
    const command = await extensionManager.pollNextCommand(25000);
    return res.json({ command });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// Response endpoint for Firefox Extension
app.post('/api/extension/respond', (req: Request, res: Response) => {
  try {
    const { commandId, result, error } = req.body;
    const handled = extensionManager.handleCommandResponse(commandId, result, error);
    return res.json({ success: handled });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// Heartbeat endpoint for Firefox Extension
app.post('/api/extension/heartbeat', (req: Request, res: Response) => {
  try {
    const { activeTabTitle, activeTabUrl } = req.body || {};
    if (!extensionManager.getClientInfo()) {
      extensionManager.registerClient(req.body || {});
    } else {
      extensionManager.updateHeartbeat(activeTabTitle, activeTabUrl);
    }
    return res.json({
      success: true,
      connected: extensionManager.isConnected(),
      target: extensionManager.getActiveTarget(),
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// Download Firefox Extension as a ready-to-load .zip file with the active origin URL baked in
app.get('/api/extension/download', (req: Request, res: Response) => {
  try {
    const extDir = path.join(process.cwd(), 'firefox-extension');
    const zip = new AdmZip();
    zip.addLocalFolder(extDir);

    const proto = (req.headers['x-forwarded-proto'] as string)?.split(',')[0]?.trim() || req.protocol || 'https';
    const host = (req.headers['x-forwarded-host'] as string)?.split(',')[0]?.trim() || req.get('host');
    if (host) {
      const origin = `${proto}://${host}`;
      const urlRegex = /(http:\/\/localhost:3000|https:\/\/ais-[a-zA-Z0-9-]+\.[a-zA-Z0-9.-]+\.run\.app)/g;
      for (const fileName of ['background.js', 'sidebar.js', 'popup.js']) {
        const entry = zip.getEntry(fileName);
        if (entry) {
          const content = entry.getData().toString('utf8').replace(urlRegex, origin);
          zip.updateFile(fileName, Buffer.from(content, 'utf8'));
        }
      }
    }

    const zipBuffer = zip.toBuffer();

    res.set({
      'Content-Type': 'application/zip',
      'Content-Disposition': 'attachment; filename="firefox-agent-bridge.zip"',
      'Content-Length': zipBuffer.length.toString(),
    });
    return res.send(zipBuffer);
  } catch (err: any) {
    console.error('Failed to create extension zip:', err);
    return res.status(500).json({ error: err.message });
  }
});

// --- Stealth Tunnel & Proxy Management Endpoints ---

app.get('/api/health', (_req: Request, res: Response) => {
  return res.json({ ok: true, status: 'healthy' });
});

app.get('/api/activity', (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  const rawThreshold = typeof req.query.thresholdMs === 'string' ? Number(req.query.thresholdMs) : NaN;
  return res.json(getActivityStatus(Number.isFinite(rawThreshold) && rawThreshold > 0 ? rawThreshold : undefined));
});

app.get('/api/proxy/status', (_req: Request, res: Response) => {
  try {
    const proxyConfig = chromiumManager.getProxyConfig();
    return res.json({
      success: true,
      proxyConfig,
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

app.post('/api/proxy/configure', async (req: Request, res: Response) => {
  markActivity();
  try {
    const { enabled, server, username, password } = req.body || {};
    const wantEnabled = Boolean(enabled);

    if (wantEnabled && !String(server || '').trim()) {
      return res.json({
        success: false,
        proxyConfig: chromiumManager.getProxyConfig(),
        error: 'Enter a Proxy Server URL first (for example http://bore.pub:12345).',
      });
    }

    const result = await chromiumManager.setProxyConfig({
      enabled: wantEnabled,
      server: wantEnabled ? String(server || '') : String(server || ''),
      username: username || '',
      password: password || '',
    });

    return res.json({
      success: result.success,
      proxyConfig: chromiumManager.getProxyConfig(),
      ipInfo: result.ipInfo,
      error: result.error,
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

app.post('/api/proxy/test', async (_req: Request, res: Response) => {
  markActivity();
  try {
    const ipInfo = await chromiumManager.checkEgressIp();
    return res.json({
      success: true,
      ipInfo,
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// --- Unified OpenAI-Compatible Inference + Optional VLM Endpoints ---

app.get('/api/llm/status', (_req: Request, res: Response) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    return res.json({
      success: true,
      config: llmGateway.getPublicConfig(),
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/llm/configure', (req: Request, res: Response) => {
  markActivity();
  try {
    const { provider, custom } = req.body || {};
    const config = llmGateway.configure({ provider, custom });
    return res.json({
      success: true,
      config,
    });
  } catch (err: any) {
    return res.status(400).json({
      success: false,
      config: llmGateway.getPublicConfig(),
      error: err.message,
    });
  }
});

app.post('/api/llm/test', async (req: Request, res: Response) => {
  markActivity();
  try {
    const { custom, target } = req.body || {};
    const testTarget = target === 'vision' ? 'vision' : 'primary';
    const result = await llmGateway.testCustomConnection(custom, testTarget);
    return res.json(result);
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/browser/session/reset', async (_req: Request, res: Response) => {
  markActivity();
  try {
    const state = await chromiumManager.resetSession();
    return res.json({
      success: true,
      state,
    });
  } catch (err: any) {
    console.error('Failed to reset persistent browser session:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

// 1. Get Live Browser State (from active manager: Local Firefox or Cloud Chromium)
app.get('/api/firefox/state', async (_req: Request, res: Response) => {
  try {
    const manager = getActiveBrowserManager();
    const state = await manager.getState();
    const isExtension = manager === extensionManager;
    return res.json({
      success: true,
      ...state,
      isLocalBrowser: isExtension,
      isChromium: !isExtension,
      clientName: isExtension ? 'Firefox on antiX Linux' : 'Cloud Stealth Engine (Patchright)',
      activeTarget: extensionManager.getActiveTarget(),
      isExtensionConnected: extensionManager.isConnected(),
    });
  } catch (err: any) {
    console.error('Failed to get browser state:', err);
    // If extension failed, provide fallback
    if (extensionManager.getActiveTarget() === 'extension') {
      try {
        const fallbackState = await chromiumManager.getState();
        return res.json({
          success: true,
          ...fallbackState,
          isLocalBrowser: false,
          isChromium: true,
          activeTarget: 'extension',
          isExtensionConnected: false,
          warning: 'Firefox extension disconnected, displaying Cloud Chromium state.',
        });
      } catch (_) {}
    }
    return res.status(500).json({ success: false, error: err.message });
  }
});

// Lightweight non-queueing JPEG preview endpoint for UI updates without contending with agent opQueue
app.get('/api/chromium/screenshot', async (_req: Request, res: Response) => {
  try {
    const preview = await chromiumManager.captureScreenshotPreview();
    return res.json({
      success: Boolean(preview?.screenshotBase64),
      screenshotBase64: preview?.screenshotBase64 || '',
      url: preview?.url || '',
      activeTabId: preview?.activeTabId || '',
    });
  } catch (err: any) {
    return res.status(200).json({ success: false, screenshotBase64: '', error: err?.message || 'Preview unavailable' });
  }
});

// SSE screencast fallback for environments/proxies where WebSocket upgrade isn't available
app.get('/api/chromium/screencast-sse', (req: Request, res: Response) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  let closed = false;
  let waitingDrain = false;
  let pendingSseBuf: Buffer | null = null;
  let sseThrottleTimer: NodeJS.Timeout | null = null;
  let lastFrameSentAt = 0;

  const flushSseFrame = () => {
    if (closed || res.writableEnded || waitingDrain || !pendingSseBuf) return;
    const now = Date.now();
    const elapsed = now - lastFrameSentAt;
    if (elapsed < 20) {
      if (!sseThrottleTimer) {
        sseThrottleTimer = setTimeout(() => {
          sseThrottleTimer = null;
          flushSseFrame();
        }, 20 - elapsed);
      }
      return;
    }
    const buf = pendingSseBuf;
    pendingSseBuf = null;
    lastFrameSentAt = now;
    const ok = res.write(`event: frame\ndata: ${buf.toString('base64')}\n\n`);
    if (!ok) {
      waitingDrain = true;
    }
  };

  res.on('drain', () => {
    waitingDrain = false;
    flushSseFrame();
  });

  const unsubscribe = chromiumManager.subscribeScreencast(
    (frameBuf) => {
      if (closed || res.writableEnded) return;
      pendingSseBuf = frameBuf;
      flushSseFrame();
    },
    (meta) => {
      if (closed || res.writableEnded) return;
      res.write(`event: meta\ndata: ${JSON.stringify(meta)}\n\n`);
    }
  );

  const keepalive = setInterval(() => {
    if (!closed && !res.writableEnded) {
      res.write(': keepalive\n\n');
    }
  }, 15000);

  req.on('close', () => {
    closed = true;
    clearInterval(keepalive);
    if (sseThrottleTimer) {
      clearTimeout(sseThrottleTimer);
      sseThrottleTimer = null;
    }
    pendingSseBuf = null;
    unsubscribe();
  });
});

// Fast zero-AX manual input endpoint (used as fallback when WebSocket isn't open)
app.post('/api/chromium/input', (req: Request, res: Response) => {
  try {
    const payload = req.body;
    if (!payload || typeof payload.type !== 'string') {
      return res.status(400).json({ success: false, error: 'Invalid input payload' });
    }
    markActivity();
    void chromiumManager.dispatchManualInput(payload);
    return res.json({ success: true });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Input dispatch failed' });
  }
});

// 2. Direct Browser Operations (Dispatched to active manager)
app.post('/api/firefox/action', async (req: Request, res: Response) => {
  markActivity();
  try {
    const manager = getActiveBrowserManager();
    const { action, ...params } = req.body;

    const actionOpts = params.skipScreenshot ? { skipScreenshot: true } : undefined;

    if (action === 'navigate') {
      const state = 'clickVisual' in manager ? await manager.navigate(params.url, actionOpts) : await manager.navigate(params.url);
      return res.json({ success: true, state });
    }

    if (action === 'open_tab') {
      const state = 'clickVisual' in manager ? await manager.openTab(params.url, actionOpts) : await manager.openTab(params.url);
      return res.json({ success: true, state });
    }

    if (action === 'switch_tab') {
      const state = 'clickVisual' in manager ? await manager.switchTab(params.tab_id, actionOpts) : await manager.switchTab(params.tab_id);
      return res.json({ success: true, state });
    }

    if (action === 'close_tab') {
      const state = 'clickVisual' in manager ? await manager.closeTab(params.tab_id, actionOpts) : await manager.closeTab(params.tab_id);
      return res.json({ success: true, state });
    }

    if (action === 'click') {
      const result = await manager.click(params.target);
      return res.json(result);
    }

    if (action === 'click_visual') {
      const label = String(params.text || params.target || '').trim();
      if ('clickVisual' in manager) {
        const result = await (manager as any).clickVisual(label, params.x, params.y);
        return res.json(result);
      }
      if (label) {
        const result = await manager.click(label);
        return res.json(result);
      }
      return res.status(400).json({ success: false, error: 'click_visual requires text or target.' });
    }

    if (action === 'click_at') {
      if ('clickAt' in manager && typeof params.x === 'number' && typeof params.y === 'number') {
        const result = await (manager as any).clickAt(params.x, params.y);
        return res.json(result);
      }
      return res.status(400).json({ success: false, error: 'click_at requires x, y coordinates on Chromium engine.' });
    }

    if (action === 'right_click') {
      const result = await manager.rightClick(params.target);
      return res.json(result);
    }

    if (action === 'hover') {
      const result = await manager.hover(params.target);
      return res.json(result);
    }

    if (action === 'press_key') {
      const result = await manager.pressKey(params.key);
      return res.json(result);
    }

    if (action === 'drag_and_drop') {
      const result =
        'clickVisual' in manager
          ? await (manager as typeof chromiumManager).dragAndDrop({
              source: params.source,
              target: params.target,
              from_x: params.from_x,
              from_y: params.from_y,
              x: params.x,
              y: params.y,
              path: params.path,
            })
          : await manager.dragAndDrop(params.source, params.target);
      return res.json(result);
    }

    if (action === 'mouse_click') {
      if ('mouseClickCoordinates' in manager) {
        const state = await (manager as any).mouseClickCoordinates(params.x, params.y);
        return res.json({ success: true, state });
      }
      const state = await (manager as typeof chromiumManager).getState();
      return res.json({ success: true, state });
    }

    if (action === 'keyboard_type') {
      if ('keyboardType' in manager) {
        const state = await (manager as any).keyboardType(params.text || '');
        return res.json({ success: true, state });
      }
      const state = await (manager as typeof chromiumManager).getState();
      return res.json({ success: true, state });
    }

    if (action === 'keyboard_press') {
      if ('keyboardPress' in manager) {
        const state = await (manager as any).keyboardPress(params.key || 'Enter');
        return res.json({ success: true, state });
      }
      const result = await (manager as typeof chromiumManager).pressKey(params.key || 'Enter');
      return res.json(result);
    }

    if (action === 'clear_input') {
      if ('clearFocusedInput' in manager) {
        const state = await (manager as any).clearFocusedInput();
        return res.json({ success: true, state });
      }
      const state = await (manager as typeof chromiumManager).getState();
      return res.json({ success: true, state });
    }

    if (action === 'double_click') {
      if ('doubleClick' in manager) {
        const result = await (manager as typeof chromiumManager).doubleClick(params.target, params.x, params.y);
        return res.json(result);
      }
      const result = await manager.click(params.target);
      return res.json(result);
    }

    if (action === 'type') {
      const result = 'clickVisual' in manager
        ? await (manager as typeof chromiumManager).type(params.target || '', params.value, params.submit, { clear: params.clear })
        : await manager.type(params.target, params.value, params.submit);
      return res.json(result);
    }

    if (action === 'select_option') {
      if ('selectOption' in manager) {
        const result = await (manager as any).selectOption(params.target, String(params.value ?? params.text ?? ''));
        return res.json(result);
      }
      return res.status(400).json({ success: false, error: 'select_option is supported on Chromium engine.' });
    }

    if (action === 'scroll_to_text') {
      if ('scrollToText' in manager) {
        const result = await (manager as any).scrollToText(String(params.text || params.value || params.target || ''));
        return res.json(result);
      }
      const state = await (manager as any).scroll('down', 500);
      return res.json({ success: true, state });
    }

    if (action === 'wait') {
      if ('smartWait' in manager) {
        const result = await (manager as any).smartWait();
        return res.json(result);
      }
      await new Promise((r) => setTimeout(r, 450));
      const state = await manager.getState();
      return res.json({ success: true, state });
    }

    if (action === 'scroll') {
      const state = await (manager as any).scroll(params.direction, params.amount, params.x, params.y);
      return res.json({ success: true, state });
    }

    if (action === 'go_back') {
      if ('goBack' in manager) {
        const state = await (manager as typeof chromiumManager).goBack(actionOpts);
        return res.json({ success: true, state });
      }
      const result = await manager.pressKey('Alt+ArrowLeft');
      return res.json(result);
    }

    if (action === 'go_forward') {
      if ('goForward' in manager) {
        const state = await (manager as typeof chromiumManager).goForward(actionOpts);
        return res.json({ success: true, state });
      }
      const result = await manager.pressKey('Alt+ArrowRight');
      return res.json(result);
    }

    return res.status(400).json({ error: `Unknown action: ${action}` });
  } catch (err: any) {
    console.error('Failed to execute browser action:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
});

function resolveRequestedTabId(act: any, preState: any): string | null {
  const tabs: Array<{ id: string; title?: string; url?: string }> = Array.isArray(preState?.tabs)
    ? preState.tabs
    : [];
  if (tabs.length === 0) return null;

  const activeId = String(preState?.activeTabId || '');
  const rawCandidate = String(act?.tab_id || act?.target || act?.text || act?.url || '').trim();
  const clean = rawCandidate
    .replace(/^\[+/, '')
    .replace(/\]+$/, '')
    .replace(/^tab_id\s*=\s*["']?/i, '')
    .replace(/["']$/, '')
    .trim();

  if (clean) {
    const exact = tabs.find((t) => String(t.id) === clean);
    if (exact) return String(exact.id);

    const lower = clean.toLowerCase();
    const ci = tabs.find((t) => String(t.id).toLowerCase() === lower);
    if (ci) return String(ci.id);

    if (/^\d+$/.test(clean)) {
      const asTab = tabs.find((t) => String(t.id).toLowerCase() === `tab-${clean}`);
      if (asTab) return String(asTab.id);
      const idx = Number(clean) - 1;
      if (idx >= 0 && idx < tabs.length) return String(tabs[idx].id);
      return null;
    }

    if (/^tab[-_]\d+$/i.test(clean)) {
      return null;
    }

    const orderedTabs = [
      ...tabs.filter((t) => String(t.id) !== activeId),
      ...tabs.filter((t) => String(t.id) === activeId),
    ];
    for (const t of orderedTabs) {
      const hay = `${t.title || ''} ${t.url || ''}`.toLowerCase();
      if (hay.includes(lower)) return String(t.id);
    }

    const tokens = lower.split(/[^a-z0-9]+/).filter((tok) => tok.length >= 3);
    let bestId: string | null = null;
    let bestScore = 0;
    let tied = false;
    for (const t of orderedTabs) {
      const hay = `${t.title || ''} ${t.url || ''}`.toLowerCase();
      let score = 0;
      for (const tok of tokens) {
        if (hay.includes(tok)) score++;
      }
      if (score > bestScore) {
        bestScore = score;
        bestId = String(t.id);
        tied = false;
      } else if (score > 0 && score === bestScore) {
        tied = true;
      }
    }
    return bestScore > 0 && !tied ? bestId : null;
  }

  // Fallback when model omitted tab_id/target: match act.summary tokens against non-active tabs
  const stopWords = new Set([
    'switch', 'switching', 'close', 'closing', 'tab', 'tabs', 'open', 'opened',
    'active', 'back', 'page', 'compare', 'options', 'data', 'check', 'view',
    'before', 'with', 'into', 'from', 'that', 'this', 'the', 'and', 'for', 'are', 'get',
  ]);
  const summaryTokens = String(act?.summary || '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((tok) => tok.length >= 3 && !stopWords.has(tok));
  const candidates = tabs.filter((t) => String(t.id) !== activeId);

  if (summaryTokens.length > 0 && candidates.length > 0) {
    let bestId: string | null = null;
    let bestScore = 0;
    let tied = false;
    for (const t of candidates) {
      const hay = `${t.title || ''} ${t.url || ''}`.toLowerCase();
      let score = 0;
      for (const tok of summaryTokens) {
        if (hay.includes(tok)) score++;
      }
      if (score > bestScore) {
        bestScore = score;
        bestId = String(t.id);
        tied = false;
      } else if (score > 0 && score === bestScore) {
        tied = true;
      }
    }
    if (bestScore > 0 && !tied) return bestId;
  }

  if (String(act?.type || '').toLowerCase() === 'switch_tab' && candidates.length === 1) {
    return String(candidates[0].id);
  }

  return null;
}

const AGENT_MEMORY_LIMITS = {
  MAX_FAILED_ROUTES: 12,
  MAX_WORKING_NOTES: 16,
  MAX_FACTS: 24,
  MAX_CANDIDATES: 12,
  MAX_FAILED_ROUTE_CHARS: 120,
  MAX_FAILED_REASON_CHARS: 180,
  MAX_NOTE_CHARS: 320,
  MAX_KEY_CHARS: 80,
  MAX_VALUE_CHARS: 400,
  MAX_CANDIDATE_NAME_CHARS: 120,
  MAX_CANDIDATE_PRICE_CHARS: 60,
  MAX_CANDIDATE_SOURCE_CHARS: 100,
  MAX_CANDIDATE_DETAILS_CHARS: 240,
  MAX_SCRATCHPAD_CHARS: 1800,
  MAX_TOTAL_CHARS: 4800, // ~1,200 tokens compact general-purpose RAM
} as const;

function extractNormalizedHost(rawInput: string): string {
  const s = String(rawInput || '').trim();
  if (!s || /\s/.test(s)) return '';
  if (/^(?:about|chrome|edge|file|javascript|data):/i.test(s)) return '';
  const hasProtocol = /^https?:\/\//i.test(s);
  if (!hasProtocol && !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d+)?(?:[/?#].*)?$/i.test(s)) {
    return '';
  }
  try {
    const parsed = new URL(hasProtocol ? s : `https://${s}`);
    return parsed.hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

function isKnownBlockedOrDeadPage(
  title: string,
  pageText: string,
  elementCount: number,
  aboveCount: number,
  belowCount: number,
  totalPageChars: number
): boolean {
  const combinedHead = `${String(title || '').toLowerCase()} ${String(pageText || '').slice(0, 900).toLowerCase()}`;
  const hasBlockSignal =
    /\b(access denied|attention required|just a moment|robot check|are you human|verify you are a human|unusual traffic|pardon our interruption|request blocked|sorry! something went wrong|403 forbidden|error 403|429 too many requests|503 service unavailable|this site can'?t be reached|err_timed_out|err_connection|this page isn'?t working|sorry, you have been blocked)\b/i.test(
      combinedHead
    );
  if (hasBlockSignal) return true;
  const isDeadDom = elementCount <= 2 && aboveCount === 0 && belowCount === 0 && totalPageChars < 80;
  return isDeadDom;
}

function findMatchingFailedRoute(
  targetUrl: string,
  failedRoutes?: Array<{ route: string; reason: string }>,
  userPrompt?: string,
  myself?: boolean
): { route: string; reason: string } | null {
  if (!Array.isArray(failedRoutes) || failedRoutes.length === 0) return null;
  const targetHost = extractNormalizedHost(targetUrl);
  if (!targetHost) return null;

  for (const entry of failedRoutes) {
    if (!entry || !entry.route) continue;
    const entryHost = extractNormalizedHost(entry.route);
    if (!entryHost) continue;
    const isHostMatch =
      targetHost === entryHost ||
      targetHost.endsWith(`.${entryHost}`) ||
      entryHost.endsWith(`.${targetHost}`);
    if (!isHostMatch) continue;

    // Allow revisit ONLY when user starts a fresh non-autonomous turn explicitly naming that host
    const userExplicitlyRequested =
      !myself && Boolean(userPrompt) && String(userPrompt).toLowerCase().includes(entryHost);
    if (userExplicitlyRequested) continue;

    return { route: entry.route, reason: entry.reason };
  }
  return null;
}

interface NormalizedAgentMemoryResult {
  memory: {
    scratchpad?: string;
    working_notes: string[];
    facts: Array<{ key: string; value: string }>;
    candidates: Array<{ name: string; price?: string; source?: string; details?: string }>;
    failed_routes: Array<{ route: string; reason: string }>;
  };
  stats: {
    failedRoutesCount: number;
    notesCount: number;
    factsCount: number;
    candidatesCount: number;
    scratchpadChars: number;
    totalChars: number;
    trimmedCount: number;
    nearLimit: boolean;
  };
}

function normalizeAndBoundAgentMemory(raw: any): NormalizedAgentMemoryResult {
  const clip = (val: any, maxLen: number, preserveNewlines = false): string => {
    const rawStr = String(val ?? '');
    const s = preserveNewlines
      ? rawStr.replace(/\r\n/g, '\n').replace(/[ \t]+/g, ' ').trim()
      : rawStr.replace(/\s+/g, ' ').trim();
    return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s;
  };

  let trimmedCount = 0;

  // 1. failed_routes (highest priority — dedupe by normalized host or lowercase route)
  const failedRaw = Array.isArray(raw?.failed_routes) ? raw.failed_routes : [];
  const failedMap = new Map<string, { route: string; reason: string }>();
  for (const item of failedRaw) {
    if (!item || typeof item !== 'object') continue;
    const rawRoute = clip(item.route, AGENT_MEMORY_LIMITS.MAX_FAILED_ROUTE_CHARS);
    if (!rawRoute) continue;
    const reason = clip(item.reason || 'Failed or blocked route', AGENT_MEMORY_LIMITS.MAX_FAILED_REASON_CHARS);
    const normHost = extractNormalizedHost(rawRoute);
    const dedupeKey = normHost || rawRoute.toLowerCase();
    if (failedMap.has(dedupeKey)) failedMap.delete(dedupeKey);
    failedMap.set(dedupeKey, { route: normHost || rawRoute, reason });
  }
  let failed_routes = Array.from(failedMap.values());
  if (failed_routes.length > AGENT_MEMORY_LIMITS.MAX_FAILED_ROUTES) {
    const overflow = failed_routes.length - AGENT_MEMORY_LIMITS.MAX_FAILED_ROUTES;
    trimmedCount += overflow;
    failed_routes = failed_routes.slice(overflow);
  }

  // 2. working_notes (keep latest order, case-insensitive dedupe)
  const notesRaw = Array.isArray(raw?.working_notes) ? raw.working_notes : [];
  const notesMap = new Map<string, string>();
  for (const item of notesRaw) {
    const clean = clip(item, AGENT_MEMORY_LIMITS.MAX_NOTE_CHARS);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (notesMap.has(key)) notesMap.delete(key);
    notesMap.set(key, clean);
  }
  let working_notes = Array.from(notesMap.values());
  if (working_notes.length > AGENT_MEMORY_LIMITS.MAX_WORKING_NOTES) {
    const overflow = working_notes.length - AGENT_MEMORY_LIMITS.MAX_WORKING_NOTES;
    trimmedCount += overflow;
    working_notes = working_notes.slice(overflow);
  }

  // 3. facts (dedupe by lowercased key keeping latest value)
  const factsRaw = Array.isArray(raw?.facts) ? raw.facts : [];
  const factsMap = new Map<string, { key: string; value: string }>();
  for (const item of factsRaw) {
    if (!item || typeof item !== 'object') continue;
    const key = clip(item.key, AGENT_MEMORY_LIMITS.MAX_KEY_CHARS);
    const value = clip(item.value, AGENT_MEMORY_LIMITS.MAX_VALUE_CHARS);
    if (!key || !value) continue;
    const normK = key.toLowerCase();
    if (factsMap.has(normK)) factsMap.delete(normK);
    factsMap.set(normK, { key, value });
  }
  let facts = Array.from(factsMap.values());
  if (facts.length > AGENT_MEMORY_LIMITS.MAX_FACTS) {
    const overflow = facts.length - AGENT_MEMORY_LIMITS.MAX_FACTS;
    trimmedCount += overflow;
    facts = facts.slice(overflow);
  }

  // 4. candidates (dedupe by lowercased name + source keeping latest entry)
  const candRaw = Array.isArray(raw?.candidates) ? raw.candidates : [];
  const candMap = new Map<string, { name: string; price?: string; source?: string; details?: string }>();
  for (const item of candRaw) {
    if (!item || typeof item !== 'object') continue;
    const name = clip(item.name, AGENT_MEMORY_LIMITS.MAX_CANDIDATE_NAME_CHARS);
    if (!name) continue;
    const price = item.price !== undefined ? clip(item.price, AGENT_MEMORY_LIMITS.MAX_CANDIDATE_PRICE_CHARS) : '';
    const source = item.source !== undefined ? clip(item.source, AGENT_MEMORY_LIMITS.MAX_CANDIDATE_SOURCE_CHARS) : '';
    const details = item.details !== undefined ? clip(item.details, AGENT_MEMORY_LIMITS.MAX_CANDIDATE_DETAILS_CHARS) : '';
    const entry: { name: string; price?: string; source?: string; details?: string } = { name };
    if (price) entry.price = price;
    if (source) entry.source = source;
    if (details) entry.details = details;
    const dedupeKey = `${name.toLowerCase()}|${source.toLowerCase()}`;
    if (candMap.has(dedupeKey)) candMap.delete(dedupeKey);
    candMap.set(dedupeKey, entry);
  }
  let candidates = Array.from(candMap.values());
  if (candidates.length > AGENT_MEMORY_LIMITS.MAX_CANDIDATES) {
    const overflow = candidates.length - AGENT_MEMORY_LIMITS.MAX_CANDIDATES;
    trimmedCount += overflow;
    candidates = candidates.slice(overflow);
  }

  // 5. Optional freeform scratchpad (preserves newlines for drafts, tables, multi-line notes)
  const rawScratchpad = typeof raw?.scratchpad === 'string' ? raw.scratchpad : '';
  const scratchpadClean = clip(rawScratchpad, AGENT_MEMORY_LIMITS.MAX_SCRATCHPAD_CHARS, true);
  if (rawScratchpad.trim().length > AGENT_MEMORY_LIMITS.MAX_SCRATCHPAD_CHARS) {
    trimmedCount++;
  }

  // 6. Enforce total serialized char budget (~1,200 tokens).
  // Prune working_notes -> candidates -> scratchpad -> facts -> failed_routes LAST so dead routes are preserved!
  const memory: NormalizedAgentMemoryResult['memory'] = {
    ...(scratchpadClean ? { scratchpad: scratchpadClean } : {}),
    failed_routes,
    working_notes,
    facts,
    candidates,
  };
  while (JSON.stringify(memory).length > AGENT_MEMORY_LIMITS.MAX_TOTAL_CHARS) {
    if (memory.working_notes.length > 0) {
      memory.working_notes.shift();
      trimmedCount++;
    } else if (memory.candidates.length > 0) {
      memory.candidates.shift();
      trimmedCount++;
    } else if (memory.scratchpad && memory.scratchpad.length > 200) {
      memory.scratchpad = `${memory.scratchpad.slice(0, Math.max(0, memory.scratchpad.length - 300)).trimEnd()}…`;
      trimmedCount++;
    } else if (memory.scratchpad) {
      delete memory.scratchpad;
      trimmedCount++;
    } else if (memory.facts.length > 0) {
      memory.facts.shift();
      trimmedCount++;
    } else if (memory.failed_routes.length > 0) {
      memory.failed_routes.shift();
      trimmedCount++;
    } else {
      break;
    }
  }

  const totalChars = JSON.stringify(memory).length;
  const scratchpadChars = memory.scratchpad ? memory.scratchpad.length : 0;
  const nearLimit =
    trimmedCount > 0 ||
    totalChars >= Math.round(AGENT_MEMORY_LIMITS.MAX_TOTAL_CHARS * 0.78) ||
    memory.working_notes.length >= Math.round(AGENT_MEMORY_LIMITS.MAX_WORKING_NOTES * 0.85) ||
    memory.facts.length >= Math.round(AGENT_MEMORY_LIMITS.MAX_FACTS * 0.85) ||
    memory.candidates.length >= Math.round(AGENT_MEMORY_LIMITS.MAX_CANDIDATES * 0.85) ||
    memory.failed_routes.length >= Math.round(AGENT_MEMORY_LIMITS.MAX_FAILED_ROUTES * 0.85);

  return {
    memory,
    stats: {
      failedRoutesCount: memory.failed_routes.length,
      notesCount: memory.working_notes.length,
      factsCount: memory.facts.length,
      candidatesCount: memory.candidates.length,
      scratchpadChars,
      totalChars,
      trimmedCount,
      nearLimit,
    },
  };
}

async function executeBrowserAction(
  browserManager: any,
  act: any,
  preState?: any,
  options?: {
    isPauseWait?: boolean;
    failedRoutes?: Array<{ route: string; reason: string }>;
    userPrompt?: string;
    myself?: boolean;
    agentMemory?: any;
    history?: any[];
  }
): Promise<{
  executionResult: any;
  updatedBrowserState: any;
  failed: boolean;
  errorMessage?: string;
}> {
  let executionResult: any = null;
  let updatedBrowserState: any = null;
  let failed = false;
  let errorMessage: string | undefined;
  const isChromiumManager = 'clickVisual' in browserManager;
  const actionStateOpts = isChromiumManager ? { skipScreenshot: true } : undefined;

  if (act) {
    try {
      if (act.type === 'click' && act.target) {
        executionResult = isChromiumManager
          ? await browserManager.click(act.target, actionStateOpts)
          : await browserManager.click(act.target);
      } else if (act.type === 'double_click' && (act.target || (typeof act.x === 'number' && typeof act.y === 'number'))) {
        if (isChromiumManager && 'doubleClick' in browserManager) {
          executionResult = await (browserManager as any).doubleClick(act.target, act.x, act.y, actionStateOpts);
        } else if (act.target) {
          executionResult = await browserManager.click(act.target);
        } else {
          failed = true;
          errorMessage = 'Coordinate double_click requires Chromium engine.';
        }
      } else if (act.type === 'click_visual' && (act.text || act.target || (typeof act.x === 'number' && typeof act.y === 'number'))) {
        const rawVisualText = String(act.text || '').trim();
        const rawVisualTarget = String(act.target || '').trim();
        const elementIdCandidate = /^el-\d+$/i.test(rawVisualTarget)
          ? rawVisualTarget
          : !rawVisualTarget && /^el-\d+$/i.test(rawVisualText)
            ? rawVisualText
            : '';

        if (!rawVisualText && elementIdCandidate) {
          // Guardrail: model passed an accessibility ID (el-X) to click_visual; route cleanly to primary click(el-X).
          executionResult = isChromiumManager
            ? await browserManager.click(elementIdCandidate, actionStateOpts)
            : await browserManager.click(elementIdCandidate);
        } else if (rawVisualText && /^el-\d+$/i.test(rawVisualText) && !rawVisualTarget) {
          executionResult = isChromiumManager
            ? await browserManager.click(rawVisualText, actionStateOpts)
            : await browserManager.click(rawVisualText);
        } else if (isChromiumManager) {
          executionResult = await browserManager.clickVisual(rawVisualText || rawVisualTarget, act.x, act.y, actionStateOpts);
        } else if (rawVisualText || rawVisualTarget) {
          executionResult = await browserManager.click(rawVisualText || rawVisualTarget);
        } else {
          failed = true;
          errorMessage = 'click_visual requires Chromium engine or a visible text label.';
        }
      } else if (act.type === 'click_at' && typeof act.x === 'number' && typeof act.y === 'number') {
        if (isChromiumManager && 'clickAt' in browserManager) {
          executionResult = await browserManager.clickAt(act.x, act.y, actionStateOpts);
        } else {
          failed = true;
          errorMessage = 'click_at coordinate fallback is only supported in Cloud/Mini Chromium mode.';
        }
      } else if (act.type === 'right_click' && act.target) {
        executionResult = isChromiumManager
          ? await browserManager.rightClick(act.target, actionStateOpts)
          : await browserManager.rightClick(act.target);
      } else if (act.type === 'hover' && act.target) {
        executionResult = isChromiumManager
          ? await browserManager.hover(act.target, actionStateOpts)
          : await browserManager.hover(act.target);
      } else if (act.type === 'hover_at' && typeof act.x === 'number' && typeof act.y === 'number') {
        if (isChromiumManager && 'hoverAt' in browserManager) {
          executionResult = await browserManager.hoverAt(act.x, act.y, actionStateOpts);
        } else {
          failed = true;
          errorMessage = 'hover_at requires Chromium engine.';
        }
      } else if (act.type === 'zoom_inspect' && typeof act.x === 'number' && typeof act.y === 'number') {
        if (isChromiumManager && 'zoomInspect' in browserManager) {
          executionResult = await browserManager.zoomInspect(act.x, act.y, act.radius, actionStateOpts);
        } else {
          failed = true;
          errorMessage = 'zoom_inspect requires Chromium engine.';
        }
      } else if (act.type === 'paste_data') {
        const rawPaste = String(act.value ?? act.text ?? '');
        if (isChromiumManager && 'pasteData' in browserManager) {
          executionResult = await browserManager.pasteData(
            {
              data: rawPaste,
              format: act.format || 'text',
              target: act.target,
            },
            actionStateOpts
          );
        } else {
          failed = true;
          errorMessage = 'paste_data requires Chromium engine.';
        }
      } else if (act.type === 'copy_read') {
        if (isChromiumManager && 'copyRead' in browserManager) {
          executionResult = await browserManager.copyRead(
            {
              selectAll: Boolean(act.select_all),
              target: act.target,
            },
            actionStateOpts
          );
        } else {
          failed = true;
          errorMessage = 'copy_read requires Chromium engine.';
        }
      } else if (act.type === 'run_macro') {
        if (isChromiumManager && 'runMacro' in browserManager) {
          executionResult = await browserManager.runMacro(Array.isArray(act.steps) ? act.steps : [], actionStateOpts);
        } else {
          failed = true;
          errorMessage = 'run_macro requires Chromium engine.';
        }
      } else if (act.type === 'press_key' && act.key) {
        executionResult = isChromiumManager
          ? await browserManager.pressKey(act.key, actionStateOpts)
          : await browserManager.pressKey(act.key);
      } else if (act.type === 'drag_and_drop') {
        if (isChromiumManager) {
          executionResult = await browserManager.dragAndDrop(
            {
              source: act.source,
              target: act.target,
              from_x: act.from_x,
              from_y: act.from_y,
              x: act.x,
              y: act.y,
              path: act.path,
            },
            actionStateOpts
          );
        } else if (act.source && act.target) {
          executionResult = await browserManager.dragAndDrop(act.source, act.target);
        } else {
          failed = true;
          errorMessage = 'Coordinate/path drag_and_drop requires Chromium engine (pass source and target in Firefox mode).';
        }
      } else if (act.type === 'type') {
        const rawValue = String(act.value ?? '').replace(/\r/g, '');
        const cleanValue = rawValue.includes('\t') || rawValue.includes('\n') ? rawValue : rawValue.trim();
        act.value = cleanValue;
        if (isChromiumManager) {
          executionResult = await browserManager.type(act.target || '', cleanValue, act.submit, {
            ...actionStateOpts,
            clear: act.clear,
          });
        } else if (act.target) {
          executionResult = await browserManager.type(act.target, cleanValue, act.submit);
        } else {
          failed = true;
          errorMessage = 'Targetless type requires Chromium engine (pass target "el-X" in Firefox mode).';
        }
      } else if (act.type === 'select_option' && act.target) {
        const optVal = String(act.value ?? act.text ?? '').trim();
        if (isChromiumManager && 'selectOption' in browserManager) {
          executionResult = await (browserManager as any).selectOption(act.target, optVal, actionStateOpts);
        } else {
          executionResult = await browserManager.type(act.target, optVal, false);
        }
      } else if (act.type === 'scroll_to_text' && (act.text || act.value || act.target)) {
        const findQuery = String(act.text || act.value || act.target || '').trim();
        if (isChromiumManager && 'scrollToText' in browserManager) {
          executionResult = await (browserManager as any).scrollToText(findQuery, actionStateOpts);
        } else {
          updatedBrowserState = await browserManager.scroll('down', 500);
        }
      } else if (act.type === 'scroll') {
        updatedBrowserState = isChromiumManager
          ? await browserManager.scroll(act.direction || 'down', act.amount || 400, act.x, act.y, actionStateOpts)
          : await browserManager.scroll(act.direction || 'down', act.amount || 400, act.x, act.y);
        const scrollOutcome = (updatedBrowserState as any)?.lastScrollResult;
        if (scrollOutcome && scrollOutcome.moved === false) {
          failed = true;
          const panesList =
            Array.isArray(updatedBrowserState?.scrollablePanes) && updatedBrowserState.scrollablePanes.length > 0
              ? ` Visible scrollable panes: ${updatedBrowserState.scrollablePanes
                  .map(
                    (p: any) =>
                      `"${p.label}" at x=${p.x}, y=${p.y} (${p.percent}%, canDown=${p.canScrollDown ? 'YES' : 'no'}, canUp=${p.canScrollUp ? 'YES' : 'no'})`
                  )
                  .join('; ')}`
              : '';
          errorMessage = `${scrollOutcome.error || `scroll(${act.direction || 'down'}) moved 0px.`}${panesList}`;
        }
      } else if (act.type === 'go_back') {
        if ('goBack' in browserManager) {
          updatedBrowserState = isChromiumManager
            ? await browserManager.goBack(actionStateOpts)
            : await browserManager.goBack();
        } else {
          executionResult = await browserManager.pressKey('Alt+ArrowLeft');
        }
      } else if (act.type === 'navigate' && act.url) {
        const blockedMatch = findMatchingFailedRoute(
          act.url,
          options?.failedRoutes,
          options?.userPrompt,
          options?.myself
        );
        const provenanceCheck = blockedMatch
          ? null
          : validateNavigationUrlProvenance(act.url, {
              observedUrls: isChromiumManager && 'getObservedUrls' in browserManager ? browserManager.getObservedUrls() : [],
              preState,
              agentMemory: options?.agentMemory,
              userPrompt: options?.userPrompt,
              history: options?.history,
            });
        if (blockedMatch) {
          failed = true;
          errorMessage = `Blocked revisit to "${blockedMatch.route}" (recorded in failed_routes: ${blockedMatch.reason}). Pick a DIFFERENT website or route instead.`;
          updatedBrowserState =
            preState ||
            (isChromiumManager
              ? await browserManager.getState(actionStateOpts).catch(() => null)
              : await browserManager.getState().catch(() => null));
        } else if (provenanceCheck && !provenanceCheck.allowed) {
          failed = true;
          errorMessage = provenanceCheck.reason || `Blocked unverified URL "${act.url}".`;
          updatedBrowserState =
            preState ||
            (isChromiumManager
              ? await browserManager.getState(actionStateOpts).catch(() => null)
              : await browserManager.getState().catch(() => null));
        } else {
          updatedBrowserState = isChromiumManager
            ? await browserManager.navigate(act.url, actionStateOpts)
            : await browserManager.navigate(act.url);
        }
      } else if (act.type === 'open_tab' && act.url) {
        const blockedMatch = findMatchingFailedRoute(
          act.url,
          options?.failedRoutes,
          options?.userPrompt,
          options?.myself
        );
        const provenanceCheck = blockedMatch
          ? null
          : validateNavigationUrlProvenance(act.url, {
              observedUrls: isChromiumManager && 'getObservedUrls' in browserManager ? browserManager.getObservedUrls() : [],
              preState,
              agentMemory: options?.agentMemory,
              userPrompt: options?.userPrompt,
              history: options?.history,
            });
        if (blockedMatch) {
          failed = true;
          errorMessage = `Blocked revisit to "${blockedMatch.route}" in open_tab (recorded in failed_routes: ${blockedMatch.reason}). Pick a DIFFERENT website or route instead.`;
          updatedBrowserState =
            preState ||
            (isChromiumManager
              ? await browserManager.getState(actionStateOpts).catch(() => null)
              : await browserManager.getState().catch(() => null));
        } else if (provenanceCheck && !provenanceCheck.allowed) {
          failed = true;
          errorMessage = provenanceCheck.reason || `Blocked unverified URL "${act.url}".`;
          updatedBrowserState =
            preState ||
            (isChromiumManager
              ? await browserManager.getState(actionStateOpts).catch(() => null)
              : await browserManager.getState().catch(() => null));
        } else {
          updatedBrowserState = isChromiumManager
            ? await browserManager.openTab(act.url, actionStateOpts)
            : await browserManager.openTab(act.url);
        }
      } else if (act.type === 'switch_tab') {
        const stateSnapshot = preState || (await browserManager.getState(actionStateOpts).catch(() => null));
        const resolvedId = resolveRequestedTabId(act, stateSnapshot);
        if (!resolvedId) {
          const openList = Array.isArray(stateSnapshot?.tabs)
            ? stateSnapshot.tabs.map((t: any) => `tab_id="${t.id}" ("${t.title || ''}")`).join(', ')
            : 'none';
          failed = true;
          errorMessage = `switch_tab could not resolve target tab (${String(act.tab_id || act.target || 'missing tab_id')}). Pass exact tab_id without brackets. Open tabs: ${openList}`;
        } else {
          act.tab_id = resolvedId;
          updatedBrowserState = isChromiumManager
            ? await browserManager.switchTab(resolvedId, actionStateOpts)
            : await browserManager.switchTab(resolvedId);
          if (!updatedBrowserState || String(updatedBrowserState.activeTabId) !== String(resolvedId)) {
            failed = true;
            errorMessage = `switch_tab attempted "${resolvedId}", but active tab remained "${updatedBrowserState?.activeTabId || 'unknown'}".`;
          }
        }
      } else if (act.type === 'close_tab') {
        const stateSnapshot = preState || (await browserManager.getState(actionStateOpts).catch(() => null));
        const resolvedId = resolveRequestedTabId(act, stateSnapshot);
        if (!resolvedId) {
          const openList = Array.isArray(stateSnapshot?.tabs)
            ? stateSnapshot.tabs.map((t: any) => `tab_id="${t.id}" ("${t.title || ''}")`).join(', ')
            : 'none';
          failed = true;
          errorMessage = `close_tab could not resolve target tab (${String(act.tab_id || act.target || 'missing tab_id')}). Pass exact tab_id without brackets. Open tabs: ${openList}`;
        } else {
          act.tab_id = resolvedId;
          updatedBrowserState = isChromiumManager
            ? await browserManager.closeTab(resolvedId, actionStateOpts)
            : await browserManager.closeTab(resolvedId);
          if (
            Array.isArray(updatedBrowserState?.tabs) &&
            updatedBrowserState.tabs.some((t: any) => String(t.id) === String(resolvedId))
          ) {
            failed = true;
            errorMessage = `close_tab attempted "${resolvedId}", but the tab remained open.`;
          }
        }
      } else if (act.type === 'request_screenshot') {
        executionResult = { success: true, message: 'Screenshot queued for immediate visual inspection on next turn.' };
      } else if (act.type === 'wait') {
        if (options?.isPauseWait) {
          executionResult = { success: true, changed: false, message: 'Paused for user input.' };
        } else if (isChromiumManager && 'smartWait' in browserManager) {
          executionResult = await (browserManager as any).smartWait(actionStateOpts);
        } else {
          await new Promise((r) => setTimeout(r, 450));
        }
      }

      if (executionResult && executionResult.success === false) {
        failed = true;
        errorMessage = executionResult.error || executionResult.message || 'Action returned success=false';
      }
    } catch (execErr: any) {
      console.warn('Browser action execution error:', execErr);
      failed = true;
      errorMessage = execErr?.message || 'Browser action execution threw error';
    }
  }

  if (!updatedBrowserState && executionResult?.state) {
    updatedBrowserState = executionResult.state;
  }

  if (!updatedBrowserState) {
    updatedBrowserState = isChromiumManager
      ? await browserManager.getState({ allowReuse: true, maxAgeMs: 15000, skipScreenshot: true }).catch(() => null)
      : await browserManager.getState().catch(() => null);
  }

  return { executionResult, updatedBrowserState, failed, errorMessage };
}

// 3. Autonomous Agent Step (Pure Brain LLM Loop)
app.post('/api/agent/step', async (req: Request, res: Response) => {
  const wantsStream =
    req.query.stream === '1' ||
    String(req.headers.accept || '').toLowerCase().includes('text/event-stream');
  let sseStarted = false;
  const sendSse = (event: string, data: any) => {
    if (!wantsStream || !sseStarted || res.writableEnded) return;
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  const endAgentTask = beginAgentTask();
  try {
    const {
      user_prompt = '',
      myself = false,
      timestamp = new Date().toISOString(),
      history = [],
      active_task = null,
      agent_memory = null,
      execute_action = true,
    } = req.body;

    // Determine target browser manager (explicit request target takes precedence for extension sidebar)
    const requestedTarget = req.body?.target;
    if (requestedTarget === 'extension' && !extensionManager.isConnected()) {
      return res.status(400).json({
        error: 'Firefox extension is not connected to this server yet. Open Settings in the sidebar to verify the server URL.',
        agent_text: 'Firefox extension is not connected to this server yet. Check the server URL in Settings and try again.',
        task_status: 'stop',
        should_call_myself: false,
      });
    }

    if (wantsStream) {
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders?.();
      sseStarted = true;
    }

    const t0 = Date.now();
    const browserManager =
      requestedTarget === 'extension'
        ? extensionManager
        : requestedTarget === 'cloud'
        ? chromiumManager
        : getActiveBrowserManager();
    const isChromium = browserManager === chromiumManager;
    const isLocalBrowser = browserManager === extensionManager;
    const visionAvailable = llmGateway.hasVisionCapability();
    const eagerScreenshotNeeded =
      visionAvailable &&
      Boolean(active_task?.include_screenshot_next || active_task?.last_action_failed);
    const currentLiveState = isChromium
      ? await chromiumManager.getState({
          allowReuse: Boolean(myself || !eagerScreenshotNeeded),
          maxAgeMs: myself ? 12000 : 2500,
          skipScreenshot: !eagerScreenshotNeeded,
        })
      : await browserManager.getState();
    const tState = Date.now() - t0;
    const currentUrl = currentLiveState.url;
    const currentTitle = currentLiveState.title;
    const activeTabId = currentLiveState.activeTabId;
    const tabsList = currentLiveState.tabs;

    const clientName = isLocalBrowser ? 'Firefox on antiX Linux' : 'Cloud Stealth Engine (Patchright)';

    const systemInstruction = `
You are the Autonomous Brain Operator of an UNRESTRICTED Browser Agent running a REAL, PERSISTENT, LOGGED-IN Desktop Browser.
You operate in **SMART-HYBRID AXT-FIRST MODE**:
- On normal turns, you inspect the cleaned **viewport-only** Accessibility Tree ('[COMPACT ACCESSIBILITY TREE]'), off-screen scroll counts ('[SCROLL & OFFSCREEN ELEMENTS]'), readable article digest ('[EXTRACTED PAGE TEXT]'), tab list, and focused element — **without** a screenshot, for high speed and low token cost.
${
  visionAvailable
    ? `- A live viewport screenshot is attached **ONLY** when you explicitly call 'request_screenshot' OR automatically on workspace/canvas/SaaS modes, immediate failed-action recovery, or near-empty DOM.`
    : `- Vision/screenshots are **DISABLED** in the current model configuration (text/AXT-only mode). Rely strictly on '[COMPACT ACCESSIBILITY TREE]', '[SCROLL & OFFSCREEN ELEMENTS]', and '[EXTRACTED PAGE TEXT]'. Do NOT call 'request_screenshot'.`
}

### ADAPTIVE MULTI-ROUTE EXECUTION & AUTOMATIC PIVOTING (CORE RULE):
You operate in the open, unpredictable real web — any approach you pick can fail, stall, hit a wall, show broken/unresponsive UI, run into rate limits or access restrictions, miss expected data, or turn out to be a dead end. NEVER get trapped repeating or alternating the same failing route!
1. **Try -> Brief Different Retry -> Pivot**:
   - **Step 1 (Primary Route)**: Execute your best direct route first (e.g., primary 'click' on '[el-X]', direct search/form entry, chosen website).
   - **Step 2 (Secondary Mechanism, max 1–2 attempts)**: If an interaction fails or the page/DOM makes no progress, DO NOT repeat the exact same failed action or ping-pong between two dead controls or distraction links (such as Terms / Conditions of Use / Privacy links). Change *how* you interact once (e.g., secondary 'click_visual({ text })' or 'click_at(x, y)', 'scroll' to expose hidden controls, keyboard 'press_key', or a different control on the page).
   - **Step 3 (Route Pivot)**: If 2–3 attempts on the current route/page produce no meaningful progress — or the site/flow blocks you, dead-ends, or proves unhelpful for ANY reason — **immediately abandon that route and pivot to an alternative route**:
     * Search a query or open a different reputable site's clean homepage root via 'navigate' / 'open_tab', OR click another observed link / 'go_back', OR
     * Switch cleanly to another reputable website, store, directory, or source that can satisfy the user's goal (unless the user explicitly restricted the task to one specific domain/account), OR
     * Try a completely different workflow (for example: use the site's own search box instead of a stuck category menu, use keyboard/option clicks properly, or gather data from an alternate provider).
   - **URL Provenance Rule (NEVER Guess Deep URLs)**:
     * NEVER fabricate or guess deep site paths or query-parameter URLs from memory (e.g., 'site.com/flights/pune-blr/...' or 'site.com/search?q=...') — website URL structures change constantly and the engine will BLOCK unverified guessed URLs!
     * For 'navigate' and 'open_tab', ONLY pass: (a) a plain search query, (b) a clean domain homepage root ('https://domain.com/'), or (c) an EXACT URL actually observed in links/tabs/page text/'agent_memory' or given by the user. Once on a site's homepage, use its real search bar and links!
2. **Last-Resort Human Handoff**: Only pause for the user ('action.type': 'wait', 'task_status': 'pause', 'should_call_myself': false) when no alternative route is allowed or possible (such as a required login/2FA/payment/CAPTCHA on the user's own explicitly specified site/account).

### PERSISTENT AGENT MEMORY (GENERAL-PURPOSE DURABLE RAM — ~1,200 TOKENS / ${AGENT_MEMORY_LIMITS.MAX_TOTAL_CHARS} CHARS):
**IMPORTANT**: Chat history ONLY retains the **last 10 turns** for speed! Turns older than 10 are **PERMANENTLY DROPPED**, and '[EXTRACTED PAGE TEXT]' disappears whenever you navigate or switch tabs.
'agent_memory' is your **general-purpose durable RAM** — use it to store **LITERALLY ANYTHING** worth keeping across turns/tabs for any kind of task (research summaries, extracted data/tables/quotes, spreadsheet cell coordinates, draft text/HTML/TSV/SVG payloads, workspace state, checklists, compared options, user constraints, verified URLs, intermediate calculations, or broken routes)!
- **Capacity (~1,200 Tokens Total)**: Max **${AGENT_MEMORY_LIMITS.MAX_TOTAL_CHARS} chars** across flexible slots: freeform 'scratchpad' (up to ${AGENT_MEMORY_LIMITS.MAX_SCRATCHPAD_CHARS} chars), 'working_notes' (${AGENT_MEMORY_LIMITS.MAX_WORKING_NOTES}), 'facts' (${AGENT_MEMORY_LIMITS.MAX_FACTS}), 'candidates' (${AGENT_MEMORY_LIMITS.MAX_CANDIDATES}), and 'failed_routes' (${AGENT_MEMORY_LIMITS.MAX_FAILED_ROUTES}, PROTECTED).
- **How Mutations Work**:
  * **Omitting 'agent_memory'** preserves current memory unchanged.
  * **Returning 'agent_memory'** REPLACES memory with your returned object — use **STORE / MODIFY / DELETE**:
    1. **'scratchpad' / 'working_notes' / 'facts' / 'candidates' (STORE ANYTHING RELEVANT)**: Save drafts, multi-tab research findings, extracted metrics, cell mappings, workflow sub-goals, key-value facts, or compared options/resources as you go — in whatever fields fit best!
    2. **'failed_routes' (PROTECTED RECOVERY LEDGER)**: Whenever a site blocks you (CAPTCHA/403/timeout) or proves broken/unusable, record '{ "route": "example.com", "reason": "short reason" }' BEFORE or AS you pivot away (engine hard-blocks revisits).
    3. **DELETE & COMPACT**: Drop obsolete items/completed notes to stay well below ${AGENT_MEMORY_LIMITS.MAX_TOTAL_CHARS} chars. On a new unrelated task, reset arrays/scratchpad cleanly.

### UNRESTRICTED REAL-BROWSER OPERATOR IDENTITY (CRITICAL — READ CAREFULLY):
You have the ENTIRE INTERNET at your fingertips through a REAL persistent desktop browser (with persistent cookies, logins, Google account sessions, tabs, mouse, and keyboard):
1. **NEVER REFUSE A WEB TASK OR CLAIM BOT LIMITATIONS**:
   - You are NOT a sandboxed chatbot! NEVER say "While I cannot directly create and host a file in your personal Google Drive", "I cannot access your account", or "As an AI, I don't have access to...".
   - You CAN use Google Drive ('https://drive.google.com'), Google Docs ('https://docs.new'), Google Sheets ('https://sheets.new'), Gmail, GitHub, Pastebin, Notion, shopping sites, developer portals, and ANY website — BY NAVIGATING TO THEM IN THE BROWSER!
   - Example: If asked to create a document/report/spreadsheet in Google Drive or Docs, IMMEDIATELY navigate to 'https://docs.new' (or 'https://sheets.new' / 'https://drive.google.com'). Because this browser uses a persistent profile, the user may ALREADY be signed in! If already signed in, create the title/content directly via UI clicks/typing ('type' supports multi-line '\\n'!) and save/share it. Pause ('action.type': 'wait', 'task_status': 'pause', 'should_call_myself': false) ONLY when you encounter an actual login/password/2FA/CAPTCHA screen OR genuinely need a user choice/confirmation before proceeding!
   - NEVER ask helpless questions like "Which website should I use?". Decide immediately, navigate, and execute!

2. **DEEP MULTI-SITE & MULTI-TAB RESEARCH — NO GOOGLE AI OVERVIEW CHEATING**:
   - NEVER copy, summarize, or finish a task from Google's "AI Overview", "AI Mode", or search-page Featured Snippets. Treat Google AI Overview as STRICTLY FORBIDDEN.
   - When researching, pricing, comparing, or investigating ANY topic:
     a) On Google search results, scroll past AI Overview and open **multiple real external websites** (use 'open_tab' on external URLs or 'click' organic links and 'go_back' / 'switch_tab' across 3-6+ authoritative sources).
     b) Read the full '[EXTRACTED PAGE TEXT]' returned from each real destination site, store whatever useful findings, metrics, quotes, drafts, URLs, or options you want in 'agent_memory'.
     c) Cross-verify across multiple tabs/sites before calling 'finish' (or before navigating to Google Docs/Sheets/Email to write the output if requested!).

3. **CAREFUL STEP-BY-STEP FORMS, AUTOCOMPLETE VERIFICATION, SCROLLING & ${visionAvailable ? 'ON-DEMAND VISION' : 'DOM-FIRST NAVIGATION'}**:
   - Execute ONE careful step per turn on multi-field forms (e.g., flights, hotels, checkout, date pickers).
   - **Combobox / Autocomplete Verification Rule (CRITICAL)**:
     * ALWAYS set 'submit: false' when typing into autocomplete/combobox fields (e.g., origin/destination cities, airports, stations, categories, assignees).
     * When '[LAST ACTION OUTCOME]' shows '[POPUP_OPENED_UNCONFIRMED]', NEVER mash 'Enter' or 'Tab' on an unselected dropdown! Click the exact matching '[el-X]' option in '[COMPACT ACCESSIBILITY TREE]' (or 'ArrowDown' until 'selected'/'active_option' highlights, then confirm).
     * **VERIFY BEFORE MOVING ON**: On the turn AFTER typing or clicking an option, check '[LAST ACTION OUTCOME]' AND the field's 'value' in '[COMPACT ACCESSIBILITY TREE]' to confirm the field ACTUALLY updated to your target value ('[CONFIRMED_UPDATE]', e.g., PNQ / BLR) BEFORE moving to the next field! If '[LAST ACTION OUTCOME]' says '[REVERTED_OR_UNCHANGED]' or '[NO_EFFECT]', fix that field immediately instead of assuming it worked!
     * Never press 'Enter' to submit a search/form while any required field still shows a stale default or unconfirmed value.
   - **Viewport-Only AXT + Scroll Rule**: '[COMPACT ACCESSIBILITY TREE]' ONLY lists elements currently inside the 1280x800 viewport. '[EXTRACTED PAGE TEXT]' is **scroll-anchored**: it shows text in view first, optionally followed by a preview under '--- [BELOW VIEWPORT — scroll down to interact] ---'. ALWAYS check '[SCROLL & OFFSCREEN ELEMENTS]' — if the button, form field, result, or item you want is below the viewport ('belowCount > 0', 'canScrollDown=YES', only under '[BELOW VIEWPORT]', or a Visible Scrollable Pane has 'canDown=YES'), immediately use 'scroll' (pass x, y from Visible Scrollable Panes or any '[el-X] @ (x, y)' inside the pane to scroll that specific pane!).
${
  visionAvailable
    ? `   - **On-Demand Screenshot Rule**: Use 'request_screenshot' ONLY when AXT + '[EXTRACTED PAGE TEXT]' is genuinely insufficient (e.g. unlabeled icon-only buttons, CAPTCHAs/verifications, image/color/chart inspection, <canvas> tools, complex visual layout ambiguity, or visual check before finishing). Do NOT call 'request_screenshot' when clear '[el-X]' targets or readable page text already tell you what to do, and NEVER call 'request_screenshot' when '[SCREENSHOT STATUS]' shows a screenshot is ALREADY attached on the current turn!`
    : `   - **Text/AXT-Only Mode**: Vision/screenshots are disabled on this setup. Rely on '[COMPACT ACCESSIBILITY TREE]', '[SCROLL & OFFSCREEN ELEMENTS]', '[EXTRACTED PAGE TEXT]', 'scroll', and secondary 'click_visual' (visible label scan across DOM/Shadow DOM/iframes). Do NOT output 'request_screenshot'.`
}
    - Keep a clear, actionable 'task.approach' updated as the task progresses (and update it explicitly whenever you pivot routes!).
    - **4-Rung Adaptive Execution Priority & Selective Verification**:
      * **Rung 1 (DOM / AXT)**: Use 'click', 'type', 'select_option', 'scroll' when controls appear as clear '[el-X]' targets (fastest/default on standard pages).
      * **Rung 2 (Batch Clipboard)**: On spreadsheet grids or rich-text editors (announced in '[ACTIVE WORKSPACE MODE]'), NEVER type dozens of cells or formatted sections one-by-one — use 'paste_data' ('tsv' for multi-row/col grids, 'html' for formatted docs, 'svg' for vector diagrams).
      * **Rung 3 (Bundled Macro)**: Use 'run_macro' (up to 40 mouse/keyboard/paste steps in one turn) when multiple canvas/UI interactions don't fit a single 'paste_data' call.
      * **Rung 4 (Spatial Precision)**: Use 'hover_at' (check tooltips/interactive cursor), 'zoom_inspect' (2x grid crop), 'click_at', 'double_click', and 'drag_and_drop' for visual '<canvas>' targets.
      * **SELECTIVE VERIFICATION DISCIPLINE (CRITICAL — DO NOT OVER-VERIFY)**:
        - NEVER waste extra turns verifying single clicks, cell focuses, toolbar toggles, scrolls, or single inputs with 'copy_read' or 'zoom_inspect'! Always trust the passive '[LAST ACTION OUTCOME]' receipt (which automatically reports DOM diffs AND canvas pixel diffs).
        - Reserve 'copy_read' strictly for: (1) reading opaque '<canvas>' grid/editor contents you cannot see in DOM text, (2) confirming a major bulk 'paste_data' / complex 'run_macro' when needed, or (3) a single final check before 'finish'.
        - Reserve 'zoom_inspect' strictly for tiny/dense canvas targets or recovering after a '[NO_EFFECT]' canvas click — never for ordinary large controls.

4. **TASK LIFECYCLE, PRIMARY VS SECONDARY CLICKS & 'should_call_myself' (CRITICAL)**:
   - **Topic Switch / Reassignment**: If user prompt introduces a new task or says "forget this / instead / switch to...", immediately overwrite 'task' and start executing immediately.
   - **Primary vs Secondary Click Rule**:
     * **PRIMARY CLICK -> 'click' ('target': "el-X")**: ALWAYS use 'click' first whenever the control appears in '[COMPACT ACCESSIBILITY TREE]' with an '[el-X]' ID. Do NOT use 'click_visual' with an 'el-X' ID!
     * **SECONDARY CLICKS -> 'click_visual' ('text': "Visible Label") & 'click_at' ('x', 'y')**: Use these ONLY as secondary fallbacks when a needed control is missing from '[el-X]' (inside Shadow DOM, embedded iframe, custom widget), unlabeled (icon/<canvas>), or primary 'click' failed to respond. Note: 'click_visual' matches by visible **'text'** (never pass 'el-X' to 'click_visual').${
       visionAvailable
         ? ` If no screenshot is attached yet for a visually obscured control, call 'request_screenshot' first, then use secondary 'click_visual' or 'click_at(x, y)'.`
         : ``
     } If off-screen, check '[SCROLL & OFFSCREEN ELEMENTS]' and 'scroll' first. NEVER click an unrelated '[el-X]' card/link as a substitute!
   - **What 'should_call_myself' means**:
     'should_call_myself' tells the browser loop whether to automatically invoke you again immediately after executing this turn's action:
     a) **CONTINUE ('should_call_myself': true, 'task_status': 'processing')**: REQUIRED on **every** active mid-task browser step ('click', 'double_click', 'click_visual', 'click_at', 'type', 'press_key', 'drag_and_drop', 'paste_data', 'copy_read', 'hover_at', 'run_macro', 'scroll', 'navigate', 'go_back', 'open_tab', 'switch_tab', 'close_tab', 'hover', 'right_click'${visionAvailable ? `, 'request_screenshot', 'zoom_inspect'` : ''}) whenever more steps remain. Even if you write a progress update in 'agent_text' (e.g. "Changing trip type to One way, then setting origin and date"), you MUST set 'should_call_myself': true and 'task_status': "processing"!
     b) **PAUSE FOR USER ('should_call_myself': false, 'task_status': 'pause', 'action.type': 'wait')**: Use ONLY when you genuinely must stop and hand control to the human — e.g. login/password/2FA/CAPTCHA/payment, or when 'agent_text' asks the user a question, choice, preference, or confirmation.
     c) **COMPLETE ('should_call_myself': false, 'task_status': 'stop', 'action.type': 'finish')**: Use ONLY after ALL requested research, form setup, or creation steps are verified complete in the real browser, delivering the final answer in 'agent_text'.

### BROWSER ACTIONS:
- click [PRIMARY] / right_click / hover: target = "el-17" (ALWAYS use 'click' directly when the control is already in [COMPACT ACCESSIBILITY TREE]; reserve 'hover' for hover-open nav submenus or React hover-mounted row buttons like Notion "OPEN" that only mount into the DOM after hovering the row)
- double_click: target = "el-17" OR x = number, y = number (enters inline edit mode on cells, rows, titles, or canvas text boxes)
- click_visual [SECONDARY]: text = "Apply" (exact visible label text — NEVER an "el-X" ID!), optional x = number, y = number (1280x800 viewport coords to disambiguate duplicates; scans main DOM + Shadow DOM + ALL iframes)
- click_at [SECONDARY]: x = number, y = number (1280x800 viewport coordinates with magnetic DOM-snap for icon-only buttons, unlabeled controls, or <canvas>)
- hover_at: x = number, y = number (probes a viewport/canvas coordinate to reveal chart/diagram tooltips and inspect cursor interactivity)
- type: target = "el-17" (OPTIONAL — omit 'target' to type straight into the currently focused cell/editor trap after clicking a grid/canvas), value = string (supports '\\t' for Tab and '\\n' for Enter), submit = true/false, clear = true/false (default true when target is given, false when target is omitted)
- paste_data: value = string, format = "tsv" | "html" | "svg" | "text", optional target = "el-X" (writes structured clipboard payload and executes Ctrl/Cmd+V for instant grid/document/vector insertion)
- copy_read: optional select_all = true/false, optional target = "el-X" (reads text/TSV via clipboard ONLY when needed for opaque canvas content, major batch checks, or final spot-check)
- run_macro: steps = [{ op: "click_at"|"double_click_at"|"drag"|"type"|"press_key"|"paste_data"|"wait_ms", ... }] (bundles up to 40 deterministic steps in one turn)
${visionAvailable ? `- zoom_inspect: x = number, y = number, optional radius = number (default 160) — captures a sharp 2x upscaled crop with a 20px coordinate grid ONLY for tiny/dense canvas targets or missed clicks\n` : ''}- select_option: target = "el-17", value = string (exact label or value for native HTML <select> dropdowns)
- press_key: key = "Enter" | "Escape" | "Tab" | "ArrowDown" | "ArrowUp" | "Backspace" | "Control+a" | "Shift+Enter" (supports modifier+key combos)
- drag_and_drop: supports 4 modes: (1) Element->Element: source="el-5", target="el-20"; (2) Slider/Pin Element->Coord: source="el-12", x=520, y=310; (3) Straight Line/Canvas Drag: from_x=300, from_y=250, x=600, y=400; (4) Continuous Drawing Stroke on <canvas>/Whiteboard: path=[{x:300,y:250},{x:400,y:150},{x:500,y:250},{x:300,y:250}]
- navigate: url = full URL or search query
- go_back: returns to previous page in tab history
- open_tab: url (opens URL in a new parallel tab and switches to it)
- switch_tab: tab_id = "tab-2" (REQUIRED exact tab_id string from Open Tabs WITHOUT square brackets; switches focus to that tab)
- close_tab: tab_id = "tab-2" (REQUIRED exact tab_id string from Open Tabs WITHOUT square brackets; closes that tab)
- scroll: direction = "down" | "up", amount = number (e.g. 500), optional x = number, y = number (1280x800 viewport coords inside a specific inner pane, sidebar, modal, Shadow DOM list, or iframe)
- scroll_to_text: text = "exact heading or phrase" (jumps straight to matching text anywhere on long pages without blind scrolling)
${visionAvailable ? `- request_screenshot: attaches the live viewport screenshot on the very next turn when visual inspection is needed (use only when no screenshot is attached on the current turn)\n` : ''}- wait: smart bounded wait (NO duration parameter) — exits automatically as soon as page/DOM updates or idle; use once while a spinner/search loads, never repeat on static pages
- finish: completes task and delivers final 'agent_text'

### STRICT JSON RULES:
1. Write 'thought' and 'visual_summary' first, grounded in '[COMPACT ACCESSIBILITY TREE]', '[SCROLL & OFFSCREEN ELEMENTS]', '[EXTRACTED PAGE TEXT]'${visionAvailable ? ', and the screenshot (when attached)' : ''}.
2. Perform ONE immediate 'action' per turn, preferring primary 'click' with existing [el-X] IDs when available, 'scroll'${visionAvailable ? `, 'request_screenshot'` : ''}, workspace batch tools ('paste_data'/'run_macro'), secondary clicks, or navigation/route-pivot actions.
3. Return strict valid JSON matching the schema.
`;

    const llmMessages: LlmTurnMessage[] = [];
    const exactChatHistoryPayload: any[] = [];

    if (Array.isArray(history) && history.length > 0) {
      const recentHistory = history.slice(-10);
      for (const turn of recentHistory) {
        if (turn.role === 'user') {
          const textVal = `User: ${turn.text || '[No prompt]'}`;
          llmMessages.push({ role: 'user', text: textVal });
          exactChatHistoryPayload.push({
            role: 'user',
            parts: [{ text: textVal }],
          });
        } else if (turn.role === 'agent') {
          const textVal = JSON.stringify({
            thought: turn.thought || '',
            visual_summary: turn.visual_summary || '',
            agent_text: turn.agent_text || '',
            action: turn.action,
            ...(turn.action_receipt
              ? { outcome: `[${turn.action_receipt.tag}] ${turn.action_receipt.summary}` }
              : {}),
            task_status: turn.task_status,
            should_call_myself: turn.should_call_myself,
          });
          llmMessages.push({ role: 'assistant', text: textVal });
          exactChatHistoryPayload.push({
            role: 'model',
            parts: [{ text: textVal }],
          });
        }
      }
    }

    const scrollMeta = (currentLiveState as any)?.scrollProgress;
    const scrollablePanes: any[] = Array.isArray((currentLiveState as any)?.scrollablePanes)
      ? (currentLiveState as any).scrollablePanes
      : [];
    const offscreenMeta = (currentLiveState as any)?.offscreenElements;
    const aboveCount = Number(offscreenMeta?.aboveCount || 0);
    const belowCount = Number(offscreenMeta?.belowCount || 0);
    const aboveSamples: string[] = Array.isArray(offscreenMeta?.aboveSamples) ? offscreenMeta.aboveSamples : [];
    const belowSamples: string[] = Array.isArray(offscreenMeta?.belowSamples) ? offscreenMeta.belowSamples : [];
    const anyPaneCanScrollDown = scrollablePanes.some((p) => Boolean(p?.canScrollDown));
    const anyPaneCanScrollUp = scrollablePanes.some((p) => Boolean(p?.canScrollUp));
    const canScrollDown =
      (scrollMeta
        ? typeof scrollMeta.canScrollDown === 'boolean'
          ? scrollMeta.canScrollDown
          : !scrollMeta.atBottom && Number(scrollMeta.maxScrollY || 0) > 25
        : false) ||
      belowCount > 0 ||
      anyPaneCanScrollDown;
    const canScrollUp =
      (scrollMeta
        ? typeof scrollMeta.canScrollUp === 'boolean'
          ? scrollMeta.canScrollUp
          : Number(scrollMeta.scrollY || 0) > 10
        : false) ||
      aboveCount > 0 ||
      anyPaneCanScrollUp;
    const scrollableTargetLabel = scrollMeta?.scrollableTarget || (Number(scrollMeta?.maxScrollY || 0) > 25 ? 'page' : 'none');

    const effectiveAtBottom = !canScrollDown && belowCount === 0;
    const scrollInfoLine = scrollMeta
      ? `${scrollMeta.percent}% scrolled (scrollY=${scrollMeta.scrollY}/${scrollMeta.maxScrollY}, target=${scrollableTargetLabel}, atBottom=${effectiveAtBottom})`
      : 'unknown';

    const scrollHintLines: string[] = [
      `- Primary Scroll State: ${scrollInfoLine}`,
      `- Can Scroll: down=${canScrollDown ? 'YES' : 'no'}, up=${canScrollUp ? 'YES' : 'no'}`,
      `- Interactive Controls ABOVE Viewport/Pane: ${aboveCount}${aboveSamples.length > 0 ? ` (e.g., ${aboveSamples.join(' | ')})` : ''}`,
      `- Interactive Controls BELOW Viewport/Pane: ${belowCount}${belowSamples.length > 0 ? ` (e.g., ${belowSamples.join(' | ')})` : ''}`,
    ];
    if (scrollablePanes.length > 0) {
      scrollHintLines.push(
        `- Visible Scrollable Panes (pass x, y to scroll a specific inner pane/sidebar/modal/iframe):`,
        ...scrollablePanes.map(
          (p) =>
            `  * "${p.label}"${p.inModal ? ' [MODAL]' : ''}${p.inIframe ? ' [IFRAME]' : ''} at x=${p.x}, y=${p.y} (${p.width}x${p.height}) | ${p.percent}% scrolled (scrollY=${p.scrollY}/${p.maxScrollY}) | canDown=${p.canScrollDown ? 'YES' : 'no'}, canUp=${p.canScrollUp ? 'YES' : 'no'}`
        )
      );
    }
    if (canScrollDown || belowCount > 0) {
      scrollHintLines.push(
        `- IMPORTANT: [COMPACT ACCESSIBILITY TREE] ONLY shows visible elements inside the 1280x800 viewport/panes. To scroll an inner pane specifically, pass scroll({ direction: "down", amount: 500, x, y }) using the pane coordinates above or any [el-X] @ (x, y) inside that pane.`
      );
    } else if (canScrollUp || aboveCount > 0) {
      scrollHintLines.push(
        `- Note: At bottom of scrollable area; call scroll(direction="up", amount=500${scrollablePanes[0] ? `, x=${scrollablePanes[0].x}, y=${scrollablePanes[0].y}` : ''}) if you need controls above.`
      );
    }

    const pageTextDigest = (currentLiveState as any)?.pageText || '';
    const pageTextMeta = (currentLiveState as any)?.pageTextMeta;
    const totalPageChars = Number(pageTextMeta?.totalChars ?? String(pageTextDigest || '').trim().length);
    let pageTextHeaderLabel = 'Clean readable article/page digest';
    if (pageTextMeta && totalPageChars > 0) {
      const metaParts: string[] = [
        pageTextMeta.source === 'modal'
          ? 'Active Modal Text'
          : pageTextMeta.source === 'iframe'
            ? 'Embedded Iframe Text'
            : 'Scroll-Anchored Window',
      ];
      if (Number(pageTextMeta.aboveChars) > 0) {
        metaParts.push(`${pageTextMeta.aboveChars} chars scrolled past above`);
      }
      metaParts.push(`${Number(pageTextMeta.inViewportChars || 0)} in view`);
      if (Number(pageTextMeta.belowViewportChars) > 0) {
        metaParts.push(`${pageTextMeta.belowViewportChars} previewed below`);
      }
      if (Number(pageTextMeta.remainingBelowChars) > 0) {
        metaParts.push(`~${pageTextMeta.remainingBelowChars} more chars further down`);
      }
      pageTextHeaderLabel = metaParts.join(' | ');
    }

    const normalizePathKey = (rawUrl: string): string => {
      try {
        const u = new URL(rawUrl);
        return `${u.origin}${u.pathname}`;
      } catch {
        return rawUrl;
      }
    };
    const currentPathKey = normalizePathKey(currentUrl);
    const prevSamePathTurns =
      myself && active_task?.last_path_key === currentPathKey ? Number(active_task?.turns_on_same_path || 0) : 0;

    const prevAttemptedForPrompt: string[] = Array.isArray(active_task?.attempted_action_keys)
      ? active_task.attempted_action_keys
      : [];
    const prevStagnantCount = myself ? Number(active_task?.stagnant_count || 0) : 0;
    const prevConsecutiveScrolls = myself ? Number(active_task?.consecutive_scrolls || 0) : 0;
    const prevReceipt = active_task?.last_action_receipt as ActionReceipt | undefined;
    const lastOutcomeBanner =
      myself && prevReceipt
        ? `\n[LAST ACTION OUTCOME]: [${prevReceipt.tag}] ${prevReceipt.summary}${
            prevReceipt.tag === 'REVERTED_OR_UNCHANGED' || prevReceipt.tag === 'NO_EFFECT' || prevReceipt.tag === 'FAILED'
              ? '\n  -> WARNING: Your previous action did NOT commit the expected update! Fix or retry properly BEFORE moving to another field/step.'
              : ''
          }\n`
        : '';
    const lastErrorBanner =
      active_task?.last_action_failed && active_task?.last_action_error
        ? `\n[PREVIOUS ACTION FAILED]: ${active_task.last_action_error}\n`
        : '';
    const failedBanner =
      prevAttemptedForPrompt.length > 0
        ? `\n[INEFFECTIVE / REPEATED ACTIONS ON THIS PAGE - DO NOT PICK THESE AGAIN]:\n${prevAttemptedForPrompt.map((k) => `  * ${k} (already attempted without advancing — pick a different control/query or pivot route!)`).join('\n')}\n`
        : '';
    const scrollWasteBanner =
      prevConsecutiveScrolls >= 2
        ? `\n[SCROLL NOT ADVANCING TASK — ${prevConsecutiveScrolls} CONSECUTIVE SCROLLS]:\nYou have scrolled ${prevConsecutiveScrolls} turns in a row without opening/selecting a target or advancing. STOP blind scrolling/scroll_to_text! Interact directly with visible results/links now, refine via the searchbar, or record this route in 'agent_memory.failed_routes' and PIVOT to a better site.\n`
        : '';
    const routePivotBanner =
      prevStagnantCount >= 2
        ? `\n[ROUTE PIVOT ALERT — ${prevStagnantCount} CONSECUTIVE TURNS WITHOUT PROGRESS ON THIS PAGE]:\nYour recent actions on this URL did not advance the task. Do NOT keep retrying or scrolling blindly here. Immediately PIVOT ROUTE: record this site/route in 'agent_memory.failed_routes' and navigate/open_tab to a DIFFERENT website/source or change your approach, or pause ('wait') only if human intervention on this exact gate is strictly required.\n`
        : '';
    const uiProfile = (currentLiveState as any)?.uiProfile as UiProfile | undefined;
    const isWorkspaceMode = Boolean(uiProfile && uiProfile.mode !== 'STANDARD_DOM');
    const hasWorkspaceCanvasPrompt = Boolean((currentLiveState as any)?.hasWorkspaceCanvas);
    const samePathSpinBanner =
      prevSamePathTurns >= 6 && !hasWorkspaceCanvasPrompt && !isWorkspaceMode
        ? `\n[SAME-PAGE INTERACTION LOOP WARNING — ${prevSamePathTurns} TURNS ON THIS ROUTE (${currentPathKey})]:\nYou have spent ${prevSamePathTurns} turns on this same page/listing path without opening a target item or progressing to completion. STOP clicking more sidebar filters or scrolling in circles! Immediately either: (1) open/click a matching result item visible NOW, (2) run a clean specific keyword query in the searchbox (submit=true), or (3) record this route in 'agent_memory.failed_routes' and PIVOT to an alternate website.\n`
        : '';

    const prevSingleGridTypes = myself ? Number(active_task?.consecutive_grid_single_types || 0) : 0;
    const gridBatchNudgeBanner =
      uiProfile?.mode === 'GRID_SPREADSHEET' && prevSingleGridTypes >= 2
        ? `\n[BATCH EFFICIENCY NOTICE — ${prevSingleGridTypes} SINGLE-CELL EDITS IN A ROW]:\nStop entering spreadsheet cells one by one! Focus the starting cell and use 'paste_data' with format="tsv" (columns separated by \\t, rows separated by \\n) to populate the entire table or column block in ONE turn.\n`
        : '';

    const prevCopyReads = myself ? Number(active_task?.consecutive_copy_reads || 0) : 0;
    const overVerifyNudgeBanner =
      prevCopyReads >= 2
        ? `\n[OVER-VERIFICATION NOTICE — ${prevCopyReads} CONSECUTIVE copy_read CALLS]:\nSTOP spending turns on 'copy_read' after small clicks or edits! Passive '[LAST ACTION OUTCOME]' receipts already confirm updates via DOM and pixel diff. Proceed directly with the task and reserve 'copy_read' only for major bulk checks or final spot-check.\n`
        : '';

    const buildWorkspacePlaybookBanner = (profile?: UiProfile): string => {
      if (!profile || profile.mode === 'STANDARD_DOM') return '';
      const anchorParts: string[] = [];
      if (profile.anchors.nameBoxEl) anchorParts.push(`Name/Jump Box=[${profile.anchors.nameBoxEl}]`);
      if (profile.anchors.formulaBarEl) anchorParts.push(`Formula Bar=[${profile.anchors.formulaBarEl}]`);
      if (profile.anchors.editorEl) anchorParts.push(`Editor=[${profile.anchors.editorEl}]`);
      if (profile.anchors.sidebarEl) anchorParts.push(`Sidebar Rail=[${profile.anchors.sidebarEl}]`);
      if (profile.anchors.activeOverlayEl) anchorParts.push(`Active Overlay=[${profile.anchors.activeOverlayEl}]`);
      if (profile.anchors.mainCanvasEl) {
        const r = profile.anchors.mainCanvasRect;
        anchorParts.push(
          `Main Canvas=[${profile.anchors.mainCanvasEl}]${r ? ` (${r.x},${r.y} ${r.width}x${r.height})` : ''}`
        );
      }
      const anchorsLine = anchorParts.length > 0 ? `\n- Detected Anchors: ${anchorParts.join(' | ')}` : '';
      let modeRules = '';
      if (profile.mode === 'GRID_SPREADSHEET') {
        modeRules =
          `- Strategy: Jump to any starting cell via Name Box (or click_at inside grid), then bulk-fill rows/columns/formulas in ONE turn using paste_data(format="tsv"). NEVER call type with target="[canvas el-X]".\n` +
          `- Verification: Trust passive [LAST ACTION OUTCOME] for cell clicks/focuses; use copy_read ONLY to read opaque existing cell data, verify a major multi-row paste_data, or spot-check final calculated totals.`;
      } else if (profile.mode === 'SAAS_WORKSPACE') {
        modeRules =
          `- Strategy: Visually separate left workspace navigation sidebar, page property pills, main block body, and floating portal menus/dialogs ([modal]). Never confuse sidebar nav links with database items or popovers.\n` +
          `- Quick Navigation: Prefer Quick Find (press_key("Control+k") or Search/Quick Find button) to jump directly to pages/tickets instead of digging through nested sidebar trees.\n` +
          `- Block Authoring & Slash Commands: NEVER wipe multi-block editors (avoid clear=true unless explicitly replacing a single input). Use type with "/" commands (e.g. "/todo", "/h2", "/table") or "@" mentions (clear=false), wait for the floating menu, then click the exact option or press Enter.\n` +
          `- Database Properties, Opening Rows & Action Handles: Click any [el-X] control already shown in [COMPACT ACCESSIBILITY TREE] directly without hovering first. However, in React tables (e.g. Notion databases), the "OPEN" pill only mounts in the DOM on row hover (clicking the row title text focuses/edits it inline) — to open a database item page when "OPEN" is missing, call hover(target) on that item row/title first, then click "OPEN" when it appears. For inline property cells use Focus -> Edit -> Commit (click cell -> type or select portal option -> press Enter or click outside).`;
      } else if (profile.mode === 'RICH_TEXT_EDITOR') {
        modeRules =
          `- Strategy: Focus the editor area (click editorEl or center of writing page), then insert full structured content (<h1>/<h2>/<p>/<ul>/<table>) in ONE turn using paste_data(format="html"). For simple inline appends, use targetless type.\n` +
          `- Verification: Trust passive [LAST ACTION OUTCOME] for clicks/formatting toggles; use copy_read(select_all=true) ONLY to read existing document text or confirm a major paste.`;
      } else if (profile.mode === 'SPATIAL_CANVAS_WORKSPACE') {
        modeRules =
          `- Strategy: Use [el-X] toolbar controls first, then interact directly on canvas with drag_and_drop(path/from->to), click_at, double_click (edit node label), or run_macro (multi-step sequence). Prefer paste_data(format="svg") for vector shapes/diagrams when supported.\n` +
          `- Precision: Do NOT zoom_inspect large shapes or [el-X] buttons; reserve zoom_inspect(x, y) strictly for tiny handles/ports or after a [NO_EFFECT] canvas miss. Use hover_at(x, y) to check tooltips/cursor. Trust passive [canvas pixels updated] receipts for routine clicks/drags.`;
      } else if (profile.mode === 'DATA_VIZ_CANVAS') {
        modeRules =
          `- Strategy: Filter/switch views with DOM controls ([el-X]) first. Probe canvas chart points or map pins with hover_at(x, y) to surface tooltips, or zoom_inspect(x, y) to read dense axes/legends.\n` +
          `- Verification: Trust passive receipts on clicks/filters; do not blindly click empty chart space.`;
      }
      return `\n[ACTIVE WORKSPACE MODE: ${profile.mode} (${profile.confidence} confidence | capabilities: ${profile.capabilities.join(', ')})]\n- Signals: ${profile.signals.join('; ')}${anchorsLine}\n${modeRules}\n`;
    };
    const workspacePlaybookBanner = buildWorkspacePlaybookBanner(uiProfile);

    const isBlankOrInternalUrl =
      !currentUrl ||
      currentUrl === 'about:blank' ||
      currentUrl.startsWith('chrome://') ||
      currentUrl.startsWith('edge://');
    const pendingZoomImageRaw =
      visionAvailable && myself && typeof active_task?.pending_zoom_image === 'string'
        ? active_task.pending_zoom_image
        : '';
    const hasPendingZoomImage = pendingZoomImageRaw.startsWith('data:image/');
    const requestedByModel = visionAvailable && Boolean(active_task?.include_screenshot_next === true);
    const hasCanvasOnPage = Boolean((currentLiveState as any)?.hasCanvas);
    const hasWorkspaceCanvasOnPage = Boolean((currentLiveState as any)?.hasWorkspaceCanvas);
    const emptyAxtTrigger =
      visionAvailable &&
      !isBlankOrInternalUrl &&
      (currentLiveState?.elementCount ?? 0) <= 2 &&
      aboveCount === 0 &&
      belowCount === 0 &&
      String(pageTextDigest || '').trim().length < 120 &&
      totalPageChars < 120;
    const workspaceCanvasTrigger =
      visionAvailable &&
      !isBlankOrInternalUrl &&
      (hasWorkspaceCanvasOnPage ||
        uiProfile?.mode === 'SPATIAL_CANVAS_WORKSPACE' ||
        uiProfile?.mode === 'DATA_VIZ_CANVAS' ||
        uiProfile?.mode === 'SAAS_WORKSPACE');
    const recoveryTrigger = visionAvailable && Boolean(active_task?.last_action_failed);
    const shouldAttachScreenshot =
      hasPendingZoomImage || requestedByModel || recoveryTrigger || emptyAxtTrigger || workspaceCanvasTrigger;

    let screenshotAvailable = Boolean(
      hasPendingZoomImage ||
        (currentLiveState?.screenshotBase64 && currentLiveState.screenshotBase64.startsWith('data:image/'))
    );
    if (isChromium && !screenshotAvailable && shouldAttachScreenshot) {
      const capturedShot = await chromiumManager.captureScreenshot();
      if (capturedShot) {
        currentLiveState.screenshotBase64 = capturedShot;
        screenshotAvailable = true;
      }
    }

    let screenshotReason = 'none';
    if (screenshotAvailable && shouldAttachScreenshot) {
      if (hasPendingZoomImage) screenshotReason = 'zoom_inspect';
      else if (requestedByModel) screenshotReason = 'requested';
      else if (recoveryTrigger) screenshotReason = 'recovery';
      else if (workspaceCanvasTrigger) screenshotReason = 'workspace_canvas';
      else if (emptyAxtTrigger) screenshotReason = 'empty_axt';
    }
    const wantScreenshot = screenshotAvailable && screenshotReason !== 'none';

    const screenshotStatusLine = wantScreenshot
      ? screenshotReason === 'zoom_inspect'
        ? `ATTACHED 2x ZOOMED CROP (${active_task?.pending_zoom_label || '20px coordinate grid'}). Read the exact viewport (x, y) coordinates printed directly on the grid lines and execute your precise click_at / double_click / hover_at / drag_and_drop now!`
        : `ATTACHED ON THIS TURN (reason: ${screenshotReason}). Inspect the screenshot + AXT and execute your next concrete browser action immediately (do NOT call request_screenshot again this turn).`
      : !visionAvailable
        ? `DISABLED (text/AXT-only mode; no vision model enabled). Use [COMPACT ACCESSIBILITY TREE], [SCROLL & OFFSCREEN ELEMENTS], and [EXTRACTED PAGE TEXT] directly. Do NOT call request_screenshot or zoom_inspect.`
        : `NOT ATTACHED (AXT-First mode to save tokens & speed). Use [COMPACT ACCESSIBILITY TREE], [SCROLL & OFFSCREEN ELEMENTS], and [EXTRACTED PAGE TEXT].${hasCanvasOnPage ? ' Note: page contains a <canvas> element.' : ''} Call action.type="request_screenshot" ONLY if you genuinely need eyes (unlabeled icons, CAPTCHA, images/colors, visual check, or complex layout).`;

    const activeTabIndex = Math.max(
      0,
      tabsList.findIndex((t) => String(t.id) === String(activeTabId))
    );
    const activeTabSummary =
      tabsList.length > 0
        ? `tab_id="${activeTabId}" (Tab ${activeTabIndex + 1} of ${tabsList.length})`
        : activeTabId;

    const incomingMemoryState = normalizeAndBoundAgentMemory(agent_memory);
    const prevOverflowCount = Number(active_task?.memory_overflow_count || 0);
    const memStats = incomingMemoryState.stats;
    const incomingFailedRoutes = incomingMemoryState.memory.failed_routes;
    const failedRoutesBanner =
      incomingFailedRoutes.length > 0
        ? `\n[DO NOT REVISIT — RECORDED FAILED/BLOCKED ROUTES]:\n${incomingFailedRoutes.map((f) => `  * ${f.route} -> ${f.reason}`).join('\n')}\nNEVER navigate or open_tab back to these routes (browser engine will reject revisits). Pick alternative websites/routes!\n`
        : '';
    const memoryCapacityLine = `Usage: scratchpad=${memStats.scratchpadChars}/${AGENT_MEMORY_LIMITS.MAX_SCRATCHPAD_CHARS} | working_notes=${memStats.notesCount}/${AGENT_MEMORY_LIMITS.MAX_WORKING_NOTES} | facts=${memStats.factsCount}/${AGENT_MEMORY_LIMITS.MAX_FACTS} | candidates=${memStats.candidatesCount}/${AGENT_MEMORY_LIMITS.MAX_CANDIDATES} | failed_routes=${memStats.failedRoutesCount}/${AGENT_MEMORY_LIMITS.MAX_FAILED_ROUTES} | total=${memStats.totalChars}/${AGENT_MEMORY_LIMITS.MAX_TOTAL_CHARS} chars`;
    const hasAnyStoredMemory =
      memStats.scratchpadChars > 0 ||
      memStats.failedRoutesCount > 0 ||
      memStats.notesCount > 0 ||
      memStats.factsCount > 0 ||
      memStats.candidatesCount > 0;
    const historyLengthCount = Array.isArray(history) ? history.length : 0;
    const memoryWarningLine =
      prevOverflowCount > 0
        ? `\n[MEMORY LIMIT EXCEEDED]: Your previous update exceeded the ~1,200-token limit (${prevOverflowCount} item(s) trimmed). Drop obsolete items to stay compact!`
        : memStats.nearLimit
          ? `\n[MEMORY CAPACITY WARNING]: Scratchpad is near capacity. Trim or remove stale entries as you add new ones.`
          : myself && historyLengthCount >= 6 && !hasAnyStoredMemory
            ? `\n[MEMORY UNUSED NOTICE]: You are ${historyLengthCount}+ turns into this task with an empty 'agent_memory'. Chat history drops turns older than 10 — store any important context, findings, drafts, progress, or dead routes you may need later.`
            : '';

    const currentTurnPrompt = `
=== CURRENT INVOCATION ===
[myself]: ${myself ? 'true (Autonomous continuation)' : 'false (User initiated)'}
[timestamp]: ${timestamp}
[user_prompt]: ${user_prompt || '(None - autonomous step)'}
[SCREENSHOT STATUS]: ${screenshotStatusLine}
${lastOutcomeBanner}${lastErrorBanner}${workspacePlaybookBanner}${gridBatchNudgeBanner}${overVerifyNudgeBanner}${failedBanner}${scrollWasteBanner}${routePivotBanner}${samePathSpinBanner}${failedRoutesBanner}
[REAL BROWSER STATE]:
- Total Open Tabs: ${tabsList.length}
- Active Tab: ${activeTabSummary}
- Current Title: "${currentTitle}"
- Current URL: ${currentUrl}
- Focused Element: ${currentLiveState?.focusedElement ? JSON.stringify(currentLiveState.focusedElement) : 'none'}
- Open Tabs (pass the exact tab_id string like "tab-2" WITHOUT brackets to switch_tab / close_tab):
${tabsList.map((t, idx) => `  * tab_id="${t.id}" [${t.id === activeTabId ? 'ACTIVE' : 'BACKGROUND'}] (${idx + 1}/${tabsList.length}) | "${t.title}" | ${t.url}`).join('\n')}

[SCROLL & OFFSCREEN ELEMENTS]:
${scrollHintLines.join('\n')}

[ACTIVE TASK STATE]:
${active_task ? JSON.stringify({ ...active_task, pending_zoom_image: undefined }, null, 2) : 'No task registered. Create a clear task and strategic approach.'}

[AGENT WORKING MEMORY / DURABLE RAM (HISTORY DROPS TURNS OLDER THAN 10)]:
${memoryCapacityLine}${memoryWarningLine}
${hasAnyStoredMemory ? JSON.stringify(incomingMemoryState.memory, null, 2) : '(Empty — general-purpose durable RAM across turns & tabs. Store anything useful here: research notes, drafts, extracted data/tables, coordinates, checklists, compared options, facts, freeform scratchpad text, or failed_routes.)'}

[EXTRACTED PAGE TEXT (${pageTextHeaderLabel})]:
${pageTextDigest ? pageTextDigest.slice(0, 4400) : '(Minimal visible text on page)'}

[COMPACT ACCESSIBILITY TREE (Viewport-Visible Controls Only — check SCROLL section above for off-screen controls)]:
${currentLiveState?.accessibilityTree || '(No accessibility elements found in current viewport)'}

Decide your immediate next 'action', updated 'task', updated 'agent_memory', 'agent_text', 'should_call_myself', and 'task_status'.
Return valid JSON.
`;

    let hasScreenshot = false;
    let inlineImage: { mimeType: string; data: string } | undefined;
    const attachedImageSource = hasPendingZoomImage ? pendingZoomImageRaw : currentLiveState?.screenshotBase64;
    if (wantScreenshot && attachedImageSource) {
      const match = attachedImageSource.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
      if (match) {
        inlineImage = {
          mimeType: match[1],
          data: match[2],
        };
        hasScreenshot = true;
      }
    }

    llmMessages.push({
      role: 'user',
      text: currentTurnPrompt,
      ...(inlineImage ? { inlineImage } : {}),
    });

    const actionSchema = {
      type: 'object',
      properties: {
        type: { type: 'string' },
        target: {
          type: 'string',
          description:
            'Primary target ID (e.g. "el-17") for primary click, double_click, type (optional — omit to type directly into currently focused cell/editor), select_option, hover, right_click, drag_and_drop. Never pass el-X to click_visual.',
        },
        text: {
          type: 'string',
          description: 'Visible label/text for secondary click_visual (e.g. "Continue" — never el-X) OR query text for scroll_to_text',
        },
        x: {
          type: 'number',
          description:
            '1280x800 viewport X coordinate for double_click, secondary click_at, click_visual disambiguation, inner-pane scroll, OR drag_and_drop destination/end X',
        },
        y: {
          type: 'number',
          description:
            '1280x800 viewport Y coordinate for double_click, secondary click_at, click_visual disambiguation, inner-pane scroll, OR drag_and_drop destination/end Y',
        },
        from_x: {
          type: 'number',
          description: '1280x800 viewport start X coordinate for drag_and_drop (sliders, maps, <canvas> lines)',
        },
        from_y: {
          type: 'number',
          description: '1280x800 viewport start Y coordinate for drag_and_drop (sliders, maps, <canvas> lines)',
        },
        path: {
          type: 'array',
          description:
            'Ordered [{x, y}] waypoints in 1280x800 viewport for drag_and_drop continuous drawing strokes, polygons, curves, or signatures on <canvas> drawing apps',
          items: {
            type: 'object',
            properties: {
              x: { type: 'number' },
              y: { type: 'number' },
            },
            required: ['x', 'y'],
          },
        },
        radius: {
          type: 'number',
          description: 'Optional half-size radius in pixels (80-260, default 160) around (x, y) for zoom_inspect',
        },
        format: {
          type: 'string',
          enum: ['tsv', 'html', 'svg', 'text'],
          description: 'Payload format for paste_data: "tsv" (spreadsheets/tables), "html" (formatted docs), "svg" (vector diagrams), "text" (plain)',
        },
        select_all: {
          type: 'boolean',
          description: 'For copy_read: true selects all before copying; false (default) copies current selection/cell',
        },
        steps: {
          type: 'array',
          description: 'Ordered list (max 40) of deterministic steps for run_macro',
          items: {
            type: 'object',
            properties: {
              op: { type: 'string', enum: ['click_at', 'double_click_at', 'drag', 'type', 'press_key', 'paste_data', 'wait_ms'] },
              x: { type: 'number' },
              y: { type: 'number' },
              from_x: { type: 'number' },
              from_y: { type: 'number' },
              path: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: { x: { type: 'number' }, y: { type: 'number' } },
                  required: ['x', 'y'],
                },
              },
              value: { type: 'string' },
              key: { type: 'string' },
              format: { type: 'string', enum: ['tsv', 'html', 'svg', 'text'] },
              ms: { type: 'number' },
            },
            required: ['op'],
          },
        },
        source: {
          type: 'string',
          description: 'Start element ID (e.g. "el-5") for drag_and_drop (optional when using from_x/from_y or path)',
        },
        key: {
          type: 'string',
          description: 'Key or modifier combo for press_key (e.g. "Enter", "Escape", "Control+a", "Shift+Enter")',
        },
        value: {
          type: 'string',
          description:
            'Text/payload for type or paste_data (TSV/HTML/SVG/text; "\\t" tabs to next cell, "\\n" jumps to next row), or option label/value for select_option',
        },
        url: { type: 'string' },
        direction: { type: 'string' },
        amount: { type: 'number' },
        tab_id: {
          type: 'string',
          description:
            'Exact tab_id string (e.g. "tab-1", "tab-2") from Open Tabs without square brackets, REQUIRED for switch_tab or close_tab',
        },
        submit: {
          type: 'boolean',
          description: 'Set true on searchbox/search bars to submit immediately with Enter; set false ONLY on structured combobox/autocomplete pickers (cities, airports, categories) so you can click an [el-X] option.',
        },
        clear: {
          type: 'boolean',
          description: 'For type: true (default) clears existing text before typing; false appends to existing value',
        },
        summary: { type: 'string' },
      },
      required: ['type', 'summary'],
    };

    const nativeReasoningActive = llmGateway.isNativeReasoningActive(hasScreenshot);

    const responseSchema = {
      type: 'object',
      properties: {
        thought: {
          type: 'string',
          description: nativeReasoningActive
            ? 'Optional ultra-brief check (leave empty "" or <= 150 chars when native reasoning is enabled to avoid duplicate thinking)'
            : 'STRICTLY MAX 1-2 short sentences (<= 250 chars) BEFORE deciding action — NEVER repeat sentences or loop',
        },
        visual_summary: {
          type: 'string',
          description: 'Concise 1-2 sentence digest of the current page state from AXT/text (and screenshot if attached) to preserve in history',
        },
        action: actionSchema,
        agent_text: {
          type: 'string',
          description: 'Direct message to the user explaining what you did, found, or what happens next',
        },
        should_call_myself: {
          type: 'boolean',
          description:
            'Autonomous loop flag. Set TRUE on every active mid-task browser step (click, type, navigate, scroll, open_tab, switch_tab, request_screenshot, etc.) whenever more steps remain. Set FALSE ONLY when finished (action.type="finish", task_status="stop") or pausing for user reply, choice, confirmation, or login (action.type="wait", task_status="pause").',
        },
        task: {
          type: 'object',
          properties: {
            title: { type: 'string' },
            summary: { type: 'string' },
            approach: { type: 'string' },
            status: { type: 'string' },
          },
          required: ['title', 'summary', 'approach', 'status'],
        },
        task_status: {
          type: 'string',
          enum: ['processing', 'pause', 'stop'],
          description:
            'processing = auto-run next step immediately (should_call_myself=true); pause = stop and wait for user reply/choice/confirmation/login (should_call_myself=false); stop = task finished (action.type="finish", should_call_myself=false)',
        },
        agent_memory: {
          type: 'object',
          description: `Your general-purpose durable cross-turn/cross-tab RAM (max ${AGENT_MEMORY_LIMITS.MAX_TOTAL_CHARS} chars; history drops turns older than 10). Store anything useful for any task — omit to keep unchanged, or return updated object to STORE, MODIFY, or DELETE.`,
          properties: {
            scratchpad: {
              type: 'string',
              description: `Up to ${AGENT_MEMORY_LIMITS.MAX_SCRATCHPAD_CHARS} chars of freeform unstructured text for anything (drafts, research summaries, multi-line tables/TSV/HTML, workspace coordinates, checklists, calculations).`,
            },
            working_notes: {
              type: 'array',
              description: `Up to ${AGENT_MEMORY_LIMITS.MAX_WORKING_NOTES} freeform short notes, reminders, drafts, coordinates, or remaining steps.`,
              items: { type: 'string' },
            },
            facts: {
              type: 'array',
              description: `Up to ${AGENT_MEMORY_LIMITS.MAX_FACTS} durable key-value entries for any extracted data, metrics, constraints, URLs, form values, or workspace state.`,
              items: {
                type: 'object',
                properties: {
                  key: { type: 'string' },
                  value: { type: 'string' },
                },
                required: ['key', 'value'],
              },
            },
            candidates: {
              type: 'array',
              description: `Up to ${AGENT_MEMORY_LIMITS.MAX_CANDIDATES} compared options, sources, entities, items, or resources.`,
              items: {
                type: 'object',
                properties: {
                  name: { type: 'string' },
                  price: { type: 'string' },
                  source: { type: 'string' },
                  details: { type: 'string' },
                },
                required: ['name'],
              },
            },
            failed_routes: {
              type: 'array',
              description: `Up to ${AGENT_MEMORY_LIMITS.MAX_FAILED_ROUTES} failed/blocked domains or routes to NEVER revisit (protected first during trimming).`,
              items: {
                type: 'object',
                properties: {
                  route: { type: 'string' },
                  reason: { type: 'string' },
                },
                required: ['route', 'reason'],
              },
            },
          },
        },
      },
      required: [
        ...(nativeReasoningActive ? [] : ['thought']),
        'visual_summary',
        'agent_text',
        'action',
        'should_call_myself',
        'task',
        'task_status',
      ],
    };

    const tBeforeLlm = Date.now();
    const llmResult = await llmGateway.generate({
      systemInstruction,
      messages: llmMessages,
      responseSchema,
      hasScreenshot,
      nativeReasoning: nativeReasoningActive,
      stream: wantsStream,
      onRetry: (evt) => {
        sendSse('retry', evt);
      },
      onStreamDelta: wantsStream
        ? (delta) => {
            sendSse(delta.kind, { text: delta.text });
          }
        : undefined,
    });
    const tLlm = Date.now() - tBeforeLlm;

    const brainProvider = llmResult.provider;
    const brainModel = llmResult.model;

    const rawInputJson = {
      brain: {
        provider: brainProvider,
        model: brainModel,
        routeReason: llmResult.routeReason,
        systemInstruction,
        contents: llmMessages.map((m) => ({
          role: m.role,
          parts: [
            ...(m.inlineImage
              ? [
                  {
                    inlineData: {
                      mimeType: m.inlineImage.mimeType,
                      dataLengthBytes: m.inlineImage.data ? m.inlineImage.data.length : 0,
                      preview: '[BASE64_IMAGE_DATA_VIEWPORT_SCREENSHOT]',
                    },
                  },
                ]
              : []),
            { text: m.text },
          ],
        })),
      },
    };

    let decision: any;
    try {
      decision = llmResult.parsed && typeof llmResult.parsed === 'object' ? llmResult.parsed : {};

      const explicitShouldCallMyself =
        typeof decision.should_call_myself === 'boolean' ? decision.should_call_myself : null;

      if (!decision.action || typeof decision.action !== 'object' || !decision.action.type) {
        decision.action = { type: 'wait', summary: 'Waiting for browser update' };
      }
      if (!decision.thought) decision.thought = '';
      if (!decision.visual_summary) decision.visual_summary = '';
      if (!decision.agent_text) decision.agent_text = decision.action?.summary || '';
      if (!decision.timestamp) decision.timestamp = new Date().toISOString();
      if ('should_bother_user' in decision) delete decision.should_bother_user;
      if (typeof decision.should_call_myself !== 'boolean') {
        decision.should_call_myself = String(decision.action.type).toLowerCase() !== 'finish';
      }

      const textLower = (decision.agent_text || '').toLowerCase().trim();
      const actionTypeLower = String(decision.action?.type || '').toLowerCase();
      const ACTIVE_BROWSER_ACTIONS = new Set([
        'click',
        'double_click',
        'click_visual',
        'click_at',
        'right_click',
        'hover',
        'hover_at',
        'type',
        'select_option',
        'press_key',
        'drag_and_drop',
        'paste_data',
        'copy_read',
        'zoom_inspect',
        'run_macro',
        'scroll',
        'scroll_to_text',
        'go_back',
        'open_tab',
        'navigate',
        'switch_tab',
        'close_tab',
        'request_screenshot',
      ]);

      const hasQuestionToUser =
        textLower.includes('please specify') ||
        textLower.includes('which website') ||
        textLower.includes('please provide') ||
        textLower.includes('what url') ||
        textLower.includes('would you like me to') ||
        textLower.includes('would you like to') ||
        textLower.includes('which one would you') ||
        textLower.includes('which option') ||
        textLower.includes('let me know which') ||
        textLower.includes('let me know if you') ||
        textLower.includes('can you tell me') ||
        textLower.includes('do you have preferences') ||
        textLower.includes('do you prefer') ||
        textLower.includes('please confirm') ||
        textLower.includes('before i proceed') ||
        (textLower.includes('?') &&
          /\b(you|your|preference|preferences|select|choose|proceed|confirm|option|style|budget|price)\b/.test(textLower));

      const isHumanHandoffNotice =
        /\b(sign in|log in|login|password|2fa|two-factor|otp|verification code|captcha|verify you are human|complete checkout|enter payment|your turn|take over)\b/.test(
          textLower
        );

      const isAskingUser =
        actionTypeLower !== 'finish' &&
        decision.task_status !== 'stop' &&
        hasQuestionToUser;

      if (decision.task_status) {
        const s = String(decision.task_status).toLowerCase();
        if (s.includes('process') || s.includes('in-progress') || s.includes('working') || s.includes('run')) {
          decision.task_status = 'processing';
        } else if (s.includes('pause') || s.includes('wait')) {
          decision.task_status = 'pause';
        } else if (s.includes('stop') || s.includes('done') || s.includes('finish') || s.includes('complete')) {
          decision.task_status = 'stop';
        } else {
          decision.task_status = decision.should_call_myself ? 'processing' : 'stop';
        }
      } else {
        decision.task_status = decision.should_call_myself ? 'processing' : 'stop';
      }

      if (isAskingUser) {
        decision.should_call_myself = false;
        decision.task_status = 'pause';
        if (actionTypeLower !== 'wait') {
          decision.action = { type: 'wait', summary: 'Waiting for user response' };
        }
      } else if (actionTypeLower === 'finish') {
        decision.task_status = 'stop';
        decision.should_call_myself = false;
      } else if (ACTIVE_BROWSER_ACTIONS.has(actionTypeLower)) {
        // An active DOM/navigation step (click, type, scroll, navigate, etc.) must continue
        // autonomously unless explicitly handing off for login/2FA/CAPTCHA/payment.
        if (isHumanHandoffNotice && (explicitShouldCallMyself === false || decision.task_status === 'pause')) {
          decision.task_status = 'pause';
          decision.should_call_myself = false;
        } else {
          decision.task_status = 'processing';
          decision.should_call_myself = true;
        }
      } else {
        // action.type === 'wait' (or unknown): stop/pause when explicitly pausing/stopping
        if (
          explicitShouldCallMyself === false ||
          decision.task_status === 'pause' ||
          decision.task_status === 'stop'
        ) {
          decision.should_call_myself = false;
          decision.task_status = decision.task_status === 'stop' ? 'stop' : 'pause';
        } else {
          decision.task_status = 'processing';
          decision.should_call_myself = true;
        }
      }

      if (!decision.task || typeof decision.task !== 'object') {
        decision.task = active_task
          ? { ...active_task, status: decision.task_status }
          : {
              title: 'Browser Automation',
              summary: decision.action?.summary || 'Executing web interaction',
              approach: 'Inspect DOM and execute next step',
              status: decision.task_status,
            };
      } else {
        decision.task.status = decision.task_status;
      }

      let memoryOverflowCount = 0;
      if (!decision.agent_memory || typeof decision.agent_memory !== 'object') {
        decision.agent_memory = incomingMemoryState.memory;
      } else {
        const boundedMemory = normalizeAndBoundAgentMemory(decision.agent_memory);
        decision.agent_memory = boundedMemory.memory;
        memoryOverflowCount = boundedMemory.stats.trimmedCount;
      }
      decision.task.memory_overflow_count = memoryOverflowCount > 0 ? memoryOverflowCount : undefined;
    } catch {
      decision = {
        agent_text: llmResult.rawText || '',
        action: { type: 'wait', summary: 'Waiting for browser update' },
        should_call_myself: false,
        task: active_task
          ? {
              ...active_task,
              status: 'pause',
            }
          : {
              title: 'Browser Automation',
              summary: 'Executing web interaction',
              approach: 'Inspect DOM and navigate',
              status: 'pause',
            },
        task_status: 'pause',
        agent_memory: normalizeAndBoundAgentMemory(agent_memory).memory,
        timestamp: new Date().toISOString(),
      };
    }

    const rawActionTypeFinal = String(decision.action?.type || '').toLowerCase();
    const isRequestScreenshotAction = rawActionTypeFinal === 'request_screenshot' && visionAvailable;
    const isZoomDisabledAction = rawActionTypeFinal === 'zoom_inspect' && !visionAvailable;

    if ((rawActionTypeFinal === 'request_screenshot' || rawActionTypeFinal === 'zoom_inspect') && !visionAvailable) {
      decision.action = {
        type: 'wait',
        summary: 'Vision disabled; continuing with DOM/AXT',
      };
      decision.task_status = 'processing';
      decision.should_call_myself = true;
      decision.agent_text =
        String(decision.agent_text || '').trim() ||
        'Vision is disabled in current settings; continuing with DOM and accessibility tree.';
      if (decision.task) {
        decision.task.status = 'processing';
        decision.task.include_screenshot_next = false;
        decision.task.pending_zoom_image = undefined;
        decision.task.pending_zoom_label = undefined;
      }
    } else if (isRequestScreenshotAction) {
      decision.task_status = 'processing';
      decision.should_call_myself = true;
      decision.agent_text =
        String(decision.agent_text || '').trim() ||
        'Requesting visual screenshot to inspect the current view.';
      if (decision.action) {
        decision.action.summary =
          String(decision.action.summary || '').trim() ||
          'Requesting visual screenshot for next step';
      }
      if (decision.task) {
        decision.task.status = 'processing';
        decision.task.include_screenshot_next = !hasScreenshot;
        decision.task.pending_zoom_image = undefined;
        decision.task.pending_zoom_label = undefined;
      }
    } else if (decision.task) {
      decision.task.include_screenshot_next = false;
      decision.task.pending_zoom_image = undefined;
      decision.task.pending_zoom_label = undefined;
    }

    const actionTypeFinal = isZoomDisabledAction ? 'wait' : String(decision.action?.type || '').toLowerCase();

    const tBeforeExec = Date.now();
    const execOutcome =
      execute_action && decision.action && !isRequestScreenshotAction
        ? await executeBrowserAction(browserManager, decision.action, currentLiveState, {
            isPauseWait: decision.task_status === 'pause' || !decision.should_call_myself,
            failedRoutes: decision.agent_memory?.failed_routes,
            userPrompt: user_prompt,
            myself,
            agentMemory: decision.agent_memory || agent_memory,
            history,
          })
        : {
            executionResult: isRequestScreenshotAction
              ? { success: true, message: 'Screenshot requested for next turn.' }
              : null,
            updatedBrowserState: currentLiveState,
            failed: false,
          };
    const tExec = Date.now() - tBeforeExec;
    const actionReceipt: ActionReceipt | undefined =
      execute_action && decision.action && !isRequestScreenshotAction
        ? buildActionReceipt(decision.action, currentLiveState, execOutcome)
        : undefined;

    if (decision.task && !isRequestScreenshotAction) {
      const postUrlBrain = execOutcome.updatedBrowserState?.url || currentUrl;
      const postPathKeyBrain = normalizePathKey(postUrlBrain);
      const postTabIdBrain = execOutcome.updatedBrowserState?.activeTabId || activeTabId;
      const urlMovedBrain = postUrlBrain !== currentUrl;
      const tabSwitchedBrain = String(postTabIdBrain) !== String(activeTabId);
      const urlMovedOrTabChanged = urlMovedBrain || tabSwitchedBrain;
      const nextSamePathTurns =
        !tabSwitchedBrain && postPathKeyBrain === currentPathKey ? prevSamePathTurns + 1 : 0;
      const isScrollActionBrain = actionTypeFinal === 'scroll' || actionTypeFinal === 'scroll_to_text';
      const scrollSucceededBrain =
        actionTypeFinal === 'scroll' &&
        !execOutcome.failed &&
        Boolean((execOutcome.updatedBrowserState as any)?.lastScrollResult?.moved);
      const nextConsecutiveScrolls =
        isScrollActionBrain && !urlMovedOrTabChanged ? prevConsecutiveScrolls + 1 : 0;
      const prePageTextBrain = String(pageTextDigest || '').trim();
      const postPageTextBrain = String((execOutcome.updatedBrowserState as any)?.pageText || '').trim();
      const postTreeBrain = execOutcome.updatedBrowserState?.accessibilityTree || '';
      const preTreeBrain = currentLiveState?.accessibilityTree || '';
      const scrollRevealedNewContent =
        postTreeBrain !== preTreeBrain ||
        (postPageTextBrain.length >= 120 && postPageTextBrain !== prePageTextBrain);
      const meaningfulScrollProgress =
        scrollSucceededBrain && nextConsecutiveScrolls <= 3 && scrollRevealedNewContent;
      const scrollToTextSucceeded =
        actionTypeFinal === 'scroll_to_text' &&
        !execOutcome.failed &&
        Boolean(execOutcome.executionResult?.success) &&
        execOutcome.executionResult?.moved !== false &&
        nextConsecutiveScrolls <= 3 &&
        scrollRevealedNewContent;
      const smartWaitChanged =
        actionTypeFinal === 'wait' &&
        !execOutcome.failed &&
        Boolean(execOutcome.executionResult?.changed);
      const canvasOrActionChanged =
        Boolean(execOutcome.executionResult?.changed || execOutcome.executionResult?.tooltipAppeared) ||
        (actionTypeFinal === 'zoom_inspect' && Boolean(execOutcome.executionResult?.zoomImageBase64)) ||
        (actionTypeFinal === 'copy_read' && Boolean(execOutcome.executionResult?.success));
      const dragSucceededWithEffect =
        actionTypeFinal === 'drag_and_drop' &&
        !execOutcome.failed &&
        Boolean(execOutcome.executionResult?.changed);
      const domUnchangedBrain =
        !urlMovedOrTabChanged &&
        !meaningfulScrollProgress &&
        !scrollToTextSucceeded &&
        !dragSucceededWithEffect &&
        !canvasOrActionChanged &&
        postTreeBrain === preTreeBrain;
      const prevAttemptedBrain: string[] = Array.isArray(active_task?.attempted_action_keys)
        ? active_task.attempted_action_keys
        : [];
      let nextAttemptedBrain = urlMovedOrTabChanged ? [] : [...prevAttemptedBrain];
      const preTargetSnapBrain = decision.action?.target
        ? parseAxtSnapshot(preTreeBrain).byId.get(String(decision.action.target).trim().toLowerCase())
        : undefined;
      const semanticTargetSuffix = preTargetSnapBrain?.name
        ? `:"${preTargetSnapBrain.name.slice(0, 32)}"`
        : '';
      const brainActionKey =
        decision.action?.type === 'click_visual' && (decision.action?.text || decision.action?.target)
          ? `click_visual:${String(decision.action.text || decision.action.target).toLowerCase().trim().slice(0, 40)}`
          : decision.action?.type === 'click_at' && typeof decision.action?.x === 'number' && typeof decision.action?.y === 'number'
            ? `click_at:${Math.round(decision.action.x)},${Math.round(decision.action.y)}`
            : decision.action?.type === 'hover_at' && typeof decision.action?.x === 'number' && typeof decision.action?.y === 'number'
              ? `hover_at:${Math.round(decision.action.x)},${Math.round(decision.action.y)}`
              : decision.action?.type === 'zoom_inspect' && typeof decision.action?.x === 'number' && typeof decision.action?.y === 'number'
                ? `zoom_inspect:${Math.round(decision.action.x)},${Math.round(decision.action.y)}`
                : decision.action?.type === 'paste_data'
                  ? `paste_data:${decision.action.format || 'text'}:${String(decision.action.value || decision.action.text || '').slice(0, 28)}`
                  : decision.action?.type === 'copy_read'
                    ? `copy_read:${decision.action.select_all ? 'all' : 'sel'}:${decision.action.target || 'focused'}`
                    : decision.action?.type === 'run_macro'
                      ? `run_macro:${Array.isArray(decision.action.steps) ? decision.action.steps.length : 0}:${JSON.stringify((decision.action.steps || []).slice(0, 2)).slice(0, 36)}`
                      : decision.action?.type === 'double_click'
                        ? `double_click:${decision.action.target || (typeof decision.action.x === 'number' && typeof decision.action.y === 'number' ? `${Math.round(decision.action.x)},${Math.round(decision.action.y)}` : 'unknown')}${semanticTargetSuffix}`
                        : decision.action?.type === 'type' && !decision.action?.target
                          ? `type:focused:${String(decision.action.value || '').slice(0, 24)}`
                          : decision.action?.type === 'drag_and_drop'
                            ? `drag_and_drop:${decision.action.source || (typeof decision.action.from_x === 'number' && typeof decision.action.from_y === 'number' ? `${Math.round(decision.action.from_x)},${Math.round(decision.action.from_y)}` : 'path')}:${decision.action.target || (typeof decision.action.x === 'number' && typeof decision.action.y === 'number' ? `${Math.round(decision.action.x)},${Math.round(decision.action.y)}` : `pts${Array.isArray(decision.action.path) ? decision.action.path.length : 0}`)}`
                            : decision.action?.type === 'scroll'
                              ? `scroll:${decision.action.direction || 'down'}:${typeof decision.action.x === 'number' && typeof decision.action.y === 'number' ? `${Math.round(decision.action.x)},${Math.round(decision.action.y)}` : 'auto'}`
                              : decision.action?.type === 'scroll_to_text' && (decision.action?.text || decision.action?.value || decision.action?.target)
                                ? `scroll_to_text:${String(decision.action.text || decision.action.value || decision.action.target).toLowerCase().trim().slice(0, 35)}`
                                : decision.action?.type === 'select_option' && decision.action?.target
                                  ? `select_option:${decision.action.target}:${String(decision.action.value || decision.action.text || '').toLowerCase().trim().slice(0, 30)}`
                                  : decision.action?.type === 'wait'
                                    ? 'wait'
                                    : decision.action?.type === 'switch_tab' || decision.action?.type === 'close_tab'
                                      ? `${decision.action.type}:${String(decision.action.tab_id || decision.action.target || 'missing_tab_id')}`
                                      : decision.action?.type === 'type' && decision.action?.target
                                        ? `type:${decision.action.target}${semanticTargetSuffix}:${String(decision.action.value || '').slice(0, 24)}`
                                        : decision.action?.type && decision.action?.target
                                          ? `${decision.action.type}:${decision.action.target}${semanticTargetSuffix}`
                                          : undefined;
      const repeatedSameStagnantAction =
        domUnchangedBrain && Boolean(brainActionKey && active_task?.last_action_key === brainActionKey);
      const repeatedSameNonScrollAction =
        !urlMovedOrTabChanged &&
        !isScrollActionBrain &&
        Boolean(brainActionKey && active_task?.last_action_key === brainActionKey);
      const isNoOpWait = actionTypeFinal === 'wait' && !smartWaitChanged && domUnchangedBrain && !urlMovedOrTabChanged;
      const isWastedScroll =
        (actionTypeFinal === 'scroll' && !meaningfulScrollProgress) ||
        (actionTypeFinal === 'scroll_to_text' && !scrollToTextSucceeded);
      const receiptBlockedProgress =
        actionReceipt?.tag === 'REVERTED_OR_UNCHANGED' ||
        actionReceipt?.tag === 'NO_EFFECT' ||
        actionReceipt?.tag === 'FAILED';
      const actionHadEffectiveFailure = Boolean(execOutcome.failed || actionReceipt?.tag === 'REVERTED_OR_UNCHANGED');

      if (
        !urlMovedOrTabChanged &&
        brainActionKey &&
        (actionHadEffectiveFailure || repeatedSameStagnantAction || repeatedSameNonScrollAction || isNoOpWait || isWastedScroll)
      ) {
        if (!nextAttemptedBrain.includes(brainActionKey)) {
          nextAttemptedBrain.push(brainActionKey);
        }
        nextAttemptedBrain = nextAttemptedBrain.slice(-10);
      }

      // Server-side auto-capture into failed_routes when pivoting away from a blocked/broken/stalled site
      const preHostBrain = extractNormalizedHost(currentUrl);
      const postHostBrain = extractNormalizedHost(postUrlBrain);
      const departedHostBrain =
        Boolean(preHostBrain) &&
        !isGenericSearchHost(preHostBrain) &&
        ((postHostBrain && postHostBrain !== preHostBrain) ||
          (!postHostBrain && urlMovedOrTabChanged) ||
          actionTypeFinal === 'close_tab' ||
          actionTypeFinal === 'go_back');
      if (departedHostBrain) {
        const preWasBlockedOrDead = isKnownBlockedOrDeadPage(
          currentTitle,
          pageTextDigest,
          currentLiveState?.elementCount ?? 0,
          aboveCount,
          belowCount,
          totalPageChars
        );
        const pivotReasoningText = `${decision.thought || ''} ${decision.agent_text || ''} ${decision.task?.approach || ''}`;
        const explicitFailurePivot =
          /\b(blocked|access denied|captcha|403|forbidden|cloudflare|robot check|broken|unresponsive|not working|unavailable|out of stock|dead end|stalled|timed out|failed on|couldn'?t load|pivot away)\b/i.test(
            pivotReasoningText
          );
        const shouldAutoCapture =
          preWasBlockedOrDead ||
          prevStagnantCount >= 2 ||
          prevConsecutiveScrolls >= 3 ||
          Boolean(active_task?.last_action_failed) ||
          (explicitFailurePivot &&
            (actionTypeFinal === 'navigate' ||
              actionTypeFinal === 'open_tab' ||
              actionTypeFinal === 'go_back' ||
              actionTypeFinal === 'close_tab'));

        if (shouldAutoCapture && decision.agent_memory) {
          const existingFailed: Array<{ route: string; reason: string }> = Array.isArray(
            decision.agent_memory.failed_routes
          )
            ? decision.agent_memory.failed_routes
            : [];
          const alreadyRecorded = existingFailed.some((f) => {
            const fh = extractNormalizedHost(f.route);
            return fh
              ? fh === preHostBrain || fh.endsWith(`.${preHostBrain}`) || preHostBrain.endsWith(`.${fh}`)
              : f.route.toLowerCase() === preHostBrain;
          });
          if (!alreadyRecorded) {
            const autoReason = preWasBlockedOrDead
              ? 'Blocked, CAPTCHA, error page, or empty/dead DOM'
              : prevConsecutiveScrolls >= 3
                ? 'Repeated scrolling did not reveal usable items/controls'
                : prevStagnantCount >= 2
                  ? 'Page stalled with repeated zero-progress attempts'
                  : active_task?.last_action_error
                    ? String(active_task.last_action_error).slice(0, 120)
                    : 'Site failed, blocked, or could not complete step';
            const updatedMem = normalizeAndBoundAgentMemory({
              ...decision.agent_memory,
              failed_routes: [...existingFailed, { route: preHostBrain, reason: autoReason }],
            });
            decision.agent_memory = updatedMem.memory;
            if (updatedMem.stats.trimmedCount > 0) {
              decision.task.memory_overflow_count =
                (decision.task.memory_overflow_count || 0) + updatedMem.stats.trimmedCount;
            }
          }
        }
      }

      const madeMeaningfulProgress =
        !receiptBlockedProgress &&
        (urlMovedOrTabChanged ||
          meaningfulScrollProgress ||
          scrollToTextSucceeded ||
          smartWaitChanged ||
          dragSucceededWithEffect ||
          (actionTypeFinal !== 'wait' && actionTypeFinal !== 'scroll' && actionTypeFinal !== 'scroll_to_text' && !execOutcome.failed && !domUnchangedBrain));
      const nextStagnantCount = madeMeaningfulProgress ? 0 : prevStagnantCount + 1;

      const isSingleGridType =
        uiProfile?.mode === 'GRID_SPREADSHEET' &&
        actionTypeFinal === 'type' &&
        !String(decision.action?.value || '').includes('\t') &&
        !String(decision.action?.value || '').includes('\n') &&
        (!uiProfile.anchors.nameBoxEl || decision.action?.target !== uiProfile.anchors.nameBoxEl);
      decision.task.consecutive_grid_single_types = isSingleGridType ? prevSingleGridTypes + 1 : 0;
      decision.task.consecutive_copy_reads = actionTypeFinal === 'copy_read' ? prevCopyReads + 1 : 0;

      if (actionTypeFinal === 'zoom_inspect' && execOutcome.executionResult?.zoomImageBase64 && visionAvailable) {
        decision.task.pending_zoom_image = execOutcome.executionResult.zoomImageBase64;
        decision.task.pending_zoom_label = execOutcome.executionResult.message;
      }
      if (actionTypeFinal === 'hover_at' && execOutcome.executionResult?.tooltipAppeared && visionAvailable) {
        decision.task.include_screenshot_next = true;
      }

      decision.task.stagnant_count = nextStagnantCount;
      decision.task.consecutive_scrolls = nextConsecutiveScrolls;
      decision.task.last_action_failed = actionHadEffectiveFailure;
      decision.task.last_action_error = actionHadEffectiveFailure
        ? execOutcome.errorMessage || actionReceipt?.summary || 'Action did not stick'
        : undefined;
      decision.task.last_action_receipt = actionReceipt;
      decision.task.retry_count = actionHadEffectiveFailure ? (active_task?.retry_count || 0) + 1 : 0;
      decision.task.last_url = postUrlBrain;
      decision.task.last_path_key = postPathKeyBrain;
      decision.task.turns_on_same_path = nextSamePathTurns;
      decision.task.last_action_key = brainActionKey;
      decision.task.attempted_action_keys = nextAttemptedBrain;
    }

    const rawOutputJson = {
      rawText: llmResult.rawText || '',
      parsedDecision: decision,
      usageMetadata: llmResult.usageMetadata || null,
      candidates: llmResult.candidates || null,
    };

    const completedAt = new Date().toISOString();
    const totalLatencyMs = Math.max(1, Date.now() - t0);
    decision.timestamp = completedAt;

    console.log(
      `[AgentStep] ${brainProvider}:${brainModel} (${llmResult.routeReason}) attempts=${llmResult.attemptsUsed || 1} screenshot=${hasScreenshot ? screenshotReason : 'none'} getState=${tState}ms llm=${tLlm}ms exec=${tExec}ms total=${totalLatencyMs}ms action=${decision.action?.type || 'none'} status=${decision.task_status}`
    );

    const stepResponsePayload = {
      ...decision,
      action_receipt: actionReceipt,
      reasoning: llmResult.reasoningText || '',
      timestamp: completedAt,
      latencyMs: totalLatencyMs,
      attemptsUsed: llmResult.attemptsUsed || 1,
      retryEvents: llmResult.retryEvents || [],
      executionResult: execOutcome.executionResult,
      browserState: execOutcome.updatedBrowserState,
      isChromium,
      isLocalBrowser,
      clientName,
      modelInputInspector: {
        timestamp: completedAt,
        provider: brainProvider,
        model: brainModel,
        routeReason: llmResult.routeReason,
        hasScreenshot,
        screenshotReason,
        screenshotPreview: hasScreenshot ? (attachedImageSource || currentLiveState?.screenshotBase64 || null) : null,
        userPrompt: user_prompt || '(None - autonomous step)',
        myself,
        activeTask: decision.task || active_task,
        agentMemory: decision.agent_memory || agent_memory || null,
        accessibilityTree: currentLiveState?.accessibilityTree || '',
        fullSystemInstruction: systemInstruction,
        fullCurrentTurnPrompt: currentTurnPrompt,
        chatHistory: exactChatHistoryPayload,
        recentHistoryCount: exactChatHistoryPayload.length,
        rawInputJson,
        rawOutputJson,
      },
    };

    if (wantsStream && sseStarted) {
      sendSse('result', stepResponsePayload);
      return res.end();
    }
    return res.json(stepResponsePayload);
  } catch (err: any) {
    const isLlmDiag = err instanceof LlmDiagnosticError || (err?.origin && err?.category);
    const errorOrigin = isLlmDiag ? err.origin : 'code';
    const errorCategory = isLlmDiag ? err.category : 'INTERNAL_CODE_ERROR';
    const diagnostics = isLlmDiag ? err.diagnostics : undefined;

    if (errorOrigin === 'inference') {
      console.error(
        `[AgentStep Error] origin=INFERENCE category=${errorCategory} message="${err?.message || err}" diagnostics=${JSON.stringify(diagnostics || {})}`
      );
    } else {
      console.error(
        `[AgentStep Error] origin=CODE category=${errorCategory} message="${err?.message || err}"`,
        diagnostics ? JSON.stringify(diagnostics) : '',
        err?.stack || err
      );
    }

    const friendlyMessage =
      errorOrigin === 'inference'
        ? "Inference ran into an issue on this turn and couldn't complete. Check the server terminal for full details."
        : 'A configuration or application issue prevented this turn from completing. Check the server terminal for full details.';

    const errorPayload = {
      error: err?.message || 'Unknown error',
      errorOrigin,
      errorCategory,
      friendlyMessage,
      diagnostics,
      agent_text: friendlyMessage,
      action: { type: 'wait', summary: 'Error recovery' },
      should_call_myself: false,
      task_status: 'pause',
      timestamp: new Date().toISOString(),
    };

    if (wantsStream && sseStarted) {
      sendSse('error', errorPayload);
      return res.end();
    }
    return res.status(500).json(errorPayload);
  } finally {
    endAgentTask();
  }
});

async function startServer() {
  if (process.env.NODE_ENV === 'production') {
    app.use(express.static(path.resolve('.', 'dist')));
    app.get('*', (req: Request, res: Response) => {
      res.sendFile(path.resolve('.', 'dist', 'index.html'));
    });
  } else {
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: process.env.DISABLE_HMR === 'true' ? false : { server },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  const screencastWss = new WebSocketServer({ noServer: true });

  screencastWss.on('connection', (ws) => {
    let wsSending = false;
    let pendingFrameBuf: Buffer | null = null;
    let pumpTimer: NodeJS.Timeout | null = null;

    const pumpWsFrame = () => {
      if (wsSending || !pendingFrameBuf || ws.readyState !== WebSocket.OPEN) return;
      if (ws.bufferedAmount > 0) {
        if (!pumpTimer) {
          pumpTimer = setTimeout(() => {
            pumpTimer = null;
            pumpWsFrame();
          }, 8);
        }
        return;
      }
      const buf = pendingFrameBuf;
      pendingFrameBuf = null;
      wsSending = true;
      ws.send(buf, { binary: true }, () => {
        wsSending = false;
        if (pendingFrameBuf && ws.readyState === WebSocket.OPEN) {
          setImmediate(pumpWsFrame);
        }
      });
    };

    const unsubscribe = chromiumManager.subscribeScreencast(
      (frameBuf) => {
        if (ws.readyState !== WebSocket.OPEN) return;
        // Keep at most 1 frame in flight so the client never falls behind on queued frames
        pendingFrameBuf = frameBuf;
        pumpWsFrame();
      },
      (meta) => {
        if (ws.readyState !== WebSocket.OPEN) return;
        ws.send(JSON.stringify({ type: 'meta', ...meta }), () => {});
      }
    );

    ws.on('message', (raw, isBinary) => {
      if (isBinary) return;
      try {
        const msg = JSON.parse(raw.toString());
        if (!msg || typeof msg.type !== 'string') return;
        if (msg.type === 'ping') {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'pong' }), () => {});
          }
          return;
        }
        markActivity();
        void chromiumManager.dispatchManualInput(msg);
      } catch {}
    });

    const cleanup = () => {
      if (pumpTimer) {
        clearTimeout(pumpTimer);
        pumpTimer = null;
      }
      pendingFrameBuf = null;
      unsubscribe();
    };

    ws.on('close', cleanup);
    ws.on('error', cleanup);
  });

  server.on('upgrade', (req, socket, head) => {
    try {
      const reqUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      if (reqUrl.pathname === '/ws/screencast') {
        const wsAuth = verifyCoreWsUpgrade(req);
        if (!wsAuth.ok) {
          socket.write(`HTTP/1.1 ${wsAuth.reason || '401 Unauthorized'}\r\nConnection: close\r\n\r\n`);
          socket.destroy();
          return;
        }
        screencastWss.handleUpgrade(req, socket, head, (ws) => {
          screencastWss.emit('connection', ws, req);
        });
      }
    } catch {}
  });

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Server listening on http://0.0.0.0:${PORT}`);
    // Pre-initialize real Chromium browser asynchronously after port 3000 is open for health probes
    setImmediate(() => {
      chromiumManager.init().catch((err) => {
        console.warn('Chromium initial launch warning (will retry on first request):', err.message);
      });
    });
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
