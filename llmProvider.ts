export * from './llm/types.ts';
export { parseModelJsonResponse } from './llm/jsonParser.ts';
export { ThinkAndJsonStreamParser } from './llm/streamParser.ts';

import type {
  CustomLlmSettings,
  LlmInferenceRequest,
  LlmInferenceResult,
  LlmProviderType,
  LlmPublicConfig,
} from './llm/types.ts';
import {
  applyPersistedConfigToSettings,
  createDefaultCustomSettingsFromEnv,
  normalizeReasoningMode,
  normalizeReasoningParamFormat,
  resolveDefaultApiKeyForUrl,
  savePersistedCustomSettings,
} from './llm/configStore.ts';
import { OpenAiCompatibleAdapter } from './llm/openaiAdapter.ts';

export class LlmGateway {
  private provider: LlmProviderType = 'custom';
  private customSettings: CustomLlmSettings;
  private primaryAdapter: OpenAiCompatibleAdapter;
  private visionAdapter: OpenAiCompatibleAdapter;

  constructor() {
    this.customSettings = createDefaultCustomSettingsFromEnv();
    applyPersistedConfigToSettings(this.customSettings);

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
        this.customSettings.reasoningMode = normalizeReasoningMode(next.custom.reasoningMode);
      }
      if (next.custom.reasoningParamFormat !== undefined) {
        this.customSettings.reasoningParamFormat = normalizeReasoningParamFormat(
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
    savePersistedCustomSettings(this.provider, this.customSettings);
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
        ? normalizeReasoningMode(override?.reasoningMode ?? this.customSettings.reasoningMode)
        : 'off',
      reasoningParamFormat: normalizeReasoningParamFormat(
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
