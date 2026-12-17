import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderConfig } from '../../src/core/providers/types';

const ui = vi.hoisted(() => ({ warnings: [] as string[] }));
const settings = vi.hoisted(() => ({ values: {} as Record<string, unknown> }));

vi.mock('vscode', () => ({
  window: {
    showWarningMessage: async (message: string) => {
      ui.warnings.push(message);
      return undefined;
    },
    showInformationMessage: async () => undefined,
    setStatusBarMessage: () => ({ dispose() {} }),
  },
  commands: { executeCommand: async () => undefined },
}));

vi.mock('../../src/extension/config', () => {
  const read = (key: string, fallback: unknown) => () => structuredClone(settings.values[key] ?? fallback);
  const write = (key: string) => async (value: unknown) =>
    void (settings.values[key] = structuredClone(value));
  return {
    readProviders: read('providers', []),
    writeProviders: write('providers'),
    readConfigFileEnabled: read('configFile.enabled', true),
    writeConfigFileEnabled: write('configFile.enabled'),
    readDefaultModel: read('defaultModel', ''),
    writeDefaultModel: write('defaultModel'),
    readPlanModel: read('planModel', ''),
    writePlanModel: write('planModel'),
    readTitleModel: read('titleModel', ''),
    writeTitleModel: write('titleModel'),
  };
});

const { ProviderStore } = await import('../../src/extension/providerStore');
const { ConfigFileBusyError } = await import('../../src/extension/configFileHost');
type Deps = ConstructorParameters<typeof ProviderStore>[0];

/** `~/.sovran/config.yaml` in memory, with the memento the real host keeps (synced, last applied content). */
class MemoryConfigFile {
  readonly displayPath = '~/.sovran/config.yaml';
  text: string | undefined;
  busy = false;
  synced = false;
  applied: string | undefined;
  lastWritten: string | undefined;
  problems: unknown[] = [];
  async read() {
    return this.text === undefined
      ? { kind: 'missing' as const }
      : { kind: 'text' as const, text: this.text };
  }
  async write(text: string) {
    if (this.busy) throw new ConfigFileBusyError(`${this.displayPath} has unsaved changes in the editor.`);
    this.text = text;
    this.lastWritten = text;
  }
  isOwnWrite(text: string) {
    return this.lastWritten === text;
  }
  isSynced() {
    return this.synced;
  }
  async setSynced(value: boolean) {
    this.synced = value;
  }
  setProblems(problems: readonly unknown[]) {
    this.problems = [...problems];
  }
  isNewContent(text: string) {
    return this.applied !== text;
  }
  async markApplied(text: string) {
    this.applied = text;
  }
  async create() {
    return false;
  }
  async open() {}
  async trash() {}
}

/** Both limits set, so the store never asks a server for them. */
const provider = (id: string, name = id.toUpperCase()): ProviderConfig => ({
  id,
  name,
  baseUrl: `http://localhost:1/${id}`,
  auth: { type: 'none' },
  models: [{ id: 'm', contextWindow: 8192, maxOutputTokens: 1024 }],
});

const yaml = (...providers: Array<{ id: string; name?: string }>) =>
  [
    'providers:',
    ...providers.flatMap((p) => [
      `  - id: ${p.id}`,
      `    name: ${p.name ?? p.id.toUpperCase()}`,
      `    baseUrl: http://localhost:1/${p.id}`,
      '    auth: none',
      '    models: [{ id: m, contextWindow: 8192, maxOutputTokens: 1024 }]',
    ]),
    '',
  ].join('\n');

function setup() {
  const file = new MemoryConfigFile();
  const notices: Array<{ level: string; message: string }> = [];
  const deps = {
    logger: { debug() {}, info() {}, warn() {}, error() {}, show() {}, addSecret() {}, dispose() {} },
    secrets: {
      get: async () => undefined,
      has: async () => false,
      set: async () => {},
      delete: async () => {},
    },
    capabilities: { get: () => undefined, set() {}, clear() {} },
    configFile: file,
  } as unknown as Deps;
  const store = new ProviderStore(deps, {
    patch: () => {},
    send: () => {},
    notice: (level, message) => void notices.push({ level, message }),
    modelsChanged: () => {},
  });
  return { store, file, notices, ids: () => store.providers.map((p) => p.id) };
}

beforeEach(() => {
  ui.warnings = [];
  settings.values = {};
});

describe('ProviderStore', () => {
  it('joins Settings and the file at the first sync, and writes the result to both', async () => {
    settings.values.providers = [provider('a')];
    const t = setup();
    t.file.text = yaml({ id: 'b' });
    await t.store.init();
    expect(t.ids()).toEqual(['a', 'b']);
    expect((settings.values.providers as ProviderConfig[]).map((p) => p.id)).toEqual(['a', 'b']);
    expect(t.file.text).toContain('id: a');
    expect(t.file.text).toContain('id: b');
    expect(t.file.synced).toBe(true);
    expect(t.store.configFile).toMatchObject({ state: 'ok', providers: 2 });
  });

  it('keeps the last valid version of a file with problems, and says so', async () => {
    const t = setup();
    t.file.text = yaml({ id: 'a' });
    await t.store.init();
    expect(t.ids()).toEqual(['a']);
    t.file.text = 'providers:\n  - id: [unclosed\n';
    await t.store.reloadConfigFile('change');
    expect(t.ids()).toEqual(['a']);
    expect(t.file.problems.length).toBeGreaterThan(0);
    expect(t.store.configFile.state).toBe('error');
    expect(ui.warnings).toEqual([expect.stringContaining('Sovran keeps using the last valid version')]);
  });

  it('applies the file when it changed at the same time as Settings, and never overwrites the hand edit', async () => {
    const t = setup();
    t.file.text = yaml({ id: 'a' });
    await t.store.init();
    const edited = yaml({ id: 'a', name: 'Renamed' });
    t.file.text = edited;
    settings.values.providers = [provider('a'), provider('c')];
    await t.store.reload();
    t.store.settingsChanged();
    await vi.waitFor(() => expect(t.notices).toHaveLength(1));
    expect(t.notices[0]).toMatchObject({
      level: 'warning',
      message: expect.stringContaining('changed at the same time'),
    });
    expect(t.file.text).toBe(edited);
    expect(t.store.providers).toMatchObject([{ id: 'a', name: 'Renamed' }]);
  });

  it('runs config file work one task at a time, so a Settings change and a reload do not interleave', async () => {
    const t = setup();
    t.file.text = yaml({ id: 'a' });
    await t.store.init();
    settings.values.providers = [provider('a'), provider('c')];
    await t.store.reload();
    t.store.settingsChanged();
    // Queued behind the push: it reads the file the push wrote, which holds nothing new.
    await t.store.reloadConfigFile('change');
    expect(t.file.text).toContain('id: c');
    expect(t.ids()).toEqual(['a', 'c']);
    expect(t.notices).toEqual([]);
  });

  it('keeps a Settings change in Settings when the file has unsaved edits in the editor', async () => {
    const t = setup();
    t.file.text = yaml({ id: 'a' });
    await t.store.init();
    t.file.busy = true;
    settings.values.providers = [provider('a'), provider('c')];
    await t.store.reload();
    t.store.settingsChanged();
    await vi.waitFor(() => expect(t.notices).toHaveLength(1));
    expect(t.notices[0]!.message).toContain('saved in Settings but not in ~/.sovran/config.yaml');
    expect(t.file.text).not.toContain('id: c');
    expect(t.ids()).toEqual(['a', 'c']);
  });
});
