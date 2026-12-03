import type { Request, Response } from 'express';
import { chromiumManager } from '../../chromiumManager.ts';
import { extensionManager } from '../../extensionManager.ts';
import { llmGateway, LlmDiagnosticError } from '../../llmProvider.ts';
import type { ActionReceipt } from '../../src/types/browser.ts';
import { buildActionReceipt } from '../../actionVerification.ts';
import { beginAgentTask } from '../../coreActivity.ts';
import { getActiveBrowserManager } from './browserTarget.ts';
import { executeBrowserAction } from './actionExecutor.ts';
import {
  buildAgentResponseSchema,
  buildAgentTurnContext,
  buildSystemInstruction,
} from './promptBuilder.ts';
import {
  normalizeAgentDecision,
  updateTaskProgressAndCaptureFailedRoutes,
} from './decisionGuardrails.ts';

export async function handleAgentStep(req: Request, res: Response) {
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

    const clientName = isLocalBrowser ? 'Firefox on antiX Linux' : 'Cloud Stealth Engine (Patchright)';
    const systemInstruction = buildSystemInstruction(visionAvailable);

    const turnCtx = await buildAgentTurnContext({
      history,
      currentLiveState,
      isChromium,
      visionAvailable,
      myself,
      timestamp,
      user_prompt,
      active_task,
      agent_memory,
    });

    const nativeReasoningActive = llmGateway.isNativeReasoningActive(turnCtx.hasScreenshot);
    const responseSchema = buildAgentResponseSchema(nativeReasoningActive);

    const tBeforeLlm = Date.now();
    const llmResult = await llmGateway.generate({
      systemInstruction,
      messages: turnCtx.llmMessages,
      responseSchema,
      hasScreenshot: turnCtx.hasScreenshot,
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
        contents: turnCtx.llmMessages.map((m) => ({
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

    const { decision, actionTypeFinal, isRequestScreenshotAction } = normalizeAgentDecision({
      llmResult,
      active_task,
      agent_memory,
      incomingMemoryState: turnCtx.incomingMemoryState,
      visionAvailable,
      hasScreenshot: turnCtx.hasScreenshot,
    });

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
      updateTaskProgressAndCaptureFailedRoutes({
        decision,
        active_task,
        actionTypeFinal,
        execOutcome,
        actionReceipt,
        currentLiveState,
        currentUrl,
        currentTitle,
        activeTabId,
        currentPathKey: turnCtx.currentPathKey,
        pageTextDigest: turnCtx.pageTextDigest,
        totalPageChars: turnCtx.totalPageChars,
        aboveCount: turnCtx.aboveCount,
        belowCount: turnCtx.belowCount,
        uiProfile: turnCtx.uiProfile,
        visionAvailable,
        prevSamePathTurns: turnCtx.prevSamePathTurns,
        prevStagnantCount: turnCtx.prevStagnantCount,
        prevConsecutiveScrolls: turnCtx.prevConsecutiveScrolls,
        prevSingleGridTypes: turnCtx.prevSingleGridTypes,
        prevCopyReads: turnCtx.prevCopyReads,
      });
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
      `[AgentStep] ${brainProvider}:${brainModel} (${llmResult.routeReason}) attempts=${llmResult.attemptsUsed || 1} screenshot=${turnCtx.hasScreenshot ? turnCtx.screenshotReason : 'none'} getState=${tState}ms llm=${tLlm}ms exec=${tExec}ms total=${totalLatencyMs}ms action=${decision.action?.type || 'none'} status=${decision.task_status}`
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
        hasScreenshot: turnCtx.hasScreenshot,
        screenshotReason: turnCtx.screenshotReason,
        screenshotPreview: turnCtx.hasScreenshot
          ? (turnCtx.attachedImageSource || currentLiveState?.screenshotBase64 || null)
          : null,
        userPrompt: user_prompt || '(None - autonomous step)',
        myself,
        activeTask: decision.task || active_task,
        agentMemory: decision.agent_memory || agent_memory || null,
        accessibilityTree: currentLiveState?.accessibilityTree || '',
        fullSystemInstruction: systemInstruction,
        fullCurrentTurnPrompt: turnCtx.currentTurnPrompt,
        chatHistory: turnCtx.exactChatHistoryPayload,
        recentHistoryCount: turnCtx.exactChatHistoryPayload.length,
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
}
