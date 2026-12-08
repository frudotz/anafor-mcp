import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CodexAdapter } from '../../src/adapters/codex.js';
import { FakeAdapter } from '../../src/adapters/fake.js';
import type { WorkerAdapter } from '../../src/adapters/types.js';
import { compilePrompt } from '../../src/core/prompt.js';
import { AnaforService, inProcessLauncher } from '../../src/server/service.js';
import { Store } from '../../src/store/store.js';
import { tempDir } from '../helpers.js';

// #105, #110 A1: işe özgü ağ izni. Varsayılan kapalı; yönetici iş başına açar; her iş için kayıt.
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
const ON = 'sandbox_workspace_write.network_access=true';
const OFF = 'sandbox_workspace_write.network_access=false';

describe('Codex ağ argümanı', () => {
  it('workspace-write: karar her zaman açık (inherit dahil); read-only: yok', () => {
    for (const userConfig of ['isolate', 'inherit'] as const) {
      const codex = new CodexAdapter({ platform: 'linux', userConfig });
      expect(codex.startArgs(spec(), ctx)).toContain(OFF);
      expect(codex.startArgs(spec({ network: true }), ctx)).toContain(ON);
      const ro = codex.startArgs(spec({ network: true, sandbox: 'read-only' }), ctx);
      expect(ro).not.toContain(ON);
      expect(ro).not.toContain(OFF);
    }
    expect(new CodexAdapter().capabilities().network).toBe('per-job');
  });
  it('oturum devamında da korunur', () => {
    const codex = new CodexAdapter({ platform: 'linux' });
    expect(
      codex.resumeArgs(spec({ network: true, resumeSessionRef: 's' }), ctx).join(' '),
    ).toContain(ON);
    expect(codex.resumeArgs(spec({ resumeSessionRef: 's' }), ctx).join(' ')).toContain(OFF);
  });
});

describe('iş emri ve kayıt', () => {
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

  it('ağ kuralı yalnız uygulanıyorsa (iki dil, devam iş emri dahil)', () => {
    const task = store.createTask({ title: 'T', objective: 'O' });
    const job = store.createJob({
      taskId: task.id,
      role: 'implementation',
      worker: 'codex',
      workspaceMode: 'shared',
      workdir: t.dir,
      instructions: 'I',
      timeoutS: 30,
      inputs: { network: true },
    });
    expect(compilePrompt(task, job, { lang: 'tr', network: true })).toContain('## Ağ izni');
    expect(compilePrompt(task, job, { lang: 'en', network: true })).toContain('## Network access');
    expect(compilePrompt(task, job, { lang: 'en', resumed: true, network: true })).toContain(
      '## Network access',
    );
    // İstenmiş ama uygulanmıyor (ör. devredilen işçi): işçiye ağ açık denmez.
    expect(compilePrompt(task, job, { lang: 'tr' })).not.toContain('## Ağ izni');
    expect(compilePrompt(task, job, { lang: 'en', network: true })).toContain(
      'replaces the network rule in Boundaries',
    );
  });

  it('her iş için olay; uygulanamıyorsa uyarı', async () => {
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
    const run = async (
      worker: string,
      workspace: 'shared' | 'readonly',
      role: 'implementation' | 'analysis' = 'implementation',
    ) => {
      const d = await svc.jobDispatch({
        taskId: task.task_id,
        role,
        instructions: '[fake:ok]',
        worker,
        workspace,
        inputs: { network: true },
      });
      await svc.jobWait([d.job_id], 30);
      const ev = store.listEvents(d.job_id).find((e) => e.type === 'network')?.summary;
      return { d, ev };
    };
    const a = await run('fake', 'shared');
    expect(a.d.warnings.join(' ')).toMatch(/network|ağ/i);
    expect(a.ev).toBe('requested-not-applied');
    const b = await run('netw', 'shared');
    expect(b.ev).toBe('enabled');
    // Düzeltme işi isteği devralır ve kendi kaydını alır.
    const fix = await svc.jobRequestChanges(b.d.job_id, [
      { severity: 'low', title: 'x', file: null, line: null, evidence: 'y' },
    ]);
    const fixId = (fix as { job_id: string }).job_id;
    await svc.jobWait([fixId], 30);
    expect(store.mustGetJob(fixId).inputs.network).toBe(true);
    expect(store.listEvents(fixId).find((e) => e.type === 'network')?.summary).toBe('enabled');
    const c = await run('netw', 'readonly', 'analysis');
    expect(c.ev).toBe('requested-not-applied');
    expect(c.d.warnings.join(' ')).toMatch(/network|ağ/i);
  });
});
