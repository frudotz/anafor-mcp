import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FakeAdapter } from '../../src/adapters/fake.js';
import type { AdapterRegistry } from '../../src/adapters/registry.js';
import { upsertEntry } from '../../src/extensions/registry.js';
import { git } from '../../src/git/git.js';
import { ensureBaseline } from '../../src/governance/protected-state.js';
import { AnaforService, inProcessLauncher } from '../../src/server/service.js';
import { Store } from '../../src/store/store.js';
import { tempDir } from '../helpers.js';

// #108: advise modu dağıtımda `capabilities` olayı yazar; off modunda hiç çalışmaz.
const adapters: AdapterRegistry = new Map([['fake', new FakeAdapter()]]);

describe('yetenek çözümleyici: advise', () => {
  let t: ReturnType<typeof tempDir>;
  let store: Store;
  afterEach(() => {
    store?.close();
    t?.cleanup();
  });

  async function run(mode: 'off' | 'advise') {
    t = tempDir();
    git(t.dir, ['init', '-q', '-b', 'main']);
    writeFileSync(join(t.dir, '.gitignore'), '.anafor/\n');
    git(t.dir, ['add', '.gitignore']);
    git(t.dir, ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init']);
    mkdirSync(join(t.dir, '.anafor'), { recursive: true });
    writeFileSync(
      join(t.dir, '.anafor', 'config.json'),
      JSON.stringify({
        auto_continue: { enabled: false, max: 1 },
        extensions: { capabilities: { mode } },
      }),
    );
    upsertEntry(t.dir, {
      name: 'sec',
      kind: 'skill',
      scope: 'project',
      source: '.',
      sha256: 'abc',
      scanner: 'skillspector',
      score: 0,
      severity: 'LOW',
      recommendation: 'SAFE',
      decision: 'allow',
      scanned_at: '2026-12-01T00:00:00Z',
      capability: {
        benefit: 'unmeasured',
        default: 'on-demand',
        gate: 'none',
        signatures: [{ keywords: ['security'], strength: 'strong' }],
      },
    });
    store = new Store(t.dir);
    ensureBaseline(t.dir);
    const svc = new AnaforService(store, adapters, inProcessLauncher(adapters), 'fake');
    const task = svc.taskCreate({ title: 'security review', objective: 'x' });
    const d = await svc.jobDispatch({
      taskId: task.task_id,
      role: 'analysis',
      instructions: '[fake:ok]',
    });
    await svc.jobWait([d.job_id], 30);
    return store.listEvents(d.job_id).filter((e) => e.type === 'capabilities');
  }

  it('advise: karar olaya yazılır', async () => {
    const ev = await run('advise');
    expect(ev).toHaveLength(1);
    expect(ev[0]!.summary).toContain('enabled: sec');
  });

  it('off: olay yok', async () => {
    expect(await run('off')).toHaveLength(0);
  });
});
