import { isGenericSearchHost, parseAxtSnapshot } from '../../actionVerification.ts';
import type { ActionReceipt, UiProfile } from '../../src/types/browser.ts';
import {
  extractNormalizedHost,
  isKnownBlockedOrDeadPage,
  normalizeAndBoundAgentMemory,
  type NormalizedAgentMemoryResult,
} from './memory.ts';
import { normalizePathKey } from './promptBuilder.ts';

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

export function normalizeAgentDecision(input: {
  llmResult: { parsed?: any; rawText?: string };
  active_task: any;
  agent_memory: any;
  incomingMemoryState: NormalizedAgentMemoryResult;
  visionAvailable: boolean;
  hasScreenshot: boolean;
}): {
  decision: any;
  actionTypeFinal: string;
  isRequestScreenshotAction: boolean;
} {
  const { llmResult, active_task, agent_memory, incomingMemoryState, visionAvailable, hasScreenshot } = input;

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
  return { decision, actionTypeFinal, isRequestScreenshotAction };
}

export function buildBrainActionKey(action: any, preTree: string): string | undefined {
  const preTargetSnapBrain = action?.target
    ? parseAxtSnapshot(preTree).byId.get(String(action.target).trim().toLowerCase())
    : undefined;
  const semanticTargetSuffix = preTargetSnapBrain?.name
    ? `:"${preTargetSnapBrain.name.slice(0, 32)}"`
    : '';

  if (action?.type === 'click_visual' && (action?.text || action?.target)) {
    return `click_visual:${String(action.text || action.target).toLowerCase().trim().slice(0, 40)}`;
  }
  if (action?.type === 'click_at' && typeof action?.x === 'number' && typeof action?.y === 'number') {
    return `click_at:${Math.round(action.x)},${Math.round(action.y)}`;
  }
  if (action?.type === 'hover_at' && typeof action?.x === 'number' && typeof action?.y === 'number') {
    return `hover_at:${Math.round(action.x)},${Math.round(action.y)}`;
  }
  if (action?.type === 'zoom_inspect' && typeof action?.x === 'number' && typeof action?.y === 'number') {
    return `zoom_inspect:${Math.round(action.x)},${Math.round(action.y)}`;
  }
  if (action?.type === 'paste_data') {
    return `paste_data:${action.format || 'text'}:${String(action.value || action.text || '').slice(0, 28)}`;
  }
  if (action?.type === 'copy_read') {
    return `copy_read:${action.select_all ? 'all' : 'sel'}:${action.target || 'focused'}`;
  }
  if (action?.type === 'run_macro') {
    return `run_macro:${Array.isArray(action.steps) ? action.steps.length : 0}:${JSON.stringify((action.steps || []).slice(0, 2)).slice(0, 36)}`;
  }
  if (action?.type === 'double_click') {
    const targetPart =
      action.target ||
      (typeof action.x === 'number' && typeof action.y === 'number'
        ? `${Math.round(action.x)},${Math.round(action.y)}`
        : 'unknown');
    return `double_click:${targetPart}${semanticTargetSuffix}`;
  }
  if (action?.type === 'type' && !action?.target) {
    return `type:focused:${String(action.value || '').slice(0, 24)}`;
  }
  if (action?.type === 'drag_and_drop') {
    const fromPart =
      action.source ||
      (typeof action.from_x === 'number' && typeof action.from_y === 'number'
        ? `${Math.round(action.from_x)},${Math.round(action.from_y)}`
        : 'path');
    const toPart =
      action.target ||
      (typeof action.x === 'number' && typeof action.y === 'number'
        ? `${Math.round(action.x)},${Math.round(action.y)}`
        : `pts${Array.isArray(action.path) ? action.path.length : 0}`);
    return `drag_and_drop:${fromPart}:${toPart}`;
  }
  if (action?.type === 'scroll') {
    const coordPart =
      typeof action.x === 'number' && typeof action.y === 'number'
        ? `${Math.round(action.x)},${Math.round(action.y)}`
        : 'auto';
    return `scroll:${action.direction || 'down'}:${coordPart}`;
  }
  if (action?.type === 'scroll_to_text' && (action?.text || action?.value || action?.target)) {
    return `scroll_to_text:${String(action.text || action.value || action.target).toLowerCase().trim().slice(0, 35)}`;
  }
  if (action?.type === 'select_option' && action?.target) {
    return `select_option:${action.target}:${String(action.value || action.text || '').toLowerCase().trim().slice(0, 30)}`;
  }
  if (action?.type === 'wait') {
    return 'wait';
  }
  if (action?.type === 'switch_tab' || action?.type === 'close_tab') {
    return `${action.type}:${String(action.tab_id || action.target || 'missing_tab_id')}`;
  }
  if (action?.type === 'type' && action?.target) {
    return `type:${action.target}${semanticTargetSuffix}:${String(action.value || '').slice(0, 24)}`;
  }
  if (action?.type && action?.target) {
    return `${action.type}:${action.target}${semanticTargetSuffix}`;
  }
  return undefined;
}

export function updateTaskProgressAndCaptureFailedRoutes(input: {
  decision: any;
  active_task: any;
  actionTypeFinal: string;
  execOutcome: { executionResult: any; updatedBrowserState: any; failed: boolean; errorMessage?: string };
  actionReceipt?: ActionReceipt;
  currentLiveState: any;
  currentUrl: string;
  currentTitle: string;
  activeTabId: string;
  currentPathKey: string;
  pageTextDigest: string;
  totalPageChars: number;
  aboveCount: number;
  belowCount: number;
  uiProfile?: UiProfile;
  visionAvailable: boolean;
  prevSamePathTurns: number;
  prevStagnantCount: number;
  prevConsecutiveScrolls: number;
  prevSingleGridTypes: number;
  prevCopyReads: number;
}): void {
  const {
    decision,
    active_task,
    actionTypeFinal,
    execOutcome,
    actionReceipt,
    currentLiveState,
    currentUrl,
    currentTitle,
    activeTabId,
    currentPathKey,
    pageTextDigest,
    totalPageChars,
    aboveCount,
    belowCount,
    uiProfile,
    visionAvailable,
    prevSamePathTurns,
    prevStagnantCount,
    prevConsecutiveScrolls,
    prevSingleGridTypes,
    prevCopyReads,
  } = input;

  if (!decision.task) return;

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

  const brainActionKey = buildBrainActionKey(decision.action, preTreeBrain);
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
      (actionTypeFinal !== 'wait' &&
        actionTypeFinal !== 'scroll' &&
        actionTypeFinal !== 'scroll_to_text' &&
        !execOutcome.failed &&
        !domUnchangedBrain));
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
