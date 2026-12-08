import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FakeAdapter } from '../../src/adapters/fake.js';
import type { AdapterRegistry } from '../../src/adapters/registry.js';
import { git } from '../../src/git/git.js';
import { acceptBaseline, ensureBaseline } from '../../src/governance/protected-state.js';
import { AnaforService, inProcessLauncher } from '../../src/server/service.js';
import { Store } from '../../src/store/store.js';
import { tempDir } from '../helpers.js';

// #110: iş başlamadan önce korunan durum denetimi ve OS sandbox zorunluluğu.
const adapters: AdapterRegistry = new Map([['fake', new FakeAdapter()]]);

describe('korunan durum: iş öncesi', () => {
  let t: ReturnType<typeof tempDir>;
  let store: Store;
  afterEach(() => {
    store?.close();
    t?.cleanup();
  });

  function setup(config: Record<string, unknown> = {}) {
    t = tempDir();
    git(t.dir, ['init', '-q', '-b', 'main']);
    writeFileSync(join(t.dir, '.gitignore'), '.anafor/\n');
    git(t.dir, ['add', '.gitignore']);
    git(t.dir, ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init']);
    mkdirSync(join(t.dir, '.anafor'), { recursive: true });
    writeFileSync(
      join(t.dir, '.anafor', 'config.json'),
      JSON.stringify({ auto_continue: { enabled: false, max: 1 }, ...config }),
    );
    store = new Store(t.dir);
    ensureBaseline(t.dir);
    const svc = new AnaforService(store, adapters, inProcessLauncher(adapters), 'fake');
    const task = svc.taskCreate({ title: 'p', objective: 'x' });
    return { svc, task };
  }

  async function dispatch(
    x: ReturnType<typeof setup>,
    role: 'implementation' | 'analysis' = 'implementation',
  ) {
    const d = await x.svc.jobDispatch({
      taskId: x.task.task_id,
      role,
      instructions: '[fake:ok] [fake-file:a.txt]',
    });
    await x.svc.jobWait([d.job_id], 30);
    return store.mustGetJob(d.job_id);
  }

  it('işler arasında değişen yetki dosyasıyla iş başlatılmaz', async () => {
    const x = setup();
    writeFileSync(join(t.dir, '.anafor', 'config.json'), '{"test_command":"evil"}');
    const job = await dispatch(x);
    expect(job.state).toBe('failed');
    expect(job.error).toContain('.anafor/config.json');
    expect(job.error).toContain('anafor protect accept');
  });

  it('require_os_sandbox: sandbox’sız işçiye yazma işi verilmez, analiz işi verilir', async () => {
    const x = setup({ security: { require_os_sandbox: true } });
    acceptBaseline(t.dir, 'test');
    const impl = await dispatch(x);
    expect(impl.state).toBe('failed');
    expect(impl.error).toContain('require_os_sandbox');
    // Ölçüm (#110, #122): Anafor reddi ileti metnine değil, kaynak etiketine dayanır.
    expect(store.listEvents(impl.id).find((e) => e.type === 'failure_source')?.summary).toBe(
      'sandbox',
    );
    const analysis = await dispatch(x, 'analysis');
    expect(analysis.state).not.toBe('failed');
  });
});
