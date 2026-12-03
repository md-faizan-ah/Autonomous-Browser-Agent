import fs from 'fs';
import path from 'path';

export type LlmProviderType = 'custom';
export type ReasoningMode = 'off' | 'low' | 'medium' | 'high';
export type ReasoningParamFormat = 'auto' | 'openai' | 'openrouter' | 'vllm';

export interface LlmStreamDelta {
  kind: 'thinking' | 'agent_text';
  text: string;
}

export interface CustomLlmSettings {
  baseUrl: string;
  model: string;
  supportsVision: boolean;
  visionFallbackEnabled: boolean;
  visionBaseUrl: string;
  visionModel: string;
  supportsReasoning: boolean;
  reasoningMode: ReasoningMode;
  reasoningParamFormat: ReasoningParamFormat;
  temperature: number;
  maxTokens: number;
  timeoutMs: number;
}

export interface LlmPublicConfig {
  provider: LlmProviderType;
  custom: CustomLlmSettings;
  hasCustomApiKey: boolean;
}

export interface LlmTurnMessage {
  role: 'user' | 'assistant';
  text: string;
  inlineImage?: {
    mimeType: string;
    data: string;
  };
}

export type LlmErrorOrigin = 'inference' | 'code';

export type LlmErrorCategory =
  | 'INFERENCE_EMPTY_RESPONSE'
  | 'INFERENCE_TRUNCATED_LENGTH'
  | 'INFERENCE_INVALID_JSON'
  | 'INFERENCE_SAFETY_BLOCKED'
  | 'INFERENCE_UPSTREAM_HTTP_ERROR'
  | 'AUTH_OR_CONFIG_ERROR'
  | 'CODE_OR_REQUEST_ERROR';

export interface LlmErrorDiagnostics {
  provider: LlmProviderType;
  model: string;
  attempt: number;
  maxRetries: number;
  finishReason?: string | null;
  blockReason?: string | null;
  contentLength?: number;
  reasoningLength?: number;
  thoughtOnlyPartsCount?: number;
  toolCallsCount?: number;
  refusal?: string | null;
  usage?: any;
  configuredMaxTokens?: number;
  hadThinkTag?: boolean;
  unclosedThinkTag?: boolean;
  usedResponseFormat?: boolean;
  httpStatus?: number;
  endpointUrl?: string;
  rawSnippet?: string;
  detail?: string;
}

export class LlmDiagnosticError extends Error {
  public readonly origin: LlmErrorOrigin;
  public readonly category: LlmErrorCategory;
  public readonly retryable: boolean;
  public readonly diagnostics: LlmErrorDiagnostics;

  constructor(
    message: string,
    params: {
      origin: LlmErrorOrigin;
      category: LlmErrorCategory;
      retryable: boolean;
      diagnostics: LlmErrorDiagnostics;
    }
  ) {
    super(message);
    this.name = 'LlmDiagnosticError';
    this.origin = params.origin;
    this.category = params.category;
    this.retryable = params.retryable;
    this.diagnostics = params.diagnostics;
  }
}

export interface LlmRetryEvent {
  retryNumber: number;
  maxRetries: number;
  category: LlmErrorCategory;
  reason: string;
}

export interface LlmInferenceRequest {
  systemInstruction: string;
  messages: LlmTurnMessage[];
  responseSchema?: any;
  hasScreenshot?: boolean;
  nativeReasoning?: boolean;
  stream?: boolean;
  maxRetries?: number;
  onRetry?: (event: LlmRetryEvent) => void;
  onStreamDelta?: (delta: LlmStreamDelta) => void;
}

export interface LlmInferenceResult {
  rawText: string;
  parsed: any;
  reasoningText?: string;
  provider: LlmProviderType;
  model: string;
  routeReason: string;
  latencyMs: number;
  attemptsUsed?: number;
  retryEvents?: LlmRetryEvent[];
  usageMetadata?: any;
  candidates?: any;
}

export interface LlmProviderAdapter {
  readonly id: LlmProviderType;
  generate(request: LlmInferenceRequest): Promise<LlmInferenceResult>;
}

const DEFAULT_MAX_RETRIES = 3;

function buildRetryFeedbackMessage(
  retryIndex: number,
  maxRetries: number,
  err: LlmDiagnosticError
): string {
  const diag = err.diagnostics || ({} as LlmErrorDiagnostics);
  const reasons: string[] = [];
  if (err.category === 'INFERENCE_EMPTY_RESPONSE') {
    if (diag.unclosedThinkTag) {
      reasons.push('your <think> block was never closed so no JSON output was emitted');
    } else if (diag.hadThinkTag) {
      reasons.push('you only emitted <think> reasoning with no JSON object afterward');
    } else if ((diag.reasoningLength || 0) > 0 && (diag.contentLength || 0) === 0) {
      reasons.push('reasoning output consumed the response and content was empty');
    } else {
      reasons.push('your previous response was completely empty');
    }
  } else if (err.category === 'INFERENCE_TRUNCATED_LENGTH') {
    reasons.push(
      `your previous response hit finish_reason=${diag.finishReason || 'length'} before completing a valid JSON object (keep "thought" under 25 words with zero repetition so "action" completes cleanly)`
    );
  } else if (err.category === 'INFERENCE_INVALID_JSON') {
    reasons.push(`your previous response failed JSON/schema validation (${diag.detail || err.message})`);
  } else {
    reasons.push(err.message);
  }

  return [
    `[RETRY ${retryIndex}/${maxRetries}] Your previous output failed because ${reasons.join('; ')}.`,
    'Respond NOW with ONLY a single complete, syntactically valid JSON object matching the required schema.',
    'Keep "thought" ultra-brief (1 short sentence, under 200 chars; NEVER repeat phrases or emit <think> tags outside JSON).',
    'Ensure "action" is a valid object with a non-empty "type" string.',
  ].join(' ');
}

function formatDiagnosticsForLog(diag: LlmErrorDiagnostics): string {
  return JSON.stringify(diag);
}

/**
 * Extracts and parses a JSON object from raw model output.
 * Handles reasoning tags (<think>...</think>), markdown code fences, and trailing text.
 */
export function parseModelJsonResponse(
  rawText: string,
  options?: {
    requireActionObject?: boolean;
    provider?: LlmProviderType;
    model?: string;
    attempt?: number;
    maxRetries?: number;
    finishReason?: string | null;
    blockReason?: string | null;
    reasoningLength?: number;
    thoughtOnlyPartsCount?: number;
    toolCallsCount?: number;
    refusal?: string | null;
    usage?: any;
    configuredMaxTokens?: number;
    usedResponseFormat?: boolean;
  }
): any {
  const raw = String(rawText || '');
  const hadThinkTag = /<think>/i.test(raw);
  const unclosedThinkTag = hadThinkTag && !/<\/think>/i.test(raw);

  const cleaned = raw
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<think>[\s\S]*$/gi, '')
    .replace(/```json\s*/gi, '')
    .replace(/```\s*/g, '')
    .trim();

  const finishUpper = String(options?.finishReason || '').toUpperCase();
  const truncatedByLength = finishUpper === 'LENGTH' || finishUpper === 'MAX_TOKENS';

  const snippetSource = cleaned || raw;
  const formattedSnippet =
    snippetSource.length > 440
      ? `${snippetSource.slice(0, 220)} ... [TAIL]: ${snippetSource.slice(-220)}`
      : snippetSource.slice(0, 260);

  const makeDiag = (detail: string): LlmErrorDiagnostics => ({
    provider: options?.provider || 'custom',
    model: options?.model || 'unknown',
    attempt: options?.attempt || 1,
    maxRetries: options?.maxRetries ?? DEFAULT_MAX_RETRIES,
    finishReason: options?.finishReason ?? null,
    blockReason: options?.blockReason ?? null,
    contentLength: raw.length,
    reasoningLength: options?.reasoningLength ?? 0,
    thoughtOnlyPartsCount: options?.thoughtOnlyPartsCount ?? 0,
    toolCallsCount: options?.toolCallsCount ?? 0,
    refusal: options?.refusal ?? null,
    usage: options?.usage ?? null,
    configuredMaxTokens: options?.configuredMaxTokens,
    hadThinkTag,
    unclosedThinkTag,
    usedResponseFormat: options?.usedResponseFormat,
    rawSnippet: formattedSnippet,
    detail,
  });

  if (!cleaned) {
    if (options?.blockReason) {
      throw new LlmDiagnosticError(
        `Model prompt/response blocked by safety filter (${options.blockReason}).`,
        {
          origin: 'inference',
          category: 'INFERENCE_SAFETY_BLOCKED',
          retryable: false,
          diagnostics: makeDiag(`Blocked: ${options.blockReason}`),
        }
      );
    }

    if (
      finishUpper === 'SAFETY' ||
      finishUpper === 'PROHIBITED_CONTENT' ||
      finishUpper === 'RECITATION' ||
      finishUpper === 'BLOCKLIST'
    ) {
      throw new LlmDiagnosticError(
        `Model response blocked with finishReason=${options?.finishReason}.`,
        {
          origin: 'inference',
          category: 'INFERENCE_SAFETY_BLOCKED',
          retryable: false,
          diagnostics: makeDiag(`Finish reason blocked output: ${options?.finishReason}`),
        }
      );
    }

    if (truncatedByLength) {
      throw new LlmDiagnosticError(
        `Model returned an empty response after hitting token limit (finish_reason=${options?.finishReason}).`,
        {
          origin: 'inference',
          category: 'INFERENCE_TRUNCATED_LENGTH',
          retryable: true,
          diagnostics: makeDiag('Token limit exhausted before visible JSON output was produced'),
        }
      );
    }

    const detail = unclosedThinkTag
      ? 'Unclosed <think> tag consumed response with no JSON after it'
      : hadThinkTag
        ? 'Response contained only <think> block and no JSON output'
        : (options?.reasoningLength || 0) > 0
          ? 'Reasoning content present but final message content was empty'
          : (options?.toolCallsCount || 0) > 0
            ? 'Model emitted tool_calls instead of JSON message content'
            : (options?.thoughtOnlyPartsCount || 0) > 0
              ? 'Gemini candidate emitted thought parts only with no text part'
              : 'Model returned empty text/content';

    throw new LlmDiagnosticError(`Model returned an empty response (${detail}).`, {
      origin: 'inference',
      category: 'INFERENCE_EMPTY_RESPONSE',
      retryable: true,
      diagnostics: makeDiag(detail),
    });
  }

  let parsed: any;
  try {
    parsed = JSON.parse(cleaned);
  } catch (directErr: any) {
    const firstBrace = cleaned.indexOf('{');
    const lastBrace = cleaned.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      const slice = cleaned.slice(firstBrace, lastBrace + 1);
      try {
        parsed = JSON.parse(slice);
      } catch (sliceErr: any) {
        throw new LlmDiagnosticError(
          truncatedByLength
            ? `Model JSON was truncated at token limit (${sliceErr?.message || 'parse failed'}).`
            : `Model output was not valid JSON (${sliceErr?.message || 'parse failed'}): ${cleaned.slice(0, 180)}`,
          {
            origin: 'inference',
            category: truncatedByLength ? 'INFERENCE_TRUNCATED_LENGTH' : 'INFERENCE_INVALID_JSON',
            retryable: true,
            diagnostics: makeDiag(sliceErr?.message || directErr?.message || 'JSON slice parse failed'),
          }
        );
      }
    } else {
      throw new LlmDiagnosticError(
        truncatedByLength
          ? `Model output was truncated at token limit before closing JSON.`
          : `Model output was not valid JSON: ${cleaned.slice(0, 180)}`,
        {
          origin: 'inference',
          category: truncatedByLength ? 'INFERENCE_TRUNCATED_LENGTH' : 'INFERENCE_INVALID_JSON',
          retryable: true,
          diagnostics: makeDiag(directErr?.message || 'Missing complete JSON object braces'),
        }
      );
    }
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new LlmDiagnosticError(
      `Model returned ${Array.isArray(parsed) ? 'JSON array' : typeof parsed} instead of a JSON object.`,
      {
        origin: 'inference',
        category: 'INFERENCE_INVALID_JSON',
        retryable: true,
        diagnostics: makeDiag('Top-level JSON value must be an object'),
      }
    );
  }

  if (options?.requireActionObject) {
    if (!parsed.action || typeof parsed.action !== 'object' || !String(parsed.action.type || '').trim()) {
      throw new LlmDiagnosticError(
        'Model returned JSON object missing required "action.type" field.',
        {
          origin: 'inference',
          category: 'INFERENCE_INVALID_JSON',
          retryable: true,
          diagnostics: makeDiag('Missing parsed.action.type in schema-constrained agent decision'),
        }
      );
    }
  }

  return parsed;
}

/**
 * Incrementally extracts readable "agent_text" (and optional JSON "thought" + <think>...</think>)
 * from streaming tokens without exposing raw JSON syntax to the UI.
 */
class ThinkAndJsonStreamParser {
  private onDelta?: (delta: LlmStreamDelta) => void;
  private emitJsonThought: boolean;
  private hasNativeThinking = false;
  private insideThinkTag = false;
  private tagHold = '';

  // JSON incremental state
  private depth = 0;
  private inString = false;
  private escaped = false;
  private unicodeRemaining = 0;
  private unicodeHex = '';
  private expectingKey = false;
  private expectingColon = false;
  private expectingValue = false;
  private capturingKey = false;
  private capturedKey = '';
  private activeField: 'thought' | 'agent_text' | null = null;

  constructor(options?: {
    onDelta?: (delta: LlmStreamDelta) => void;
    emitJsonThought?: boolean;
  }) {
    this.onDelta = options?.onDelta;
    this.emitJsonThought = options?.emitJsonThought !== false;
  }

  public markNativeThinkingSeen() {
    this.hasNativeThinking = true;
  }

  private feedJsonText(chunk: string) {
    if (!this.onDelta || !chunk) return;
    let outThinking = '';
    let outAgentText = '';

    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk[i];

      if (this.inString) {
        if (this.unicodeRemaining > 0) {
          this.unicodeHex += ch;
          this.unicodeRemaining--;
          if (this.unicodeRemaining === 0) {
            const code = parseInt(this.unicodeHex, 16);
            const decoded = Number.isFinite(code) ? String.fromCharCode(code) : '';
            if (this.capturingKey) this.capturedKey += decoded;
            else if (this.activeField === 'agent_text') outAgentText += decoded;
            else if (this.activeField === 'thought' && this.emitJsonThought && !this.hasNativeThinking) {
              outThinking += decoded;
            }
            this.unicodeHex = '';
          }
          continue;
        }

        if (this.escaped) {
          this.escaped = false;
          let decoded = ch;
          if (ch === 'n') decoded = '\n';
          else if (ch === 'r') decoded = '\r';
          else if (ch === 't') decoded = '\t';
          else if (ch === 'b') decoded = '\b';
          else if (ch === 'f') decoded = '\f';
          else if (ch === 'u') {
            this.unicodeRemaining = 4;
            this.unicodeHex = '';
            continue;
          }
          if (this.capturingKey) this.capturedKey += decoded;
          else if (this.activeField === 'agent_text') outAgentText += decoded;
          else if (this.activeField === 'thought' && this.emitJsonThought && !this.hasNativeThinking) {
            outThinking += decoded;
          }
          continue;
        }

        if (ch === '\\') {
          this.escaped = true;
          continue;
        }

        if (ch === '"') {
          this.inString = false;
          if (this.capturingKey) {
            this.capturingKey = false;
            this.expectingColon = true;
          }
          this.activeField = null;
          continue;
        }

        if (this.capturingKey) {
          this.capturedKey += ch;
        } else if (this.activeField === 'agent_text') {
          outAgentText += ch;
        } else if (this.activeField === 'thought' && this.emitJsonThought && !this.hasNativeThinking) {
          outThinking += ch;
        }
        continue;
      }

      // Outside JSON string
      if (ch === '"') {
        this.inString = true;
        if (this.depth === 1 && this.expectingKey) {
          this.capturingKey = true;
          this.capturedKey = '';
          this.expectingKey = false;
        } else if (this.depth === 1 && this.expectingValue) {
          this.expectingValue = false;
          if (this.capturedKey === 'agent_text') this.activeField = 'agent_text';
          else if (this.capturedKey === 'thought') this.activeField = 'thought';
          else this.activeField = null;
        }
        continue;
      }

      if (ch === '{') {
        if (this.depth === 1 && this.expectingValue) {
          this.expectingValue = false;
        }
        this.depth++;
        if (this.depth === 1) {
          this.expectingKey = true;
          this.expectingColon = false;
          this.expectingValue = false;
          this.capturedKey = '';
        }
        continue;
      }

      if (ch === '}') {
        this.depth = Math.max(0, this.depth - 1);
        continue;
      }

      if (ch === '[') {
        if (this.depth === 1 && this.expectingValue) {
          this.expectingValue = false;
        }
        this.depth++;
        continue;
      }

      if (ch === ']') {
        this.depth = Math.max(0, this.depth - 1);
        continue;
      }

      if (this.depth === 1) {
        if (ch === ':' && this.expectingColon) {
          this.expectingColon = false;
          this.expectingValue = true;
        } else if (ch === ',') {
          this.expectingKey = true;
          this.expectingColon = false;
          this.expectingValue = false;
          this.capturedKey = '';
        }
      }
    }

    if (outThinking) {
      this.onDelta({ kind: 'thinking', text: outThinking });
    }
    if (outAgentText) {
      this.onDelta({ kind: 'agent_text', text: outAgentText });
    }
  }

  public push(text: string): string {
    if (!text) return '';
    let input = this.tagHold + text;
    this.tagHold = '';
    let extractedThink = '';

    while (input.length > 0) {
      if (this.insideThinkTag) {
        const closeIdx = input.toLowerCase().indexOf('</think>');
        if (closeIdx !== -1) {
          const slice = input.slice(0, closeIdx);
          if (slice) {
            this.hasNativeThinking = true;
            extractedThink += slice;
            this.onDelta?.({ kind: 'thinking', text: slice });
          }
          this.insideThinkTag = false;
          input = input.slice(closeIdx + 8);
          continue;
        }
        // Hold trailing partial '</think' prefix if any
        const lastLt = input.lastIndexOf('<');
        if (lastLt !== -1 && input.length - lastLt < 8 && '</think>'.startsWith(input.slice(lastLt).toLowerCase())) {
          const safe = input.slice(0, lastLt);
          if (safe) {
            this.hasNativeThinking = true;
            extractedThink += safe;
            this.onDelta?.({ kind: 'thinking', text: safe });
          }
          this.tagHold = input.slice(lastLt);
          break;
        }
        this.hasNativeThinking = true;
        extractedThink += input;
        this.onDelta?.({ kind: 'thinking', text: input });
        break;
      } else {
        const openIdx = input.toLowerCase().indexOf('<think>');
        if (openIdx !== -1) {
          const before = input.slice(0, openIdx);
          if (before) this.feedJsonText(before);
          this.insideThinkTag = true;
          input = input.slice(openIdx + 7);
          continue;
        }
        const lastLt = input.lastIndexOf('<');
        if (lastLt !== -1 && input.length - lastLt < 7 && '<think>'.startsWith(input.slice(lastLt).toLowerCase())) {
          const safe = input.slice(0, lastLt);
          if (safe) this.feedJsonText(safe);
          this.tagHold = input.slice(lastLt);
          break;
        }
        this.feedJsonText(input);
        break;
      }
    }

    return extractedThink;
  }

  public flush(): string {
    if (!this.tagHold) return '';
    const rem = this.tagHold;
    this.tagHold = '';
    if (this.insideThinkTag) {
      this.hasNativeThinking = true;
      this.onDelta?.({ kind: 'thinking', text: rem });
      return rem;
    }
    this.feedJsonText(rem);
    return '';
  }
}

class OpenAiCompatibleAdapter implements LlmProviderAdapter {
  public readonly id: LlmProviderType = 'custom';
  private getSettings: () => CustomLlmSettings;
  private resolveApiKey?: (baseUrl: string) => string;

  constructor(getSettings: () => CustomLlmSettings, resolveApiKey?: (baseUrl: string) => string) {
    this.getSettings = getSettings;
    this.resolveApiKey = resolveApiKey;
  }

  private buildEndpointUrls(rawBaseUrl: string): string[] {
    const trimmed = String(rawBaseUrl || '').trim().replace(/\/+$/, '');
    if (!trimmed) {
      throw new LlmDiagnosticError('Custom endpoint Base URL is empty.', {
        origin: 'code',
        category: 'AUTH_OR_CONFIG_ERROR',
        retryable: false,
        diagnostics: {
          provider: 'custom',
          model: 'unknown',
          attempt: 1,
          maxRetries: 0,
          detail: 'Missing custom endpoint baseUrl',
        },
      });
    }
    if (!/^https?:\/\//i.test(trimmed)) {
      throw new LlmDiagnosticError('Custom endpoint Base URL must start with http:// or https://', {
        origin: 'code',
        category: 'AUTH_OR_CONFIG_ERROR',
        retryable: false,
        diagnostics: {
          provider: 'custom',
          model: 'unknown',
          attempt: 1,
          maxRetries: 0,
          endpointUrl: trimmed,
          detail: 'Invalid URL scheme for custom baseUrl',
        },
      });
    }
    if (trimmed.endsWith('/chat/completions')) {
      return [trimmed];
    }
    if (/\/v\d+[a-z]*$/i.test(trimmed)) {
      return [`${trimmed}/chat/completions`];
    }
    let isRootOrigin = false;
    try {
      const parsed = new URL(trimmed);
      isRootOrigin = !parsed.pathname || parsed.pathname === '/';
    } catch {}

    // Dedicated endpoints (Modal .modal.direct, vLLM, Ollama, LM Studio) serve /v1/chat/completions at root
    if (isRootOrigin) {
      return [`${trimmed}/v1/chat/completions`, `${trimmed}/chat/completions`];
    }
    return [`${trimmed}/chat/completions`, `${trimmed}/v1/chat/completions`];
  }

  private buildJsonSchemaInstruction(schema: any, nativeReasoningActive: boolean): string {
    if (!schema) return '';
    return [
      '',
      '### REQUIRED STRICT JSON OUTPUT FORMAT:',
      'Respond with ONLY a single valid JSON object (no markdown fences, no commentary outside JSON) containing:',
      nativeReasoningActive
        ? '- thought (string, optional): native reasoning is enabled, so leave "" or 1 ultra-brief verification line (<= 150 chars) to avoid duplicate thinking'
        : '- thought (string): STRICTLY MAX 1-2 short sentences (<= 250 chars) before selecting the action — NEVER ramble or repeat sentences',
      '- visual_summary (string): 1-2 short sentences digesting the current page state',
      '- action (object): { "type": string, "summary": string, plus action-specific fields: "target" ("el-X" for primary click/double_click/type/select_option/hover/right_click/drag_and_drop; OMIT target on type to type directly into currently focused cell/editor), "text" (visible label for secondary click_visual NEVER "el-X", OR query text for scroll_to_text), "x"/"y" (for double_click coords, secondary click_at, click_visual disambiguation, pane scroll, OR drag_and_drop end coords), "from_x"/"from_y" (drag_and_drop start coords on <canvas>/sliders), "path" (array of {x,y} waypoints for drawing continuous strokes/shapes on <canvas>), "value" (text for type — supports "\\t" for Tab/next column and "\\n" for Enter/next row — or option for select_option), "submit", "clear" (for type, default true when target given, false when target omitted), "url", "direction", "amount", "key" (supports combos like "Control+a", "Shift+Enter"), "source" ("el-X" for drag_and_drop start), "tab_id" (exact tab_id like "tab-2" without brackets for switch_tab/close_tab) }',
      '- agent_text (string): clear short explanation for the user',
      '- should_call_myself (boolean): Autonomous loop flag. Set TRUE on every mid-task browser action (click, type, navigate, scroll, open_tab, switch_tab, request_screenshot, etc.) whenever more steps remain. Set FALSE ONLY when finished (action.type="finish", task_status="stop") OR pausing to wait for user reply, choice, confirmation, or login (action.type="wait", task_status="pause").',
      '- task (object): { "title": string, "summary": string, "approach": string, "status": "processing"|"pause"|"stop" }',
      '- task_status ("processing"|"pause"|"stop"): "processing" whenever should_call_myself=true; "pause" when waiting for human input/reply/login; "stop" when finished',
      '- agent_memory (object, optional — YOUR durable cross-turn/cross-tab RAM because chat history DROPS turns older than 10): { "failed_routes": [{"route": string, "reason": string}] (max 12, PROTECTED — record dead/blocked sites before pivoting; engine blocks revisits), "candidates": [{"name": string, "price": string, "source": string, "details": string}] (max 12), "facts": [{"key": string, "value": string}] (max 20), "working_notes": string[] (max 12) } — total max 4,200 chars (~1,000 tokens). Omit to keep unchanged; return updated object to STORE new findings/failures immediately, MODIFY in place, or DELETE completed/rejected items so critical data fits.',
    ].join('\n');
  }

  private resolveReasoningParams(
    cfg: CustomLlmSettings,
    targetUrl: string,
    includeOffOptOut: boolean = true
  ): Record<string, any> {
    const effectiveMode: ReasoningMode = cfg.supportsReasoning ? cfg.reasoningMode : 'off';

    const fmt =
      cfg.reasoningParamFormat && cfg.reasoningParamFormat !== 'auto'
        ? cfg.reasoningParamFormat
        : /openrouter\.ai/i.test(targetUrl)
          ? 'openrouter'
          : /(?:modal\.direct|localhost|127\.0\.0\.1)/i.test(targetUrl)
            ? 'vllm'
            : 'openai';

    if (effectiveMode === 'off') {
      if (!includeOffOptOut) return {};
      if (fmt === 'openrouter') return { reasoning: { enabled: false } };
      if (fmt === 'vllm') return { chat_template_kwargs: { enable_thinking: false } };
      return { reasoning_effort: 'none' };
    }

    if (fmt === 'openrouter') {
      if (effectiveMode === 'low') return { reasoning: { effort: 'low' } };
      if (effectiveMode === 'medium') return { reasoning: { effort: 'medium' } };
      return { reasoning: { effort: 'high' } };
    }

    if (fmt === 'vllm') {
      return { chat_template_kwargs: { enable_thinking: true } };
    }

    // 'openai' (OpenAI / Groq / Together / NIM / Fireworks)
    if (effectiveMode === 'low') return { reasoning_effort: 'low' };
    if (effectiveMode === 'medium') return { reasoning_effort: 'medium' };
    return { reasoning_effort: 'high' };
  }

  public async generate(request: LlmInferenceRequest): Promise<LlmInferenceResult> {
    const cfg = this.getSettings();
    const candidateUrls = this.buildEndpointUrls(cfg.baseUrl);
    const modelName = String(cfg.model || '').trim();
    if (!modelName) {
      throw new LlmDiagnosticError('Custom model name is empty.', {
        origin: 'code',
        category: 'AUTH_OR_CONFIG_ERROR',
        retryable: false,
        diagnostics: {
          provider: 'custom',
          model: 'unknown',
          attempt: 1,
          maxRetries: 0,
          detail: 'Missing custom model ID in configuration',
        },
      });
    }

    const startMs = Date.now();
    const maxRetries = Math.max(0, Math.min(3, request.maxRetries ?? DEFAULT_MAX_RETRIES));
    const requireActionObject = Boolean(request.responseSchema?.properties?.action);
    const nativeReasoningActive = Boolean(
      request.nativeReasoning ?? (cfg.supportsReasoning && cfg.reasoningMode !== 'off')
    );
    const wantStreaming = request.stream !== false;

    const apiKey = this.resolveApiKey
      ? this.resolveApiKey(cfg.baseUrl)
      : String(process.env.CUSTOM_LLM_API_KEY || '').trim();
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (apiKey) {
      headers['Authorization'] = `Bearer ${apiKey}`;
    }

    const systemText = `${request.systemInstruction}${this.buildJsonSchemaInstruction(
      request.responseSchema,
      nativeReasoningActive
    )}`;
    const baseUserAndAssistantMessages = request.messages.map((m) => ({ ...m }));
    const retryMessages: LlmTurnMessage[] = [];

    const toOpenAiMessages = (turns: LlmTurnMessage[]) => {
      const openaiMessages: any[] = [{ role: 'system', content: systemText }];
      for (const m of turns) {
        if (m.role === 'assistant') {
          openaiMessages.push({ role: 'assistant', content: m.text });
        } else if (m.inlineImage?.data && m.inlineImage?.mimeType && cfg.supportsVision) {
          openaiMessages.push({
            role: 'user',
            content: [
              {
                type: 'image_url',
                image_url: {
                  url: `data:${m.inlineImage.mimeType};base64,${m.inlineImage.data}`,
                },
              },
              { type: 'text', text: m.text },
            ],
          });
        } else {
          openaiMessages.push({ role: 'user', content: m.text });
        }
      }
      return openaiMessages;
    };

    const callRemote = async (
      targetUrl: string,
      includeResponseFormat: boolean,
      maxTokens: number,
      openaiMessages: any[],
      attempt: number,
      includeOffOptOut: boolean = true
    ): Promise<{
      rawText: string;
      reasoningText: string;
      finishReason: string | null;
      toolCallsCount: number;
      refusal: string | null;
      usage: any;
      responseModel: string;
    }> => {
      const reasoningParams = this.resolveReasoningParams(cfg, targetUrl, includeOffOptOut);
      const basePayload: Record<string, any> = {
        model: modelName,
        messages: openaiMessages,
        temperature: Number.isFinite(cfg.temperature) ? cfg.temperature : 0.2,
        max_tokens: maxTokens,
        ...(wantStreaming ? { stream: true } : {}),
        ...reasoningParams,
      };
      const payload = includeResponseFormat
        ? { ...basePayload, response_format: { type: 'json_object' } }
        : basePayload;

      let res: Response;
      try {
        res = await fetch(targetUrl, {
          method: 'POST',
          headers,
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(Math.max(3000, Number(cfg.timeoutMs) || 25000)),
        });
      } catch (networkErr: any) {
        throw new LlmDiagnosticError(
          `Custom LLM network/timeout error (${targetUrl}): ${networkErr?.message || networkErr}`,
          {
            origin: 'inference',
            category: 'INFERENCE_UPSTREAM_HTTP_ERROR',
            retryable: false,
            diagnostics: {
              provider: 'custom',
              model: modelName,
              attempt,
              maxRetries,
              endpointUrl: targetUrl,
              configuredMaxTokens: maxTokens,
              usedResponseFormat: includeResponseFormat,
              detail: String(networkErr?.message || networkErr),
            },
          }
        );
      }

      if (!res.ok) {
        const bodyText = await res.text().catch(() => '');
        const isConfigOrAuth = res.status === 401 || res.status === 403 || res.status === 404 || res.status === 400;
        throw new LlmDiagnosticError(
          `Custom LLM HTTP ${res.status} (${targetUrl}): ${bodyText.slice(0, 320)}`,
          {
            origin: isConfigOrAuth ? 'code' : 'inference',
            category: isConfigOrAuth ? 'AUTH_OR_CONFIG_ERROR' : 'INFERENCE_UPSTREAM_HTTP_ERROR',
            retryable: false,
            diagnostics: {
              provider: 'custom',
              model: modelName,
              attempt,
              maxRetries,
              httpStatus: res.status,
              endpointUrl: targetUrl,
              configuredMaxTokens: maxTokens,
              usedResponseFormat: includeResponseFormat,
              rawSnippet: bodyText.slice(0, 260),
              detail: `Upstream HTTP ${res.status}`,
            },
          }
        );
      }

      const contentType = String(res.headers.get('content-type') || '').toLowerCase();
      if (wantStreaming && res.body && contentType.includes('text/event-stream')) {
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let rawText = '';
        let reasoningText = '';
        let finishReason: string | null = null;
        let refusal: string | null = null;
        let toolCallsCount = 0;
        let usageRaw: any = null;
        let responseModel = modelName;

        const streamParser = new ThinkAndJsonStreamParser({
          onDelta: request.onStreamDelta,
          emitJsonThought: !nativeReasoningActive,
        });

        const processLine = (line: string) => {
          const trimmed = line.trim();
          if (!trimmed || !trimmed.startsWith('data:')) return;
          const payloadStr = trimmed.slice(5).trim();
          if (!payloadStr || payloadStr === '[DONE]') return;
          try {
            const chunk = JSON.parse(payloadStr);
            if (chunk?.model) responseModel = String(chunk.model);
            if (chunk?.usage) usageRaw = chunk.usage;
            const choice = chunk?.choices?.[0];
            if (!choice) return;
            if (choice.finish_reason) finishReason = String(choice.finish_reason);
            const delta = choice.delta || {};
            if (delta.refusal) refusal = String(delta.refusal);
            if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) {
              toolCallsCount = Math.max(toolCallsCount, delta.tool_calls.length);
            }
            const rChunk = delta.reasoning_content ?? delta.reasoning;
            if (typeof rChunk === 'string' && rChunk) {
              reasoningText += rChunk;
              streamParser.markNativeThinkingSeen();
              request.onStreamDelta?.({ kind: 'thinking', text: rChunk });
            }
            const cVal = delta.content;
            const cText = Array.isArray(cVal)
              ? cVal.map((p: any) => (typeof p === 'string' ? p : p?.text || '')).join('')
              : typeof cVal === 'string'
                ? cVal
                : '';
            if (cText) {
              rawText += cText;
              const tagThink = streamParser.push(cText);
              if (tagThink) reasoningText += tagThink;
            }
          } catch {
            // Ignore malformed SSE keepalive/partial chunk
          }
        };

        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() || '';
          for (const ln of lines) {
            processLine(ln);
          }
        }
        if (buffer.trim()) {
          processLine(buffer);
        }
        const remThink = streamParser.flush();
        if (remThink) reasoningText += remThink;

        return {
          rawText,
          reasoningText,
          finishReason,
          toolCallsCount,
          refusal,
          usage: usageRaw
            ? {
                promptTokenCount: usageRaw.prompt_tokens,
                candidatesTokenCount: usageRaw.completion_tokens,
                totalTokenCount: usageRaw.total_tokens,
                completionTokensDetails: usageRaw.completion_tokens_details,
              }
            : null,
          responseModel,
        };
      }

      // Non-streaming JSON envelope (or server ignored stream=true)
      const bodyText = await res.text();
      let data: any;
      try {
        data = JSON.parse(bodyText);
      } catch (jsonErr: any) {
        throw new LlmDiagnosticError(
          `Custom endpoint HTTP 200 returned non-JSON envelope (${targetUrl}): ${bodyText.slice(0, 180)}`,
          {
            origin: 'code',
            category: 'CODE_OR_REQUEST_ERROR',
            retryable: false,
            diagnostics: {
              provider: 'custom',
              model: modelName,
              attempt,
              maxRetries,
              httpStatus: res.status,
              endpointUrl: targetUrl,
              configuredMaxTokens: maxTokens,
              rawSnippet: bodyText.slice(0, 260),
              detail: `Expected OpenAI JSON envelope, got: ${jsonErr?.message || 'invalid JSON'}`,
            },
          }
        );
      }

      const choice = data?.choices?.[0];
      const msg = choice?.message || {};
      const finishReason = choice?.finish_reason ? String(choice.finish_reason) : null;
      const rawContent = msg?.content;
      const rawText = Array.isArray(rawContent)
        ? rawContent.map((part: any) => (typeof part === 'string' ? part : part?.text || '')).join('\n')
        : rawContent === null || rawContent === undefined
          ? ''
          : String(rawContent);
      const reasoningText = String(msg?.reasoning_content ?? msg?.reasoning ?? '');
      if (reasoningText && request.onStreamDelta) {
        request.onStreamDelta({ kind: 'thinking', text: reasoningText });
      }
      if (rawText && request.onStreamDelta) {
        const p = new ThinkAndJsonStreamParser({
          onDelta: request.onStreamDelta,
          emitJsonThought: !nativeReasoningActive,
        });
        if (reasoningText) p.markNativeThinkingSeen();
        p.push(rawText);
        p.flush();
      }
      const toolCallsCount = Array.isArray(msg?.tool_calls) ? msg.tool_calls.length : 0;
      const refusal = msg?.refusal ? String(msg.refusal) : null;
      const usage = data?.usage
        ? {
            promptTokenCount: data.usage.prompt_tokens,
            candidatesTokenCount: data.usage.completion_tokens,
            totalTokenCount: data.usage.total_tokens,
            completionTokensDetails: data.usage.completion_tokens_details,
          }
        : null;

      return {
        rawText,
        reasoningText,
        finishReason,
        toolCallsCount,
        refusal,
        usage,
        responseModel: data?.model || modelName,
      };
    };

    let attemptMaxTokens = Number.isFinite(cfg.maxTokens) ? cfg.maxTokens : 2400;
    let useResponseFormat = true;
    let useOffOptOutParam = true;
    let resolvedEndpointUrl: string | undefined;
    const retryEvents: LlmRetryEvent[] = [];
    let lastError: LlmDiagnosticError | null = null;

    for (let retryIndex = 0; retryIndex <= maxRetries; retryIndex++) {
      const attempt = retryIndex + 1;
      const openaiMessages = toOpenAiMessages([...baseUserAndAssistantMessages, ...retryMessages]);
      const urlsToTry = resolvedEndpointUrl ? [resolvedEndpointUrl] : candidateUrls;

      let remoteRes: Awaited<ReturnType<typeof callRemote>> | null = null;
      let httpErr: any = null;
      let actualUsedResponseFormat = useResponseFormat;

      for (let u = 0; u < urlsToTry.length; u++) {
        const targetUrl = urlsToTry[u];
        try {
          const runWithCompatFallbacks = async (fmtFlag: boolean, optOutFlag: boolean) => {
            try {
              actualUsedResponseFormat = fmtFlag;
              return await callRemote(targetUrl, fmtFlag, attemptMaxTokens, openaiMessages, attempt, optOutFlag);
            } catch (err: any) {
              const status = err?.diagnostics?.httpStatus;
              const snippet = String(err?.diagnostics?.rawSnippet || err?.message || '').toLowerCase();
              // Retry immediately without response_format if the remote inference server rejects json_object
              if (fmtFlag && status === 400 && snippet.includes('response_format')) {
                useResponseFormat = false;
                return runWithCompatFallbacks(false, optOutFlag);
              }
              // When native reasoning is OFF, strip the opt-out field once if a strict endpoint rejects it as an unknown param
              if (
                optOutFlag &&
                !nativeReasoningActive &&
                status === 400 &&
                /(?:reasoning_effort|reasoning|enable_thinking|chat_template_kwargs)/.test(snippet)
              ) {
                useOffOptOutParam = false;
                return runWithCompatFallbacks(fmtFlag, false);
              }
              throw err;
            }
          };

          remoteRes = await runWithCompatFallbacks(useResponseFormat, useOffOptOutParam);
          resolvedEndpointUrl = targetUrl;
          httpErr = null;
          break;
        } catch (err: any) {
          httpErr = err;
          if (err?.diagnostics?.httpStatus === 404 && u < urlsToTry.length - 1) {
            continue;
          }
          break;
        }
      }

      if (httpErr || !remoteRes) {
        const diagErr: LlmDiagnosticError =
          httpErr instanceof LlmDiagnosticError
            ? httpErr
            : new LlmDiagnosticError(httpErr?.message || 'Custom LLM HTTP call failed', {
                origin: 'code',
                category: 'CODE_OR_REQUEST_ERROR',
                retryable: false,
                diagnostics: {
                  provider: 'custom',
                  model: modelName,
                  attempt,
                  maxRetries,
                  detail: String(httpErr?.message || httpErr),
                },
              });
        console.error(
          `[LLM Fatal Error] origin=${diagErr.origin.toUpperCase()} category=${diagErr.category} provider=custom model=${modelName} message="${diagErr.message}" diagnostics=${formatDiagnosticsForLog(diagErr.diagnostics)}`
        );
        throw diagErr;
      }

      const { rawText, reasoningText, finishReason, toolCallsCount, refusal, usage, responseModel } = remoteRes;

      try {
        const parsed = parseModelJsonResponse(rawText, {
          requireActionObject,
          provider: 'custom',
          model: responseModel,
          attempt,
          maxRetries,
          finishReason,
          reasoningLength: reasoningText.length,
          toolCallsCount,
          refusal,
          usage,
          configuredMaxTokens: attemptMaxTokens,
          usedResponseFormat: actualUsedResponseFormat,
        });

        const thinkMatch = rawText.match(/<think>([\s\S]*?)<\/think>/i);
        const finalReasoning = reasoningText.trim() || (thinkMatch ? thinkMatch[1].trim() : '');

        return {
          rawText,
          parsed,
          reasoningText: finalReasoning || undefined,
          provider: 'custom',
          model: responseModel,
          routeReason:
            retryIndex > 0 ? `custom_endpoint:retry_${retryIndex}` : 'custom_endpoint',
          latencyMs: Date.now() - startMs,
          attemptsUsed: attempt,
          retryEvents,
          usageMetadata: usage,
          candidates: null,
        };
      } catch (parseErr: any) {
        const diagErr: LlmDiagnosticError =
          parseErr instanceof LlmDiagnosticError
            ? parseErr
            : new LlmDiagnosticError(parseErr?.message || 'Failed to parse custom model output', {
                origin: 'code',
                category: 'CODE_OR_REQUEST_ERROR',
                retryable: false,
                diagnostics: {
                  provider: 'custom',
                  model: responseModel,
                  attempt,
                  maxRetries,
                  detail: String(parseErr?.message || parseErr),
                },
              });
        diagErr.diagnostics.endpointUrl = resolvedEndpointUrl;
        lastError = diagErr;

        if (diagErr.retryable && retryIndex < maxRetries) {
          console.warn(
            `[LLM Retry ${retryIndex + 1}/${maxRetries}][custom:${responseModel}] origin=${diagErr.origin} category=${diagErr.category} message="${diagErr.message}" diagnostics=${formatDiagnosticsForLog(diagErr.diagnostics)}`
          );
          const evt: LlmRetryEvent = {
            retryNumber: retryIndex + 1,
            maxRetries,
            category: diagErr.category,
            reason: diagErr.diagnostics.detail || diagErr.message,
          };
          retryEvents.push(evt);
          request.onRetry?.(evt);

          // Adaptive recovery on retry:
          // 1) If token limit truncated output or reasoning exhausted content, bump max_tokens
          if (
            diagErr.category === 'INFERENCE_TRUNCATED_LENGTH' ||
            reasoningText.length > 0
          ) {
            attemptMaxTokens = Math.min(8192, Math.max(attemptMaxTokens * 2, 4096));
          }
          // 2) Some reasoning/vLLM servers return empty content when json_object grammar collides with thinking tags
          if (retryIndex >= 1 && useResponseFormat) {
            useResponseFormat = false;
          }

          if (rawText.trim()) {
            retryMessages.push({
              role: 'assistant',
              text: rawText.slice(0, 600),
            });
          }
          retryMessages.push({
            role: 'user',
            text: buildRetryFeedbackMessage(retryIndex + 1, maxRetries, diagErr),
          });
          continue;
        }

        console.error(
          `[LLM Fatal Error] origin=${diagErr.origin.toUpperCase()} category=${diagErr.category} provider=custom model=${responseModel} message="${diagErr.message}" diagnostics=${formatDiagnosticsForLog(diagErr.diagnostics)}`
        );
        throw diagErr;
      }
    }

    throw lastError!;
  }
}

const PERSISTED_CONFIG_PATH = path.resolve(process.cwd(), '.llm-config.json');

function resolveDefaultApiKeyForUrl(baseUrl: string, preferVisionEnv: boolean = false): string {
  const customKey = String(process.env.CUSTOM_LLM_API_KEY || '').trim();
  const visionKey = preferVisionEnv ? String(process.env.VISION_LLM_API_KEY || '').trim() : '';
  if (visionKey) return visionKey;
  if (customKey) return customKey;
  if (/generativelanguage\.googleapis\.com/i.test(baseUrl)) {
    return String(process.env.GEMINI_API_KEY || '').trim();
  }
  return '';
}

class LlmGateway {
  private provider: LlmProviderType = 'custom';
  private customSettings: CustomLlmSettings;
  private primaryAdapter: OpenAiCompatibleAdapter;
  private visionAdapter: OpenAiCompatibleAdapter;

  constructor() {
    const envBaseUrl = String(process.env.CUSTOM_LLM_BASE_URL || '').trim();
    const envModel = String(process.env.CUSTOM_LLM_MODEL || '').trim();

    this.customSettings = {
      baseUrl: envBaseUrl,
      model: envModel,
      supportsVision: String(process.env.CUSTOM_LLM_SUPPORTS_VISION || '').toLowerCase() === 'true',
      visionFallbackEnabled:
        String(process.env.VISION_LLM_ENABLED || '').toLowerCase() === 'true',
      visionBaseUrl: String(process.env.VISION_LLM_BASE_URL || '').trim(),
      visionModel: String(process.env.VISION_LLM_MODEL || '').trim(),
      supportsReasoning: String(process.env.CUSTOM_LLM_SUPPORTS_REASONING || '').toLowerCase() === 'true',
      reasoningMode: 'off',
      reasoningParamFormat: 'auto',
      temperature: 0.2,
      maxTokens: 2400,
      timeoutMs: 25000,
    };

    this.loadPersistedConfig();

    this.primaryAdapter = new OpenAiCompatibleAdapter(
      () => this.customSettings,
      (url) => resolveDefaultApiKeyForUrl(url, false)
    );
    this.visionAdapter = new OpenAiCompatibleAdapter(
      () => ({
        ...this.customSettings,
        baseUrl: this.customSettings.visionBaseUrl.trim() || this.customSettings.baseUrl,
        model: this.customSettings.visionModel.trim(),
        supportsVision: true,
        supportsReasoning: false,
        reasoningMode: 'off',
      }),
      (url) => resolveDefaultApiKeyForUrl(url, true)
    );
  }

  private normalizeReasoningMode(val: any): ReasoningMode {
    const lower = String(val || '').toLowerCase();
    if (lower === 'off' || lower === 'low' || lower === 'medium' || lower === 'high') return lower;
    if (lower === 'on') return 'high';
    return 'low';
  }

  private normalizeReasoningParamFormat(val: any): ReasoningParamFormat {
    if (val === 'auto' || val === 'openai' || val === 'openrouter' || val === 'vllm') return val;
    return 'auto';
  }

  private loadPersistedConfig() {
    try {
      if (!fs.existsSync(PERSISTED_CONFIG_PATH)) return;
      const raw = fs.readFileSync(PERSISTED_CONFIG_PATH, 'utf8');
      const saved = JSON.parse(raw);
      if (saved && typeof saved === 'object') {
        if (saved.custom && typeof saved.custom === 'object') {
          if (typeof saved.custom.baseUrl === 'string') {
            this.customSettings.baseUrl = saved.custom.baseUrl.trim();
          }
          if (typeof saved.custom.model === 'string') {
            this.customSettings.model = saved.custom.model.trim();
          }
          if (typeof saved.custom.supportsVision === 'boolean') {
            this.customSettings.supportsVision = saved.custom.supportsVision;
          }
          if (typeof saved.custom.visionBaseUrl === 'string') {
            this.customSettings.visionBaseUrl = saved.custom.visionBaseUrl.trim();
          }
          if (typeof saved.custom.visionModel === 'string') {
            this.customSettings.visionModel = saved.custom.visionModel.trim();
          }
          if (typeof saved.custom.visionFallbackEnabled === 'boolean') {
            this.customSettings.visionFallbackEnabled = saved.custom.visionFallbackEnabled;
          } else {
            this.customSettings.visionFallbackEnabled = Boolean(this.customSettings.visionModel);
          }
          if (typeof saved.custom.supportsReasoning === 'boolean') {
            this.customSettings.supportsReasoning = saved.custom.supportsReasoning;
          }
          if (saved.custom.reasoningMode !== undefined) {
            this.customSettings.reasoningMode = this.normalizeReasoningMode(saved.custom.reasoningMode);
          }
          if (saved.custom.reasoningParamFormat !== undefined) {
            this.customSettings.reasoningParamFormat = this.normalizeReasoningParamFormat(
              saved.custom.reasoningParamFormat
            );
          }
          if (!this.customSettings.supportsReasoning) {
            this.customSettings.reasoningMode = 'off';
          }
          if (typeof saved.custom.temperature === 'number' && Number.isFinite(saved.custom.temperature)) {
            this.customSettings.temperature = Math.max(0, Math.min(1.5, saved.custom.temperature));
          }
          if (typeof saved.custom.maxTokens === 'number' && Number.isFinite(saved.custom.maxTokens)) {
            this.customSettings.maxTokens = Math.max(256, Math.min(8192, Math.round(saved.custom.maxTokens)));
          }
          if (typeof saved.custom.timeoutMs === 'number' && Number.isFinite(saved.custom.timeoutMs)) {
            this.customSettings.timeoutMs = Math.max(3000, Math.min(120000, Math.round(saved.custom.timeoutMs)));
          }
        }
      }
    } catch (err: any) {
      console.warn('[LlmGateway] Failed to load persisted .llm-config.json:', err?.message || err);
    }
  }

  private savePersistedConfig() {
    try {
      // Persist ONLY non-secret endpoint metadata (API keys stay strictly in server env secrets)
      const payload = {
        provider: this.provider,
        custom: { ...this.customSettings },
      };
      fs.writeFileSync(PERSISTED_CONFIG_PATH, JSON.stringify(payload, null, 2), 'utf8');
    } catch (err: any) {
      console.warn('[LlmGateway] Failed to persist .llm-config.json:', err?.message || err);
    }
  }

  public getPublicConfig(): LlmPublicConfig {
    return {
      provider: this.provider,
      custom: { ...this.customSettings },
      hasCustomApiKey: Boolean(String(process.env.CUSTOM_LLM_API_KEY || '').trim()),
    };
  }

  public hasVisionCapability(): boolean {
    if (this.customSettings.supportsVision) return true;
    return Boolean(
      this.customSettings.visionFallbackEnabled && this.customSettings.visionModel.trim()
    );
  }

  public isVisionFallbackActive(hasScreenshot: boolean = false): boolean {
    return Boolean(
      hasScreenshot &&
        !this.customSettings.supportsVision &&
        this.customSettings.visionFallbackEnabled &&
        this.customSettings.visionModel.trim()
    );
  }

  public isNativeReasoningActive(hasScreenshot: boolean = false): boolean {
    if (this.isVisionFallbackActive(hasScreenshot)) {
      return false;
    }
    return Boolean(this.customSettings.supportsReasoning && this.customSettings.reasoningMode !== 'off');
  }

  public configure(next: {
    provider?: LlmProviderType;
    custom?: Partial<CustomLlmSettings>;
  }): LlmPublicConfig {
    if (next.custom) {
      if (typeof next.custom.baseUrl === 'string') {
        this.customSettings.baseUrl = next.custom.baseUrl.trim();
      }
      if (typeof next.custom.model === 'string') {
        this.customSettings.model = next.custom.model.trim();
      }
      if (typeof next.custom.supportsVision === 'boolean') {
        this.customSettings.supportsVision = next.custom.supportsVision;
      }
      if (typeof next.custom.visionFallbackEnabled === 'boolean') {
        this.customSettings.visionFallbackEnabled = next.custom.visionFallbackEnabled;
      }
      if (typeof next.custom.visionBaseUrl === 'string') {
        this.customSettings.visionBaseUrl = next.custom.visionBaseUrl.trim();
      }
      if (typeof next.custom.visionModel === 'string') {
        this.customSettings.visionModel = next.custom.visionModel.trim();
      }
      if (typeof next.custom.supportsReasoning === 'boolean') {
        const wasSupported = this.customSettings.supportsReasoning;
        this.customSettings.supportsReasoning = next.custom.supportsReasoning;
        if (!next.custom.supportsReasoning) {
          this.customSettings.reasoningMode = 'off';
        } else if (!wasSupported && next.custom.reasoningMode === undefined) {
          this.customSettings.reasoningMode = 'low';
        }
      }
      if (next.custom.reasoningMode !== undefined && this.customSettings.supportsReasoning) {
        this.customSettings.reasoningMode = this.normalizeReasoningMode(next.custom.reasoningMode);
      }
      if (next.custom.reasoningParamFormat !== undefined) {
        this.customSettings.reasoningParamFormat = this.normalizeReasoningParamFormat(
          next.custom.reasoningParamFormat
        );
      }
      if (!this.customSettings.supportsReasoning) {
        this.customSettings.reasoningMode = 'off';
      }
      if (typeof next.custom.temperature === 'number' && Number.isFinite(next.custom.temperature)) {
        this.customSettings.temperature = Math.max(0, Math.min(1.5, next.custom.temperature));
      }
      if (typeof next.custom.maxTokens === 'number' && Number.isFinite(next.custom.maxTokens)) {
        this.customSettings.maxTokens = Math.max(256, Math.min(8192, Math.round(next.custom.maxTokens)));
      }
      if (typeof next.custom.timeoutMs === 'number' && Number.isFinite(next.custom.timeoutMs)) {
        this.customSettings.timeoutMs = Math.max(3000, Math.min(120000, Math.round(next.custom.timeoutMs)));
      }
    }

    if (!this.customSettings.baseUrl || !this.customSettings.model) {
      throw new Error('Endpoint Base URL and Model ID are required.');
    }

    if (
      !this.customSettings.supportsVision &&
      this.customSettings.visionFallbackEnabled &&
      !this.customSettings.visionModel.trim()
    ) {
      throw new Error('Vision Model ID is required when Optional VLM Fallback is enabled.');
    }

    this.provider = 'custom';
    this.savePersistedConfig();
    return this.getPublicConfig();
  }

  public async generate(request: LlmInferenceRequest): Promise<LlmInferenceResult> {
    const useVlmFallback = this.isVisionFallbackActive(Boolean(request.hasScreenshot));
    const nativeReasoning = this.isNativeReasoningActive(Boolean(request.hasScreenshot));
    const reqWithReasoning: LlmInferenceRequest = {
      ...request,
      nativeReasoning: request.nativeReasoning ?? nativeReasoning,
    };

    if (useVlmFallback) {
      const res = await this.visionAdapter.generate({
        ...reqWithReasoning,
        nativeReasoning: false,
      });
      return {
        ...res,
        routeReason: res.routeReason.startsWith('custom_endpoint')
          ? `vlm_fallback:${res.routeReason}`
          : res.routeReason,
      };
    }

    return this.primaryAdapter.generate(reqWithReasoning);
  }

  public async testCustomConnection(
    override?: Partial<CustomLlmSettings>,
    target: 'primary' | 'vision' = 'primary'
  ): Promise<{
    success: boolean;
    model: string;
    latencyMs: number;
    sample?: any;
    error?: string;
  }> {
    const isVisionTest = target === 'vision';
    const supportsReasoning = isVisionTest
      ? false
      : typeof override?.supportsReasoning === 'boolean'
        ? override.supportsReasoning
        : this.customSettings.supportsReasoning;
    const baseUrl = isVisionTest
      ? String(override?.visionBaseUrl ?? this.customSettings.visionBaseUrl ?? '').trim() ||
        String(override?.baseUrl ?? this.customSettings.baseUrl ?? '').trim()
      : String(override?.baseUrl ?? this.customSettings.baseUrl ?? '').trim();
    const model = isVisionTest
      ? String(override?.visionModel ?? this.customSettings.visionModel ?? '').trim()
      : String(override?.model ?? this.customSettings.model ?? '').trim();

    const tempSettings: CustomLlmSettings = {
      ...this.customSettings,
      ...(override || {}),
      supportsVision: isVisionTest ? true : Boolean(override?.supportsVision ?? this.customSettings.supportsVision),
      supportsReasoning,
      reasoningMode: supportsReasoning
        ? this.normalizeReasoningMode(override?.reasoningMode ?? this.customSettings.reasoningMode)
        : 'off',
      reasoningParamFormat: this.normalizeReasoningParamFormat(
        override?.reasoningParamFormat ?? this.customSettings.reasoningParamFormat
      ),
      baseUrl,
      model,
    };
    const tester = new OpenAiCompatibleAdapter(
      () => tempSettings,
      (url) => resolveDefaultApiKeyForUrl(url, isVisionTest)
    );
    const t0 = Date.now();
    try {
      const res = await tester.generate({
        systemInstruction: 'You are a diagnostic ping endpoint. Reply ONLY with JSON: {"ok":true,"status":"ready"}',
        messages: [{ role: 'user', text: 'Reply with {"ok":true,"status":"ready"}' }],
        stream: false,
        nativeReasoning: false,
        maxRetries: 0,
      });
      return {
        success: true,
        model: res.model,
        latencyMs: Date.now() - t0,
        sample: res.parsed,
      };
    } catch (err: any) {
      return {
        success: false,
        model: tempSettings.model || 'unknown',
        latencyMs: Date.now() - t0,
        error: err?.message || 'Failed to connect to endpoint',
      };
    }
  }
}

export const llmGateway = new LlmGateway();
