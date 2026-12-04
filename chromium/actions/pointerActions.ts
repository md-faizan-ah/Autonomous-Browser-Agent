import type { ChromiumRuntime, RealBrowserState } from '../types.ts';
import { isNoisyAdFrameUrl, normalizeTargetId } from '../runtimeUtils.ts';
import {
  captureClipPng,
  hasRecentDocNavigation,
  readQuickDomSig,
  resolveAxEntryBox,
  resolveCdpTarget,
  verifyTargetAtPoint,
  waitFastSettle,
  waitForDomReady,
} from '../cdpHelpers.ts';
import { computePngPixelDiff } from '../../pngPixelTools.ts';

export async function clickUnsafe(
  runtime: ChromiumRuntime,
  target: string,
  options?: { skipScreenshot?: boolean }
): Promise<{ success: boolean; message: string; state: RealBrowserState }> {
  await runtime.init();
  const page = await runtime.getActivePage();
  const stateOpts = { skipScreenshot: options?.skipScreenshot };

  try {
    const selector = target.trim();

    // Check if reference points to a mapped link
    if (selector.startsWith('#L') || selector.startsWith('L') || (selector.startsWith('[') && selector.includes('L'))) {
      const cleanRef = selector.replace(/^[#\[]/, '').replace(/[\]]$/, '');
      const realUrl = runtime.linkMap.get(cleanRef) || runtime.linkMap.get(`#${cleanRef}`) || runtime.linkMap.get(`L${cleanRef}`);
      if (realUrl) {
        await runtime.fastGotoAndReady(page, realUrl, 12000, 650).catch(() => {});
        const state = await runtime.getStateUnsafe(stateOpts);
        return { success: true, message: `Navigated to ${realUrl}`, state };
      }
    }

    const initialPagesCount = runtime.context?.pages().length || 1;
    const preUrl = page.url();
    const axId = normalizeTargetId(selector);
    const axEntry = runtime.axTargetMap.get(axId);
    const preDomSig = await readQuickDomSig(page, axEntry?.frame);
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
            const check = await verifyTargetAtPoint(page, axEntry.fallbackPoint.x, axEntry.fallbackPoint.y, axEntry.name);
            if (!check.ok) {
              const state = await runtime.getStateUnsafe(stateOpts);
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
          changed = await waitFastSettle(runtime, page, preUrl, initialPagesCount, preDomSig, 240, undefined, true);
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
              if (page.url() === preUrl && !hasRecentDocNavigation(runtime.pageInFlightRequests, page, 1200)) {
                const postMoveSig = await readQuickDomSig(page, axEntry.frame, true);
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
            changed = await waitFastSettle(runtime, page, preUrl, initialPagesCount, clickSettleSig, 260, axEntry.frame, true);
            if (!changed && !hasRecentDocNavigation(runtime.pageInFlightRequests, page, 1500)) {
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
              !hasRecentDocNavigation(runtime.pageInFlightRequests, page, 1500)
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
              changed = await waitFastSettle(runtime, page, preUrl, initialPagesCount, clickSettleSig, 120, axEntry.frame, true);
            }
          }
        }
      } else if (axEntry.backendDOMNodeId) {
        const { cdp, box, objectId } = await resolveCdpTarget(runtime, page, axEntry.backendDOMNodeId);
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
          changed = await waitFastSettle(runtime, page, preUrl, initialPagesCount, preDomSig, 220);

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
            changed = await waitFastSettle(runtime, page, preUrl, initialPagesCount, preDomSig, 180);
          }
        }
      } else if (axEntry.fallbackPoint) {
        // Verify element at fallbackPoint has not shifted or been replaced by a completely different control
        if (!isCanvasTarget) {
          const check = await verifyTargetAtPoint(page, axEntry.fallbackPoint.x, axEntry.fallbackPoint.y, axEntry.name);
          if (!check.ok) {
            const state = await runtime.getStateUnsafe(stateOpts);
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
        changed = await waitFastSettle(runtime, page, preUrl, initialPagesCount, preDomSig, 220);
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
        changed = await waitFastSettle(runtime, page, preUrl, initialPagesCount, preDomSig, 220);
        if (!changed) {
          await el.evaluate((e: any) => e.click()).catch(() => {});
          changed = await waitFastSettle(runtime, page, preUrl, initialPagesCount, preDomSig, 180);
        }
      }
    }

    if (clicked) {
      const currentPages = runtime.context?.pages() || [];
      if (currentPages.length > initialPagesCount) {
        const newestPage = currentPages[currentPages.length - 1];
        let foundId = Array.from(runtime.pages.entries()).find(([_, p]) => p === newestPage)?.[0];
        if (!foundId) {
          foundId = `tab-${++runtime.tabCounter}`;
          runtime.pages.set(foundId, newestPage);
          runtime.setupPageListeners(newestPage, foundId);
        }
        runtime.activePageId = foundId;
        await newestPage.bringToFront().catch(() => {});
        await waitForDomReady(newestPage, 700);
        const state = await runtime.getStateUnsafe(stateOpts);
        return { success: true, message: `Clicked ${selector} and switched to new tab ${foundId}`, state };
      }

      if (page.url() !== preUrl || hasRecentDocNavigation(runtime.pageInFlightRequests, page, 2000)) {
        await waitForDomReady(page, 650).catch(() => {});
        changed = true;
      }

      const state = await runtime.getStateUnsafe(stateOpts);
      if (!changed && !isCanvasTarget && page.url() === preUrl) {
        return {
          success: false,
          message: `Clicked ${selector} but page did not change (target may be covered, disabled, or non-interactive)`,
          state,
        };
      }
      return { success: true, message: `Clicked element ${selector}`, state };
    }

    const state = await runtime.getStateUnsafe(stateOpts);
    return { success: false, message: `Element not found: ${selector}`, state };
  } catch (err: any) {
    const state = await runtime.getStateUnsafe(stateOpts);
    return { success: false, message: `Click error: ${err.message}`, state };
  }
}

export function click(
  runtime: ChromiumRuntime,
  target: string,
  options?: { skipScreenshot?: boolean }
): Promise<{ success: boolean; message: string; state: RealBrowserState }> {
  return runtime.enqueueBrowserOp(() => clickUnsafe(runtime, target, options));
}

export async function clickAtUnsafe(
  runtime: ChromiumRuntime,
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
  await runtime.init();
  const page = await runtime.getActivePage();
  const stateOpts = { skipScreenshot: options?.skipScreenshot };

  try {
    const vp = page.viewportSize() || { width: 1280, height: 800 };
    const rawCx = Math.max(1, Math.min(vp.width - 1, Math.round(x)));
    const rawCy = Math.max(1, Math.min(vp.height - 1, Math.round(y)));
    const initialPagesCount = runtime.context?.pages().length || 1;
    const preUrl = page.url();
    const preDomSig = await readQuickDomSig(page);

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
            const hit = document.elementFromPoint(sx, sy) as HTMLElement | null;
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
    const preCanvasPng = canvasClip ? await captureClipPng(page, canvasClip) : null;

    await page.mouse.move(targetX, targetY, { steps: 1 }).catch(() => {});
    await page.mouse.down().catch(() => {});
    await new Promise((r) => setTimeout(r, 20));
    await page.mouse.up().catch(() => {});

    let changed = await waitFastSettle(runtime, page, preUrl, initialPagesCount, preDomSig, 140);
    let canvasDiffRatio: number | undefined;
    if (canvasClip && preCanvasPng) {
      if (!changed) await page.waitForTimeout(35).catch(() => {});
      const postCanvasPng = await captureClipPng(page, canvasClip);
      const diff = computePngPixelDiff(preCanvasPng, postCanvasPng);
      canvasDiffRatio = diff.diffRatio;
      if (diff.diffRatio >= 0.0008) changed = true;
    }

    // Auto DOM .click() fallback if mouse click produced zero URL/tab/DOM/focus effect on a non-canvas target
    if (!changed && !snapInfo.isCanvas && page.url() === preUrl && !hasRecentDocNavigation(runtime.pageInFlightRequests, page, 1500)) {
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
        changed = await waitFastSettle(runtime, page, preUrl, initialPagesCount, preDomSig, 110);
      }
    }

    const currentPages = runtime.context?.pages() || [];
    if (currentPages.length > initialPagesCount) {
      const newestPage = currentPages[currentPages.length - 1];
      let foundId = Array.from(runtime.pages.entries()).find(([_, p]) => p === newestPage)?.[0];
      if (!foundId) {
        foundId = `tab-${++runtime.tabCounter}`;
        runtime.pages.set(foundId, newestPage);
        runtime.setupPageListeners(newestPage, foundId);
      }
      runtime.activePageId = foundId;
      await newestPage.bringToFront().catch(() => {});
      await waitForDomReady(newestPage, 700);
      const state = await runtime.getStateUnsafe(stateOpts);
      return {
        success: true,
        isCanvas: snapInfo.isCanvas,
        changed: true,
        message: `Clicked coordinates (${targetX}, ${targetY}) and switched to new tab ${foundId}`,
        state,
      };
    }

    if (page.url() !== preUrl || hasRecentDocNavigation(runtime.pageInFlightRequests, page, 2000)) {
      await waitForDomReady(page, 650).catch(() => {});
      changed = true;
    }

    const state = await runtime.getStateUnsafe(stateOpts);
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
    const state = await runtime.getStateUnsafe(stateOpts);
    return { success: false, message: `Coordinate click error: ${err.message}`, state };
  }
}

export function clickAt(
  runtime: ChromiumRuntime,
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
  return runtime.enqueueBrowserOp(() => clickAtUnsafe(runtime, x, y, options));
}

// Visual Label + Coordinate Clicker across main document, Shadow DOMs, and all visible child iframes
export function clickVisual(
  runtime: ChromiumRuntime,
  text: string,
  hintX?: number,
  hintY?: number,
  options?: { skipScreenshot?: boolean }
): Promise<{ success: boolean; message: string; state: RealBrowserState }> {
  return runtime.enqueueBrowserOp(async () => {
    await runtime.init();
    const page = await runtime.getActivePage();
    const stateOpts = { skipScreenshot: options?.skipScreenshot };
    const query = String(text || '').trim();
    if (!query) {
      if (typeof hintX === 'number' && typeof hintY === 'number') {
        return clickAtUnsafe(runtime, hintX, hintY, options);
      }
      const state = await runtime.getStateUnsafe(stateOpts);
      return { success: false, message: 'click_visual requires a visible text label or (x, y) coordinates', state };
    }

    try {
      const initialPagesCount = runtime.context?.pages().length || 1;
      const preUrl = page.url();
      const preDomSig = await readQuickDomSig(page);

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
          .filter((f) => f !== page.mainFrame() && !f.isDetached() && !isNoisyAdFrameUrl(f.url()))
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
          return clickAtUnsafe(runtime, hintX, hintY, options);
        }
        const state = await runtime.getStateUnsafe(stateOpts);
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
        return clickAtUnsafe(runtime, hintX, hintY, options);
      }

      let changed = await waitFastSettle(runtime, page, preUrl, initialPagesCount, preDomSig, 140);

      if (!changed && usedMouse && page.url() === preUrl && !hasRecentDocNavigation(runtime.pageInFlightRequests, page, 1500)) {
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
          changed = await waitFastSettle(runtime, page, preUrl, initialPagesCount, preDomSig, 110);
        }
      }

      const currentPages = runtime.context?.pages() || [];
      if (currentPages.length > initialPagesCount) {
        const newestPage = currentPages[currentPages.length - 1];
        let foundId = Array.from(runtime.pages.entries()).find(([_, p]) => p === newestPage)?.[0];
        if (!foundId) {
          foundId = `tab-${++runtime.tabCounter}`;
          runtime.pages.set(foundId, newestPage);
          runtime.setupPageListeners(newestPage, foundId);
        }
        runtime.activePageId = foundId;
        await newestPage.bringToFront().catch(() => {});
        await waitForDomReady(newestPage, 700);
        const state = await runtime.getStateUnsafe(stateOpts);
        return {
          success: true,
          message: `Visually clicked "${winner.label}" and switched to new tab ${foundId}`,
          state,
        };
      }

      if (page.url() !== preUrl || hasRecentDocNavigation(runtime.pageInFlightRequests, page, 2000)) {
        await waitForDomReady(page, 650).catch(() => {});
        changed = true;
      }

      const state = await runtime.getStateUnsafe(stateOpts);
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
      const state = await runtime.getStateUnsafe(stateOpts);
      return { success: false, message: `Visual click error: ${err.message}`, state };
    }
  });
}

// Realistic human mouse click for user canvas interactions (solves bot check clicks & focuses input fields)
export function mouseClickCoordinates(
  runtime: ChromiumRuntime,
  targetX: number,
  targetY: number
): Promise<RealBrowserState> {
  return runtime.enqueueBrowserOp(async () => {
    await runtime.init();
    const page = await runtime.getActivePage();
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
    return runtime.getStateUnsafe();
  });
}

export function rightClick(
  runtime: ChromiumRuntime,
  target: string,
  options?: { skipScreenshot?: boolean }
): Promise<{ success: boolean; message: string; state: RealBrowserState }> {
  return runtime.enqueueBrowserOp(async () => {
    await runtime.init();
    const page = await runtime.getActivePage();
    const stateOpts = { skipScreenshot: options?.skipScreenshot };

    try {
      const selector = target.trim();
      const axId = normalizeTargetId(selector);
      const axEntry = runtime.axTargetMap.get(axId);

      if (axEntry) {
        const pt = await resolveAxEntryBox(runtime, page, axEntry);
        const rx = pt ? pt.x + pt.width / 2 : axEntry.fallbackPoint?.x;
        const ry = pt ? pt.y + pt.height / 2 : axEntry.fallbackPoint?.y;
        if (typeof rx === 'number' && typeof ry === 'number') {
          await page.mouse.move(rx, ry, { steps: 3 });
          await page.mouse.click(rx, ry, { button: 'right' });
          await page.waitForTimeout(25).catch(() => {});
          const state = await runtime.getStateUnsafe(stateOpts);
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
          const state = await runtime.getStateUnsafe(stateOpts);
          return { success: true, message: `Right-clicked ${selector}`, state };
        }
      }

      const state = await runtime.getStateUnsafe(stateOpts);
      return { success: false, message: `Element not found: ${selector}`, state };
    } catch (err: any) {
      const state = await runtime.getStateUnsafe(stateOpts);
      return { success: false, message: `Right-click error: ${err.message}`, state };
    }
  });
}

export function doubleClick(
  runtime: ChromiumRuntime,
  target?: string,
  x?: number,
  y?: number,
  options?: { skipScreenshot?: boolean }
): Promise<{
  success: boolean;
  isCanvas?: boolean;
  changed?: boolean;
  canvasDiffRatio?: number;
  message: string;
  state: RealBrowserState;
}> {
  return runtime.enqueueBrowserOp(async () => {
    await runtime.init();
    const page = await runtime.getActivePage();
    const stateOpts = { skipScreenshot: options?.skipScreenshot };
    const vp = page.viewportSize() || { width: 1280, height: 800 };

    try {
      const preUrl = page.url();
      const initialPagesCount = (runtime.context?.pages() || []).length;
      const preDomSig = await readQuickDomSig(page);

      let dx: number | undefined;
      let dy: number | undefined;
      let desc = '';

      const selector = String(target || '').trim();
      if (selector) {
        const axId = normalizeTargetId(selector);
        const axEntry = runtime.axTargetMap.get(axId);
        const isAxIdSyntax = /^el-\d+$/i.test(axId);

        if (isAxIdSyntax && !axEntry) {
          const state = await runtime.getStateUnsafe(stateOpts);
          return { success: false, message: `Target ${selector} not found in current viewport elements`, state };
        }

        if (axEntry) {
          const pt = await resolveAxEntryBox(runtime, page, axEntry);
          dx = pt ? pt.x + pt.width / 2 : axEntry.fallbackPoint?.x;
          dy = pt ? pt.y + pt.height / 2 : axEntry.fallbackPoint?.y;
          desc = selector;
        } else {
          let el = await page.$(selector).catch(() => null);
          let frameOff = { x: 0, y: 0 };
          if (!el) {
            for (const frame of page.frames()) {
              if (frame === page.mainFrame() || frame.isDetached() || isNoisyAdFrameUrl(frame.url())) continue;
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
        const state = await runtime.getStateUnsafe(stateOpts);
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
      const preCanvasPng = canvasClip ? await captureClipPng(page, canvasClip) : null;

      await page.mouse.move(cx, cy, { steps: 3 });
      await page.mouse.dblclick(cx, cy, { delay: 45 });
      let changed = await waitFastSettle(runtime, page, preUrl, initialPagesCount, preDomSig, 140);
      let canvasDiffRatio: number | undefined;
      if (canvasClip && preCanvasPng) {
        const postCanvasPng = await captureClipPng(page, canvasClip);
        const diff = computePngPixelDiff(preCanvasPng, postCanvasPng);
        canvasDiffRatio = diff.diffRatio;
        if (diff.diffRatio >= 0.0008) changed = true;
      }

      const state = await runtime.getStateUnsafe(stateOpts);
      return {
        success: true,
        isCanvas: isCanvasPt,
        changed,
        ...(canvasDiffRatio !== undefined ? { canvasDiffRatio } : {}),
        message: `Double-clicked ${desc || `(${cx}, ${cy})`}`,
        state,
      };
    } catch (err: any) {
      const state = await runtime.getStateUnsafe(stateOpts);
      return { success: false, message: `Double-click error: ${err.message}`, state };
    }
  });
}

export function hover(
  runtime: ChromiumRuntime,
  target: string,
  options?: { skipScreenshot?: boolean }
): Promise<{ success: boolean; message: string; state: RealBrowserState }> {
  return runtime.enqueueBrowserOp(async () => {
    await runtime.init();
    const page = await runtime.getActivePage();
    const stateOpts = { skipScreenshot: options?.skipScreenshot };

    try {
      const selector = target.trim();
      const axId = normalizeTargetId(selector);
      const axEntry = runtime.axTargetMap.get(axId);

      if (axEntry) {
        const pt = await resolveAxEntryBox(runtime, page, axEntry);
        const hx = pt ? pt.x + pt.width / 2 : axEntry.fallbackPoint?.x;
        const hy = pt ? pt.y + pt.height / 2 : axEntry.fallbackPoint?.y;
        if (typeof hx === 'number' && typeof hy === 'number') {
          await page.mouse.move(hx, hy, { steps: 3 });
          await page.waitForTimeout(90).catch(() => {});
          const state = await runtime.getStateUnsafe(stateOpts);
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
          const state = await runtime.getStateUnsafe(stateOpts);
          return { success: true, message: `Hovered over ${selector}`, state };
        }
      }

      const state = await runtime.getStateUnsafe(stateOpts);
      return { success: false, message: `Element not found: ${selector}`, state };
    } catch (err: any) {
      const state = await runtime.getStateUnsafe(stateOpts);
      return { success: false, message: `Hover error: ${err.message}`, state };
    }
  });
}

export function hoverAt(
  runtime: ChromiumRuntime,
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
  return runtime.enqueueBrowserOp(async () => {
    await runtime.init();
    const page = await runtime.getActivePage();
    const stateOpts = { skipScreenshot: options?.skipScreenshot };
    const vp = page.viewportSize() || { width: 1280, height: 800 };
    const cx = Math.max(1, Math.min(vp.width - 2, Math.round(x)));
    const cy = Math.max(1, Math.min(vp.height - 2, Math.round(y)));

    try {
      const preDomSig = await readQuickDomSig(page);
      const clip = {
        x: Math.max(0, cx - 140),
        y: Math.max(0, cy - 110),
        width: 280,
        height: 220,
      };
      const prePng = await captureClipPng(page, clip);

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
        readQuickDomSig(page),
        captureClipPng(page, clip),
      ]);

      const diff = computePngPixelDiff(prePng, postPng);
      const tooltipAppeared = diff.diffRatio >= 0.0015 || postDomSig !== preDomSig;
      const state = await runtime.getStateUnsafe(stateOpts);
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
      const state = await runtime.getStateUnsafe(stateOpts);
      return { success: false, x: cx, y: cy, message: `Hover error: ${err.message}`, state };
    }
  });
}
