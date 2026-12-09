import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakeAdapter } from '../../src/adapters/fake.js';
import type { AdapterRegistry } from '../../src/adapters/registry.js';
import { git, headSha } from '../../src/git/git.js';
import { captureReviewScope, confirmReviewScope } from '../../src/governance/review-scope.js';
import { compilePrompt } from '../../src/core/prompt.js';
import { recordMergeAuthorization } from '../../src/governance/operations.js';
import { readReviewLedger, sha256 } from '../../src/governance/review-ledger.js';
import { AnaforService, inProcessLauncher } from '../../src/server/service.js';
import { Store } from '../../src/store/store.js';
import { tempDir } from '../helpers.js';

const commit = (dir: string, msg: string) =>
  git(dir, ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qam', msg]);

/** main: init; feat: main + bir commit (PR başı). */
function initRepo(dir: string): { main: string; head: string } {
  git(dir, ['init', '-q', '-b', 'main']);
  writeFileSync(join(dir, 'README.md'), '# t\n');
  writeFileSync(join(dir, '.gitignore'), '.anafor/\n');
  git(dir, ['add', '-A']);
  commit(dir, 'init');
  const main = headSha(dir)!;
  git(dir, ['checkout', '-q', '-b', 'feat']);
  writeFileSync(join(dir, 'README.md'), '# t\nchange\n');
  commit(dir, 'feat');
  return { main, head: headSha(dir)! };
}

describe('inceleme kapsamı (#136 F1/F2): incelenen ağaç başta okunur, sonda doğrulanır', () => {
  let t: ReturnType<typeof tempDir>;
  let shas: { main: string; head: string };
  beforeEach(() => {
    t = tempDir();
    shas = initRepo(t.dir);
  });
  afterEach(() => t.cleanup());

  it('temiz ağaç: HEAD ve review_base birleştirme tabanı kaydedilir, doğrulanır', () => {
    const s = captureReviewScope(t.dir, 'main', null);
    expect(s).toMatchObject({ head: shas.head, base: shas.main, base_source: 'main', clean: true });
    expect(confirmReviewScope(t.dir, s).verified).toBe(true);
  });

  it('başta commit edilmemiş değişiklik varsa doğrulanmaz (inceleyici başka ağaç okur)', () => {
    writeFileSync(join(t.dir, 'README.md'), '# temiz görünen sürüm\n');
    const s = captureReviewScope(t.dir, 'main', null);
    expect(s.clean).toBe(false);
    const c = confirmReviewScope(t.dir, s);
    expect(c.verified).toBe(false);
    expect(c.invalid_reason).toMatch(/commit edilmemiş/);
  });

  it('iş sırasında yeni commit ya da değişiklik kapsamı geçersiz kılar', () => {
    const s = captureReviewScope(t.dir, 'main', null);
    writeFileSync(join(t.dir, 'README.md'), '# sonradan\n');
    expect(confirmReviewScope(t.dir, s).invalid_reason).toMatch(/iş sırasında commit edilmemiş/);
    commit(t.dir, 'sonradan');
    expect(confirmReviewScope(t.dir, s).invalid_reason).toMatch(/HEAD iş sırasında değişti/);
  });

  it('.anafor/ altındaki durum dosyaları ağacı kirletmez (yok sayılmasa bile)', () => {
    writeFileSync(join(t.dir, '.gitignore'), '');
    commit(t.dir, 'ignore yok');
    mkdirSync(join(t.dir, '.anafor'), { recursive: true });
    writeFileSync(join(t.dir, '.anafor', 'state.txt'), 'x');
    expect(captureReviewScope(t.dir, 'main', null).clean).toBe(true);
    writeFileSync(join(t.dir, 'other.txt'), 'x');
    expect(captureReviewScope(t.dir, 'main', null).clean).toBe(false);
    // İzlenen .anafor/ dosyasındaki değişiklik ağacı kirletir (yalnız izlenmeyenler hariç).
    git(t.dir, ['clean', '-qf', 'other.txt']);
    git(t.dir, ['add', '-f', '.anafor/state.txt']);
    commit(t.dir, 'izlenen anafor');
    writeFileSync(join(t.dir, '.anafor', 'state.txt'), 'y');
    expect(captureReviewScope(t.dir, 'main', null).clean).toBe(false);
  });

  it('taban bilinmiyorsa ya da ref güvensizse kapsam doğrulanmaz', () => {
    const none = captureReviewScope(t.dir, undefined, null);
    expect(none.base).toBeNull();
    expect(confirmReviewScope(t.dir, none).invalid_reason).toMatch(/tabanı bilinmiyor/);
    expect(captureReviewScope(t.dir, '--output=x', null).base).toBeNull();
    expect(captureReviewScope(t.dir, 'main..feat', null).base).toBeNull();
    expect(captureReviewScope(t.dir, 'yok-boyle-dal', null).base).toBeNull();
    // Hedefli incelemede hedef işin tabanı kullanılır.
    expect(captureReviewScope(t.dir, undefined, shas.main)).toMatchObject({
      base: shas.main,
      base_source: 'target',
    });
  });
});

describe('inceleme işi kapsamı servis üzerinden (#136)', () => {
  let t: ReturnType<typeof tempDir>;
  let store: Store;
  let svc: AnaforService;
  let shas: { main: string; head: string };
  const adapters: AdapterRegistry = new Map([
    ['fake', new FakeAdapter()],
    ['codex', new FakeAdapter()],
  ]);

  beforeEach(() => {
    t = tempDir();
    shas = initRepo(t.dir);
    writeFileSync(
      join(t.dir, 'anafor.config.json'),
      JSON.stringify({ review: { require_for: 'none' } }),
    );
    git(t.dir, ['add', '-A']);
    commit(t.dir, 'config');
    shas.head = headSha(t.dir)!;
    store = new Store(t.dir);
    svc = new AnaforService(store, adapters, inProcessLauncher(adapters), 'fake');
  });
  afterEach(() => {
    store.close();
    t.cleanup();
  });

  const review = async () => {
    const task = svc.taskCreate({ title: 'r', objective: 'x' });
    const d = await svc.jobDispatch({
      taskId: task.task_id,
      role: 'review',
      instructions: '[fake:ok]',
      inputs: { reviewBase: 'main' },
    });
    const w = await svc.jobWait([d.job_id], 30);
    expect(w.finished[0]?.state).toBe('needs_review');
    return d.job_id;
  };

  it('inceleme sırasında çalışma alanına yazılırsa kapsam doğrulanmaz', async () => {
    // Sahte işçi her işte FAKE_OUTPUT.txt yazar: incelenen ağaç değişti.
    const job = store.mustGetJob(await review());
    expect(job.reviewScope).toMatchObject({ head: shas.head, clean: true, verified: false });
    expect(job.reviewScope?.invalid_reason).toMatch(/iş sırasında commit edilmemiş/);
  });

  it('review_base ile inceleme: kapsam iş başında kaydedilir, sonda doğrulanır, aralık prompt’ta', async () => {
    writeFileSync(join(t.dir, '.gitignore'), '.anafor/\nFAKE_OUTPUT.txt\n');
    commit(t.dir, 'ignore fake');
    shas.head = headSha(t.dir)!;
    const jobId = await review();
    const job = store.mustGetJob(jobId);
    expect(job.reviewScope).toMatchObject({
      head: shas.head,
      base: shas.main,
      clean: true,
      verified: true,
    });
    const prompt = readFileSync(join(store.paths.jobDir(jobId), 'prompt.md'), 'utf8');
    expect(prompt).toContain(`${shas.main.slice(0, 12)}...${shas.head.slice(0, 12)}`);
    expect(prompt).toContain('README.md');
  });

  it('review_base yalnız inceleme işinde ve güvenli ref olarak kabul edilir', async () => {
    const task = svc.taskCreate({ title: 'r', objective: 'x' });
    await expect(
      svc.jobDispatch({
        taskId: task.task_id,
        role: 'implementation',
        instructions: '[fake:ok]',
        inputs: { reviewBase: 'main' },
      }),
    ).rejects.toThrow(/review_base/);
    await expect(
      svc.jobDispatch({
        taskId: task.task_id,
        role: 'review',
        instructions: '[fake:ok]',
        inputs: { reviewBase: '--upload-pack=x' },
      }),
    ).rejects.toThrow(/review_base/);
  });

  it('worktree’de inceleme: kapsam doğrulanır; önceki inceleme bulguları prompt’ta', async () => {
    writeFileSync(join(t.dir, '.gitignore'), '.anafor/\nFAKE_OUTPUT.txt\n');
    commit(t.dir, 'ignore fake');
    shas.head = headSha(t.dir)!;
    const task = svc.taskCreate({ title: 'r', objective: 'x' });
    const first = await svc.jobDispatch({
      taskId: task.task_id,
      role: 'review',
      instructions: '[fake:ok]',
      workspace: 'worktree',
      inputs: { reviewBase: 'main' },
    });
    await svc.jobWait([first.job_id], 30);
    const j1 = store.mustGetJob(first.job_id);
    expect(j1.workspaceMode).toBe('worktree');
    expect(j1.workdir).not.toBe(t.dir);
    expect(j1.reviewScope).toMatchObject({ head: shas.head, base: shas.main, verified: true });
    const second = await svc.jobDispatch({
      taskId: task.task_id,
      role: 'review',
      instructions: '[fake:ok]',
      workspace: 'worktree',
      inputs: { reviewBase: 'main', priorJobIds: [first.job_id] },
    });
    await svc.jobWait([second.job_id], 30);
    // Önceki bulgular inceleme prompt'una girer; diğer rollerde girmez.
    const j2 = store.mustGetJob(second.job_id);
    const t2 = store.mustGetTask(task.task_id);
    const prior = [
      { severity: 'high' as const, title: 'Eski bulgu', file: null, line: null, evidence: 'kanıt' },
    ];
    const reviewPrompt = compilePrompt(t2, j2, { priorFindings: prior, lang: 'tr' });
    expect(reviewPrompt).toContain('## Önceki incelemelerin bulguları');
    expect(reviewPrompt).toContain('[high] Eski bulgu');
    const implPrompt = compilePrompt(
      t2,
      { ...j2, role: 'implementation' },
      { priorFindings: prior },
    );
    expect(implPrompt).not.toContain('Eski bulgu');
    expect(store.mustGetJob(second.job_id).inputs.priorJobIds).toEqual([first.job_id]);
  });

  it('prior_job_ids yalnız inceleme işinde ve var olan inceleme işleriyle', async () => {
    const task = svc.taskCreate({ title: 'r', objective: 'x' });
    await expect(
      svc.jobDispatch({
        taskId: task.task_id,
        role: 'review',
        instructions: '[fake:ok]',
        inputs: { priorJobIds: ['J-yok'] },
      }),
    ).rejects.toThrow(/prior_job_ids/);
    await expect(
      svc.jobDispatch({
        taskId: task.task_id,
        role: 'implementation',
        instructions: '[fake:ok]',
        inputs: { priorJobIds: [] },
      }),
    ).rejects.toThrow(/prior_job_ids/);
  });

  // İnceleme geçmişi zincirli denetim kaydına yazılır (#136).
  it('biten ve iptal edilen inceleme denetim kaydına yazılır; zincir sağlam', async () => {
    const task = svc.taskCreate({ title: 'r', objective: 'x' });
    const done = await svc.jobDispatch({
      taskId: task.task_id,
      role: 'review',
      instructions: '[fake:ok]',
      workspace: 'worktree',
      inputs: { reviewBase: 'main' },
    });
    await svc.jobWait([done.job_id], 30);
    const slow = await svc.jobDispatch({
      taskId: task.task_id,
      role: 'review',
      instructions: '[fake:slow]',
      workspace: 'worktree',
      newSession: true,
      inputs: { reviewBase: 'main' },
    });
    for (let i = 0; i < 100 && store.mustGetJob(slow.job_id).state !== 'running'; i++)
      await new Promise((r) => setTimeout(r, 50));
    svc.jobCancel(slow.job_id, 'deneme');
    await svc.jobWait([slow.job_id], 30);
    for (
      let i = 0;
      i < 100 &&
      readReviewLedger(store.paths.auditDir).outcomes.get(slow.job_id)?.state !== 'cancelled';
      i++
    )
      await new Promise((r) => setTimeout(r, 50));
    const ledger = readReviewLedger(store.paths.auditDir);
    expect(ledger.intact).toBe(true);
    expect(ledger.outcomes.get(done.job_id)).toMatchObject({
      state: 'needs_review',
      head: shas.head,
      worker: 'fake',
    });
    expect(ledger.outcomes.get(slow.job_id)).toMatchObject({ state: 'cancelled', rank: -1 });
    expect(ledger.outcomes.get(done.job_id)?.dispatch_sha256).toMatch(/^[0-9a-f]{64}$/);
    // Her inceleme başlarken de kayda geçer (bitiş kaydı düşmese de geçmişte kalır).
    const file = readFileSync(join(store.paths.auditDir, 'operations.jsonl'), 'utf8');
    expect(file).toContain(`"kind":"review-started"`);
    expect(sha256('x')).toHaveLength(64);
  });

  it('retry_reason yalnız prior_job_ids verilen inceleme işinde', async () => {
    const task = svc.taskCreate({ title: 'r', objective: 'x' });
    await expect(
      svc.jobDispatch({
        taskId: task.task_id,
        role: 'review',
        instructions: '[fake:ok]',
        inputs: { retryReason: 'limit' },
      }),
    ).rejects.toThrow(/retry_reason/);
  });

  it('yetki kaydındaki yeniden denetlenen işler kapanmış sayılır', () => {
    recordMergeAuthorization(
      store.paths.auditDir,
      { task_id: 't1' },
      { pr: 1, state: 'OPEN', base: 'main', head: shas.head, required: [], checks: {} },
      { projectId: store.paths.projectId },
      { job_id: 'J1', rechecked: ['J0'] },
    );
    const ledger = readReviewLedger(store.paths.auditDir);
    expect(ledger.closed.has('J0')).toBe(true);
    expect(ledger.intact).toBe(true);
  });
});
