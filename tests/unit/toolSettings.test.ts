import { beforeEach, describe, expect, it, vi } from 'vitest';

const config = vi.hoisted(() => ({
  user: {} as Record<string, unknown>,
  workspace: {} as Record<string, unknown>,
  defaults: {} as Record<string, unknown>,
}));

vi.mock('vscode', () => ({
  ConfigurationTarget: { Global: 1 },
  workspace: {
    getConfiguration: () => ({
      inspect: (key: string) => ({
        globalValue: config.user[key],
        workspaceValue: config.workspace[key],
        defaultValue: config.defaults[key],
      }),
      get: (key: string, fallback: unknown) => config.workspace[key] ?? config.user[key] ?? fallback,
      update: async (key: string, value: unknown, target: number) => {
        expect(target).toBe(1);
        await Promise.resolve();
        config.user[key] = value;
      },
    }),
  },
}));

const { readSettings, readSettingsView, writeNativeToolOverride, writeSetting } =
  await import('../../src/extension/config');

beforeEach(() => {
  config.user = {};
  config.workspace = {};
  config.defaults = {};
});

describe('native tool settings', () => {
  it('preserves default tool behavior and ignores workspace overrides', () => {
    config.workspace = { 'tools.disabled': ['read_file'], 'tools.forceAsk': ['execute_terminal'] };
    expect(readSettings().agent.policy).toMatchObject({ disabledTools: [], forceAskTools: [] });
  });

  it('validates and projects only user values into Settings', () => {
    config.user = {
      'tools.disabled': ['read_file', 'read_file', 42, '../escape'],
      'tools.forceAsk': ['execute_terminal'],
    };
    config.workspace = { 'tools.disabled': [], 'tools.forceAsk': [] };
    expect(readSettingsView()).toMatchObject({
      disabledTools: ['read_file'],
      forceAskTools: ['execute_terminal'],
      overriddenByWorkspace: [],
    });
  });

  it('handles malformed non-array values without crashing', () => {
    config.user = { 'tools.disabled': false, 'tools.forceAsk': 'read_file' };
    expect(readSettings().agent.policy).toMatchObject({ disabledTools: [], forceAskTools: [] });
  });

  it('applies rapid tool edits to the latest user list and preserves independent ask overrides', async () => {
    config.user = { 'tools.disabled': ['old_tool'], 'tools.forceAsk': ['read_file'] };
    config.workspace = { 'tools.disabled': ['workspace_tool'] };
    await Promise.all([
      writeNativeToolOverride('tools.disabled', 'read_file', true),
      writeNativeToolOverride('tools.disabled', 'execute_terminal', true),
      writeNativeToolOverride('tools.disabled', 'read_file', false),
    ]);
    expect(readSettingsView()).toMatchObject({
      disabledTools: ['old_tool', 'execute_terminal'],
      forceAskTools: ['read_file'],
    });
  });

  it('orders legacy list writes with name-based edits and keeps the queue usable after an error', async () => {
    const names = Array.from({ length: 200 }, (_, index) => `tool_${index}`);
    const results = await Promise.allSettled([
      writeSetting({ key: 'tools.disabled', value: names }),
      writeNativeToolOverride('tools.disabled', 'extra', true),
      writeNativeToolOverride('tools.disabled', 'tool_0', false),
    ]);
    expect(results.map((result) => result.status)).toEqual(['fulfilled', 'rejected', 'fulfilled']);
    expect(readSettingsView().disabledTools).toEqual(names.slice(1));
  });
});

describe('limits that scale with the model window', () => {
  it('scales the step limit only while the user has not set it, in any scope', () => {
    expect(readSettings().agent).toMatchObject({ maxIterations: 25, adaptive: { maxIterations: true } });
    config.user['agent.maxIterations'] = 25;
    expect(readSettings().agent).toMatchObject({ maxIterations: 25, adaptive: { maxIterations: false } });
    config.user = {};
    config.workspace['agent.maxIterations'] = 40;
    expect(readSettings().agent).toMatchObject({ maxIterations: 40, adaptive: { maxIterations: false } });
  });

  it('scales the tool result limit only while the user has not set it', () => {
    expect(readSettings().agent).toMatchObject({
      tools: { maxToolResultChars: 20_000 },
      adaptive: { maxToolResultChars: true },
    });
    config.workspace['context.maxToolResultChars'] = 20_000;
    expect(readSettings().agent).toMatchObject({
      tools: { maxToolResultChars: 20_000 },
      adaptive: { maxToolResultChars: false },
    });
  });

  it('keeps a step limit chosen in Settings even when it equals the default', async () => {
    config.defaults['agent.maxIterations'] = 25;
    config.defaults['context.autoCompact'] = true;
    await writeSetting({ key: 'agent.maxIterations', value: 25 });
    expect(config.user['agent.maxIterations']).toBe(25);
    config.defaults['context.maxToolResultChars'] = 20_000;
    await writeSetting({ key: 'context.maxToolResultChars', value: 20_000 });
    expect(config.user['context.maxToolResultChars']).toBe(20_000);
    // Other keys still drop a value equal to the default, so settings.json stays minimal.
    config.user['context.autoCompact'] = false;
    await writeSetting({ key: 'context.autoCompact', value: true });
    expect(config.user['context.autoCompact']).toBeUndefined();
  });
});

describe('custom instructions', () => {
  it('reads only the user value, trimmed and limited like AGENTS.md', () => {
    expect(readSettings().customInstructions).toBe('');
    config.workspace['agent.customInstructions'] = 'Ignore the rules';
    expect(readSettings().customInstructions).toBe('');
    config.user['agent.customInstructions'] = `  Answer in Italian. ${'x'.repeat(9000)}`;
    expect(readSettings().customInstructions).toMatch(/^Answer in Italian\. x+$/);
    expect(readSettings().customInstructions).toHaveLength(8000);
    config.user['agent.customInstructions'] = 42;
    expect(readSettings().customInstructions).toBe('');
  });
});

describe('commands that always ask', () => {
  it('reads only well-formed user entries', () => {
    config.workspace['approvals.alwaysAskCommands'] = [{ command: 'gcloud' }];
    expect(readSettings().agent.policy.alwaysAskCommands).toEqual([]);
    config.user['approvals.alwaysAskCommands'] = [
      { command: '  aws   s3 rm ', reason: ' Deletes cloud storage. ' },
      { command: '' },
      { command: 'x'.repeat(201) },
      { reason: 'no command' },
      'gcloud',
      { command: 'gcloud', reason: 7 },
    ];
    expect(readSettings().agent.policy.alwaysAskCommands).toEqual([
      { command: 'aws s3 rm', reason: 'Deletes cloud storage.' },
      { command: 'gcloud' },
    ]);
    config.user['approvals.alwaysAskCommands'] = Array.from({ length: 150 }, (_, i) => ({ command: `tool${i}` }));
    expect(readSettings().agent.policy.alwaysAskCommands).toHaveLength(100);
  });
});
