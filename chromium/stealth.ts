import type { Page } from 'patchright';
import { AsyncLocalStorage } from 'async_hooks';

export interface StealthProfile {
  majorVersion: string;
  fullVersion: string;
  notABrandVersion: string;
  userAgent: string;
  navigatorPlatform: string;
  chPlatform: string;
  chPlatformVersion: string;
  webglVendor: string;
  webglRenderer: string;
}

let patchrightGuardInstalled = false;
const frameContextRetryAls = new AsyncLocalStorage<{ frame: any; world: string; attempt: number }>();

export function installPatchrightFrameContextGuard(page: Page): void {
  if (patchrightGuardInstalled) return;
  try {
    const mainFrameApi: any = page.mainFrame();
    const implFrame: any = mainFrameApi?._connection?.toImpl?.(mainFrameApi);
    const frameProto = implFrame ? Object.getPrototypeOf(implFrame) : null;
    if (!frameProto || typeof frameProto._context !== 'function') return;
    if ((frameProto._context as any).__antiLoopGuarded) {
      patchrightGuardInstalled = true;
      return;
    }

    const origContext: (this: any, world: string) => Promise<any> = frameProto._context;
    const als = frameContextRetryAls;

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
    patchrightGuardInstalled = true;
    console.log('[Patchright Engine] Installed Frame._context anti-recursion guard.');
  } catch (err: any) {
    console.warn('[Patchright Engine] Could not install Frame._context guard:', err?.message || err);
  }
}

export function getStealthProfile(): StealthProfile {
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

export function buildStealthInitScript(): string {
  const profile = getStealthProfile();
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

export async function applyStealthCdpToSession(cdp: any): Promise<void> {
  const profile = getStealthProfile();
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
