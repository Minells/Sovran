import { describe, expect, it } from 'vitest';
import { buildContext } from '../../src/core/context/contextManager';
import { DEFAULT_CONTEXT_WINDOW, effectiveLimits } from '../../src/core/providers/limits';
import {
  attachmentBudgetShare,
  attachmentLimits,
  contextTier,
  defaultMaxIterations,
  defaultMaxToolResultChars,
  knownContextWindow,
  resultBudgetShare,
  scaleAgentSettings,
  summaryLimits,
  targetedContextLimits,
} from '../../src/core/context/scaling';

describe('limits that scale with the context window', () => {
  it('puts windows in tiers, and an unknown window in the smallest', () => {
    expect(contextTier(undefined)).toBe('base');
    expect(contextTier(8_192)).toBe('base');
    expect(contextTier(32_767)).toBe('base');
    expect(contextTier(32_768)).toBe('large');
    expect(contextTier(127_999)).toBe('large');
    expect(contextTier(128_000)).toBe('xl');
    expect(contextTier(1_000_000)).toBe('xl');
  });

  it('never scales by the fallback window of a model Sovran knows nothing about', () => {
    const unknown = effectiveLimits({});
    expect(unknown.contextWindow).toBe(DEFAULT_CONTEXT_WINDOW);
    expect(knownContextWindow(unknown)).toBeUndefined();
    expect(knownContextWindow(effectiveLimits({ contextWindow: 131_072 }))).toBe(131_072);
    expect(knownContextWindow(effectiveLimits({}, { contextWindow: 65_536 }))).toBe(65_536);
  });

  it('gives large models more steps per request', () => {
    expect(defaultMaxIterations(undefined)).toBe(25);
    expect(defaultMaxIterations(8_192)).toBe(25);
    expect(defaultMaxIterations(32_768)).toBe(50);
    expect(defaultMaxIterations(128_000)).toBe(80);
  });

  it('lets a single tool result take a larger share of a larger budget', () => {
    expect(resultBudgetShare(undefined)).toBe(0.15);
    expect(resultBudgetShare(16_384)).toBe(0.15);
    expect(resultBudgetShare(32_768)).toBe(0.2);
    expect(resultBudgetShare(200_000)).toBe(0.3);
    expect(defaultMaxToolResultChars(65_536)).toBe(20_000);
    expect(defaultMaxToolResultChars(128_000)).toBe(60_000);
  });

  it('keeps the fixed attachment limits for small windows and scales them within bounds for large ones', () => {
    const fixed = { maxEditorFileChars: 12_000, maxAttachmentChars: 50_000 };
    expect(attachmentLimits(undefined)).toEqual(fixed);
    expect(attachmentLimits(8_192)).toEqual(fixed);
    // 24K would give 12 600 editor characters by the formula: small windows keep the old limits exactly.
    expect(attachmentLimits(24_000)).toEqual(fixed);
    expect(attachmentLimits(32_768)).toEqual({ maxEditorFileChars: 17_203, maxAttachmentChars: 50_000 });
    expect(attachmentLimits(128_000)).toEqual({ maxEditorFileChars: 67_200, maxAttachmentChars: 179_200 });
    expect(attachmentLimits(256_000)).toEqual({ maxEditorFileChars: 120_000, maxAttachmentChars: 200_000 });
  });

  it('lets attachments fill a larger share of a larger budget', () => {
    expect(attachmentBudgetShare(undefined)).toBe(0.35);
    expect(attachmentBudgetShare(16_384)).toBe(0.35);
    expect(attachmentBudgetShare(32_768)).toBe(0.4);
    expect(attachmentBudgetShare(128_000)).toBe(0.5);
  });

  it('sends a whole attachment within the extra large limit, which the old share cut', () => {
    const { maxAttachmentChars } = attachmentLimits(128_000);
    const request = (contextWindow: number | undefined) =>
      buildContext({
        systemPrompt: 'sys',
        toolMode: 'native',
        budgetTokens: 128_000 - 4096,
        toolSchemaTokens: 10_000,
        maxToolResultChars: 60_000,
        contextWindow,
        messages: [
          {
            role: 'user',
            id: 'u',
            content: 'Review this file',
            createdAt: 0,
            attachments: [{ kind: 'file', path: 'big.ts', content: 'x'.repeat(maxAttachmentChars), origin: 'attachment' }],
          },
        ],
      });
    const truncated = (contextWindow: number | undefined) =>
      request(contextWindow).sources.some((s) => s.path === 'big.ts' && s.truncated);
    expect(truncated(undefined)).toBe(true);
    expect(truncated(128_000)).toBe(false);
    expect(request(128_000).sources.some((s) => s.path === 'big.ts')).toBe(true);
  });

  it('asks for longer summaries on extra large windows only', () => {
    expect(summaryLimits(undefined)).toEqual({ words: 400, maxTokens: 1200 });
    expect(summaryLimits(65_536)).toEqual({ words: 400, maxTokens: 1200 });
    expect(summaryLimits(128_000)).toEqual({ words: 800, maxTokens: 8000, strict: true });
  });

  it('lets the targeted context read more on extra large windows only', () => {
    expect(targetedContextLimits(undefined)).toEqual({ maxFileBytes: 256 * 1024, maxExcerpts: 10 });
    expect(targetedContextLimits(65_536)).toEqual({ maxFileBytes: 256 * 1024, maxExcerpts: 10 });
    expect(targetedContextLimits(128_000)).toEqual({ maxFileBytes: 512 * 1024, maxExcerpts: 20 });
  });

  it('scales only the settings the user left unset', () => {
    const settings = {
      maxIterations: 25,
      tools: { maxToolResultChars: 20_000, terminalTimeoutMs: 1000 },
      adaptive: { maxIterations: true, maxToolResultChars: true },
    };
    expect(scaleAgentSettings(settings, 128_000)).toMatchObject({
      maxIterations: 80,
      tools: { maxToolResultChars: 60_000, terminalTimeoutMs: 1000 },
    });
    expect(scaleAgentSettings(settings, undefined)).toMatchObject({ maxIterations: 25, tools: { maxToolResultChars: 20_000 } });

    // A value the user set wins, even when it equals the small-model default.
    const pinned = { ...settings, adaptive: { maxIterations: false, maxToolResultChars: true } };
    expect(scaleAgentSettings(pinned, 128_000)).toMatchObject({ maxIterations: 25, tools: { maxToolResultChars: 60_000 } });
    const noAdaptive = { maxIterations: 7, tools: { maxToolResultChars: 3000 } };
    expect(scaleAgentSettings(noAdaptive, 128_000)).toBe(noAdaptive);
  });
});
