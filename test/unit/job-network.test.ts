import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CodexAdapter } from '../../src/adapters/codex.js';
import { FakeAdapter } from '../../src/adapters/fake.js';
import type { WorkerAdapter } from '../../src/adapters/types.js';
import { compilePrompt } from '../../src/core/prompt.js';
import { AnaforService, inProcessLauncher } from '../../src/server/service.js';
import { Store } from '../../src/store/store.js';
import { tempDir } from '../helpers.js';

// #105, #110 A1: işe özgü ağ izni. Varsayılan kapalı; yönetici iş başına açar.
const spec = (o: Record<string, unknown> = {}) => ({
  jobId: 'j',
  taskId: 't',
  role: 'implementation' as const,
  prompt: '',
  outputSchemaPath: 's',
  workdir: '.',
  sandbox: 'workspace-write' as const,
  timeoutMs: 1,
  ...o,
});
const ctx = { artifactsDir: '.', env: {} };
const NET = 'sandbox_workspace_write.network_access=true';

describe('Codex ağ argümanı', () => {
  const codex = new CodexAdapter({ platform: 'linux' });
  it('varsayılan kapalı; açıkken yalnız workspace-write', () => {
    expect(codex.startArgs(spec(), ctx)).not.toContain(NET);
    expect(codex.startArgs(spec({ network: true }), ctx)).toContain(NET);
    expect(codex.startArgs(spec({ network: true, sandbox: 'read-only' }), ctx)).not.toContain(NET);
    expect(codex.capabilities().network).toBe('per-job');
  });
  it('oturum devamında da korunur', () => {
    expect(
      codex.resumeArgs(spec({ network: true, resumeSessionRef: 's' }), ctx).join(' '),
    ).toContain(NET);
  });
});

describe('iş emri', () => {
  let t: ReturnType<typeof tempDir>;
  let store: Store;
  beforeEach(() => {
    t = tempDir();
    store = new Store(t.dir);
  });
  afterEach(() => {
    store.close();
    t.cleanup();
  });

  it('ağ açıkken ek kural, kapalıyken yok (iki dil, devam iş emri dahil)', () => {
    const task = store.createTask({ title: 'T', objective: 'O' });
    const mk = (network: boolean) =>
      store.createJob({
        taskId: task.id,
        role: 'implementation',
        worker: 'codex',
        workspaceMode: 'shared',
        workdir: t.dir,
        instructions: 'I',
        timeoutS: 30,
        inputs: network ? { network: true } : {},
      });
    const on = mk(true);
    const off = mk(false);
    expect(compilePrompt(task, on, { lang: 'tr' })).toContain('## Ağ izni');
    expect(compilePrompt(task, on, { lang: 'en' })).toContain('## Network access');
    expect(compilePrompt(task, on, { lang: 'en', resumed: true })).toContain('## Network access');
    expect(compilePrompt(task, off, { lang: 'tr' })).not.toContain('## Ağ izni');
    expect(compilePrompt(task, off, { lang: 'en' })).not.toContain('## Network access');
  });

  it('servis: ağ kararı olay olarak kaydedilir; uygulanamıyorsa uyarı', async () => {
    const fake = new FakeAdapter();
    const perJob: WorkerAdapter = {
      id: 'netw',
      detect: () => fake.detect(),
      capabilities: () => ({ ...fake.capabilities(), network: 'per-job' }),
      start: (j, c) => fake.start(j, c),
    };
    const adapters = new Map<string, WorkerAdapter>([
      ['fake', fake],
      ['netw', perJob],
    ]);
    const svc = new AnaforService(store, adapters, inProcessLauncher(adapters), 'fake');
    const task = svc.taskCreate({ title: 'n', objective: 'x' });
    const a = await svc.jobDispatch({
      taskId: task.task_id,
      role: 'implementation',
      instructions: '[fake:ok]',
      worker: 'fake',
      inputs: { network: true },
    });
    expect(a.warnings.join(' ')).toMatch(/network|ağ/i);
    expect(store.listEvents(a.job_id).find((e) => e.type === 'network')?.summary).toBe(
      'requested-not-applied',
    );
    await svc.jobWait([a.job_id], 30);
    const b = await svc.jobDispatch({
      taskId: task.task_id,
      role: 'implementation',
      instructions: '[fake:ok]',
      worker: 'netw',
      workspace: 'shared',
      inputs: { network: true },
    });
    expect(store.listEvents(b.job_id).find((e) => e.type === 'network')?.summary).toBe('enabled');
    await svc.jobWait([b.job_id], 30);
    const c = await svc.jobDispatch({
      taskId: task.task_id,
      role: 'analysis',
      instructions: '[fake:ok]',
      worker: 'netw',
      workspace: 'readonly',
      inputs: { network: true },
    });
    expect(store.listEvents(c.job_id).find((e) => e.type === 'network')?.summary).toBe(
      'requested-not-applied',
    );
    await svc.jobWait([c.job_id], 30);
  });
});
