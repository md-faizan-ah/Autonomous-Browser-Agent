import { chromium } from 'patchright';
import type { BrowserContext, Page } from 'patchright';
import { spawn, execFile } from 'child_process';
import { AsyncLocalStorage } from 'async_hooks';
import fs from 'fs';
import path from 'path';
import type { UiProfile, UiRenderingMode, UiCapability, MacroStep } from './src/types/browser.ts';
import { computePngPixelDiff, renderZoomGridPngDataUrl } from './pngPixelTools.ts';

export interface RealTabInfo {
  id: string;
  title: string;
  url: string;
  isLoading: boolean;
}

export interface FocusedElementInfo {
  tagName: string;
  type?: string;
  role?: string;
  ariaExpanded?: string;
  hasPopup?: string;
  placeholder?: string;
  name?: string;
  value?: string;
  isInput: boolean;
}

export interface ProxyTunnelConfig {
  enabled: boolean;
  server: string;
  username?: string;
  password?: string;
}

export interface ScrollablePaneInfo {
  label: string;
  x: number;
  y: number;
  width: number;
  height: number;
  scrollY: number;
  maxScrollY: number;
  percent: number;
  canScrollUp: boolean;
  canScrollDown: boolean;
  inModal: boolean;
  inIframe: boolean;
}

export interface RealBrowserState {
  activeTabId: string;
  tabs: RealTabInfo[];
  url: string;
  title: string;
  screenshotBase64: string;
  cleanedHtml?: string;
  accessibilityTree: string;
  pageText?: string;
  pageTextMeta?: {
    totalChars: number;
    aboveChars: number;
    inViewportChars: number;
    belowViewportChars: number;
    remainingBelowChars: number;
    source: 'modal' | 'page' | 'iframe';
  };
  scrollProgress?: {
    scrollY: number;
    maxScrollY: number;
    viewportHeight: number;
    percent: number;
    atBottom: boolean;
    scrollableTarget?: 'page' | 'inner_pane' | 'none';
    canScrollUp?: boolean;
    canScrollDown?: boolean;
  };
  scrollablePanes?: ScrollablePaneInfo[];
  lastScrollResult?: {
    moved: boolean;
    deltaY: number;
    targetType: 'page' | 'inner_pane' | 'iframe' | 'wheel' | 'none';
    targetLabel?: string;
    x?: number;
    y?: number;
    error?: string;
  };
  offscreenElements?: {
    aboveCount: number;
    belowCount: number;
    aboveSamples?: string[];
    belowSamples?: string[];
  };
  hasCanvas?: boolean;
  hasWorkspaceCanvas?: boolean;
  uiProfile?: UiProfile;
  elementLinks?: Record<string, string>;
  elementCount: number;
  rawHtmlLength?: number;
  cleanedHtmlLength?: number;
  focusedElement?: FocusedElementInfo | null;
  lastNavigationHttpStatus?: number;
}

interface AxTargetEntry {
  frame?: any;
  refKey?: string;
  backendDOMNodeId?: number;
  role: string;
  name: string;
  value?: string;
  url?: string;
  frameOffX?: number;
  frameOffY?: number;
  fallbackPoint?: { x: number; y: number };
}

class ChromiumManager {
  private context: BrowserContext | null = null;
  private pages: Map<string, Page> = new Map();
  private activePageId: string = 'tab-1';
  private isInitializing: boolean = false;
  private initPromise: Promise<void> | null = null;
  private tabCounter: number = 0;
  // Link map: maps indexed refs like #L1, #L2 to real target URLs
  private linkMap: Map<string, string> = new Map();
  // Session-wide observed http/https URLs (from real page links, redirects, and visited pages)
  private observedUrls: Set<string> = new Set();
  private lastNavStatusByPage: WeakMap<Page, { url: string; status: number }> = new WeakMap();
  // Native CDP AX element map: maps el-1, el-2 -> backendDOMNodeId
  private axTargetMap: Map<string, AxTargetEntry> = new Map();
  private cdpSessions: WeakMap<Page, any> = new WeakMap();
  private pageTitleCache: WeakMap<Page, { url: string; title: string }> = new WeakMap();
  // Serialize browser state/action operations so axTargetMap is never corrupted by overlapping requests
  private opQueue: Promise<void> = Promise.resolve();
  private lastStateSnapshot: {
    state: RealBrowserState;
    capturedAt: number;
    page: Page;
    url: string;
    scrollY: number;
    domSig: string;
    majorEpoch: number;
    elCount: number;
    focusSig: string;
    tabCount: number;
    activeTabId: string;
  } | null = null;
  private lastPreviewShotAt: number = 0;
  private proxyConfig: ProxyTunnelConfig = {
    enabled: false,
    server: '',
    username: '',
    password: '',
  };
  private activeTimezoneId: string = '';
  private resolvedTimezoneCache: Map<string, string> = new Map();
  private cachedChromeMajorVersion: string = '';
  private stealthAppliedPages: WeakSet<Page> = new WeakSet();
  private pageInFlightRequests: WeakMap<Page, Map<any, number>> = new WeakMap();
  private readonly userDataDir: string = path.resolve(process.cwd(), '.chrome-profile');
  private static patchrightGuardInstalled = false;
  private static frameContextRetryAls = new AsyncLocalStorage<{ frame: any; world: string; attempt: number }>();

  private installPatchrightFrameContextGuard(page: Page): void {
    if (ChromiumManager.patchrightGuardInstalled) return;
    try {
      const mainFrameApi: any = page.mainFrame();
      const implFrame: any = mainFrameApi?._connection?.toImpl?.(mainFrameApi);
      const frameProto = implFrame ? Object.getPrototypeOf(implFrame) : null;
      if (!frameProto || typeof frameProto._context !== 'function') return;
      if ((frameProto._context as any).__antiLoopGuarded) {
        ChromiumManager.patchrightGuardInstalled = true;
        return;
      }

      const origContext: (this: any, world: string) => Promise<any> = frameProto._context;
      const als = ChromiumManager.frameContextRetryAls;

      const guardedContext = async function (this: any, world: string): Promise<any> {
        const store = als.getStore();
        const attempt = store && store.frame === this && store.world === world ? store.attempt + 1 : 1;

        if (attempt > 1) {
          if (typeof this._isDetached === 'function' && this._isDetached()) {
            throw new Error('Frame was detached');
          }
          if (
            this._page?.isClosedOrClosingOrCrashed?.() ||
            this._page?.browserContext?.isClosingOrClosed?.() ||
            this._page?.browserContext?._browser?._startedClosing
          ) {
            throw new Error('Frame target closed');
          }
          if (attempt > 6) {
            throw new Error(`Frame execution context unavailable (${world}) after ${attempt - 1} retries`);
          }
          // Yield to the macrotask queue so tight retries never starve Node's HTTP server
          await new Promise((resolve) => setTimeout(resolve, Math.min(40, (attempt - 1) * 10)));
          if (typeof this._isDetached === 'function' && this._isDetached()) {
            throw new Error('Frame was detached');
          }
        }

        return als.run({ frame: this, world, attempt }, () => origContext.call(this, world));
      };

      (guardedContext as any).__antiLoopGuarded = true;
      frameProto._context = guardedContext;
      ChromiumManager.patchrightGuardInstalled = true;
      console.log('[Patchright Engine] Installed Frame._context anti-recursion guard.');
    } catch (err: any) {
      console.warn('[Patchright Engine] Could not install Frame._context guard:', err?.message || err);
    }
  }

  private screencastSubscribers: Set<(frameBuffer: Buffer) => void> = new Set();
  private metaSubscribers: Set<
    (meta: { url: string; title: string; activeTabId: string; tabs: RealTabInfo[] }) => void
  > = new Set();
  private screencastPage: Page | null = null;
  private screencastCdp: any = null;
  private screencastListenerAttached: WeakSet<any> = new WeakSet();
  private screencastSyncQueue: Promise<void> = Promise.resolve();
  private lastScreencastBuffer: Buffer | null = null;
  private metaBroadcastTimer: NodeJS.Timeout | null = null;
  private manualPendingEvents: Array<{
    type: string;
    x?: number;
    y?: number;
    button?: 'left' | 'right' | 'middle';
    deltaX?: number;
    deltaY?: number;
    text?: string;
    key?: string;
    clickCount?: number;
  }> = [];
  private manualFlushPromise: Promise<void> | null = null;
  private manualButtonsMask = 0;

  public subscribeScreencast(
    onFrame: (frameBuffer: Buffer) => void,
    onMeta?: (meta: { url: string; title: string; activeTabId: string; tabs: RealTabInfo[] }) => void
  ): () => void {
    this.screencastSubscribers.add(onFrame);
    if (onMeta) {
      this.metaSubscribers.add(onMeta);
    }

    if (this.lastScreencastBuffer) {
      try {
        onFrame(this.lastScreencastBuffer);
      } catch {}
    } else if (this.context && !this.isInitializing) {
      void this.captureScreenshotPreview()
        .then((preview) => {
          if (!preview?.screenshotBase64 || !this.screencastSubscribers.has(onFrame)) return;
          const idx = preview.screenshotBase64.indexOf(',');
          const b64 = idx >= 0 ? preview.screenshotBase64.slice(idx + 1) : preview.screenshotBase64;
          const buf = Buffer.from(b64, 'base64');
          this.lastScreencastBuffer = buf;
          onFrame(buf);
        })
        .catch(() => {});
    }

    void this.syncScreencastTarget();
    void this.broadcastMetaNow();

    return () => {
      this.screencastSubscribers.delete(onFrame);
      if (onMeta) {
        this.metaSubscribers.delete(onMeta);
      }
      if (this.screencastSubscribers.size === 0) {
        void this.syncScreencastTarget();
      }
    };
  }

  private scheduleBroadcastMeta(): void {
    if (this.metaSubscribers.size === 0) return;
    if (this.metaBroadcastTimer) return;
    this.metaBroadcastTimer = setTimeout(() => {
      this.metaBroadcastTimer = null;
      void this.broadcastMetaNow();
    }, 90);
  }

  private async broadcastMetaNow(): Promise<void> {
    if (this.metaSubscribers.size === 0 || !this.context || this.isInitializing) return;
    try {
      const page = this.pages.get(this.activePageId);
      if (!page || page.isClosed()) return;
      const tabs = await this.getTabs();
      const activeEntry = tabs.find((t) => t.id === this.activePageId);
      const url = page.url() || activeEntry?.url || '';
      const title = activeEntry?.title || '';
      const payload = {
        url,
        title,
        activeTabId: this.activePageId,
        tabs,
      };
      for (const cb of this.metaSubscribers) {
        try {
          cb(payload);
        } catch {}
      }
    } catch {}
  }

  private async emitScreencastSnapshot(page: Page): Promise<void> {
    if (this.screencastSubscribers.size === 0 || !this.context || page.isClosed()) return;
    if (this.pages.get(this.activePageId) !== page) return;
    try {
      const cdp = await this.getCDPSession(page).catch(() => null);
      let buf: Buffer | null = null;
      if (cdp) {
        const res = await Promise.race([
          cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 54 }).catch(() => null),
          new Promise<null>((r) => setTimeout(() => r(null), 900)),
        ]);
        if (res?.data) {
          buf = Buffer.from(res.data, 'base64');
        }
      }
      if (!buf) {
        const b64 = await this.capturePageJpegBase64(page).catch(() => '');
        if (b64) {
          const idx = b64.indexOf(',');
          buf = Buffer.from(idx >= 0 ? b64.slice(idx + 1) : b64, 'base64');
        }
      }
      if (!buf || page.isClosed() || this.pages.get(this.activePageId) !== page) return;
      this.lastScreencastBuffer = buf;
      this.lastPreviewShotAt = Date.now();
      for (const cb of this.screencastSubscribers) {
        try {
          cb(buf);
        } catch {}
      }
    } catch {}
  }

  private syncScreencastTarget(): Promise<void> {
    const task = this.screencastSyncQueue.then(async () => {
      if (this.screencastSubscribers.size === 0 || !this.context) {
        if (this.screencastCdp) {
          await this.screencastCdp.send('Page.stopScreencast').catch(() => {});
          this.screencastCdp = null;
          this.screencastPage = null;
        }
        return;
      }

      if (this.isInitializing) return;
      const page = this.pages.get(this.activePageId);
      if (!page || page.isClosed()) return;

      const pageChanged = this.screencastPage !== page;
      if (pageChanged) {
        this.lastScreencastBuffer = null;
      }

      let cdp: any = null;
      try {
        cdp = await this.getCDPSession(page);
      } catch {
        return;
      }

      if (this.screencastCdp === cdp && this.screencastPage === page) {
        return;
      }

      if (this.screencastCdp && this.screencastCdp !== cdp) {
        await this.screencastCdp.send('Page.stopScreencast').catch(() => {});
      }

      if (!this.screencastListenerAttached.has(cdp)) {
        this.screencastListenerAttached.add(cdp);
        cdp.on('Page.screencastFrame', (evt: any) => {
          if (evt?.sessionId) {
            cdp.send('Page.screencastFrameAck', { sessionId: evt.sessionId }).catch(() => {});
          }
          if (this.screencastCdp !== cdp || this.screencastSubscribers.size === 0) return;
          if (!evt?.data) return;
          const buf = Buffer.from(evt.data, 'base64');
          this.lastScreencastBuffer = buf;
          this.lastPreviewShotAt = Date.now();
          for (const cb of this.screencastSubscribers) {
            try {
              cb(buf);
            } catch {}
          }
        });
      }

      this.screencastPage = page;
      this.screencastCdp = cdp;
      const switchedAt = Date.now();
      try {
        await cdp.send('Page.startScreencast', {
          format: 'jpeg',
          quality: 54,
          maxWidth: 1120,
          maxHeight: 700,
          everyNthFrame: 1,
        });
      } catch {
        // Retry once with fresh CDP session if target detached/reset
        try {
          const freshCdp = await this.getCDPSession(page, true);
          if (!this.screencastListenerAttached.has(freshCdp)) {
            this.screencastListenerAttached.add(freshCdp);
            freshCdp.on('Page.screencastFrame', (evt: any) => {
              if (evt?.sessionId) {
                freshCdp.send('Page.screencastFrameAck', { sessionId: evt.sessionId }).catch(() => {});
              }
              if (this.screencastCdp !== freshCdp || this.screencastSubscribers.size === 0) return;
              if (!evt?.data) return;
              const buf = Buffer.from(evt.data, 'base64');
              this.lastScreencastBuffer = buf;
              this.lastPreviewShotAt = Date.now();
              for (const cb of this.screencastSubscribers) {
                try {
                  cb(buf);
                } catch {}
              }
            });
          }
          this.screencastCdp = freshCdp;
          await freshCdp.send('Page.startScreencast', {
            format: 'jpeg',
            quality: 54,
            maxWidth: 1120,
            maxHeight: 700,
            everyNthFrame: 1,
          });
        } catch {}
      }

      // If switching to an idle/static page that didn't immediately emit a screencast frame, push 1 snapshot
      if (pageChanged) {
        setTimeout(() => {
          if (this.screencastPage === page && this.lastPreviewShotAt < switchedAt) {
            void this.emitScreencastSnapshot(page);
          }
        }, 120);
      }
    });
    this.screencastSyncQueue = task.catch(() => {});
    return this.screencastSyncQueue;
  }

  private enqueueManualEvent(ev: {
    type: string;
    x?: number;
    y?: number;
    button?: 'left' | 'right' | 'middle';
    deltaX?: number;
    deltaY?: number;
    text?: string;
    key?: string;
    clickCount?: number;
  }): void {
    const last = this.manualPendingEvents[this.manualPendingEvents.length - 1];
    if (ev.type === 'mouse_move' && last?.type === 'mouse_move') {
      last.x = ev.x;
      last.y = ev.y;
      return;
    }
    if (ev.type === 'wheel' && last?.type === 'wheel') {
      last.x = typeof ev.x === 'number' ? ev.x : last.x;
      last.y = typeof ev.y === 'number' ? ev.y : last.y;
      last.deltaX = (last.deltaX || 0) + (typeof ev.deltaX === 'number' ? ev.deltaX : 0);
      last.deltaY = (last.deltaY || 0) + (typeof ev.deltaY === 'number' ? ev.deltaY : 0);
      return;
    }
    if (ev.type === 'insert_text' && last?.type === 'insert_text') {
      last.text = `${last.text || ''}${ev.text || ''}`;
      return;
    }
    this.manualPendingEvents.push({ ...ev });
  }

  private async executeSingleManualEvent(ev: {
    type: string;
    x?: number;
    y?: number;
    button?: 'left' | 'right' | 'middle';
    deltaX?: number;
    deltaY?: number;
    text?: string;
    key?: string;
    clickCount?: number;
  }): Promise<void> {
    if (!this.context) await this.init();
    const page = this.pages.get(this.activePageId) || (await this.getActivePage());
    if (!page || page.isClosed()) return;

    const vp = page.viewportSize() || { width: 1280, height: 800 };
    const clampX = (raw?: number) =>
      Math.max(0, Math.min(vp.width - 1, Math.round(typeof raw === 'number' && Number.isFinite(raw) ? raw : vp.width / 2)));
    const clampY = (raw?: number) =>
      Math.max(0, Math.min(vp.height - 1, Math.round(typeof raw === 'number' && Number.isFinite(raw) ? raw : vp.height / 2)));
    const btn: 'left' | 'right' | 'middle' =
      ev.button === 'right' || ev.button === 'middle' ? ev.button : 'left';
    const btnBit = btn === 'left' ? 1 : btn === 'right' ? 2 : 4;
    const clickCount = Math.max(1, Math.min(3, Math.round(Number(ev.clickCount) || 1)));

    let cdp: any = null;
    try {
      cdp = await this.getCDPSession(page);
    } catch {}

    switch (ev.type) {
      case 'mouse_move': {
        const x = clampX(ev.x);
        const y = clampY(ev.y);
        const activeButton =
          this.manualButtonsMask & 1
            ? 'left'
            : this.manualButtonsMask & 2
            ? 'right'
            : this.manualButtonsMask & 4
            ? 'middle'
            : 'none';
        if (cdp) {
          await cdp
            .send('Input.dispatchMouseEvent', {
              type: 'mouseMoved',
              x,
              y,
              button: activeButton,
              buttons: this.manualButtonsMask,
            })
            .catch(() => page.mouse.move(x, y));
        } else {
          await page.mouse.move(x, y).catch(() => {});
        }
        break;
      }
      case 'mouse_down': {
        const x = clampX(ev.x);
        const y = clampY(ev.y);
        this.manualButtonsMask |= btnBit;
        if (cdp) {
          await cdp
            .send('Input.dispatchMouseEvent', {
              type: 'mousePressed',
              x,
              y,
              button: btn,
              buttons: this.manualButtonsMask,
              clickCount,
            })
            .catch(async () => {
              await page.mouse.move(x, y).catch(() => {});
              await page.mouse.down({ button: btn, clickCount }).catch(() => {});
            });
        } else {
          await page.mouse.move(x, y).catch(() => {});
          await page.mouse.down({ button: btn, clickCount }).catch(() => {});
        }
        break;
      }
      case 'mouse_up': {
        const x = clampX(ev.x);
        const y = clampY(ev.y);
        this.manualButtonsMask &= ~btnBit;
        if (cdp) {
          await cdp
            .send('Input.dispatchMouseEvent', {
              type: 'mouseReleased',
              x,
              y,
              button: btn,
              buttons: this.manualButtonsMask,
              clickCount,
            })
            .catch(async () => {
              await page.mouse.move(x, y).catch(() => {});
              await page.mouse.up({ button: btn, clickCount }).catch(() => {});
            });
        } else {
          await page.mouse.move(x, y).catch(() => {});
          await page.mouse.up({ button: btn, clickCount }).catch(() => {});
        }
        this.invalidateStateCache();
        break;
      }
      case 'click': {
        const x = clampX(ev.x);
        const y = clampY(ev.y);
        if (cdp) {
          await cdp
            .send('Input.dispatchMouseEvent', {
              type: 'mousePressed',
              x,
              y,
              button: btn,
              buttons: btnBit,
              clickCount,
            })
            .catch(() => {});
          await cdp
            .send('Input.dispatchMouseEvent', {
              type: 'mouseReleased',
              x,
              y,
              button: btn,
              buttons: 0,
              clickCount,
            })
            .catch(() => {});
        } else {
          await page.mouse.click(x, y, { button: btn, clickCount }).catch(() => {});
        }
        this.invalidateStateCache();
        break;
      }
      case 'dblclick': {
        const x = clampX(ev.x);
        const y = clampY(ev.y);
        if (cdp) {
          for (let i = 1; i <= 2; i++) {
            await cdp
              .send('Input.dispatchMouseEvent', {
                type: 'mousePressed',
                x,
                y,
                button: 'left',
                buttons: 1,
                clickCount: i,
              })
              .catch(() => {});
            await cdp
              .send('Input.dispatchMouseEvent', {
                type: 'mouseReleased',
                x,
                y,
                button: 'left',
                buttons: 0,
                clickCount: i,
              })
              .catch(() => {});
          }
        } else {
          await page.mouse.dblclick(x, y).catch(() => {});
        }
        this.invalidateStateCache();
        break;
      }
      case 'wheel': {
        const x = clampX(ev.x);
        const y = clampY(ev.y);
        const dx =
          typeof ev.deltaX === 'number' && Number.isFinite(ev.deltaX)
            ? Math.max(-2400, Math.min(2400, Math.round(ev.deltaX)))
            : 0;
        const dy =
          typeof ev.deltaY === 'number' && Number.isFinite(ev.deltaY)
            ? Math.max(-2400, Math.min(2400, Math.round(ev.deltaY)))
            : 0;
        if (dx === 0 && dy === 0) break;

        let sentViaCdp = false;
        if (cdp) {
          try {
            await cdp.send('Input.dispatchMouseEvent', {
              type: 'mouseWheel',
              x,
              y,
              deltaX: dx,
              deltaY: dy,
              modifiers: 0,
            });
            sentViaCdp = true;
          } catch {
            try {
              const freshCdp = await this.getCDPSession(page, true);
              await freshCdp.send('Input.dispatchMouseEvent', {
                type: 'mouseWheel',
                x,
                y,
                deltaX: dx,
                deltaY: dy,
                modifiers: 0,
              });
              sentViaCdp = true;
            } catch {}
          }
        }
        if (!sentViaCdp) {
          await page.mouse.move(x, y).catch(() => {});
          await page.mouse.wheel(dx, dy).catch(() => {});
        }
        this.invalidateStateCache();
        break;
      }
      case 'insert_text': {
        const txt = typeof ev.text === 'string' ? ev.text : '';
        if (txt) {
          if (cdp) {
            await cdp.send('Input.insertText', { text: txt }).catch(() => page.keyboard.insertText(txt));
          } else {
            await page.keyboard.insertText(txt).catch(() => {});
          }
          this.invalidateStateCache();
        }
        break;
      }
      case 'key_press': {
        const k = typeof ev.key === 'string' ? ev.key.trim() : '';
        if (k) {
          await page.keyboard.press(k).catch(() => {});
          this.invalidateStateCache();
        }
        break;
      }
      case 'clear_input': {
        await page.keyboard.press('Control+a').catch(() => {});
        await page.keyboard.press('Backspace').catch(() => {});
        this.invalidateStateCache();
        break;
      }
    }
  }

  // Zero-overhead manual user interaction path: coalesced & dispatched directly via CDP without AX/state extraction
  public dispatchManualInput(input: {
    type: string;
    x?: number;
    y?: number;
    button?: 'left' | 'right' | 'middle';
    deltaX?: number;
    deltaY?: number;
    text?: string;
    key?: string;
    clickCount?: number;
    events?: Array<Record<string, any>>;
  }): Promise<void> {
    if (input.type === 'batch' && Array.isArray(input.events)) {
      for (const item of input.events) {
        if (item && typeof item.type === 'string') {
          this.enqueueManualEvent(item as any);
        }
      }
    } else if (typeof input.type === 'string') {
      this.enqueueManualEvent(input);
    }

    if (!this.manualFlushPromise) {
      this.manualFlushPromise = (async () => {
        try {
          while (this.manualPendingEvents.length > 0) {
            const next = this.manualPendingEvents.shift();
            if (!next) continue;
            await this.executeSingleManualEvent(next).catch(() => {});
          }
        } finally {
          this.manualFlushPromise = null;
          if (this.manualPendingEvents.length > 0) {
            void this.dispatchManualInput({ type: 'noop' });
          }
        }
      })();
    }

    return this.manualFlushPromise;
  }

  private getStealthProfile(): {
    majorVersion: string;
    fullVersion: string;
    notABrandVersion: string;
    userAgent: string;
    navigatorPlatform: string;
    chPlatform: string;
    chPlatformVersion: string;
    webglVendor: string;
    webglRenderer: string;
  } {
    // Pin a real, widely deployed Chrome stable release instead of exposing Chromium canary/test versions (e.g. 153)
    const majorVersion = '136';
    const fullVersion = '136.0.7103.114';
    const notABrandVersion = '99';

    if (process.platform === 'darwin') {
      return {
        majorVersion,
        fullVersion,
        notABrandVersion,
        userAgent: `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${majorVersion}.0.0.0 Safari/537.36`,
        navigatorPlatform: 'MacIntel',
        chPlatform: 'macOS',
        chPlatformVersion: '14.6.1',
        webglVendor: 'Google Inc. (Apple)',
        webglRenderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M2, Unspecified Version)',
      };
    }

    if (process.platform === 'win32') {
      return {
        majorVersion,
        fullVersion,
        notABrandVersion,
        userAgent: `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${majorVersion}.0.0.0 Safari/537.36`,
        navigatorPlatform: 'Win32',
        chPlatform: 'Windows',
        chPlatformVersion: '15.0.0',
        webglVendor: 'Google Inc. (NVIDIA)',
        webglRenderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)',
      };
    }

    // Linux container: stay consistent across window, iframe, HTTP Client Hints, and Web Workers
    return {
      majorVersion,
      fullVersion,
      notABrandVersion,
      userAgent: `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${majorVersion}.0.0.0 Safari/537.36`,
      navigatorPlatform: 'Linux x86_64',
      chPlatform: 'Linux',
      chPlatformVersion: '6.8.0',
      webglVendor: 'Google Inc. (Intel)',
      webglRenderer: 'ANGLE (Intel, Mesa Intel(R) UHD Graphics 630 (CFL GT2), OpenGL 4.6)',
    };
  }

  private buildStealthInitScript(): string {
    const profile = this.getStealthProfile();
    const cfg = JSON.stringify({
      webglVendor: profile.webglVendor,
      webglRenderer: profile.webglRenderer,
      screenWidth: 1920,
      screenHeight: 1080,
      availWidth: 1920,
      availHeight: 1032,
      outerWidth: 1296,
      outerHeight: 888,
      screenX: 64,
      screenY: 48,
    });

    return `(() => {
      if (typeof globalThis.__name !== "function") {
        globalThis.__name = function(t) { return t; };
      }
      if (globalThis.__stealthHardened) return;
      try {
        Object.defineProperty(globalThis, '__stealthHardened', { value: true, configurable: false, enumerable: false, writable: false });
      } catch (_) {}

      const cfg = ${cfg};
      const nativeNames = new WeakMap();
      const wrappedFns = new WeakSet();

      const markNative = (fn, name) => {
        try {
          nativeNames.set(fn, name);
          Object.defineProperty(fn, 'name', { value: name, configurable: true });
        } catch (_) {}
        return fn;
      };

      const origToString = Function.prototype.toString;
      if (!wrappedFns.has(origToString)) {
        const wrappedToString = function toString() {
          if (nativeNames.has(this)) {
            return 'function ' + nativeNames.get(this) + '() { [native code] }';
          }
          return origToString.call(this);
        };
        markNative(wrappedToString, 'toString');
        wrappedFns.add(wrappedToString);
        wrappedFns.add(origToString);
        try {
          Object.defineProperty(Function.prototype, 'toString', {
            value: wrappedToString,
            configurable: true,
            writable: true,
          });
        } catch (_) {}
      }

      const defineGetter = (target, prop, value, getterName) => {
        if (!target) return;
        const gName = getterName || ('get ' + prop);
        const fn = markNative(function() { return value; }, gName);
        try {
          Object.defineProperty(target, prop, {
            get: fn,
            configurable: true,
            enumerable: true,
          });
        } catch (_) {}
      };

      // 1. Desktop monitor & window-frame geometry (leaves 1280x800 CSS viewport & click coordinates untouched)
      try {
        if (typeof Screen !== 'undefined' && Screen.prototype) {
          defineGetter(Screen.prototype, 'width', cfg.screenWidth);
          defineGetter(Screen.prototype, 'height', cfg.screenHeight);
          defineGetter(Screen.prototype, 'availWidth', cfg.availWidth);
          defineGetter(Screen.prototype, 'availHeight', cfg.availHeight);
          defineGetter(Screen.prototype, 'availLeft', 0);
          defineGetter(Screen.prototype, 'availTop', 0);
          defineGetter(Screen.prototype, 'colorDepth', 24);
          defineGetter(Screen.prototype, 'pixelDepth', 24);
        }
        defineGetter(window, 'outerWidth', cfg.outerWidth);
        defineGetter(window, 'outerHeight', cfg.outerHeight);
        defineGetter(window, 'screenX', cfg.screenX);
        defineGetter(window, 'screenY', cfg.screenY);
        defineGetter(window, 'screenLeft', cfg.screenX);
        defineGetter(window, 'screenTop', cfg.screenY);
      } catch (_) {}

      // 2. Replace SwiftShader software WebGL signature with realistic hardware ANGLE string
      const patchWebGL = (Ctor) => {
        if (!Ctor || !Ctor.prototype || typeof Ctor.prototype.getParameter !== 'function') return;
        const origGetParam = Ctor.prototype.getParameter;
        if (wrappedFns.has(origGetParam)) return;
        const patched = markNative(function getParameter(pname) {
          if (pname === 0x9245) return cfg.webglVendor;
          if (pname === 0x9246) return cfg.webglRenderer;
          return origGetParam.apply(this, arguments);
        }, 'getParameter');
        wrappedFns.add(patched);
        wrappedFns.add(origGetParam);
        try {
          Object.defineProperty(Ctor.prototype, 'getParameter', {
            value: patched,
            configurable: true,
            writable: true,
          });
        } catch (_) {}
      };
      try {
        if (typeof WebGLRenderingContext !== 'undefined') patchWebGL(WebGLRenderingContext);
        if (typeof WebGL2RenderingContext !== 'undefined') patchWebGL(WebGL2RenderingContext);
      } catch (_) {}

      // 3. Fix headless network rtt === 0
      try {
        if (navigator.connection && navigator.connection.rtt === 0) {
          const netProto = Object.getPrototypeOf(navigator.connection);
          defineGetter(netProto, 'rtt', 50);
          defineGetter(netProto, 'downlink', 10);
          defineGetter(netProto, 'effectiveType', '4g');
          defineGetter(netProto, 'saveData', false);
        }
      } catch (_) {}

      // 4. Non-empty unpermissioned mediaDevices fallback (real desktop Chrome exposes default devices before permission)
      try {
        if (typeof MediaDevices !== 'undefined' && MediaDevices.prototype && typeof MediaDevices.prototype.enumerateDevices === 'function') {
          const origEnum = MediaDevices.prototype.enumerateDevices;
          if (!wrappedFns.has(origEnum)) {
            const fallbackDevices = [
              { deviceId: '', kind: 'audioinput', label: '', groupId: 'default' },
              { deviceId: '', kind: 'videoinput', label: '', groupId: 'default' },
              { deviceId: '', kind: 'audiooutput', label: '', groupId: 'default' },
            ];
            const wrappedEnum = markNative(function enumerateDevices() {
              return origEnum.apply(this, arguments).then((list) => {
                if (Array.isArray(list) && list.length > 0) return list;
                return fallbackDevices.map((d) => Object.assign({}, d, { toJSON: function() { return d; } }));
              });
            }, 'enumerateDevices');
            wrappedFns.add(wrappedEnum);
            wrappedFns.add(origEnum);
            Object.defineProperty(MediaDevices.prototype, 'enumerateDevices', {
              value: wrappedEnum,
              configurable: true,
              writable: true,
            });
          }
        }
      } catch (_) {}

      // 5. Non-empty speechSynthesis voices fallback
      try {
        if (typeof SpeechSynthesis !== 'undefined' && SpeechSynthesis.prototype && typeof SpeechSynthesis.prototype.getVoices === 'function') {
          const origVoices = SpeechSynthesis.prototype.getVoices;
          if (!wrappedFns.has(origVoices)) {
            const cachedVoices = [
              Object.freeze({ voiceURI: 'Google US English', name: 'Google US English', lang: 'en-US', localService: false, default: true }),
              Object.freeze({ voiceURI: 'Google UK English Female', name: 'Google UK English Female', lang: 'en-GB', localService: false, default: false }),
              Object.freeze({ voiceURI: 'Google UK English Male', name: 'Google UK English Male', lang: 'en-GB', localService: false, default: false }),
            ];
            const wrappedVoices = markNative(function getVoices() {
              const real = origVoices.apply(this, arguments);
              return Array.isArray(real) && real.length > 0 ? real : cachedVoices.slice();
            }, 'getVoices');
            wrappedFns.add(wrappedVoices);
            wrappedFns.add(origVoices);
            Object.defineProperty(SpeechSynthesis.prototype, 'getVoices', {
              value: wrappedVoices,
              configurable: true,
              writable: true,
            });
          }
        }
      } catch (_) {}

      // 6. Lightweight window.chrome.app parity if missing
      try {
        if (window.chrome && !window.chrome.app) {
          Object.defineProperty(window.chrome, 'app', {
            value: {
              isInstalled: false,
              InstallState: { DISABLED: 'disabled', INSTALLED: 'installed', NOT_INSTALLED: 'not_installed' },
              RunningState: { CANNOT_RUN: 'cannot_run', READY_TO_RUN: 'ready_to_run', RUNNING: 'running' },
              getDetails: markNative(function getDetails() { return null; }, 'getDetails'),
              getIsInstalled: markNative(function getIsInstalled() { return false; }, 'getIsInstalled'),
              runningState: markNative(function runningState() { return 'cannot_run'; }, 'runningState'),
            },
            configurable: true,
            enumerable: true,
            writable: true,
          });
        }
      } catch (_) {}
    })();`;
  }

  private async applyStealthCdpToSession(cdp: any): Promise<void> {
    const profile = this.getStealthProfile();
    await cdp
      .send('Emulation.setUserAgentOverride', {
        userAgent: profile.userAgent,
        acceptLanguage: 'en-US,en',
        platform: profile.navigatorPlatform,
        userAgentMetadata: {
          brands: [
            { brand: 'Chromium', version: profile.majorVersion },
            { brand: 'Google Chrome', version: profile.majorVersion },
            { brand: 'Not.A/Brand', version: profile.notABrandVersion },
          ],
          fullVersionList: [
            { brand: 'Chromium', version: profile.fullVersion },
            { brand: 'Google Chrome', version: profile.fullVersion },
            { brand: 'Not.A/Brand', version: `${profile.notABrandVersion}.0.0.0` },
          ],
          fullVersion: profile.fullVersion,
          platform: profile.chPlatform,
          platformVersion: profile.chPlatformVersion,
          architecture: 'x86',
          model: '',
          mobile: false,
          bitness: '64',
          wow64: false,
        },
      })
      .catch(() => {});
  }

  private async ensurePageStealth(page: Page): Promise<void> {
    if (!page || page.isClosed() || this.stealthAppliedPages.has(page)) return;
    this.stealthAppliedPages.add(page);
    try {
      await this.getCDPSession(page);
    } catch {
      this.stealthAppliedPages.delete(page);
    }
  }

  private invalidateStateCache(): void {
    this.lastStateSnapshot = null;
  }

  private enqueueBrowserOp<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.opQueue.then(fn, fn);
    this.opQueue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private chromiumInstallPromise: Promise<void> | null = null;

  private ensureChromiumInstalled(): Promise<void> {
    try {
      const exePath = (chromium.executablePath as any)({ channel: 'chromium' });
      if (exePath && fs.existsSync(exePath)) {
        return Promise.resolve();
      }
    } catch {}

    if (this.chromiumInstallPromise) {
      return this.chromiumInstallPromise;
    }

    console.warn('[Patchright Engine] Missing browser executable detected! Auto-downloading Patchright Chromium asynchronously...');
    this.chromiumInstallPromise = new Promise<void>((resolve, reject) => {
      const localCli = path.resolve(process.cwd(), 'node_modules', 'patchright', 'cli.js');
      const useLocalCli = fs.existsSync(localCli);
      const cmd = useLocalCli ? process.execPath : 'npx';
      const args = useLocalCli ? [localCli, 'install', 'chromium'] : ['--no-install', 'patchright', 'install', 'chromium'];

      const child = spawn(cmd, args, {
        stdio: 'inherit',
        shell: !useLocalCli && process.platform === 'win32',
      });
      child.on('error', reject);
      child.on('close', (code) => {
        if (code === 0) {
          resolve();
        } else {
          reject(new Error(`patchright install chromium exited with code ${code}`));
        }
      });
    }).finally(() => {
      this.chromiumInstallPromise = null;
    });

    return this.chromiumInstallPromise;
  }

  private async resolveChromeMajorVersion(): Promise<string> {
    if (this.cachedChromeMajorVersion) return this.cachedChromeMajorVersion;

    const readVersionFromBinary = (): Promise<string> =>
      new Promise((resolve) => {
        try {
          const exePath = (chromium.executablePath as any)({ channel: 'chromium' });
          if (!exePath || !fs.existsSync(exePath)) {
            resolve('');
            return;
          }
          execFile(exePath, ['--version'], { encoding: 'utf8', timeout: 5000 }, (err, stdout) => {
            if (err) {
              resolve('');
              return;
            }
            const m = String(stdout || '').match(/(\d+)\.\d+\.\d+\.\d+/);
            resolve(m ? m[1] : '');
          });
        } catch {
          resolve('');
        }
      });

    let ver = await readVersionFromBinary();
    if (!ver) {
      try {
        await this.ensureChromiumInstalled();
        ver = await readVersionFromBinary();
      } catch (err: any) {
        console.warn('[Patchright Engine] Async Chromium install notice:', err?.message || err);
      }
    }
    if (ver) {
      this.cachedChromeMajorVersion = ver;
      return ver;
    }
    return '136';
  }

  private cleanStaleProfileLocks(): void {
    try {
      fs.mkdirSync(this.userDataDir, { recursive: true });
      for (const lockName of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
        const lockPath = path.join(this.userDataDir, lockName);
        try {
          fs.rmSync(lockPath, { force: true });
        } catch {}
      }
    } catch {}
  }

  public async init(): Promise<void> {
    if (this.context) return;
    if (this.initPromise) {
      return this.initPromise;
    }

    this.isInitializing = true;
    this.initPromise = (async () => {
      try {
        console.log('[Patchright Engine] Launching persistent Patchright Chromium engine...');
        this.cleanStaleProfileLocks();

        const stealthProfile = this.getStealthProfile();
        const proxyKey = this.proxyConfig.enabled && this.proxyConfig.server.trim()
          ? this.proxyConfig.server.trim()
          : 'direct';

        const cachedTz = this.resolvedTimezoneCache.get(proxyKey);
        const [, fetchedTz] = await Promise.all([
          this.resolveChromeMajorVersion(),
          !cachedTz && proxyKey === 'direct'
            ? (async () => {
                try {
                  const geoRes = await fetch('http://ip-api.com/json?fields=status,timezone', {
                    signal: AbortSignal.timeout(600),
                  });
                  if (geoRes.ok) {
                    const geo: any = await geoRes.json();
                    const tz = typeof geo?.timezone === 'string' ? geo.timezone.trim() : '';
                    if (geo?.status === 'success' && tz) {
                      this.resolvedTimezoneCache.set('direct', tz);
                      return tz;
                    }
                  }
                } catch {}
                return '';
              })()
            : Promise.resolve(''),
        ]);

        const resolvedTimezone = cachedTz || fetchedTz;
        const fallbackTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
        this.activeTimezoneId = resolvedTimezone || fallbackTimezone;

      const persistentOptions: any = {
        channel: 'chromium',
        headless: true,
        args: [
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-dev-shm-usage',
          '--no-first-run',
          '--no-default-browser-check',
          '--disable-blink-features=AutomationControlled',
          '--window-size=1280,800',
          '--disable-infobars',
          '--lang=en-US,en',
        ],
        ignoreDefaultArgs: ['--enable-automation'],
        viewport: { width: 1280, height: 800 },
        userAgent: stealthProfile.userAgent,
        locale: 'en-US',
        timezoneId: this.activeTimezoneId,
        deviceScaleFactor: 1,
        hasTouch: false,
        isMobile: false,
      };

      if (this.proxyConfig.enabled && this.proxyConfig.server.trim()) {
        const cleanServer = this.proxyConfig.server.trim();
        try {
          if (cleanServer.includes('@')) {
            const parsed = new URL(cleanServer.includes('://') ? cleanServer : `http://${cleanServer}`);
            persistentOptions.proxy = {
              server: `${parsed.protocol}//${parsed.host}`,
              username: decodeURIComponent(parsed.username) || this.proxyConfig.username || undefined,
              password: decodeURIComponent(parsed.password) || this.proxyConfig.password || undefined,
            };
          } else {
            persistentOptions.proxy = {
              server: cleanServer.includes('://') ? cleanServer : `http://${cleanServer}`,
              username: this.proxyConfig.username?.trim() || undefined,
              password: this.proxyConfig.password?.trim() || undefined,
            };
          }
          console.log(`[Patchright Engine] Routing persistent browser traffic through Stealth Tunnel: ${persistentOptions.proxy.server}`);
        } catch (e: any) {
          console.warn('[Patchright Engine] Invalid proxy URL, falling back to direct:', e.message);
        }
      }

      try {
        this.context = (await chromium.launchPersistentContext(this.userDataDir, persistentOptions)) as unknown as BrowserContext;
      } catch (launchErr: any) {
        const errMsg = String(launchErr?.message || '');
        if (errMsg.includes("doesn't exist") || errMsg.includes('Executable') || errMsg.includes('chromium')) {
          await this.ensureChromiumInstalled();
          this.context = (await chromium.launchPersistentContext(this.userDataDir, persistentOptions)) as unknown as BrowserContext;
        } else {
          throw launchErr;
        }
      }

      console.log(`[Patchright Engine] Persistent context ready at ${this.userDataDir} (timezone: ${this.activeTimezoneId}, Chrome/${stealthProfile.majorVersion}).`);

      await this.context
        .grantPermissions(['clipboard-read', 'clipboard-write'])
        .catch(() => {});

      await this.context
        .addInitScript(this.buildStealthInitScript())
        .catch(() => {});

      // Targeted telemetry/ad-beacon filter (pattern-matched in Chromium so normal assets incur zero IPC)
      await this.context
        .route(
          /(?:^|\.)(?:google-analytics\.com|analytics\.google\.com|doubleclick\.net|googlesyndication\.com|adservice\.google\.|clarity\.ms|hotjar\.com|bat\.bing\.com|segment\.io|mixpanel\.com)(?:\/|$)/i,
          (route) => {
            const type = route.request().resourceType();
            if (type === 'document') {
              return route.continue().catch(() => {});
            }
            if (type === 'script') {
              return route.fulfill({ status: 200, contentType: 'application/javascript', body: '' }).catch(() => {});
            }
            return route.fulfill({ status: 204, body: '' }).catch(() => {});
          }
        )
        .catch(() => {});

      this.context.on('close', () => {
        this.context = null;
        this.pages.clear();
        this.activePageId = 'tab-1';
        this.tabCounter = 0;
        this.screencastPage = null;
        this.screencastCdp = null;
        this.lastScreencastBuffer = null;
      });

      // Automatically detect any popups or new tabs (e.g. window.open)
      this.context.on('page', (newPage: Page) => {
        const id = this.registerPage(newPage);
        this.activePageId = id;
        void this.syncScreencastTarget();
        this.scheduleBroadcastMeta();
      });

      const existingPages = this.context.pages().filter((p) => !p.isClosed());
      const initialPage = existingPages.length > 0 ? existingPages[0] : await this.context.newPage();
      this.installPatchrightFrameContextGuard(initialPage);
      for (const p of existingPages) {
        this.registerPage(p);
      }
      this.activePageId = this.registerPage(initialPage);
      await this.ensurePageStealth(initialPage);

      const initialUrl = initialPage.url();
      if (!initialUrl || initialUrl === 'about:blank') {
        await this.fastGotoAndReady(initialPage, 'https://www.google.com', 10000, 550).catch(() => {});
      }
        console.log(`[Chromium] Persistent Stealth Chromium active on ${this.activePageId}.`);
        void this.syncScreencastTarget();
        this.scheduleBroadcastMeta();
      } catch (err) {
        console.error('[Chromium] Failed to launch persistent Chromium:', err);
        throw err;
      } finally {
        this.isInitializing = false;
        this.initPromise = null;
      }
    })();

    return this.initPromise;
  }

  private registerPage(page: Page): string {
    this.installPatchrightFrameContextGuard(page);
    for (const [id, p] of this.pages.entries()) {
      if (p === page) return id;
    }
    const newId = `tab-${++this.tabCounter}`;
    this.pages.set(newId, page);
    this.setupPageListeners(page, newId);
    void this.ensurePageStealth(page);
    return newId;
  }

  private setupPageListeners(page: Page, id: string): void {
    if ((page as any).__listenersAttached) return;
    (page as any).__listenersAttached = true;

    const reqMap = new Map<any, number>();
    this.pageInFlightRequests.set(page, reqMap);

    page.on('request', (req: any) => {
      try {
        const rType = typeof req.resourceType === 'function' ? req.resourceType() : '';
        if (rType === 'document' || rType === 'xhr' || rType === 'fetch') {
          const now = Date.now();
          if (reqMap.size > 35) {
            for (const [k, ts] of reqMap.entries()) {
              if (now - ts > 6000) reqMap.delete(k);
            }
          }
          reqMap.set(req, now);
        }
      } catch {}
    });

    const clearReq = (req: any) => {
      reqMap.delete(req);
    };
    page.on('requestfinished', clearReq);
    page.on('requestfailed', clearReq);

    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame()) {
        this.pageTitleCache.delete(page);
        reqMap.clear();
        const fUrl = frame.url();
        if (fUrl) this.recordObservedUrl(fUrl);
        this.scheduleBroadcastMeta();
      }
    });

    page.on('load', () => {
      page
        .title()
        .then((t) => {
          if (t && !page.isClosed()) {
            this.pageTitleCache.set(page, { url: page.url(), title: t });
            this.scheduleBroadcastMeta();
          }
        })
        .catch(() => {});
    });

    page.on('close', () => {
      reqMap.clear();
      this.pages.delete(id);
      this.pageTitleCache.delete(page);
      if (this.activePageId === id) {
        const remaining = Array.from(this.pages.keys());
        this.activePageId = remaining[remaining.length - 1] || 'tab-1';
        void this.syncScreencastTarget();
      }
      this.scheduleBroadcastMeta();
    });

    page.on('crash', () => {
      reqMap.clear();
      console.warn(`[Chromium] Tab crashed: ${id}`);
      this.pages.delete(id);
      this.pageTitleCache.delete(page);
    });
  }

  // Synchronize internal page map with actual live context pages
  private async syncPages(): Promise<void> {
    if (!this.context) return;
    const contextPages = this.context.pages();

    // Remove any pages that are closed or no longer exist in context
    for (const [id, p] of Array.from(this.pages.entries())) {
      if (p.isClosed() || !contextPages.includes(p)) {
        this.pages.delete(id);
      }
    }

    // Register any context page that wasn't tracked yet
    for (const cp of contextPages) {
      if (!cp.isClosed()) {
        this.registerPage(cp);
      }
    }

    if (!this.pages.has(this.activePageId) || this.pages.get(this.activePageId)?.isClosed()) {
      const remaining = Array.from(this.pages.keys());
      if (remaining.length > 0) {
        this.activePageId = remaining[remaining.length - 1];
      }
    }
  }

  public async getActivePage(): Promise<Page> {
    await this.init();
    await this.syncPages();

    let page = this.pages.get(this.activePageId);
    if (!page || page.isClosed()) {
      const remaining = Array.from(this.pages.entries()).filter(([_, p]) => !p.isClosed());
      if (remaining.length > 0) {
        this.activePageId = remaining[remaining.length - 1][0];
        page = remaining[remaining.length - 1][1];
      }
    }

    // Only create a new page if NO pages exist at all in context
    if ((!page || page.isClosed()) && this.pages.size === 0) {
      if (!this.context) throw new Error('Context not initialized');
      page = await this.context.newPage();
      this.activePageId = this.registerPage(page);
      await this.ensurePageStealth(page);
      await this.fastGotoAndReady(page, 'https://www.google.com', 10000, 550).catch(() => {});
    }

    return page!;
  }

  public async getTabs(activeTitleOverride?: string): Promise<RealTabInfo[]> {
    await this.syncPages();
    const activeEntries = Array.from(this.pages.entries()).filter(([, page]) => !page.isClosed());
    const tabList = await Promise.all(
      activeEntries.map(async ([id, page]) => {
        let title = '';
        let url = 'about:blank';
        try {
          url = page.url() || 'about:blank';
          if (id === this.activePageId && activeTitleOverride) {
            title = activeTitleOverride;
            this.pageTitleCache.set(page, { url, title });
          } else {
            const cached = this.pageTitleCache.get(page);
            if (cached && cached.url === url && cached.title) {
              title = cached.title;
            } else {
              title = await Promise.race([
                page.title().catch(() => ''),
                new Promise<string>((resolve) => setTimeout(() => resolve(''), 60)),
              ]);
              if (title) {
                this.pageTitleCache.set(page, { url, title });
              }
            }
          }
        } catch {}
        return {
          id,
          title: title || url || 'Chrome Tab',
          url: url || 'about:blank',
          isLoading: false,
        };
      })
    );
    return tabList;
  }

  public getRealUrlForLink(linkId: string): string | undefined {
    return this.linkMap.get(linkId);
  }

  private async getCDPSession(page: Page, forceNew: boolean = false): Promise<any> {
    if (!this.context) throw new Error('Context not initialized');
    if (!forceNew && this.cdpSessions.has(page)) {
      return this.cdpSessions.get(page);
    }
    const cdp = await this.context.newCDPSession(page);
    await Promise.all([
      cdp.send('DOM.enable').catch(() => {}),
      cdp.send('Accessibility.enable').catch(() => {}),
      cdp.send('Page.enable').catch(() => {}),
      this.applyStealthCdpToSession(cdp),
    ]);
    this.stealthAppliedPages.add(page);
    this.cdpSessions.set(page, cdp);
    return cdp;
  }

  private normalizeTargetId(raw: string): string {
    return raw.trim().replace(/^\[/, '').replace(/\]$/, '');
  }

  private quadToBox(quad: number[]): { x: number; y: number; width: number; height: number } | null {
    if (!Array.isArray(quad) || quad.length < 8) return null;
    const xs = [quad[0], quad[2], quad[4], quad[6]];
    const ys = [quad[1], quad[3], quad[5], quad[7]];
    const minX = Math.min(...xs);
    const maxX = Math.max(...xs);
    const minY = Math.min(...ys);
    const maxY = Math.max(...ys);
    return {
      x: minX,
      y: minY,
      width: Math.max(0, maxX - minX),
      height: Math.max(0, maxY - minY),
    };
  }

  private async resolveCdpTarget(
    page: Page,
    backendDOMNodeId: number
  ): Promise<{ cdp: any; box: { x: number; y: number; width: number; height: number } | null; objectId: string | null }> {
    let cdp = await this.getCDPSession(page);

    const readBoxFromCdp = async (session: any): Promise<{ x: number; y: number; width: number; height: number } | null> => {
      try {
        const quadsRes = await session.send('DOM.getContentQuads', { backendNodeId: backendDOMNodeId });
        if (Array.isArray(quadsRes?.quads) && quadsRes.quads.length > 0) {
          for (const q of quadsRes.quads) {
            const candidate = this.quadToBox(q);
            if (candidate && candidate.width > 0 && candidate.height > 0) {
              return candidate;
            }
          }
        }
      } catch {}
      try {
        const boxRes = await session.send('DOM.getBoxModel', { backendNodeId: backendDOMNodeId });
        const candidate = this.quadToBox(boxRes?.model?.border || boxRes?.model?.content);
        if (candidate && candidate.width > 0 && candidate.height > 0) {
          return candidate;
        }
      } catch {}
      return null;
    };

    let box: { x: number; y: number; width: number; height: number } | null = null;
    try {
      box = await readBoxFromCdp(cdp);
    } catch {
      cdp = await this.getCDPSession(page, true);
      box = await readBoxFromCdp(cdp);
    }

    // Only scroll into view if element is missing box or actually clipped/outside safe viewport bounds
    const isComfortablyInView = Boolean(
      box &&
        box.width > 0 &&
        box.height > 0 &&
        box.x >= 2 &&
        box.y >= 2 &&
        box.x + box.width <= 1278 &&
        box.y + box.height <= 798
    );

    if (!isComfortablyInView) {
      try {
        await cdp.send('DOM.scrollIntoViewIfNeeded', { backendNodeId: backendDOMNodeId }).catch(() => {});
        await new Promise((r) => setTimeout(r, 35));
        const scrolledBox = await readBoxFromCdp(cdp);
        if (scrolledBox) box = scrolledBox;
      } catch {}
    }

    let objectId: string | null = null;
    try {
      const resolved = await cdp.send('DOM.resolveNode', { backendNodeId: backendDOMNodeId });
      objectId = resolved?.object?.objectId || null;
    } catch {
      try {
        cdp = await this.getCDPSession(page, true);
        const resolved = await cdp.send('DOM.resolveNode', { backendNodeId: backendDOMNodeId });
        objectId = resolved?.object?.objectId || null;
      } catch {}
    }

    if (!box && objectId) {
      try {
        const rectRes = await cdp.send('Runtime.callFunctionOn', {
          objectId,
          functionDeclaration: `function() {
            const el = this.nodeType === 3 ? this.parentElement : this;
            if (!el || typeof el.getBoundingClientRect !== 'function') return null;
            let r = el.getBoundingClientRect();
            const vw = window.innerWidth || 1280;
            const vh = window.innerHeight || 800;
            if (r.width <= 0 || r.height <= 0 || r.bottom <= 4 || r.top >= vh - 4 || r.right <= 4 || r.left >= vw - 4) {
              el.scrollIntoView({ block: 'center', inline: 'nearest' });
              r = el.getBoundingClientRect();
            }
            return { x: r.left, y: r.top, width: r.width, height: r.height };
          }`,
          returnByValue: true,
        });
        const v = rectRes?.result?.value;
        if (v && v.width > 0 && v.height > 0) {
          box = v;
        }
      } catch {}
    }

    return { cdp, box, objectId };
  }

  private async extractNativeAccessibilityTree(
    page: Page
  ): Promise<{
    accessibilityTree: string;
    elementCount: number;
    offscreenElements: {
      aboveCount: number;
      belowCount: number;
      aboveSamples: string[];
      belowSamples: string[];
    };
    hasCanvas: boolean;
    hasWorkspaceCanvas: boolean;
  }> {
    this.axTargetMap.clear();
    this.linkMap.clear();

    let cdp: any;
    let mainAxRes: any;
    try {
      cdp = await this.getCDPSession(page);
      mainAxRes = await cdp.send('Accessibility.getFullAXTree');
    } catch {
      try {
        cdp = await this.getCDPSession(page, true);
        mainAxRes = await cdp.send('Accessibility.getFullAXTree');
      } catch (err: any) {
        console.error('[Chromium AX] Failed to retrieve native CDP accessibility tree:', err?.message || err);
        return {
          accessibilityTree: '',
          elementCount: 0,
          offscreenElements: { aboveCount: 0, belowCount: 0, aboveSamples: [], belowSamples: [] },
          hasCanvas: false,
          hasWorkspaceCanvas: false,
        };
      }
    }

    const childFrameTrees = new Map<string, any[]>();
    try {
      const frameTreeRes = await cdp.send('Page.getFrameTree');
      const collectChildFrameIds = (node: any): string[] => {
        const ids: string[] = [];
        if (Array.isArray(node?.childFrames)) {
          for (const cf of node.childFrames) {
            if (cf?.frame?.id) ids.push(cf.frame.id);
            ids.push(...collectChildFrameIds(cf));
          }
        }
        return ids;
      };
      const childFrameIds = collectChildFrameIds(frameTreeRes?.frameTree).slice(0, 8);
      await Promise.all(
        childFrameIds.map(async (frameId) => {
          try {
            const res = await cdp.send('Accessibility.getFullAXTree', { frameId });
            if (Array.isArray(res?.nodes) && res.nodes.length > 0) {
              childFrameTrees.set(frameId, res.nodes);
            }
          } catch {}
        })
      );
    } catch {}

    const IGNORED_SUBTREE_REASONS = new Set([
      'notRendered',
      'ariaHiddenSubtree',
      'ariaHiddenElement',
      'inertSubtree',
      'hiddenElement',
      'notVisible',
    ]);

    const INTERACTIVE_ROLES = new Set([
      'button',
      'link',
      'textbox',
      'searchbox',
      'combobox',
      'listbox',
      'option',
      'checkbox',
      'radio',
      'switch',
      'tab',
      'menuitem',
      'menuitemcheckbox',
      'menuitemradio',
      'treeitem',
      'slider',
      'spinbutton',
      'disclosuretriangle',
    ]);

    const MODAL_ROLES = new Set(['dialog', 'alertdialog', 'menu', 'listbox']);
    const LANDMARK_ROLES = new Set(['navigation', 'main', 'form', 'alert', 'status']);

    const getProp = (node: any, name: string): any => {
      if (!Array.isArray(node?.properties)) return undefined;
      const p = node.properties.find((prop: any) => prop?.name === name);
      return p?.value?.value;
    };

    const sanitizeText = (raw: any, maxLen: number): string => {
      if (raw === undefined || raw === null) return '';
      return String(raw)
        .replace(/[\r\n\t]+/g, ' ')
        .replace(/\s+/g, ' ')
        .replace(/"/g, "'")
        .trim()
        .slice(0, maxLen);
    };

    const isHiddenIgnored = (node: any): boolean => {
      if (getProp(node, 'hidden') === true) return true;
      if (!node?.ignored) return false;
      if (Array.isArray(node?.ignoredReasons)) {
        return node.ignoredReasons.some((r: any) => IGNORED_SUBTREE_REASONS.has(r?.name));
      }
      return false;
    };

    const lines: string[] = [];
    let interactiveCounter = 0;
    let totalChars = 0;
    const MAX_TEMP_INTERACTIVE = 340;
    const MAX_TEMP_AX_LINES = 600;
    const MAX_INTERACTIVE = 195;
    const MAX_LINES = 290;
    const MAX_CHARS = 15500;
    const usedChildFrames = new Set<string>();
    const skippedChildFrames = new Set<string>();
    const axCandidateMeta = new Map<
      string,
      {
        lineIndex: number;
        backendDOMNodeId: number;
        offX: number;
        offY: number;
        focused: boolean;
      }
    >();

    const pushLine = (line: string, isTempWalk = false): boolean => {
      if (isTempWalk) {
        if (lines.length >= MAX_TEMP_AX_LINES) return false;
        lines.push(line);
        totalChars += line.length + 1;
        return true;
      }
      if (lines.length >= MAX_LINES || totalChars + line.length + 1 > MAX_CHARS) {
        return false;
      }
      lines.push(line);
      totalChars += line.length + 1;
      return true;
    };

    const checkIframeVisibility = async (
      iframeBackendNodeId: number,
      parentOffX: number,
      parentOffY: number
    ): Promise<{ visible: boolean; offX: number; offY: number }> => {
      try {
        const resolved = await cdp.send('DOM.resolveNode', { backendNodeId: iframeBackendNodeId });
        const objectId = resolved?.object?.objectId;
        if (!objectId) return { visible: false, offX: parentOffX, offY: parentOffY };
        const res = await cdp.send('Runtime.callFunctionOn', {
          objectId,
          arguments: [{ value: parentOffX }, { value: parentOffY }],
          functionDeclaration: `function(pOffX, pOffY) {
            const el = this.nodeType === 3 ? this.parentElement : this;
            if (!el || typeof el.getBoundingClientRect !== 'function') return { visible: false };
            const doc = el.ownerDocument || document;
            const win = doc.defaultView || window;
            if (el.closest && el.closest('[aria-hidden="true"], [inert]')) return { visible: false };
            let cur = el;
            while (cur && cur.nodeType === 1) {
              const cs = win.getComputedStyle(cur);
              if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) <= 0) {
                return { visible: false };
              }
              cur = cur.parentElement;
            }
            const selfCs = win.getComputedStyle(el);
            if (selfCs.pointerEvents === 'none') return { visible: false };
            const r = el.getBoundingClientRect();
            if (r.width < 12 || r.height < 12) return { visible: false };
            const gx = r.left + pOffX;
            const gy = r.top + pOffY;
            if (gy + r.height <= 4 || gy >= 796 || gx + r.width <= 4 || gx >= 1276) return { visible: false };
            const docVw = win.innerWidth || 1280;
            const docVh = win.innerHeight || 800;
            const visL = Math.max(0, r.left);
            const visR = Math.min(docVw, r.right);
            const visT = Math.max(0, r.top);
            const visB = Math.min(docVh, r.bottom);
            if (visR - visL < 12 || visB - visT < 12) return { visible: false };
            const cx = Math.max(1, Math.min(docVw - 1, Math.round((visL + visR) / 2)));
            const cy = Math.max(1, Math.min(docVh - 1, Math.round((visT + visB) / 2)));
            const hit = doc.elementFromPoint(cx, cy);
            if (hit && hit !== el && !el.contains(hit)) {
              if (!hit.contains(el)) return { visible: false };
              const hr = hit.getBoundingClientRect();
              if (hr.width > r.width * 1.6 + 24 || hr.height > r.height * 1.6 + 24) return { visible: false };
            }
            return { visible: true, offX: Math.round(gx), offY: Math.round(gy) };
          }`,
          returnByValue: true,
        });
        const v = res?.result?.value;
        if (v?.visible) {
          return { visible: true, offX: Number(v.offX) || parentOffX, offY: Number(v.offY) || parentOffY };
        }
      } catch {}
      return { visible: false, offX: parentOffX, offY: parentOffY };
    };

    const walkAxNodes = async (
      nodes: any[],
      depth: number,
      insideModal: boolean,
      suppressedText: string,
      frameOffX: number = 0,
      frameOffY: number = 0
    ): Promise<void> => {
      if (!Array.isArray(nodes) || nodes.length === 0) return;
      if (lines.length >= MAX_TEMP_AX_LINES) return;

      const nodeById = new Map<string, any>();
      for (const n of nodes) {
        if (n?.nodeId) nodeById.set(n.nodeId, n);
      }

      const root = nodes[0];
      const visited = new Set<string>();

      const hasInteractiveChild = (node: any, limitDepth = 3): boolean => {
        if (!node || limitDepth <= 0 || !Array.isArray(node.childIds)) return false;
        for (const cid of node.childIds) {
          const child = nodeById.get(cid);
          if (!child || isHiddenIgnored(child)) continue;
          const r = String(child?.role?.value || '').toLowerCase();
          if (INTERACTIVE_ROLES.has(r) || getProp(child, 'editable')) return true;
          if (hasInteractiveChild(child, limitDepth - 1)) return true;
        }
        return false;
      };

      const visit = async (
        nodeId: string,
        indentLevel: number,
        inModal: boolean,
        suppressed: string
      ): Promise<void> => {
        if (!nodeId || visited.has(nodeId)) return;
        if (lines.length >= MAX_TEMP_AX_LINES) return;
        visited.add(nodeId);

        const node = nodeById.get(nodeId);
        if (!node) return;
        if (isHiddenIgnored(node)) return;

        const rawRole = String(node?.role?.value || '').trim();
        const roleLower = rawRole.toLowerCase();

        // Always skip low-level InlineTextBox noise
        if (roleLower === 'inlinetextbox' || roleLower === 'linebreak') return;

        // Handle embedded iframes recursively via child frame AX trees ONLY if iframe is actually visible & unoccluded
        if ((roleLower === 'iframe' || roleLower === 'iframepresentational') && node.backendDOMNodeId) {
          let matchedFrameId: string | null = null;
          let iframeVis: { visible: boolean; offX: number; offY: number } | null = null;
          const cachedPre = frameOffX === 0 && frameOffY === 0 ? topIframePrecheck.get(node.backendDOMNodeId) : undefined;
          if (cachedPre) {
            matchedFrameId = cachedPre.frameId;
            iframeVis = cachedPre.vis;
          } else if (childFrameTrees.size > 0) {
            try {
              const desc = await cdp.send('DOM.describeNode', { backendNodeId: node.backendDOMNodeId });
              const fId = desc?.node?.frameId;
              if (fId && childFrameTrees.has(fId)) {
                matchedFrameId = fId;
              }
            } catch {}
            if (matchedFrameId && !usedChildFrames.has(matchedFrameId) && !skippedChildFrames.has(matchedFrameId)) {
              iframeVis = await checkIframeVisibility(node.backendDOMNodeId, frameOffX, frameOffY);
            }
          }
          if (matchedFrameId && !usedChildFrames.has(matchedFrameId) && !skippedChildFrames.has(matchedFrameId)) {
            const visResult = iframeVis || (await checkIframeVisibility(node.backendDOMNodeId, frameOffX, frameOffY));
            if (!visResult.visible) {
              skippedChildFrames.add(matchedFrameId);
              return;
            }
            usedChildFrames.add(matchedFrameId);
            const indent = '  '.repeat(Math.min(indentLevel, 4));
            const frameLabel = sanitizeText(node?.name?.value, 70);
            pushLine(`${indent}iframe${frameLabel ? ` "${frameLabel}"` : ''}`, true);
            await walkAxNodes(
              childFrameTrees.get(matchedFrameId)!,
              indentLevel + 1,
              inModal,
              suppressed,
              visResult.offX,
              visResult.offY
            );
            return;
          }
        }

        // Transparently unwrap ignored structural nodes (e.g. generic div wrappers)
        if (node.ignored) {
          if (Array.isArray(node.childIds)) {
            for (const cid of node.childIds) {
              await visit(cid, indentLevel, inModal, suppressed);
            }
          }
          return;
        }

        const editableProp = getProp(node, 'editable');
        const focusableProp = getProp(node, 'focusable') === true;
        const clickableProp = getProp(node, 'clickable') === true;
        const modalProp = getProp(node, 'modal') === true;
        const isModalContainer = inModal || MODAL_ROLES.has(roleLower) || modalProp;

        const safeName = sanitizeText(node?.name?.value, 100);
        const safeValue = sanitizeText(node?.value?.value, 90);
        const indent = '  '.repeat(Math.min(indentLevel, 4));

        // Normalize effective role cleanly for Brain LLM
        let effectiveRole = roleLower;
        if (editableProp && !INTERACTIVE_ROLES.has(roleLower)) {
          effectiveRole = 'textbox';
        } else if (roleLower === 'disclosuretriangle') {
          effectiveRole = 'button';
        } else if (clickableProp && !INTERACTIVE_ROLES.has(roleLower)) {
          effectiveRole = 'button';
        }

        const isAlwaysInputRole =
          effectiveRole === 'textbox' ||
          effectiveRole === 'searchbox' ||
          effectiveRole === 'combobox' ||
          effectiveRole === 'checkbox' ||
          effectiveRole === 'radio' ||
          effectiveRole === 'switch' ||
          effectiveRole === 'slider' ||
          effectiveRole === 'spinbutton';

        const isInteractiveCandidate =
          Boolean(node.backendDOMNodeId) &&
          interactiveCounter < MAX_TEMP_INTERACTIVE &&
          (INTERACTIVE_ROLES.has(effectiveRole) ||
            (effectiveRole === 'gridcell' && safeName.length > 0 && safeName.length <= 60 && !hasInteractiveChild(node, 2)) ||
            ((focusableProp || clickableProp) &&
              (effectiveRole === 'generic' || effectiveRole === 'cell' || effectiveRole === 'listitem' || effectiveRole === 'row' || effectiveRole === 'button') &&
              safeName.length > 0 &&
              safeName.length <= 80 &&
              !hasInteractiveChild(node, 2))) &&
          (safeName.length > 0 || safeValue.length > 0 || (isAlwaysInputRole && (effectiveRole !== 'combobox' || Boolean(editableProp) || focusableProp)));

        let nextIndent = indentLevel;
        let nextSuppressed = suppressed;

        if (isInteractiveCandidate) {
          const id = `el-${++interactiveCounter}`;
          const linkUrl = getProp(node, 'url');
          this.axTargetMap.set(id, {
            backendDOMNodeId: node.backendDOMNodeId,
            role: effectiveRole,
            name: safeName,
            value: safeValue || undefined,
            url: typeof linkUrl === 'string' ? linkUrl : undefined,
            frameOffX,
            frameOffY,
          });
          if (typeof linkUrl === 'string' && linkUrl.startsWith('http')) {
            this.linkMap.set(id, linkUrl);
          }

          const extras: string[] = [];
          const expanded = getProp(node, 'expanded');
          const selected = getProp(node, 'selected');
          const checked = getProp(node, 'checked');
          const focused = getProp(node, 'focused');
          const disabled = getProp(node, 'disabled');

          if (effectiveRole === 'combobox' && expanded === true) extras.push('expanded: true');
          if (selected === true) extras.push('selected: true');
          if (checked !== undefined && checked !== 'false' && checked !== false) extras.push(`checked: ${checked}`);
          if (disabled === true) extras.push('disabled: true');
          if (focused === true) extras.push('focused: true');

          let line = `${indent}- [${id}] ${effectiveRole} "${safeName}"`;
          if (effectiveRole === 'link' && typeof linkUrl === 'string' && linkUrl.startsWith('http')) {
            try {
              const host = new URL(linkUrl).hostname.replace(/^www\./, '');
              if (host) {
                line += ` (-> ${host})`;
              }
            } catch {}
          }
          if (safeValue && safeValue !== safeName) {
            line += ` (value: "${safeValue}")`;
          }
          if (extras.length > 0) {
            line += ` [${extras.join(', ')}]`;
          }

          if (pushLine(line, true)) {
            axCandidateMeta.set(id, {
              lineIndex: lines.length - 1,
              backendDOMNodeId: node.backendDOMNodeId,
              offX: frameOffX,
              offY: frameOffY,
              focused: focused === true,
            });
          }
          if (safeName) {
            nextSuppressed = safeName.toLowerCase();
          }
          // For listbox/combobox/menu, allow children to indent underneath; for leaf controls, suppress redundant child text
          if (MODAL_ROLES.has(effectiveRole) || effectiveRole === 'combobox') {
            nextIndent = indentLevel + 1;
          }
        } else if (MODAL_ROLES.has(roleLower) || modalProp) {
          pushLine(`${indent}${roleLower}${safeName ? ` "${safeName}"` : ''} [modal]`, true);
          nextIndent = indentLevel + 1;
        } else if (roleLower === 'heading' && safeName) {
          const level = getProp(node, 'level');
          if (!hasInteractiveChild(node, 2)) {
            pushLine(`${indent}heading${level ? ` [${level}]` : ''} "${safeName}"`, true);
            nextSuppressed = safeName.toLowerCase();
          } else {
            nextIndent = indentLevel;
          }
        } else if (LANDMARK_ROLES.has(roleLower) && (safeName || roleLower === 'alert' || roleLower === 'status')) {
          pushLine(`${indent}${roleLower}${safeName ? ` "${safeName}"` : ''}`, true);
          nextIndent = indentLevel + 1;
          if (safeName) nextSuppressed = safeName.toLowerCase();
        } else if (roleLower === 'statictext') {
          const cleanText = sanitizeText(node?.name?.value, 180);
          const norm = cleanText.toLowerCase();
          const isTrivialPunctuation = /^[\s|/\-•·›»<>:;,.()\[\]{}—–]+$/.test(cleanText);
          const isDuplicate = Boolean(suppressed && (suppressed === norm || suppressed.includes(norm)));
          if (cleanText.length > 0 && !isTrivialPunctuation && !isDuplicate) {
            pushLine(`${indent}text "${cleanText}"`, true);
          }
          return;
        }

        if (Array.isArray(node.childIds)) {
          for (const cid of node.childIds) {
            await visit(cid, nextIndent, isModalContainer, nextSuppressed);
          }
        }
      };

      if (root?.nodeId) {
        await visit(root.nodeId, depth, insideModal, suppressedText);
      }
    };

    const topIframePrecheck = new Map<
      number,
      { frameId: string | null; vis: { visible: boolean; offX: number; offY: number } }
    >();
    if (Array.isArray(mainAxRes?.nodes) && childFrameTrees.size > 0) {
      const iframeBackendIds: number[] = [];
      for (const n of mainAxRes.nodes) {
        if (isHiddenIgnored(n)) continue;
        const rLower = String(n?.role?.value || '').trim().toLowerCase();
        if ((rLower === 'iframe' || rLower === 'iframepresentational') && n?.backendDOMNodeId) {
          iframeBackendIds.push(n.backendDOMNodeId);
        }
      }
      if (iframeBackendIds.length > 0) {
        await Promise.all(
          iframeBackendIds.slice(0, 16).map(async (bId) => {
            try {
              const desc = await cdp.send('DOM.describeNode', { backendNodeId: bId });
              const fId = desc?.node?.frameId || null;
              if (!fId || !childFrameTrees.has(fId)) {
                topIframePrecheck.set(bId, { frameId: null, vis: { visible: false, offX: 0, offY: 0 } });
                return;
              }
              const vis = await checkIframeVisibility(bId, 0, 0);
              topIframePrecheck.set(bId, { frameId: fId, vis });
            } catch {}
          })
        );
      }
    }

    if (Array.isArray(mainAxRes?.nodes)) {
      await walkAxNodes(mainAxRes.nodes, 0, false, '', 0, 0);
    }

    // Exact per-node CDP visibility, active-modal & occlusion resolution (eliminates string-lookup poisoning)
    const keptNativePoints: Array<{ x: number; y: number }> = [];
    let offscreenAboveCount = 0;
    let offscreenBelowCount = 0;
    const offscreenAboveSamples: string[] = [];
    const offscreenBelowSamples: string[] = [];
    const seenOffscreenAbove = new Set<string>();
    const seenOffscreenBelow = new Set<string>();

    if (axCandidateMeta.size > 0) {
      const candidatesList = Array.from(axCandidateMeta.entries());
      const resolvedNodes: Array<{
        id: string;
        meta: { lineIndex: number; backendDOMNodeId: number; offX: number; offY: number; focused: boolean };
        objectId: string;
      }> = [];

      // Step 1: Resolve backendDOMNodeIds concurrently in wide batches (avoids 16 sequential barrier waits)
      const RESOLVE_BATCH = 120;
      for (let b = 0; b < candidatesList.length; b += RESOLVE_BATCH) {
        const batch = candidatesList.slice(b, b + RESOLVE_BATCH);
        const batchResolved = await Promise.all(
          batch.map(async ([id, meta]) => {
            try {
              const resolved = await cdp.send('DOM.resolveNode', { backendNodeId: meta.backendDOMNodeId });
              const objectId = resolved?.object?.objectId;
              return objectId ? { id, meta, objectId: String(objectId) } : null;
            } catch {
              return null;
            }
          })
        );
        for (const item of batchResolved) {
          if (item) resolvedNodes.push(item);
        }
      }

      const applyCheckOutcome = (id: string, lineIndex: number, v: any) => {
        const entry = this.axTargetMap.get(id);
        if (v?.visible && typeof v.x === 'number' && typeof v.y === 'number') {
          if (entry) {
            entry.fallbackPoint = { x: v.x, y: v.y };
          }
          keptNativePoints.push({ x: v.x, y: v.y });
          if (lines[lineIndex] && !lines[lineIndex].includes(' @ (')) {
            lines[lineIndex] = `${lines[lineIndex]} @ (${v.x}, ${v.y})`;
          }
        } else if (v?.offscreen === 'above') {
          offscreenAboveCount++;
          const lbl = entry?.name ? `${entry.role} "${entry.name.slice(0, 36)}"` : '';
          if (lbl && !seenOffscreenAbove.has(lbl) && offscreenAboveSamples.length < 4) {
            seenOffscreenAbove.add(lbl);
            offscreenAboveSamples.push(lbl);
          }
        } else if (v?.offscreen === 'below') {
          offscreenBelowCount++;
          const lbl = entry?.name ? `${entry.role} "${entry.name.slice(0, 36)}"` : '';
          if (lbl && !seenOffscreenBelow.has(lbl) && offscreenBelowSamples.length < 6) {
            seenOffscreenBelow.add(lbl);
            offscreenBelowSamples.push(lbl);
          }
        }
      };

      const batchVisibilityFn = `function(offX, offY) {
        const nodes = [this];
        for (let a = 2; a < arguments.length; a++) nodes.push(arguments[a]);
        const vw = 1280;
        const vh = 800;
        const firstEl = nodes[0] && nodes[0].nodeType === 3 ? nodes[0].parentElement : nodes[0];
        const baseDoc = (firstEl && firstEl.ownerDocument) || document;
        const baseWin = baseDoc.defaultView || window;
        const baseDocVw = baseWin.innerWidth || vw;
        const baseDocVh = baseWin.innerHeight || vh;

        let sharedActiveModal = null;
        try {
          const modalEls = baseDoc.querySelectorAll('dialog[open], [role="dialog"], [aria-modal="true"]');
          for (let m = 0; m < modalEls.length; m++) {
            const mel = modalEls[m];
            if (mel.closest && mel.closest('[aria-hidden="true"], [inert]')) continue;
            const mcs = baseWin.getComputedStyle(mel);
            if (!mcs || mcs.display === 'none' || mcs.visibility === 'hidden' || Number(mcs.opacity) <= 0) continue;
            const mr = mel.getBoundingClientRect();
            if (mr.width >= 60 && mr.height >= 40 && mr.bottom > 0 && mr.top < baseDocVh && mr.right > 0 && mr.left < baseDocVw) {
              sharedActiveModal = mel;
            }
          }
        } catch {}

        const visCache = new WeakMap();
        const clipCache = new WeakMap();
        const ariaHiddenCache = new WeakMap();
        const isAriaHiddenOrInert = function(el) {
          let c = el;
          const chain = [];
          let hit = false;
          while (c && c.nodeType === 1) {
            const cached = ariaHiddenCache.get(c);
            if (cached !== undefined) {
              hit = cached;
              break;
            }
            chain.push(c);
            if ((c.getAttribute && c.getAttribute('aria-hidden') === 'true') || (c.hasAttribute && c.hasAttribute('inert'))) {
              hit = true;
              break;
            }
            c = c.parentElement;
          }
          for (let i = 0; i < chain.length; i++) ariaHiddenCache.set(chain[i], hit);
          return hit;
        };
        const out = new Array(nodes.length);

        for (let idx = 0; idx < nodes.length; idx++) {
          const rawNode = nodes[idx];
          const rawEl = rawNode && rawNode.nodeType === 3 ? rawNode.parentElement : rawNode;
          if (!rawEl || typeof rawEl.getBoundingClientRect !== 'function') {
            out[idx] = { visible: false };
            continue;
          }
          const doc = rawEl.ownerDocument || baseDoc;
          const win = doc === baseDoc ? baseWin : (doc.defaultView || baseWin);
          const docVw = win.innerWidth || vw;
          const docVh = win.innerHeight || vh;

          if (isAriaHiddenOrInert(rawEl)) {
            out[idx] = { visible: false };
            continue;
          }

          const r = rawEl.getBoundingClientRect();
          if (r.width < 4 || r.height < 4) {
            out[idx] = { visible: false };
            continue;
          }

          const selfCs = win.getComputedStyle(rawEl);
          if (!selfCs || selfCs.display === 'none' || selfCs.visibility === 'hidden' || selfCs.pointerEvents === 'none') {
            out[idx] = { visible: false };
            continue;
          }

          const gx = r.left + offX;
          const gy = r.top + offY;
          if (gy + r.height <= 2) {
            out[idx] = { visible: false, offscreen: 'above' };
            continue;
          }
          if (gy >= vh - 2) {
            out[idx] = { visible: false, offscreen: 'below' };
            continue;
          }
          if (gx + r.width <= 2 || gx >= vw - 2) {
            out[idx] = { visible: false, offscreen: 'side' };
            continue;
          }

          let hiddenAnc = false;
          let cur = rawEl;
          while (cur && cur.nodeType === 1) {
            const cachedVis = cur !== rawEl ? visCache.get(cur) : undefined;
            if (cachedVis === false) {
              hiddenAnc = true;
              break;
            }
            if (cachedVis === true) break;
            const acs = cur === rawEl ? selfCs : win.getComputedStyle(cur);
            if (!acs || acs.display === 'none' || (Number(acs.opacity) <= 0 && !(cur === rawEl && rawEl.tagName === 'INPUT'))) {
              if (cur !== rawEl) visCache.set(cur, false);
              hiddenAnc = true;
              break;
            }
            if (cur !== rawEl) visCache.set(cur, true);
            cur = cur.parentElement;
          }
          if (hiddenAnc) {
            out[idx] = { visible: false };
            continue;
          }

          let activeModal = doc === baseDoc ? sharedActiveModal : null;
          if (doc !== baseDoc) {
            const modalEls = doc.querySelectorAll('dialog[open], [role="dialog"], [aria-modal="true"]');
            for (let m = 0; m < modalEls.length; m++) {
              const mel = modalEls[m];
              if (isAriaHiddenOrInert(mel)) continue;
              const mcs = win.getComputedStyle(mel);
              if (!mcs || mcs.display === 'none' || mcs.visibility === 'hidden' || Number(mcs.opacity) <= 0) continue;
              const mr = mel.getBoundingClientRect();
              if (mr.width >= 60 && mr.height >= 40 && mr.bottom > 0 && mr.top < docVh && mr.right > 0 && mr.left < docVw) {
                activeModal = mel;
              }
            }
          }
          if (activeModal && !activeModal.contains(rawEl)) {
            out[idx] = { visible: false, occludedByModal: true };
            continue;
          }

          let clipTop = 0;
          let clipBottom = docVh;
          let clipLeft = 0;
          let clipRight = docVw;
          if (selfCs.position !== 'fixed') {
            let clipAnc = rawEl.parentElement;
            while (clipAnc && clipAnc !== doc.documentElement && clipAnc !== doc.body) {
              let cBox = clipCache.get(clipAnc);
              if (cBox === undefined) {
                const acs = win.getComputedStyle(clipAnc);
                const ovY = (acs && acs.overflowY ? acs.overflowY : '').toLowerCase();
                const ovX = (acs && acs.overflowX ? acs.overflowX : '').toLowerCase();
                const clipsY = ovY === 'auto' || ovY === 'scroll' || ovY === 'overlay' || ovY === 'hidden' || ovY === 'clip';
                const clipsX = ovX === 'auto' || ovX === 'scroll' || ovX === 'overlay' || ovX === 'hidden' || ovX === 'clip';
                if (clipsY || clipsX) {
                  const ar = clipAnc.getBoundingClientRect();
                  cBox = ar.width > 0 && ar.height > 0 ? {
                    t: clipsY ? ar.top : -1e6,
                    b: clipsY ? ar.bottom : 1e6,
                    l: clipsX ? ar.left : -1e6,
                    r: clipsX ? ar.right : 1e6,
                  } : null;
                } else {
                  cBox = null;
                }
                clipCache.set(clipAnc, cBox);
              }
              if (cBox) {
                if (cBox.t > clipTop) clipTop = cBox.t;
                if (cBox.b < clipBottom) clipBottom = cBox.b;
                if (cBox.l > clipLeft) clipLeft = cBox.l;
                if (cBox.r < clipRight) clipRight = cBox.r;
              }
              clipAnc = clipAnc.parentElement;
            }
          }

          if (r.bottom <= clipTop + 2) {
            out[idx] = { visible: false, offscreen: 'above' };
            continue;
          }
          if (r.top >= clipBottom - 2) {
            out[idx] = { visible: false, offscreen: 'below' };
            continue;
          }
          if (r.right <= clipLeft + 2 || r.left >= clipRight - 2) {
            out[idx] = { visible: false, offscreen: 'side' };
            continue;
          }

          const visL = Math.max(0, clipLeft, r.left);
          const visR = Math.min(docVw, clipRight, r.right);
          const visT = Math.max(0, clipTop, r.top);
          const visB = Math.min(docVh, clipBottom, r.bottom);
          if (visR - visL < 4 || visB - visT < 4) {
            out[idx] = { visible: false, offscreen: 'side' };
            continue;
          }

          const lcX = Math.max(1, Math.min(docVw - 1, Math.round((visL + visR) / 2)));
          const lcY = Math.max(1, Math.min(docVh - 1, Math.round((visT + visB) / 2)));
          const visW = visR - visL;
          const sampleXs = [
            lcX,
            Math.max(1, Math.min(docVw - 1, Math.round(visL + visW * 0.25))),
            Math.max(1, Math.min(docVw - 1, Math.round(visL + visW * 0.75))),
          ];
          const rootNode = rawEl.getRootNode ? rawEl.getRootNode() : doc;
          const elArea = Math.max(1, r.width * r.height);
          let matchedPt = null;

          for (let s = 0; s < sampleXs.length; s++) {
            const sx = sampleXs[s];
            const sy = lcY;
            let hit = null;
            try {
              hit =
                (rootNode && typeof rootNode.elementFromPoint === 'function' ? rootNode.elementFromPoint(sx, sy) : null) ||
                doc.elementFromPoint(sx, sy);
            } catch {}
            if (!hit) continue;

            let ok = false;
            const hitLabel = hit.tagName === 'LABEL' ? hit : (hit.closest ? hit.closest('label') : null);
            if (hit === rawEl || rawEl.contains(hit)) {
              ok = true;
            } else if (hitLabel && (hitLabel.control === rawEl || (rawEl.id && hitLabel.getAttribute('for') === rawEl.id))) {
              ok = true;
            } else if (hit.contains(rawEl)) {
              const hr = hit.getBoundingClientRect();
              ok = hr.width * hr.height <= elArea * 2.5 && hr.width <= r.width * 1.8 + 24 && hr.height <= r.height * 1.8 + 24;
            } else if (rawEl.parentElement && rawEl.parentElement.contains(hit)) {
              const pr = rawEl.parentElement.getBoundingClientRect();
              ok = pr.width <= r.width * 1.8 + 24 && pr.height <= r.height * 1.8 + 24;
            }

            if (ok) {
              matchedPt = {
                visible: true,
                x: Math.max(1, Math.min(vw - 1, Math.round(sx + offX))),
                y: Math.max(1, Math.min(vh - 1, Math.round(sy + offY))),
              };
              break;
            }
          }

          out[idx] = matchedPt || { visible: false, occluded: true };
        }
        return out;
      }`;

      // Step 2: Group resolved elements by frame (offX, offY) so all objectIds in a batch share JS execution context
      const byFrameKey = new Map<string, typeof resolvedNodes>();
      for (const rn of resolvedNodes) {
        const fKey = `${rn.meta.offX}:${rn.meta.offY}`;
        const list = byFrameKey.get(fKey);
        if (list) list.push(rn);
        else byFrameKey.set(fKey, [rn]);
      }

      const CHECK_CHUNK = 45;
      const chunkPromises: Array<Promise<void>> = [];
      for (const frameNodes of byFrameKey.values()) {
        for (let c = 0; c < frameNodes.length; c += CHECK_CHUNK) {
          const chunk = frameNodes.slice(c, c + CHECK_CHUNK);
          chunkPromises.push(
            (async () => {
              try {
                const first = chunk[0];
                const args: any[] = [{ value: first.meta.offX }, { value: first.meta.offY }];
                for (let k = 1; k < chunk.length; k++) {
                  args.push({ objectId: chunk[k].objectId });
                }
                const res = await cdp.send('Runtime.callFunctionOn', {
                  objectId: first.objectId,
                  arguments: args,
                  functionDeclaration: batchVisibilityFn,
                  returnByValue: true,
                });
                const vals = res?.result?.value;
                if (Array.isArray(vals) && vals.length === chunk.length) {
                  for (let k = 0; k < chunk.length; k++) {
                    applyCheckOutcome(chunk[k].id, chunk[k].meta.lineIndex, vals[k]);
                  }
                  return;
                }
              } catch {}

              // Safe per-node fallback if any node in the chunk became stale or crossed context
              await Promise.all(
                chunk.map(async (item) => {
                  try {
                    const res = await cdp.send('Runtime.callFunctionOn', {
                      objectId: item.objectId,
                      arguments: [{ value: item.meta.offX }, { value: item.meta.offY }],
                      functionDeclaration: batchVisibilityFn,
                      returnByValue: true,
                    });
                    const vals = res?.result?.value;
                    if (Array.isArray(vals) && vals[0]) {
                      applyCheckOutcome(item.id, item.meta.lineIndex, vals[0]);
                    }
                  } catch {}
                })
              );
            })()
          );
        }
      }
      await Promise.all(chunkPromises);
    }

    // Strict Viewport-Only Interactive Pruning:
    // Drop off-screen, hidden, or occluded interactive [el-N] targets (no @ (x, y)), and trim off-screen text clutter
    const filteredLines: string[] = [];
    const keptNativeNames = new Set<string>();
    let keptTextCount = 0;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const m = line.match(/^\s*-\s*\[(el-\d+)\]\s+[^\s"]+\s+"([^"]*)"(.*)$/);
      if (m) {
        const elId = m[1];
        const elLabel = m[2].trim().toLowerCase();
        const isVisibleInViewport = line.includes(' @ (');
        if (!isVisibleInViewport) {
          this.axTargetMap.delete(elId);
          this.linkMap.delete(elId);
          continue;
        }
        if (elLabel) keptNativeNames.add(elLabel);
        filteredLines.push(line);
      } else if (/^\s*text "/.test(line)) {
        if (keptTextCount < 35) {
          keptTextCount++;
          filteredLines.push(line);
        }
      } else {
        filteredLines.push(line);
      }
    }
    lines.length = 0;
    totalChars = 0;
    for (const fl of filteredLines) {
      if (!pushLine(fl)) break;
    }

    // Mid-way AXT Augmentation: scan visible, unoccluded DOM + Shadow DOM + visible child iframes
    // strictly for interactive widgets omitted from CDP AX (custom divs with cursor:pointer / <canvas>)
    let domClickables: Array<{ role: string; label: string; x: number; y: number; area: number; priority: number }> = [];
    try {
      const allFrames = page.frames();
      const collectedDom: Array<{ role: string; label: string; x: number; y: number; area: number; priority: number }> = [];

      const scanFrameDomClickables = async (frame: any, offsetX: number, offsetY: number) => {
        const evalPromise = frame
          .evaluate(
            ({ offX, offY }: { offX: number; offY: number }) => {
              const vw = 1280;
              const vh = 800;
              const docVw = window.innerWidth || vw;
              const docVh = window.innerHeight || vh;
              const results: Array<{ role: string; label: string; x: number; y: number; area: number; priority: number }> = [];
              const seenCenters: Array<{ x: number; y: number; label: string; priority: number }> = [];

              const SKIP_DOM_TAGS: Record<string, number> = {
                html: 1,
                body: 1,
                head: 1,
                script: 1,
                style: 1,
                noscript: 1,
                template: 1,
                meta: 1,
                link: 1,
                br: 1,
                hr: 1,
                title: 1,
                desc: 1,
                option: 1,
                optgroup: 1,
                colgroup: 1,
                col: 1,
                svg: 1,
                path: 1,
                circle: 1,
                rect: 1,
                line: 1,
                polygon: 1,
                polyline: 1,
                ellipse: 1,
                use: 1,
                defs: 1,
                clippath: 1,
                lineargradient: 1,
                radialgradient: 1,
                stop: 1,
                mask: 1,
                symbol: 1,
                g: 1,
              };

              // Detect active visible modal inside frame so covered background DOM is skipped
              let activeModal: Element | null = null;
              const modalEls = document.querySelectorAll('dialog[open], [role="dialog"], [aria-modal="true"]');
              for (let m = 0; m < modalEls.length; m++) {
                const mel = modalEls[m] as HTMLElement;
                if (mel.closest('[aria-hidden="true"], [inert]')) continue;
                const mcs = window.getComputedStyle(mel);
                if (!mcs || mcs.display === 'none' || mcs.visibility === 'hidden' || Number(mcs.opacity) <= 0) continue;
                const mr = mel.getBoundingClientRect();
                if (mr.width >= 60 && mr.height >= 40 && mr.bottom > 0 && mr.top < docVh && mr.right > 0 && mr.left < docVw) {
                  activeModal = mel;
                }
              }

              const roots: Array<Document | ShadowRoot> = [];
              if (document.body) roots.push(document);
              const ancVisibleCache = new WeakMap<Element, boolean>();
              const ancAriaHiddenCache = new WeakMap<Element, boolean>();
              const isHiddenAttrAnc = (elem: Element): boolean => {
                let c: Element | null = elem;
                const chain: Element[] = [];
                let hit = false;
                while (c && c.nodeType === 1) {
                  const cached = ancAriaHiddenCache.get(c);
                  if (cached !== undefined) {
                    hit = cached;
                    break;
                  }
                  chain.push(c);
                  if (c.getAttribute('aria-hidden') === 'true' || c.hasAttribute('inert')) {
                    hit = true;
                    break;
                  }
                  c = c.parentElement;
                }
                for (let ci = 0; ci < chain.length; ci++) ancAriaHiddenCache.set(chain[ci], hit);
                return hit;
              };

              for (let rIdx = 0; rIdx < roots.length; rIdx++) {
                const root = roots[rIdx];
                const all = root.querySelectorAll('*');
                for (let eIdx = 0; eIdx < all.length; eIdx++) {
                  const el = all[eIdx] as HTMLElement;
                  if (el.shadowRoot) {
                    roots.push(el.shadowRoot);
                  }
                  const tag = el.tagName ? el.tagName.toLowerCase() : '';
                  if (SKIP_DOM_TAGS[tag]) {
                    continue;
                  }

                  const rect = el.getBoundingClientRect();
                  if (rect.width < 8 || rect.height < 8) continue;
                  const gx = rect.left + offX;
                  const gy = rect.top + offY;
                  if (gy + rect.height <= 0 || gy >= vh || gx + rect.width <= 0 || gx >= vw) continue;

                  const roleAttr = (el.getAttribute('role') || '').toLowerCase();
                  const inputType = tag === 'input' ? String((el as HTMLInputElement).type || '').toLowerCase() : '';
                  const isSubmitBtn = tag === 'input' && (inputType === 'submit' || inputType === 'button' || inputType === 'reset');
                  const ceAttr = (el.getAttribute('contenteditable') || '').toLowerCase();
                  const isEditableEl =
                    tag === 'input' ||
                    tag === 'textarea' ||
                    tag === 'select' ||
                    el.isContentEditable ||
                    ceAttr === 'true' ||
                    ceAttr === 'plaintext-only' ||
                    roleAttr === 'textbox' ||
                    roleAttr === 'searchbox' ||
                    roleAttr === 'combobox';

                  const isCanvas = tag === 'canvas';
                  const isHugeWrapper = !isCanvas && !isEditableEl && rect.width > vw * 0.85 && rect.height > vh * 0.7;
                  if (isHugeWrapper) continue;

                  if (isHiddenAttrAnc(el)) continue;
                  if (activeModal && !activeModal.contains(el)) {
                    if (
                      !el.closest(
                        '[role="dialog"], [aria-modal="true"], [role="menu"], [role="listbox"], .notion-overlay-container, [data-radix-popper-content-wrapper], [data-floating-ui-portal], .MuiPopover-root, .ant-popover, .tippy-box'
                      )
                    ) {
                      continue;
                    }
                  }

                  const cs = window.getComputedStyle(el);
                  if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) <= 0 || cs.pointerEvents === 'none') {
                    ancVisibleCache.set(el, false);
                    continue;
                  }

                  const cls = typeof el.className === 'string' ? el.className : '';
                  const hasBtnClass =
                    /(?:^|\s|[-_])(?:button|btn|cta|apply|submit)(?:\s|$|[-_])/i.test(cls) &&
                    !el.querySelector('button, a, [role="button"]');
                  const isCustomBtn = tag.includes('button') || tag.endsWith('-btn');
                  const hasClickAttr =
                    el.hasAttribute('onclick') || roleAttr === 'button' || roleAttr === 'tab' || roleAttr === 'menuitem';
                  const hasPointer = cs.cursor === 'pointer';
                  const isEditableInput = isEditableEl && !isSubmitBtn;
                  const isButtonLike = tag === 'button' || roleAttr === 'button' || isSubmitBtn || isCustomBtn || hasClickAttr || hasBtnClass;
                  const isLinkLike = tag === 'a' || roleAttr === 'link';

                  if (!(isCanvas || isEditableInput || isButtonLike || isLinkLike || hasPointer)) {
                    continue;
                  }

                  let zeroAnc = false;
                  let anc = el.parentElement;
                  while (anc) {
                    const cachedAnc = ancVisibleCache.get(anc);
                    if (cachedAnc === false) {
                      zeroAnc = true;
                      break;
                    }
                    if (cachedAnc === true) break;
                    const acs = window.getComputedStyle(anc);
                    if (!acs || acs.display === 'none' || Number(acs.opacity) <= 0) {
                      ancVisibleCache.set(anc, false);
                      zeroAnc = true;
                      break;
                    }
                    ancVisibleCache.set(anc, true);
                    anc = anc.parentElement;
                  }
                  if (zeroAnc) continue;

                  let labelledByText = '';
                  const labelledByIds = (el.getAttribute('aria-labelledby') || '').trim();
                  if (labelledByIds) {
                    const parts: string[] = [];
                    for (const lid of labelledByIds.split(/\s+/)) {
                      const lEl = document.getElementById(lid);
                      if (lEl) {
                        const t = (lEl.innerText || lEl.textContent || '').trim();
                        if (t) parts.push(t);
                      }
                    }
                    labelledByText = parts.join(' ').trim();
                  }

                  const aria =
                    el.getAttribute('aria-label') ||
                    labelledByText ||
                    el.getAttribute('title') ||
                    el.getAttribute('placeholder') ||
                    '';
                  const valLabel = isSubmitBtn ? String((el as HTMLInputElement).value || '') : '';
                  const isNativeField = tag === 'input' || tag === 'textarea' || tag === 'select';
                  const inner = isCanvas
                    ? el.id || 'Drawing Canvas'
                    : isEditableInput
                      ? el.getAttribute('name') || (isNativeField ? inputType || `${tag} field` : el.innerText || el.textContent || '')
                      : valLabel || el.innerText || el.textContent || '';
                  const rawLabel = aria || inner || (isCanvas ? 'Drawing Canvas' : '');
                  const label = String(rawLabel)
                    .replace(/[\r\n\t]+/g, ' ')
                    .replace(/\s+/g, ' ')
                    .replace(/"/g, "'")
                    .trim()
                    .slice(0, 80);

                  const normLabelLower = label.toLowerCase();
                  if (
                    label.length > 0 &&
                    label.length <= 80 &&
                    normLabelLower !== 'div' &&
                    normLabelLower !== 'span' &&
                    normLabelLower !== 'section'
                  ) {
                    // Local occlusion check via elementFromPoint
                    const visL = Math.max(0, rect.left);
                    const visR = Math.min(docVw, rect.right);
                    const visT = Math.max(0, rect.top);
                    const visB = Math.min(docVh, rect.bottom);
                    if (visR - visL < 4 || visB - visT < 4) continue;
                    const lx = Math.max(1, Math.min(docVw - 1, Math.round((visL + visR) / 2)));
                    const ly = Math.max(1, Math.min(docVh - 1, Math.round((visT + visB) / 2)));
                    const topHit =
                      (root instanceof ShadowRoot ? root.elementFromPoint(lx, ly) : null) || document.elementFromPoint(lx, ly);

                    let isUnoccluded = false;
                    if (topHit) {
                      if (topHit === el || el.contains(topHit)) {
                        isUnoccluded = true;
                      } else if (topHit.contains(el)) {
                        const thr = topHit.getBoundingClientRect();
                        isUnoccluded =
                          thr.width * thr.height <= rect.width * rect.height * 2.5 &&
                          thr.width <= rect.width * 1.8 + 24 &&
                          thr.height <= rect.height * 1.8 + 24;
                      } else if (el.parentElement && el.parentElement.contains(topHit)) {
                        const pr = el.parentElement.getBoundingClientRect();
                        isUnoccluded = pr.width <= rect.width * 1.8 + 24 && pr.height <= rect.height * 1.8 + 24;
                      }
                    }
                    if (!isUnoccluded) continue;

                    const cx = Math.max(1, Math.min(vw - 1, Math.round(lx + offX)));
                    const cy = Math.max(1, Math.min(vh - 1, Math.round(ly + offY)));
                    const role = isCanvas
                      ? 'canvas'
                      : isEditableInput
                        ? roleAttr || (tag === 'select' ? 'combobox' : 'textbox')
                        : isLinkLike && !isButtonLike
                          ? 'link'
                          : 'button';
                    const priority = isEditableInput || isButtonLike ? 3 : isLinkLike ? 2 : isCanvas ? 0 : 1;

                    let existingIdx = -1;
                    for (let sIdx = 0; sIdx < seenCenters.length; sIdx++) {
                      if (Math.abs(seenCenters[sIdx].x - cx) <= 14 && Math.abs(seenCenters[sIdx].y - cy) <= 14) {
                        existingIdx = sIdx;
                        break;
                      }
                    }
                    if (existingIdx === -1) {
                      seenCenters.push({ x: cx, y: cy, label: normLabelLower, priority });
                      results.push({
                        role,
                        label,
                        x: cx,
                        y: cy,
                        area: Math.round(rect.width * rect.height),
                        priority,
                      });
                    } else if (
                      priority > seenCenters[existingIdx].priority ||
                      (priority === seenCenters[existingIdx].priority && label.length <= seenCenters[existingIdx].label.length)
                    ) {
                      seenCenters[existingIdx] = { x: cx, y: cy, label: normLabelLower, priority };
                      results[existingIdx] = {
                        role,
                        label,
                        x: cx,
                        y: cy,
                        area: Math.round(rect.width * rect.height),
                        priority,
                      };
                    }
                  }
                }
              }

              return { domClickables: results };
            },
            { offX: offsetX, offY: offsetY }
          )
          .catch(() => null);

        if (offsetX === 0 && offsetY === 0 && frame === page.mainFrame()) {
          return evalPromise;
        }
        return Promise.race([
          evalPromise,
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 350)),
        ]);
      };

      const mainFrameRes = await scanFrameDomClickables(page.mainFrame(), 0, 0);
      if (mainFrameRes && Array.isArray(mainFrameRes.domClickables)) {
        collectedDom.push(...mainFrameRes.domClickables);
      }

      const childFrames = allFrames.filter(
        (f) => f !== page.mainFrame() && !f.isDetached() && !this.isNoisyAdFrameUrl(f.url())
      );
      if (childFrames.length > 0 && collectedDom.length < 120) {
        const childDomArrays = await Promise.all(
          childFrames.slice(0, 12).map(async (frame) => {
            try {
              const frameEl = await frame.frameElement();
              const meta = await frameEl
                .evaluate((el) => {
                  const elem = el as HTMLElement;
                  if (!elem || elem.closest('[aria-hidden="true"], [inert]')) return null;
                  let cur: HTMLElement | null = elem;
                  while (cur) {
                    const cs = window.getComputedStyle(cur);
                    if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) <= 0) return null;
                    cur = cur.parentElement;
                  }
                  const selfCs = window.getComputedStyle(elem);
                  if (selfCs.pointerEvents === 'none') return null;
                  const r = elem.getBoundingClientRect();
                  if (r.width < 12 || r.height < 12) return null;
                  const vw = window.innerWidth || 1280;
                  const vh = window.innerHeight || 800;
                  if (r.bottom <= 4 || r.top >= vh - 4 || r.right <= 4 || r.left >= vw - 4) return null;
                  const cx = Math.max(1, Math.min(vw - 1, Math.round((Math.max(0, r.left) + Math.min(vw, r.right)) / 2)));
                  const cy = Math.max(1, Math.min(vh - 1, Math.round((Math.max(0, r.top) + Math.min(vh, r.bottom)) / 2)));
                  const hit = document.elementFromPoint(cx, cy);
                  if (hit && hit !== elem && !elem.contains(hit)) {
                    if (!hit.contains(elem)) return null;
                    const hr = hit.getBoundingClientRect();
                    if (hr.width > r.width * 1.6 + 24 || hr.height > r.height * 1.6 + 24) return null;
                  }
                  return { x: r.left, y: r.top };
                })
                .catch(() => null);
              if (!meta) return [];
              const res = await scanFrameDomClickables(frame, meta.x, meta.y);
              return res && Array.isArray(res.domClickables) ? res.domClickables : [];
            } catch {
              return [];
            }
          })
        );
        for (const arr of childDomArrays) {
          if (collectedDom.length >= 120) break;
          collectedDom.push(...arr);
        }
      }

      collectedDom.sort((a, b) => {
        if (b.priority !== a.priority) return b.priority - a.priority;
        return a.area - b.area;
      });
      domClickables = collectedDom.slice(0, 110);
    } catch (domErr: any) {
      console.warn('[Chromium AX] DOM clickability scan warning:', domErr?.message || domErr);
    }

    if (domClickables.length > 0) {
      const matchedDomIndices = new Set<number>();

      // Pass A: Upgrade matching `text "..."` lines in-place into clickable `- [el-N] button "..." @ (x, y)`
      for (let i = 0; i < lines.length; i++) {
        if (interactiveCounter >= MAX_TEMP_INTERACTIVE) break;
        const m = lines[i].match(/^(\s*)text "(.+)"$/);
        if (!m) continue;
        const indent = m[1];
        const textVal = m[2];
        const normText = textVal.trim().toLowerCase().replace(/[*•]+$/g, '').trim();
        if (!normText || keptNativeNames.has(normText)) continue;

        const domIdx = domClickables.findIndex((d, idx) => {
          if (matchedDomIndices.has(idx) || d.role === 'canvas') return false;
          const normDom = d.label.toLowerCase().replace(/[*•]+$/g, '').trim();
          return normDom === normText;
        });
        if (domIdx !== -1) {
          matchedDomIndices.add(domIdx);
          const item = domClickables[domIdx];
          const id = `el-${++interactiveCounter}`;
          this.axTargetMap.set(id, {
            role: item.role,
            name: item.label,
            fallbackPoint: { x: item.x, y: item.y },
          });
          keptNativeNames.add(normText);
          keptNativeNames.add(item.label.toLowerCase());
          keptNativePoints.push({ x: item.x, y: item.y });
          lines[i] = `${indent}- [${id}] ${item.role} "${item.label}" @ (${item.x}, ${item.y})`;
        }
      }

      // Pass B: Append remaining genuinely visible & non-duplicate viewport buttons, inputs, iframe controls & canvases
      const extrasToAdd = domClickables.filter((item, idx) => {
        if (matchedDomIndices.has(idx)) return false;
        const norm = item.label.toLowerCase();
        if (item.role !== 'canvas') {
          if (keptNativeNames.has(norm)) return false;
          const nearExistingNative = keptNativePoints.some(
            (pt) => Math.abs(pt.x - item.x) <= 14 && Math.abs(pt.y - item.y) <= 14
          );
          if (nearExistingNative) return false;
        }
        return true;
      });

      if (extrasToAdd.length > 0 && lines.length < MAX_LINES) {
        let addedHeader = false;
        for (const item of extrasToAdd.slice(0, 50)) {
          if (lines.length >= MAX_LINES || totalChars >= MAX_CHARS) break;
          if (!addedHeader) {
            pushLine('visual_interactive_elements');
            addedHeader = true;
          }
          const id = `el-${++interactiveCounter}`;
          this.axTargetMap.set(id, {
            role: item.role,
            name: item.label,
            fallbackPoint: { x: item.x, y: item.y },
          });
          keptNativeNames.add(item.label.toLowerCase());
          keptNativePoints.push({ x: item.x, y: item.y });
          pushLine(`  - [${id}] ${item.role} "${item.label}" @ (${item.x}, ${item.y})`);
        }
      }
    }

    // Renumber all kept viewport-visible [el-N] targets sequentially (el-1, el-2, ...) and sync maps
    const oldTargetMap = new Map(this.axTargetMap);
    const oldLinkMap = new Map(this.linkMap);
    this.axTargetMap.clear();
    this.linkMap.clear();
    let finalCounter = 0;
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(/^(\s*-\s*)\[(el-\d+)\](\s+.*)$/);
      if (!m) continue;
      const oldId = m[2];
      const newId = `el-${++finalCounter}`;
      lines[i] = `${m[1]}[${newId}]${m[3]}`;
      const entry = oldTargetMap.get(oldId);
      if (entry) this.axTargetMap.set(newId, entry);
      const href = oldLinkMap.get(oldId);
      if (href) this.linkMap.set(newId, href);
      if (finalCounter >= MAX_INTERACTIVE) {
        lines.length = i + 1;
        break;
      }
    }
    interactiveCounter = finalCounter;
    const hasCanvas = domClickables.some((d) => d.role === 'canvas' && d.area >= 1600);
    const hasWorkspaceCanvas = domClickables.some((d) => d.role === 'canvas' && d.area >= 90000);

    return {
      accessibilityTree: lines.join('\n'),
      elementCount: interactiveCounter,
      offscreenElements: {
        aboveCount: offscreenAboveCount,
        belowCount: offscreenBelowCount,
        aboveSamples: offscreenAboveSamples,
        belowSamples: offscreenBelowSamples,
      },
      hasCanvas,
      hasWorkspaceCanvas,
    };
  }

  private isNoisyAdFrameUrl(rawUrl: string): boolean {
    if (!rawUrl || rawUrl === 'about:blank') return true;
    if (/^(?:chrome|chrome-error|devtools|javascript):/i.test(rawUrl)) return true;
    return /doubleclick\.net|googlesyndication\.com|amazon-adsystem\.com|criteo\.|taboola\.|outbrain\.|adnxs\.com|adsafeprotected\.com|scorecardresearch\.com|googletagmanager\.com|google-analytics\.com|facebook\.com\/tr|bat\.bing\.com|rubiconproject\.com|pubmatic\.com|casalemedia\.com|openx\.net/i.test(
      rawUrl
    );
  }

  private async capturePageJpegBase64(page: Page): Promise<string> {
    try {
      const cdp = await this.getCDPSession(page);
      const shotPromise = cdp
        .send('Page.captureScreenshot', { format: 'jpeg', quality: 62, optimizeForSpeed: true })
        .catch(async () => {
          const freshCdp = await this.getCDPSession(page, true);
          return freshCdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 62, optimizeForSpeed: true });
        });
      const res: any = await Promise.race([
        shotPromise,
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 950)),
      ]);
      if (res?.data && typeof res.data === 'string' && res.data.length > 0) {
        return `data:image/jpeg;base64,${res.data}`;
      }
    } catch {}

    try {
      const screenshotBuffer = await page.screenshot({
        type: 'jpeg',
        quality: 62,
        animations: 'disabled',
        timeout: 1100,
      });
      return `data:image/jpeg;base64,${screenshotBuffer.toString('base64')}`;
    } catch (e) {
      console.warn('Screenshot capture notice:', e);
      return '';
    }
  }

  private async extractFastState(page: Page): Promise<{
    title: string;
    accessibilityTree: string;
    elementCount: number;
    offscreenElements: {
      aboveCount: number;
      belowCount: number;
      aboveSamples: string[];
      belowSamples: string[];
    };
    hasCanvas: boolean;
    hasWorkspaceCanvas: boolean;
    uiProfile: UiProfile;
    focusedElement: FocusedElementInfo | null;
    quickDomSig: string;
    pageScrollYVal: number;
    pageText: string;
    pageTextMeta: NonNullable<RealBrowserState['pageTextMeta']>;
    scrollProgress: NonNullable<RealBrowserState['scrollProgress']>;
    scrollablePanes: ScrollablePaneInfo[];
    suspectedClosedShadow: boolean;
  }> {
    this.axTargetMap.clear();
    this.linkMap.clear();

    const vp = page.viewportSize() || { width: 1280, height: 800 };

    const evalFastFrame = (
      frame: any,
      offX: number,
      offY: number,
      frameVw: number,
      frameVh: number,
      isMainFrame: boolean,
      extractText: boolean
    ) => {
      return frame.evaluate(
        ({
          offX: fOffX,
          offY: fOffY,
          vw,
          vh,
          isMain,
          wantText,
        }: {
          offX: number;
          offY: number;
          vw: number;
          vh: number;
          isMain: boolean;
          wantText: boolean;
        }) => {
          const w = window as any;
          const fn: any = {};
          if (!w.__aiObsInstalled && document.documentElement) {
            w.__aiObsInstalled = true;
            w.__aiDomEpoch = (w.__aiDomEpoch || 0) + 1;
            w.__aiMajorDomEpoch = (w.__aiMajorDomEpoch || 0) + 1;
            const NOISE_TAGS: Record<string, number> = {
              SVG: 1,
              IMG: 1,
              PICTURE: 1,
              SOURCE: 1,
              VIDEO: 1,
              SCRIPT: 1,
              STYLE: 1,
              LINK: 1,
              META: 1,
              NOSCRIPT: 1,
            };
            fn.bump = (records?: any) => {
              let anyMeaningful = false;
              let anyMajor = false;
              if (Array.isArray(records) && records.length > 0) {
                for (let ri = 0; ri < records.length; ri++) {
                  const rec = records[ri];
                  const t = rec?.target as any;
                  if (!t) {
                    anyMeaningful = true;
                    anyMajor = true;
                    break;
                  }
                  const tTag = t.tagName ? String(t.tagName).toUpperCase() : '';
                  if (t.ownerSVGElement || NOISE_TAGS[tTag]) continue;
                  if (rec.type === 'attributes') {
                    const attr = rec.attributeName;
                    if (attr === 'class') {
                      anyMeaningful = true;
                      const role = t.getAttribute ? String(t.getAttribute('role') || '').toLowerCase() : '';
                      if (
                        tTag === 'DIALOG' ||
                        tTag === 'BUTTON' ||
                        tTag === 'A' ||
                        tTag === 'INPUT' ||
                        tTag === 'SELECT' ||
                        role === 'dialog' ||
                        role === 'menu' ||
                        role === 'listbox' ||
                        role === 'option' ||
                        role === 'combobox' ||
                        role === 'tab' ||
                        role === 'alert'
                      ) {
                        anyMajor = true;
                      }
                    } else {
                      anyMeaningful = true;
                      anyMajor = true;
                    }
                  } else if (rec.type === 'childList') {
                    let hasNonTrivial = false;
                    const added = rec.addedNodes;
                    const removed = rec.removedNodes;
                    if (added) {
                      for (let a = 0; a < added.length; a++) {
                        const an = added[a] as any;
                        if (an.nodeType === 3) {
                          if (an.nodeValue && an.nodeValue.trim()) {
                            hasNonTrivial = true;
                            break;
                          }
                        } else if (an.nodeType === 1) {
                          const at = String(an.tagName || '').toUpperCase();
                          if (!NOISE_TAGS[at]) {
                            hasNonTrivial = true;
                            break;
                          }
                        }
                      }
                    }
                    if (!hasNonTrivial && removed) {
                      for (let r = 0; r < removed.length; r++) {
                        const rn = removed[r] as any;
                        if (rn.nodeType === 3) {
                          if (rn.nodeValue && rn.nodeValue.trim()) {
                            hasNonTrivial = true;
                            break;
                          }
                        } else if (rn.nodeType === 1) {
                          const rt = String(rn.tagName || '').toUpperCase();
                          if (!NOISE_TAGS[rt]) {
                            hasNonTrivial = true;
                            break;
                          }
                        }
                      }
                    }
                    if (hasNonTrivial) {
                      anyMeaningful = true;
                      anyMajor = true;
                    }
                  } else {
                    anyMeaningful = true;
                    anyMajor = true;
                  }
                  if (anyMeaningful && anyMajor) break;
                }
                if (!anyMeaningful) return;
              } else {
                anyMeaningful = true;
                anyMajor = true;
              }
              if (anyMeaningful) w.__aiDomEpoch = (w.__aiDomEpoch || 0) + 1;
              if (anyMajor) w.__aiMajorDomEpoch = (w.__aiMajorDomEpoch || 0) + 1;
            };
            try {
              const obs = new MutationObserver(fn.bump);
              obs.observe(document.documentElement, {
                childList: true,
                subtree: true,
                characterData: true,
                attributes: true,
                attributeFilter: [
                  'class',
                  'hidden',
                  'disabled',
                  'aria-expanded',
                  'aria-selected',
                  'aria-checked',
                  'aria-hidden',
                  'inert',
                  'open',
                  'value',
                ],
              });
              w.__aiObs = obs;
            } catch {}
            document.addEventListener('input', fn.bump, true);
            document.addEventListener('change', fn.bump, true);
            document.addEventListener('toggle', fn.bump, true);
          }

          const refMap = new Map<string, Element>();
          w.__aiRefs = refMap;
          let refSeq = 0;

          const docEl = document.scrollingElement || document.documentElement;
          const body = document.body;
          const docVw = window.innerWidth || vw || 1280;
          const docVh = window.innerHeight || vh || 800;

          const pageScrollY = Math.round(window.scrollY || (docEl ? docEl.scrollTop : 0) || 0);
          const pageScrollHeight = Math.max(docEl ? docEl.scrollHeight : 0, body ? body.scrollHeight : 0, docVh);
          const pageMaxScrollY = Math.max(0, pageScrollHeight - docVh);

          fn.sanitize = (raw: any, maxLen: number): string => {
            if (raw === undefined || raw === null) return '';
            return String(raw)
              .replace(/[\r\n\t]+/g, ' ')
              .replace(/\s+/g, ' ')
              .replace(/"/g, "'")
              .trim()
              .slice(0, maxLen);
          };

          // Detect active visible modal (if any) and determine whether it actually blocks the main page
          let activeModalEl: HTMLElement | null = null;
          let activeModalArea = 0;
          let activeModalRect: DOMRect | null = null;
          let isBlockingModal = false;
          const modalCandidates = document.querySelectorAll('dialog[open], [role="dialog"], [aria-modal="true"]');
          for (let m = 0; m < modalCandidates.length; m++) {
            const mel = modalCandidates[m] as HTMLElement;
            if (mel.closest && mel.closest('[aria-hidden="true"], [inert]')) continue;
            const mcs = window.getComputedStyle(mel);
            if (!mcs || mcs.display === 'none' || mcs.visibility === 'hidden' || Number(mcs.opacity) <= 0 || mcs.pointerEvents === 'none') continue;
            const hasModalContent =
              ((mel.textContent || '').trim().length > 0) ||
              Boolean(mel.querySelector('a, button, input, select, textarea, [role], [contenteditable]'));
            if (!hasModalContent) continue;
            const mr = mel.getBoundingClientRect();
            const mVisW = Math.min(docVw, mr.right) - Math.max(0, mr.left);
            const mVisH = Math.min(docVh, mr.bottom) - Math.max(0, mr.top);
            if (mVisW >= 60 && mVisH >= 40) {
              const area = mVisW * mVisH;
              if (area >= activeModalArea) {
                activeModalArea = area;
                activeModalEl = mel;
                activeModalRect = mr;
              }
            }
          }

          if (activeModalEl && activeModalRect) {
            const vpArea = Math.max(1, docVw * docVh);
            const centerHit = document.elementFromPoint(Math.round(docVw / 2), Math.round(docVh / 2));
            const centerBlocked = Boolean(centerHit && (centerHit === activeModalEl || activeModalEl.contains(centerHit)));
            const mr = activeModalRect;
            const outsidePts: Array<[number, number]> = [];
            if (mr.right < docVw - 40) outsidePts.push([Math.round((mr.right + docVw) / 2), Math.round(docVh / 2)]);
            if (mr.left > 40) outsidePts.push([Math.round(mr.left / 2), Math.round(docVh / 2)]);
            if (mr.bottom < docVh - 40) outsidePts.push([Math.round(docVw / 2), Math.round((mr.bottom + docVh) / 2)]);
            if (mr.top > 40) outsidePts.push([Math.round(docVw / 2), Math.round(mr.top / 2)]);
            let outsidePageHits = 0;
            let outsideBackdropHits = 0;
            for (let op = 0; op < outsidePts.length; op++) {
              const hit = document.elementFromPoint(outsidePts[op][0], outsidePts[op][1]) as HTMLElement | null;
              if (!hit) continue;
              if (hit === activeModalEl || activeModalEl.contains(hit) || hit.tagName === 'DIALOG') {
                outsideBackdropHits++;
                continue;
              }
              const hr = hit.getBoundingClientRect();
              const hcs = window.getComputedStyle(hit);
              const looksLikeFullBackdrop =
                hit !== body &&
                hit !== document.documentElement &&
                hr.width >= docVw * 0.78 &&
                hr.height >= docVh * 0.78 &&
                (hcs.position === 'fixed' || hcs.position === 'absolute') &&
                hit.childElementCount <= 1;
              if (looksLikeFullBackdrop) {
                outsideBackdropHits++;
              } else {
                outsidePageHits++;
              }
            }
            if (outsidePageHits > 0 && activeModalArea < vpArea * 0.85) {
              // Side-peek drawers / non-blocking overlays leave the rest of the workspace interactive
              isBlockingModal = false;
            } else if (activeModalArea >= vpArea * 0.55) {
              isBlockingModal = true;
            } else {
              isBlockingModal = centerBlocked || outsideBackdropHits > 0 || activeModalEl.tagName === 'DIALOG' || activeModalEl.getAttribute('aria-modal') === 'true';
            }
            if (!isBlockingModal) {
              activeModalEl = null;
            }
          }

          // Active element (piercing open shadow roots)
          let deepActiveEl: Element | null = document.activeElement;
          {
            let d = 0;
            while (
              deepActiveEl &&
              (deepActiveEl as HTMLElement).shadowRoot &&
              (deepActiveEl as HTMLElement).shadowRoot!.activeElement &&
              d < 8
            ) {
              d++;
              deepActiveEl = (deepActiveEl as HTMLElement).shadowRoot!.activeElement;
            }
          }

          // Pick primary readable text root before the single-pass DFS (only lock to modal when it truly blocks the viewport)
          let textRoot: HTMLElement | null = isBlockingModal ? activeModalEl : null;
          if (!textRoot && wantText) {
            if (isMain) {
              const mainSelectors = document.querySelectorAll('main, [role="main"], #mw-content-text, .markdown-body, article');
              let bestMain: HTMLElement | null = null;
              let bestScore = -1;
              const bodyTextLen = typeof body?.textContent === 'string' ? body.textContent.trim().length : 0;
              for (let mi = 0; mi < mainSelectors.length; mi++) {
                const cand = mainSelectors[mi] as HTMLElement;
                if (activeModalEl && !isBlockingModal && (cand === activeModalEl || activeModalEl.contains(cand))) continue;
                const ccs = window.getComputedStyle(cand);
                if (!ccs || ccs.display === 'none' || ccs.visibility === 'hidden' || Number(ccs.opacity) <= 0) continue;
                const cr = cand.getBoundingClientRect();
                if (cr.width < Math.min(260, docVw * 0.35) || cr.height < 60) continue;
                const tLen = typeof cand.textContent === 'string' ? cand.textContent.trim().length : 0;
                if (tLen < 160) continue;
                // Avoid locking textRoot onto a single small <article> product/news card
                if (cand.tagName === 'ARTICLE' && cr.width < docVw * 0.48 && cr.height < docVh * 0.65) continue;
                const isPrimaryLandmark = cand.tagName === 'MAIN' || cand.getAttribute('role') === 'main' || cand.id === 'mw-content-text';
                const areaScore = Math.min(docVw * docVh * 4, Math.max(1, cr.width * cr.height)) / 1000;
                const score = (isPrimaryLandmark ? 50000 : 0) + tLen + areaScore;
                if (score > bestScore) {
                  bestScore = score;
                  bestMain = cand;
                }
              }
              if (bestMain && bodyTextLen > 600) {
                const bestLen = typeof bestMain.textContent === 'string' ? bestMain.textContent.trim().length : 0;
                if (bestLen < bodyTextLen * 0.28) {
                  bestMain = null;
                }
              }
              if (bestMain && pageMaxScrollY <= 25) {
                const centerEl = document.elementFromPoint(Math.round(docVw / 2), Math.round(docVh / 2));
                if (centerEl && !bestMain.contains(centerEl)) {
                  const centerPane = centerEl.closest ? (centerEl.closest('div, section, aside, main') as HTMLElement | null) : null;
                  if (centerPane && centerPane.scrollHeight > centerPane.clientHeight + 25) {
                    bestMain = null;
                  }
                }
              }
              textRoot = bestMain || body || (document.documentElement as HTMLElement);
            } else {
              textRoot =
                (document.querySelector('main, [role="main"], article') as HTMLElement | null) ||
                body ||
                (document.documentElement as HTMLElement);
            }
          }

          // Collect walk roots cleanly:
          // - When blocking modal is open: only open popups/portals + modal
          // - Otherwise: include BOTH floating portal overlays/menus AND the full page body (with LIFO walking overlays FIRST)
          const walkRoots: Array<{
            node: Node;
            depth: number;
            cT: number;
            cB: number;
            cL: number;
            cR: number;
            pT: number;
            pB: number;
            pL: number;
            pR: number;
            inModal: boolean;
            suppressed: string;
            inTextRoot: boolean;
            skipUi: boolean;
            inChrome: boolean;
            inHoverReveal: boolean;
            hasInteractiveAncestor: boolean;
          }> = [];
          const portalRootSet = new Set<Element>();
          if (activeModalEl) portalRootSet.add(activeModalEl);

          const PORTAL_OVERLAY_SEL =
            '[role="menu"], [role="listbox"], dialog[open], [role="dialog"], [aria-modal="true"], ' +
            '.notion-overlay-container > div, [data-radix-popper-content-wrapper], [data-floating-ui-portal] > div, ' +
            '.MuiPopover-root > .MuiPaper-root, .ant-popover:not(.ant-popover-hidden), .tippy-box';
          const portalNodes = document.querySelectorAll(PORTAL_OVERLAY_SEL);
          const extraPortalRoots: HTMLElement[] = [];
          let portalOverlayHints = 0;
          for (let p = portalNodes.length - 1; p >= 0; p--) {
            const pel = portalNodes[p] as HTMLElement;
            if (activeModalEl && (pel === activeModalEl || activeModalEl.contains(pel))) continue;
            if (pel.closest && pel.closest('[aria-hidden="true"], [inert]')) continue;
            const pcs = window.getComputedStyle(pel);
            if (!pcs || pcs.display === 'none' || pcs.visibility === 'hidden' || Number(pcs.opacity) <= 0 || pcs.pointerEvents === 'none') continue;
            const pr = pel.getBoundingClientRect();
            const isRoleMenu = pel.getAttribute('role') === 'menu' || pel.getAttribute('role') === 'listbox';
            const minW = isRoleMenu ? 20 : 80;
            const minH = isRoleMenu ? 16 : 36;
            if (pr.width >= minW && pr.height >= minH && pr.bottom > 0 && pr.top < docVh && pr.right > 0 && pr.left < docVw) {
              const hasContent =
                ((pel.textContent || '').trim().length > 0) ||
                Boolean(pel.querySelector('a, button, input, textarea, [role], [contenteditable]'));
              if (!hasContent) continue;
              let nestedInsideQueued = false;
              for (let q = 0; q < extraPortalRoots.length; q++) {
                if (extraPortalRoots[q].contains(pel)) {
                  nestedInsideQueued = true;
                  break;
                }
              }
              if (nestedInsideQueued) continue;
              extraPortalRoots.push(pel);
              portalRootSet.add(pel);
              portalOverlayHints++;
            }
          }
          if (activeModalEl && !isBlockingModal) portalOverlayHints++;

          if (body && (!activeModalEl || !isBlockingModal)) {
            // Push body FIRST so LIFO stack pops activeModalEl & portal overlays first, then body
            walkRoots.push({
              node: body,
              depth: 0,
              cT: 0,
              cB: docVh,
              cL: 0,
              cR: docVw,
              pT: 0,
              pB: docVh,
              pL: 0,
              pR: docVw,
              inModal: false,
              suppressed: '',
              inTextRoot: Boolean(wantText && (!textRoot || textRoot === body || textRoot === document.documentElement)),
              skipUi: false,
              inChrome: false,
              inHoverReveal: false,
              hasInteractiveAncestor: false,
            });
          }

          for (let ep = 0; ep < extraPortalRoots.length; ep++) {
            walkRoots.push({
              node: extraPortalRoots[ep],
              depth: 0,
              cT: 0,
              cB: docVh,
              cL: 0,
              cR: docVw,
              pT: 0,
              pB: docVh,
              pL: 0,
              pR: docVw,
              inModal: true,
              suppressed: '',
              inTextRoot: false,
              skipUi: false,
              inChrome: !isBlockingModal,
              inHoverReveal: false,
              hasInteractiveAncestor: false,
            });
          }

          if (activeModalEl) {
            walkRoots.push({
              node: activeModalEl,
              depth: 0,
              cT: 0,
              cB: docVh,
              cL: 0,
              cR: docVw,
              pT: 0,
              pB: docVh,
              pL: 0,
              pR: docVw,
              inModal: true,
              suppressed: '',
              inTextRoot: Boolean(wantText && isBlockingModal),
              skipUi: false,
              inChrome: !isBlockingModal,
              inHoverReveal: false,
              hasInteractiveAncestor: false,
            });
          }

          const SKIP_TAGS: Record<string, number> = {
            HEAD: 1,
            SCRIPT: 1,
            STYLE: 1,
            NOSCRIPT: 1,
            TEMPLATE: 1,
            META: 1,
            LINK: 1,
            BR: 1,
            HR: 1,
            TITLE: 1,
            DESC: 1,
            OPTION: 1,
            OPTGROUP: 1,
            COLGROUP: 1,
            COL: 1,
            DEFS: 1,
            CLIPPATH: 1,
            LINEARGRADIENT: 1,
            RADIALGRADIENT: 1,
            STOP: 1,
            MASK: 1,
            SYMBOL: 1,
          };

          const SVG_INNER: Record<string, number> = {
            PATH: 1,
            CIRCLE: 1,
            RECT: 1,
            LINE: 1,
            POLYGON: 1,
            POLYLINE: 1,
            ELLIPSE: 1,
            USE: 1,
            G: 1,
            TSPAN: 1,
          };

          const CONTAINER_SCROLL_TAGS: Record<string, number> = {
            DIV: 1,
            SECTION: 1,
            MAIN: 1,
            ASIDE: 1,
            NAV: 1,
            UL: 1,
            OL: 1,
            ARTICLE: 1,
            DIALOG: 1,
            FORM: 1,
          };

          const NATIVE_INTERACTIVE_ROLES: Record<string, string> = {
            button: 'button',
            link: 'link',
            textbox: 'textbox',
            searchbox: 'searchbox',
            combobox: 'combobox',
            listbox: 'listbox',
            option: 'option',
            checkbox: 'checkbox',
            radio: 'radio',
            switch: 'switch',
            tab: 'tab',
            menuitem: 'menuitem',
            menuitemcheckbox: 'menuitemcheckbox',
            menuitemradio: 'menuitemradio',
            treeitem: 'treeitem',
            slider: 'slider',
            spinbutton: 'spinbutton',
          };

          const LEAF_INTERACTIVE_ROLES: Record<string, number> = {
            button: 1,
            link: 1,
            searchbox: 1,
            checkbox: 1,
            radio: 1,
            switch: 1,
            tab: 1,
            menuitem: 1,
            menuitemcheckbox: 1,
            menuitemradio: 1,
            option: 1,
            slider: 1,
            spinbutton: 1,
            treeitem: 1,
            canvas: 1,
          };

          const PANE_LOC_OFFSETS = [
            [0.5, 0.5],
            [0.5, 0.3],
            [0.5, 0.72],
            [0.28, 0.5],
            [0.72, 0.5],
          ];

          const rawPanes: Array<{
            label: string;
            x: number;
            y: number;
            width: number;
            height: number;
            scrollY: number;
            maxScrollY: number;
            scrollHeight: number;
            clientHeight: number;
            percent: number;
            canScrollUp: boolean;
            canScrollDown: boolean;
            inModal: boolean;
            inIframe: boolean;
            area: number;
          }> = [];
          let modalPane: (typeof rawPanes)[number] | null = null;
          let largestInnerPane: (typeof rawPanes)[number] | null = null;

          const entries: Array<
            | {
                kind: 'el';
                depth: number;
                refKey: string;
                role: string;
                name: string;
                value?: string;
                url?: string;
                x: number;
                y: number;
                priority: number;
                isCanvas?: boolean;
                area: number;
                inModal?: boolean;
                inSidebar?: boolean;
                extras: string[];
              }
            | {
                kind: 'line';
                text: string;
                isTextLine?: boolean;
              }
          > = [];

          const seenCenters: Array<{ x: number; y: number; el: Element; nameLower: string; priority: number; entryIdx: number }> = [];
          const MAX_VIEWPORT_ELS = isMain ? 320 : 90;
          const RESERVED_WORKSPACE_SLOTS = isMain ? 30 : 0;
          const GENERAL_VIEWPORT_CAP = MAX_VIEWPORT_ELS - RESERVED_WORKSPACE_SLOTS;
          const MAX_CHROME_INTERACTIVE = isMain ? 120 : 90;
          const MAX_FRAME_ENTRIES = isMain ? 520 : 140;
          let emittedInteractive = 0;
          let hoverRevealEmitted = 0;
          const MAX_HOVER_REVEAL = isMain ? 60 : 20;
          let chromeInteractive = 0;
          const overflowChromeEntries: typeof entries = [];
          let textLineCount = 0;
          let offscreenAboveCount = 0;
          let offscreenBelowCount = 0;
          const offscreenAboveSamples: string[] = [];
          const offscreenBelowSamples: string[] = [];
          const seenOffAbove = new Set<string>();
          const seenOffBelow = new Set<string>();
          let hasCanvas = false;
          let hasWorkspaceCanvas = false;
          let canvasCount = 0;
          let maxCanvasArea = 0;
          let maxCanvasRect: { x: number; y: number; width: number; height: number } | null = null;
          let canvasCursor = '';
          let largeSvgChartCount = 0;
          let gridRoleCount = 0;
          let formulaNameHints = 0;
          let largestContentEditableArea = 0;
          let contentEditableCount = 0;
          let blockEditorHints = 0;
          if (document.querySelectorAll('[data-block-id]').length >= 3) blockEditorHints += 2;
          if (document.querySelector('.ProseMirror, [data-slate-editor="true"], [data-lexical-editor="true"], .notion-page-content, .bn-editor')) {
            blockEditorHints += 2;
          }
          let saasViewHints = 0;
          let sidebarSplitDetected = false;
          if (isMain && docVw >= 900) {
            const sideNodes = document.querySelectorAll('aside, nav, [role="tree"], [class*="sidebar" i], [id*="sidebar" i], .notion-sidebar');
            for (let si = 0; si < sideNodes.length && si < 12; si++) {
              const sEl = sideNodes[si] as HTMLElement;
              const sr = sEl.getBoundingClientRect();
              if (sr.width >= 120 && sr.width <= 370 && sr.height >= 260 && sr.left <= 60 && sEl.querySelectorAll('a, button, [role="treeitem"], [role="button"]').length >= 3) {
                sidebarSplitDetected = true;
                break;
              }
            }
          }
          const tableCols: Array<{ left: number; right: number; bottom: number; label: string; tableRoot: HTMLElement | null }> = [];
          if (isMain) {
            const colNodes = document.querySelectorAll('[role="columnheader"], thead th, .notion-table-view-header-cell');
            for (let ci = 0; ci < colNodes.length && ci < 40; ci++) {
              const cel = colNodes[ci] as HTMLElement;
              const cr = cel.getBoundingClientRect();
              if (cr.width >= 20 && cr.height >= 12 && cr.bottom > 0 && cr.top < docVh) {
                const clbl = fn.sanitize(cel.getAttribute('aria-label') || cel.textContent || '', 36);
                if (clbl && !/^(?:property|column|header|select\s+all)$/i.test(clbl)) {
                  const tRoot = cel.closest('[role="grid"], [role="table"], table, .notion-table-view, .notion-collection-view-body') as HTMLElement | null;
                  tableCols.push({ left: cr.left, right: cr.right, bottom: cr.bottom, label: clbl, tableRoot: tRoot });
                }
              }
            }
            if (tableCols.length === 0) {
              const samplePropCells = document.querySelectorAll('[aria-label="property value"]');
              for (let pi = 0; pi < samplePropCells.length && pi < 12; pi++) {
                const pEl = samplePropCells[pi] as HTMLElement;
                const pr = pEl.getBoundingClientRect();
                if (pr.width < 20 || pr.height < 10 || pr.top < 30 || pr.bottom > docVh) continue;
                const probeX = Math.max(1, Math.min(docVw - 1, Math.round(pr.left + Math.min(pr.width * 0.5, 40))));
                for (const dy of [18, 34, 52]) {
                  const probeY = Math.round(pr.top - dy);
                  if (probeY < 2) continue;
                  const hit = document.elementFromPoint(probeX, probeY) as HTMLElement | null;
                  if (!hit) continue;
                  let rowCand: HTMLElement | null = hit;
                  for (let up = 0; up < 5 && rowCand && rowCand !== body; up++) {
                    if (rowCand.childElementCount >= 2) {
                      const rr = rowCand.getBoundingClientRect();
                      if (rr.width >= 240 && rr.height >= 18 && rr.height <= 64 && rr.bottom <= pr.top + 8) {
                        let tRoot: HTMLElement | null =
                          (rowCand.closest('[role="grid"], [role="table"], table, .notion-table-view, .notion-collection-view, .notion-collection-view-body') as HTMLElement | null) ||
                          (rowCand.parentElement && rowCand.parentElement !== body ? rowCand.parentElement : null);
                        while (tRoot && tRoot !== body && !tRoot.contains(pEl)) {
                          tRoot = tRoot.parentElement;
                        }
                        if (tRoot === body) tRoot = null;
                        for (let kc = 0; kc < rowCand.children.length && kc < 30; kc++) {
                          const hc = rowCand.children[kc] as HTMLElement;
                          const hr = hc.getBoundingClientRect();
                          if (hr.width >= 24 && hr.height >= 12) {
                            const hlbl = fn.sanitize(hc.getAttribute('aria-label') || hc.textContent || '', 36);
                            if (hlbl && !/^(?:property|property\s+value|column|header|select\s+all|\+|new)$/i.test(hlbl)) {
                              tableCols.push({ left: hr.left, right: hr.right, bottom: hr.bottom, label: hlbl, tableRoot: tRoot });
                            }
                          }
                        }
                        break;
                      }
                    }
                    rowCand = rowCand.parentElement;
                  }
                  if (tableCols.length > 0) break;
                }
                if (tableCols.length > 0) break;
              }
            }
          }
          let richToolbarHints = 0;
          let drawingToolHints = 0;
          let zoomPercentHints = 0;
          let filterControlHints = 0;
          let visibleIframeCount = 0;
          let visitedElements = 0;
          const collectedHrefs: string[] = [];

          fn.getLabelledByText = (el: HTMLElement): string => {
            const ids = (el.getAttribute('aria-labelledby') || '').trim();
            if (!ids) return '';
            const root = el.getRootNode ? (el.getRootNode() as Document | ShadowRoot) : document;
            const parts: string[] = [];
            for (const id of ids.split(/\s+/)) {
              const target =
                (root && typeof (root as ShadowRoot).getElementById === 'function'
                  ? (root as ShadowRoot).getElementById(id)
                  : null) || document.getElementById(id);
              if (target) {
                const t = (target.textContent || '').trim();
                if (t) parts.push(t);
              }
            }
            return parts.join(' ').trim();
          };

          fn.getAccessibleName = (el: HTMLElement, role: string, isSubmitBtn: boolean): string => {
            const rawAria = (el.getAttribute('aria-label') || '').trim();
            const isGenericPlaceholderAria = /^(?:property\s+value|cell|checkbox|radio|switch|button|icon(?:\s+button)?|empty|value)$/i.test(rawAria);
            if (rawAria && !isGenericPlaceholderAria) return fn.sanitize(rawAria, 100);

            const labelledBy = fn.getLabelledByText(el);
            if (labelledBy) return fn.sanitize(labelledBy, 100);

            const tag = el.tagName;
            if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
              const labels = (el as HTMLInputElement).labels;
              if (labels && labels.length > 0) {
                const lParts: string[] = [];
                for (let i = 0; i < labels.length; i++) {
                  const lt = (labels[i].textContent || '').trim();
                  if (lt) lParts.push(lt);
                }
                const joined = lParts.join(' ').trim();
                if (joined) return fn.sanitize(joined, 100);
              }
              if (isSubmitBtn) {
                const v = (el as HTMLInputElement).value || el.getAttribute('value');
                if (v && v.trim()) return fn.sanitize(v, 100);
              }
              const ph = el.getAttribute('placeholder');
              if (ph && ph.trim()) return fn.sanitize(ph, 100);
              const ti = el.getAttribute('title');
              if (ti && ti.trim()) return fn.sanitize(ti, 100);
              const nm = el.getAttribute('name');
              if (nm && nm.trim()) return fn.sanitize(nm, 100);
              if (tag === 'INPUT') {
                const it = String((el as HTMLInputElement).type || 'text').toLowerCase();
                return fn.sanitize(it || 'text input', 60);
              }
              return tag === 'SELECT' ? 'Select' : 'Text input';
            }

            if (role === 'canvas') {
              return fn.sanitize(el.getAttribute('title') || el.id || 'Drawing Canvas', 80);
            }

            const title = el.getAttribute('title');
            const ph = el.getAttribute('placeholder');
            let txt = el.textContent || '';
            if ((!txt || !txt.trim()) && el.childElementCount > 0) {
              const altImg = el.querySelector('img[alt], [aria-label], [title]');
              if (altImg) {
                txt = altImg.getAttribute('alt') || altImg.getAttribute('aria-label') || altImg.getAttribute('title') || '';
              } else {
                const svgTitle = el.querySelector('svg title');
                if (svgTitle && svgTitle.textContent) txt = svgTitle.textContent;
              }
            }
            if (txt && txt.trim()) return fn.sanitize(txt, 100);
            if (ph && ph.trim()) return fn.sanitize(ph, 100);
            if (title && title.trim()) return fn.sanitize(title, 100);
            const dataTooltip =
              el.getAttribute('data-tooltip') ||
              el.getAttribute('data-original-title') ||
              el.getAttribute('data-tooltip-content') ||
              el.getAttribute('data-tip') ||
              el.getAttribute('data-label') ||
              el.getAttribute('aria-description');
            if (dataTooltip && dataTooltip.trim()) return fn.sanitize(dataTooltip, 100);
            const descIds = (el.getAttribute('aria-describedby') || '').trim();
            if (descIds) {
              const root = el.getRootNode ? (el.getRootNode() as Document | ShadowRoot) : document;
              for (const did of descIds.split(/\s+/)) {
                const dEl = (root && typeof (root as ShadowRoot).getElementById === 'function' ? (root as ShadowRoot).getElementById(did) : null) || document.getElementById(did);
                if (dEl && dEl.textContent && dEl.textContent.trim()) {
                  return fn.sanitize(dEl.textContent, 100);
                }
              }
            }
            if (el.parentElement && el.parentElement.childElementCount <= 2) {
              const pTip = el.parentElement.getAttribute('title') || el.parentElement.getAttribute('data-tooltip') || el.parentElement.getAttribute('aria-label');
              if (pTip && pTip.trim() && !/^(?:property\s+value|cell|checkbox|button|icon)$/i.test(pTip.trim())) {
                return fn.sanitize(pTip, 100);
              }
            }
            const svgEl = el.querySelector?.('svg');
            const svgUseHref = svgEl?.querySelector?.('use')?.getAttribute('href') || svgEl?.querySelector?.('use')?.getAttribute('xlink:href') || '';
            const iconHintSrc =
              el.getAttribute('data-testid') ||
              el.getAttribute('data-icon') ||
              el.getAttribute('name') ||
              svgEl?.getAttribute('data-icon') ||
              svgEl?.getAttribute('aria-label') ||
              svgEl?.getAttribute('name') ||
              (svgUseHref ? svgUseHref.split('#').pop() || '' : '') ||
              (typeof svgEl?.getAttribute('class') === 'string' ? svgEl.getAttribute('class') : '') ||
              '';
            if (iconHintSrc) {
              const cleanedHint = iconHintSrc
                .replace(/\b(?:lucide|icon|svg|btn|button|notion|inline|flex|block|w-\d+|h-\d+|text-\w+)\b/gi, ' ')
                .replace(/[-_]+/g, ' ')
                .replace(/\s+/g, ' ')
                .trim();
              if (cleanedHint && cleanedHint.length >= 2 && cleanedHint.length <= 45 && !/^[0-9a-f]{6,}$/i.test(cleanedHint)) {
                return fn.sanitize(cleanedHint, 60);
              }
            }
            return rawAria ? fn.sanitize(rawAria, 100) : '';
          };

          fn.isElementUnoccluded = (
            el: HTMLElement,
            r: DOMRect,
            cT: number,
            cB: number,
            cL: number,
            cR: number,
            allowHoverFallthrough = false
          ): { ok: boolean; cx: number; cy: number } => {
            const visL = Math.max(0, cL, r.left);
            const visR = Math.min(docVw, cR, r.right);
            const visT = Math.max(0, cT, r.top);
            const visB = Math.min(docVh, cB, r.bottom);
            if (visR - visL < 4 || visB - visT < 4) return { ok: false, cx: 0, cy: 0 };

            const lcX = Math.max(1, Math.min(docVw - 1, Math.round((visL + visR) / 2)));
            const lcY = Math.max(1, Math.min(docVh - 1, Math.round((visT + visB) / 2)));
            const visW = visR - visL;
            const visH = visB - visT;
            const probePts: Array<[number, number]> = [
              [lcX, lcY],
              [Math.max(1, Math.min(docVw - 1, Math.round(visL + visW * 0.25))), lcY],
              [Math.max(1, Math.min(docVw - 1, Math.round(visL + visW * 0.75))), lcY],
              [lcX, Math.max(1, Math.min(docVh - 1, Math.round(visT + visH * 0.25)))],
              [lcX, Math.max(1, Math.min(docVh - 1, Math.round(visT + visH * 0.75)))],
            ];
            const rootNode = el.getRootNode ? (el.getRootNode() as Document | ShadowRoot) : document;
            const elArea = Math.max(1, r.width * r.height);

            for (let s = 0; s < probePts.length; s++) {
              const sx = probePts[s][0];
              const sy = probePts[s][1];
              let hit: Element | null = null;
              try {
                hit =
                  (rootNode && typeof (rootNode as ShadowRoot).elementFromPoint === 'function'
                    ? (rootNode as ShadowRoot).elementFromPoint(sx, sy)
                    : null) || document.elementFromPoint(sx, sy);
              } catch {}
              if (!hit) continue;

              let ok = false;
              const hitLabel = hit.tagName === 'LABEL' ? (hit as HTMLLabelElement) : (hit.closest ? (hit.closest('label') as HTMLLabelElement | null) : null);
              if (hit === el || el.contains(hit)) {
                ok = true;
              } else if (hitLabel && (hitLabel.control === el || (el.id && hitLabel.getAttribute('for') === el.id))) {
                ok = true;
              } else if (hit.contains(el)) {
                if (allowHoverFallthrough) {
                  ok = true;
                } else {
                  const hr = hit.getBoundingClientRect();
                  ok = hr.width * hr.height <= elArea * 2.8 && hr.width <= r.width * 2.0 + 28 && hr.height <= r.height * 2.0 + 28;
                }
              } else if (el.parentElement && el.parentElement.contains(hit)) {
                if (allowHoverFallthrough) {
                  ok = true;
                } else {
                  const pr = el.parentElement.getBoundingClientRect();
                  ok = pr.width <= r.width * 2.0 + 28 && pr.height <= r.height * 2.0 + 28;
                }
              } else if (allowHoverFallthrough) {
                const hitOverlay: Element | null =
                  typeof hit.closest === 'function'
                    ? hit.closest(
                        '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [aria-modal="true"], .notion-overlay-container, [data-radix-popper-content-wrapper], [data-floating-ui-portal], .MuiPopover-root, .ant-popover, .tippy-box'
                      )
                    : null;
                if (!hitOverlay || hitOverlay.contains(el)) {
                  let anc: HTMLElement | null = el.parentElement;
                  for (let up = 0; up < 4 && anc && anc !== body && anc !== document.documentElement; up++) {
                    if (anc.contains(hit)) {
                      const ar = anc.getBoundingClientRect();
                      if (ar.height <= 260 && ar.width <= docVw * 0.96) {
                        ok = true;
                      }
                      break;
                    }
                    anc = anc.parentElement;
                  }
                }
              }

              if (ok) {
                const maxW = isMain ? 1279 : Math.max(1, Math.round(docVw + fOffX - 1));
                const maxH = isMain ? 799 : Math.max(1, Math.round(docVh + fOffY - 1));
                return {
                  ok: true,
                  cx: Math.max(1, Math.min(isMain ? vw - 1 : maxW, Math.round(sx + fOffX))),
                  cy: Math.max(1, Math.min(isMain ? vh - 1 : maxH, Math.round(sy + fOffY))),
                };
              }
            }
            return { ok: false, cx: 0, cy: 0 };
          };

          // Single-pass DFS across active roots (pierces open Shadow DOMs & collects scroll-anchored pageText)
          const MAX_WINDOW_CHARS = 4200;
          const TEXT_SKIP: Record<string, number> = {
            SCRIPT: 1,
            STYLE: 1,
            NOSCRIPT: 1,
            TEMPLATE: 1,
            SVG: 1,
            CANVAS: 1,
            TEXTAREA: 1,
            SELECT: 1,
            OPTION: 1,
            HEAD: 1,
          };
          const BLOCK_SEL =
            'p, div, li, h1, h2, h3, h4, h5, h6, tr, section, article, header, footer, blockquote, pre, dd, dt, summary, figcaption, main, aside';
          const INTERACTIVE_DESC_SEL =
            'a, button, input, select, textarea, [role="button"], [role="link"], [role="textbox"], [role="checkbox"], [role="menuitem"], [contenteditable="true"], [contenteditable="plaintext-only"], [tabindex="0"]';

          let aboveChars = 0;
          let inViewportText = '';
          let belowViewportText = '';
          let remainingBelowChars = 0;
          let lastInViewBlock: Element | null = null;
          let lastBelowBlock: Element | null = null;
          let visitedTextNodes = 0;
          const textRange = wantText ? document.createRange() : null;
          const parentZoneCache = new WeakMap<Element, number>(); // 1=above, 2=inView, 3=below, 4=skipHoriz, 5=straddle
          const PRUNE_CONTAINER_TAGS: Record<string, number> = {
            DIV: 1,
            SECTION: 1,
            ARTICLE: 1,
            LI: 1,
            UL: 1,
            OL: 1,
            TR: 1,
            ASIDE: 1,
            FOOTER: 1,
          };
          const OFFSCREEN_INT_SEL = 'a[href],button,input:not([type="hidden"]),select,textarea,[role="button"],[role="link"]';

          const dfsStack = [...walkRoots];
          while (dfsStack.length > 0 && visitedElements < 45000) {
            const cur = dfsStack.pop()!;
            const node = cur.node;

            if (node.nodeType === 11) {
              // ShadowRoot: push children in reverse for pre-order traversal
              const sKids = node.childNodes;
              for (let k = sKids.length - 1; k >= 0; k--) {
                dfsStack.push({
                  node: sKids[k],
                  depth: cur.depth,
                  cT: cur.cT,
                  cB: cur.cB,
                  cL: cur.cL,
                  cR: cur.cR,
                  pT: cur.pT,
                  pB: cur.pB,
                  pL: cur.pL,
                  pR: cur.pR,
                  inModal: cur.inModal,
                  suppressed: cur.suppressed,
                  inTextRoot: cur.inTextRoot,
                  skipUi: cur.skipUi,
                  inChrome: cur.inChrome,
                  inHoverReveal: cur.inHoverReveal,
                  hasInteractiveAncestor: cur.hasInteractiveAncestor,
                });
              }
              continue;
            }

            if (node.nodeType === 3) {
              if (wantText && cur.inTextRoot && textRange && remainingBelowChars < 4000 && visitedTextNodes < 9000) {
                const rawVal = node.nodeValue;
                if (rawVal) {
                  const txt = rawVal.replace(/\s+/g, ' ').trim();
                  if (txt) {
                    visitedTextNodes++;
                    const parentEl = node.parentElement;
                    if (parentEl && !TEXT_SKIP[parentEl.tagName]) {
                      let zone = parentZoneCache.get(parentEl) || 0;
                      if (zone === 0) {
                        const pr = parentEl.getBoundingClientRect();
                        if (pr.width < 2 && pr.height < 2) {
                          zone = 5;
                        } else if (pr.right <= cur.cL + 1 || pr.left >= cur.cR - 1) {
                          zone = 4;
                        } else if (pr.bottom <= cur.cT + 2) {
                          zone = 1;
                        } else if (pr.top >= cur.cB - 2) {
                          zone = 3;
                        } else if (pr.top >= cur.cT && pr.bottom <= cur.cB - 2) {
                          zone = 2;
                        } else {
                          zone = 5;
                        }
                        parentZoneCache.set(parentEl, zone);
                      }

                      if (zone === 4) {
                        // horizontally clipped
                      } else if (zone === 1) {
                        aboveChars += txt.length + 1;
                      } else if (zone === 2 || zone === 3) {
                        const blockEl = (parentEl.closest ? parentEl.closest(BLOCK_SEL) : null) || parentEl;
                        const totalCollected = inViewportText.length + belowViewportText.length;
                        if (zone === 2) {
                          if (inViewportText.length < MAX_WINDOW_CHARS) {
                            const sep = !inViewportText
                              ? ''
                              : blockEl !== lastInViewBlock
                                ? '\n'
                                : /^[,.;:!?)\]}]/.test(txt)
                                  ? ''
                                  : ' ';
                            inViewportText += sep + txt;
                            lastInViewBlock = blockEl;
                          } else {
                            remainingBelowChars += txt.length + 1;
                          }
                        } else {
                          if (totalCollected < MAX_WINDOW_CHARS) {
                            const sep = !belowViewportText
                              ? ''
                              : blockEl !== lastBelowBlock
                                ? '\n'
                                : /^[,.;:!?)\]}]/.test(txt)
                                  ? ''
                                  : ' ';
                            belowViewportText += sep + txt;
                            lastBelowBlock = blockEl;
                          } else {
                            remainingBelowChars += txt.length + 1;
                          }
                        }
                      } else {
                        textRange.selectNodeContents(node);
                        const tr = textRange.getBoundingClientRect();
                        if (tr.width >= 2 || tr.height >= 2) {
                          if (tr.right > cur.cL + 1 && tr.left < cur.cR - 1) {
                            if (tr.bottom <= cur.cT + 2) {
                              aboveChars += txt.length + 1;
                            } else {
                              const blockEl = (parentEl.closest ? parentEl.closest(BLOCK_SEL) : null) || parentEl;
                              const totalCollected = inViewportText.length + belowViewportText.length;
                              if (tr.top < cur.cB - 2) {
                                if (inViewportText.length < MAX_WINDOW_CHARS) {
                                  const sep = !inViewportText
                                    ? ''
                                    : blockEl !== lastInViewBlock
                                      ? '\n'
                                      : /^[,.;:!?)\]}]/.test(txt)
                                        ? ''
                                        : ' ';
                                  inViewportText += sep + txt;
                                  lastInViewBlock = blockEl;
                                } else {
                                  remainingBelowChars += txt.length + 1;
                                }
                              } else {
                                if (totalCollected < MAX_WINDOW_CHARS) {
                                  const sep = !belowViewportText
                                    ? ''
                                    : blockEl !== lastBelowBlock
                                      ? '\n'
                                      : /^[,.;:!?)\]}]/.test(txt)
                                        ? ''
                                        : ' ';
                                  belowViewportText += sep + txt;
                                  lastBelowBlock = blockEl;
                                } else {
                                  remainingBelowChars += txt.length + 1;
                                }
                              }
                            }
                          }
                        }
                      }
                    }
                  }
                }
              }
              continue;
            }

            if (node.nodeType !== 1) continue;
            const el = node as HTMLElement;
            // Avoid duplicating modal/portal subtrees when walking document.body
            if (!cur.inModal && portalRootSet.has(el)) continue;
            const tag = el.tagName;
            if (!tag || SKIP_TAGS[tag] || SVG_INNER[tag]) continue;

            visitedElements++;

            if ((el as any).hidden === true || el.getAttribute('aria-hidden') === 'true' || el.hasAttribute('inert')) continue;
            if (el.style && el.style.display === 'none') continue;

            const isCanvas = tag === 'CANVAS';
            const tagLower = tag.toLowerCase();
            const roleAttr = (el.getAttribute('role') || '').toLowerCase();
            const isInputTag = tag === 'INPUT';
            const inputType = isInputTag ? String((el as HTMLInputElement).type || 'text').toLowerCase() : '';
            if (isInputTag && inputType === 'hidden') continue;

            const cs = window.getComputedStyle(el);
            if (!cs || cs.display === 'none') continue;
            const selfOpacityZero = Number(cs.opacity) <= 0;
            const selfVisHidden = cs.visibility === 'hidden' || cs.visibility === 'collapse';

            let rectCache: DOMRect | null = null;
            const isHoverHiddenNode = cur.inHoverReveal || ((selfOpacityZero || selfVisHidden) && !isInputTag);
            if ((selfOpacityZero || selfVisHidden) && !isInputTag) {
              // Skip closed overlays, dropdowns, tooltips, modals, tabpanels, .sr-only, and large backdrops;
              // allow compact row/block hover-reveal containers so their interactive buttons surface directly in AXT.
              const hidStateClosed =
                el.getAttribute('data-state') === 'closed' ||
                el.getAttribute('data-open') === 'false' ||
                tag === 'DIALOG' ||
                roleAttr === 'menu' ||
                roleAttr === 'listbox' ||
                roleAttr === 'dialog' ||
                roleAttr === 'alertdialog' ||
                roleAttr === 'tooltip' ||
                roleAttr === 'tabpanel' ||
                el.getAttribute('aria-modal') === 'true';
              if (hidStateClosed) continue;

              const hidClsId = `${typeof el.className === 'string' ? el.className : ''} ${el.id || ''}`;
              if (/\b(?:tooltip|popover|dropdown-?menu|context-?menu|modal|dialog|drawer|backdrop|toast|snackbar|tippy)\b/i.test(hidClsId)) {
                continue;
              }
              if (cs.clip === 'rect(0px, 0px, 0px, 0px)' || (cs.clipPath && cs.clipPath.includes('inset(50%)'))) {
                continue;
              }
              if (cs.display !== 'contents') {
                const hr = (rectCache = el.getBoundingClientRect());
                const isCompactBarOrRail = hr.height <= 260 || (hr.width <= 140 && hr.height <= docVh * 0.85);
                if (
                  hr.width < 6 ||
                  hr.height < 6 ||
                  hr.width > docVw * 0.8 ||
                  !isCompactBarOrRail ||
                  hr.bottom <= Math.min(cur.cT, cur.pT) + 1 ||
                  hr.top >= Math.max(cur.cB, cur.pB) - 1 ||
                  hr.right <= Math.min(cur.cL, cur.pL) + 1 ||
                  hr.left >= Math.max(cur.cR, cur.pR) - 1
                ) {
                  continue;
                }
              }
            }
            if (
              PRUNE_CONTAINER_TAGS[tag] &&
              !cur.inModal &&
              !el.shadowRoot &&
              el.childElementCount >= 2 &&
              cs.position !== 'fixed' &&
              cs.position !== 'sticky' &&
              !roleAttr
            ) {
              const pr = (rectCache = el.getBoundingClientRect());
              if (pr.height >= 24 && pr.width > 0) {
                if (pr.bottom <= cur.cT - 120) {
                  offscreenAboveCount += el.querySelectorAll(OFFSCREEN_INT_SEL).length;
                  if (wantText && cur.inTextRoot) {
                    aboveChars += Math.min(2500, (el.textContent || '').trim().length);
                  }
                  continue;
                }
                if (
                  pr.top >= cur.cB + 120 &&
                  offscreenBelowSamples.length >= 6 &&
                  (!wantText || !cur.inTextRoot || remainingBelowChars >= 4000 || inViewportText.length + belowViewportText.length >= MAX_WINDOW_CHARS)
                ) {
                  offscreenBelowCount += el.querySelectorAll(OFFSCREEN_INT_SEL).length;
                  if (wantText && cur.inTextRoot) {
                    remainingBelowChars += Math.min(2500, (el.textContent || '').trim().length);
                  }
                  continue;
                }
              }
            }

            if (isMain && tag === 'IFRAME' && !selfVisHidden && !isHoverHiddenNode && cs.pointerEvents !== 'none') {
              const er = rectCache || (rectCache = el.getBoundingClientRect());
              if (
                er.width >= 50 &&
                er.height >= 30 &&
                er.bottom > 4 &&
                er.top < docVh - 4 &&
                er.right > 4 &&
                er.left < docVw - 4
              ) {
                visibleIframeCount++;
              }
            }

            // Update overflow clip bounds top-down (separate flow clip vs positioned clip so CSS position:absolute escapes static overflow:hidden!)
            let nT = cur.cT;
            let nB = cur.cB;
            let nL = cur.cL;
            let nR = cur.cR;
            let npT = cur.pT;
            let npB = cur.pB;
            let npL = cur.pL;
            let npR = cur.pR;
            let nInModal = cur.inModal || tag === 'DIALOG' || roleAttr === 'dialog' || roleAttr === 'alertdialog' || el.getAttribute('aria-modal') === 'true';

            if (cs.position === 'fixed') {
              nT = 0;
              nB = docVh;
              nL = 0;
              nR = docVw;
              npT = 0;
              npB = docVh;
              npL = 0;
              npR = docVw;
            }

            if (el !== document.documentElement && el !== body) {
              const oy = (cs.overflowY || '').toLowerCase();
              const ox = (cs.overflowX || '').toLowerCase();
              const clipsY = oy === 'auto' || oy === 'scroll' || oy === 'overlay' || oy === 'hidden' || oy === 'clip';
              const clipsX = ox === 'auto' || ox === 'scroll' || ox === 'overlay' || ox === 'hidden' || ox === 'clip';
              if (clipsY || clipsX) {
                const er = rectCache || (rectCache = el.getBoundingClientRect());
                if (er.width <= 0 || er.height <= 0) continue;
                if (clipsY) {
                  nT = Math.max(nT, er.top);
                  nB = Math.min(nB, er.bottom);
                  if (cs.position !== 'static' || oy === 'clip') {
                    npT = Math.max(npT, er.top);
                    npB = Math.min(npB, er.bottom);
                  }
                }
                if (clipsX) {
                  nL = Math.max(nL, er.left);
                  nR = Math.min(nR, er.right);
                  if (cs.position !== 'static' || ox === 'clip') {
                    npL = Math.max(npL, er.left);
                    npR = Math.min(npR, er.right);
                  }
                }
              }

              // Scrollable inner pane discovery (in the same single pass!)
              if (
                !cur.skipUi &&
                !selfVisHidden &&
                !isHoverHiddenNode &&
                rawPanes.length < 16 &&
                (oy === 'auto' || oy === 'scroll' || oy === 'overlay') &&
                (CONTAINER_SCROLL_TAGS[tag] || el.clientHeight >= 60) &&
                el.clientHeight >= 60 &&
                el.scrollHeight > el.clientHeight + 20
              ) {
                const r = rectCache || (rectCache = el.getBoundingClientRect());
                if (r.width >= 110 && r.height >= 75) {
                  const visL = Math.max(0, r.left);
                  const visR = Math.min(docVw, r.right);
                  const visT = Math.max(0, r.top);
                  const visB = Math.min(docVh, r.bottom);
                  if (visR - visL >= 100 && visB - visT >= 60) {
                    let safeX = Math.max(1, Math.min(docVw - 1, Math.round((visL + visR) / 2)));
                    let safeY = Math.max(1, Math.min(docVh - 1, Math.round((visT + visB) / 2)));
                    let foundUnoccluded = false;
                    const elRoot = el.getRootNode ? el.getRootNode() : document;
                    for (let c = 0; c < PANE_LOC_OFFSETS.length; c++) {
                      const tx = Math.max(1, Math.min(docVw - 1, Math.round(visL + (visR - visL) * PANE_LOC_OFFSETS[c][0])));
                      const ty = Math.max(1, Math.min(docVh - 1, Math.round(visT + (visB - visT) * PANE_LOC_OFFSETS[c][1])));
                      const hit = document.elementFromPoint(tx, ty);
                      if (
                        hit &&
                        (hit === el ||
                          el.contains(hit) ||
                          (elRoot instanceof ShadowRoot && elRoot.host && (hit === elRoot.host || elRoot.host.contains(hit))))
                      ) {
                        safeX = tx;
                        safeY = ty;
                        foundUnoccluded = true;
                        break;
                      }
                    }
                    if (!foundUnoccluded) {
                      const topHit = document.elementFromPoint(safeX, safeY);
                      foundUnoccluded = Boolean(!topHit || el.contains(topHit) || topHit === el);
                    }
                    if (foundUnoccluded) {
                      const paneViewH = Math.round(el.clientHeight) || Math.round(visB - visT);
                      const paneMax = Math.max(0, Math.round(el.scrollHeight - el.clientHeight));
                      const paneTop = Math.round(el.scrollTop);
                      const panePercent = paneMax > 0 ? Math.min(100, Math.round(((paneTop + paneViewH) / el.scrollHeight) * 100)) : 100;
                      let pLabel =
                        el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('data-testid') || '';
                      if (!pLabel && el.childElementCount > 0) {
                        const heading = el.querySelector('h1, h2, h3, h4, [role="heading"]');
                        if (heading && heading.textContent) pLabel = heading.textContent;
                      }
                      if (!pLabel && el.id) pLabel = el.id;
                      if (!pLabel && el.textContent) pLabel = el.textContent.slice(0, 60);
                      pLabel = fn.sanitize(pLabel || (nInModal ? 'Modal pane' : 'Scrollable pane'), 42) || (nInModal ? 'Modal pane' : 'Scrollable pane');

                      const info = {
                        label: pLabel,
                        x: Math.round(safeX + fOffX),
                        y: Math.round(safeY + fOffY),
                        width: Math.round(visR - visL),
                        height: Math.round(visB - visT),
                        scrollY: paneTop,
                        maxScrollY: paneMax,
                        scrollHeight: Math.round(el.scrollHeight),
                        clientHeight: paneViewH,
                        percent: panePercent,
                        canScrollUp: paneTop > 4,
                        canScrollDown: paneMax > 15 && paneTop < paneMax - 6,
                        inModal: nInModal,
                        inIframe: !isMain,
                        area: Math.round((visR - visL) * (visB - visT)),
                      };
                      rawPanes.push(info);
                      if (nInModal && (!modalPane || info.area > modalPane.area)) modalPane = info;
                      if (!largestInnerPane || info.area > largestInnerPane.area) largestInnerPane = info;
                    }
                  }
                }
              }
            }

            let nextDepth = cur.depth;
            let nextSuppressed = cur.suppressed;
            let skipDescendants = false;
            const nextInHoverReveal = cur.inHoverReveal || ((selfOpacityZero || selfVisHidden) && !isInputTag);
            const nextInTextRoot = !nextInHoverReveal && (cur.inTextRoot || el === textRoot) && !TEXT_SKIP[tag];
            const isSvgRoot = tag === 'SVG';
            let nextHasInteractiveAncestor = cur.hasInteractiveAncestor;

            // Track navigation/header/sidebar chrome so dense menus/filters cannot starve main viewport listings
            let nextInChrome = cur.inChrome;
            if (tag === 'MAIN' || roleAttr === 'main') {
              nextInChrome = false;
            } else if (
              tag === 'HEADER' ||
              tag === 'NAV' ||
              tag === 'ASIDE' ||
              tag === 'FOOTER' ||
              roleAttr === 'navigation' ||
              roleAttr === 'complementary' ||
              roleAttr === 'banner' ||
              roleAttr === 'contentinfo'
            ) {
              nextInChrome = true;
            } else if (!nextInChrome && isMain && docVw >= 900 && (tag === 'DIV' || tag === 'SECTION') && el.childElementCount >= 3) {
              const clsIdHint = `${typeof el.className === 'string' ? el.className : ''} ${el.id || ''} ${el.getAttribute('aria-label') || ''}`;
              if (/(?:sidebar|side-?rail|left-?rail|right-?rail|refinement|filter|drawer|facet|nav-bar|navbar|topbar|header)/i.test(clsIdHint)) {
                const sr = rectCache || (rectCache = el.getBoundingClientRect());
                if (
                  ((sr.width >= 120 && sr.width <= 370 && sr.height >= 220 && (sr.left <= 40 || sr.right >= docVw - 40)) ||
                    (sr.height >= 40 && sr.height <= 190 && sr.top <= 20 && sr.width >= docVw * 0.7)) &&
                  !el.querySelector('main, [role="main"]')
                ) {
                  nextInChrome = true;
                }
              }
            }

            // Classify if element is an interactive control, heading, modal/landmark, or SVG
            const isSubmitBtn = isInputTag && (inputType === 'submit' || inputType === 'button' || inputType === 'reset' || inputType === 'image');
            const isNativeLink = tag === 'A' && (el.hasAttribute('href') || roleAttr === 'link');
            if (isNativeLink && !isHoverHiddenNode && collectedHrefs.length < 240) {
              const rawAnchorHref = (el as HTMLAnchorElement).href || '';
              if (rawAnchorHref && rawAnchorHref.startsWith('http')) {
                collectedHrefs.push(rawAnchorHref);
              }
            }
            const isNativeControl =
              tag === 'BUTTON' ||
              tag === 'SELECT' ||
              tag === 'TEXTAREA' ||
              tag === 'SUMMARY' ||
              isInputTag ||
              isNativeLink ||
              ((tag === 'AUDIO' || tag === 'VIDEO') && el.hasAttribute('controls'));

            if (!cur.skipUi) {
              const rawCeAttr = el.getAttribute('contenteditable');
              const hasExplicitCe = rawCeAttr !== null && rawCeAttr.toLowerCase() !== 'false';
              const isContentEditable =
                hasExplicitCe ||
                (el.isContentEditable && !(el.parentElement && el.parentElement.isContentEditable));

              const hasAriaRole = Boolean(NATIVE_INTERACTIVE_ROLES[roleAttr]);
              const isGridCellControl =
                roleAttr === 'gridcell' || roleAttr === 'cell' || roleAttr === 'columnheader' || roleAttr === 'rowheader';
              const tabIdxAttr = el.getAttribute('tabindex');
              const hasPositiveOrZeroTab = tabIdxAttr !== null && tabIdxAttr !== '' && Number(tabIdxAttr) >= 0;
              const cls = typeof el.className === 'string' ? el.className : '';
              const hasClickAttr = el.hasAttribute('onclick');
              const hasAriaTrigger =
                el.hasAttribute('aria-haspopup') ||
                el.hasAttribute('aria-expanded') ||
                (el.hasAttribute('aria-controls') && el.childElementCount <= 8);
              const isInteractiveRowRole =
                roleAttr === 'row' && (hasPositiveOrZeroTab || hasClickAttr || cs.cursor === 'pointer' || el.hasAttribute('aria-selected'));
              const isCustomBtnTag = tagLower.includes('button') || tagLower.endsWith('-btn');
              const hasBtnClass = /(?:^|\s|[-_])(?:button|btn|cta|apply|submit)(?:\s|$|[-_])/i.test(cls);
              const isPointerSkipTag =
                tag === 'BODY' ||
                tag === 'HTML' ||
                tag === 'MAIN' ||
                tag === 'FORM' ||
                tag === 'LABEL' ||
                tag === 'UL' ||
                tag === 'OL' ||
                tag === 'TABLE' ||
                tag === 'TBODY';
              const hasPointer =
                cs.cursor === 'pointer' &&
                !cur.hasInteractiveAncestor &&
                !isPointerSkipTag;

              // Label wrapping/controlling an input: let the nested input handle interactivity unless the input is visually hidden (.sr-only)
              const isLabelEl = tag === 'LABEL' && Boolean((el as HTMLLabelElement).control);

              let effectiveRole = '';
              let priority = 1;

              const allowInteractiveNode = isHoverHiddenNode ? !isLabelEl : !selfVisHidden && !isLabelEl && cs.pointerEvents !== 'none';
              if (allowInteractiveNode && isHoverHiddenNode) {
                if (
                  roleAttr === 'button' ||
                  roleAttr === 'menuitem' ||
                  roleAttr === 'menuitemcheckbox' ||
                  roleAttr === 'menuitemradio' ||
                  roleAttr === 'switch' ||
                  roleAttr === 'tab' ||
                  tag === 'BUTTON' ||
                  isSubmitBtn ||
                  isCustomBtnTag ||
                  hasClickAttr ||
                  hasAriaTrigger
                ) {
                  effectiveRole =
                    roleAttr === 'menuitem' || roleAttr === 'menuitemcheckbox' || roleAttr === 'menuitemradio' || roleAttr === 'switch' || roleAttr === 'tab'
                      ? roleAttr
                      : 'button';
                  priority = 2;
                } else if (isNativeLink) {
                  effectiveRole = 'link';
                  priority = 2;
                } else if (isInputTag && (inputType === 'checkbox' || inputType === 'radio')) {
                  effectiveRole = inputType === 'radio' ? 'radio' : 'checkbox';
                  priority = 2;
                }
              } else if (allowInteractiveNode) {
                if (isCanvas) {
                  const cr = rectCache || (rectCache = el.getBoundingClientRect());
                  if (cr.width >= 40 && cr.height >= 40) {
                    effectiveRole = 'canvas';
                    priority = 0;
                  }
                } else if (
                  NATIVE_INTERACTIVE_ROLES[roleAttr] &&
                  !(roleAttr === 'listbox' && el.childElementCount > 0)
                ) {
                  effectiveRole = NATIVE_INTERACTIVE_ROLES[roleAttr];
                  // Distinguish general free-text site search bars from structured autocomplete pickers (city/airport/assignee)
                  if (isInputTag && !isSubmitBtn && (effectiveRole === 'combobox' || effectiveRole === 'searchbox')) {
                    const roleHint = `${el.getAttribute('aria-label') || ''} ${el.getAttribute('placeholder') || ''} ${el.getAttribute('name') || ''} ${el.id || ''}`.toLowerCase();
                    const isStructuredPicker = /\b(?:from|to|origin|destination|departure|arrival|city|cities|airport|station|country|state|category|department|assignee|language|currency|timezone|hotel|pickup|drop)\b/i.test(roleHint);
                    const isGeneralSearch =
                      effectiveRole === 'searchbox' ||
                      inputType === 'search' ||
                      /\b(?:search|query|keyword|find|lookup|q)\b/i.test(roleHint) ||
                      /twotabsearch|searchbox/i.test(roleHint);
                    if (isGeneralSearch && !isStructuredPicker && !(el as HTMLInputElement).readOnly) {
                      effectiveRole = 'searchbox';
                    }
                  }
                  priority = effectiveRole === 'link' ? 2 : 3;
                } else if (isInputTag) {
                  if (isSubmitBtn) effectiveRole = 'button';
                  else if (inputType === 'checkbox') effectiveRole = 'checkbox';
                  else if (inputType === 'radio') effectiveRole = 'radio';
                  else if (inputType === 'range') effectiveRole = 'slider';
                  else if (inputType === 'number') effectiveRole = 'spinbutton';
                  else {
                    const inpHint = `${el.getAttribute('aria-label') || ''} ${el.getAttribute('placeholder') || ''} ${el.getAttribute('name') || ''} ${el.id || ''}`.toLowerCase();
                    const isStructuredPicker = /\b(?:from|to|origin|destination|departure|arrival|city|cities|airport|station|country|state|category|department|assignee|language|currency|timezone|hotel|pickup|drop)\b/i.test(inpHint);
                    const isGeneralSearch =
                      inputType === 'search' ||
                      /\b(?:search|query|keyword|find|lookup|q)\b/i.test(inpHint) ||
                      /twotabsearch|searchbox/i.test(inpHint);
                    if (isGeneralSearch && !isStructuredPicker) {
                      effectiveRole = 'searchbox';
                    } else if (el.getAttribute('list') || el.getAttribute('aria-autocomplete') || el.getAttribute('aria-haspopup') === 'listbox') {
                      effectiveRole = 'combobox';
                    } else {
                      effectiveRole = 'textbox';
                    }
                  }
                  priority = 3;
                } else if (tag === 'SELECT') {
                  effectiveRole = 'combobox';
                  priority = 3;
                } else if (tag === 'TEXTAREA') {
                  effectiveRole = 'textbox';
                  priority = 3;
                } else if (tag === 'BUTTON' || tag === 'SUMMARY') {
                  effectiveRole = 'button';
                  priority = 3;
                } else if (isNativeLink) {
                  effectiveRole = 'link';
                  priority = 2;
                } else if (isContentEditable) {
                  effectiveRole = 'textbox';
                  priority = 3;
                } else if (isGridCellControl) {
                  effectiveRole = roleAttr === 'cell' ? 'gridcell' : roleAttr;
                  priority = 2;
                } else if (isInteractiveRowRole) {
                  effectiveRole = 'button';
                  priority = 2;
                } else if (hasAriaTrigger) {
                  effectiveRole = el.getAttribute('aria-haspopup') === 'listbox' || el.getAttribute('aria-autocomplete') ? 'combobox' : 'button';
                  priority = 2;
                } else if (hasClickAttr || isCustomBtnTag || hasBtnClass) {
                  effectiveRole = 'button';
                  priority = 2;
                } else if ((hasPointer || hasPositiveOrZeroTab) && !isSvgRoot) {
                  const rr = rectCache || (rectCache = el.getBoundingClientRect());
                  const isHugeWrapper = rr.width > docVw * 0.85 && rr.height > docVh * 0.7;
                  if (!isHugeWrapper) {
                    effectiveRole = 'button';
                    priority = hasPositiveOrZeroTab ? 2 : 1;
                  }
                } else if (isSvgRoot && (hasClickAttr || hasAriaRole || cs.cursor === 'pointer')) {
                  effectiveRole = hasAriaRole ? NATIVE_INTERACTIVE_ROLES[roleAttr] : 'button';
                  priority = 1;
                }
              }

            // Emit interactive element or track offscreen
            if (effectiveRole) {
              let r = rectCache || (rectCache = el.getBoundingClientRect());
              let hitTargetEl: HTMLElement = el;
              // Handle .sr-only <input> inside visible <label>
              if (isInputTag && (r.width < 4 || r.height < 4 || selfOpacityZero)) {
                const lbls = (el as HTMLInputElement).labels;
                if (lbls && lbls.length > 0) {
                  const lr = lbls[0].getBoundingClientRect();
                  if (lr.width >= 8 && lr.height >= 8) {
                    r = lr;
                    hitTargetEl = lbls[0];
                  }
                }
              }

              const isHoverRevealEl = isHoverHiddenNode && hitTargetEl === el;
              const useClipT = cs.position === 'absolute' ? npT : nT;
              const useClipB = cs.position === 'absolute' ? npB : nB;
              const useClipL = cs.position === 'absolute' ? npL : nL;
              const useClipR = cs.position === 'absolute' ? npR : nR;
              const hasValidSize = isHoverRevealEl
                ? r.width >= 6 && r.height >= 6 && r.width <= 360 && r.height <= 120
                : (r.width >= 4 && r.height >= 4 && !selfOpacityZero) || (hitTargetEl !== el && r.width >= 8 && r.height >= 8);
              if (hasValidSize) {
                const gx = r.left + fOffX;
                const gy = r.top + fOffY;
                const clippedAbove = r.bottom <= useClipT + 2 || (isMain && gy + r.height <= 2);
                const clippedBelow = r.top >= useClipB - 2 || (isMain && gy >= docVh - 2);
                const clippedSide = r.right <= useClipL + 2 || r.left >= useClipR - 2 || (isMain && (gx + r.width <= 2 || gx >= docVw - 2));

                if (clippedAbove) {
                  if (!isHoverRevealEl) {
                    offscreenAboveCount++;
                    if (offscreenAboveSamples.length < 4) {
                      const quickLbl = fn.sanitize(
                        el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('value') || el.textContent || '',
                        36
                      );
                      const sample = quickLbl ? `${effectiveRole} "${quickLbl}"` : '';
                      if (sample && !seenOffAbove.has(sample)) {
                        seenOffAbove.add(sample);
                        offscreenAboveSamples.push(sample);
                      }
                    }
                    if (!isContentEditable && isNativeControl && !el.querySelector(INTERACTIVE_DESC_SEL)) {
                      skipDescendants = true;
                    }
                  }
                } else if (clippedBelow) {
                  if (!isHoverRevealEl) {
                    offscreenBelowCount++;
                    if (offscreenBelowSamples.length < 6) {
                      const quickLbl = fn.sanitize(
                        el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('value') || el.textContent || '',
                        36
                      );
                      const sample = quickLbl ? `${effectiveRole} "${quickLbl}"` : '';
                      if (sample && !seenOffBelow.has(sample)) {
                        seenOffBelow.add(sample);
                        offscreenBelowSamples.push(sample);
                      }
                    }
                    if (!isContentEditable && isNativeControl && !el.querySelector(INTERACTIVE_DESC_SEL)) {
                      skipDescendants = true;
                    }
                  }
                } else if (
                  !clippedSide &&
                  (!isHoverRevealEl || hoverRevealEmitted < MAX_HOVER_REVEAL) &&
                  emittedInteractive < MAX_VIEWPORT_ELS &&
                  entries.length < MAX_FRAME_ENTRIES &&
                  (emittedInteractive < GENERAL_VIEWPORT_CAP ||
                    isCanvas ||
                    isGridCellControl ||
                    effectiveRole === 'textbox' ||
                    effectiveRole === 'searchbox' ||
                    effectiveRole === 'combobox')
                ) {
                  const occ = fn.isElementUnoccluded(hitTargetEl, r, useClipT, useClipB, useClipL, useClipR, isHoverRevealEl);
                  if (occ.ok) {
                    let safeName = fn.getAccessibleName(el, effectiveRole, isSubmitBtn);
                    const rawAriaLbl = (el.getAttribute('aria-label') || '').trim().toLowerCase();
                    const initialNameLow = safeName.toLowerCase();
                    const hasNestedPropVal = tableCols.length > 0 && rawAriaLbl !== 'property value' && Boolean(el.querySelector?.('[aria-label="property value"]'));
                    let suppressEmptyPropNoise = false;
                    if (
                      rawAriaLbl === 'property value' ||
                      initialNameLow === 'property value' ||
                      hasNestedPropVal ||
                      rawAriaLbl === 'checkbox' ||
                      initialNameLow === 'checkbox' ||
                      isGridCellControl
                    ) {
                      let matchedLabel = '';
                      if (tableCols.length > 0) {
                        for (let ci = 0; ci < tableCols.length; ci++) {
                          const col = tableCols[ci];
                          if ((!col.tableRoot || col.tableRoot.contains(el)) && r.top >= col.bottom - 8 && occ.cx >= col.left - 8 && occ.cx <= col.right + 8) {
                            matchedLabel = col.label;
                            break;
                          }
                        }
                      }
                      if (!matchedLabel && (rawAriaLbl === 'property value' || initialNameLow === 'property value')) {
                        // Notion Page Properties key-value row fallback: label sits immediately to the left sibling
                        let probeNode: HTMLElement | null = el;
                        for (let up = 0; up < 3 && probeNode && probeNode !== body; up++) {
                          const prevSib = probeNode.previousElementSibling as HTMLElement | null;
                          if (prevSib) {
                            const pr = prevSib.getBoundingClientRect();
                            if (pr.width >= 16 && pr.right <= r.left + 8 && Math.abs(pr.top - r.top) <= 14) {
                              const plbl = fn.sanitize(prevSib.textContent || '', 36);
                              if (plbl && !/^(?:property\s+value|empty)$/i.test(plbl)) {
                                matchedLabel = plbl;
                                break;
                              }
                            }
                          }
                          probeNode = probeNode.parentElement;
                        }
                      }
                      if (matchedLabel) {
                        if (!safeName || initialNameLow === 'property value' || initialNameLow === 'checkbox') {
                          safeName = `${matchedLabel} (empty)`;
                        } else if (!initialNameLow.startsWith(matchedLabel.toLowerCase())) {
                          safeName = fn.sanitize(`${matchedLabel}: ${safeName}`, 100);
                        }
                      } else if (initialNameLow === 'property value') {
                        // Unheaded empty property cell is pure noise — suppress generic "property value"
                        safeName = '';
                        suppressEmptyPropNoise = true;
                      }
                    }
                    let safeValue = '';
                    if (tag === 'INPUT' && !isSubmitBtn && inputType !== 'checkbox' && inputType !== 'radio') {
                      const rawV = (el as HTMLInputElement).value || '';
                      safeValue = inputType === 'password' ? (rawV ? '••••' : '') : fn.sanitize(rawV, 90);
                    } else if (tag === 'TEXTAREA') {
                      safeValue = fn.sanitize((el as HTMLTextAreaElement).value || '', 90);
                    } else if (tag === 'SELECT') {
                      const selEl = el as HTMLSelectElement;
                      const selOpt = selEl.selectedOptions && selEl.selectedOptions[0];
                      safeValue = fn.sanitize(selOpt ? selOpt.textContent || selEl.value : selEl.value || '', 90);
                    } else if (isContentEditable) {
                      safeValue = fn.sanitize(el.textContent || '', 90);
                    }

                    const isExplicitIconControl =
                      tag === 'BUTTON' ||
                      tag === 'SUMMARY' ||
                      isSubmitBtn ||
                      isNativeLink ||
                      hasAriaTrigger ||
                      isCustomBtnTag ||
                      isHoverRevealEl;
                    if (!suppressEmptyPropNoise && !safeName && !safeValue && isExplicitIconControl) {
                      safeName = effectiveRole === 'link' ? 'link' : 'icon button';
                    }

                    const isAlwaysInput =
                      effectiveRole === 'textbox' ||
                      effectiveRole === 'searchbox' ||
                      effectiveRole === 'combobox' ||
                      effectiveRole === 'checkbox' ||
                      effectiveRole === 'radio' ||
                      effectiveRole === 'switch' ||
                      effectiveRole === 'slider' ||
                      effectiveRole === 'spinbutton' ||
                      effectiveRole === 'canvas';

                    const nameLow = safeName.toLowerCase();
                    if (
                      (isHoverRevealEl
                        ? safeName.length > 0 && safeName.length <= 80
                        : safeName.length > 0 || safeValue.length > 0 || isAlwaysInput) &&
                      !(priority <= 1 && (safeName.length > 120 || nameLow === 'div' || nameLow === 'span' || nameLow === 'section'))
                    ) {
                      // Only dedup overlapping ancestor/descendant controls or exact-center duplicates — never collapse adjacent sibling icon buttons
                      let dupIdx = -1;
                      if (!isCanvas) {
                        for (let s = 0; s < seenCenters.length; s++) {
                          const sc = seenCenters[s];
                          const dx = Math.abs(sc.x - occ.cx);
                          const dy = Math.abs(sc.y - occ.cy);
                          if ((dx <= 4 && dy <= 4) || (dx <= 12 && dy <= 12 && (sc.el.contains(el) || el.contains(sc.el) || (nameLow.length > 0 && sc.nameLower === nameLow)))) {
                            dupIdx = s;
                            break;
                          }
                        }
                      }

                      if (
                        dupIdx === -1 ||
                        priority > seenCenters[dupIdx].priority ||
                        (priority === seenCenters[dupIdx].priority && nameLow.length > 0 && seenCenters[dupIdx].nameLower.length === 0)
                      ) {
                        const deferChromeEntry =
                          nextInChrome &&
                          chromeInteractive >= MAX_CHROME_INTERACTIVE &&
                          effectiveRole !== 'searchbox' &&
                          effectiveRole !== 'textbox' &&
                          effectiveRole !== 'combobox';

                        const refKey = `r${++refSeq}`;
                        refMap.set(refKey, el);

                        const extras: string[] = [];
                        const expAttr = el.getAttribute('aria-expanded');
                        if (effectiveRole === 'combobox' && expAttr === 'true') extras.push('expanded: true');
                        if (el.getAttribute('aria-selected') === 'true') extras.push('selected: true');
                        const chkAttr = el.getAttribute('aria-checked');
                        if (inputType === 'checkbox' || inputType === 'radio') {
                          if ((el as HTMLInputElement).checked) extras.push('checked: true');
                        } else if (chkAttr && chkAttr !== 'false') {
                          extras.push(`checked: ${chkAttr}`);
                        }
                        if ((el as HTMLButtonElement).disabled || el.getAttribute('aria-disabled') === 'true') {
                          extras.push('disabled: true');
                        }
                        if (el === deepActiveEl) extras.push('focused: true');
                        const isSidebarEl =
                          !nInModal &&
                          nextInChrome &&
                          occ.cx <= 340 &&
                          (roleAttr === 'treeitem' ||
                            Boolean(el.closest && el.closest('aside, [role="tree"], [class*="sidebar" i], [id*="sidebar" i], .notion-sidebar')));
                        const activeDescId = el.getAttribute('aria-activedescendant');
                        if (activeDescId) {
                          const activeDescNode = document.getElementById(activeDescId);
                          if (activeDescNode && activeDescNode.textContent) {
                            const optTxt = fn.sanitize(activeDescNode.textContent, 50);
                            if (optTxt) extras.push(`active_option: "${optTxt}"`);
                          }
                        }

                        let hrefUrl: string | undefined;
                        if (effectiveRole === 'link') {
                          const rawHref = (el as HTMLAnchorElement).href || el.getAttribute('href') || '';
                          if (rawHref && rawHref.startsWith('http')) hrefUrl = rawHref;
                        }

                        if (isCanvas) {
                          hasCanvas = true;
                          const area = Math.round(r.width * r.height);
                          canvasCount++;
                          if (area >= 90000) hasWorkspaceCanvas = true;
                          if (area > maxCanvasArea) {
                            maxCanvasArea = area;
                            maxCanvasRect = {
                              x: Math.round(r.left + fOffX),
                              y: Math.round(r.top + fOffY),
                              width: Math.round(r.width),
                              height: Math.round(r.height),
                            };
                            canvasCursor = cs.cursor || '';
                          }
                        } else {
                          if (effectiveRole === 'gridcell' || effectiveRole === 'columnheader' || effectiveRole === 'rowheader') {
                            gridRoleCount++;
                          }
                          if (isContentEditable) {
                            contentEditableCount++;
                            const ceArea = Math.round(r.width * r.height);
                            if (ceArea > largestContentEditableArea) largestContentEditableArea = ceArea;
                            if (el.hasAttribute('data-block-id') || (el.parentElement && el.parentElement.hasAttribute('data-block-id'))) {
                              blockEditorHints++;
                            }
                          }
                          if (
                            (effectiveRole === 'textbox' ||
                              effectiveRole === 'combobox' ||
                              effectiveRole === 'spinbutton') &&
                            tag !== 'select'
                          ) {
                            const fieldMeta = `${safeName} ${el.getAttribute('placeholder') || ''} ${el.getAttribute('id') || ''}`.toLowerCase();
                            const explicitCellField = /\b(?:name\s*box|formula\s*bar|formula\s*input|cell\s*ref|cell\s*name|go\s*to\s*cell|\bfx\b)\b/i.test(fieldMeta);
                            const isNonQuarterA1 =
                              /^[A-Z]{1,3}[1-9][0-9]{0,4}(?::[A-Z]{1,3}[1-9][0-9]{0,4})?$/.test(safeValue) &&
                              !/^(?:Q[1-4]|H[12]|S[1-4]|V[1-9]|M[1-9]|FY\d+)$/i.test(safeValue) &&
                              !/\b(?:filter|quarter|period|version|search|year|date)\b/i.test(fieldMeta) &&
                              r.width <= 180;
                            if (explicitCellField || isNonQuarterA1) {
                              formulaNameHints++;
                            }
                            if (el.getAttribute('aria-multiline') === 'true') {
                              const mlArea = Math.round(r.width * r.height);
                              if (mlArea > largestContentEditableArea) largestContentEditableArea = mlArea;
                            }
                          }
                          if (effectiveRole === 'button' || effectiveRole === 'menuitem' || effectiveRole === 'tab' || effectiveRole === 'combobox' || effectiveRole === 'treeitem') {
                            const btnLow = safeName.toLowerCase();
                            if (
                              /^(?:bold|italic|underline|strikethrough|font\s*size|font\s*family|heading|styles|align|bulleted\s*list|numbered\s*list|line\s*spacing|text\s*color|highlight\s*color)\b/i.test(btnLow) ||
                              /\b(?:bold|italic|underline|bulleted\s*list|numbered\s*list|insert\s*link|text\s*color|normal\s*text)\b/i.test(btnLow)
                            ) {
                              richToolbarHints++;
                            }
                            if (
                              /\b(?:rectangle|ellipse|circle|diamond|arrow|pencil|pen\s*tool|brush|eraser|sticky\s*note|connector|frame\s*tool|hand\s*tool|select\s*tool|freehand|draw|lasso|shape)\b/i.test(btnLow)
                            ) {
                              drawingToolHints++;
                            }
                            if (/^\d{2,3}%$/.test(safeValue || safeName) || /\b(?:zoom\s*in|zoom\s*out|zoom\s*level)\b/i.test(btnLow)) {
                              zoomPercentHints++;
                            }
                            if (/\b(?:filter|slicer|date\s*range|granularity|segment|metric|dimension)\b/i.test(btnLow)) {
                              filterControlHints++;
                            }
                            if (
                              effectiveRole === 'treeitem' ||
                              /\b(?:board|kanban|timeline|gallery|backlog|roadmap|sprint|properties|add\s*a?\s*property|new\s*page|add\s*page|create\s*issue|new\s*issue|quick\s*find|search\s*or\s*jump|assignee|priority|due\s*date|database)\b/i.test(btnLow)
                            ) {
                              saasViewHints++;
                            }
                          }
                        }

                        const elEntry = {
                          kind: 'el' as const,
                          depth: cur.depth,
                          refKey,
                          role: effectiveRole,
                          name: safeName,
                          value: safeValue || undefined,
                          url: hrefUrl,
                          x: occ.cx,
                          y: occ.cy,
                          priority,
                          isCanvas,
                          area: Math.round(r.width * r.height),
                          inModal: nInModal,
                          inSidebar: isSidebarEl,
                          extras,
                        };

                        if (dupIdx !== -1) {
                          const replacePos = seenCenters[dupIdx].entryIdx;
                          entries[replacePos] = elEntry;
                          seenCenters[dupIdx] = { x: occ.cx, y: occ.cy, el, nameLower: nameLow, priority, entryIdx: replacePos };
                          if (isHoverRevealEl) hoverRevealEmitted++;
                        } else if (deferChromeEntry) {
                          if (overflowChromeEntries.length < 80) {
                            overflowChromeEntries.push(elEntry);
                          }
                        } else {
                          seenCenters.push({ x: occ.cx, y: occ.cy, el, nameLower: nameLow, priority, entryIdx: entries.length });
                          entries.push(elEntry);
                          emittedInteractive++;
                          if (isHoverRevealEl) hoverRevealEmitted++;
                          if (nextInChrome) chromeInteractive++;
                        }

                        if (!isContentEditable) nextHasInteractiveAncestor = true;
                        if (safeName) nextSuppressed = nameLow;
                        if (roleAttr === 'combobox' || roleAttr === 'listbox' || roleAttr === 'menu' || nInModal) {
                          nextDepth = Math.min(4, cur.depth + 1);
                        }
                      }
                      if (
                        !isContentEditable &&
                        (isInputTag || tag === 'TEXTAREA' || tag === 'SELECT' || isCanvas || (LEAF_INTERACTIVE_ROLES[effectiveRole] && !el.querySelector(INTERACTIVE_DESC_SEL)))
                      ) {
                        skipDescendants = true;
                      }
                    }
                  }
                }
              }
              } else if (!selfVisHidden && !isHoverHiddenNode) {
                // Check Modal/Landmark containers or Headings or short Text blocks
                const isHeading = /^H[1-6]$/.test(tag) || roleAttr === 'heading';
                const isListboxContainer = roleAttr === 'listbox' && el.childElementCount > 0;
                const isModalContainer =
                  (tag === 'DIALOG' && el.hasAttribute('open')) ||
                  roleAttr === 'dialog' ||
                  roleAttr === 'alertdialog' ||
                  el.getAttribute('aria-modal') === 'true';
                const isLandmark =
                  roleAttr === 'navigation' ||
                  roleAttr === 'main' ||
                  roleAttr === 'alert' ||
                  roleAttr === 'status' ||
                  roleAttr === 'form' ||
                  tag === 'NAV' ||
                  tag === 'MAIN';

                if (isListboxContainer) {
                  const lbr = rectCache || (rectCache = el.getBoundingClientRect());
                  if (lbr.width >= 6 && lbr.height >= 6 && lbr.bottom > nT + 2 && lbr.top < nB - 2 && entries.length < MAX_FRAME_ENTRIES) {
                    const lbName = fn.sanitize(el.getAttribute('aria-label') || fn.getLabelledByText(el), 70);
                    entries.push({
                      kind: 'line',
                      text: `${'  '.repeat(Math.min(cur.depth, 4))}listbox${lbName ? ` "${lbName}"` : ''}`,
                    });
                    nextDepth = Math.min(4, cur.depth + 1);
                  }
                } else if (
                  isModalContainer &&
                  el !== activeModalEl &&
                  cs.pointerEvents !== 'none' &&
                  (el.childElementCount > 0 || (el.textContent || '').trim().length > 0)
                ) {
                  const mr = rectCache || (rectCache = el.getBoundingClientRect());
                  if (mr.bottom > nT + 2 && mr.top < nB - 2 && entries.length < MAX_FRAME_ENTRIES) {
                    const mName = fn.sanitize(el.getAttribute('aria-label') || fn.getLabelledByText(el), 80);
                    entries.push({
                      kind: 'line',
                      text: `${'  '.repeat(Math.min(cur.depth, 4))}${roleAttr || 'dialog'}${mName ? ` "${mName}"` : ''} [modal]`,
                    });
                    nextDepth = Math.min(4, cur.depth + 1);
                  }
                } else if (isHeading) {
                  const hr = rectCache || (rectCache = el.getBoundingClientRect());
                  if (hr.width >= 4 && hr.height >= 4 && hr.bottom > nT + 2 && hr.top < nB - 2 && hr.right > nL + 2 && hr.left < nR - 2) {
                    const hasInnerInteractive = el.childElementCount > 0 && Boolean(el.querySelector('a, button, input, select, textarea, [role="button"], [role="link"]'));
                    const hText = fn.sanitize(el.textContent || '', 100);
                    if (hText && !hasInnerInteractive && entries.length < MAX_FRAME_ENTRIES) {
                      const lvl = el.getAttribute('aria-level') || (/^H([1-6])$/.test(tag) ? tag.slice(1) : '');
                      entries.push({
                        kind: 'line',
                        text: `${'  '.repeat(Math.min(cur.depth, 4))}heading${lvl ? ` [${lvl}]` : ''} "${hText}"`,
                      });
                      nextSuppressed = hText.toLowerCase();
                      skipDescendants = true;
                    }
                  }
                } else if (isLandmark) {
                  const lName = fn.sanitize(el.getAttribute('aria-label') || fn.getLabelledByText(el), 70);
                  if (lName || roleAttr === 'alert' || roleAttr === 'status') {
                    const lr = rectCache || (rectCache = el.getBoundingClientRect());
                    if (lr.bottom > nT + 2 && lr.top < nB - 2 && entries.length < MAX_FRAME_ENTRIES) {
                      const lRole = roleAttr || (tag === 'NAV' ? 'navigation' : 'main');
                      entries.push({
                        kind: 'line',
                        text: `${'  '.repeat(Math.min(cur.depth, 4))}${lRole}${lName ? ` "${lName}"` : ''}`,
                      });
                      nextDepth = Math.min(4, cur.depth + 1);
                      if (lName) nextSuppressed = lName.toLowerCase();
                    }
                  }
                } else if (
                  !nextInChrome &&
                  textLineCount < 20 &&
                  entries.length < MAX_FRAME_ENTRIES - 60 &&
                  el.childElementCount === 0 &&
                  !isSvgRoot
                ) {
                  const rawTxt = fn.sanitize(el.textContent || '', 180);
                  const norm = rawTxt.toLowerCase();
                  if (
                    rawTxt.length > 0 &&
                    !/^[\s|/\-•·›»<>:;,.()\[\]{}—–]+$/.test(rawTxt) &&
                    !(cur.suppressed && (cur.suppressed === norm || cur.suppressed.includes(norm)))
                  ) {
                    const tr = rectCache || (rectCache = el.getBoundingClientRect());
                    if (tr.width >= 4 && tr.height >= 4 && tr.bottom > nT + 2 && tr.top < nB - 2 && tr.right > nL + 2 && tr.left < nR - 2) {
                      textLineCount++;
                      entries.push({
                        kind: 'line',
                        text: `${'  '.repeat(Math.min(cur.depth, 4))}text "${rawTxt}"`,
                        isTextLine: true,
                      });
                    }
                  }
                }
              }
            }

            if (isSvgRoot) {
              if (!selfVisHidden && !isHoverHiddenNode && !cur.skipUi && el.childElementCount >= 5) {
                const sr = rectCache || (rectCache = el.getBoundingClientRect());
                if (sr.width >= 180 && sr.height >= 120 && sr.bottom > nT + 4 && sr.top < nB - 4) {
                  largeSvgChartCount++;
                }
              }
              continue;
            }
            const nextSkipUi = cur.skipUi || skipDescendants;
            if (nextSkipUi && (!wantText || !nextInTextRoot || remainingBelowChars >= 4000 || (isNativeControl && tag !== 'A'))) {
              continue;
            }

            // Open ShadowRoot + Light DOM children
            if (el.shadowRoot && el.shadowRoot.childNodes.length > 0) {
              const sKids = el.shadowRoot.childNodes;
              for (let k = sKids.length - 1; k >= 0; k--) {
                dfsStack.push({
                  node: sKids[k],
                  depth: nextDepth,
                  cT: nT,
                  cB: nB,
                  cL: nL,
                  cR: nR,
                  pT: npT,
                  pB: npB,
                  pL: npL,
                  pR: npR,
                  inModal: nInModal,
                  suppressed: nextSuppressed,
                  inTextRoot: nextInTextRoot,
                  skipUi: nextSkipUi,
                  inChrome: nextInChrome,
                  inHoverReveal: nextInHoverReveal,
                  hasInteractiveAncestor: nextHasInteractiveAncestor,
                });
              }
            }
            const kids = el.childNodes;
            for (let k = kids.length - 1; k >= 0; k--) {
              dfsStack.push({
                node: kids[k],
                depth: nextDepth,
                cT: nT,
                cB: nB,
                cL: nL,
                cR: nR,
                pT: npT,
                pB: npB,
                pL: npL,
                pR: npR,
                inModal: nInModal,
                suppressed: nextSuppressed,
                inTextRoot: nextInTextRoot,
                skipUi: nextSkipUi,
                inChrome: nextInChrome,
                inHoverReveal: nextInHoverReveal,
                hasInteractiveAncestor: nextHasInteractiveAncestor,
              });
            }
          }

          // Reclaim deferred chrome/sidebar controls only if main viewport left unused interactive budget (e.g. nav-only pages)
          if (overflowChromeEntries.length > 0 && emittedInteractive < MAX_VIEWPORT_ELS - 15) {
            for (let oc = 0; oc < overflowChromeEntries.length && emittedInteractive < MAX_VIEWPORT_ELS && entries.length < MAX_FRAME_ENTRIES; oc++) {
              entries.push(overflowChromeEntries[oc]);
              emittedInteractive++;
            }
          }

          // Sort scrollable panes cleanly (only prioritize modal panes when modal actually blocks viewport)
          rawPanes.sort((a, b) => (isBlockingModal && b.inModal ? 1 : 0) - (isBlockingModal && a.inModal ? 1 : 0) || b.area - a.area);
          const cleanPanes = rawPanes.slice(0, 6).map((rp) => ({
            label: rp.label,
            x: rp.x,
            y: rp.y,
            width: rp.width,
            height: rp.height,
            scrollY: rp.scrollY,
            maxScrollY: rp.maxScrollY,
            percent: rp.percent,
            canScrollUp: rp.canScrollUp,
            canScrollDown: rp.canScrollDown,
            inModal: rp.inModal,
            inIframe: rp.inIframe,
          }));

          // Scroll progress telemetry (only let blocking modals or major content panes override main document)
          let chosenY = pageScrollY;
          let chosenHeight = pageScrollHeight;
          let chosenViewH = docVh;
          let chosenMax = pageMaxScrollY;
          let scrollableTarget: 'page' | 'inner_pane' | 'none' = pageMaxScrollY > 25 ? 'page' : 'none';
          if (modalPane && isBlockingModal) {
            chosenY = modalPane.scrollY;
            chosenHeight = modalPane.scrollHeight;
            chosenViewH = modalPane.clientHeight;
            chosenMax = modalPane.maxScrollY;
            scrollableTarget = chosenMax > 15 ? 'inner_pane' : 'none';
          } else if (
            largestInnerPane &&
            largestInnerPane.area >= docVw * docVh * 0.35 &&
            (pageMaxScrollY <= 25 || (pageMaxScrollY <= 100 && largestInnerPane.maxScrollY > Math.max(120, pageMaxScrollY * 1.5)))
          ) {
            chosenY = largestInnerPane.scrollY;
            chosenHeight = largestInnerPane.scrollHeight;
            chosenViewH = largestInnerPane.clientHeight;
            chosenMax = largestInnerPane.maxScrollY;
            scrollableTarget = chosenMax > 15 ? 'inner_pane' : 'none';
          }
          const percent = chosenMax > 0 ? Math.min(100, Math.round(((chosenY + chosenViewH) / chosenHeight) * 100)) : 100;
          const atBottom = chosenMax <= 20 || chosenY >= chosenMax - 20;
          const canScrollUp = chosenY > 8;
          const canScrollDown = chosenMax > 20 && chosenY < chosenMax - 10;

          // Finalize scroll-anchored pageText collected in the single pass above
          let pageText = '';
          const pageTextMeta = {
            totalChars: 0,
            aboveChars: 0,
            inViewportChars: 0,
            belowViewportChars: 0,
            remainingBelowChars: 0,
            source: (isBlockingModal ? 'modal' : isMain ? 'page' : 'iframe') as 'modal' | 'page' | 'iframe',
          };

          if (wantText) {
            const cleanInView = inViewportText
              .replace(/\r/g, '')
              .replace(/[ \t]+/g, ' ')
              .replace(/\n{3,}/g, '\n\n')
              .trim()
              .slice(0, MAX_WINDOW_CHARS);
            const remainingBudget = Math.max(0, MAX_WINDOW_CHARS - cleanInView.length);
            const cleanBelow =
              remainingBudget > 120
                ? belowViewportText
                    .replace(/\r/g, '')
                    .replace(/[ \t]+/g, ' ')
                    .replace(/\n{3,}/g, '\n\n')
                    .trim()
                    .slice(0, remainingBudget)
                : '';
            if (belowViewportText.length > cleanBelow.length) {
              remainingBelowChars += belowViewportText.length - cleanBelow.length;
            }
            pageText = cleanBelow
              ? cleanInView
                ? `${cleanInView}\n\n--- [BELOW VIEWPORT — scroll down to interact] ---\n${cleanBelow}`
                : `--- [BELOW VIEWPORT — scroll down to interact] ---\n${cleanBelow}`
              : cleanInView;
            pageTextMeta.totalChars = aboveChars + cleanInView.length + cleanBelow.length + remainingBelowChars;
            pageTextMeta.aboveChars = aboveChars;
            pageTextMeta.inViewportChars = cleanInView.length;
            pageTextMeta.belowViewportChars = cleanBelow.length;
            pageTextMeta.remainingBelowChars = remainingBelowChars;
          }

          let focusedElement: {
            tagName: string;
            type?: string;
            role?: string;
            ariaExpanded?: string;
            hasPopup?: string;
            placeholder?: string;
            name?: string;
            value?: string;
            isInput: boolean;
          } | null = null;
          if (deepActiveEl && deepActiveEl !== body && deepActiveEl !== document.documentElement) {
            const fTag = deepActiveEl.tagName.toLowerCase();
            const fRole = (deepActiveEl.getAttribute('role') || '').toLowerCase();
            const fExp = deepActiveEl.getAttribute('aria-expanded') || '';
            const fHasPopup = deepActiveEl.getAttribute('aria-haspopup') || (deepActiveEl.getAttribute('aria-autocomplete') ? 'listbox' : '');
            const fIsInput =
              fTag === 'input' ||
              fTag === 'textarea' ||
              (deepActiveEl as HTMLElement).isContentEditable ||
              fRole === 'textbox' ||
              fRole === 'searchbox' ||
              fRole === 'combobox';
            focusedElement = {
              tagName: fTag,
              type: (deepActiveEl as HTMLInputElement).type || '',
              ...(fRole ? { role: fRole } : {}),
              ...(fExp ? { ariaExpanded: fExp } : {}),
              ...(fHasPopup ? { hasPopup: fHasPopup } : {}),
              placeholder: (deepActiveEl as HTMLInputElement).placeholder || '',
              name: (deepActiveEl as HTMLInputElement).name || '',
              value: fIsInput ? ((deepActiveEl as HTMLInputElement).value || (deepActiveEl as HTMLElement).textContent || '').slice(0, 80) : '',
              isInput: fIsInput,
            };
          }

          const sigElCount = document.getElementsByTagName('*').length;
          const sigFocus = focusedElement ? `${focusedElement.tagName}:${focusedElement.value || ''}` : '';
          const quickDomSig = isMain ? `${w.__aiMajorDomEpoch || 0}:${sigElCount}:${pageScrollY}:${sigFocus}` : '';

          const suspectedClosedShadow =
            isMain &&
            document.readyState === 'complete' &&
            emittedInteractive === 0 &&
            pageText.length < 40 &&
            sigElCount > 20 &&
            !isBlockingModal;

          const gridContainerCount = document.querySelectorAll('[role="grid"], [role="treegrid"]').length;
          gridRoleCount += gridContainerCount * 2;

          // Order same-row horizontal sibling controls strictly left-to-right (fixes Notion flexbox/cell DOM inversion)
          let iSort = 0;
          while (iSort < entries.length) {
            const first = entries[iSort];
            if (first.kind !== 'el' || first.area > 40000) {
              iSort++;
              continue;
            }
            let jSort = iSort + 1;
            let minY = first.y;
            let maxY = first.y;
            while (jSort < entries.length) {
              const cand = entries[jSort];
              if (
                cand.kind !== 'el' ||
                cand.area > 40000 ||
                cand.depth !== first.depth ||
                Boolean(cand.inModal) !== Boolean(first.inModal) ||
                Math.max(maxY, cand.y) - Math.min(minY, cand.y) > 10
              ) {
                break;
              }
              if (cand.y < minY) minY = cand.y;
              if (cand.y > maxY) maxY = cand.y;
              jSort++;
            }
            if (jSort - iSort > 1) {
              const rowSlice = entries.slice(iSort, jSort).sort((a, b) => (a.kind === 'el' && b.kind === 'el' ? a.x - b.x : 0));
              for (let k = 0; k < rowSlice.length; k++) {
                entries[iSort + k] = rowSlice[k];
              }
            }
            iSort = jSort;
          }

          return {
            title: fn.sanitize(document.title || '', 70),
            entries,
            emittedInteractive,
            offscreenAboveCount,
            offscreenBelowCount,
            offscreenAboveSamples,
            offscreenBelowSamples,
            hasCanvas,
            hasWorkspaceCanvas,
            uiSignals: {
              canvasCount,
              maxCanvasArea,
              maxCanvasRect,
              canvasCursor,
              largeSvgChartCount,
              gridRoleCount,
              formulaNameHints,
              largestContentEditableArea,
              contentEditableCount,
              blockEditorHints,
              saasViewHints,
              portalOverlayHints,
              sidebarSplitDetected,
              richToolbarHints,
              drawingToolHints,
              zoomPercentHints,
              filterControlHints,
            },
            collectedHrefs,
            visibleIframeCount,
            focusedElement,
            quickDomSig,
            pageScrollY,
            pageText,
            pageTextMeta,
            scrollProgress: {
              scrollY: chosenY,
              maxScrollY: chosenMax,
              viewportHeight: chosenViewH,
              percent,
              atBottom,
              scrollableTarget,
              canScrollUp,
              canScrollDown,
            },
            scrollablePanes: cleanPanes,
            suspectedClosedShadow,
          };
        },
        { offX, offY, vw: frameVw, vh: frameVh, isMain: isMainFrame, wantText: extractText }
      );
    };

    const mainRes = await evalFastFrame(page.mainFrame(), 0, 0, vp.width, vp.height, true, true).catch(() => null);

    if (!mainRes) {
      return {
        title: '',
        accessibilityTree: '',
        elementCount: 0,
        offscreenElements: { aboveCount: 0, belowCount: 0, aboveSamples: [], belowSamples: [] },
        hasCanvas: false,
        hasWorkspaceCanvas: false,
        uiProfile: {
          mode: 'STANDARD_DOM',
          confidence: 'medium',
          signals: [],
          capabilities: ['DOM_AXT'],
          anchors: {},
        },
        focusedElement: null,
        quickDomSig: '',
        pageScrollYVal: 0,
        pageText: '',
        pageTextMeta: { totalChars: 0, aboveChars: 0, inViewportChars: 0, belowViewportChars: 0, remainingBelowChars: 0, source: 'page' },
        scrollProgress: { scrollY: 0, maxScrollY: 0, viewportHeight: vp.height, percent: 100, atBottom: true, scrollableTarget: 'none', canScrollUp: false, canScrollDown: false },
        scrollablePanes: [],
        suspectedClosedShadow: true,
      };
    }

    const lines: string[] = [];
    let totalChars = 0;
    let interactiveCounter = 0;
    const MAX_INTERACTIVE = 320;
    const MAX_LINES = 450;
    const MAX_CHARS = 28000;
    let hasCanvas = Boolean(mainRes.hasCanvas);
    let hasWorkspaceCanvas = Boolean(mainRes.hasWorkspaceCanvas);
    let offscreenAboveCount = Number(mainRes.offscreenAboveCount || 0);
    let offscreenBelowCount = Number(mainRes.offscreenBelowCount || 0);
    const offscreenAboveSamples: string[] = Array.isArray(mainRes.offscreenAboveSamples) ? [...mainRes.offscreenAboveSamples] : [];
    const offscreenBelowSamples: string[] = Array.isArray(mainRes.offscreenBelowSamples) ? [...mainRes.offscreenBelowSamples] : [];
    let firstModalElId: string | undefined;
    let firstSidebarElId: string | undefined;

    const appendFrameEntries = (frame: any, offX: number, offY: number, entries: any[], baseIndent = 0) => {
      for (const item of entries) {
        if (lines.length >= MAX_LINES || totalChars >= MAX_CHARS) break;
        if (item.kind === 'line') {
          const line = `${'  '.repeat(baseIndent)}${item.text}`;
          if (totalChars + line.length + 1 > MAX_CHARS) break;
          lines.push(line);
          totalChars += line.length + 1;
          continue;
        }
        if (interactiveCounter >= MAX_INTERACTIVE) continue;
        const id = `el-${++interactiveCounter}`;
        if (!firstModalElId && item.inModal) firstModalElId = id;
        if (!firstSidebarElId && item.inSidebar) firstSidebarElId = id;
        this.axTargetMap.set(id, {
          frame,
          refKey: item.refKey,
          role: item.role,
          name: item.name,
          value: item.value,
          url: item.url,
          frameOffX: offX,
          frameOffY: offY,
          fallbackPoint: { x: item.x, y: item.y },
        });
        if (typeof item.url === 'string' && item.url.startsWith('http')) {
          this.linkMap.set(id, item.url);
          this.recordObservedUrl(item.url);
        }
        if (item.isCanvas && Number(item.area) >= 1600) hasCanvas = true;
        if (item.isCanvas && Number(item.area) >= 90000) hasWorkspaceCanvas = true;

        const indent = '  '.repeat(Math.min(baseIndent + Number(item.depth || 0), 4));
        let line = `${indent}- [${id}] ${item.role} "${item.name}"`;
        if (item.role === 'link' && typeof item.url === 'string' && item.url.startsWith('http')) {
          try {
            const host = new URL(item.url).hostname.replace(/^www\./, '');
            if (host) line += ` (-> ${host})`;
          } catch {}
        }
        if (item.value && item.value !== item.name) {
          line += ` (value: "${item.value}")`;
        }
        if (Array.isArray(item.extras) && item.extras.length > 0) {
          line += ` [${item.extras.join(', ')}]`;
        }
        line += ` @ (${item.x}, ${item.y})`;
        if (totalChars + line.length + 1 > MAX_CHARS) break;
        lines.push(line);
        totalChars += line.length + 1;
      }
    };

    appendFrameEntries(page.mainFrame(), 0, 0, mainRes.entries || [], 0);
    if (Array.isArray((mainRes as any).collectedHrefs)) {
      for (const h of (mainRes as any).collectedHrefs) this.recordObservedUrl(h);
    }

    const scrollablePanes: ScrollablePaneInfo[] = Array.isArray(mainRes.scrollablePanes) ? [...mainRes.scrollablePanes] : [];
    let pageText: string = mainRes.pageText || '';
    let pageTextMeta: NonNullable<RealBrowserState['pageTextMeta']> = mainRes.pageTextMeta;
    let scrollProgress: NonNullable<RealBrowserState['scrollProgress']> = mainRes.scrollProgress;

    // Only probe child frames when the main-frame DFS actually saw at least one visible viewport <iframe>
    if (Number(mainRes.visibleIframeCount || 0) > 0 && (interactiveCounter < MAX_INTERACTIVE || scrollablePanes.length < 8)) {
      const childFrames = page
        .frames()
        .filter((f) => f !== page.mainFrame() && !f.isDetached() && !this.isNoisyAdFrameUrl(f.url()))
        .slice(0, 6);
      if (childFrames.length > 0) {
        const needIframeText = pageTextMeta.inViewportChars < 120;
        const childResults = await Promise.all(
          childFrames.map((frame) => {
            const inspectFrame = async () => {
              try {
                const fEl = await frame.frameElement();
                const box = await fEl
                  .evaluate(
                    (el, dims) => {
                      const elem = el as HTMLElement;
                      if (!elem || elem.closest('[aria-hidden="true"], [inert]')) return null;
                      let cur: HTMLElement | null = elem;
                      while (cur) {
                        const cs = window.getComputedStyle(cur);
                        if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) <= 0) return null;
                        cur = cur.parentElement;
                      }
                      const selfCs = window.getComputedStyle(elem);
                      if (selfCs.pointerEvents === 'none') return null;
                      const r = elem.getBoundingClientRect();
                      if (r.width < 50 || r.height < 30) return null;
                      if (r.bottom <= 4 || r.top >= dims.vh - 4 || r.right <= 4 || r.left >= dims.vw - 4) return null;
                      const visL = Math.max(0, r.left);
                      const visR = Math.min(dims.vw, r.right);
                      const visT = Math.max(0, r.top);
                      const visB = Math.min(dims.vh, r.bottom);
                      if (visR - visL < 40 || visB - visT < 24) return null;
                      const cx = Math.max(1, Math.min(dims.vw - 1, Math.round((visL + visR) / 2)));
                      const cy = Math.max(1, Math.min(dims.vh - 1, Math.round((visT + visB) / 2)));
                      const hit = document.elementFromPoint(cx, cy);
                      if (hit && hit !== elem && !elem.contains(hit)) {
                        if (!hit.contains(elem)) return null;
                        const hr = hit.getBoundingClientRect();
                        if (hr.width > r.width * 1.6 + 24 || hr.height > r.height * 1.6 + 24) return null;
                      }
                      return {
                        x: Math.round(r.left),
                        y: Math.round(r.top),
                        width: Math.round(r.width),
                        height: Math.round(r.height),
                        visW: Math.round(visR - visL),
                        visH: Math.round(visB - visT),
                        title: elem.getAttribute('title') || elem.getAttribute('aria-label') || '',
                      };
                    },
                    { vw: vp.width, vh: vp.height }
                  )
                  .catch(() => null);
                if (!box) return null;

                const frameRes = await evalFastFrame(
                  frame,
                  box.x,
                  box.y,
                  box.visW,
                  box.visH,
                  false,
                  needIframeText && box.width >= 180 && box.height >= 120
                ).catch(() => null);
                if (!frameRes) return null;
                return { frame, box, frameRes };
              } catch {
                return null;
              }
            };

            return Promise.race([
              inspectFrame(),
              new Promise<null>((resolve) => setTimeout(() => resolve(null), 65)),
            ]);
          })
        );

      for (const item of childResults) {
        if (!item) continue;
        const { frame, box, frameRes } = item;
        const hasInteractive = Array.isArray(frameRes.entries) && frameRes.entries.some((e: any) => e.kind === 'el');
        if (hasInteractive && interactiveCounter < MAX_INTERACTIVE && lines.length < MAX_LINES && totalChars < MAX_CHARS) {
          const fTitle = (box.title || frameRes.title || '').replace(/"/g, "'").trim().slice(0, 70);
          const header = `iframe${fTitle ? ` "${fTitle}"` : ''}`;
          if (totalChars + header.length + 1 <= MAX_CHARS) {
            lines.push(header);
            totalChars += header.length + 1;
            appendFrameEntries(frame, box.x, box.y, frameRes.entries, 1);
          }
        }
        if (frameRes.hasCanvas) hasCanvas = true;
        if (frameRes.hasWorkspaceCanvas) hasWorkspaceCanvas = true;
        if (Array.isArray((frameRes as any).collectedHrefs)) {
          for (const h of (frameRes as any).collectedHrefs) this.recordObservedUrl(h);
        }
        offscreenAboveCount += Number(frameRes.offscreenAboveCount || 0);
        offscreenBelowCount += Number(frameRes.offscreenBelowCount || 0);
        if (Array.isArray(frameRes.scrollablePanes)) {
          for (const fp of frameRes.scrollablePanes) {
            if (scrollablePanes.length < 8) scrollablePanes.push(fp);
          }
        }
        // Also emit frame-level scroll pane if main frame didn't emit root scroll for this iframe
        if (scrollablePanes.length < 8 && box.width >= 110 && box.height >= 75) {
          const alreadyHasIframePane = scrollablePanes.some((p) => p.inIframe && Math.abs(p.x - (box.x + box.width / 2)) < 40);
          if (!alreadyHasIframePane && frameRes.scrollProgress?.maxScrollY > 15) {
            const sp = frameRes.scrollProgress;
            scrollablePanes.push({
              label: (box.title || frameRes.title || 'Iframe pane').slice(0, 42),
              x: Math.round(box.x + box.width / 2),
              y: Math.round(box.y + box.height / 2),
              width: box.width,
              height: box.height,
              scrollY: sp.scrollY,
              maxScrollY: sp.maxScrollY,
              percent: sp.percent,
              canScrollUp: sp.canScrollUp,
              canScrollDown: sp.canScrollDown,
              inModal: false,
              inIframe: true,
            });
          }
        }
        if (frameRes.pageText && frameRes.pageText.length > pageText.length) {
          pageText = frameRes.pageText;
          pageTextMeta = frameRes.pageTextMeta;
        }
      }
      }
    }

    if (scrollProgress.scrollableTarget === 'none' && scrollablePanes.length > 0) {
      const firstScrollable = scrollablePanes.find((p) => p.maxScrollY > 15);
      if (firstScrollable) {
        scrollProgress = {
          scrollY: firstScrollable.scrollY,
          maxScrollY: firstScrollable.maxScrollY,
          viewportHeight: firstScrollable.height,
          percent: firstScrollable.percent,
          atBottom: !firstScrollable.canScrollDown,
          scrollableTarget: 'inner_pane',
          canScrollUp: firstScrollable.canScrollUp,
          canScrollDown: firstScrollable.canScrollDown,
        };
      }
    }

    const suspectedClosedShadow =
      Boolean(mainRes.suspectedClosedShadow) && interactiveCounter === 0 && pageText.length < 40;

    // Aggregate UI rendering signals across main frame and visible child frames (100% DOM/layout driven)
    const sig = { ...(mainRes.uiSignals || {}) } as any;
    let bestCanvasRect: { x: number; y: number; width: number; height: number } | undefined = sig.maxCanvasRect || undefined;
    let bestCanvasArea = Number(sig.maxCanvasArea || 0);
    let bestCanvasCursor = String(sig.canvasCursor || '');
    let totalCanvasCount = Number(sig.canvasCount || 0);
    let totalLargeSvgCharts = Number(sig.largeSvgChartCount || 0);
    let totalGridRoles = Number(sig.gridRoleCount || 0);
    let totalFormulaHints = Number(sig.formulaNameHints || 0);
    let maxContentEditableArea = Number(sig.largestContentEditableArea || 0);
    let totalEditableCount = Number(sig.contentEditableCount || 0);
    let totalBlockEditorHints = Number(sig.blockEditorHints || 0);
    let totalSaasViewHints = Number(sig.saasViewHints || 0);
    let totalPortalOverlays = Number(sig.portalOverlayHints || 0);
    const sidebarSplitDetected = Boolean(sig.sidebarSplitDetected);
    let totalRichToolbar = Number(sig.richToolbarHints || 0);
    let totalDrawingTools = Number(sig.drawingToolHints || 0);
    let totalZoomHints = Number(sig.zoomPercentHints || 0);
    let totalFilterHints = Number(sig.filterControlHints || 0);

    // Also include any child frame signals if present
    // (childResults scope finished above; compute anchors from resolved axTargetMap)
    const anchors: UiProfile['anchors'] = {};
    if (bestCanvasRect) anchors.mainCanvasRect = bestCanvasRect;
    let largestCanvasEntryArea = 0;
    for (const [elId, entry] of this.axTargetMap.entries()) {
      if (entry.role === 'canvas') {
        if (!anchors.mainCanvasEl || bestCanvasArea >= largestCanvasEntryArea) {
          anchors.mainCanvasEl = elId;
          largestCanvasEntryArea = bestCanvasArea;
        }
        continue;
      }
      const nLow = `${entry.name || ''} ${entry.value || ''}`.toLowerCase();
      const nameLowOnly = (entry.name || '').toLowerCase();
      const valTrimmed = (entry.value || '').trim();
      if (
        !anchors.nameBoxEl &&
        (entry.role === 'textbox' || entry.role === 'combobox') &&
        !/\b(?:filter|quarter|period|search|date|year)\b/i.test(nameLowOnly) &&
        (/\b(?:name\s*box|cell\s*ref|go\s*to\s*cell)\b/i.test(nameLowOnly) ||
          (/^[A-Z]{1,3}[1-9][0-9]{0,4}(?::[A-Z]{1,3}[1-9][0-9]{0,4})?$/.test(valTrimmed) &&
            !/^(?:Q[1-4]|H[12]|S[1-4]|V[1-9]|M[1-9]|FY\d+)$/i.test(valTrimmed) &&
            (entry.fallbackPoint?.y || 999) < 260 &&
            (totalGridRoles >= 1 || totalFormulaHints >= 1)))
      ) {
        anchors.nameBoxEl = elId;
      } else if (
        !anchors.formulaBarEl &&
        (entry.role === 'textbox' || entry.role === 'combobox') &&
        /\b(?:formula\s*bar|formula\s*input|\bfx\b)\b/i.test(nLow)
      ) {
        anchors.formulaBarEl = elId;
      } else if (
        !anchors.editorEl &&
        entry.role === 'textbox' &&
        (maxContentEditableArea >= 20000 || totalBlockEditorHints >= 1) &&
        (entry.fallbackPoint?.y || 0) > 70
      ) {
        anchors.editorEl = elId;
      }
    }

    // Track first sidebar & floating overlay anchor internally from resolved entries
    if (firstModalElId) anchors.activeOverlayEl = firstModalElId;
    if (firstSidebarElId) anchors.sidebarEl = firstSidebarElId;

    const vpArea = Math.max(1, vp.width * vp.height);
    const detectedSignals: string[] = [];
    if (totalGridRoles > 0) detectedSignals.push(`grid_roles=${totalGridRoles}`);
    if (totalFormulaHints > 0) detectedSignals.push(`formula_hints=${totalFormulaHints}`);
    if (totalBlockEditorHints > 0) detectedSignals.push(`block_editor=${totalBlockEditorHints}`);
    if (totalSaasViewHints > 0) detectedSignals.push(`saas_views=${totalSaasViewHints}`);
    if (sidebarSplitDetected) detectedSignals.push('sidebar_split=1');
    if (totalPortalOverlays > 0) detectedSignals.push(`portal_overlays=${totalPortalOverlays}`);
    if (maxContentEditableArea >= 12000) detectedSignals.push(`rich_editor_area=${maxContentEditableArea}`);
    if (totalRichToolbar > 0) detectedSignals.push(`rich_toolbar=${totalRichToolbar}`);
    if (bestCanvasArea > 0) detectedSignals.push(`canvas=${totalCanvasCount}(max=${bestCanvasArea}px2)`);
    if (totalDrawingTools > 0) detectedSignals.push(`draw_tools=${totalDrawingTools}`);
    if (totalZoomHints > 0) detectedSignals.push(`zoom_ctrl=${totalZoomHints}`);
    if (totalLargeSvgCharts > 0) detectedSignals.push(`svg_charts=${totalLargeSvgCharts}`);
    if (totalFilterHints > 0) detectedSignals.push(`filters=${totalFilterHints}`);

    let mode: UiRenderingMode = 'STANDARD_DOM';
    let confidence: 'high' | 'medium' = 'high';
    const capabilities: UiCapability[] = ['DOM_AXT'];

    const looksLikeTrueSpreadsheet =
      totalFormulaHints >= 1 ||
      Boolean(anchors.nameBoxEl) ||
      Boolean(anchors.formulaBarEl) ||
      (hasWorkspaceCanvas && (totalCanvasCount === 1 || totalGridRoles >= 1)) ||
      (totalGridRoles >= 6 && totalBlockEditorHints === 0 && totalSaasViewHints < 3);

    const isSpreadsheetSignal =
      looksLikeTrueSpreadsheet &&
      (totalGridRoles >= 3 ||
        (totalFormulaHints >= 1 && (totalGridRoles >= 1 || (hasWorkspaceCanvas && (totalCanvasCount === 1 || Boolean(anchors.formulaBarEl))))) ||
        Boolean(anchors.nameBoxEl && (hasWorkspaceCanvas || totalGridRoles >= 1)) ||
        Boolean(anchors.formulaBarEl && (hasWorkspaceCanvas || totalGridRoles >= 1)));

    const isClassicToolbarDoc = totalRichToolbar >= 4 && totalSaasViewHints < 2 && !sidebarSplitDetected;

    const isSaasWorkspaceSignal =
      !isSpreadsheetSignal &&
      !isClassicToolbarDoc &&
      (totalBlockEditorHints >= 2 ||
        (totalBlockEditorHints >= 1 && (totalSaasViewHints >= 1 || sidebarSplitDetected || totalPortalOverlays > 0)) ||
        (totalSaasViewHints >= 3 && (sidebarSplitDetected || totalEditableCount >= 1 || totalGridRoles >= 1 || totalPortalOverlays > 0)) ||
        (sidebarSplitDetected && totalEditableCount >= 2 && totalRichToolbar < 3));

    const isRichDocSignal =
      !isSpreadsheetSignal &&
      !isSaasWorkspaceSignal &&
      (maxContentEditableArea >= 38000 ||
        (totalRichToolbar >= 3 && (maxContentEditableArea >= 8000 || hasWorkspaceCanvas)));

    const isSpatialCanvasSignal =
      !isSpreadsheetSignal &&
      !isSaasWorkspaceSignal &&
      !isRichDocSignal &&
      hasWorkspaceCanvas &&
      (totalDrawingTools >= 2 ||
        bestCanvasCursor === 'crosshair' ||
        bestCanvasCursor === 'grab' ||
        (bestCanvasArea >= vpArea * 0.35 && totalZoomHints >= 1 && totalLargeSvgCharts === 0) ||
        bestCanvasArea >= vpArea * 0.55);

    const isDataVizSignal =
      !isSpreadsheetSignal &&
      !isSaasWorkspaceSignal &&
      !isRichDocSignal &&
      !isSpatialCanvasSignal &&
      (totalLargeSvgCharts >= 1 ||
        bestCanvasArea >= 35000 ||
        (totalCanvasCount >= 2 && bestCanvasArea >= 15000));

    if (isSpreadsheetSignal) {
      mode = 'GRID_SPREADSHEET';
      capabilities.push('GRID_CLIPBOARD', 'MACRO');
      if (hasCanvas) capabilities.push('CANVAS_VISUAL');
    } else if (isSaasWorkspaceSignal) {
      mode = 'SAAS_WORKSPACE';
      capabilities.push('BLOCK_EDITOR', 'DOC_CLIPBOARD', 'MACRO');
      if (totalPortalOverlays > 0) capabilities.push('PORTAL_OVERLAY');
      if (hasCanvas) capabilities.push('CANVAS_VISUAL');
    } else if (isRichDocSignal) {
      mode = 'RICH_TEXT_EDITOR';
      capabilities.push('DOC_CLIPBOARD', 'MACRO');
      if (hasCanvas) capabilities.push('CANVAS_VISUAL');
    } else if (isSpatialCanvasSignal) {
      mode = 'SPATIAL_CANVAS_WORKSPACE';
      capabilities.push('CANVAS_VISUAL', 'SVG_CLIPBOARD', 'MACRO');
    } else if (isDataVizSignal) {
      mode = 'DATA_VIZ_CANVAS';
      capabilities.push('CANVAS_VISUAL');
      if (totalFilterHints === 0 && totalLargeSvgCharts === 0 && bestCanvasArea < 120000) {
        confidence = 'medium';
      }
    }

    if (totalPortalOverlays > 0 && !capabilities.includes('PORTAL_OVERLAY')) {
      capabilities.push('PORTAL_OVERLAY');
    }

    const uiProfile: UiProfile = {
      mode,
      confidence,
      signals: detectedSignals,
      capabilities,
      ...(totalPortalOverlays > 0 ? { activeOverlayCount: totalPortalOverlays } : {}),
      anchors,
    };

    return {
      title: String(mainRes.title || ''),
      accessibilityTree: lines.join('\n'),
      elementCount: interactiveCounter,
      offscreenElements: {
        aboveCount: offscreenAboveCount,
        belowCount: offscreenBelowCount,
        aboveSamples: offscreenAboveSamples,
        belowSamples: offscreenBelowSamples,
      },
      hasCanvas,
      hasWorkspaceCanvas,
      uiProfile,
      focusedElement: mainRes.focusedElement || null,
      quickDomSig: mainRes.quickDomSig || '',
      pageScrollYVal: Number(mainRes.pageScrollY || 0),
      pageText,
      pageTextMeta,
      scrollProgress,
      scrollablePanes,
      suspectedClosedShadow,
    };
  }

  private async resolveAxEntryBox(
    page: Page,
    axEntry: AxTargetEntry
  ): Promise<{ x: number; y: number; width: number; height: number } | null> {
    if (axEntry.frame && axEntry.refKey) {
      const box = await axEntry.frame
        .evaluate(
          ({ refKey, offX, offY }: { refKey: string; offX: number; offY: number }) => {
            const el = (window as any).__aiRefs?.get(refKey);
            if (!el || !el.isConnected || typeof el.getBoundingClientRect !== 'function') return null;
            const vh = window.innerHeight || 800;
            const vw = window.innerWidth || 1280;
            let r = el.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0 || r.bottom <= 4 || r.top >= vh - 4 || r.right <= 4 || r.left >= vw - 4) {
              el.scrollIntoView({ block: 'center', inline: 'nearest' });
              r = el.getBoundingClientRect();
            }
            if (r.width <= 0 || r.height <= 0) return null;
            return { x: r.left + offX, y: r.top + offY, width: r.width, height: r.height };
          },
          { refKey: axEntry.refKey, offX: axEntry.frameOffX ?? 0, offY: axEntry.frameOffY ?? 0 }
        )
        .catch(() => null);
      if (box) return box;
    }
    if (axEntry.backendDOMNodeId) {
      const pt = (await this.resolveCdpTarget(page, axEntry.backendDOMNodeId)).box;
      if (pt) {
        return {
          x: pt.x + (axEntry.frameOffX ?? 0),
          y: pt.y + (axEntry.frameOffY ?? 0),
          width: pt.width,
          height: pt.height,
        };
      }
    }
    if (axEntry.fallbackPoint) {
      return { x: axEntry.fallbackPoint.x, y: axEntry.fallbackPoint.y, width: 0, height: 0 };
    }
    return null;
  }

  private async _getStateUnsafe(options?: { skipScreenshot?: boolean }): Promise<RealBrowserState> {
    await this.init();
    const page = await this.getActivePage();
    const url = page.url();

    // Run fast extractor first so active page title is reused without redundant page.title() IPCs
    const fastPromise = this.extractFastState(page);
    const shotPromise = !options?.skipScreenshot ? this.capturePageJpegBase64(page) : Promise.resolve('');
    const [fast, screenshotBase64] = await Promise.all([fastPromise, shotPromise]);
    const tabs = await this.getTabs(fast.title || undefined);
    const activeTabEntry = tabs.find((t) => t.id === this.activePageId);
    const title = fast.title || activeTabEntry?.title || 'Chromium';
    let {
      accessibilityTree,
      elementCount,
      offscreenElements,
      hasCanvas,
      hasWorkspaceCanvas,
      uiProfile,
      focusedElement,
      quickDomSig,
      pageScrollYVal,
      pageText,
      pageTextMeta,
      scrollProgress,
      scrollablePanes,
    } = fast;

    // Rare closed-Shadow-DOM automatic safety fallback -> full CDP Accessibility Tree (capped at 500ms)
    if (fast.suspectedClosedShadow) {
      const legacyAx = await Promise.race([
        this.extractNativeAccessibilityTree(page),
        new Promise<{
          accessibilityTree: string;
          elementCount: number;
          offscreenElements: { aboveCount: number; belowCount: number; aboveSamples: string[]; belowSamples: string[] };
          hasCanvas: boolean;
          hasWorkspaceCanvas?: boolean;
        } | null>((resolve) => setTimeout(() => resolve(null), 500)),
      ]);
      if (legacyAx) {
        accessibilityTree = legacyAx.accessibilityTree;
        elementCount = legacyAx.elementCount;
        offscreenElements = legacyAx.offscreenElements;
        hasCanvas = legacyAx.hasCanvas;
        hasWorkspaceCanvas = Boolean(legacyAx.hasWorkspaceCanvas);
      }

      try {
        const vp = page.viewportSize() || { width: 1280, height: 800 };
        const fallbackInfo = await page.evaluate(
          ({ vw, vh }) => {
            const docEl = document.scrollingElement || document.documentElement;
            const body = document.body;
            const pageScrollY = Math.round(window.scrollY || (docEl ? docEl.scrollTop : 0) || 0);
            const sigElCount = document.getElementsByTagName('*').length;
            let fEl: Element | null = document.activeElement;
            let d = 0;
            while (fEl && (fEl as HTMLElement).shadowRoot && (fEl as HTMLElement).shadowRoot!.activeElement && d < 8) {
              d++;
              fEl = (fEl as HTMLElement).shadowRoot!.activeElement;
            }
            let focusedInfo: any = null;
            if (fEl && fEl !== body && fEl !== document.documentElement) {
              const fTag = fEl.tagName.toLowerCase();
              const fIsInput = fTag === 'input' || fTag === 'textarea' || fEl.getAttribute('contenteditable') === 'true';
              focusedInfo = {
                tagName: fTag,
                type: (fEl as HTMLInputElement).type || '',
                placeholder: (fEl as HTMLInputElement).placeholder || '',
                name: (fEl as HTMLInputElement).name || '',
                value: fIsInput ? ((fEl as HTMLInputElement).value || (fEl as HTMLElement).textContent || '') : '',
                isInput: fIsInput,
              };
            }
            return {
              focusedElement: focusedInfo,
              pageScrollY,
              sigElCount,
              pageScrollHeight: Math.max(docEl ? docEl.scrollHeight : 0, body ? body.scrollHeight : 0, vh),
              vw,
              vh,
            };
          },
          { vw: vp.width, vh: vp.height }
        );
        if (fallbackInfo) {
          focusedElement = fallbackInfo.focusedElement;
          pageScrollYVal = fallbackInfo.pageScrollY;
          quickDomSig = `closed:${fallbackInfo.sigElCount}:${pageScrollYVal}:${focusedElement ? `${focusedElement.tagName}:${focusedElement.value || ''}` : ''}`;
        }
      } catch {}
    }

    const elementLinks: Record<string, string> = {};
    for (const [elId, href] of this.linkMap.entries()) {
      elementLinks[elId] = href;
    }

    if (url && url.startsWith('http')) {
      this.recordObservedUrl(url);
    }
    const navStatusInfo = this.lastNavStatusByPage.get(page);
    const lastNavigationHttpStatus =
      navStatusInfo && navStatusInfo.url && url && navStatusInfo.url.split('#')[0] === url.split('#')[0]
        ? navStatusInfo.status
        : undefined;

    const builtState: RealBrowserState = {
      activeTabId: this.activePageId,
      tabs,
      url,
      title,
      screenshotBase64,
      accessibilityTree,
      pageText,
      pageTextMeta,
      scrollProgress,
      scrollablePanes,
      offscreenElements,
      hasCanvas,
      hasWorkspaceCanvas,
      uiProfile,
      elementLinks,
      elementCount,
      focusedElement,
      ...(typeof lastNavigationHttpStatus === 'number' ? { lastNavigationHttpStatus } : {}),
    };

    if (quickDomSig) {
      const sigParts = quickDomSig.split(':');
      const majorEpoch = Number(sigParts[0] || 0);
      const elCount = Number(sigParts[1] || 0);
      const focusSig = sigParts.slice(3).join(':');
      this.lastStateSnapshot = {
        state: builtState,
        capturedAt: Date.now(),
        page,
        url,
        scrollY: pageScrollYVal,
        domSig: quickDomSig,
        majorEpoch,
        elCount,
        focusSig,
        tabCount: tabs.length,
        activeTabId: this.activePageId,
      };
    }

    return builtState;
  }

  public getState(options?: {
    allowReuse?: boolean;
    maxAgeMs?: number;
    skipScreenshot?: boolean;
  }): Promise<RealBrowserState> {
    return this.enqueueBrowserOp(async () => {
      if (options?.allowReuse && this.lastStateSnapshot) {
        const snap = this.lastStateSnapshot;
        const maxAge = options.maxAgeMs ?? 5000;
        if (Date.now() - snap.capturedAt <= maxAge) {
          try {
            if (this.context) {
              const ctxPages = this.context.pages();
              const page = this.pages.get(this.activePageId);
              if (
                page &&
                page === snap.page &&
                !page.isClosed() &&
                ctxPages.length === snap.tabCount &&
                this.activePageId === snap.activeTabId &&
                page.url() === snap.url
              ) {
                const live = await page
                  .evaluate(() => {
                    const w = window as any;
                    const docEl = document.scrollingElement || document.documentElement;
                    const body = document.body;
                    const pageScrollY = Math.round(window.scrollY || (docEl ? docEl.scrollTop : 0) || 0);
                    let fEl: Element | null = document.activeElement;
                    let d = 0;
                    while (fEl && (fEl as HTMLElement).shadowRoot && (fEl as HTMLElement).shadowRoot!.activeElement && d < 8) {
                      d++;
                      fEl = (fEl as HTMLElement).shadowRoot!.activeElement;
                    }
                    let fSig = '';
                    if (fEl && fEl !== body && fEl !== document.documentElement) {
                      const fTag = fEl.tagName.toLowerCase();
                      const fIsInput = fTag === 'input' || fTag === 'textarea' || fEl.getAttribute('contenteditable') === 'true';
                      fSig = `${fTag}:${fIsInput ? ((fEl as HTMLInputElement).value || (fEl as HTMLElement).textContent || '').slice(0, 80) : ''}`;
                    }
                    const sigElCount = document.getElementsByTagName('*').length;
                    return {
                      majorEpoch: Number(w.__aiMajorDomEpoch || 0),
                      sigElCount,
                      pageScrollY,
                      fSig,
                    };
                  })
                  .catch(() => null);

                const isCacheValid = Boolean(
                  live &&
                    live.majorEpoch > 0 &&
                    live.majorEpoch === snap.majorEpoch &&
                    Math.abs(live.pageScrollY - snap.scrollY) <= 4 &&
                    Math.abs(live.sigElCount - snap.elCount) <= 2 &&
                    live.fSig === snap.focusSig
                );

                if (isCacheValid) {
                  if (!options.skipScreenshot && !snap.state.screenshotBase64) {
                    const fastB64 = await this.capturePageJpegBase64(page);
                    if (fastB64) snap.state.screenshotBase64 = fastB64;
                  }
                  return snap.state;
                }
              }
            }
          } catch {}
        }
      }
      return this._getStateUnsafe({ skipScreenshot: options?.skipScreenshot });
    });
  }

  public captureScreenshot(): Promise<string> {
    return this.enqueueBrowserOp(async () => {
      await this.init();
      const page = await this.getActivePage();
      const b64 = await this.capturePageJpegBase64(page);
      if (b64 && this.lastStateSnapshot && this.lastStateSnapshot.page === page) {
        this.lastStateSnapshot.state.screenshotBase64 = b64;
        this.lastStateSnapshot.capturedAt = Date.now();
      }
      return b64;
    });
  }

  // Non-queueing preview screenshot for UI rendering so live preview updates never block agent opQueue
  public async captureScreenshotPreview(): Promise<{ screenshotBase64: string; url: string; activeTabId: string } | null> {
    if (!this.context || this.isInitializing) return null;
    const page = this.pages.get(this.activePageId);
    if (!page || page.isClosed()) return null;
    const now = Date.now();
    if (
      now - this.lastPreviewShotAt < 250 &&
      this.lastStateSnapshot &&
      this.lastStateSnapshot.page === page &&
      this.lastStateSnapshot.state.screenshotBase64
    ) {
      return {
        screenshotBase64: this.lastStateSnapshot.state.screenshotBase64,
        url: page.url(),
        activeTabId: this.activePageId,
      };
    }
    const b64 = await this.capturePageJpegBase64(page);
    if (!b64) return null;
    this.lastPreviewShotAt = Date.now();
    if (this.lastStateSnapshot && this.lastStateSnapshot.page === page) {
      this.lastStateSnapshot.state.screenshotBase64 = b64;
    }
    return {
      screenshotBase64: b64,
      url: page.url(),
      activeTabId: this.activePageId,
    };
  }

  // Wait just until interactive/readable DOM renders after commit (avoids trailing <script defer> stalls AND unhydrated empty SPAs)
  private async waitForDomReady(page: Page, maxWaitMs: number = 650): Promise<void> {
    const deadline = Date.now() + maxWaitMs;
    while (Date.now() < deadline) {
      if (page.isClosed()) return;
      const status = await page
        .evaluate(() => {
          const rs = document.readyState;
          const body = document.body;
          if (!body) return 'wait';
          const interactiveLen = document.querySelectorAll(
            'a[href], button, input, textarea, select, [role="button"], [role="link"], [role="searchbox"]'
          ).length;
          if (interactiveLen >= 3) return 'ready';
          const contentLen = document.querySelectorAll('h1, h2, h3, p, article, main, li').length;
          if (contentLen >= 3) return 'ready';
          if (rs === 'complete') {
            const hasEmptySpaRoot = interactiveLen === 0 && Boolean(document.querySelector('#root, #app, #__next'));
            if (!hasEmptySpaRoot) return 'ready';
          }
          return 'wait';
        })
        .catch((err: any) => {
          const msg = String(err?.message || '');
          return msg.includes('Target closed') || msg.includes('Session closed') ? 'done' : 'wait';
        });
      if (status === 'ready' || status === 'done') return;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return;
      await new Promise((r) => setTimeout(r, Math.min(40, remaining)));
    }
  }

  private normalizeObservedUrl(rawUrl: string): string | null {
    const raw = String(rawUrl || '').trim();
    if (!raw || !/^https?:\/\//i.test(raw)) return null;
    try {
      const u = new URL(raw);
      const host = u.hostname.toLowerCase().replace(/^www\./, '');
      const port = u.port ? `:${u.port}` : '';
      let pathname = u.pathname || '/';
      if (pathname.length > 1 && pathname.endsWith('/')) pathname = pathname.slice(0, -1);
      return `${u.protocol}//${host}${port}${pathname}${u.search}`;
    } catch {
      return null;
    }
  }

  public recordObservedUrl(rawUrl: string): void {
    const norm = this.normalizeObservedUrl(rawUrl);
    if (!norm) return;
    if (this.observedUrls.has(norm)) {
      this.observedUrls.delete(norm);
    } else if (this.observedUrls.size >= 2500) {
      const first = this.observedUrls.values().next().value;
      if (first) this.observedUrls.delete(first);
    }
    this.observedUrls.add(norm);
  }

  public getObservedUrls(): string[] {
    return Array.from(this.observedUrls);
  }

  private async readActiveControlSnapshot(page: Page): Promise<{
    value: string;
    isCombobox: boolean;
    isSearchbox: boolean;
    hasOpenListbox: boolean;
    hasActiveOption: boolean;
    optionCount: number;
  }> {
    return page
      .evaluate(() => {
        let ae: Element | null = document.activeElement;
        let d = 0;
        while (ae && d < 8) {
          d++;
          if ((ae as HTMLElement).shadowRoot && (ae as HTMLElement).shadowRoot!.activeElement) {
            ae = (ae as HTMLElement).shadowRoot!.activeElement;
            continue;
          }
          if (ae.tagName === 'IFRAME') {
            try {
              const idoc = (ae as HTMLIFrameElement).contentDocument;
              if (idoc && idoc.activeElement) {
                ae = idoc.activeElement;
                continue;
              }
            } catch {
              break;
            }
          }
          break;
        }
        let value = '';
        let isCombobox = false;
        let isSearchbox = false;
        let hasActiveOption = false;
        let expanded = false;
        if (ae && ae !== document.body && ae !== document.documentElement) {
          const tag = ae.tagName;
          const role = (ae.getAttribute('role') || '').toLowerCase();
          const inpType = tag === 'INPUT' ? String((ae as HTMLInputElement).type || 'text').toLowerCase() : '';
          const labelHint = `${ae.getAttribute('aria-label') || ''} ${ae.getAttribute('placeholder') || ''} ${ae.getAttribute('name') || ''} ${ae.id || ''}`.toLowerCase();
          const isStructuredPicker = /\b(?:from|to|origin|destination|departure|arrival|city|cities|airport|station|country|state|category|department|assignee|language|currency|timezone|hotel|pickup|drop)\b/i.test(labelHint);
          isSearchbox =
            role === 'searchbox' ||
            inpType === 'search' ||
            (!isStructuredPicker &&
              (/\b(?:search|query|keyword|find|lookup|q)\b/i.test(labelHint) || /twotabsearch|searchbox/i.test(labelHint)));
          expanded = ae.getAttribute('aria-expanded') === 'true';
          isCombobox =
            !isSearchbox &&
            (role === 'combobox' ||
              Boolean(ae.getAttribute('aria-autocomplete')) ||
              ae.getAttribute('aria-haspopup') === 'listbox' ||
              Boolean(ae.getAttribute('list')));
          const activeDesc = ae.getAttribute('aria-activedescendant');
          if (activeDesc && document.getElementById(activeDesc)) {
            hasActiveOption = true;
          }
          if (tag === 'INPUT' || tag === 'TEXTAREA') {
            value = String((ae as HTMLInputElement).value || '');
          } else if ((ae as HTMLElement).isContentEditable) {
            value = String((ae as HTMLElement).textContent || '');
          }
        }
        const optEls = document.querySelectorAll(
          '[role="option"], [role="menuitem"], [role="listbox"] li, [role="listbox"] button, ' +
          '.notion-overlay-container [role="button"], [data-radix-popper-content-wrapper] button, ' +
          '[data-floating-ui-portal] button, .MuiPopover-root button, .ant-popover button'
        );
        let visibleOpts = 0;
        for (let i = 0; i < optEls.length && i < 60; i++) {
          const o = optEls[i] as HTMLElement;
          if (o.closest && o.closest('[aria-hidden="true"], [inert]')) continue;
          const r = o.getBoundingClientRect();
          if (r.width >= 6 && r.height >= 6) {
            const cs = window.getComputedStyle(o);
            if (cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity) > 0) {
              visibleOpts++;
              if (o.getAttribute('aria-selected') === 'true') hasActiveOption = true;
            }
          }
        }
        return {
          value: value.trim().slice(0, 120),
          isCombobox,
          isSearchbox,
          hasOpenListbox: expanded || visibleOpts > 0,
          hasActiveOption,
          optionCount: visibleOpts,
        };
      })
      .catch(() => ({ value: '', isCombobox: false, isSearchbox: false, hasOpenListbox: false, hasActiveOption: false, optionCount: 0 }));
  }

  private async fastGotoAndReady(
    page: Page,
    url: string,
    commitTimeoutMs: number = 15000,
    readyWaitCapMs: number = 700
  ): Promise<void> {
    const resp = await page.goto(url, { waitUntil: 'commit', timeout: commitTimeoutMs });
    if (resp) {
      try {
        const finalUrl = resp.url() || url;
        this.lastNavStatusByPage.set(page, { url: finalUrl, status: resp.status() });
        this.recordObservedUrl(finalUrl);
      } catch {}
    }
    await this.waitForDomReady(page, readyWaitCapMs);
  }

  public goBack(options?: { skipScreenshot?: boolean }): Promise<RealBrowserState> {
    return this.enqueueBrowserOp(async () => {
      await this.init();
      const page = await this.getActivePage();
      try {
        await page.goBack({ waitUntil: 'commit', timeout: 12000 });
        await this.waitForDomReady(page, 600);
      } catch (err: any) {
        console.warn('GoBack notice:', err?.message || err);
      }
      void this.emitScreencastSnapshot(page);
      void this.broadcastMetaNow();
      return this._getStateUnsafe({ skipScreenshot: options?.skipScreenshot });
    });
  }

  public goForward(options?: { skipScreenshot?: boolean }): Promise<RealBrowserState> {
    return this.enqueueBrowserOp(async () => {
      await this.init();
      const page = await this.getActivePage();
      try {
        await page.goForward({ waitUntil: 'commit', timeout: 12000 });
        await this.waitForDomReady(page, 600);
      } catch (err: any) {
        console.warn('GoForward notice:', err?.message || err);
      }
      void this.emitScreencastSnapshot(page);
      void this.broadcastMetaNow();
      return this._getStateUnsafe({ skipScreenshot: options?.skipScreenshot });
    });
  }

  public navigate(url: string, options?: { skipScreenshot?: boolean }): Promise<RealBrowserState> {
    return this.enqueueBrowserOp(async () => {
      await this.init();
      const page = await this.getActivePage();
      let formatted = url.trim();

      const resolvedFromMap = this.resolveUrlFromRef(formatted);
      if (resolvedFromMap) {
        formatted = resolvedFromMap;
      }

      if (!formatted.startsWith('http://') && !formatted.startsWith('https://')) {
        if (formatted.includes('.') && !formatted.includes(' ')) {
          formatted = `https://${formatted}`;
        } else {
          formatted = `https://duckduckgo.com/?q=${encodeURIComponent(formatted)}`;
        }
      }

      try {
        await this.fastGotoAndReady(page, formatted, 18000, 700);
      } catch (err: any) {
        console.warn('Navigation notice:', err.message);
      }

      void this.emitScreencastSnapshot(page);
      void this.broadcastMetaNow();
      return this._getStateUnsafe({ skipScreenshot: options?.skipScreenshot });
    });
  }

  public openTab(url: string = 'https://www.google.com', options?: { skipScreenshot?: boolean }): Promise<RealBrowserState> {
    return this.enqueueBrowserOp(async () => {
      await this.init();
      if (!this.context) throw new Error('Context not initialized');

      const newPage = await this.context.newPage();
      const assignedId = this.registerPage(newPage);
      this.activePageId = assignedId;
      this.lastScreencastBuffer = null;
      void this.broadcastMetaNow();
      await this.ensurePageStealth(newPage);
      await newPage.bringToFront().catch(() => {});
      await this.syncScreencastTarget();

      let formatted = (url || 'https://www.google.com').trim();
      const resolvedFromMap = this.resolveUrlFromRef(formatted);
      if (resolvedFromMap) {
        formatted = resolvedFromMap;
      }

      if (!formatted.startsWith('http://') && !formatted.startsWith('https://')) {
        if (formatted.includes('.') && !formatted.includes(' ')) {
          formatted = `https://${formatted}`;
        } else {
          formatted = `https://duckduckgo.com/?q=${encodeURIComponent(formatted)}`;
        }
      }

      await this.fastGotoAndReady(newPage, formatted, 15000, 650).catch(() => {});
      void this.emitScreencastSnapshot(newPage);
      void this.broadcastMetaNow();
      return this._getStateUnsafe({ skipScreenshot: options?.skipScreenshot });
    });
  }

  private async resolveTabId(rawInput: string): Promise<string | null> {
    const raw = String(rawInput || '').trim();
    if (!raw) return null;

    const clean = raw.replace(/^\[+/, '').replace(/\]+$/, '').replace(/^tab_id\s*=\s*["']?/i, '').replace(/["']$/, '').trim();
    if (!clean) return null;

    if (this.pages.has(clean)) return clean;

    const lower = clean.toLowerCase();
    for (const id of this.pages.keys()) {
      if (id.toLowerCase() === lower) return id;
    }

    if (/^\d+$/.test(clean)) {
      const asTabId = `tab-${clean}`;
      if (this.pages.has(asTabId)) return asTabId;
      const idx = Number(clean) - 1;
      const allIds = Array.from(this.pages.keys());
      if (idx >= 0 && idx < allIds.length) return allIds[idx];
    }

    let bestId: string | null = null;
    let bestScore = 0;
    const tokens = lower.split(/[^a-z0-9]+/).filter((t) => t.length >= 3);

    for (const [id, page] of this.pages.entries()) {
      if (page.isClosed()) continue;
      const urlRaw = page.url() || '';
      const cached = this.pageTitleCache.get(page);
      const title = (
        cached && cached.url === urlRaw
          ? cached.title
          : await Promise.race([
              page.title().catch(() => ''),
              new Promise<string>((resolve) => setTimeout(() => resolve(''), 120)),
            ])
      ).toLowerCase();
      const url = urlRaw.toLowerCase();
      const hay = `${title} ${url}`;
      if (!hay.trim()) continue;
      if (hay.includes(lower)) {
        return id;
      }
      let score = 0;
      for (const tok of tokens) {
        if (hay.includes(tok)) score++;
      }
      if (score > bestScore) {
        bestScore = score;
        bestId = id;
      }
    }

    return bestScore > 0 ? bestId : null;
  }

  public switchTab(tabId: string, options?: { skipScreenshot?: boolean }): Promise<RealBrowserState> {
    return this.enqueueBrowserOp(async () => {
      await this.init();
      await this.syncPages();
      const resolvedId = await this.resolveTabId(tabId);
      if (!resolvedId || !this.pages.has(resolvedId)) {
        const openSummary = Array.from(this.pages.keys()).join(', ') || 'none';
        throw new Error(`Tab "${tabId}" not found. Open tabs: ${openSummary}`);
      }
      this.activePageId = resolvedId;
      this.lastScreencastBuffer = null;
      const page = this.pages.get(resolvedId)!;
      await page.bringToFront().catch(() => {});
      await this.syncScreencastTarget();
      void this.emitScreencastSnapshot(page);
      void this.broadcastMetaNow();
      await page.waitForTimeout(20).catch(() => {});
      return this._getStateUnsafe({ skipScreenshot: options?.skipScreenshot });
    });
  }

  public closeTab(tabId: string, options?: { skipScreenshot?: boolean }): Promise<RealBrowserState> {
    return this.enqueueBrowserOp(async () => {
      await this.init();
      await this.syncPages();
      const resolvedId = await this.resolveTabId(tabId);
      if (!resolvedId || !this.pages.has(resolvedId)) {
        const openSummary = Array.from(this.pages.keys()).join(', ') || 'none';
        throw new Error(`Tab "${tabId}" not found to close. Open tabs: ${openSummary}`);
      }
      if (this.pages.size <= 1) {
        throw new Error('Cannot close the last remaining browser tab.');
      }
      const page = this.pages.get(resolvedId)!;
      this.pages.delete(resolvedId);
      if (this.activePageId === resolvedId) {
        const remaining = Array.from(this.pages.keys());
        this.activePageId = remaining[remaining.length - 1];
        this.lastScreencastBuffer = null;
        const activeP = this.pages.get(this.activePageId);
        if (activeP && !activeP.isClosed()) {
          await activeP.bringToFront().catch(() => {});
        }
      }
      await page.close().catch(() => {});
      await this.syncScreencastTarget();
      const activeP = this.pages.get(this.activePageId);
      if (activeP && !activeP.isClosed()) {
        void this.emitScreencastSnapshot(activeP);
      }
      void this.broadcastMetaNow();
      return this._getStateUnsafe({ skipScreenshot: options?.skipScreenshot });
    });
  }

  private resolveUrlFromRef(ref: string): string | null {
    if (!ref) return null;
    const cleanRef = ref.replace(/^[#\[]/, '').replace(/[\]]$/, '').trim();
    if (this.linkMap.has(cleanRef)) return this.linkMap.get(cleanRef)!;
    if (this.linkMap.has(`#${cleanRef}`)) return this.linkMap.get(`#${cleanRef}`)!;
    if (this.linkMap.has(`L${cleanRef}`)) return this.linkMap.get(`L${cleanRef}`)!;
    return null;
  }

  private hasRecentDocNavigation(page: Page, sinceMs: number = 2500): boolean {
    const reqMap = this.pageInFlightRequests.get(page);
    if (!reqMap || reqMap.size === 0) return false;
    const now = Date.now();
    for (const [req, ts] of reqMap.entries()) {
      if (now - ts > sinceMs) continue;
      try {
        if (typeof req.resourceType === 'function' && req.resourceType() === 'document' && (!req.frame || req.frame() === page.mainFrame())) {
          return true;
        }
      } catch {}
    }
    return false;
  }

  private async readQuickDomSig(page: Page, targetFrame?: any, fastPoll: boolean = false): Promise<string> {
    const mainPromise = page
      .evaluate((skipElCount: boolean) => {
        const w = window as any;
        const fn: any = {};
        if (!w.__aiObsInstalled && document.documentElement) {
          w.__aiObsInstalled = true;
          w.__aiDomEpoch = (w.__aiDomEpoch || 0) + 1;
          w.__aiMajorDomEpoch = (w.__aiMajorDomEpoch || 0) + 1;
          const NOISE_TAGS: Record<string, number> = {
            SVG: 1,
            IMG: 1,
            PICTURE: 1,
            SOURCE: 1,
            VIDEO: 1,
            SCRIPT: 1,
            STYLE: 1,
            LINK: 1,
            META: 1,
            NOSCRIPT: 1,
          };
          fn.bump = (records?: any) => {
            let anyMeaningful = false;
            let anyMajor = false;
            if (Array.isArray(records) && records.length > 0) {
              for (let ri = 0; ri < records.length; ri++) {
                const rec = records[ri];
                const t = rec?.target as any;
                if (!t) {
                  anyMeaningful = true;
                  anyMajor = true;
                  break;
                }
                const tTag = t.tagName ? String(t.tagName).toUpperCase() : '';
                if (t.ownerSVGElement || NOISE_TAGS[tTag]) continue;
                if (rec.type === 'attributes' && rec.attributeName === 'class') {
                  anyMeaningful = true;
                  const role = t.getAttribute ? String(t.getAttribute('role') || '').toLowerCase() : '';
                  if (
                    tTag === 'DIALOG' ||
                    tTag === 'BUTTON' ||
                    tTag === 'A' ||
                    tTag === 'INPUT' ||
                    tTag === 'SELECT' ||
                    role === 'dialog' ||
                    role === 'menu' ||
                    role === 'listbox' ||
                    role === 'option' ||
                    role === 'combobox' ||
                    role === 'tab' ||
                    role === 'alert'
                  ) {
                    anyMajor = true;
                  }
                } else {
                  anyMeaningful = true;
                  anyMajor = true;
                }
                if (anyMeaningful && anyMajor) break;
              }
              if (!anyMeaningful) return;
            } else {
              anyMeaningful = true;
              anyMajor = true;
            }
            if (anyMeaningful) w.__aiDomEpoch = (w.__aiDomEpoch || 0) + 1;
            if (anyMajor) w.__aiMajorDomEpoch = (w.__aiMajorDomEpoch || 0) + 1;
          };
          try {
            const obs = new MutationObserver(fn.bump);
            obs.observe(document.documentElement, {
              childList: true,
              subtree: true,
              characterData: true,
              attributes: true,
              attributeFilter: [
                'class',
                'hidden',
                'disabled',
                'aria-expanded',
                'aria-selected',
                'aria-checked',
                'aria-hidden',
                'inert',
                'open',
                'value',
              ],
            });
            w.__aiObs = obs;
          } catch {}
          document.addEventListener('input', fn.bump, true);
          document.addEventListener('change', fn.bump, true);
          document.addEventListener('toggle', fn.bump, true);
        }

        let ae: Element | null = document.activeElement;
        let depth = 0;
        while (ae && depth < 8) {
          depth++;
          const sr = (ae as HTMLElement).shadowRoot;
          if (sr && sr.activeElement) {
            ae = sr.activeElement;
            continue;
          }
          if (ae.tagName === 'IFRAME') {
            try {
              const iDoc = (ae as HTMLIFrameElement).contentDocument;
              if (iDoc && iDoc.activeElement) {
                ae = iDoc.activeElement;
                continue;
              }
            } catch {}
          }
          break;
        }
        const elCount = skipElCount ? 0 : document.getElementsByTagName('*').length;
        const aeEl = ae as HTMLElement | null;
        const exp = aeEl ? aeEl.getAttribute('aria-expanded') || '' : '';
        const chk = aeEl ? aeEl.getAttribute('aria-checked') || (aeEl as HTMLInputElement).checked || '' : '';
        const sel = aeEl ? aeEl.getAttribute('aria-selected') || '' : '';
        const aeEditable =
          aeEl &&
          (aeEl.tagName === 'INPUT' ||
            aeEl.tagName === 'TEXTAREA' ||
            aeEl.tagName === 'SELECT' ||
            aeEl.isContentEditable)
            ? '1'
            : '0';
        const val = aeEl && (aeEl.tagName === 'INPUT' || aeEl.tagName === 'TEXTAREA') ? String((aeEl as HTMLInputElement).value || '').slice(0, 40) : '';
        let aePath = '';
        let cur: Element | null = ae;
        let steps = 0;
        while (cur && steps < 4) {
          let idx = 0;
          let sib = cur.previousElementSibling;
          while (sib) {
            idx++;
            sib = sib.previousElementSibling;
          }
          const safeId = (cur.id || '').replace(/:/g, '_');
          aePath += `${cur.tagName}#${safeId}[${idx}]>`;
          cur = cur.parentElement;
          steps++;
        }
        const aeName = aeEl
          ? (aeEl.getAttribute('name') || aeEl.getAttribute('placeholder') || aeEl.getAttribute('aria-label') || '')
              .replace(/:/g, ' ')
              .slice(0, 24)
          : '';
        return `${w.__aiDomEpoch || 0}:${elCount}:${Math.round(window.scrollY || 0)}:${aePath}:${aeName}:${exp}:${chk}:${sel}:${aeEditable}:${val}`;
      }, fastPoll)
      .catch((err: any) => {
        const msg = String(err?.message || '');
        if (/Execution context was destroyed|Cannot find context|frame was detached|Target closed/i.test(msg)) {
          return '__NAV__';
        }
        return '';
      });

    if (targetFrame && targetFrame !== page.mainFrame()) {
      const framePromise = targetFrame
        .evaluate((skipElCount: boolean) => {
          const w = window as any;
          const fn: any = {};
          if (!w.__aiObsInstalled && document.documentElement) {
            w.__aiObsInstalled = true;
            w.__aiDomEpoch = (w.__aiDomEpoch || 0) + 1;
            fn.bump = (records?: any) => {
              if (Array.isArray(records) && records.length > 0) {
                let meaningful = false;
                for (let ri = 0; ri < records.length; ri++) {
                  const t = records[ri]?.target as any;
                  if (!t) {
                    meaningful = true;
                    break;
                  }
                  if (t.ownerSVGElement || t.tagName === 'svg' || t.tagName === 'SVG') continue;
                  meaningful = true;
                  break;
                }
                if (!meaningful) return;
              }
              w.__aiDomEpoch = (w.__aiDomEpoch || 0) + 1;
            };
            try {
              const obs = new MutationObserver(fn.bump);
              obs.observe(document.documentElement, {
                childList: true,
                subtree: true,
                characterData: true,
                attributes: true,
                attributeFilter: ['class', 'hidden', 'disabled', 'aria-expanded', 'aria-selected', 'aria-checked', 'open', 'value'],
              });
              w.__aiObs = obs;
            } catch {}
            document.addEventListener('input', fn.bump, true);
            document.addEventListener('change', fn.bump, true);
          }
          const elCount = skipElCount ? 0 : document.getElementsByTagName('*').length;
          return `${w.__aiDomEpoch || 0}:${elCount}:${Math.round(window.scrollY || 0)}`;
        }, fastPoll)
        .catch((err: any) => {
          const msg = String(err?.message || '');
          if (/Execution context was destroyed|Cannot find context|frame was detached/i.test(msg)) {
            return '__NAV__';
          }
          return '';
        });
      const [mSig, fSig] = await Promise.all([mainPromise, framePromise]);
      if (mSig === '__NAV__' || fSig === '__NAV__') return '__NAV__';
      return fSig ? `${mSig}|f:${fSig}` : mSig;
    }

    return mainPromise;
  }

  private async waitFastSettle(
    page: Page,
    preUrl: string,
    initialPagesCount: number,
    preDomSig: string,
    maxWaitMs: number = 140,
    targetFrame?: any,
    ignoreNonInputFocusOnly: boolean = false
  ): Promise<boolean> {
    const start = Date.now();
    let step = 0;
    // Strip static elCount (and optionally focus on non-editable buttons/divs) when polling fast
    const stripElCount = (sig: string): string => {
      if (!sig || sig === '__NAV__') return sig;
      const parts = sig.split('|f:');
      const normalizeMain = (m: string): string => {
        const fields = m.split(':');
        if (fields.length >= 2) fields[1] = '0';
        if (ignoreNonInputFocusOnly && fields.length >= 9 && fields[8] !== '1') {
          fields[3] = '';
          fields[4] = '';
        }
        return fields.join(':');
      };
      const normMain = normalizeMain(parts[0]);
      const normFrame = parts[1] ? parts[1].replace(/^(\d+):\d+:/, '$1:0:') : '';
      return normFrame ? `${normMain}|f:${normFrame}` : normMain;
    };
    const baseSig = stripElCount(preDomSig);

    while (Date.now() - start < maxWaitMs) {
      await new Promise((r) => setTimeout(r, step === 0 ? 18 : 30));
      step++;
      const pagesNow = (this.context?.pages() || []).length;
      if (pagesNow > initialPagesCount || page.url() !== preUrl || this.hasRecentDocNavigation(page, 1200)) {
        return true;
      }
      const sigNow = await this.readQuickDomSig(page, targetFrame, true);
      if (sigNow === '__NAV__') return true;
      if (sigNow && stripElCount(sigNow) !== baseSig) return true;
    }
    return false;
  }

  private async verifyTargetAtPoint(
    page: Page,
    x: number,
    y: number,
    expectedName: string
  ): Promise<{ ok: boolean; reason?: string }> {
    return page
      .evaluate(
        ({ px, py, expName }) => {
          let hit = document.elementFromPoint(px, py) as HTMLElement | null;
          let sdDepth = 0;
          while (hit && (hit as HTMLElement).shadowRoot && sdDepth < 6) {
            sdDepth++;
            const innerHit = (hit as HTMLElement).shadowRoot!.elementFromPoint(px, py) as HTMLElement | null;
            if (!innerHit || innerHit === hit) break;
            hit = innerHit;
          }
          if (!hit) return { ok: false, reason: 'No element at target coordinates' };
          if (hit.tagName === 'CANVAS' || hit.tagName === 'IFRAME') return { ok: true };
          const interactive =
            (hit.closest(
              'button, a, input, textarea, select, label, [role="button"], [role="link"], [role="tab"], [role="menuitem"], [role="option"], [role="combobox"], [role="checkbox"], [role="radio"], [contenteditable="true"], [onclick]'
            ) as HTMLElement | null) || hit;

          let labelText = '';
          if (interactive.id) {
            try {
              const extLabels = document.querySelectorAll(`label[for="${CSS.escape(interactive.id)}"]`);
              for (let i = 0; i < extLabels.length; i++) {
                const lt = ((extLabels[i] as HTMLElement).innerText || extLabels[i].textContent || '').trim();
                if (lt) labelText += ` ${lt}`;
              }
            } catch {}
          }
          const parentLabel = interactive.closest('label') as HTMLElement | null;
          if (parentLabel) {
            const plt = (parentLabel.innerText || parentLabel.textContent || '').trim();
            if (plt) labelText += ` ${plt}`;
          }
          const labelledByIds = (interactive.getAttribute('aria-labelledby') || '').trim();
          if (labelledByIds) {
            for (const lid of labelledByIds.split(/\s+/)) {
              const lEl = document.getElementById(lid);
              if (lEl) {
                const lt = (lEl.innerText || lEl.textContent || '').trim();
                if (lt) labelText += ` ${lt}`;
              }
            }
          }

          const actualLabel = [
            interactive.getAttribute('aria-label') || '',
            labelText,
            interactive.getAttribute('title') || '',
            interactive.getAttribute('placeholder') || '',
            interactive.getAttribute('name') || '',
            interactive.id || '',
            interactive.innerText || interactive.textContent || '',
          ]
            .join(' ')
            .replace(/\s+/g, ' ')
            .trim();

          const expNorm = String(expName || '').replace(/\s+/g, ' ').trim().toLowerCase();
          const actNorm = actualLabel.toLowerCase();
          if (expNorm && actNorm && expNorm.length >= 2) {
            if (actNorm.includes(expNorm) || expNorm.includes(actNorm)) return { ok: true };
            const expTokens = expNorm.split(/[^a-z0-9]+/).filter((t) => t.length >= 3);
            if (expTokens.length > 0 && expTokens.some((tok) => actNorm.includes(tok))) {
              return { ok: true };
            }
            if (
              interactive.tagName === 'INPUT' &&
              (interactive.getAttribute('role') === 'searchbox' ||
                (interactive as HTMLInputElement).type === 'search' ||
                /\bsearch\b/.test(expNorm)) &&
              /\bsearch\b/.test(actNorm)
            ) {
              return { ok: true };
            }
            return { ok: false, reason: `Expected "${expName}" at (${px}, ${py}) but found "${actualLabel.slice(0, 60)}"` };
          }
          return { ok: true };
        },
        { px: x, py: y, expName: expectedName }
      )
      .catch(() => ({ ok: true }));
  }

  private async _clickUnsafe(
    target: string,
    options?: { skipScreenshot?: boolean }
  ): Promise<{ success: boolean; message: string; state: RealBrowserState }> {
    await this.init();
    const page = await this.getActivePage();
    const stateOpts = { skipScreenshot: options?.skipScreenshot };

    try {
      let selector = target.trim();

      // Check if reference points to a mapped link
      if (selector.startsWith('#L') || selector.startsWith('L') || (selector.startsWith('[') && selector.includes('L'))) {
        const cleanRef = selector.replace(/^[#\[]/, '').replace(/[\]]$/, '');
        const realUrl = this.linkMap.get(cleanRef) || this.linkMap.get(`#${cleanRef}`) || this.linkMap.get(`L${cleanRef}`);
        if (realUrl) {
          await this.fastGotoAndReady(page, realUrl, 12000, 650).catch(() => {});
          const state = await this._getStateUnsafe(stateOpts);
          return { success: true, message: `Navigated to ${realUrl}`, state };
        }
      }

      const initialPagesCount = this.context?.pages().length || 1;
      const preUrl = page.url();
      const axId = this.normalizeTargetId(selector);
      const axEntry = this.axTargetMap.get(axId);
      const preDomSig = await this.readQuickDomSig(page, axEntry?.frame);
      const isCanvasTarget = axEntry?.role === 'canvas';
      let clicked = false;
      let changed = false;

      if (axEntry) {
        if (axEntry.frame && axEntry.refKey) {
          const refKey = axEntry.refKey;
          const offX = axEntry.frameOffX ?? 0;
          const offY = axEntry.frameOffY ?? 0;
          const isChildFrame = axEntry.frame !== page.mainFrame();

          const hitCheck: {
            stale?: boolean;
            canMouseClick: boolean;
            cx?: number;
            cy?: number;
            isLinkOrCheck?: boolean;
            needsHoverWake?: boolean;
            directMouseHit?: boolean;
          } = await axEntry.frame
            .evaluate(
              ({ rKey, frameOffX, frameOffY }: { rKey: string; frameOffX: number; frameOffY: number }) => {
                const rawEl = (window as any).__aiRefs?.get(rKey) as HTMLElement | undefined;
                if (!rawEl || !rawEl.isConnected || typeof rawEl.getBoundingClientRect !== 'function') {
                  return { stale: true, canMouseClick: false };
                }
                const doc = rawEl.ownerDocument || document;
                const win = doc.defaultView || window;
                const docVw = win.innerWidth || 1280;
                const docVh = win.innerHeight || 800;
                const tag = rawEl.tagName;
                const inpTp = tag === 'INPUT' ? String((rawEl as HTMLInputElement).type || '').toLowerCase() : '';
                const isLinkOrCheck =
                  (tag === 'A' && rawEl.hasAttribute('href')) ||
                  (tag === 'INPUT' && (inpTp === 'checkbox' || inpTp === 'radio'));
                const elCs = win.getComputedStyle(rawEl);
                let isHoverHidden = Boolean(
                  elCs &&
                    (elCs.pointerEvents === 'none' ||
                      Number(elCs.opacity) <= 0 ||
                      elCs.visibility === 'hidden' ||
                      elCs.visibility === 'collapse')
                );
                if (!isHoverHidden) {
                  let ap: HTMLElement | null = rawEl.parentElement;
                  for (let d = 0; d < 4 && ap && ap !== doc.body; d++) {
                    const acs = win.getComputedStyle(ap);
                    if (
                      acs &&
                      (acs.pointerEvents === 'none' ||
                        Number(acs.opacity) <= 0 ||
                        acs.visibility === 'hidden' ||
                        acs.visibility === 'collapse')
                    ) {
                      isHoverHidden = true;
                      break;
                    }
                    ap = ap.parentElement;
                  }
                }
                let r = rawEl.getBoundingClientRect();
                if (r.width <= 0 || r.height <= 0 || r.bottom <= 4 || r.top >= docVh - 4 || r.right <= 4 || r.left >= docVw - 4) {
                  rawEl.scrollIntoView({ block: 'center', inline: 'nearest' });
                  r = rawEl.getBoundingClientRect();
                }
                if (r.width <= 0 || r.height <= 0) return { canMouseClick: false, isLinkOrCheck, needsHoverWake: isHoverHidden };
                const visL = Math.max(0, r.left);
                const visR = Math.min(docVw, r.right);
                const visT = Math.max(0, r.top);
                const visB = Math.min(docVh, r.bottom);
                if (visR - visL < 2 || visB - visT < 2) return { canMouseClick: false, isLinkOrCheck, needsHoverWake: isHoverHidden };
                const lcX = Math.max(1, Math.min(docVw - 1, Math.round((visL + visR) / 2)));
                const lcY = Math.max(1, Math.min(docVh - 1, Math.round((visT + visB) / 2)));
                const visW = visR - visL;
                const visH = visB - visT;
                const probePts: Array<[number, number]> = [
                  [lcX, lcY],
                  [Math.max(1, Math.min(docVw - 1, Math.round(visL + visW * 0.25))), lcY],
                  [Math.max(1, Math.min(docVw - 1, Math.round(visL + visW * 0.75))), lcY],
                  [lcX, Math.max(1, Math.min(docVh - 1, Math.round(visT + visH * 0.25)))],
                  [lcX, Math.max(1, Math.min(docVh - 1, Math.round(visT + visH * 0.75)))],
                ];
                const rootNode = rawEl.getRootNode ? (rawEl.getRootNode() as Document | ShadowRoot) : doc;
                const elArea = Math.max(1, r.width * r.height);
                const OVERLAY_SEL =
                  '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [aria-modal="true"], .notion-overlay-container, [data-radix-popper-content-wrapper], [data-floating-ui-portal], .MuiPopover-root, .ant-popover, .tippy-box';

                for (let s = 0; s < probePts.length; s++) {
                  const sx = probePts[s][0];
                  const sy = probePts[s][1];
                  let hit: Element | null = null;
                  try {
                    hit =
                      (rootNode && typeof (rootNode as ShadowRoot).elementFromPoint === 'function'
                        ? (rootNode as ShadowRoot).elementFromPoint(sx, sy)
                        : null) || doc.elementFromPoint(sx, sy);
                  } catch {}
                  if (!hit) continue;
                  let ok = false;
                  let directMouseHit = false;
                  const hitLabel = hit.tagName === 'LABEL' ? (hit as HTMLLabelElement) : (hit.closest ? (hit.closest('label') as HTMLLabelElement | null) : null);
                  const hitOverlay: Element | null = typeof hit.closest === 'function' ? hit.closest(OVERLAY_SEL) : null;
                  if (hit === rawEl || rawEl.contains(hit)) {
                    ok = true;
                    directMouseHit = true;
                  } else if (hitLabel && (hitLabel.control === rawEl || (rawEl.id && hitLabel.getAttribute('for') === rawEl.id))) {
                    ok = true;
                    directMouseHit = true;
                  } else if (hit.contains(rawEl)) {
                    if (isHoverHidden) {
                      ok = true;
                    } else if (!hitOverlay || hitOverlay.contains(rawEl)) {
                      const hr = hit.getBoundingClientRect();
                      ok =
                        (hr.width * hr.height <= elArea * 2.4 && hr.width <= r.width * 1.8 + 20 && hr.height <= r.height * 1.8 + 20) ||
                        (hr.height <= 90 && hr.width <= 520);
                    }
                  } else if (rawEl.parentElement && rawEl.parentElement.contains(hit)) {
                    if (isHoverHidden) {
                      ok = true;
                    } else if (!hitOverlay || hitOverlay.contains(rawEl)) {
                      const pr = rawEl.parentElement.getBoundingClientRect();
                      ok =
                        (pr.width <= r.width * 1.8 + 20 && pr.height <= r.height * 1.8 + 20) ||
                        (pr.height <= 90 && pr.width <= 520);
                    }
                  } else if (isHoverHidden) {
                    if (!hitOverlay || hitOverlay.contains(rawEl)) {
                      let anc: HTMLElement | null = rawEl.parentElement;
                      for (let up = 0; up < 4 && anc && anc !== doc.body && anc !== doc.documentElement; up++) {
                        if (anc.contains(hit)) {
                          const ar = anc.getBoundingClientRect();
                          if (ar.height <= 260 && ar.width <= docVw * 0.96) {
                            ok = true;
                          }
                          break;
                        }
                        anc = anc.parentElement;
                      }
                    }
                  }
                  if (ok) {
                    const vx = Math.max(1, Math.min(1279, Math.round(sx + frameOffX)));
                    const vy = Math.max(1, Math.min(799, Math.round(sy + frameOffY)));
                    return { canMouseClick: true, cx: vx, cy: vy, isLinkOrCheck, needsHoverWake: isHoverHidden, directMouseHit };
                  }
                }
                return { canMouseClick: false, isLinkOrCheck, needsHoverWake: isHoverHidden };
              },
              { rKey: refKey, frameOffX: offX, frameOffY: offY }
            )
            .catch(() => ({ stale: true, canMouseClick: false }));

          if (hitCheck.stale && axEntry.fallbackPoint) {
            if (!isCanvasTarget) {
              const check = await this.verifyTargetAtPoint(page, axEntry.fallbackPoint.x, axEntry.fallbackPoint.y, axEntry.name);
              if (!check.ok) {
                const state = await this._getStateUnsafe(stateOpts);
                return {
                  success: false,
                  message: `Refused click on stale ${selector}: ${check.reason}`,
                  state,
                };
              }
            }
            await page.mouse.move(axEntry.fallbackPoint.x, axEntry.fallbackPoint.y, { steps: 1 }).catch(() => {});
            await page.mouse.down().catch(() => {});
            await new Promise((r) => setTimeout(r, 20));
            await page.mouse.up().catch(() => {});
            clicked = true;
            changed = await this.waitFastSettle(page, preUrl, initialPagesCount, preDomSig, 240, undefined, true);
          } else if (!hitCheck.stale) {
            if (hitCheck.canMouseClick && isChildFrame && typeof hitCheck.cx === 'number' && typeof hitCheck.cy === 'number') {
              const topIframeClear = await page
                .evaluate(({ px, py }) => {
                  let topHit = document.elementFromPoint(px, py) as HTMLElement | null;
                  let d = 0;
                  while (topHit && topHit.shadowRoot && d < 6) {
                    d++;
                    const next = topHit.shadowRoot.elementFromPoint(px, py) as HTMLElement | null;
                    if (!next || next === topHit) break;
                    topHit = next;
                  }
                  return Boolean(topHit && topHit.tagName === 'IFRAME');
                }, { px: hitCheck.cx, py: hitCheck.cy })
                .catch(() => false);
              if (!topIframeClear) hitCheck.canMouseClick = false;
            }

            let usedMouse = false;
            let clickSettleSig = preDomSig;
            if (hitCheck.canMouseClick && typeof hitCheck.cx === 'number' && typeof hitCheck.cy === 'number') {
              await page.mouse.move(hitCheck.cx, hitCheck.cy, { steps: hitCheck.needsHoverWake ? 2 : 1 }).catch(() => {});
              let canProceedPointer = true;
              if (hitCheck.needsHoverWake) {
                await new Promise((r) => setTimeout(r, 40));
                canProceedPointer = await axEntry.frame
                  .evaluate((rKey: string) => {
                    const t = (window as any).__aiRefs?.get(rKey) as HTMLElement | undefined;
                    if (!t || !t.isConnected) return false;
                    const cs = (t.ownerDocument?.defaultView || window).getComputedStyle(t);
                    return Boolean(cs && cs.pointerEvents !== 'none' && cs.visibility !== 'hidden');
                  }, refKey)
                  .catch(() => false);
              }
              if (canProceedPointer) {
                // Re-baseline DOM epoch after mouse.move so hover-highlight class changes don't make waitFastSettle skip waiting for async click effects
                if (page.url() === preUrl && !this.hasRecentDocNavigation(page, 1200)) {
                  const postMoveSig = await this.readQuickDomSig(page, axEntry.frame, true);
                  if (postMoveSig && postMoveSig !== '__NAV__') clickSettleSig = postMoveSig;
                }
                await page.mouse.down().catch(() => {});
                await new Promise((r) => setTimeout(r, 25));
                await page.mouse.up().catch(() => {});
                usedMouse = true;
                clicked = true;
              } else {
                await axEntry.frame
                  .evaluate((rKey: string) => {
                    const t = (window as any).__aiRefs?.get(rKey) as HTMLElement | undefined;
                    if (t) {
                      if (typeof t.focus === 'function') t.focus();
                      if (typeof t.click === 'function') t.click();
                    }
                  }, refKey)
                  .catch(() => {});
                clicked = true;
              }
            } else {
              await axEntry.frame
                .evaluate((rKey: string) => {
                  const t = (window as any).__aiRefs?.get(rKey) as HTMLElement | undefined;
                  if (t) {
                    if (typeof t.focus === 'function') t.focus();
                    if (typeof t.click === 'function') t.click();
                  }
                }, refKey)
                .catch(() => {});
              clicked = true;
            }

            if (clicked) {
              changed = await this.waitFastSettle(page, preUrl, initialPagesCount, clickSettleSig, 260, axEntry.frame, true);
              if (!changed && !this.hasRecentDocNavigation(page, 1500)) {
                const isTargetFocused = await axEntry.frame
                  .evaluate(
                    ({ rKey, allowAnyRoleFocus }: { rKey: string; allowAnyRoleFocus: boolean }) => {
                      const t = (window as any).__aiRefs?.get(rKey) as HTMLElement | undefined;
                      if (!t) return false;
                      const doc = t.ownerDocument || document;
                      let ae: Element | null = doc.activeElement;
                      let d = 0;
                      while (ae && (ae as HTMLElement).shadowRoot && (ae as HTMLElement).shadowRoot!.activeElement && d < 6) {
                        d++;
                        ae = (ae as HTMLElement).shadowRoot!.activeElement;
                      }
                      if (!ae || ae === doc.body) return false;
                      const matched =
                        ae === t ||
                        t.contains(ae) ||
                        (t.tagName === 'LABEL' && ((t as HTMLLabelElement).control === ae || (ae.id && t.getAttribute('for') === ae.id)));
                      if (!matched) return false;
                      if (allowAnyRoleFocus) return true;
                      const aeEl = ae as HTMLElement;
                      const role = (aeEl.getAttribute?.('role') || '').toLowerCase();
                      return (
                        aeEl.tagName === 'INPUT' ||
                        aeEl.tagName === 'TEXTAREA' ||
                        aeEl.tagName === 'SELECT' ||
                        aeEl.isContentEditable ||
                        role === 'textbox' ||
                        role === 'searchbox' ||
                        role === 'combobox'
                      );
                    },
                    { rKey: refKey, allowAnyRoleFocus: Boolean(hitCheck.directMouseHit) }
                  )
                  .catch(() => false);
                if (isTargetFocused) changed = true;
              }
              if (
                !changed &&
                !isCanvasTarget &&
                usedMouse &&
                !hitCheck.isLinkOrCheck &&
                !hitCheck.directMouseHit &&
                !this.hasRecentDocNavigation(page, 1500)
              ) {
                await axEntry.frame
                  .evaluate((rKey: string) => {
                    const t = (window as any).__aiRefs?.get(rKey) as HTMLElement | undefined;
                    if (t) {
                      if (typeof t.focus === 'function') t.focus();
                      if (typeof t.click === 'function') t.click();
                    }
                  }, refKey)
                  .catch(() => {});
                changed = await this.waitFastSettle(page, preUrl, initialPagesCount, clickSettleSig, 120, axEntry.frame, true);
              }
            }
          }
        } else if (axEntry.backendDOMNodeId) {
          const { cdp, box, objectId } = await this.resolveCdpTarget(page, axEntry.backendDOMNodeId);
          const offX = axEntry.frameOffX ?? 0;
          const offY = axEntry.frameOffY ?? 0;

          // Tight multi-point hit-test & viewport check before firing pointer events
          let hitCheck: { canMouseClick: boolean; cx?: number; cy?: number; inIframe?: boolean } = {
            canMouseClick: false,
          };
          if (objectId) {
            try {
              const evalHit = await cdp.send('Runtime.callFunctionOn', {
                objectId,
                arguments: [{ value: offX }, { value: offY }],
                functionDeclaration: `function(frameOffX, frameOffY) {
                  const rawEl = this.nodeType === 3 ? this.parentElement : this;
                  if (!rawEl || typeof rawEl.getBoundingClientRect !== 'function') return { canMouseClick: false };
                  const doc = rawEl.ownerDocument || document;
                  const win = doc.defaultView || window;
                  const docVw = win.innerWidth || 1280;
                  const docVh = win.innerHeight || 800;
                  const inIframe = doc !== document;
                  let r = rawEl.getBoundingClientRect();
                  if (r.width <= 0 || r.height <= 0 || r.bottom <= 4 || r.top >= docVh - 4 || r.right <= 4 || r.left >= docVw - 4) {
                    rawEl.scrollIntoView({ block: 'center', inline: 'nearest' });
                    r = rawEl.getBoundingClientRect();
                  }
                  if (r.width <= 0 || r.height <= 0) return { canMouseClick: false, inIframe };
                  const visL = Math.max(0, r.left);
                  const visR = Math.min(docVw, r.right);
                  const visT = Math.max(0, r.top);
                  const visB = Math.min(docVh, r.bottom);
                  if (visR - visL < 2 || visB - visT < 2) return { canMouseClick: false, inIframe };
                  const lcX = Math.max(1, Math.min(docVw - 1, Math.round((visL + visR) / 2)));
                  const lcY = Math.max(1, Math.min(docVh - 1, Math.round((visT + visB) / 2)));
                  const visW = visR - visL;
                  const sampleXs = [
                    lcX,
                    Math.max(1, Math.min(docVw - 1, Math.round(visL + visW * 0.25))),
                    Math.max(1, Math.min(docVw - 1, Math.round(visL + visW * 0.75))),
                  ];
                  const rootNode = rawEl.getRootNode ? rawEl.getRootNode() : doc;
                  const elArea = Math.max(1, r.width * r.height);

                  for (let s = 0; s < sampleXs.length; s++) {
                    const sx = sampleXs[s];
                    const sy = lcY;
                    let hit = null;
                    try {
                      hit =
                        (rootNode && typeof rootNode.elementFromPoint === 'function' ? rootNode.elementFromPoint(sx, sy) : null) ||
                        doc.elementFromPoint(sx, sy);
                    } catch {}
                    if (!hit) continue;
                    let ok = false;
                    const hitLabel = hit.tagName === 'LABEL' ? hit : (hit.closest ? hit.closest('label') : null);
                    if (hit === rawEl || rawEl.contains(hit)) {
                      ok = true;
                    } else if (hitLabel && (hitLabel.control === rawEl || (rawEl.id && hitLabel.getAttribute('for') === rawEl.id))) {
                      ok = true;
                    } else if (hit.contains(rawEl)) {
                      const hr = hit.getBoundingClientRect();
                      ok = hr.width * hr.height <= elArea * 2.4 && hr.width <= r.width * 1.8 + 20 && hr.height <= r.height * 1.8 + 20;
                    } else if (rawEl.parentElement && rawEl.parentElement.contains(hit)) {
                      const pr = rawEl.parentElement.getBoundingClientRect();
                      ok = pr.width <= r.width * 1.8 + 20 && pr.height <= r.height * 1.8 + 20;
                    }
                    if (ok) {
                      const vx = Math.max(1, Math.min(1279, Math.round(sx + frameOffX)));
                      const vy = Math.max(1, Math.min(799, Math.round(sy + frameOffY)));
                      return { canMouseClick: true, cx: vx, cy: vy, inIframe };
                    }
                  }
                  return { canMouseClick: false, inIframe };
                }`,
                returnByValue: true,
              });
              hitCheck = evalHit?.result?.value || { canMouseClick: false };
            } catch {}
          }

          // For iframe elements, verify the top-level document (including Shadow DOM hosts) isn't covering the iframe spot
          if (hitCheck.canMouseClick && hitCheck.inIframe && typeof hitCheck.cx === 'number' && typeof hitCheck.cy === 'number') {
            const topIframeClear = await page
              .evaluate(({ px, py }) => {
                let topHit = document.elementFromPoint(px, py) as HTMLElement | null;
                let d = 0;
                while (topHit && topHit.shadowRoot && d < 6) {
                  d++;
                  const next = topHit.shadowRoot.elementFromPoint(px, py) as HTMLElement | null;
                  if (!next || next === topHit) break;
                  topHit = next;
                }
                return Boolean(topHit && topHit.tagName === 'IFRAME');
              }, { px: hitCheck.cx, py: hitCheck.cy })
              .catch(() => false);
            if (!topIframeClear) {
              hitCheck.canMouseClick = false;
            }
          }

          let usedMouse = false;
          if (hitCheck.canMouseClick && typeof hitCheck.cx === 'number' && typeof hitCheck.cy === 'number') {
            await page.mouse.move(hitCheck.cx, hitCheck.cy, { steps: 2 }).catch(() => {});
            await page.mouse.down().catch(() => {});
            await new Promise((r) => setTimeout(r, 25));
            await page.mouse.up().catch(() => {});
            usedMouse = true;
            clicked = true;
          } else if (objectId) {
            // Element is covered by an overlay/sticky header or occluded -> trigger real DOM focus+click directly on exact target node
            await cdp
              .send('Runtime.callFunctionOn', {
                objectId,
                functionDeclaration:
                  'function() { const t = this.nodeType === 3 ? this.parentElement : this; if (t) { if (typeof t.focus === "function") t.focus(); if (typeof t.click === "function") t.click(); } }',
              })
              .catch(() => {});
            clicked = true;
          } else if (box && offX === 0 && offY === 0) {
            const clickX = Math.max(1, Math.min(1279, Math.round(box.x + box.width / 2)));
            const clickY = Math.max(1, Math.min(799, Math.round(box.y + box.height / 2)));
            await page.mouse.move(clickX, clickY, { steps: 2 }).catch(() => {});
            await page.mouse.down().catch(() => {});
            await new Promise((r) => setTimeout(r, 25));
            await page.mouse.up().catch(() => {});
            usedMouse = true;
            clicked = true;
          }

          if (clicked) {
            changed = await this.waitFastSettle(page, preUrl, initialPagesCount, preDomSig, 220);

            // Check if focus landed cleanly on the target (or inside its control/shadow/iframe)
            if (!changed && objectId) {
              const isTargetFocused = await cdp
                .send('Runtime.callFunctionOn', {
                  objectId,
                  functionDeclaration: `function() {
                    const t = this.nodeType === 3 ? this.parentElement : this;
                    if (!t) return false;
                    const doc = t.ownerDocument || document;
                    let ae = doc.activeElement;
                    let d = 0;
                    while (ae && ae.shadowRoot && ae.shadowRoot.activeElement && d < 6) {
                      d++;
                      ae = ae.shadowRoot.activeElement;
                    }
                    if (!ae || ae === doc.body) return false;
                    if (ae === t || t.contains(ae)) return true;
                    if (t.tagName === 'LABEL' && (t.control === ae || (ae.id && t.getAttribute('for') === ae.id))) return true;
                    return false;
                  }`,
                  returnByValue: true,
                })
                .then((r: any) => Boolean(r?.result?.value))
                .catch(() => false);
              if (isTargetFocused) {
                changed = true;
              }
            }

            // Instant auto-recovery if pointer click produced zero DOM/URL/tab/focus effect on non-canvas node
            if (!changed && !isCanvasTarget && usedMouse && objectId) {
              await cdp
                .send('Runtime.callFunctionOn', {
                  objectId,
                  functionDeclaration:
                    'function() { const t = this.nodeType === 3 ? this.parentElement : this; if (t) { if (typeof t.focus === "function") t.focus(); if (typeof t.click === "function") t.click(); } }',
                })
                .catch(() => {});
              changed = await this.waitFastSettle(page, preUrl, initialPagesCount, preDomSig, 180);
            }
          }
        } else if (axEntry.fallbackPoint) {
          // Verify element at fallbackPoint has not shifted or been replaced by a completely different control
          if (!isCanvasTarget) {
            const check = await this.verifyTargetAtPoint(page, axEntry.fallbackPoint.x, axEntry.fallbackPoint.y, axEntry.name);
            if (!check.ok) {
              const state = await this._getStateUnsafe(stateOpts);
              return {
                success: false,
                message: `Refused click on stale ${selector}: ${check.reason}`,
                state,
              };
            }
          }
          await page.mouse.move(axEntry.fallbackPoint.x, axEntry.fallbackPoint.y, { steps: 2 }).catch(() => {});
          await page.mouse.down().catch(() => {});
          await new Promise((r) => setTimeout(r, 25));
          await page.mouse.up().catch(() => {});
          clicked = true;
          changed = await this.waitFastSettle(page, preUrl, initialPagesCount, preDomSig, 220);
        }
      } else {
        let el = await page.$(selector);
        if (!el && !selector.startsWith('[') && !selector.startsWith('.') && !selector.startsWith('#')) {
          el = await page.$(`button:has-text("${selector}"), a:has-text("${selector}")`);
        }

        if (el) {
          const box = await el.boundingBox();
          const inView = Boolean(box && box.y >= 4 && box.y + box.height <= 796 && box.x >= 4 && box.x + box.width <= 1276);
          if (!inView) {
            await el.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});
          }
          const updatedBox = await el.boundingBox();
          if (updatedBox) {
            const clickX = updatedBox.x + updatedBox.width / 2;
            const clickY = updatedBox.y + updatedBox.height / 2;
            await page.mouse.move(clickX, clickY, { steps: 2 }).catch(() => {});
            await page.mouse.down().catch(() => {});
            await new Promise((r) => setTimeout(r, 25));
            await page.mouse.up().catch(() => {});
          } else {
            await el.click({ timeout: 2000 }).catch(async () => {
              await el!.evaluate((e: any) => e.click()).catch(() => {});
            });
          }
          clicked = true;
          changed = await this.waitFastSettle(page, preUrl, initialPagesCount, preDomSig, 220);
          if (!changed) {
            await el.evaluate((e: any) => e.click()).catch(() => {});
            changed = await this.waitFastSettle(page, preUrl, initialPagesCount, preDomSig, 180);
          }
        }
      }

      if (clicked) {
        const currentPages = this.context?.pages() || [];
        if (currentPages.length > initialPagesCount) {
          const newestPage = currentPages[currentPages.length - 1];
          let foundId = Array.from(this.pages.entries()).find(([_, p]) => p === newestPage)?.[0];
          if (!foundId) {
            foundId = `tab-${++this.tabCounter}`;
            this.pages.set(foundId, newestPage);
            this.setupPageListeners(newestPage, foundId);
          }
          this.activePageId = foundId;
          await newestPage.bringToFront().catch(() => {});
          await this.waitForDomReady(newestPage, 700);
          const state = await this._getStateUnsafe(stateOpts);
          return { success: true, message: `Clicked ${selector} and switched to new tab ${foundId}`, state };
        }

        if (page.url() !== preUrl || this.hasRecentDocNavigation(page, 2000)) {
          await this.waitForDomReady(page, 650).catch(() => {});
          changed = true;
        }

        const state = await this._getStateUnsafe(stateOpts);
        if (!changed && !isCanvasTarget && page.url() === preUrl) {
          return {
            success: false,
            message: `Clicked ${selector} but page did not change (target may be covered, disabled, or non-interactive)`,
            state,
          };
        }
        return { success: true, message: `Clicked element ${selector}`, state };
      }

      const state = await this._getStateUnsafe(stateOpts);
      return { success: false, message: `Element not found: ${selector}`, state };
    } catch (err: any) {
      const state = await this._getStateUnsafe(stateOpts);
      return { success: false, message: `Click error: ${err.message}`, state };
    }
  }

  public click(target: string, options?: { skipScreenshot?: boolean }): Promise<{ success: boolean; message: string; state: RealBrowserState }> {
    return this.enqueueBrowserOp(() => this._clickUnsafe(target, options));
  }

  private async captureClipPng(
    page: Page,
    clip: { x: number; y: number; width: number; height: number }
  ): Promise<Buffer | null> {
    try {
      const vp = page.viewportSize() || { width: 1280, height: 800 };
      const x = Math.max(0, Math.min(vp.width - 2, Math.round(clip.x)));
      const y = Math.max(0, Math.min(vp.height - 2, Math.round(clip.y)));
      const width = Math.max(2, Math.min(vp.width - x, Math.round(clip.width)));
      const height = Math.max(2, Math.min(vp.height - y, Math.round(clip.height)));
      return await page.screenshot({
        type: 'png',
        clip: { x, y, width, height },
        animations: 'disabled',
        timeout: 700,
      });
    } catch {
      return null;
    }
  }

  private async _clickAtUnsafe(
    x: number,
    y: number,
    options?: { skipScreenshot?: boolean }
  ): Promise<{
    success: boolean;
    message: string;
    isCanvas?: boolean;
    changed?: boolean;
    canvasDiffRatio?: number;
    state: RealBrowserState;
  }> {
    await this.init();
    const page = await this.getActivePage();
    const stateOpts = { skipScreenshot: options?.skipScreenshot };

    try {
      const vp = page.viewportSize() || { width: 1280, height: 800 };
      const rawCx = Math.max(1, Math.min(vp.width - 1, Math.round(x)));
      const rawCy = Math.max(1, Math.min(vp.height - 1, Math.round(y)));
      const initialPagesCount = this.context?.pages().length || 1;
      const preUrl = page.url();
      const preDomSig = await this.readQuickDomSig(page);

      // Magnetic DOM Snap (~2ms): find any clickable control under or tightly adjacent to (rawCx, rawCy)
      const snapInfo = await page
        .evaluate(
          ({ px, py, vw, vh }) => {
            const offsets = [
              [0, 0],
              [-8, 0],
              [8, 0],
              [0, -8],
              [0, 8],
              [-16, 0],
              [16, 0],
              [0, -16],
              [0, 16],
            ];
            let bestX = px;
            let bestY = py;
            let snapped = false;
            let snappedLabel = '';
            let isCanvas = false;
            let isInteractive = false;

            for (let i = 0; i < offsets.length; i++) {
              const sx = Math.max(1, Math.min(vw - 1, px + offsets[i][0]));
              const sy = Math.max(1, Math.min(vh - 1, py + offsets[i][1]));
              let hit = document.elementFromPoint(sx, sy) as HTMLElement | null;
              if (!hit) continue;
              if (hit.tagName === 'CANVAS') {
                isCanvas = true;
                bestX = px;
                bestY = py;
                break;
              }
              // Walk up to interactive ancestor if hit is an inner span/svg/path
              const interactive = hit.closest(
                'button, a, input, textarea, select, label, [role="button"], [role="link"], [role="tab"], [role="menuitem"], [onclick]'
              ) as HTMLElement | null;
              const target = interactive || hit;
              const tTag = target.tagName ? target.tagName.toLowerCase() : '';
              const cs = window.getComputedStyle(target);
              const tInteractive = Boolean(interactive) || cs.cursor === 'pointer' || tTag === 'iframe';
              if (tInteractive) {
                isInteractive = true;
                if (tTag !== 'iframe') {
                  const r = target.getBoundingClientRect();
                  if (r.width > 0 && r.height > 0 && r.width < vw * 0.7 && r.height < vh * 0.6) {
                    const cx = Math.max(1, Math.min(vw - 1, Math.round(r.left + r.width / 2)));
                    const cy = Math.max(1, Math.min(vh - 1, Math.round(r.top + r.height / 2)));
                    bestX = cx;
                    bestY = cy;
                    snapped = cx !== px || cy !== py;
                  } else if (i > 0) {
                    bestX = sx;
                    bestY = sy;
                    snapped = true;
                  }
                  snappedLabel = String(
                    target.getAttribute('aria-label') || target.innerText || target.textContent || tTag
                  )
                    .replace(/\s+/g, ' ')
                    .trim()
                    .slice(0, 50);
                }
                break;
              }
            }

            return { x: bestX, y: bestY, snapped, snappedLabel, isCanvas, isInteractive };
          },
          { px: rawCx, py: rawCy, vw: vp.width, vh: vp.height }
        )
        .catch(() => ({ x: rawCx, y: rawCy, snapped: false, snappedLabel: '', isCanvas: false, isInteractive: false }));

      const targetX = snapInfo.x;
      const targetY = snapInfo.y;
      const canvasClip = snapInfo.isCanvas
        ? {
            x: Math.max(0, targetX - 110),
            y: Math.max(0, targetY - 110),
            width: 220,
            height: 220,
          }
        : null;
      const preCanvasPng = canvasClip ? await this.captureClipPng(page, canvasClip) : null;

      await page.mouse.move(targetX, targetY, { steps: 1 }).catch(() => {});
      await page.mouse.down().catch(() => {});
      await new Promise((r) => setTimeout(r, 20));
      await page.mouse.up().catch(() => {});

      let changed = await this.waitFastSettle(page, preUrl, initialPagesCount, preDomSig, 140);
      let canvasDiffRatio: number | undefined;
      if (canvasClip && preCanvasPng) {
        if (!changed) await page.waitForTimeout(35).catch(() => {});
        const postCanvasPng = await this.captureClipPng(page, canvasClip);
        const diff = computePngPixelDiff(preCanvasPng, postCanvasPng);
        canvasDiffRatio = diff.diffRatio;
        if (diff.diffRatio >= 0.0008) changed = true;
      }

      // Auto DOM .click() fallback if mouse click produced zero URL/tab/DOM/focus effect on a non-canvas target
      if (!changed && !snapInfo.isCanvas && page.url() === preUrl && !this.hasRecentDocNavigation(page, 1500)) {
        const clickedDom = await page
          .evaluate(
            ({ px, py }) => {
              const raw = document.elementFromPoint(px, py) as HTMLElement | null;
              if (!raw) return false;
              const target =
                (raw.closest(
                  'button, a, input, label, [role="button"], [role="link"], [role="tab"], [role="menuitem"], [onclick]'
                ) as HTMLElement | null) || raw;
              if (typeof target.focus === 'function') target.focus();
              if (typeof target.click === 'function') {
                target.click();
                return true;
              }
              return false;
            },
            { px: targetX, py: targetY }
          )
          .catch(() => false);
        if (clickedDom) {
          changed = await this.waitFastSettle(page, preUrl, initialPagesCount, preDomSig, 110);
        }
      }

      const currentPages = this.context?.pages() || [];
      if (currentPages.length > initialPagesCount) {
        const newestPage = currentPages[currentPages.length - 1];
        let foundId = Array.from(this.pages.entries()).find(([_, p]) => p === newestPage)?.[0];
        if (!foundId) {
          foundId = `tab-${++this.tabCounter}`;
          this.pages.set(foundId, newestPage);
          this.setupPageListeners(newestPage, foundId);
        }
        this.activePageId = foundId;
        await newestPage.bringToFront().catch(() => {});
        await this.waitForDomReady(newestPage, 700);
        const state = await this._getStateUnsafe(stateOpts);
        return {
          success: true,
          isCanvas: snapInfo.isCanvas,
          changed: true,
          message: `Clicked coordinates (${targetX}, ${targetY}) and switched to new tab ${foundId}`,
          state,
        };
      }

      if (page.url() !== preUrl || this.hasRecentDocNavigation(page, 2000)) {
        await this.waitForDomReady(page, 650).catch(() => {});
        changed = true;
      }

      const state = await this._getStateUnsafe(stateOpts);
      const snapNote = snapInfo.snapped && snapInfo.snappedLabel ? ` [snapped to "${snapInfo.snappedLabel}"]` : '';
      if (!changed && !snapInfo.isCanvas && page.url() === preUrl) {
        return {
          success: false,
          isCanvas: false,
          changed: false,
          message: `Clicked coordinates (${targetX}, ${targetY})${snapNote} but page did not change`,
          state,
        };
      }
      return {
        success: true,
        isCanvas: snapInfo.isCanvas,
        changed,
        ...(canvasDiffRatio !== undefined ? { canvasDiffRatio } : {}),
        message: `Clicked coordinates (${targetX}, ${targetY})${snapNote}${snapInfo.isCanvas ? (changed ? ' [canvas pixels updated]' : ' [canvas 0% pixel diff]') : ''}`,
        state,
      };
    } catch (err: any) {
      const state = await this._getStateUnsafe(stateOpts);
      return { success: false, message: `Coordinate click error: ${err.message}`, state };
    }
  }

  public clickAt(x: number, y: number, options?: { skipScreenshot?: boolean }): Promise<{
    success: boolean;
    message: string;
    isCanvas?: boolean;
    changed?: boolean;
    canvasDiffRatio?: number;
    state: RealBrowserState;
  }> {
    return this.enqueueBrowserOp(() => this._clickAtUnsafe(x, y, options));
  }

  // Visual Label + Coordinate Clicker across main document, Shadow DOMs, and all visible child iframes
  public clickVisual(
    text: string,
    hintX?: number,
    hintY?: number,
    options?: { skipScreenshot?: boolean }
  ): Promise<{ success: boolean; message: string; state: RealBrowserState }> {
    return this.enqueueBrowserOp(async () => {
      await this.init();
      const page = await this.getActivePage();
      const stateOpts = { skipScreenshot: options?.skipScreenshot };
      const query = String(text || '').trim();
      if (!query) {
        if (typeof hintX === 'number' && typeof hintY === 'number') {
          return this._clickAtUnsafe(hintX, hintY, options);
        }
        const state = await this._getStateUnsafe(stateOpts);
        return { success: false, message: 'click_visual requires a visible text label or (x, y) coordinates', state };
      }

      try {
        const initialPagesCount = this.context?.pages().length || 1;
        const preUrl = page.url();
        const preDomSig = await this.readQuickDomSig(page);

        type CandidateHit = {
          frameIndex: number;
          candIndex: number;
          label: string;
          vx: number;
          vy: number;
          matchScore: number;
          dist: number;
        };

        const frames = [
          page.mainFrame(),
          ...page
            .frames()
            .filter((f) => f !== page.mainFrame() && !f.isDetached() && !this.isNoisyAdFrameUrl(f.url()))
            .slice(0, 6),
        ];

        const frameHitGroups = await Promise.all(
          frames.map(async (frame, fIdx) => {
            const scanFrame = async (): Promise<CandidateHit[]> => {
              let offX = 0;
              let offY = 0;
              if (frame !== page.mainFrame()) {
                try {
                  const fEl = await frame.frameElement();
                  const fBox = await fEl
                    .evaluate((el) => {
                      const elem = el as HTMLElement;
                      if (!elem || elem.closest('[aria-hidden="true"], [inert]')) return null;
                      const cs = window.getComputedStyle(elem);
                      if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) <= 0) return null;
                      const r = elem.getBoundingClientRect();
                      if (r.width < 30 || r.height < 20 || r.bottom <= 4 || r.top >= 796 || r.right <= 4 || r.left >= 1276) return null;
                      return { x: r.left, y: r.top };
                    })
                    .catch(() => null);
                  if (!fBox) return [];
                  offX = fBox.x;
                  offY = fBox.y;
                } catch {
                  return [];
                }
              }

              const frameHits = await frame
                .evaluate(
                  ({ q, ox, oy, hx, hy }) => {
                    const normQ = q.toLowerCase().replace(/\s+/g, ' ').trim();
                    const out: Array<{ candIndex: number; label: string; vx: number; vy: number; matchScore: number; dist: number }> = [];
                    const docVw = window.innerWidth || 1280;
                    const docVh = window.innerHeight || 800;

                    let activeModal: Element | null = null;
                    const modalEls = document.querySelectorAll('dialog[open], [role="dialog"], [aria-modal="true"]');
                    for (let m = 0; m < modalEls.length; m++) {
                      const mel = modalEls[m] as HTMLElement;
                      if (mel.closest('[aria-hidden="true"], [inert]')) continue;
                      const mcs = window.getComputedStyle(mel);
                      if (!mcs || mcs.display === 'none' || mcs.visibility === 'hidden' || Number(mcs.opacity) <= 0) continue;
                      const mr = mel.getBoundingClientRect();
                      if (mr.width >= docVw * 0.55 && mr.height >= docVh * 0.55) {
                        activeModal = mel;
                      }
                    }

                    const roots: Array<Document | ShadowRoot> = [];
                    if (document.body) roots.push(document);

                    let domScanIdx = 0;
                    for (let rIdx = 0; rIdx < roots.length; rIdx++) {
                      const root = roots[rIdx];
                      const all = root.querySelectorAll('*');
                      for (let i = 0; i < all.length; i++) {
                        const el = all[i] as HTMLElement;
                        if (el.shadowRoot) roots.push(el.shadowRoot);
                        const tag = el.tagName ? el.tagName.toLowerCase() : '';
                        if (tag === 'html' || tag === 'body' || tag === 'head' || tag === 'script' || tag === 'style' || tag === 'noscript' || tag === 'svg' || tag === 'path') continue;

                        const inputType = tag === 'input' ? String((el as HTMLInputElement).type || '').toLowerCase() : '';
                        const isSubmitBtn = tag === 'input' && (inputType === 'submit' || inputType === 'button' || inputType === 'reset');
                        const attrLabel =
                          el.getAttribute('aria-label') ||
                          el.getAttribute('title') ||
                          el.getAttribute('alt') ||
                          (isSubmitBtn ? (el as HTMLInputElement).value : '');

                        // Skip deep non-interactive containers cheaply before style/layout checks
                        if (!attrLabel && el.childElementCount > 8 && tag !== 'a' && tag !== 'button') continue;

                        const rawLabel = attrLabel || el.textContent || '';
                        if (!rawLabel || rawLabel.length > 260) continue;
                        const cleanLabel = rawLabel.replace(/\s+/g, ' ').trim();
                        if (!cleanLabel || cleanLabel.length > 140) continue;
                        const normL = cleanLabel.toLowerCase();
                        if (!normL.includes(normQ)) continue;

                        if (el.closest('[aria-hidden="true"], [inert]')) continue;
                        if (activeModal && !activeModal.contains(el)) {
                          if (!el.closest('[role="dialog"], [aria-modal="true"], [role="menu"], [role="listbox"]')) continue;
                        }

                        const cs = window.getComputedStyle(el);
                        if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) <= 0 || cs.pointerEvents === 'none') {
                          continue;
                        }
                        const rect = el.getBoundingClientRect();
                        if (rect.width < 6 || rect.height < 6) continue;
                        if (rect.width > 1100 && rect.height > 560) continue;

                        let textMatch = 45;
                        if (normL === normQ) {
                          textMatch = 100;
                        } else if (normL.startsWith(normQ) || normL.includes(` ${normQ}`) || normL.includes(`${normQ} `)) {
                          textMatch = 70;
                        }

                        const roleAttr = (el.getAttribute('role') || '').toLowerCase();
                        const isInteractive =
                          tag === 'button' ||
                          tag === 'a' ||
                          tag === 'summary' ||
                          isSubmitBtn ||
                          roleAttr === 'button' ||
                          roleAttr === 'link' ||
                          roleAttr === 'tab' ||
                          roleAttr === 'menuitem' ||
                          el.hasAttribute('onclick') ||
                          cs.cursor === 'pointer';

                        const interactiveBoost = isInteractive ? 50 : 0;
                        const brevityBoost = Math.max(0, 25 - Math.round((normL.length - normQ.length) / 2));
                        const vx = Math.max(1, Math.min(1279, Math.round(rect.left + ox + rect.width / 2)));
                        const vy = Math.max(1, Math.min(799, Math.round(rect.top + oy + rect.height / 2)));
                        const inViewportBoost = vy >= 0 && vy <= 800 && vx >= 0 && vx <= 1280 ? 20 : 0;
                        const dist = typeof hx === 'number' && typeof hy === 'number' ? Math.hypot(vx - hx, vy - hy) : 0;

                        out.push({
                          candIndex: domScanIdx++,
                          label: cleanLabel.slice(0, 60),
                          vx,
                          vy,
                          matchScore: textMatch + interactiveBoost + brevityBoost + inViewportBoost,
                          dist,
                        });
                        el.setAttribute('data-ai-vis-idx', String(out[out.length - 1].candIndex));
                      }
                    }
                    return out;
                  },
                  { q: query, ox: offX, oy: offY, hx: hintX ?? null, hy: hintY ?? null }
                )
                .catch(() => []);

              return Array.isArray(frameHits) ? frameHits.map((h) => ({ frameIndex: fIdx, ...h })) : [];
            };

            return frame === page.mainFrame()
              ? scanFrame()
              : Promise.race([scanFrame(), new Promise<CandidateHit[]>((resolve) => setTimeout(() => resolve([]), 90))]);
          })
        );

        const candidates: CandidateHit[] = frameHitGroups.flat();

        if (candidates.length === 0) {
          if (typeof hintX === 'number' && typeof hintY === 'number') {
            return this._clickAtUnsafe(hintX, hintY, options);
          }
          const state = await this._getStateUnsafe(stateOpts);
          return { success: false, message: `No visible element matched "${query}"`, state };
        }

        candidates.sort((a, b) => {
          if (Math.abs(b.matchScore - a.matchScore) > 15) {
            return b.matchScore - a.matchScore;
          }
          if (typeof hintX === 'number' && typeof hintY === 'number') {
            return a.dist - b.dist;
          }
          return b.matchScore - a.matchScore;
        });

        const winner = candidates[0];
        const winFrame = frames[winner.frameIndex];
        let offX = 0;
        let offY = 0;
        if (winFrame !== page.mainFrame()) {
          try {
            const fEl = await winFrame.frameElement();
            const fBox = await fEl.boundingBox();
            if (fBox) {
              offX = fBox.x;
              offY = fBox.y;
            }
          } catch {}
        }

        const execPrep = await winFrame
          .evaluate(
            ({ idx, ox, oy }) => {
              const target = document.querySelector(`[data-ai-vis-idx="${idx}"]`) as HTMLElement | null;
              const cleanup = document.querySelectorAll('[data-ai-vis-idx]');
              for (let c = 0; c < cleanup.length; c++) cleanup[c].removeAttribute('data-ai-vis-idx');
              if (!target) return { ok: false, inViewX: 0, inViewY: 0, canMouse: false };
              const vw = window.innerWidth || 1280;
              const vh = window.innerHeight || 800;
              let r = target.getBoundingClientRect();
              if (r.top < 4 || r.bottom > vh - 4 || r.left < 4 || r.right > vw - 4) {
                target.scrollIntoView({ block: 'center', inline: 'nearest' });
                r = target.getBoundingClientRect();
              }
              const lx = Math.max(1, Math.min(vw - 1, Math.round(r.left + r.width / 2)));
              const ly = Math.max(1, Math.min(vh - 1, Math.round(r.top + r.height / 2)));
              const hit = document.elementFromPoint(lx, ly);
              const hr = hit ? hit.getBoundingClientRect() : null;
              const elArea = Math.max(1, r.width * r.height);
              const canMouse = Boolean(
                hit &&
                  (hit === target ||
                    target.contains(hit) ||
                    (hit.contains(target) && hr && hr.width * hr.height <= elArea * 2.4 && hr.width <= r.width * 1.8 + 20 && hr.height <= r.height * 1.8 + 20))
              );
              if (!canMouse) {
                if (typeof target.focus === 'function') target.focus();
                if (typeof target.click === 'function') target.click();
                return { ok: true, usedDom: true, inViewX: Math.round(lx + ox), inViewY: Math.round(ly + oy), canMouse: false };
              }
              return { ok: true, usedDom: false, inViewX: Math.round(lx + ox), inViewY: Math.round(ly + oy), canMouse: true };
            },
            { idx: winner.candIndex, ox: offX, oy: offY }
          )
          .catch(() => ({ ok: false, usedDom: false, inViewX: winner.vx, inViewY: winner.vy, canMouse: false }));

        let usedMouse = false;
        if (execPrep.ok && execPrep.canMouse) {
          const cx = Math.max(1, Math.min(1279, execPrep.inViewX));
          const cy = Math.max(1, Math.min(799, execPrep.inViewY));
          await page.mouse.move(cx, cy, { steps: 1 }).catch(() => {});
          await page.mouse.down().catch(() => {});
          await new Promise((r) => setTimeout(r, 20));
          await page.mouse.up().catch(() => {});
          usedMouse = true;
        } else if (!execPrep.ok && typeof hintX === 'number' && typeof hintY === 'number') {
          return this._clickAtUnsafe(hintX, hintY, options);
        }

        let changed = await this.waitFastSettle(page, preUrl, initialPagesCount, preDomSig, 140);

        if (!changed && usedMouse && page.url() === preUrl && !this.hasRecentDocNavigation(page, 1500)) {
          const didDom = await winFrame
            .evaluate(
              ({ q, vx, vy, ox, oy }) => {
                const lx = Math.round(vx - ox);
                const ly = Math.round(vy - oy);
                const hit = document.elementFromPoint(lx, ly) as HTMLElement | null;
                if (hit) {
                  const interactive =
                    (hit.closest('button, a, [role="button"], [role="link"], [role="tab"], [onclick]') as HTMLElement | null) || hit;
                  if (typeof interactive.focus === 'function') interactive.focus();
                  if (typeof interactive.click === 'function') {
                    interactive.click();
                    return true;
                  }
                }
                return Boolean(q && false);
              },
              { q: query, vx: execPrep.inViewX, vy: execPrep.inViewY, ox: offX, oy: offY }
            )
            .catch(() => false);
          if (didDom) {
            changed = await this.waitFastSettle(page, preUrl, initialPagesCount, preDomSig, 110);
          }
        }

        const currentPages = this.context?.pages() || [];
        if (currentPages.length > initialPagesCount) {
          const newestPage = currentPages[currentPages.length - 1];
          let foundId = Array.from(this.pages.entries()).find(([_, p]) => p === newestPage)?.[0];
          if (!foundId) {
            foundId = `tab-${++this.tabCounter}`;
            this.pages.set(foundId, newestPage);
            this.setupPageListeners(newestPage, foundId);
          }
          this.activePageId = foundId;
          await newestPage.bringToFront().catch(() => {});
          await this.waitForDomReady(newestPage, 700);
          const state = await this._getStateUnsafe(stateOpts);
          return {
            success: true,
            message: `Visually clicked "${winner.label}" and switched to new tab ${foundId}`,
            state,
          };
        }

        if (page.url() !== preUrl || this.hasRecentDocNavigation(page, 2000)) {
          await this.waitForDomReady(page, 650).catch(() => {});
          changed = true;
        }

        const state = await this._getStateUnsafe(stateOpts);
        if (!changed && page.url() === preUrl) {
          return {
            success: false,
            message: `Visually clicked "${winner.label}" @ (${execPrep.inViewX}, ${execPrep.inViewY}) but page did not change`,
            state,
          };
        }
        return {
          success: true,
          message: `Visually clicked "${winner.label}" @ (${execPrep.inViewX}, ${execPrep.inViewY})`,
          state,
        };
      } catch (err: any) {
        const state = await this._getStateUnsafe(stateOpts);
        return { success: false, message: `Visual click error: ${err.message}`, state };
      }
    });
  }

  // Realistic human mouse click for user canvas interactions (solves bot check clicks & focuses input fields)
  public mouseClickCoordinates(targetX: number, targetY: number): Promise<RealBrowserState> {
    return this.enqueueBrowserOp(async () => {
      await this.init();
      const page = await this.getActivePage();
      try {
        await page.mouse.move(targetX, targetY, { steps: 5 }).catch(() => {});
        await page.mouse.down().catch(() => {});
        await new Promise((r) => setTimeout(r, 60));
        await page.mouse.up().catch(() => {});

        await page.evaluate(({ x, y }) => {
          const el = document.elementFromPoint(x, y) as HTMLElement | null;
          if (el) {
            if (typeof el.focus === 'function') {
              try { el.focus(); } catch (_) {}
            }
            const input = (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') ? el : el.querySelector('input, textarea');
            if (input && typeof (input as HTMLElement).focus === 'function') {
              try { (input as HTMLElement).focus(); } catch (_) {}
            }
          }
        }, { x: targetX, y: targetY }).catch(() => {});

        await page.waitForTimeout(250).catch(() => {});
      } catch (e) {
        console.warn('Mouse click error:', e);
      }
      return this._getStateUnsafe();
    });
  }

  // Direct keystroke typing into currently focused element in Chromium
  public keyboardType(text: string): Promise<RealBrowserState> {
    return this.enqueueBrowserOp(async () => {
      await this.init();
      const page = await this.getActivePage();
      try {
        await page.keyboard.type(text, { delay: 15 });
        await page.waitForTimeout(200).catch(() => {});
      } catch (e) {
        console.warn('Keyboard type error:', e);
      }
      return this._getStateUnsafe();
    });
  }

  // Direct special key press (Enter, Tab, Backspace, Escape, Arrow keys, etc.)
  public keyboardPress(key: string): Promise<RealBrowserState> {
    return this.enqueueBrowserOp(async () => {
      await this.init();
      const page = await this.getActivePage();
      try {
        await page.keyboard.press(key);
        await page.waitForTimeout(250).catch(() => {});
      } catch (e) {
        console.warn('Keyboard press error:', e);
      }
      return this._getStateUnsafe();
    });
  }

  // Clear currently focused input field completely
  public clearFocusedInput(): Promise<RealBrowserState> {
    return this.enqueueBrowserOp(async () => {
      await this.init();
      const page = await this.getActivePage();
      try {
        await page.keyboard.press('Control+A').catch(() => {});
        await page.keyboard.press('Backspace').catch(() => {});
        await page.waitForTimeout(150).catch(() => {});
      } catch (e) {
        console.warn('Clear focused input error:', e);
      }
      return this._getStateUnsafe();
    });
  }

  public rightClick(target: string, options?: { skipScreenshot?: boolean }): Promise<{ success: boolean; message: string; state: RealBrowserState }> {
    return this.enqueueBrowserOp(async () => {
      await this.init();
      const page = await this.getActivePage();
      const stateOpts = { skipScreenshot: options?.skipScreenshot };

      try {
        const selector = target.trim();
        const axId = this.normalizeTargetId(selector);
        const axEntry = this.axTargetMap.get(axId);

        if (axEntry) {
          const pt = await this.resolveAxEntryBox(page, axEntry);
          const rx = pt ? pt.x + pt.width / 2 : axEntry.fallbackPoint?.x;
          const ry = pt ? pt.y + pt.height / 2 : axEntry.fallbackPoint?.y;
          if (typeof rx === 'number' && typeof ry === 'number') {
            await page.mouse.move(rx, ry, { steps: 3 });
            await page.mouse.click(rx, ry, { button: 'right' });
            await page.waitForTimeout(25).catch(() => {});
            const state = await this._getStateUnsafe(stateOpts);
            return { success: true, message: `Right-clicked ${selector}`, state };
          }
        } else {
          const el = await page.$(selector);
          if (el) {
            await el.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});
            const box = await el.boundingBox();
            if (box) {
              await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 3 });
              await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2, { button: 'right' });
            } else {
              await el.click({ button: 'right', timeout: 3000 });
            }
            await page.waitForTimeout(25).catch(() => {});
            const state = await this._getStateUnsafe(stateOpts);
            return { success: true, message: `Right-clicked ${selector}`, state };
          }
        }

        const state = await this._getStateUnsafe(stateOpts);
        return { success: false, message: `Element not found: ${selector}`, state };
      } catch (err: any) {
        const state = await this._getStateUnsafe(stateOpts);
        return { success: false, message: `Right-click error: ${err.message}`, state };
      }
    });
  }

  public doubleClick(
    target?: string,
    x?: number,
    y?: number,
    options?: { skipScreenshot?: boolean }
  ): Promise<{ success: boolean; message: string; state: RealBrowserState }> {
    return this.enqueueBrowserOp(async () => {
      await this.init();
      const page = await this.getActivePage();
      const stateOpts = { skipScreenshot: options?.skipScreenshot };
      const vp = page.viewportSize() || { width: 1280, height: 800 };

      try {
        const preUrl = page.url();
        const initialPagesCount = (this.context?.pages() || []).length;
        const preDomSig = await this.readQuickDomSig(page);

        let dx: number | undefined;
        let dy: number | undefined;
        let desc = '';

        const selector = String(target || '').trim();
        if (selector) {
          const axId = this.normalizeTargetId(selector);
          const axEntry = this.axTargetMap.get(axId);
          const isAxIdSyntax = /^el-\d+$/i.test(axId);

          if (isAxIdSyntax && !axEntry) {
            const state = await this._getStateUnsafe(stateOpts);
            return { success: false, message: `Target ${selector} not found in current viewport elements`, state };
          }

          if (axEntry) {
            const pt = await this.resolveAxEntryBox(page, axEntry);
            dx = pt ? pt.x + pt.width / 2 : axEntry.fallbackPoint?.x;
            dy = pt ? pt.y + pt.height / 2 : axEntry.fallbackPoint?.y;
            desc = selector;
          } else {
            let el = await page.$(selector).catch(() => null);
            let frameOff = { x: 0, y: 0 };
            if (!el) {
              for (const frame of page.frames()) {
                if (frame === page.mainFrame() || frame.isDetached() || this.isNoisyAdFrameUrl(frame.url())) continue;
                el = await frame.$(selector).catch(() => null);
                if (el) {
                  try {
                    const fEl = await frame.frameElement();
                    const fb = await fEl.boundingBox();
                    if (fb) frameOff = { x: fb.x, y: fb.y };
                  } catch {}
                  break;
                }
              }
            }
            if (el) {
              await el.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});
              const box = await el.boundingBox().catch(() => null);
              if (box) {
                dx = box.x + box.width / 2 + frameOff.x;
                dy = box.y + box.height / 2 + frameOff.y;
                desc = selector;
              }
            }
          }
        }

        if ((typeof dx !== 'number' || typeof dy !== 'number') && typeof x === 'number' && typeof y === 'number' && Number.isFinite(x) && Number.isFinite(y)) {
          dx = x;
          dy = y;
          desc = `(${Math.round(x)}, ${Math.round(y)})`;
        }

        if (typeof dx !== 'number' || typeof dy !== 'number') {
          const state = await this._getStateUnsafe(stateOpts);
          return { success: false, message: 'double_click requires a valid target ("el-X") or (x, y) viewport coordinates.', state };
        }

        const cx = Math.max(1, Math.min(vp.width - 2, Math.round(dx)));
        const cy = Math.max(1, Math.min(vp.height - 2, Math.round(dy)));
        const isCanvasPt = await page
          .evaluate(
            ({ px, py }) => {
              const hit = document.elementFromPoint(px, py) as HTMLElement | null;
              return Boolean(hit && (hit.tagName === 'CANVAS' || hit.closest('canvas')));
            },
            { px: cx, py: cy }
          )
          .catch(() => false);
        const canvasClip = isCanvasPt
          ? { x: Math.max(0, cx - 100), y: Math.max(0, cy - 100), width: 200, height: 200 }
          : null;
        const preCanvasPng = canvasClip ? await this.captureClipPng(page, canvasClip) : null;

        await page.mouse.move(cx, cy, { steps: 3 });
        await page.mouse.dblclick(cx, cy, { delay: 45 });
        let changed = await this.waitFastSettle(page, preUrl, initialPagesCount, preDomSig, 140);
        let canvasDiffRatio: number | undefined;
        if (canvasClip && preCanvasPng) {
          const postCanvasPng = await this.captureClipPng(page, canvasClip);
          const diff = computePngPixelDiff(preCanvasPng, postCanvasPng);
          canvasDiffRatio = diff.diffRatio;
          if (diff.diffRatio >= 0.0008) changed = true;
        }

        const state = await this._getStateUnsafe(stateOpts);
        return {
          success: true,
          isCanvas: isCanvasPt,
          changed,
          ...(canvasDiffRatio !== undefined ? { canvasDiffRatio } : {}),
          message: `Double-clicked ${desc || `(${cx}, ${cy})`}`,
          state,
        };
      } catch (err: any) {
        const state = await this._getStateUnsafe(stateOpts);
        return { success: false, message: `Double-click error: ${err.message}`, state };
      }
    });
  }

  public hover(target: string, options?: { skipScreenshot?: boolean }): Promise<{ success: boolean; message: string; state: RealBrowserState }> {
    return this.enqueueBrowserOp(async () => {
      await this.init();
      const page = await this.getActivePage();
      const stateOpts = { skipScreenshot: options?.skipScreenshot };

      try {
        const selector = target.trim();
        const axId = this.normalizeTargetId(selector);
        const axEntry = this.axTargetMap.get(axId);

        if (axEntry) {
          const pt = await this.resolveAxEntryBox(page, axEntry);
          const hx = pt ? pt.x + pt.width / 2 : axEntry.fallbackPoint?.x;
          const hy = pt ? pt.y + pt.height / 2 : axEntry.fallbackPoint?.y;
          if (typeof hx === 'number' && typeof hy === 'number') {
            await page.mouse.move(hx, hy, { steps: 3 });
            await page.waitForTimeout(90).catch(() => {});
            const state = await this._getStateUnsafe(stateOpts);
            return { success: true, message: `Hovered over ${selector}`, state };
          }
        } else {
          const el = await page.$(selector);
          if (el) {
            await el.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});
            const box = await el.boundingBox();
            if (box) {
              await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 3 });
            } else {
              await el.hover({ timeout: 3000 });
            }
            await page.waitForTimeout(90).catch(() => {});
            const state = await this._getStateUnsafe(stateOpts);
            return { success: true, message: `Hovered over ${selector}`, state };
          }
        }

        const state = await this._getStateUnsafe(stateOpts);
        return { success: false, message: `Element not found: ${selector}`, state };
      } catch (err: any) {
        const state = await this._getStateUnsafe(stateOpts);
        return { success: false, message: `Hover error: ${err.message}`, state };
      }
    });
  }

  public hoverAt(
    x: number,
    y: number,
    options?: { skipScreenshot?: boolean }
  ): Promise<{
    success: boolean;
    x: number;
    y: number;
    cursor?: string;
    isCanvas?: boolean;
    hitTag?: string;
    hitLabel?: string;
    tooltipAppeared?: boolean;
    canvasDiffRatio?: number;
    message: string;
    state: RealBrowserState;
  }> {
    return this.enqueueBrowserOp(async () => {
      await this.init();
      const page = await this.getActivePage();
      const stateOpts = { skipScreenshot: options?.skipScreenshot };
      const vp = page.viewportSize() || { width: 1280, height: 800 };
      const cx = Math.max(1, Math.min(vp.width - 2, Math.round(x)));
      const cy = Math.max(1, Math.min(vp.height - 2, Math.round(y)));

      try {
        const preDomSig = await this.readQuickDomSig(page);
        const clip = {
          x: Math.max(0, cx - 140),
          y: Math.max(0, cy - 110),
          width: 280,
          height: 220,
        };
        const prePng = await this.captureClipPng(page, clip);

        await page.mouse.move(cx, cy, { steps: 3 }).catch(() => {});
        await page.waitForTimeout(115).catch(() => {});

        const [probe, postDomSig, postPng] = await Promise.all([
          page
            .evaluate(
              ({ px, py }) => {
                const hit = document.elementFromPoint(px, py) as HTMLElement | null;
                if (!hit) return { cursor: 'default', isCanvas: false, hitTag: '', hitLabel: '' };
                const cs = window.getComputedStyle(hit);
                const lbl =
                  hit.getAttribute('aria-label') ||
                  hit.getAttribute('title') ||
                  (hit.tagName !== 'CANVAS' && hit.childElementCount <= 3 ? hit.textContent : '') ||
                  '';
                return {
                  cursor: cs?.cursor || 'default',
                  isCanvas: hit.tagName === 'CANVAS' || Boolean(hit.closest('canvas')),
                  hitTag: hit.tagName.toLowerCase(),
                  hitLabel: String(lbl || '').replace(/\s+/g, ' ').trim().slice(0, 60),
                };
              },
              { px: cx, py: cy }
            )
            .catch(() => ({ cursor: 'default', isCanvas: false, hitTag: '', hitLabel: '' })),
          this.readQuickDomSig(page),
          this.captureClipPng(page, clip),
        ]);

        const diff = computePngPixelDiff(prePng, postPng);
        const tooltipAppeared = diff.diffRatio >= 0.0015 || postDomSig !== preDomSig;
        const state = await this._getStateUnsafe(stateOpts);
        return {
          success: true,
          x: cx,
          y: cy,
          cursor: probe.cursor,
          isCanvas: probe.isCanvas,
          hitTag: probe.hitTag,
          hitLabel: probe.hitLabel,
          tooltipAppeared,
          canvasDiffRatio: diff.diffRatio,
          message: `Hovered at (${cx}, ${cy}): cursor=${probe.cursor}, visualChanged=${tooltipAppeared ? 'YES' : 'no'}${probe.hitLabel ? `, over="${probe.hitLabel}"` : ''}`,
          state,
        };
      } catch (err: any) {
        const state = await this._getStateUnsafe(stateOpts);
        return { success: false, x: cx, y: cy, message: `Hover error: ${err.message}`, state };
      }
    });
  }

  public zoomInspect(
    x: number,
    y: number,
    radius: number = 160,
    options?: { skipScreenshot?: boolean }
  ): Promise<{
    success: boolean;
    x: number;
    y: number;
    clip: { x: number; y: number; width: number; height: number };
    zoomImageBase64: string;
    message: string;
    state: RealBrowserState;
  }> {
    return this.enqueueBrowserOp(async () => {
      await this.init();
      const page = await this.getActivePage();
      const vp = page.viewportSize() || { width: 1280, height: 800 };
      const r = Math.max(80, Math.min(260, Math.round(radius || 160)));
      const cx = Math.max(1, Math.min(vp.width - 2, Math.round(x)));
      const cy = Math.max(1, Math.min(vp.height - 2, Math.round(y)));

      const desiredW = Math.min(vp.width, r * 2);
      const desiredH = Math.min(vp.height, r * 2);
      const clipX = Math.max(0, Math.min(vp.width - desiredW, cx - Math.round(desiredW / 2)));
      const clipY = Math.max(0, Math.min(vp.height - desiredH, cy - Math.round(desiredH / 2)));
      const clip = { x: clipX, y: clipY, width: desiredW, height: desiredH };

      const rawPng = await this.captureClipPng(page, clip);
      const zoomImageBase64 = rawPng
        ? renderZoomGridPngDataUrl(rawPng, {
            clipX,
            clipY,
            targetX: cx,
            targetY: cy,
            scale: 2,
          })
        : '';

      const state = await this._getStateUnsafe({ skipScreenshot: options?.skipScreenshot });
      if (!zoomImageBase64) {
        return {
          success: false,
          x: cx,
          y: cy,
          clip,
          zoomImageBase64: '',
          message: `Failed to capture zoomed region around (${cx}, ${cy})`,
          state,
        };
      }
      return {
        success: true,
        x: cx,
        y: cy,
        clip,
        zoomImageBase64,
        message: `Captured 2x zoomed crop (${clip.width}x${clip.height} at x=${clipX}..${clipX + clip.width}, y=${clipY}..${clipY + clip.height}) with 20px viewport coordinate grid centered at (${cx}, ${cy}).`,
        state,
      };
    });
  }

  private async focusTargetForClipboard(page: Page, target?: string): Promise<{ ok: boolean; error?: string }> {
    const sel = String(target || '').trim();
    if (!sel) return { ok: true };
    const axId = this.normalizeTargetId(sel);
    const axEntry = this.axTargetMap.get(axId);
    if (/^el-\d+$/i.test(axId) && !axEntry) {
      return { ok: false, error: `Target ${sel} not found in current viewport elements` };
    }
    if (axEntry) {
      const box = await this.resolveAxEntryBox(page, axEntry);
      if (box && box.width > 0 && box.height > 0) {
        const tx = Math.max(1, Math.min(1278, Math.round(box.x + box.width / 2)));
        const ty = Math.max(1, Math.min(798, Math.round(box.y + box.height / 2)));
        await page.mouse.click(tx, ty).catch(() => {});
        await page.waitForTimeout(25).catch(() => {});
        return { ok: true };
      }
      if (axEntry.fallbackPoint) {
        await page.mouse.click(axEntry.fallbackPoint.x, axEntry.fallbackPoint.y).catch(() => {});
        await page.waitForTimeout(25).catch(() => {});
        return { ok: true };
      }
    }
    const el = await page.$(sel).catch(() => null);
    if (el) {
      await el.click({ timeout: 1500 }).catch(() => {});
      return { ok: true };
    }
    return { ok: false, error: `Target "${sel}" could not be focused` };
  }

  private async writeClipboardPayload(
    page: Page,
    data: string,
    format: 'tsv' | 'html' | 'svg' | 'text'
  ): Promise<{ usedNativeClipboard: boolean }> {
    const normalized = String(data ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const ok = await page
      .evaluate(
        async ({ text, fmt }) => {
          try {
            if (!navigator.clipboard) return false;
            if (fmt === 'html' && typeof ClipboardItem !== 'undefined' && typeof navigator.clipboard.write === 'function') {
              const plainFallback = text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() || text;
              const item = new ClipboardItem({
                'text/html': new Blob([text], { type: 'text/html' }),
                'text/plain': new Blob([plainFallback], { type: 'text/plain' }),
              });
              await navigator.clipboard.write([item]);
              return true;
            }
            if (fmt === 'svg' && typeof ClipboardItem !== 'undefined' && typeof navigator.clipboard.write === 'function') {
              try {
                const item = new ClipboardItem({
                  'image/svg+xml': new Blob([text], { type: 'image/svg+xml' }),
                  'text/plain': new Blob([text], { type: 'text/plain' }),
                });
                await navigator.clipboard.write([item]);
                return true;
              } catch {
                await navigator.clipboard.writeText(text);
                return true;
              }
            }
            if (typeof navigator.clipboard.writeText === 'function') {
              await navigator.clipboard.writeText(text);
              return true;
            }
          } catch {}
          return false;
        },
        { text: normalized, fmt: format }
      )
      .catch(() => false);
    return { usedNativeClipboard: Boolean(ok) };
  }

  public pasteData(
    params: {
      data: string;
      format?: 'tsv' | 'html' | 'svg' | 'text';
      target?: string;
    },
    options?: { skipScreenshot?: boolean }
  ): Promise<{
    success: boolean;
    format: string;
    pastedChars: number;
    rowsCount: number;
    colsCount: number;
    changed: boolean;
    canvasDiffRatio?: number;
    message: string;
    state: RealBrowserState;
  }> {
    return this.enqueueBrowserOp(async () => {
      await this.init();
      const page = await this.getActivePage();
      const stateOpts = { skipScreenshot: options?.skipScreenshot };
      const format = params?.format || 'text';
      const rawData = String(params?.data ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');

      if (!rawData) {
        const state = await this._getStateUnsafe(stateOpts);
        return {
          success: false,
          format,
          pastedChars: 0,
          rowsCount: 0,
          colsCount: 0,
          changed: false,
          message: 'paste_data requires non-empty data/value.',
          state,
        };
      }

      try {
        if (this.context) {
          await this.context.grantPermissions(['clipboard-read', 'clipboard-write']).catch(() => {});
        }
        const focusRes = await this.focusTargetForClipboard(page, params.target);
        if (!focusRes.ok) {
          const state = await this._getStateUnsafe(stateOpts);
          return {
            success: false,
            format,
            pastedChars: 0,
            rowsCount: 0,
            colsCount: 0,
            changed: false,
            message: focusRes.error || 'Failed to focus paste target',
            state,
          };
        }

        const preDomSig = await this.readQuickDomSig(page);
        const vp = page.viewportSize() || { width: 1280, height: 800 };
        const hasCanvasEl = await page.evaluate(() => Boolean(document.querySelector('canvas'))).catch(() => false);
        const fullClip = { x: 0, y: 0, width: vp.width, height: vp.height };
        const prePng = hasCanvasEl ? await this.captureClipPng(page, fullClip) : null;

        const { usedNativeClipboard } = await this.writeClipboardPayload(page, rawData, format);
        const pasteShortcut = process.platform === 'darwin' ? 'Meta+v' : 'Control+v';

        if (usedNativeClipboard) {
          await page.keyboard.press(pasteShortcut);
        } else if (format === 'tsv' || format === 'text') {
          const rows = rawData.split('\n');
          for (let r = 0; r < rows.length; r++) {
            const cols = rows[r].split('\t');
            for (let c = 0; c < cols.length; c++) {
              if (cols[c]) await page.keyboard.insertText(cols[c]);
              if (c < cols.length - 1) await page.keyboard.press('Tab');
            }
            if (r < rows.length - 1) await page.keyboard.press('Enter');
          }
        } else {
          await page.keyboard.insertText(rawData.slice(0, 4000));
        }

        await page.waitForTimeout(160).catch(() => {});
        const postDomSig = await this.readQuickDomSig(page);
        let changed = postDomSig !== preDomSig;
        let canvasDiffRatio: number | undefined;
        if (hasCanvasEl && prePng) {
          const postPng = await this.captureClipPng(page, fullClip);
          const diff = computePngPixelDiff(prePng, postPng);
          canvasDiffRatio = diff.diffRatio;
          if (diff.diffRatio >= 0.0005) changed = true;
        }

        const rowsCount = rawData.split('\n').length;
        const colsCount = Math.max(...rawData.split('\n').map((r) => r.split('\t').length));
        const state = await this._getStateUnsafe(stateOpts);
        return {
          success: true,
          format,
          pastedChars: rawData.length,
          rowsCount,
          colsCount,
          changed,
          ...(canvasDiffRatio !== undefined ? { canvasDiffRatio } : {}),
          message: `Pasted ${format.toUpperCase()} payload (${rawData.length} chars, ${rowsCount}x${colsCount}) via ${usedNativeClipboard ? 'native clipboard' : 'keyboard fallback'}`,
          state,
        };
      } catch (err: any) {
        const state = await this._getStateUnsafe(stateOpts);
        return {
          success: false,
          format,
          pastedChars: 0,
          rowsCount: 0,
          colsCount: 0,
          changed: false,
          message: `paste_data error: ${err.message}`,
          state,
        };
      }
    });
  }

  public copyRead(
    params?: { selectAll?: boolean; target?: string },
    options?: { skipScreenshot?: boolean }
  ): Promise<{
    success: boolean;
    copiedText: string;
    charCount: number;
    lineCount: number;
    message: string;
    state: RealBrowserState;
  }> {
    return this.enqueueBrowserOp(async () => {
      await this.init();
      const page = await this.getActivePage();
      const stateOpts = { skipScreenshot: options?.skipScreenshot };

      try {
        if (this.context) {
          await this.context.grantPermissions(['clipboard-read', 'clipboard-write']).catch(() => {});
        }
        if (params?.target) {
          const focusRes = await this.focusTargetForClipboard(page, params.target);
          if (!focusRes.ok) {
            const state = await this._getStateUnsafe(stateOpts);
            return {
              success: false,
              copiedText: '',
              charCount: 0,
              lineCount: 0,
              message: focusRes.error || 'Failed to focus copy target',
              state,
            };
          }
        }

        const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
        // Clear clipboard sentinel first so stale clipboard contents aren't mistaken for newly copied data
        await page
          .evaluate(async () => {
            try {
              if (navigator.clipboard?.writeText) await navigator.clipboard.writeText('');
            } catch {}
          })
          .catch(() => {});

        if (params?.selectAll) {
          await page.keyboard.press(`${mod}+a`);
          await page.waitForTimeout(45).catch(() => {});
        }
        await page.keyboard.press(`${mod}+c`);
        await page.waitForTimeout(70).catch(() => {});

        const copiedText = await page
          .evaluate(async () => {
            try {
              if (navigator.clipboard?.readText) {
                return (await navigator.clipboard.readText()) || '';
              }
            } catch {}
            return String(window.getSelection?.()?.toString() || '');
          })
          .catch(() => '');

        const state = await this._getStateUnsafe(stateOpts);
        const lineCount = copiedText ? copiedText.split(/\r?\n/).length : 0;
        const preview = copiedText.replace(/\r?\n/g, ' | ').slice(0, 180);
        return {
          success: copiedText.length > 0,
          copiedText,
          charCount: copiedText.length,
          lineCount,
          message:
            copiedText.length > 0
              ? `Copied ${copiedText.length} chars (${lineCount} line(s)): "${preview}${copiedText.length > 180 ? '…' : ''}"`
              : 'Copy executed, but clipboard returned empty (no active selection or empty cell/region).',
          state,
        };
      } catch (err: any) {
        const state = await this._getStateUnsafe(stateOpts);
        return {
          success: false,
          copiedText: '',
          charCount: 0,
          lineCount: 0,
          message: `copy_read error: ${err.message}`,
          state,
        };
      }
    });
  }

  public runMacro(
    steps: MacroStep[],
    options?: { skipScreenshot?: boolean }
  ): Promise<{
    success: boolean;
    stepsExecuted: number;
    changed: boolean;
    canvasDiffRatio?: number;
    message: string;
    state: RealBrowserState;
  }> {
    return this.enqueueBrowserOp(async () => {
      await this.init();
      const page = await this.getActivePage();
      const stateOpts = { skipScreenshot: options?.skipScreenshot };
      const list = Array.isArray(steps) ? steps.slice(0, 40) : [];

      if (list.length === 0) {
        const state = await this._getStateUnsafe(stateOpts);
        return { success: false, stepsExecuted: 0, changed: false, message: 'run_macro requires at least 1 step.', state };
      }

      const vp = page.viewportSize() || { width: 1280, height: 800 };
      const clampX = (v: any) => Math.max(1, Math.min(vp.width - 2, Math.round(Number(v || 0))));
      const clampY = (v: any) => Math.max(1, Math.min(vp.height - 2, Math.round(Number(v || 0))));
      const preDomSig = await this.readQuickDomSig(page);
      const hasCanvasEl = await page.evaluate(() => Boolean(document.querySelector('canvas'))).catch(() => false);
      const fullClip = { x: 0, y: 0, width: vp.width, height: vp.height };
      const prePng = hasCanvasEl ? await this.captureClipPng(page, fullClip) : null;
      const deadline = Date.now() + 12000;
      let executed = 0;

      try {
        if (this.context && list.some((s) => s.op === 'paste_data')) {
          await this.context.grantPermissions(['clipboard-read', 'clipboard-write']).catch(() => {});
        }

        for (const step of list) {
          if (Date.now() > deadline) break;
          if (!step || !step.op) continue;

          if (step.op === 'click_at' && typeof step.x === 'number' && typeof step.y === 'number') {
            const cx = clampX(step.x);
            const cy = clampY(step.y);
            await page.mouse.move(cx, cy, { steps: 1 });
            await page.mouse.click(cx, cy);
          } else if (step.op === 'double_click_at' && typeof step.x === 'number' && typeof step.y === 'number') {
            const cx = clampX(step.x);
            const cy = clampY(step.y);
            await page.mouse.move(cx, cy, { steps: 1 });
            await page.mouse.dblclick(cx, cy, { delay: 35 });
          } else if (step.op === 'drag') {
            const pts = Array.isArray(step.path) && step.path.length >= 2
              ? step.path.slice(0, 60).map((p) => ({ x: clampX(p.x), y: clampY(p.y) }))
              : typeof step.from_x === 'number' && typeof step.from_y === 'number' && typeof step.x === 'number' && typeof step.y === 'number'
                ? [{ x: clampX(step.from_x), y: clampY(step.from_y) }, { x: clampX(step.x), y: clampY(step.y) }]
                : [];
            if (pts.length >= 2) {
              await page.mouse.move(pts[0].x, pts[0].y, { steps: 2 });
              await page.mouse.down({ button: 'left' });
              for (let i = 1; i < pts.length; i++) {
                await page.mouse.move(pts[i].x, pts[i].y, { steps: 6 });
              }
              await page.mouse.up({ button: 'left' });
            }
          } else if (step.op === 'type' && typeof step.value === 'string') {
            const txt = String(step.value).replace(/\r/g, '');
            if (txt.includes('\t') || txt.includes('\n')) {
              const rows = txt.split('\n');
              for (let r = 0; r < rows.length; r++) {
                const cols = rows[r].split('\t');
                for (let c = 0; c < cols.length; c++) {
                  if (cols[c]) await page.keyboard.insertText(cols[c]);
                  if (c < cols.length - 1) await page.keyboard.press('Tab');
                }
                if (r < rows.length - 1) await page.keyboard.press('Enter');
              }
            } else if (txt.length > 0) {
              await page.keyboard.insertText(txt);
            }
          } else if (step.op === 'press_key' && typeof step.key === 'string') {
            await page.keyboard.press(this.normalizeKeyboardShortcut(step.key));
          } else if (step.op === 'paste_data' && typeof step.value === 'string') {
            const fmt = step.format || 'text';
            const { usedNativeClipboard } = await this.writeClipboardPayload(page, step.value, fmt);
            const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
            if (usedNativeClipboard) {
              await page.keyboard.press(`${mod}+v`);
            } else {
              await page.keyboard.insertText(step.value.slice(0, 4000));
            }
          } else if (step.op === 'wait_ms') {
            const ms = Math.max(10, Math.min(1000, Math.round(Number(step.ms || 80))));
            await page.waitForTimeout(ms);
          }
          executed++;
        }

        await page.waitForTimeout(120).catch(() => {});
        const postDomSig = await this.readQuickDomSig(page);
        let changed = postDomSig !== preDomSig;
        let canvasDiffRatio: number | undefined;
        if (hasCanvasEl && prePng) {
          const postPng = await this.captureClipPng(page, fullClip);
          const diff = computePngPixelDiff(prePng, postPng);
          canvasDiffRatio = diff.diffRatio;
          if (diff.diffRatio >= 0.0005) changed = true;
        }

        const state = await this._getStateUnsafe(stateOpts);
        return {
          success: executed > 0,
          stepsExecuted: executed,
          changed,
          ...(canvasDiffRatio !== undefined ? { canvasDiffRatio } : {}),
          message: `Executed ${executed}/${list.length} macro step(s)${canvasDiffRatio !== undefined ? ` (canvas diff=${(canvasDiffRatio * 100).toFixed(2)}%)` : ''}`,
          state,
        };
      } catch (err: any) {
        const state = await this._getStateUnsafe(stateOpts);
        return {
          success: false,
          stepsExecuted: executed,
          changed: false,
          message: `run_macro error after ${executed} steps: ${err.message}`,
          state,
        };
      }
    });
  }

  private normalizeKeyboardShortcut(rawKey: string): string {
    const cleaned = String(rawKey || '').trim();
    if (!cleaned) return 'Enter';

    const parts = cleaned
      .split('+')
      .map((p) => p.trim())
      .filter(Boolean);
    if (parts.length === 0) return 'Enter';

    const modAliasMap: Record<string, string> = {
      ctrl: 'Control',
      control: 'Control',
      cmd: 'Meta',
      command: 'Meta',
      meta: 'Meta',
      super: 'Meta',
      win: 'Meta',
      alt: 'Alt',
      option: 'Alt',
      shift: 'Shift',
      controlormeta: 'ControlOrMeta',
    };

    const keyAliasMap: Record<string, string> = {
      enter: 'Enter',
      return: 'Enter',
      esc: 'Escape',
      escape: 'Escape',
      tab: 'Tab',
      space: 'Space',
      ' ': 'Space',
      spacebar: 'Space',
      backspace: 'Backspace',
      del: 'Delete',
      delete: 'Delete',
      arrowdown: 'ArrowDown',
      down: 'ArrowDown',
      arrowup: 'ArrowUp',
      up: 'ArrowUp',
      arrowleft: 'ArrowLeft',
      left: 'ArrowLeft',
      arrowright: 'ArrowRight',
      right: 'ArrowRight',
      home: 'Home',
      end: 'End',
      pageup: 'PageUp',
      pgup: 'PageUp',
      pagedown: 'PageDown',
      pgdn: 'PageDown',
      insert: 'Insert',
      ins: 'Insert',
    };

    const hasShift = parts.some((p) => p.toLowerCase() === 'shift');
    const hasModifier = parts.length > 1;

    const normalized = parts.map((part, idx) => {
      const lower = part.toLowerCase();
      if (idx < parts.length - 1 && modAliasMap[lower]) {
        return modAliasMap[lower];
      }
      if (keyAliasMap[lower]) {
        return keyAliasMap[lower];
      }
      if (/^f([1-9]|1[0-2])$/i.test(part)) {
        return part.toUpperCase();
      }
      if (part.length === 1 && hasModifier) {
        return hasShift ? part.toUpperCase() : part.toLowerCase();
      }
      return part;
    });

    return normalized.join('+');
  }

  public pressKey(
    key: string,
    options?: { skipScreenshot?: boolean }
  ): Promise<{
    success: boolean;
    message: string;
    reverted?: boolean;
    beforeValue?: string;
    afterValue?: string;
    state: RealBrowserState;
  }> {
    return this.enqueueBrowserOp(async () => {
      await this.init();
      const page = await this.getActivePage();
      const stateOpts = { skipScreenshot: options?.skipScreenshot };

      try {
        const normalizedKey = this.normalizeKeyboardShortcut(key);
        const preUrl = page.url();
        const initialPagesCount = (this.context?.pages() || []).length;
        const preDomSig = await this.readQuickDomSig(page);
        const isCommitOrNavKey = /^(Enter|Tab|Return)$/i.test(normalizedKey);
        const preControl = isCommitOrNavKey ? await this.readActiveControlSnapshot(page) : null;

        await page.keyboard.press(normalizedKey);
        const settleBudget = /(Enter|Escape|Tab|Space|Backspace|Delete)$/i.test(normalizedKey) ? 170 : 80;
        await this.waitFastSettle(page, preUrl, initialPagesCount, preDomSig, settleBudget);

        let reverted = false;
        let beforeValue: string | undefined;
        let afterValue: string | undefined;

        if (preControl && (preControl.isCombobox || preControl.hasOpenListbox) && page.url() === preUrl && (this.context?.pages() || []).length === initialPagesCount) {
          const postControl = await this.readActiveControlSnapshot(page);
          beforeValue = preControl.value;
          afterValue = postControl.value;
          if (
            preControl.hasOpenListbox &&
            !preControl.hasActiveOption &&
            !postControl.hasOpenListbox &&
            preControl.value.length > 0 &&
            (postControl.value === '' || postControl.value !== preControl.value)
          ) {
            reverted = true;
          }
        }

        const state = await this._getStateUnsafe(stateOpts);
        return {
          success: true,
          reverted,
          ...(beforeValue !== undefined ? { beforeValue } : {}),
          ...(afterValue !== undefined ? { afterValue } : {}),
          message: reverted
            ? `Pressed "${normalizedKey}" on an unselected dropdown, causing popup to close and field value to revert ("${beforeValue}" -> "${afterValue || ''}"). Click a dropdown option instead of pressing ${normalizedKey}.`
            : `Pressed key "${normalizedKey}"`,
          state,
        };
      } catch (err: any) {
        const state = await this._getStateUnsafe(stateOpts);
        return { success: false, message: `Press key error: ${err.message}`, state };
      }
    });
  }

  public dragAndDrop(
    sourceOrInput:
      | string
      | {
          source?: string;
          target?: string;
          from_x?: number;
          from_y?: number;
          x?: number;
          y?: number;
          path?: Array<{ x: number; y: number }>;
        },
    targetOrOptions?: string | { skipScreenshot?: boolean },
    options?: { skipScreenshot?: boolean }
  ): Promise<{
    success: boolean;
    message: string;
    changed?: boolean;
    isCanvasStroke?: boolean;
    state: RealBrowserState;
  }> {
    const input =
      typeof sourceOrInput === 'string'
        ? {
            source: sourceOrInput,
            target: typeof targetOrOptions === 'string' ? targetOrOptions : undefined,
          }
        : sourceOrInput || {};
    const resolvedOpts =
      typeof targetOrOptions === 'object' && targetOrOptions !== null
        ? targetOrOptions
        : options;

    return this.enqueueBrowserOp(async () => {
      await this.init();
      const page = await this.getActivePage();
      const stateOpts = { skipScreenshot: resolvedOpts?.skipScreenshot };
      const vp = page.viewportSize() || { width: 1280, height: 800 };

      const clampPoint = (px: number, py: number) => ({
        x: Math.max(1, Math.min(vp.width - 2, Math.round(px))),
        y: Math.max(1, Math.min(vp.height - 2, Math.round(py))),
      });

      const isFiniteNum = (v: any): v is number => typeof v === 'number' && Number.isFinite(v);

      const resolveElementRef = async (
        refRaw?: string
      ): Promise<{
        box: { x: number; y: number; width: number; height: number } | null;
        axEntry: AxTargetEntry | undefined;
        cssHandle: any;
        cssFrame: any;
        missingAxId: boolean;
      }> => {
        const ref = String(refRaw || '').trim();
        if (!ref) {
          return { box: null, axEntry: undefined, cssHandle: null, cssFrame: null, missingAxId: false };
        }
        const normId = this.normalizeTargetId(ref);
        const axEntry = this.axTargetMap.get(normId);
        const isAxIdSyntax = /^el-\d+$/i.test(normId);

        if (isAxIdSyntax) {
          if (!axEntry) {
            return { box: null, axEntry: undefined, cssHandle: null, cssFrame: null, missingAxId: true };
          }
          const box = await this.resolveAxEntryBox(page, axEntry);
          return { box, axEntry, cssHandle: null, cssFrame: null, missingAxId: false };
        }

        // CSS selector search across main frame + child frames
        let cssHandle = await page.$(ref).catch(() => null);
        let cssFrame: any = page.mainFrame();
        if (!cssHandle) {
          for (const frame of page.frames()) {
            if (frame === page.mainFrame() || frame.isDetached() || this.isNoisyAdFrameUrl(frame.url())) continue;
            cssHandle = await frame.$(ref).catch(() => null);
            if (cssHandle) {
              cssFrame = frame;
              break;
            }
          }
        }
        if (cssHandle) {
          await cssHandle.scrollIntoViewIfNeeded({ timeout: 1500 }).catch(() => {});
          const box = await cssHandle.boundingBox().catch(() => null);
          return { box, axEntry: undefined, cssHandle, cssFrame, missingAxId: false };
        }
        return { box: null, axEntry: undefined, cssHandle: null, cssFrame: null, missingAxId: false };
      };

      const readScrollPos = () =>
        page
          .evaluate(() => ({
            x: Math.round(window.scrollX || 0),
            y: Math.round(window.scrollY || 0),
          }))
          .catch(() => ({ x: 0, y: 0 }));

      const sampleCanvasAt = async (ptX: number, ptY: number) =>
        page
          .evaluate(
            ({ px, py }) => {
              let el: Element | null = document.elementFromPoint(px, py);
              let depth = 0;
              while (el && depth < 12) {
                depth++;
                if (el.tagName === 'IFRAME') {
                  try {
                    const fDoc = (el as HTMLIFrameElement).contentDocument;
                    if (fDoc) {
                      const r = el.getBoundingClientRect();
                      const inner = fDoc.elementFromPoint(px - r.left, py - r.top);
                      if (inner) {
                        el = inner;
                        continue;
                      }
                    }
                  } catch {
                    break;
                  }
                }
                if ((el as HTMLElement).shadowRoot) {
                  const inner = (el as HTMLElement).shadowRoot!.elementFromPoint(px, py);
                  if (inner && inner !== el) {
                    el = inner;
                    continue;
                  }
                }
                break;
              }
              if (!el) return { isCanvas: false, isDraggable: false, pixelSig: '', valueSig: '' };
              const canvas =
                el.tagName === 'CANVAS'
                  ? (el as HTMLCanvasElement)
                  : (el.closest('canvas') as HTMLCanvasElement | null);
              const draggableHost = el.closest('[draggable="true"]') as HTMLElement | null;
              const isDraggable =
                (el as HTMLElement).draggable === true || Boolean(draggableHost);
              const valueEl = el.closest('[aria-valuenow], input[type="range"]') as HTMLElement | null;
              const valueSig = valueEl
                ? `${valueEl.getAttribute('aria-valuenow') || ''}|${(valueEl as HTMLInputElement).value || ''}`
                : '';

              let pixelSig = '';
              if (canvas) {
                try {
                  const ctx = canvas.getContext('2d', { willReadFrequently: true } as any) as CanvasRenderingContext2D | null;
                  if (ctx && canvas.width > 0 && canvas.height > 0) {
                    // Sample a fast 8x8 sparse grid across the canvas bitmap (<1ms)
                    const cols = 8;
                    const rows = 8;
                    const parts: number[] = [];
                    for (let r = 0; r < rows; r++) {
                      const sy = Math.min(canvas.height - 1, Math.floor(((r + 0.5) / rows) * canvas.height));
                      for (let c = 0; c < cols; c++) {
                        const sx = Math.min(canvas.width - 1, Math.floor(((c + 0.5) / cols) * canvas.width));
                        const d = ctx.getImageData(sx, sy, 1, 1).data;
                        parts.push(d[0], d[1], d[2], d[3]);
                      }
                    }
                    pixelSig = parts.join(',');
                  }
                } catch {}
              }
              return {
                isCanvas: Boolean(canvas),
                isDraggable,
                pixelSig,
                valueSig,
              };
            },
            { px: ptX, py: ptY }
          )
          .catch(() => ({ isCanvas: false, isDraggable: false, pixelSig: '', valueSig: '' }));

      try {
        // 1. Resolve source/target DOM boxes (re-reading source if target resolution scrolled viewport)
        const srcRes = await resolveElementRef(input.source);
        if (srcRes.missingAxId) {
          const state = await this._getStateUnsafe(stateOpts);
          return { success: false, message: `Drag source "${input.source}" not found in current viewport elements.`, state };
        }

        const scrollBeforeTarget = await readScrollPos();
        const tgtRes = await resolveElementRef(input.target);
        if (tgtRes.missingAxId) {
          const state = await this._getStateUnsafe(stateOpts);
          return { success: false, message: `Drag target "${input.target}" not found in current viewport elements.`, state };
        }

        if (srcRes.box && tgtRes.box) {
          const scrollAfterTarget = await readScrollPos();
          if (scrollAfterTarget.x !== scrollBeforeTarget.x || scrollAfterTarget.y !== scrollBeforeTarget.y) {
            if (srcRes.axEntry) {
              const refreshed = await this.resolveAxEntryBox(page, srcRes.axEntry);
              if (refreshed) srcRes.box = refreshed;
            } else if (srcRes.cssHandle) {
              const refreshed = await srcRes.cssHandle.boundingBox().catch(() => null);
              if (refreshed) srcRes.box = refreshed;
            }
          }
        }

        if (input.source && !srcRes.box) {
          const state = await this._getStateUnsafe(stateOpts);
          return { success: false, message: `Drag source "${input.source}" has no visible bounding box.`, state };
        }
        if (input.target && !tgtRes.box) {
          const state = await this._getStateUnsafe(stateOpts);
          return { success: false, message: `Drag target "${input.target}" has no visible bounding box.`, state };
        }

        // 2. Construct clamped drag / stroke waypoints
        const rawPath = Array.isArray(input.path)
          ? input.path
              .filter((p) => p && isFiniteNum(p.x) && isFiniteNum(p.y))
              .slice(0, 120)
              .map((p) => clampPoint(p.x, p.y))
          : [];

        const waypoints: Array<{ x: number; y: number }> = [];
        const pushUnique = (pt: { x: number; y: number }) => {
          const prev = waypoints[waypoints.length - 1];
          if (!prev || prev.x !== pt.x || prev.y !== pt.y) {
            waypoints.push(pt);
          }
        };

        const explicitStart = srcRes.box
          ? clampPoint(srcRes.box.x + srcRes.box.width / 2, srcRes.box.y + srcRes.box.height / 2)
          : isFiniteNum(input.from_x) && isFiniteNum(input.from_y)
            ? clampPoint(input.from_x, input.from_y)
            : null;

        const explicitEnd = tgtRes.box
          ? clampPoint(tgtRes.box.x + tgtRes.box.width / 2, tgtRes.box.y + tgtRes.box.height / 2)
          : isFiniteNum(input.x) && isFiniteNum(input.y)
            ? clampPoint(input.x, input.y)
            : null;

        if (rawPath.length >= 2) {
          if (explicitStart) pushUnique(explicitStart);
          for (const pt of rawPath) pushUnique(pt);
          if (explicitEnd) pushUnique(explicitEnd);
        } else {
          if (!explicitStart) {
            const state = await this._getStateUnsafe(stateOpts);
            return {
              success: false,
              message: 'drag_and_drop requires source ("el-X"), from_x/from_y start coords, or path with >= 2 points.',
              state,
            };
          }
          const endPt = explicitEnd || (rawPath.length === 1 ? rawPath[0] : null);
          if (!endPt) {
            const state = await this._getStateUnsafe(stateOpts);
            return {
              success: false,
              message: 'drag_and_drop requires target ("el-Y"), x/y end coords, or path with >= 2 points.',
              state,
            };
          }
          pushUnique(explicitStart);
          pushUnique(endPt);
        }

        if (waypoints.length < 2) {
          const state = await this._getStateUnsafe(stateOpts);
          return {
            success: false,
            message: 'drag_and_drop start and end coordinates are identical (0px distance).',
            state,
          };
        }

        const startPt = waypoints[0];
        const endPt = waypoints[waypoints.length - 1];
        const preDomSig = await this.readQuickDomSig(page);
        const preProbe = await sampleCanvasAt(startPt.x, startPt.y);

        let dragClip: { x: number; y: number; width: number; height: number } | null = null;
        let preDragPng: Buffer | null = null;
        if (preProbe.isCanvas && !preProbe.pixelSig) {
          const minX = Math.max(0, Math.min(...waypoints.map((p) => p.x)) - 40);
          const maxX = Math.min(vp.width, Math.max(...waypoints.map((p) => p.x)) + 40);
          const minY = Math.max(0, Math.min(...waypoints.map((p) => p.y)) - 40);
          const maxY = Math.min(vp.height, Math.max(...waypoints.map((p) => p.y)) + 40);
          dragClip = {
            x: minX,
            y: minY,
            width: Math.max(40, maxX - minX),
            height: Math.max(40, maxY - minY),
          };
          preDragPng = await this.captureClipPng(page, dragClip);
        }

        // 3. Execute real trusted Chromium pointer drag / continuous stroke
        let mousePressed = false;
        try {
          await page.mouse.move(startPt.x, startPt.y, { steps: 4 });
          await new Promise((r) => setTimeout(r, 15));
          await page.mouse.down({ button: 'left' });
          mousePressed = true;
          await new Promise((r) => setTimeout(r, 25));

          for (let i = 1; i < waypoints.length; i++) {
            const prev = waypoints[i - 1];
            const curr = waypoints[i];
            const segDist = Math.hypot(curr.x - prev.x, curr.y - prev.y);
            if (segDist < 0.5) continue;
            const steps =
              waypoints.length > 2
                ? Math.min(24, Math.max(4, Math.round(segDist / 6)))
                : Math.min(40, Math.max(10, Math.round(segDist / 8)));
            await page.mouse.move(curr.x, curr.y, { steps });
          }

          await new Promise((r) => setTimeout(r, 35));
        } finally {
          if (mousePressed) {
            await page.mouse.up({ button: 'left' }).catch(() => {});
          }
        }

        await page.waitForTimeout(30).catch(() => {});

        let postDomSig = await this.readQuickDomSig(page);
        let postProbe = await sampleCanvasAt(startPt.x, startPt.y);
        let boxMoved = false;

        if (srcRes.box && srcRes.axEntry) {
          const postSrcBox = await this.resolveAxEntryBox(page, srcRes.axEntry).catch(() => null);
          if (
            !postSrcBox ||
            Math.hypot(postSrcBox.x - srcRes.box.x, postSrcBox.y - srcRes.box.y) > 4
          ) {
            boxMoved = true;
          }
        } else if (srcRes.box && srcRes.cssHandle) {
          const postSrcBox = await srcRes.cssHandle.boundingBox().catch(() => null);
          if (
            !postSrcBox ||
            Math.hypot(postSrcBox.x - srcRes.box.x, postSrcBox.y - srcRes.box.y) > 4
          ) {
            boxMoved = true;
          }
        }

        let canvasDiffRatio: number | undefined;
        let webglPixelChanged = false;
        if (dragClip && preDragPng) {
          const postDragPng = await this.captureClipPng(page, dragClip);
          const diff = computePngPixelDiff(preDragPng, postDragPng);
          canvasDiffRatio = diff.diffRatio;
          webglPixelChanged = diff.diffRatio >= 0.0005;
        }

        let changed =
          postDomSig !== preDomSig ||
          boxMoved ||
          webglPixelChanged ||
          (preProbe.valueSig !== '' && postProbe.valueSig !== preProbe.valueSig) ||
          (preProbe.pixelSig !== '' && postProbe.pixelSig !== preProbe.pixelSig);

        // 4. HTML5 draggable="true" DataTransfer fallback when pointer drag did not mutate DOM/box
        if (!changed && !preProbe.isCanvas && waypoints.length === 2 && (preProbe.isDraggable || (input.source && input.target))) {
          let html5Worked = false;
          if (!srcRes.axEntry && !tgtRes.axEntry && input.source && input.target && srcRes.cssFrame === tgtRes.cssFrame && srcRes.cssHandle) {
            try {
              await page.locator(input.source.trim()).dragTo(page.locator(input.target.trim()), { timeout: 2500 });
              html5Worked = true;
            } catch {}
          }
          if (!html5Worked) {
            await page
              .evaluate(
                ({ sx, sy, tx, ty }) => {
                  const src = document.elementFromPoint(sx, sy);
                  const tgt = document.elementFromPoint(tx, ty);
                  if (!src || !tgt) return;
                  const dragEl = (src.closest('[draggable="true"]') as HTMLElement | null) || src;
                  let dt: DataTransfer | null = null;
                  try {
                    dt = new DataTransfer();
                  } catch {}
                  const steps: Array<[Element, string, number, number]> = [
                    [dragEl, 'dragstart', sx, sy],
                    [tgt, 'dragenter', tx, ty],
                    [tgt, 'dragover', tx, ty],
                    [tgt, 'drop', tx, ty],
                    [dragEl, 'dragend', tx, ty],
                  ];
                  for (const [el, type, cx, cy] of steps) {
                    el.dispatchEvent(
                      new DragEvent(type, {
                        bubbles: true,
                        cancelable: true,
                        clientX: cx,
                        clientY: cy,
                        dataTransfer: dt || undefined,
                      })
                    );
                  }
                },
                { sx: startPt.x, sy: startPt.y, tx: endPt.x, ty: endPt.y }
              )
              .catch(() => {});
          }
          await page.waitForTimeout(45).catch(() => {});
          postDomSig = await this.readQuickDomSig(page);
          postProbe = await sampleCanvasAt(startPt.x, startPt.y);
          changed =
            postDomSig !== preDomSig ||
            (preProbe.valueSig !== '' && postProbe.valueSig !== preProbe.valueSig) ||
            (preProbe.pixelSig !== '' && postProbe.pixelSig !== preProbe.pixelSig);
        }

        const state = await this._getStateUnsafe(stateOpts);
        const isCanvasStroke = Boolean(preProbe.isCanvas);
        const desc =
          waypoints.length > 2
            ? `Drew ${waypoints.length}-point stroke from (${startPt.x},${startPt.y}) to (${endPt.x},${endPt.y})`
            : `Dragged from (${startPt.x},${startPt.y}) to (${endPt.x},${endPt.y})`;
        return {
          success: true,
          message: desc,
          changed: changed || (isCanvasStroke && canvasDiffRatio === undefined),
          isCanvasStroke,
          ...(canvasDiffRatio !== undefined ? { canvasDiffRatio } : {}),
          state,
        };
      } catch (err: any) {
        const state = await this._getStateUnsafe(stateOpts);
        return { success: false, message: `Drag error: ${err.message}`, state };
      }
    });
  }

  public type(
    target: string | undefined | null,
    value: string,
    submit: boolean = false,
    options?: { skipScreenshot?: boolean; clear?: boolean }
  ): Promise<{
    success: boolean;
    message: string;
    beforeValue?: string;
    afterValue?: string;
    reverted?: boolean;
    popupOpen?: boolean;
    state: RealBrowserState;
  }> {
    return this.enqueueBrowserOp(async () => {
      await this.init();
      const page = await this.getActivePage();
      const stateOpts = { skipScreenshot: options?.skipScreenshot };
      const selector = String(target || '').trim();
      const hasExplicitTarget = selector.length > 0;
      const shouldClear = hasExplicitTarget ? options?.clear !== false : options?.clear === true;
      const safeText = String(value ?? '');
      const selectAllShortcut = process.platform === 'darwin' ? 'Meta+a' : 'Control+a';

      try {
        const axId = this.normalizeTargetId(selector);
        const axEntry = hasExplicitTarget ? this.axTargetMap.get(axId) : undefined;
        const isAxIdSyntax = hasExplicitTarget && /^el-\d+$/i.test(axId);

        if (isAxIdSyntax && !axEntry) {
          const state = await this._getStateUnsafe(stateOpts);
          return { success: false, message: `Target ${selector} not found in current viewport elements`, state };
        }
        if (axEntry && axEntry.role === 'canvas') {
          const state = await this._getStateUnsafe(stateOpts);
          return {
            success: false,
            message: `${selector} is a <canvas>, not a text field. Focus a Name Box/editor or click a cell first, then call type WITHOUT target (or use paste_data).`,
            state,
          };
        }

        let didType = false;
        let verifyFailureReason: string | null = null;
        const preControlSnap = await this.readActiveControlSnapshot(page);
        const beforeValue = axEntry?.value ?? preControlSnap.value ?? '';
        const targetLooksLikeSearchbox =
          axEntry?.role === 'searchbox' || preControlSnap.isSearchbox;
        const targetLooksLikeCombobox =
          !targetLooksLikeSearchbox &&
          (axEntry?.role === 'combobox' ||
            preControlSnap.isCombobox ||
            /\b(?:from|to|origin|destination|city|airport|station|autocomplete)\b/i.test(axEntry?.name || ''));

        const preUrlForType = page.url();
        const initialPagesForType = this.context?.pages().length || 1;
        const preDomSigForType = submit ? await this.readQuickDomSig(page) : '';

        const inspectActiveEditableState = async (): Promise<{
          safeToSelectAll: boolean;
          isRichBlockEditor: boolean;
        }> => {
          return page
            .evaluate(() => {
              let ae: Element | null = document.activeElement;
              let d = 0;
              while (ae && d < 8) {
                d++;
                if ((ae as HTMLElement).shadowRoot && (ae as HTMLElement).shadowRoot!.activeElement) {
                  ae = (ae as HTMLElement).shadowRoot!.activeElement;
                  continue;
                }
                if (ae.tagName === 'IFRAME') {
                  try {
                    const idoc = (ae as HTMLIFrameElement).contentDocument;
                    if (idoc && idoc.activeElement) {
                      ae = idoc.activeElement;
                      continue;
                    }
                  } catch {
                    return { safeToSelectAll: true, isRichBlockEditor: false }; // cross-origin iframe holds focus
                  }
                }
                break;
              }
              if (!ae) return { safeToSelectAll: false, isRichBlockEditor: false };
              const t = ae.tagName;
              const isCe = (ae as HTMLElement).isContentEditable;
              let isRichBlockEditor = false;
              if (isCe) {
                const ar = ae.getBoundingClientRect();
                const existingLen = String(ae.textContent || '').trim().length;
                const hasBlockRoot =
                  ae.matches('.ProseMirror, [data-slate-editor], [data-lexical-editor], .ql-editor, .bn-editor, .notion-page-content') ||
                  Boolean(ae.closest('.ProseMirror, [data-slate-editor], [data-lexical-editor], [data-block-id], .notion-page-content, .bn-editor'));
                const hasBlockKids = Boolean(ae.querySelector('p, div, h1, h2, h3, li, blockquote, [data-block-id]'));
                isRichBlockEditor = hasBlockRoot || (hasBlockKids && existingLen > 0) || ar.height >= 72 || existingLen > 80;
              }
              if (t === 'TEXTAREA' || isCe) return { safeToSelectAll: true, isRichBlockEditor };
              if (t === 'INPUT') {
                const tp = String((ae as HTMLInputElement).type || 'text').toLowerCase();
                const ok = tp !== 'hidden' && tp !== 'submit' && tp !== 'button' && tp !== 'reset' && tp !== 'image';
                return { safeToSelectAll: ok, isRichBlockEditor: false };
              }
              const role = (ae.getAttribute('role') || '').toLowerCase();
              return { safeToSelectAll: role === 'textbox' || role === 'searchbox' || role === 'combobox', isRichBlockEditor: false };
            })
            .catch(() => ({ safeToSelectAll: false, isRichBlockEditor: false }));
        };

        const looksLikeCommandTrigger =
          !submit &&
          safeText.trim().length > 0 &&
          safeText.trim().length <= 40 &&
          /^(?:\/|@|\[\[|#)/.test(safeText.trim());

        const dispatchTextKeys = async (textToType: string, allowClearShortcut: boolean = true) => {
          const activeEdState = await inspectActiveEditableState();
          // Never wipe an existing multi-block / rich contenteditable editor unless caller EXPLICITLY passed clear: true
          const effectiveShouldClear =
            shouldClear &&
            allowClearShortcut &&
            (!activeEdState.isRichBlockEditor || options?.clear === true);

          if (effectiveShouldClear) {
            if (activeEdState.safeToSelectAll) {
              await page.keyboard.press(selectAllShortcut).catch(() => {});
              await page.keyboard.press('Backspace').catch(() => {});
              if (textToType.length > 0) {
                await new Promise((res) => setTimeout(res, 10));
              }
              if (textToType.length === 0 && !activeEdState.isRichBlockEditor) {
                await page
                  .evaluate(() => {
                    let ae: Element | null = document.activeElement;
                    let d = 0;
                    while (ae && (ae as HTMLElement).shadowRoot && (ae as HTMLElement).shadowRoot!.activeElement && d < 6) {
                      d++;
                      ae = (ae as HTMLElement).shadowRoot!.activeElement;
                    }
                    if (!ae) return;
                    if (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA') {
                      const inp = ae as HTMLInputElement;
                      if (inp.value) {
                        const proto = ae.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
                        const desc = Object.getOwnPropertyDescriptor(proto, 'value');
                        if (desc && typeof desc.set === 'function') desc.set.call(inp, '');
                        else inp.value = '';
                        inp.dispatchEvent(new Event('input', { bubbles: true }));
                        inp.dispatchEvent(new Event('change', { bubbles: true }));
                      }
                    } else if ((ae as HTMLElement).isContentEditable) {
                      (ae as HTMLElement).textContent = '';
                      ae.dispatchEvent(new Event('input', { bubbles: true }));
                    }
                  })
                  .catch(() => {});
              }
            }
          } else if (textToType.length > 0 && !textToType.includes('\t')) {
            await page.keyboard.press('End').catch(() => {});
          }

          const typeSingleSegment = async (seg: string) => {
            if (!seg) return;
            const segIsTrigger = /^(?:\/|@|\[\[|#)/.test(seg.trimStart());
            if (segIsTrigger && seg.length <= 40) {
              await page.keyboard.type(seg, { delay: 14 });
            } else if (seg.length > 3) {
              await page.keyboard.insertText(seg);
            } else {
              await page.keyboard.type(seg, { delay: 0 });
            }
          };

          if (textToType.includes('\t') || textToType.includes('\n')) {
            const rows = textToType.split('\n');
            for (let r = 0; r < rows.length; r++) {
              const cols = rows[r].split('\t');
              for (let c = 0; c < cols.length; c++) {
                await typeSingleSegment(cols[c]);
                if (c < cols.length - 1) {
                  await page.keyboard.press('Tab');
                  await new Promise((res) => setTimeout(res, 15));
                }
              }
              if (r < rows.length - 1) {
                await page.keyboard.press('Enter');
                await new Promise((res) => setTimeout(res, 15));
              }
            }
          } else {
            await typeSingleSegment(textToType);
          }
        };

        // Targetless focus-direct typing mode (ideal for canvas grids, hidden editor traps, and active cells after click_at/double_click/Tab)
        if (!hasExplicitTarget) {
          const focusProbe = await page
            .evaluate(() => {
              const ae = document.activeElement;
              const hasCanvas = Boolean(document.querySelector('canvas'));
              const activeTag = ae ? ae.tagName : '';
              return { activeTag, hasCanvas };
            })
            .catch(() => ({ activeTag: '', hasCanvas: false }));

          if (!focusProbe.activeTag && !focusProbe.hasCanvas) {
            const state = await this._getStateUnsafe(stateOpts);
            return { success: false, message: 'No active focused element or canvas workspace to type into.', state };
          }
          await dispatchTextKeys(safeText, shouldClear);
          didType = true;
        } else if (axEntry) {
          if (axEntry.frame && axEntry.refKey) {
            const refKey = axEntry.refKey;
            const offX = axEntry.frameOffX ?? 0;
            const offY = axEntry.frameOffY ?? 0;
            const isChildFrame = axEntry.frame !== page.mainFrame();

            const clickPt: {
              stale?: boolean;
              canMouseClick: boolean;
              cx?: number;
              cy?: number;
              isSelect?: boolean;
              editableFound?: boolean;
            } = await axEntry.frame
              .evaluate(
                ({ rKey, frameOffX, frameOffY }: { rKey: string; frameOffX: number; frameOffY: number }) => {
                  const el = (window as any).__aiRefs?.get(rKey) as HTMLElement | undefined;
                  if (!el || !el.isConnected || typeof el.getBoundingClientRect !== 'function') {
                    return { stale: true, canMouseClick: false };
                  }
                  const doc = el.ownerDocument || document;
                  const win = doc.defaultView || window;
                  const fn: any = {};

                  fn.isEditableNode = (n: any) => {
                    if (!n || n.nodeType !== 1) return false;
                    const t = n.tagName;
                    if (t === 'TEXTAREA' || t === 'SELECT' || n.isContentEditable) return true;
                    if (t === 'INPUT') {
                      const tp = String(n.type || 'text').toLowerCase();
                      return tp !== 'hidden' && tp !== 'submit' && tp !== 'button' && tp !== 'reset' && tp !== 'image';
                    }
                    return false;
                  };

                  let inner: HTMLElement | null = null;
                  if (fn.isEditableNode(el)) {
                    inner = el;
                  } else if (el.tagName === 'LABEL') {
                    const lbl = el as HTMLLabelElement;
                    if (lbl.control && fn.isEditableNode(lbl.control)) {
                      inner = lbl.control as HTMLElement;
                    } else if (lbl.getAttribute('for')) {
                      const byFor = doc.getElementById(lbl.getAttribute('for')!);
                      if (byFor && fn.isEditableNode(byFor)) inner = byFor;
                    }
                  }
                  if (!inner) {
                    const queue: any[] = [el];
                    for (let q = 0; q < queue.length && q < 40; q++) {
                      const node = queue[q];
                      const sr = node.shadowRoot;
                      const scope = sr || node;
                      const found = scope.querySelector(
                        'input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"]), textarea, select, [contenteditable]:not([contenteditable="false"])'
                      );
                      if (found && fn.isEditableNode(found)) {
                        inner = found;
                        break;
                      }
                      const allNodes = scope.querySelectorAll ? scope.querySelectorAll('*') : [];
                      for (let h = 0; h < allNodes.length && queue.length < 40; h++) {
                        if (allNodes[h].shadowRoot) queue.push(allNodes[h]);
                      }
                    }
                  }
                  if (!inner && el.parentElement) {
                    const candidates = el.parentElement.querySelectorAll(
                      'input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"]), textarea, select, [contenteditable]:not([contenteditable="false"])'
                    );
                    if (candidates.length === 1 && fn.isEditableNode(candidates[0])) {
                      inner = candidates[0] as HTMLElement;
                    }
                  }
                  if (!inner) inner = el;

                  const isSelect = inner.tagName === 'SELECT';
                  const editableFound = fn.isEditableNode(inner);
                  const innerDoc = inner.ownerDocument || doc;
                  const innerWin = innerDoc.defaultView || win;
                  const docVw = innerWin.innerWidth || 1280;
                  const docVh = innerWin.innerHeight || 800;

                  let r = inner.getBoundingClientRect();
                  if (r.width <= 0 || r.height <= 0 || r.bottom <= 4 || r.top >= docVh - 4 || r.right <= 4 || r.left >= docVw - 4) {
                    inner.scrollIntoView({ block: 'center', inline: 'nearest' });
                    r = inner.getBoundingClientRect();
                  }
                  if (r.width <= 0 || r.height <= 0) return { canMouseClick: false, isSelect, editableFound };

                  const visL = Math.max(0, r.left);
                  const visR = Math.min(docVw, r.right);
                  const visT = Math.max(0, r.top);
                  const visB = Math.min(docVh, r.bottom);
                  if (visR - visL < 2 || visB - visT < 2) return { canMouseClick: false, isSelect, editableFound };

                  const lcX = Math.max(1, Math.min(docVw - 1, Math.round((visL + visR) / 2)));
                  const lcY = Math.max(1, Math.min(docVh - 1, Math.round((visT + visB) / 2)));
                  const visW = visR - visL;
                  const sampleXs = [
                    lcX,
                    Math.max(1, Math.min(docVw - 1, Math.round(visL + visW * 0.25))),
                    Math.max(1, Math.min(docVw - 1, Math.round(visL + visW * 0.75))),
                  ];
                  const rootNode = inner.getRootNode ? (inner.getRootNode() as Document | ShadowRoot) : innerDoc;
                  const elArea = Math.max(1, r.width * r.height);

                  for (let s = 0; s < sampleXs.length; s++) {
                    const sx = sampleXs[s];
                    const sy = lcY;
                    let hit: Element | null = null;
                    try {
                      hit =
                        (rootNode && typeof (rootNode as ShadowRoot).elementFromPoint === 'function'
                          ? (rootNode as ShadowRoot).elementFromPoint(sx, sy)
                          : null) || innerDoc.elementFromPoint(sx, sy);
                    } catch {}
                    if (!hit) continue;

                    const hitLabel = hit.tagName === 'LABEL' ? (hit as HTMLLabelElement) : (hit.closest ? (hit.closest('label') as HTMLLabelElement | null) : null);
                    let ok = false;
                    if (hit === inner || inner.contains(hit) || el.contains(hit)) {
                      ok = true;
                    } else if (hitLabel && (hitLabel.control === inner || (inner.id && hitLabel.getAttribute('for') === inner.id))) {
                      ok = true;
                    } else if (hit.contains(inner)) {
                      const hr = hit.getBoundingClientRect();
                      ok = hr.width * hr.height <= elArea * 2.4 && hr.width <= r.width * 1.8 + 20 && hr.height <= r.height * 1.8 + 20;
                    } else if (inner.parentElement && inner.parentElement.contains(hit)) {
                      const pr = inner.parentElement.getBoundingClientRect();
                      ok = pr.width <= r.width * 2.2 + 40 && pr.height <= r.height * 2.4 + 40;
                    }
                    if (ok) {
                      return {
                        canMouseClick: true,
                        cx: Math.max(1, Math.min(1279, Math.round(sx + frameOffX))),
                        cy: Math.max(1, Math.min(799, Math.round(sy + frameOffY))),
                        isSelect,
                        editableFound,
                      };
                    }
                  }
                  return { canMouseClick: false, isSelect, editableFound };
                },
                { rKey: refKey, frameOffX: offX, frameOffY: offY }
              )
              .catch(() => ({ stale: true, canMouseClick: false }));

            if (clickPt.stale && axEntry.fallbackPoint) {
              const check = await this.verifyTargetAtPoint(page, axEntry.fallbackPoint.x, axEntry.fallbackPoint.y, axEntry.name);
              if (!check.ok) {
                const state = await this._getStateUnsafe(stateOpts);
                return { success: false, message: `Refused typing into stale ${selector}: ${check.reason}`, state };
              }
              await page.mouse.move(axEntry.fallbackPoint.x, axEntry.fallbackPoint.y, { steps: 2 }).catch(() => {});
              await page.mouse.down().catch(() => {});
              await new Promise((r) => setTimeout(r, 25));
              await page.mouse.up().catch(() => {});
              await page.waitForTimeout(20).catch(() => {});
              const hasEdAfterFbClick = (await inspectActiveEditableState()).safeToSelectAll;
              if (!hasEdAfterFbClick) {
                await page
                  .evaluate(({ px, py }) => {
                    const hit = document.elementFromPoint(px, py) as HTMLElement | null;
                    if (!hit) return;
                    const inp =
                      (hit.matches && hit.matches('input, textarea, [contenteditable]:not([contenteditable="false"])')
                        ? hit
                        : hit.querySelector('input:not([type="hidden"]), textarea, [contenteditable]:not([contenteditable="false"])')) as HTMLElement | null;
                    if (inp && typeof inp.focus === 'function') inp.focus();
                  }, { px: axEntry.fallbackPoint.x, py: axEntry.fallbackPoint.y })
                  .catch(() => {});
              }
              await dispatchTextKeys(safeText);
              didType = true;
            } else if (!clickPt.stale) {
              if (!clickPt.isSelect) {
                if (clickPt.canMouseClick && isChildFrame && typeof clickPt.cx === 'number' && typeof clickPt.cy === 'number') {
                  const topIframeClear = await page
                    .evaluate(({ px, py }) => {
                      let topHit = document.elementFromPoint(px, py) as HTMLElement | null;
                      let d = 0;
                      while (topHit && topHit.shadowRoot && d < 6) {
                        d++;
                        const next = topHit.shadowRoot.elementFromPoint(px, py) as HTMLElement | null;
                        if (!next || next === topHit) break;
                        topHit = next;
                      }
                      return Boolean(topHit && topHit.tagName === 'IFRAME');
                    }, { px: clickPt.cx, py: clickPt.cy })
                    .catch(() => false);
                  if (!topIframeClear) clickPt.canMouseClick = false;
                }

                if (clickPt.canMouseClick && typeof clickPt.cx === 'number' && typeof clickPt.cy === 'number') {
                  await page.mouse.move(clickPt.cx, clickPt.cy, { steps: 2 }).catch(() => {});
                  await page.mouse.down().catch(() => {});
                  await new Promise((r) => setTimeout(r, 25));
                  await page.mouse.up().catch(() => {});
                  await page.waitForTimeout(15).catch(() => {});
                }
              }

              const ensureFrameFocusOrSelect = async () => {
                return axEntry.frame
                  .evaluate(
                    ({ rKey, val }: { rKey: string; val: string }) => {
                      const el = (window as any).__aiRefs?.get(rKey) as HTMLElement | undefined;
                      if (!el || !el.isConnected) return { isSelect: false, selectMatched: false, availableOptions: '', hasEditableFocus: false, currentVal: '' };
                      const doc = el.ownerDocument || document;
                      const fn: any = {};
                      fn.isEditableNode = (n: any) => {
                        if (!n || n.nodeType !== 1) return false;
                        const t = n.tagName;
                        if (t === 'TEXTAREA' || t === 'SELECT' || n.isContentEditable) return true;
                        if (t === 'INPUT') {
                          const tp = String(n.type || 'text').toLowerCase();
                          return tp !== 'hidden' && tp !== 'submit' && tp !== 'button' && tp !== 'reset' && tp !== 'image';
                        }
                        return false;
                      };
                      fn.getDeepActive = (startDoc: Document) => {
                        let ae: Element | null = startDoc.activeElement;
                        let d = 0;
                        while (ae && (ae as HTMLElement).shadowRoot && (ae as HTMLElement).shadowRoot!.activeElement && d < 6) {
                          d++;
                          ae = (ae as HTMLElement).shadowRoot!.activeElement;
                        }
                        return ae;
                      };

                      let inner: HTMLElement | null = null;
                      if (fn.isEditableNode(el)) inner = el;
                      else if (el.tagName === 'LABEL') {
                        const lbl = el as HTMLLabelElement;
                        inner = (lbl.control as HTMLElement | null) || (lbl.htmlFor ? doc.getElementById(lbl.htmlFor) : null);
                      }
                      if (!inner) {
                        const queue: any[] = [el];
                        for (let q = 0; q < queue.length && q < 40; q++) {
                          const node = queue[q];
                          const scope = node.shadowRoot || node;
                          const found = scope.querySelector(
                            'input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"]), textarea, select, [contenteditable]:not([contenteditable="false"])'
                          );
                          if (found && fn.isEditableNode(found)) {
                            inner = found;
                            break;
                          }
                          const hosts = scope.querySelectorAll ? scope.querySelectorAll('*') : [];
                          for (let h = 0; h < hosts.length && queue.length < 40; h++) {
                            if (hosts[h].shadowRoot) queue.push(hosts[h]);
                          }
                        }
                      }
                      if (!inner && el.parentElement) {
                        const candidates = el.parentElement.querySelectorAll(
                          'input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"]), textarea, select, [contenteditable]:not([contenteditable="false"])'
                        );
                        if (candidates.length === 1 && fn.isEditableNode(candidates[0])) inner = candidates[0] as HTMLElement;
                      }
                      if (!inner) inner = el;

                      if (inner.tagName === 'SELECT') {
                        const sel = inner as HTMLSelectElement;
                        const targetLower = String(val || '').trim().toLowerCase();
                        const opts = Array.from(sel.options);
                        const opt =
                          opts.find((o) => o.value.trim().toLowerCase() === targetLower || o.text.trim().toLowerCase() === targetLower) ||
                          opts.find((o) => o.text.toLowerCase().includes(targetLower) || o.value.toLowerCase().includes(targetLower));
                        if (opt) {
                          const desc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
                          if (desc && typeof desc.set === 'function') {
                            desc.set.call(sel, opt.value);
                          } else {
                            sel.value = opt.value;
                          }
                          opt.selected = true;
                          sel.dispatchEvent(new Event('input', { bubbles: true }));
                          sel.dispatchEvent(new Event('change', { bubbles: true }));
                          return { isSelect: true, selectMatched: true, availableOptions: '', hasEditableFocus: true, currentVal: sel.value || '' };
                        }
                        const avail = opts
                          .slice(0, 12)
                          .map((o) => `"${o.text.trim() || o.value}"`)
                          .join(', ');
                        return { isSelect: true, selectMatched: false, availableOptions: avail, hasEditableFocus: true, currentVal: sel.value || '' };
                      }

                      let ae = fn.getDeepActive(doc);
                      if (!fn.isEditableNode(ae)) {
                        if (typeof inner.focus === 'function') inner.focus();
                        ae = fn.getDeepActive(doc);
                      }
                      if (!fn.isEditableNode(ae) && typeof inner.click === 'function') {
                        inner.click();
                        if (typeof inner.focus === 'function') inner.focus();
                        ae = fn.getDeepActive(doc);
                      }
                      const activeTarget = fn.isEditableNode(ae) && ae ? ae : inner;
                      const readVal =
                        activeTarget.tagName === 'INPUT' || activeTarget.tagName === 'TEXTAREA'
                          ? String((activeTarget as HTMLInputElement).value || '')
                          : String((activeTarget as HTMLElement).textContent || '');
                      return { isSelect: false, selectMatched: false, availableOptions: '', hasEditableFocus: fn.isEditableNode(ae), currentVal: readVal };
                    },
                    { rKey: refKey, val: safeText }
                  )
                  .catch(() => ({ isSelect: false, selectMatched: false, availableOptions: '', hasEditableFocus: false, currentVal: '' }));
              };

              const focusRes = await ensureFrameFocusOrSelect();
              if (focusRes.isSelect) {
                if (!focusRes.selectMatched) {
                  verifyFailureReason = `Option "${safeText}" not found in ${selector}${focusRes.availableOptions ? ` (available: ${focusRes.availableOptions})` : ''}`;
                }
              } else {
                await dispatchTextKeys(safeText);

                const verifyFrameTyped = async () => {
                  return axEntry.frame
                    .evaluate(
                      ({ rKey, expected }: { rKey: string; expected: string }) => {
                        const el = (window as any).__aiRefs?.get(rKey) as HTMLElement | undefined;
                        if (!el) return { ok: true, value: expected, focused: true };
                        const doc = el.ownerDocument || document;
                        const fn: any = {};
                        let ae: Element | null = doc.activeElement;
                        let d = 0;
                        while (ae && (ae as HTMLElement).shadowRoot && (ae as HTMLElement).shadowRoot!.activeElement && d < 6) {
                          d++;
                          ae = (ae as HTMLElement).shadowRoot!.activeElement;
                        }
                        fn.isEd = (n: any) => {
                          if (!n || n.nodeType !== 1) return false;
                          if (n.tagName === 'TEXTAREA' || n.isContentEditable) return true;
                          if (n.tagName === 'INPUT') {
                            const tp = String(n.type || 'text').toLowerCase();
                            return tp !== 'hidden' && tp !== 'submit' && tp !== 'button' && tp !== 'reset' && tp !== 'image';
                          }
                          return false;
                        };
                        let candidate: any = fn.isEd(ae) ? ae : fn.isEd(el) ? el : el.querySelector('input, textarea, [contenteditable]:not([contenteditable="false"])');
                        if (!candidate && el.tagName === 'LABEL') {
                          const lbl = el as HTMLLabelElement;
                          candidate = lbl.control || (lbl.htmlFor ? doc.getElementById(lbl.htmlFor) : null);
                        }
                        if (!candidate && el.parentElement) {
                          const list = el.parentElement.querySelectorAll('input:not([type="hidden"]), textarea, [contenteditable]:not([contenteditable="false"])');
                          if (list.length === 1) candidate = list[0];
                        }
                        if (!fn.isEd(candidate)) {
                          return { ok: !expected.trim() || fn.isEd(ae), value: '', focused: fn.isEd(ae) };
                        }
                        const val =
                          candidate.tagName === 'INPUT' || candidate.tagName === 'TEXTAREA'
                            ? String(candidate.value || '')
                            : String(candidate.textContent || '');
                        if (!expected.trim()) return { ok: true, value: val, focused: fn.isEd(ae) };
                        const normTyped = val.trim();
                        const ok = normTyped.length > 0 && (normTyped.includes(expected.trim()) || fn.isEd(ae));
                        return { ok, value: val, focused: fn.isEd(ae) };
                      },
                      { rKey: refKey, expected: safeText }
                    )
                    .catch(() => ({ ok: true, value: safeText, focused: true }));
                };

                let postCheck = await verifyFrameTyped();
                if (!postCheck.ok && safeText.trim().length > 0) {
                  if (typeof clickPt.cx === 'number' && typeof clickPt.cy === 'number') {
                    await page.mouse.click(clickPt.cx, clickPt.cy).catch(() => {});
                    await page.waitForTimeout(80).catch(() => {});
                  }
                  await ensureFrameFocusOrSelect();
                  await dispatchTextKeys(safeText);
                  postCheck = await verifyFrameTyped();
                  if (!postCheck.ok) {
                    verifyFailureReason = `Clicked ${selector} but field did not accept text "${safeText}" (current value: "${String(postCheck.value || '').slice(0, 40)}")`;
                  }
                }
              }
              didType = !verifyFailureReason;
            }
          } else if (axEntry.backendDOMNodeId) {
            const { cdp, objectId } = await this.resolveCdpTarget(page, axEntry.backendDOMNodeId);
            const offX = axEntry.frameOffX ?? 0;
            const offY = axEntry.frameOffY ?? 0;

            // 3-point hit-test + label/Shadow DOM resolution matching _clickUnsafe
            let clickPt: {
              canMouseClick: boolean;
              cx?: number;
              cy?: number;
              inIframe?: boolean;
              isSelect?: boolean;
              editableFound?: boolean;
            } = {
              canMouseClick: false,
            };

            if (objectId) {
              try {
                const evalHit = await cdp.send('Runtime.callFunctionOn', {
                  objectId,
                  arguments: [{ value: offX }, { value: offY }],
                  functionDeclaration: `function(frameOffX, frameOffY) {
                    const el = this.nodeType === 3 ? this.parentElement : this;
                    if (!el || typeof el.getBoundingClientRect !== 'function') return { canMouseClick: false };
                    const doc = el.ownerDocument || document;
                    const win = doc.defaultView || window;

                    const isEditableNode = function(n) {
                      if (!n || n.nodeType !== 1) return false;
                      const t = n.tagName;
                      if (t === 'TEXTAREA' || t === 'SELECT' || n.isContentEditable) return true;
                      if (t === 'INPUT') {
                        const tp = String(n.type || 'text').toLowerCase();
                        return tp !== 'hidden' && tp !== 'submit' && tp !== 'button' && tp !== 'reset' && tp !== 'image';
                      }
                      return false;
                    };

                    let inner = null;
                    if (isEditableNode(el)) {
                      inner = el;
                    } else if (el.tagName === 'LABEL') {
                      if (el.control && isEditableNode(el.control)) {
                        inner = el.control;
                      } else if (el.getAttribute('for')) {
                        const byFor = doc.getElementById(el.getAttribute('for'));
                        if (byFor && isEditableNode(byFor)) inner = byFor;
                      }
                    }
                    if (!inner) {
                      const queue = [el];
                      for (let q = 0; q < queue.length && q < 40; q++) {
                        const node = queue[q];
                        const sr = node.shadowRoot;
                        const scope = sr || node;
                        const found = scope.querySelector('input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"]), textarea, select, [contenteditable]:not([contenteditable="false"])');
                        if (found && isEditableNode(found)) {
                          inner = found;
                          break;
                        }
                        if (sr) {
                          const srChildren = sr.querySelectorAll('*');
                          for (let c = 0; c < srChildren.length && queue.length < 40; c++) {
                            if (srChildren[c].shadowRoot) queue.push(srChildren[c]);
                          }
                        } else if (node.querySelectorAll) {
                          const hosts = node.querySelectorAll('*');
                          for (let h = 0; h < hosts.length && queue.length < 40; h++) {
                            if (hosts[h].shadowRoot) queue.push(hosts[h]);
                          }
                        }
                      }
                    }
                    if (!inner && el.parentElement) {
                      const candidates = el.parentElement.querySelectorAll('input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"]), textarea, select, [contenteditable]:not([contenteditable="false"])');
                      if (candidates.length === 1 && isEditableNode(candidates[0])) {
                        inner = candidates[0];
                      }
                    }
                    if (!inner) inner = el;

                    const isSelect = inner.tagName === 'SELECT';
                    const editableFound = isEditableNode(inner);
                    const innerDoc = inner.ownerDocument || doc;
                    const innerWin = innerDoc.defaultView || win;
                    const docVw = innerWin.innerWidth || 1280;
                    const docVh = innerWin.innerHeight || 800;
                    const inIframe = innerDoc !== document;

                    let r = inner.getBoundingClientRect();
                    if (r.width <= 0 || r.height <= 0 || r.bottom <= 4 || r.top >= docVh - 4 || r.right <= 4 || r.left >= docVw - 4) {
                      inner.scrollIntoView({ block: 'center', inline: 'nearest' });
                      r = inner.getBoundingClientRect();
                    }
                    if (r.width <= 0 || r.height <= 0) return { canMouseClick: false, inIframe, isSelect, editableFound };

                    const visL = Math.max(0, r.left);
                    const visR = Math.min(docVw, r.right);
                    const visT = Math.max(0, r.top);
                    const visB = Math.min(docVh, r.bottom);
                    if (visR - visL < 2 || visB - visT < 2) return { canMouseClick: false, inIframe, isSelect, editableFound };

                    const lcX = Math.max(1, Math.min(docVw - 1, Math.round((visL + visR) / 2)));
                    const lcY = Math.max(1, Math.min(docVh - 1, Math.round((visT + visB) / 2)));
                    const visW = visR - visL;
                    const sampleXs = [
                      lcX,
                      Math.max(1, Math.min(docVw - 1, Math.round(visL + visW * 0.25))),
                      Math.max(1, Math.min(docVw - 1, Math.round(visL + visW * 0.75))),
                    ];
                    const rootNode = inner.getRootNode ? inner.getRootNode() : innerDoc;
                    const elArea = Math.max(1, r.width * r.height);

                    for (let s = 0; s < sampleXs.length; s++) {
                      const sx = sampleXs[s];
                      const sy = lcY;
                      let hit = null;
                      try {
                        hit =
                          (rootNode && typeof rootNode.elementFromPoint === 'function' ? rootNode.elementFromPoint(sx, sy) : null) ||
                          innerDoc.elementFromPoint(sx, sy);
                      } catch {}
                      if (!hit) continue;

                      const hitLabel = hit.tagName === 'LABEL' ? hit : (hit.closest ? hit.closest('label') : null);
                      let ok = false;
                      if (hit === inner || inner.contains(hit) || el.contains(hit)) {
                        ok = true;
                      } else if (hitLabel && (hitLabel.control === inner || (inner.id && hitLabel.getAttribute('for') === inner.id))) {
                        ok = true;
                      } else if (hit.contains(inner)) {
                        const hr = hit.getBoundingClientRect();
                        ok = hr.width * hr.height <= elArea * 2.4 && hr.width <= r.width * 1.8 + 20 && hr.height <= r.height * 1.8 + 20;
                      } else if (inner.parentElement && inner.parentElement.contains(hit)) {
                        const pr = inner.parentElement.getBoundingClientRect();
                        ok = pr.width <= r.width * 2.2 + 40 && pr.height <= r.height * 2.4 + 40;
                      }

                      if (ok) {
                        return {
                          canMouseClick: true,
                          cx: Math.max(1, Math.min(1279, Math.round(sx + frameOffX))),
                          cy: Math.max(1, Math.min(799, Math.round(sy + frameOffY))),
                          inIframe,
                          isSelect,
                          editableFound,
                        };
                      }
                    }

                    return { canMouseClick: false, inIframe, isSelect, editableFound };
                  }`,
                  returnByValue: true,
                });
                clickPt = evalHit?.result?.value || { canMouseClick: false };
              } catch {}
            }

            if (clickPt.canMouseClick && clickPt.inIframe && typeof clickPt.cx === 'number' && typeof clickPt.cy === 'number') {
              const topIframeClear = await page
                .evaluate(({ px, py }) => {
                  let topHit = document.elementFromPoint(px, py) as HTMLElement | null;
                  let d = 0;
                  while (topHit && topHit.shadowRoot && d < 6) {
                    d++;
                    const next = topHit.shadowRoot.elementFromPoint(px, py) as HTMLElement | null;
                    if (!next || next === topHit) break;
                    topHit = next;
                  }
                  return Boolean(topHit && topHit.tagName === 'IFRAME');
                }, { px: clickPt.cx, py: clickPt.cy })
                .catch(() => false);
              if (!topIframeClear) clickPt.canMouseClick = false;
            }

            if (clickPt.canMouseClick && typeof clickPt.cx === 'number' && typeof clickPt.cy === 'number') {
              await page.mouse.move(clickPt.cx, clickPt.cy, { steps: 2 }).catch(() => {});
              await page.mouse.down().catch(() => {});
              await new Promise((r) => setTimeout(r, 25));
              await page.mouse.up().catch(() => {});
              await page.waitForTimeout(20).catch(() => {});
            }

            // Handle <select> OR ensure an editable inner node actually owns focus (without stealing focus off an already-focused input!)
            const ensureFocusOrSelect = async (): Promise<{
              isSelect: boolean;
              hasEditableFocus: boolean;
              sameOriginVerifiable: boolean;
              currentVal: string;
            }> => {
              if (!objectId) {
                await cdp.send('DOM.focus', { backendNodeId: axEntry.backendDOMNodeId }).catch(() => {});
                return { isSelect: false, hasEditableFocus: true, sameOriginVerifiable: false, currentVal: '' };
              }
              try {
                const res = await cdp.send('Runtime.callFunctionOn', {
                  objectId,
                  arguments: [{ value: safeText }],
                  functionDeclaration: `function(val) {
                    const el = this.nodeType === 3 ? this.parentElement : this;
                    if (!el) return { isSelect: false, hasEditableFocus: false, sameOriginVerifiable: false, currentVal: '' };
                    const doc = el.ownerDocument || document;

                    const isEditableNode = function(n) {
                      if (!n || n.nodeType !== 1) return false;
                      const t = n.tagName;
                      if (t === 'TEXTAREA' || t === 'SELECT' || n.isContentEditable) return true;
                      if (t === 'INPUT') {
                        const tp = String(n.type || 'text').toLowerCase();
                        return tp !== 'hidden' && tp !== 'submit' && tp !== 'button' && tp !== 'reset' && tp !== 'image';
                      }
                      return false;
                    };

                    const getDeepActive = function(startDoc) {
                      let ae = startDoc.activeElement;
                      let d = 0;
                      while (ae && ae.shadowRoot && ae.shadowRoot.activeElement && d < 6) {
                        d++;
                        ae = ae.shadowRoot.activeElement;
                      }
                      return ae;
                    };

                    let inner = null;
                    if (isEditableNode(el)) {
                      inner = el;
                    } else if (el.tagName === 'LABEL') {
                      if (el.control && isEditableNode(el.control)) {
                        inner = el.control;
                      } else if (el.getAttribute('for')) {
                        const byFor = doc.getElementById(el.getAttribute('for'));
                        if (byFor && isEditableNode(byFor)) inner = byFor;
                      }
                    }
                    if (!inner) {
                      const queue = [el];
                      for (let q = 0; q < queue.length && q < 40; q++) {
                        const node = queue[q];
                        const scope = node.shadowRoot || node;
                        const found = scope.querySelector('input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"]), textarea, select, [contenteditable]:not([contenteditable="false"])');
                        if (found && isEditableNode(found)) {
                          inner = found;
                          break;
                        }
                        if (node.querySelectorAll) {
                          const hosts = node.querySelectorAll('*');
                          for (let h = 0; h < hosts.length && queue.length < 40; h++) {
                            if (hosts[h].shadowRoot) queue.push(hosts[h]);
                          }
                        }
                      }
                    }
                    if (!inner && el.parentElement) {
                      const candidates = el.parentElement.querySelectorAll('input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"]), textarea, select, [contenteditable]:not([contenteditable="false"])');
                      if (candidates.length === 1 && isEditableNode(candidates[0])) {
                        inner = candidates[0];
                      }
                    }
                    if (!inner) inner = el;

                    if (inner.tagName === 'SELECT') {
                      const sel = inner;
                      const targetLower = String(val || '').toLowerCase();
                      const opt = Array.from(sel.options).find(
                        (o) => o.value.toLowerCase() === targetLower || o.text.toLowerCase().includes(targetLower)
                      );
                      if (opt) {
                        sel.value = opt.value;
                        sel.dispatchEvent(new Event('input', { bubbles: true }));
                        sel.dispatchEvent(new Event('change', { bubbles: true }));
                      }
                      return { isSelect: true, hasEditableFocus: true, sameOriginVerifiable: true, currentVal: sel.value || '' };
                    }

                    let ae = getDeepActive(doc);
                    // Only force focus if an editable node does NOT already own focus (avoids pulling focus away from React-mounted or Shadow inputs clicked by mouse)
                    if (!isEditableNode(ae)) {
                      if (typeof inner.focus === 'function') {
                        inner.focus();
                      }
                      ae = getDeepActive(doc);
                    }
                    if (!isEditableNode(ae) && typeof inner.click === 'function') {
                      inner.click();
                      if (typeof inner.focus === 'function') inner.focus();
                      ae = getDeepActive(doc);
                    }

                    const activeTarget = isEditableNode(ae) ? ae : inner;
                    const readVal = activeTarget.tagName === 'INPUT' || activeTarget.tagName === 'TEXTAREA'
                      ? String(activeTarget.value || '')
                      : String(activeTarget.innerText || activeTarget.textContent || '');

                    return {
                      isSelect: false,
                      hasEditableFocus: isEditableNode(ae),
                      sameOriginVerifiable: isEditableNode(activeTarget),
                      currentVal: readVal,
                    };
                  }`,
                  returnByValue: true,
                });
                return res?.result?.value || { isSelect: false, hasEditableFocus: false, sameOriginVerifiable: false, currentVal: '' };
              } catch {
                await cdp.send('DOM.focus', { backendNodeId: axEntry.backendDOMNodeId }).catch(() => {});
                return { isSelect: false, hasEditableFocus: true, sameOriginVerifiable: false, currentVal: '' };
              }
            };

            let focusRes = await ensureFocusOrSelect();
            if (!focusRes.isSelect && !focusRes.hasEditableFocus) {
              await cdp.send('DOM.focus', { backendNodeId: axEntry.backendDOMNodeId }).catch(() => {});
              focusRes = await ensureFocusOrSelect();
            }

            if (!focusRes.isSelect) {
              await dispatchTextKeys(safeText);

              // Post-type verification inside the target/focused editable element
              const verifyTyped = async () => {
                if (!objectId) return { ok: true, value: safeText };
                try {
                  const vRes = await cdp.send('Runtime.callFunctionOn', {
                    objectId,
                    functionDeclaration: `function() {
                      const el = this.nodeType === 3 ? this.parentElement : this;
                      if (!el) return { verifiable: false, focused: false, value: '' };
                      const doc = el.ownerDocument || document;
                      let ae = doc.activeElement;
                      let d = 0;
                      while (ae && ae.shadowRoot && ae.shadowRoot.activeElement && d < 6) {
                        d++;
                        ae = ae.shadowRoot.activeElement;
                      }
                      const isEd = function(n) {
                        if (!n || n.nodeType !== 1) return false;
                        if (n.tagName === 'TEXTAREA' || n.isContentEditable) return true;
                        if (n.tagName === 'INPUT') {
                          const tp = String(n.type || 'text').toLowerCase();
                          return tp !== 'hidden' && tp !== 'submit' && tp !== 'button' && tp !== 'reset' && tp !== 'image';
                        }
                        return false;
                      };
                      let candidate = isEd(ae) ? ae : (isEd(el) ? el : el.querySelector('input, textarea, [contenteditable]:not([contenteditable="false"])'));
                      if (!candidate && el.tagName === 'LABEL') {
                        candidate = el.control || (el.getAttribute('for') ? doc.getElementById(el.getAttribute('for')) : null);
                      }
                      if (!candidate && el.parentElement) {
                        const list = el.parentElement.querySelectorAll('input:not([type="hidden"]), textarea, [contenteditable]:not([contenteditable="false"])');
                        if (list.length === 1) candidate = list[0];
                      }
                      if (!isEd(candidate)) return { verifiable: false, focused: isEd(ae), value: '' };
                      const val = candidate.tagName === 'INPUT' || candidate.tagName === 'TEXTAREA'
                        ? String(candidate.value || '')
                        : String(candidate.innerText || candidate.textContent || '');
                      return { verifiable: true, focused: isEd(ae), value: val };
                    }`,
                    returnByValue: true,
                  });
                  const info = vRes?.result?.value;
                  if (!info || !info.verifiable) {
                    return { ok: !safeText.trim() || Boolean(info?.focused), value: '' };
                  }
                  if (!safeText.trim()) return { ok: true, value: info.value };
                  const normTyped = String(info.value || '').trim();
                  const ok = normTyped.length > 0 && (normTyped.includes(safeText.trim()) || info.focused);
                  return { ok, value: info.value, focused: info.focused };
                } catch {
                  return { ok: true, value: safeText };
                }
              };

              let postCheck = await verifyTyped();
              if (!postCheck.ok && safeText.trim().length > 0) {
                // Single automatic recovery: click fallback point if known, re-focus, and re-type
                if (typeof clickPt.cx === 'number' && typeof clickPt.cy === 'number') {
                  await page.mouse.click(clickPt.cx, clickPt.cy).catch(() => {});
                  await page.waitForTimeout(80).catch(() => {});
                }
                await ensureFocusOrSelect();
                await dispatchTextKeys(safeText);
                postCheck = await verifyTyped();
                if (!postCheck.ok) {
                  verifyFailureReason = `Clicked ${selector} but field did not accept text "${safeText}" (current value: "${String(postCheck.value || '').slice(0, 40)}")`;
                }
              }
            }
            didType = !verifyFailureReason;
          } else if (axEntry.fallbackPoint) {
            const check = await this.verifyTargetAtPoint(page, axEntry.fallbackPoint.x, axEntry.fallbackPoint.y, axEntry.name);
            if (!check.ok) {
              const state = await this._getStateUnsafe(stateOpts);
              return { success: false, message: `Refused typing into stale ${selector}: ${check.reason}`, state };
            }

            await page.mouse.move(axEntry.fallbackPoint.x, axEntry.fallbackPoint.y, { steps: 2 }).catch(() => {});
            await page.mouse.down().catch(() => {});
            await new Promise((r) => setTimeout(r, 25));
            await page.mouse.up().catch(() => {});
            await page.waitForTimeout(20).catch(() => {});

            // Ensure editable element at/associated with fallbackPoint actually gained focus (handles <label> / Shadow DOM)
            const fbState = await page
              .evaluate(({ px, py }) => {
                let ae: Element | null = document.activeElement;
                let d = 0;
                while (ae && (ae as HTMLElement).shadowRoot && (ae as HTMLElement).shadowRoot!.activeElement && d < 6) {
                  d++;
                  ae = (ae as HTMLElement).shadowRoot!.activeElement;
                }
                if (ae && ae.tagName === 'IFRAME') {
                  return { inIframe: true, focused: true, value: '' };
                }
                const aeTag = ae ? ae.tagName : '';
                const aeType = aeTag === 'INPUT' ? String((ae as HTMLInputElement).type || 'text').toLowerCase() : '';
                let aeIsEd = Boolean(
                  ae &&
                    (aeTag === 'TEXTAREA' ||
                      (ae as HTMLElement).isContentEditable ||
                      (aeTag === 'INPUT' && aeType !== 'hidden' && aeType !== 'submit' && aeType !== 'button' && aeType !== 'reset' && aeType !== 'image'))
                );
                if (!aeIsEd) {
                  let hit = document.elementFromPoint(px, py) as HTMLElement | null;
                  let sd = 0;
                  while (hit && hit.shadowRoot && sd < 6) {
                    sd++;
                    const innerHit = hit.shadowRoot.elementFromPoint(px, py) as HTMLElement | null;
                    if (!innerHit || innerHit === hit) break;
                    hit = innerHit;
                  }
                  let targetEd: HTMLElement | null = null;
                  if (hit) {
                    const lbl = hit.tagName === 'LABEL' ? (hit as HTMLLabelElement) : (hit.closest('label') as HTMLLabelElement | null);
                    if (lbl) {
                      const ctrl = lbl.control || (lbl.htmlFor ? document.getElementById(lbl.htmlFor) : null);
                      if (ctrl) {
                        const ct = ctrl.tagName;
                        const ctp = ct === 'INPUT' ? String((ctrl as HTMLInputElement).type || 'text').toLowerCase() : '';
                        if (ct === 'TEXTAREA' || (ctrl as HTMLElement).isContentEditable || (ct === 'INPUT' && ctp !== 'hidden' && ctp !== 'submit' && ctp !== 'button' && ctp !== 'reset' && ctp !== 'image')) {
                          targetEd = ctrl as HTMLElement;
                        }
                      }
                    }
                    if (!targetEd) {
                      const inner = hit.querySelector('input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"]), textarea, [contenteditable]:not([contenteditable="false"])') as HTMLElement | null;
                      if (inner) targetEd = inner;
                    }
                    if (!targetEd && hit.parentElement) {
                      const list = hit.parentElement.querySelectorAll('input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="reset"]), textarea, [contenteditable]:not([contenteditable="false"])');
                      if (list.length === 1) targetEd = list[0] as HTMLElement;
                    }
                  }
                  if (targetEd) {
                    targetEd.focus();
                    ae = targetEd;
                    aeIsEd = true;
                  }
                }
                return { inIframe: false, focused: aeIsEd, value: '' };
              }, { px: axEntry.fallbackPoint.x, py: axEntry.fallbackPoint.y })
              .catch(() => ({ inIframe: false, focused: false, value: '' }));

            await dispatchTextKeys(safeText);

            if (!fbState.inIframe && safeText.trim().length > 0) {
              const postFb = await page
                .evaluate(() => {
                  let ae: Element | null = document.activeElement;
                  let d = 0;
                  while (ae && (ae as HTMLElement).shadowRoot && (ae as HTMLElement).shadowRoot!.activeElement && d < 6) {
                    d++;
                    ae = (ae as HTMLElement).shadowRoot!.activeElement;
                  }
                  if (!ae || ae === document.body) return { focused: false, val: '' };
                  const val =
                    ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA'
                      ? String((ae as HTMLInputElement).value || '')
                      : String((ae as HTMLElement).innerText || '');
                  return { focused: true, val };
                })
                .catch(() => ({ focused: true, val: safeText }));

              if (!postFb.focused && !postFb.val.trim()) {
                verifyFailureReason = `Clicked ${selector} at (${axEntry.fallbackPoint.x}, ${axEntry.fallbackPoint.y}) but no editable field received focus`;
              }
            }
            didType = !verifyFailureReason;
          }
        } else {
          let el = await page.$(selector);
          if (!el) {
            el = await page.$('input[type="text"], input[type="search"], textarea, [contenteditable]:not([contenteditable="false"]), input:not([type="hidden"])');
          }

          if (el) {
            await el.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});
            await el.click({ timeout: 2000 }).catch(() => {});

            let targetInput = el;
            const tagName = await el.evaluate((e) => e.tagName.toLowerCase()).catch(() => 'input');
            if (tagName !== 'input' && tagName !== 'textarea') {
              const innerInput = await el.$('input, textarea');
              if (innerInput) {
                targetInput = innerInput;
              }
            }

            if (shouldClear) {
              try {
                await targetInput.fill('');
              } catch {
                await page.keyboard.press(selectAllShortcut);
                await page.keyboard.press('Backspace');
              }
            } else {
              await page.keyboard.press('End').catch(() => {});
            }

            if (safeText.includes('\n') || safeText.length > 60) {
              const parts = safeText.split('\n');
              for (let p = 0; p < parts.length; p++) {
                if (parts[p]) await page.keyboard.insertText(parts[p]);
                if (p < parts.length - 1) await page.keyboard.press('Enter');
              }
            } else {
              await targetInput.type(safeText, { delay: 4 });
            }
            didType = true;
          }
        }

        if (verifyFailureReason) {
          const state = await this._getStateUnsafe(stateOpts);
          return { success: false, message: verifyFailureReason, state };
        }

        if (didType) {
          // Only press Enter when the caller explicitly requested submit=true (never force Enter on autocomplete dropdowns)
          if (submit) {
            await page.waitForTimeout(35).catch(() => {});
            await page.keyboard.press('Enter').catch(() => {});
            await this.waitFastSettle(page, preUrlForType, initialPagesForType, preDomSigForType, 220);
          } else if (
            (targetLooksLikeCombobox || looksLikeCommandTrigger) &&
            safeText.trim().length > 0 &&
            !safeText.includes('\t') &&
            !safeText.includes('\n')
          ) {
            // Early-exit observer for async autocomplete listboxes & SaaS slash/mention portals (max 420ms)
            const popupDeadline = Date.now() + 420;
            while (Date.now() < popupDeadline) {
              const snapNow = await this.readActiveControlSnapshot(page);
              if (snapNow.hasOpenListbox && snapNow.optionCount > 0) break;
              if (!looksLikeCommandTrigger && Date.now() - popupDeadline + 420 >= 160 && !snapNow.isCombobox) break;
              await new Promise((r) => setTimeout(r, 45));
            }
          } else {
            await page.waitForTimeout(45).catch(() => {});
          }

          const postControlSnap =
            page.url() === preUrlForType ? await this.readActiveControlSnapshot(page) : null;
          const afterValue = postControlSnap ? postControlSnap.value : undefined;
          const revertedAfterSubmit = Boolean(
            submit &&
              page.url() === preUrlForType &&
              postControlSnap &&
              safeText.trim().length > 0 &&
              !afterValue?.toLowerCase().includes(safeText.trim().toLowerCase()) &&
              (afterValue === '' || afterValue === beforeValue)
          );

          const state = await this._getStateUnsafe(stateOpts);
          const targetDesc = hasExplicitTarget ? selector : 'focused element';
          return {
            success: true,
            beforeValue,
            ...(afterValue !== undefined ? { afterValue } : {}),
            ...(targetLooksLikeSearchbox ? { isSearchbox: true } : {}),
            ...(revertedAfterSubmit ? { reverted: true } : {}),
            ...(postControlSnap?.hasOpenListbox && !targetLooksLikeSearchbox ? { popupOpen: true } : {}),
            message: revertedAfterSubmit
              ? `Typed "${safeText}" + Enter into ${targetDesc}, but field reverted to "${afterValue || ''}" (not committed)`
              : `Typed "${safeText}" into ${targetDesc}`,
            state,
          };
        }

        const state = await this._getStateUnsafe(stateOpts);
        return { success: false, message: `Input element not found: ${selector}`, state };
      } catch (err: any) {
        const state = await this._getStateUnsafe(stateOpts);
        return { success: false, message: `Type error: ${err.message}`, state };
      }
    });
  }

  public scroll(
    direction: 'up' | 'down',
    amount: number = 400,
    x?: number,
    y?: number,
    options?: { skipScreenshot?: boolean }
  ): Promise<RealBrowserState> {
    return this.enqueueBrowserOp(async () => {
      await this.init();
      const page = await this.getActivePage();
      const dir = direction === 'up' ? 'up' : 'down';
      const dist = Math.max(40, Math.min(2500, Math.round(Number(amount) || 400)));
      const delta = dir === 'up' ? -dist : dist;

      let scrollOutcome: NonNullable<RealBrowserState['lastScrollResult']> = {
        moved: false,
        deltaY: 0,
        targetType: 'none',
      };

      try {
        const vp = page.viewportSize() || { width: 1280, height: 800 };
        const hasPoint = typeof x === 'number' && typeof y === 'number' && Number.isFinite(x) && Number.isFinite(y);
        const hintX = hasPoint ? Math.max(1, Math.min(vp.width - 1, Math.round(x!))) : undefined;
        const hintY = hasPoint ? Math.max(1, Math.min(vp.height - 1, Math.round(y!))) : undefined;

        // Lazily inspect visible child frames ONLY when needed (explicit point hits an <iframe> OR main scroll finds no movement)
        type VisibleFrameBox = { frame: any; offX: number; offY: number; w: number; h: number; area: number };
        let cachedVisibleFrames: VisibleFrameBox[] | null = null;
        const getVisibleFramesLazy = async (): Promise<VisibleFrameBox[]> => {
          if (cachedVisibleFrames !== null) return cachedVisibleFrames;
          const candidateFrames = page
            .frames()
            .filter((f) => f !== page.mainFrame() && !f.isDetached() && !this.isNoisyAdFrameUrl(f.url()))
            .slice(0, 5);
          if (candidateFrames.length === 0) {
            cachedVisibleFrames = [];
            return cachedVisibleFrames;
          }
          const rawVisibleFrames = await Promise.all(
            candidateFrames.map((frame) => {
              const probeFrame = async () => {
                try {
                  const fEl = await frame.frameElement();
                  const visBox = await fEl
                    .evaluate(
                      (el: Element, dims: { vw: number; vh: number }) => {
                        let cur: HTMLElement | null = el as HTMLElement;
                        while (cur) {
                          const cs = window.getComputedStyle(cur);
                          if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) <= 0) {
                            return null;
                          }
                          cur = cur.parentElement;
                        }
                        const r = el.getBoundingClientRect();
                        if (r.width < 110 || r.height < 75) return null;
                        if (r.x + r.width <= 4 || r.x >= dims.vw - 4 || r.y + r.height <= 4 || r.y >= dims.vh - 4) {
                          return null;
                        }
                        return { x: r.x, y: r.y, width: r.width, height: r.height };
                      },
                      { vw: vp.width, vh: vp.height }
                    )
                    .catch(() => null);
                  if (!visBox) return null;
                  return {
                    frame,
                    offX: Math.round(visBox.x),
                    offY: Math.round(visBox.y),
                    w: Math.round(visBox.width),
                    h: Math.round(visBox.height),
                    area: visBox.width * visBox.height,
                  };
                } catch {
                  return null;
                }
              };
              return Promise.race([
                probeFrame(),
                new Promise<null>((resolve) => setTimeout(() => resolve(null), 55)),
              ]);
            })
          );
          cachedVisibleFrames = rawVisibleFrames.filter((v): v is VisibleFrameBox => Boolean(v));
          cachedVisibleFrames.sort((a, b) => a.area - b.area);
          return cachedVisibleFrames;
        };

        // Case 1: Explicit (x, y) coordinates — check fast if point lands on an <iframe> before touching child frames
        if (typeof hintX === 'number' && typeof hintY === 'number') {
          let pointFrameEntry: VisibleFrameBox | null = null;
          const hitsIframeAtPoint = await page
            .evaluate(({ px, py }) => {
              let hit = document.elementFromPoint(px, py) as HTMLElement | null;
              for (let d = 0; d < 8 && hit && hit.shadowRoot; d++) {
                const next = hit.shadowRoot.elementFromPoint(px, py) as HTMLElement | null;
                if (!next || next === hit) break;
                hit = next;
              }
              return Boolean(hit && hit.tagName === 'IFRAME');
            }, { px: hintX, py: hintY })
            .catch(() => false);
          if (hitsIframeAtPoint) {
            const visibleFrames = await getVisibleFramesLazy();
            for (const vf of visibleFrames) {
              if (hintX >= vf.offX && hintX <= vf.offX + vf.w && hintY >= vf.offY && hintY <= vf.offY + vf.h) {
                pointFrameEntry = vf;
                break;
              }
            }
          }

          const targetFrame = pointFrameEntry ? pointFrameEntry.frame : page.mainFrame();
          const localX = pointFrameEntry ? Math.max(1, hintX - pointFrameEntry.offX) : hintX;
          const localY = pointFrameEntry ? Math.max(1, hintY - pointFrameEntry.offY) : hintY;

          const resolved = await targetFrame
            .evaluate(
              ({ lx, ly, scrollDir }: { lx: number; ly: number; scrollDir: string }) => {
                const cRoots: Array<Document | ShadowRoot> = [document];
                for (let ci = 0; ci < cRoots.length && ci < 40; ci++) {
                  const stale = cRoots[ci].querySelectorAll('[data-ai-scroll-target]');
                  for (let s = 0; s < stale.length; s++) stale[s].removeAttribute('data-ai-scroll-target');
                  const cAll = cRoots[ci].querySelectorAll('*');
                  for (let k = 0; k < cAll.length; k++) {
                    if ((cAll[k] as HTMLElement).shadowRoot) cRoots.push((cAll[k] as HTMLElement).shadowRoot!);
                  }
                }

                const docEl = document.scrollingElement || document.documentElement || document.body;
                let hit = document.elementFromPoint(lx, ly) as Element | null;
                for (let depth = 0; depth < 8 && hit && (hit as HTMLElement).shadowRoot; depth++) {
                  const inner = (hit as HTMLElement).shadowRoot!.elementFromPoint(lx, ly);
                  if (!inner || inner === hit) break;
                  hit = inner;
                }

                let chosen: HTMLElement | null = null;
                let blockedByContain = false;
                let cur: HTMLElement | null = hit as HTMLElement | null;
                while (cur) {
                  if (cur === docEl || cur === document.documentElement || cur === document.body) {
                    if (docEl && docEl.scrollHeight > docEl.clientHeight + 4) {
                      const docTop = docEl.scrollTop;
                      const docMax = docEl.scrollHeight - docEl.clientHeight;
                      const docCan = scrollDir === 'down' ? docTop < docMax - 2 : docTop > 2;
                      if (docCan && !blockedByContain) {
                        chosen = docEl as HTMLElement;
                      }
                    }
                    break;
                  }
                  const cs = window.getComputedStyle(cur);
                  const ov = (cs.overflowY || '').toLowerCase();
                  if ((ov === 'auto' || ov === 'scroll' || ov === 'overlay') && cur.scrollHeight > cur.clientHeight + 4) {
                    const max = cur.scrollHeight - cur.clientHeight;
                    const canMove = scrollDir === 'down' ? cur.scrollTop < max - 2 : cur.scrollTop > 2;
                    if (canMove) {
                      chosen = cur;
                      break;
                    }
                    const ob = (cs.overscrollBehaviorY || '').toLowerCase();
                    if (ob === 'contain' || ob === 'none') {
                      blockedByContain = true;
                      break;
                    }
                  }
                  if (cur.parentElement) {
                    cur = cur.parentElement;
                  } else {
                    const rn = cur.getRootNode ? (cur.getRootNode() as any) : null;
                    cur = rn && rn.host ? (rn.host as HTMLElement) : null;
                  }
                }

                // If chosen wasn't set and not blocked by overscroll-behavior contain, allow docEl fallback
                if (!chosen && !blockedByContain && docEl && docEl.scrollHeight > docEl.clientHeight + 4) {
                  const docMax = docEl.scrollHeight - docEl.clientHeight;
                  const docCan = scrollDir === 'down' ? docEl.scrollTop < docMax - 2 : docEl.scrollTop > 2;
                  if (docCan) chosen = docEl as HTMLElement;
                }

                if (chosen) {
                  chosen.setAttribute('data-ai-scroll-target', '1');
                }
                const label = chosen
                  ? (chosen.getAttribute('aria-label') || chosen.id || chosen.tagName.toLowerCase()).slice(0, 42)
                  : 'wheel';
                return {
                  foundTarget: Boolean(chosen),
                  isDocRoot: chosen === docEl,
                  beforeTop: chosen ? chosen.scrollTop : (docEl ? docEl.scrollTop : window.scrollY || 0),
                  docBeforeTop: docEl ? docEl.scrollTop : window.scrollY || 0,
                  label,
                };
              },
              { lx: localX, ly: localY, scrollDir: dir }
            )
            .catch(() => ({ foundTarget: false, isDocRoot: false, beforeTop: 0, docBeforeTop: 0, label: 'wheel' }));

          await page.mouse.move(hintX, hintY, { steps: 1 }).catch(() => {});
          await page.mouse.wheel(0, delta).catch(() => {});
          await page.waitForTimeout(25).catch(() => {});

          let check = await targetFrame
            .evaluate(
              ({ beforeTop, docBeforeTop }: { beforeTop: number; docBeforeTop: number }) => {
                let el: HTMLElement | null = document.querySelector('[data-ai-scroll-target="1"]') as HTMLElement | null;
                if (!el) {
                  const sRoots: Array<Document | ShadowRoot> = [document];
                  for (let ri = 0; ri < sRoots.length && ri < 40 && !el; ri++) {
                    el = sRoots[ri].querySelector('[data-ai-scroll-target="1"]') as HTMLElement | null;
                    if (el) break;
                    const sAll = sRoots[ri].querySelectorAll('*');
                    for (let k = 0; k < sAll.length; k++) {
                      if ((sAll[k] as HTMLElement).shadowRoot) sRoots.push((sAll[k] as HTMLElement).shadowRoot!);
                    }
                  }
                }
                const docEl = document.scrollingElement || document.documentElement || document.body;
                const nowTop = el ? el.scrollTop : (docEl ? docEl.scrollTop : window.scrollY || 0);
                const docNow = docEl ? docEl.scrollTop : window.scrollY || 0;
                const movedBy = Math.round(nowTop - beforeTop);
                const docMovedBy = Math.round(docNow - docBeforeTop);
                if (el && (Math.abs(movedBy) >= 2 || Math.abs(docMovedBy) >= 2)) {
                  el.removeAttribute('data-ai-scroll-target');
                }
                return {
                  hasEl: Boolean(el),
                  movedBy,
                  docMovedBy,
                };
              },
              { beforeTop: resolved.beforeTop, docBeforeTop: resolved.docBeforeTop }
            )
            .catch(() => ({ hasEl: false, movedBy: 0, docMovedBy: 0 }));

          if (Math.abs(check.movedBy) < 2 && Math.abs(check.docMovedBy) < 2) {
            // Brief settle wait for CSS scroll-behavior: smooth animations triggered by wheel
            await page.waitForTimeout(45).catch(() => {});
            check = await targetFrame
              .evaluate(
                ({ beforeTop, docBeforeTop, scrollDelta }: { beforeTop: number; docBeforeTop: number; scrollDelta: number }) => {
                  let el: HTMLElement | null = document.querySelector('[data-ai-scroll-target="1"]') as HTMLElement | null;
                  if (!el) {
                    const sRoots: Array<Document | ShadowRoot> = [document];
                    for (let ri = 0; ri < sRoots.length && ri < 40 && !el; ri++) {
                      el = sRoots[ri].querySelector('[data-ai-scroll-target="1"]') as HTMLElement | null;
                      if (el) break;
                      const sAll = sRoots[ri].querySelectorAll('*');
                      for (let k = 0; k < sAll.length; k++) {
                        if ((sAll[k] as HTMLElement).shadowRoot) sRoots.push((sAll[k] as HTMLElement).shadowRoot!);
                      }
                    }
                  }
                  const docEl = document.scrollingElement || document.documentElement || document.body;
                  const nowTop = el ? el.scrollTop : (docEl ? docEl.scrollTop : window.scrollY || 0);
                  const docNow = docEl ? docEl.scrollTop : window.scrollY || 0;
                  if (Math.abs(nowTop - beforeTop) >= 2 || Math.abs(docNow - docBeforeTop) >= 2) {
                    if (el) el.removeAttribute('data-ai-scroll-target');
                    return {
                      hasEl: Boolean(el),
                      movedBy: Math.round(nowTop - beforeTop),
                      docMovedBy: Math.round(docNow - docBeforeTop),
                    };
                  }
                  if (el) {
                    el.scrollBy({ top: scrollDelta, behavior: 'instant' as ScrollBehavior });
                    const afterInstant = el.scrollTop;
                    el.removeAttribute('data-ai-scroll-target');
                    return {
                      hasEl: true,
                      movedBy: Math.round(afterInstant - beforeTop),
                      docMovedBy: 0,
                    };
                  }
                  return { hasEl: false, movedBy: 0, docMovedBy: 0 };
                },
                { beforeTop: resolved.beforeTop, docBeforeTop: resolved.docBeforeTop, scrollDelta: delta }
              )
              .catch(() => ({ hasEl: false, movedBy: 0, docMovedBy: 0 }));
          }

          const effectiveDelta = Math.abs(check.movedBy) >= 2 ? check.movedBy : check.docMovedBy;
          scrollOutcome = {
            moved: Math.abs(effectiveDelta) >= 2,
            deltaY: effectiveDelta,
            targetType: pointFrameEntry ? 'iframe' : resolved.isDocRoot ? 'page' : resolved.foundTarget ? 'inner_pane' : 'wheel',
            targetLabel: resolved.label,
            x: hintX,
            y: hintY,
          };
        } else {
          // Case 2: No (x, y) specified — fast-path page scroll unless a modal is open or outer window cannot scroll
          const mainScan = await page
            .evaluate(
              ({ scrollDir, vw, vh }) => {
                const prevTarget = document.querySelector('[data-ai-scroll-target]');
                if (prevTarget) prevTarget.removeAttribute('data-ai-scroll-target');

                const docEl = document.scrollingElement || document.documentElement || document.body;
                const winMax = Math.max(0, (docEl ? docEl.scrollHeight : 0) - vh);
                const winTop = Math.round(window.scrollY || (docEl ? docEl.scrollTop : 0) || 0);
                const canWinScroll = scrollDir === 'down' ? winTop < winMax - 2 : winTop > 2;

                let hasVisibleModal = false;
                const modalCheck = document.querySelectorAll('dialog[open], [role="dialog"], [aria-modal="true"]');
                for (let m = 0; m < modalCheck.length; m++) {
                  const mel = modalCheck[m] as HTMLElement;
                  if (mel.closest('[aria-hidden="true"], [inert]')) continue;
                  const mcs = window.getComputedStyle(mel);
                  if (!mcs || mcs.display === 'none' || mcs.visibility === 'hidden' || Number(mcs.opacity) <= 0) continue;
                  const mr = mel.getBoundingClientRect();
                  if (mr.width >= 60 && mr.height >= 40 && mr.bottom > 0 && mr.top < vh && mr.right > 0 && mr.left < vw) {
                    hasVisibleModal = true;
                    break;
                  }
                }

                // Fast path: 90% of pages scroll window directly with zero full-DOM layout scan
                if (!hasVisibleModal && canWinScroll && winMax > 100 && docEl) {
                  return {
                    mode: 'page' as const,
                    x: Math.round(vw / 2),
                    y: Math.round(vh / 2),
                    beforeTop: winTop,
                    winMax,
                    canWinScroll,
                    label: 'Page',
                  };
                }

                let bestInner: HTMLElement | null = null;
                let bestScore = -1;
                let bestCenter = { x: Math.round(vw / 2), y: Math.round(vh / 2) };
                let bestBeforeTop = 0;
                let bestMaxRange = 0;
                let bestArea = 0;
                let bestInModal = false;
                let bestLabel = 'Scrollable pane';

                const CONTAINER_SEL = 'div, section, main, aside, nav, ul, ol, article, dialog, form, [style*="overflow"]';
                const roots: Array<Document | ShadowRoot> = [document];
                for (let rIdx = 0; rIdx < roots.length && rIdx < 20; rIdx++) {
                  const root = roots[rIdx];
                  const containers = root.querySelectorAll(CONTAINER_SEL);
                  for (let i = 0; i < containers.length; i++) {
                    const el = containers[i] as HTMLElement;
                    if (el.shadowRoot) roots.push(el.shadowRoot);
                    if (el === document.documentElement || el === document.body) continue;
                    if (el.clientHeight < 60 || el.scrollHeight <= el.clientHeight + 6) continue;
                    const cs = window.getComputedStyle(el);
                    const ov = (cs.overflowY || '').toLowerCase();
                    if (ov !== 'auto' && ov !== 'scroll' && ov !== 'overlay') continue;
                    if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) <= 0) continue;
                    if (el.closest && el.closest('[aria-hidden="true"], [inert]')) continue;

                    const range = el.scrollHeight - el.clientHeight;
                    const canMove = scrollDir === 'down' ? el.scrollTop < range - 2 : el.scrollTop > 2;
                    if (!canMove) continue;

                    const r = el.getBoundingClientRect();
                    if (r.width < 110 || r.height < 75) continue;
                    const visL = Math.max(0, r.left);
                    const visR = Math.min(vw, r.right);
                    const visT = Math.max(0, r.top);
                    const visB = Math.min(vh, r.bottom);
                    if (visR - visL < 90 || visB - visT < 60) continue;

                    const offsets = [
                      [0.5, 0.5],
                      [0.5, 0.3],
                      [0.5, 0.72],
                      [0.28, 0.5],
                      [0.72, 0.5],
                    ];
                    let cx = Math.max(1, Math.min(vw - 1, Math.round((visL + visR) / 2)));
                    let cy = Math.max(1, Math.min(vh - 1, Math.round((visT + visB) / 2)));
                    let clear = false;
                    for (let c = 0; c < offsets.length; c++) {
                      const tx = Math.max(1, Math.min(vw - 1, Math.round(visL + (visR - visL) * offsets[c][0])));
                      const ty = Math.max(1, Math.min(vh - 1, Math.round(visT + (visB - visT) * offsets[c][1])));
                      const hit = document.elementFromPoint(tx, ty);
                      if (hit && (hit === el || el.contains(hit) || (root instanceof ShadowRoot && root.host && (hit === root.host || root.host.contains(hit))))) {
                        cx = tx;
                        cy = ty;
                        clear = true;
                        break;
                      }
                    }
                    if (!clear) {
                      const hit = document.elementFromPoint(cx, cy);
                      if (hit && !el.contains(hit) && hit !== el) continue;
                    }

                    const modalHost = el.closest ? (el.closest('dialog[open], [role="dialog"], [aria-modal="true"]') as HTMLElement | null) : null;
                    let inModal = false;
                    if (modalHost) {
                      const mhr = modalHost.getBoundingClientRect();
                      const mVisArea = Math.max(0, Math.min(vw, mhr.right) - Math.max(0, mhr.left)) * Math.max(0, Math.min(vh, mhr.bottom) - Math.max(0, mhr.top));
                      const cHit = document.elementFromPoint(Math.round(vw / 2), Math.round(vh / 2));
                      inModal = mVisArea >= vw * vh * 0.55 || Boolean(cHit && (cHit === modalHost || modalHost.contains(cHit)));
                    }
                    const area = (visR - visL) * (visB - visT);
                    const score = (inModal ? 10_000_000 : 0) + area;
                    if (score > bestScore) {
                      bestScore = score;
                      bestInner = el;
                      bestCenter = { x: cx, y: cy };
                      bestBeforeTop = el.scrollTop;
                      bestMaxRange = range;
                      bestArea = area;
                      bestInModal = inModal;
                      bestLabel = (el.getAttribute('aria-label') || el.id || (inModal ? 'Modal pane' : 'Inner pane')).slice(0, 42);
                    }
                  }
                }

                // Prefer inner pane ONLY if inside a blocking modal, OR outer window cannot scroll, OR outer scroll is tiny and inner pane covers main viewport (>=35%)
                const preferInner =
                  Boolean(bestInner) &&
                  (bestInModal ||
                    !canWinScroll ||
                    (winMax <= 100 && bestArea >= vw * vh * 0.35 && bestMaxRange > Math.max(120, winMax * 1.5)));

                if (preferInner && bestInner) {
                  bestInner.setAttribute('data-ai-scroll-target', '1');
                  return {
                    mode: 'inner' as const,
                    x: bestCenter.x,
                    y: bestCenter.y,
                    beforeTop: bestBeforeTop,
                    winMax,
                    canWinScroll,
                    label: bestLabel,
                  };
                }

                if (canWinScroll && docEl) {
                  return {
                    mode: 'page' as const,
                    x: Math.round(vw / 2),
                    y: Math.round(vh / 2),
                    beforeTop: winTop,
                    winMax,
                    canWinScroll,
                    label: 'Page',
                  };
                }

                return {
                  mode: 'none' as const,
                  x: Math.round(vw / 2),
                  y: Math.round(vh / 2),
                  beforeTop: winTop,
                  winMax,
                  canWinScroll,
                  label: 'none',
                };
              },
              { scrollDir: dir, vw: vp.width, vh: vp.height }
            )
            .catch(() => ({
              mode: 'none' as const,
              x: 640,
              y: 400,
              beforeTop: 0,
              winMax: 0,
              canWinScroll: false,
              label: 'none',
            }));

          if (mainScan.mode === 'inner' || mainScan.mode === 'page') {
            await page.mouse.move(mainScan.x, mainScan.y, { steps: 1 }).catch(() => {});
            await page.mouse.wheel(0, delta).catch(() => {});
            await page.waitForTimeout(18).catch(() => {});

            let movedBy = await page
              .evaluate(
                ({ mode, beforeTop, scrollDelta }) => {
                  if (mode === 'inner') {
                    let el: HTMLElement | null = document.querySelector('[data-ai-scroll-target="1"]') as HTMLElement | null;
                    if (!el) {
                      const sRoots: Array<Document | ShadowRoot> = [document];
                      for (let ri = 0; ri < sRoots.length && ri < 20 && !el; ri++) {
                        el = sRoots[ri].querySelector('[data-ai-scroll-target="1"]') as HTMLElement | null;
                        if (el) break;
                        const sAll = sRoots[ri].querySelectorAll('*');
                        for (let k = 0; k < sAll.length; k++) {
                          if ((sAll[k] as HTMLElement).shadowRoot) sRoots.push((sAll[k] as HTMLElement).shadowRoot!);
                        }
                      }
                    }
                    if (!el) return 0;
                    let diff = Math.round(el.scrollTop - beforeTop);
                    if (Math.abs(diff) < 2) {
                      el.scrollBy({ top: scrollDelta, behavior: 'instant' as ScrollBehavior });
                      diff = Math.round(el.scrollTop - beforeTop);
                    }
                    el.removeAttribute('data-ai-scroll-target');
                    return diff;
                  }
                  const docEl = document.scrollingElement || document.documentElement || document.body;
                  let winNow = Math.round(window.scrollY || (docEl ? docEl.scrollTop : 0) || 0);
                  if (Math.abs(winNow - beforeTop) < 2) {
                    window.scrollBy({ top: scrollDelta, behavior: 'instant' as ScrollBehavior });
                    winNow = Math.round(window.scrollY || (docEl ? docEl.scrollTop : 0) || 0);
                  }
                  return winNow - beforeTop;
                },
                { mode: mainScan.mode, beforeTop: mainScan.beforeTop, scrollDelta: delta }
              )
              .catch(() => 0);

            scrollOutcome = {
              moved: Math.abs(movedBy) >= 2,
              deltaY: movedBy,
              targetType: mainScan.mode === 'inner' ? 'inner_pane' : 'page',
              targetLabel: mainScan.label,
              x: mainScan.x,
              y: mainScan.y,
            };
          }

          // Fallback to visible child iframes only if main frame didn't move anything
          if (!scrollOutcome.moved) {
            const visibleFrames = await getVisibleFramesLazy();
            for (const vf of visibleFrames) {
              const frameScan = await vf.frame
                .evaluate(
                  ({ scrollDir }: { scrollDir: string }) => {
                    const stale = document.querySelectorAll('[data-ai-scroll-target]');
                    for (let s = 0; s < stale.length; s++) stale[s].removeAttribute('data-ai-scroll-target');
                    const docEl = document.scrollingElement || document.documentElement || document.body;
                    if (docEl && docEl.scrollHeight > docEl.clientHeight + 6) {
                      const canDoc =
                        scrollDir === 'down' ? docEl.scrollTop < docEl.scrollHeight - docEl.clientHeight - 2 : docEl.scrollTop > 2;
                      if (canDoc) {
                        docEl.setAttribute('data-ai-scroll-target', '1');
                        return { found: true, beforeTop: docEl.scrollTop, label: (document.title || 'Iframe pane').slice(0, 42) };
                      }
                    }
                    const all = document.querySelectorAll('div, section, main, aside, nav, ul, ol, article');
                    for (let i = 0; i < all.length; i++) {
                      const el = all[i] as HTMLElement;
                      if (el.clientHeight < 60 || el.scrollHeight <= el.clientHeight + 6) continue;
                      const cs = window.getComputedStyle(el);
                      const ov = (cs.overflowY || '').toLowerCase();
                      if (ov !== 'auto' && ov !== 'scroll' && ov !== 'overlay') continue;
                      const canMove =
                        scrollDir === 'down' ? el.scrollTop < el.scrollHeight - el.clientHeight - 2 : el.scrollTop > 2;
                      if (!canMove) continue;
                      el.setAttribute('data-ai-scroll-target', '1');
                      return { found: true, beforeTop: el.scrollTop, label: (el.getAttribute('aria-label') || el.id || 'Iframe pane').slice(0, 42) };
                    }
                    return { found: false, beforeTop: 0, label: 'none' };
                  },
                  { scrollDir: dir }
                )
                .catch(() => ({ found: false, beforeTop: 0, label: 'none' }));

              if (frameScan.found) {
                const fx = Math.max(1, Math.min(vp.width - 1, Math.round(vf.offX + vf.w / 2)));
                const fy = Math.max(1, Math.min(vp.height - 1, Math.round(vf.offY + vf.h / 2)));
                await page.mouse.move(fx, fy, { steps: 1 }).catch(() => {});
                await page.mouse.wheel(0, delta).catch(() => {});
                await page.waitForTimeout(25).catch(() => {});
                const fMovedBy = await vf.frame
                  .evaluate(
                    ({ beforeTop, scrollDelta }: { beforeTop: number; scrollDelta: number }) => {
                      const el = document.querySelector('[data-ai-scroll-target="1"]') as HTMLElement | null;
                      if (!el) return 0;
                      let diff = Math.round(el.scrollTop - beforeTop);
                      if (Math.abs(diff) < 2) {
                        el.scrollBy({ top: scrollDelta, behavior: 'instant' as ScrollBehavior });
                        diff = Math.round(el.scrollTop - beforeTop);
                      }
                      el.removeAttribute('data-ai-scroll-target');
                      return diff;
                    },
                    { beforeTop: frameScan.beforeTop, scrollDelta: delta }
                  )
                  .catch(() => 0);
                if (Math.abs(fMovedBy) >= 2) {
                  scrollOutcome = {
                    moved: true,
                    deltaY: fMovedBy,
                    targetType: 'iframe',
                    targetLabel: frameScan.label,
                    x: fx,
                    y: fy,
                  };
                  break;
                }
              }
            }
          }
        }

        if (!scrollOutcome.moved) {
          scrollOutcome.error = `Scroll ${dir} moved 0px (no scrollable container at ${hintX ?? 'auto'},${hintY ?? 'auto'} had room to scroll ${dir}).`;
        }
      } catch (e: any) {
        console.warn('Scroll error:', e);
        scrollOutcome = {
          moved: false,
          deltaY: 0,
          targetType: 'none',
          error: e?.message || 'Scroll failed',
        };
      }

      const freshState = await this._getStateUnsafe({ skipScreenshot: options?.skipScreenshot });
      freshState.lastScrollResult = scrollOutcome;
      return freshState;
    });
  }

  public selectOption(
    target: string,
    optionValue: string,
    options?: { skipScreenshot?: boolean }
  ): Promise<{ success: boolean; message: string; state: RealBrowserState }> {
    return this.enqueueBrowserOp(async () => {
      await this.init();
      const page = await this.getActivePage();
      const stateOpts = { skipScreenshot: options?.skipScreenshot };
      const selector = String(target || '').trim();
      const optQuery = String(optionValue ?? '').trim();

      try {
        if (!selector || !optQuery) {
          const state = await this._getStateUnsafe(stateOpts);
          return { success: false, message: 'select_option requires both target (el-X) and value.', state };
        }

        const axId = this.normalizeTargetId(selector);
        const axEntry = this.axTargetMap.get(axId);
        if (/^el-\d+$/i.test(axId) && !axEntry) {
          const state = await this._getStateUnsafe(stateOpts);
          return { success: false, message: `Target ${selector} not found in current viewport elements`, state };
        }

        const preUrl = page.url();
        const initialPagesCount = (this.context?.pages() || []).length;
        const preDomSig = await this.readQuickDomSig(page, axEntry?.frame);

        let result: {
          foundSelect: boolean;
          tagFound?: string;
          roleFound?: string;
          matched?: boolean;
          selectedLabel?: string;
          selectedValue?: string;
          availableOptions?: string;
        } = { foundSelect: false };

        if (axEntry?.frame && axEntry.refKey) {
          result = await axEntry.frame
            .evaluate(
              ({ rKey, val }: { rKey: string; val: string }) => {
                const el = (window as any).__aiRefs?.get(rKey) as HTMLElement | undefined;
                if (!el || !el.isConnected) return { foundSelect: false };
                const doc = el.ownerDocument || document;
                let sel: HTMLSelectElement | null = null;
                if (el.tagName === 'SELECT') sel = el as HTMLSelectElement;
                else if (el.tagName === 'LABEL') {
                  const lbl = el as HTMLLabelElement;
                  const ctrl = lbl.control || (lbl.htmlFor ? doc.getElementById(lbl.htmlFor) : null);
                  if (ctrl && ctrl.tagName === 'SELECT') sel = ctrl as HTMLSelectElement;
                }
                if (!sel) {
                  const inner = (el.shadowRoot || el).querySelector('select') as HTMLSelectElement | null;
                  if (inner) sel = inner;
                }
                if (!sel && el.parentElement) {
                  const siblings = el.parentElement.querySelectorAll('select');
                  if (siblings.length === 1) sel = siblings[0] as HTMLSelectElement;
                }
                if (!sel) {
                  return {
                    foundSelect: false,
                    tagFound: el.tagName.toLowerCase(),
                    roleFound: el.getAttribute('role') || '',
                  };
                }

                const q = String(val || '').trim().toLowerCase();
                const opts = Array.from(sel.options).filter((o) => !o.disabled);
                const opt =
                  opts.find((o) => o.value.trim().toLowerCase() === q || o.text.trim().toLowerCase() === q) ||
                  opts.find((o) => o.text.trim().toLowerCase().startsWith(q) || o.value.trim().toLowerCase().startsWith(q)) ||
                  opts.find((o) => o.text.toLowerCase().includes(q) || o.value.toLowerCase().includes(q));
                if (!opt) {
                  const avail = opts
                    .slice(0, 15)
                    .map((o) => `"${o.text.trim() || o.value}"`)
                    .join(', ');
                  return { foundSelect: true, matched: false, availableOptions: avail };
                }

                const desc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
                if (desc && typeof desc.set === 'function') {
                  desc.set.call(sel, opt.value);
                } else {
                  sel.value = opt.value;
                }
                opt.selected = true;
                sel.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
                sel.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
                return {
                  foundSelect: true,
                  matched: true,
                  selectedLabel: opt.text.trim() || opt.value,
                  selectedValue: opt.value,
                };
              },
              { rKey: axEntry.refKey, val: optQuery }
            )
            .catch(() => ({ foundSelect: false }));
        } else if (axEntry?.backendDOMNodeId) {
          const { cdp, objectId } = await this.resolveCdpTarget(page, axEntry.backendDOMNodeId);
          if (objectId) {
            const evalRes = await cdp
              .send('Runtime.callFunctionOn', {
                objectId,
                arguments: [{ value: optQuery }],
                functionDeclaration: `function(val) {
                  const el = this.nodeType === 3 ? this.parentElement : this;
                  if (!el) return { foundSelect: false };
                  const doc = el.ownerDocument || document;
                  let sel = el.tagName === 'SELECT' ? el : null;
                  if (!sel && el.tagName === 'LABEL') {
                    const ctrl = el.control || (el.getAttribute('for') ? doc.getElementById(el.getAttribute('for')) : null);
                    if (ctrl && ctrl.tagName === 'SELECT') sel = ctrl;
                  }
                  if (!sel) {
                    const inner = (el.shadowRoot || el).querySelector('select');
                    if (inner) sel = inner;
                  }
                  if (!sel && el.parentElement) {
                    const siblings = el.parentElement.querySelectorAll('select');
                    if (siblings.length === 1) sel = siblings[0];
                  }
                  if (!sel) {
                    return { foundSelect: false, tagFound: String(el.tagName || '').toLowerCase(), roleFound: el.getAttribute('role') || '' };
                  }
                  const q = String(val || '').trim().toLowerCase();
                  const opts = Array.from(sel.options).filter((o) => !o.disabled);
                  const opt =
                    opts.find((o) => o.value.trim().toLowerCase() === q || o.text.trim().toLowerCase() === q) ||
                    opts.find((o) => o.text.trim().toLowerCase().startsWith(q) || o.value.trim().toLowerCase().startsWith(q)) ||
                    opts.find((o) => o.text.toLowerCase().includes(q) || o.value.toLowerCase().includes(q));
                  if (!opt) {
                    const avail = opts.slice(0, 15).map((o) => '"' + (o.text.trim() || o.value) + '"').join(', ');
                    return { foundSelect: true, matched: false, availableOptions: avail };
                  }
                  const desc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
                  if (desc && typeof desc.set === 'function') desc.set.call(sel, opt.value);
                  else sel.value = opt.value;
                  opt.selected = true;
                  sel.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
                  sel.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
                  return { foundSelect: true, matched: true, selectedLabel: opt.text.trim() || opt.value, selectedValue: opt.value };
                }`,
                returnByValue: true,
              })
              .catch(() => null);
            if (evalRes?.result?.value) {
              result = evalRes.result.value;
            }
          }
        } else {
          const el = await page.$(selector);
          if (el) {
            const matchedVals = await el.selectOption([{ label: optQuery }, { value: optQuery }]).catch(() => [] as string[]);
            if (Array.isArray(matchedVals) && matchedVals.length > 0) {
              result = { foundSelect: true, matched: true, selectedLabel: optQuery, selectedValue: matchedVals[0] };
            }
          }
        }

        if (!result.foundSelect) {
          const state = await this._getStateUnsafe(stateOpts);
          const widgetHint = result.tagFound
            ? `Target ${selector} is a <${result.tagFound}>${result.roleFound ? ` (role="${result.roleFound}")` : ''}, not a native <select>. Use click(${selector}) to open custom dropdowns.`
            : `Native <select> not found for ${selector}.`;
          return { success: false, message: widgetHint, state };
        }

        if (!result.matched) {
          const state = await this._getStateUnsafe(stateOpts);
          return {
            success: false,
            message: `Option "${optQuery}" not found in ${selector}${result.availableOptions ? ` (available: ${result.availableOptions})` : ''}`,
            state,
          };
        }

        await this.waitFastSettle(page, preUrl, initialPagesCount, preDomSig, 180, axEntry?.frame);
        const state = await this._getStateUnsafe(stateOpts);
        return {
          success: true,
          message: `Selected "${result.selectedLabel || optQuery}" in ${selector}`,
          state,
        };
      } catch (err: any) {
        const state = await this._getStateUnsafe(stateOpts);
        return { success: false, message: `select_option error: ${err.message}`, state };
      }
    });
  }

  public scrollToText(
    query: string,
    options?: { skipScreenshot?: boolean }
  ): Promise<{ success: boolean; moved?: boolean; message: string; state: RealBrowserState }> {
    return this.enqueueBrowserOp(async () => {
      await this.init();
      const page = await this.getActivePage();
      const stateOpts = { skipScreenshot: options?.skipScreenshot };
      const cleanQuery = String(query || '').replace(/\s+/g, ' ').trim();

      try {
        if (!cleanQuery) {
          const state = await this._getStateUnsafe(stateOpts);
          return { success: false, moved: false, message: 'scroll_to_text requires a non-empty text query.', state };
        }

        const frames = [
          page.mainFrame(),
          ...page
            .frames()
            .filter((f) => f !== page.mainFrame() && !f.isDetached() && !this.isNoisyAdFrameUrl(f.url()))
            .slice(0, 5),
        ];
        let scrolledMatch: { matchedText: string; tag: string; inViewBefore: boolean; movedPx: number } | null = null;

        for (const frame of frames) {
          const evalPromise = frame
            .evaluate((qRaw: string) => {
              const q = qRaw.toLowerCase();
              const vh = window.innerHeight || 800;
              const vw = window.innerWidth || 1280;
              const roots: Array<Document | ShadowRoot> = document.body ? [document] : [];
              let bestEl: HTMLElement | null = null;
              let bestScore = -1;
              let bestText = '';
              let bestInView = false;

              for (let rIdx = 0; rIdx < roots.length; rIdx++) {
                const root = roots[rIdx];
                const all = root.querySelectorAll('*');
                for (let i = 0; i < all.length; i++) {
                  const el = all[i] as HTMLElement;
                  if (el.shadowRoot) roots.push(el.shadowRoot);
                  const tag = el.tagName ? el.tagName.toLowerCase() : '';
                  if (tag === 'html' || tag === 'body' || tag === 'head' || tag === 'script' || tag === 'style' || tag === 'noscript' || tag === 'svg' || tag === 'path') {
                    continue;
                  }

                  let directText = '';
                  for (let c = 0; c < el.childNodes.length; c++) {
                    if (el.childNodes[c].nodeType === 3) {
                      directText += el.childNodes[c].textContent || '';
                    }
                  }
                  const attrText =
                    el.getAttribute('aria-label') ||
                    el.getAttribute('placeholder') ||
                    el.getAttribute('title') ||
                    '';
                  const leafFallback = el.children.length === 0 ? el.textContent || '' : '';
                  const rawCandidate = directText.trim() ? directText : attrText || leafFallback;
                  if (!rawCandidate) continue;
                  const candidateRaw = rawCandidate.replace(/\s+/g, ' ').trim();
                  if (!candidateRaw || candidateRaw.length > 320) continue;

                  const norm = candidateRaw.toLowerCase();
                  if (!norm.includes(q)) continue;

                  if (el.closest('[aria-hidden="true"], [inert]')) continue;
                  const cs = window.getComputedStyle(el);
                  if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) <= 0) continue;

                  const rect = el.getBoundingClientRect();
                  if (rect.width < 2 || rect.height < 2) continue;
                  if (rect.width > vw * 1.5 && rect.height > vh * 1.5) continue;

                  let score = 0;
                  if (norm === q) score += 100;
                  else if (norm.startsWith(q) || norm.includes(' ' + q + ' ') || norm.includes(' ' + q)) score += 65;
                  else score += 35;

                  if (/^h[1-6]$/.test(tag) || el.getAttribute('role') === 'heading') score += 45;
                  else if (tag === 'button' || tag === 'a' || tag === 'label' || tag === 'summary' || tag === 'input') score += 20;

                  const inView = rect.bottom > 10 && rect.top < vh - 10 && rect.right > 0 && rect.left < vw;
                  // Prefer matches that are off-screen below/above so scrolling actually advances the view when e.g. a top nav link shares the label
                  if (!inView) score += 35;
                  if (inView && el.closest('nav, header')) score -= 25;

                  score += Math.max(0, 20 - Math.round((norm.length - q.length) / 5));

                  if (score > bestScore) {
                    bestScore = score;
                    bestEl = el;
                    bestText = candidateRaw.slice(0, 80);
                    bestInView = inView;
                  }
                }
              }

              if (!bestEl) return null;
              const beforeRect = bestEl.getBoundingClientRect();
              const beforeWinY = Math.round(window.scrollY || document.documentElement?.scrollTop || 0);
              bestEl.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'nearest' });
              const afterRect = bestEl.getBoundingClientRect();
              const afterWinY = Math.round(window.scrollY || document.documentElement?.scrollTop || 0);
              const movedPx = Math.max(Math.abs(afterWinY - beforeWinY), Math.round(Math.abs(afterRect.top - beforeRect.top)));
              return { matchedText: bestText, tag: bestEl.tagName.toLowerCase(), inViewBefore: bestInView, movedPx };
            }, cleanQuery)
            .catch(() => null);

          const res =
            frame === page.mainFrame()
              ? await evalPromise
              : await Promise.race([evalPromise, new Promise<null>((resolve) => setTimeout(() => resolve(null), 90))]);

          if (res) {
            scrolledMatch = res;
            break;
          }
        }

        if (!scrolledMatch) {
          const state = await this._getStateUnsafe(stateOpts);
          return { success: false, moved: false, message: `Text "${cleanQuery}" was not found on the current page.`, state };
        }

        await page.waitForTimeout(30).catch(() => {});
        const state = await this._getStateUnsafe(stateOpts);
        const actuallyMoved = scrolledMatch.movedPx >= 15 || !scrolledMatch.inViewBefore;
        if (!actuallyMoved) {
          return {
            success: false,
            moved: false,
            message: `Text "${scrolledMatch.matchedText}" is already centered in the current viewport (moved 0px). Use scroll("down") to view more results below.`,
            state,
          };
        }
        return {
          success: true,
          moved: true,
          message: `Scrolled to "${scrolledMatch.matchedText}" (<${scrolledMatch.tag}>, moved ${scrolledMatch.movedPx}px)`,
          state,
        };
      } catch (err: any) {
        const state = await this._getStateUnsafe(stateOpts);
        return { success: false, moved: false, message: `scroll_to_text error: ${err.message}`, state };
      }
    });
  }

  public smartWait(
    options?: { skipScreenshot?: boolean }
  ): Promise<{ success: boolean; changed: boolean; message: string; state: RealBrowserState }> {
    return this.enqueueBrowserOp(async () => {
      await this.init();
      const page = await this.getActivePage();
      const stateOpts = { skipScreenshot: options?.skipScreenshot };

      const MAX_WAIT_MS = 2400;
      const IDLE_DEAD_MS = 560;
      const SETTLE_QUIET_MS = 110;
      const POLL_MS = 80;

      const startAt = Date.now();
      let changed = false;
      let reason = 'Page remained static while waiting';

      try {
        const preUrl = page.url();
        const initialPagesCount = (this.context?.pages() || []).length;
        const preDomSig = await this.readQuickDomSig(page);

        while (Date.now() - startAt < MAX_WAIT_MS) {
          await new Promise((r) => setTimeout(r, POLL_MS));
          if (page.isClosed()) break;

          const pagesNow = (this.context?.pages() || []).length;
          if (pagesNow > initialPagesCount || page.url() !== preUrl) {
            await this.waitForDomReady(page, 450).catch(() => {});
            changed = true;
            reason = `Page updated (URL/tab transition after ${Date.now() - startAt}ms)`;
            break;
          }

          const sigNow = await this.readQuickDomSig(page);
          if (sigNow && sigNow !== preDomSig) {
            // Brief quiet window to let burst renders settle before capturing AXT
            await new Promise((r) => setTimeout(r, SETTLE_QUIET_MS));
            changed = true;
            reason = `DOM content updated after ${Date.now() - startAt}ms`;
            break;
          }

          const elapsed = Date.now() - startAt;
          if (elapsed >= IDLE_DEAD_MS) {
            const now = Date.now();
            const reqMap = this.pageInFlightRequests.get(page);
            let recentInFlight = 0;
            if (reqMap) {
              for (const [req, ts] of reqMap.entries()) {
                if (now - ts > 6000) reqMap.delete(req);
                else recentInFlight++;
              }
            }

            const pageBusy = await page
              .evaluate(() => {
                if (document.readyState !== 'complete') return true;
                const busy = document.querySelector('[aria-busy="true"], [role="progressbar"]');
                if (!busy) return false;
                const r = (busy as HTMLElement).getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              })
              .catch(() => false);

            if (!pageBusy && recentInFlight === 0) {
              changed = false;
              reason = `Page idle for ${elapsed}ms with no active network requests or DOM changes`;
              break;
            }
          }
        }

        if (!changed && !page.isClosed()) {
          const finalSig = await this.readQuickDomSig(page);
          if (page.url() !== preUrl || (finalSig && finalSig !== preDomSig)) {
            changed = true;
            reason = `Page updated near end of wait (${Date.now() - startAt}ms)`;
          } else {
            reason = `Waited ${Date.now() - startAt}ms up to server cap; page remained unchanged`;
          }
        }
      } catch (err: any) {
        reason = `Wait interrupted: ${err?.message || err}`;
      }

      const state = await this._getStateUnsafe(stateOpts);
      return { success: true, changed, message: reason, state };
    });
  }

  public getProxyConfig(): ProxyTunnelConfig {
    return { ...this.proxyConfig };
  }

  public setProxyConfig(config: ProxyTunnelConfig): Promise<{ success: boolean; ipInfo?: any; error?: string }> {
    return this.enqueueBrowserOp(async () => {
      this.proxyConfig = {
        enabled: Boolean(config.enabled),
        server: (config.server || '').trim(),
        username: (config.username || '').trim(),
        password: (config.password || '').trim(),
      };

      let previousUrl = '';
      try {
        const current = this.pages.get(this.activePageId);
        if (current && !current.isClosed()) {
          previousUrl = current.url();
        }
      } catch {}

      const recreateContext = async (targetUrl: string) => {
        if (this.context) {
          try {
            await this.context.close();
          } catch (_) {}
          this.context = null;
          this.pages.clear();
          this.activePageId = 'tab-1';
          this.tabCounter = 0;
        }
        await this.init();
        if (targetUrl && targetUrl.startsWith('http') && !targetUrl.includes('www.google.com')) {
          const active = await this.getActivePage().catch(() => null);
          if (active) {
            await active.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});
          }
        }
      };

      if (this.context) {
        await recreateContext(previousUrl);
      } else {
        await this.init();
      }

      try {
        const ipInfo = await this.checkEgressIp();
        const detectedTz = typeof ipInfo?.timezone === 'string' ? ipInfo.timezone.trim() : '';
        if (detectedTz) {
          const cacheKey = this.proxyConfig.enabled && this.proxyConfig.server
            ? this.proxyConfig.server
            : 'direct';
          this.resolvedTimezoneCache.set(cacheKey, detectedTz);
          if (detectedTz !== this.activeTimezoneId) {
            console.log(`[Patchright Engine] Syncing browser timezone to egress IP: ${this.activeTimezoneId} -> ${detectedTz}`);
            await recreateContext(previousUrl);
          }
        }
        return { success: true, ipInfo };
      } catch (err: any) {
        return { success: true, error: err.message };
      }
    });
  }

  public async checkEgressIp(): Promise<any> {
    await this.init();
    const testPage = await this.context!.newPage();
    try {
      await testPage.goto('http://ip-api.com/json', { timeout: 10000, waitUntil: 'domcontentloaded' });
      const bodyText = await testPage.innerText('body');
      const data = JSON.parse(bodyText);
      await testPage.close();
      return data;
    } catch (err: any) {
      try {
        await testPage.close();
      } catch (_) {}
      throw err;
    }
  }

  public resetSession(): Promise<RealBrowserState> {
    return this.enqueueBrowserOp(async () => {
      while (this.isInitializing) {
        await new Promise((r) => setTimeout(r, 150));
      }

      this.invalidateStateCache();
      if (this.context) {
        try {
          await this.context.close();
        } catch (_) {}
        this.context = null;
      }

      this.pages.clear();
      this.axTargetMap.clear();
      this.linkMap.clear();
      this.activePageId = 'tab-1';
      this.tabCounter = 0;

      try {
        if (fs.existsSync(this.userDataDir)) {
          for (const entry of fs.readdirSync(this.userDataDir)) {
            fs.rmSync(path.join(this.userDataDir, entry), { recursive: true, force: true });
          }
        }
        console.log(`[Patchright Engine] Cleared persistent profile data at ${this.userDataDir}. Starting brand-new session.`);
      } catch (err: any) {
        console.warn('[Patchright Engine] Failed clearing persistent profile directory:', err?.message || err);
      }

      this.screencastPage = null;
      this.screencastCdp = null;
      this.lastScreencastBuffer = null;

      await this.init();
      void this.syncScreencastTarget();
      this.scheduleBroadcastMeta();
      return this._getStateUnsafe();
    });
  }
}

export const chromiumManager = new ChromiumManager();
