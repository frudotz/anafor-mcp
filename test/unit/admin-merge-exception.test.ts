import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  adminMergeReasons,
  authorizeOperation,
  recordMergeAuthorization,
  reviewJobReasons,
  reviewOutcomeOf,
  reviewResultRank,
  recordOperation,
  type AuthorizeContext,
  type OperationInput,
  type ReviewJobView,
} from '../../src/governance/operations.js';
import { defaultPolicy, type OperationPolicy } from '../../src/governance/policy.js';
import type { ReviewLedger, ReviewOutcome } from '../../src/governance/review-ledger.js';
import type { Provider } from '../../src/governance/independence.js';
import { tempDir } from '../helpers.js';
import { fakeGh } from './gh-fake.js';

const HEAD = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const BASE = 'b'.repeat(40);
const SCOPE = { head: HEAD, base: BASE, clean: true, verified: true };
const INSTR = 'PR #1 incelemesi';
const C1 = 'c'.repeat(40);
const ACTIVE = new Set(['queued', 'starting', 'running', 'validating']);
const outcome = (j: ReviewJobView, over: Partial<ReviewOutcome> = {}): ReviewOutcome => ({
  ...reviewOutcomeOf({ ...j, instructions: j.instructions ?? INSTR }),
  ...over,
});
const ledgerOf = (outs: ReviewOutcome[], closed: string[] = [], intact = true): ReviewLedger => ({
  intact,
  broken: intact ? [] : [3],
  outcomes: new Map(outs.map((o) => [o.job_id, o])),
  closed: new Set(closed),
  commits: new Map([['t1', new Set([C1])]]),
});
/** Test sağlayıcıları (#137): gerçek eşlemenin yanında testlerin adlandırdığı işçiler. */
const PROV: Record<string, Provider> = {
  codex: 'openai',
  'independent-reviewer': 'openai',
  gemini: 'google',
  antigravity: 'google',
  cirak: 'anthropic',
};
const provider = (j: { worker: string }) => PROV[j.worker] ?? null;
/** Başlamış ve bitmiş inceleme işlerinin denetim kaydı (çalışma zamanının yazdığı gibi). */
const ledgerFor = (jobs: ReviewJobView[]) =>
  ledgerOf(
    jobs
      .filter((j) => j.role === 'review' && j.reviewScope && !ACTIVE.has(j.state))
      .map((j) => outcome(j)),
  );
const WT = (id: string) => ({
  workspaceMode: 'worktree',
  workdir: `/wt/${id}`,
  startedAt: '2026-12-09T10:00:00Z',
  endedAt: '2026-12-09T10:10:00Z',
});

describe('yönetici birleştirme istisnası', () => {
  let t: ReturnType<typeof tempDir>;
  let policy: OperationPolicy;
  let ctx: AuthorizeContext;
  let job: ReviewJobView;

  beforeEach(() => {
    t = tempDir();
    mkdirSync(join(t.dir, 'evidence'));
    for (const f of ['tests.txt', 'scan.txt']) writeFileSync(join(t.dir, 'evidence', f), 'ok\n');
    writeFileSync(
      join(t.dir, 'evidence', 'review.md'),
      `Reviewed commit ${HEAD.slice(0, 7)}\nVERDICT: approve\nUnresolved max severity: low\n`,
    );
    job = {
      id: 'J1',
      taskId: 't1',
      role: 'review',
      worker: 'independent-reviewer',
      state: 'needs_review',
      baseSha: HEAD,
      instructions: INSTR,
      ...WT('J1'),
      reviewScope: { ...SCOPE },
      result: {
        status: 'completed',
        review: { level: 'standard', findings: [{ severity: 'low' }] },
      },
    };
    policy = {
      ...defaultPolicy('p1'),
      allowed_merge_branches: ['main'],
      admin_merge_exception: {
        enabled: true,
        repository: 'owner/repo',
        base_branches: ['main'],
        bypass: 'required_human_review',
        max_unresolved_severity: 'medium',
        decision_ref: 'ADR-0025',
        manager_provider: 'anthropic',
      },
    };
    ctx = {
      root: t.dir,
      projectId: 'p1',
      policy,
      checkpoint: {
        project_id: 'p1',
        task_id: 't1',
        branch: 'feat/x',
        is_clean: true,
        created_at: new Date().toISOString(),
      } as AuthorizeContext['checkpoint'],
      lastImplementationAt: null,
      github: fakeGh(HEAD),
      jobs: () => [job],
      reviewLedger: () => ledgerFor([job]),
      reviewMergeBase: () => BASE,
      provider,
      prCommits: () => [C1],
    };
  });
  afterEach(() => t.cleanup());

  const input = (over: Partial<OperationInput> = {}): OperationInput => ({
    operation: 'merge',
    reason: 'İnsan inceleyici yok; kontrollü istisna',
    task_id: 't1',
    actor: 'claude-manager',
    checkpoint: 'cp',
    test_evidence: 'evidence/tests.txt',
    sensitive_scan_evidence: 'evidence/scan.txt',
    tests_passed: true,
    user_changes_preserved: true,
    sensitive_scan_clean: true,
    branch: 'feat/x',
    base_branch: 'main',
    commit_hash: HEAD,
    ci_passed: true,
    review_completed: true,
    branch_protection_satisfied: true,
    post_merge_validation_plan: 'main CI izlenir',
    admin_override: true,
    repository: 'owner/repo',
    reviewer: 'independent-reviewer',
    review_job_id: 'J1',
    independent_review_evidence: 'evidence/review.md',
    reviewed_commit: HEAD,
    unresolved_max_severity: 'low',
    pr_number: 7,
    ...over,
  });

  it('tüm koşullar sağlanınca yetkili', () => {
    expect(authorizeOperation(input(), ctx)).toEqual([]);
  });

  it('politikada istisna yoksa veya kapalıysa ret', () => {
    policy.admin_merge_exception!.enabled = false;
    expect(authorizeOperation(input(), ctx).join()).toMatch(/kapalı/);
    delete policy.admin_merge_exception;
    expect(authorizeOperation(input(), ctx).join()).toMatch(/kapalı/);
  });

  it('başka depo veya hedef dal reddedilir', () => {
    expect(adminMergeReasons(input({ repository: 'owner/other' }), ctx).join()).toMatch(/Depo/);
    expect(adminMergeReasons(input({ base_branch: 'release' }), ctx).join()).toMatch(/Hedef dal/);
  });

  it('inceleyici bağımsız olmalı ve kanıt dosyası bulunmalı', () => {
    expect(adminMergeReasons(input({ reviewer: 'Claude-Manager' }), ctx).join()).toMatch(
      /bağımsız/,
    );
    expect(adminMergeReasons(input({ reviewer: '' }), ctx).join()).toMatch(/inceleyici/);
    expect(
      adminMergeReasons(input({ independent_review_evidence: 'evidence/yok.md' }), ctx).join(),
    ).toMatch(/inceleme kanıtı/);
  });

  it('inceleme sonrası kod değiştiyse (commit farklı) ret', () => {
    expect(adminMergeReasons(input({ reviewed_commit: 'ffffffffffffffff' }), ctx).join()).toMatch(
      /tekrarlanmalı/,
    );
    expect(adminMergeReasons(input({ reviewed_commit: HEAD.slice(0, 7) }), ctx)).toEqual([]);
    for (const short of ['a', 'a1b2', 'a1b2c3'])
      expect(adminMergeReasons(input({ reviewed_commit: short }), ctx).join(), short).toMatch(
        /tekrarlanmalı/,
      );
  });

  it('inceleyici görevde kod geliştiren işçi ya da onun takma adı olamaz', () => {
    const c = { ...ctx, developers: ['codex', 'cirak'] };
    for (const reviewer of ['codex', ' CODEX ', 'codex-2', 'cirak'])
      expect(adminMergeReasons(input({ reviewer }), c).join(), reviewer).toMatch(/bağımsız/);
    expect(adminMergeReasons(input(), c)).toEqual([]);
  });

  it('inceleme kanıtı incelenen commit ve seviyeyi içermeli, başka kanıt dosyası olamaz', () => {
    writeFileSync(join(t.dir, 'evidence', 'other.md'), 'genel not\n');
    const r = adminMergeReasons(input({ independent_review_evidence: 'evidence/other.md' }), ctx);
    expect(r.join()).toMatch(/commit/);
    expect(r.join()).toMatch(/seviyesini/);
    expect(
      adminMergeReasons(input({ independent_review_evidence: 'evidence/tests.txt' }), ctx).join(),
    ).toMatch(/ayrı bir dosya/);
  });

  it('bozuk politika bloğu reddedilir', () => {
    const good = policy.admin_merge_exception!;
    for (const bad of [
      { max_unresolved_severity: undefined },
      { max_unresolved_severity: 'critical' },
      { max_unresolved_severity: 'HIGH' },
      { max_unresolved_severity: 'toString' },
      { max_unresolved_severity: 'constructor' },
      { base_branches: undefined },
      { repository: '' },
      { bypass: 'status_checks' },
    ]) {
      policy.admin_merge_exception = { ...good, ...bad } as never;
      expect(
        adminMergeReasons(input({ unresolved_max_severity: 'critical' }), ctx).join(),
        JSON.stringify(bad),
      ).toMatch(/biçimi geçersiz/);
    }
  });

  it('çözülmemiş yüksek veya kritik bulgu varsa ret; seviye zorunlu', () => {
    expect(adminMergeReasons(input({ unresolved_max_severity: 'high' }), ctx).join()).toMatch(
      /high/,
    );
    expect(adminMergeReasons(input({ unresolved_max_severity: 'critical' }), ctx)).not.toEqual([]);
    writeFileSync(
      join(t.dir, 'evidence', 'review.md'),
      `Reviewed commit ${HEAD.slice(0, 7)}\nUnresolved max severity: medium\n`,
    );
    expect(adminMergeReasons(input({ unresolved_max_severity: 'medium' }), ctx)).toEqual([]);
    expect(adminMergeReasons(input({ unresolved_max_severity: undefined }), ctx).join()).toMatch(
      /seviyesi/,
    );
  });

  it('işçi süreci yönetici birleştirmesi yapamaz', () => {
    expect(adminMergeReasons(input(), { ...ctx, workerProcess: true }).join()).toMatch(/İşçiler/);
  });

  it('istisna diğer kapıları atlamaz: CI, dal koruması, allowed_merge_branches', () => {
    const r = authorizeOperation(
      input({ ci_passed: false, branch_protection_satisfied: false }),
      ctx,
    ).join();
    expect(r).toMatch(/CI/);
    expect(r).toMatch(/Dal koruması/);
    policy.allowed_merge_branches = [];
    expect(authorizeOperation(input(), ctx).join()).toMatch(/allowed_merge_branches/);
  });

  it('başarılı yönetici birleştirme kaydı gerekçe, inceleme ve test kanıtı içerir', () => {
    const audit = join(t.dir, 'audit');
    expect(() =>
      recordOperation(
        audit,
        { ...input({ reviewer: '' }), outcome: 'succeeded', result_summary: 'merged' },
        { root: t.dir, projectId: 'p1' },
      ),
    ).toThrow(/Yönetici birleştirme kaydı/);
    for (const over of [
      { unresolved_max_severity: undefined },
      { unresolved_max_severity: 'high' as const },
      { independent_review_evidence: 'evidence/yok.md' },
      { reviewed_commit: 'a1' },
    ])
      expect(() =>
        recordOperation(
          audit,
          { ...input(over), outcome: 'succeeded', result_summary: 'merged' },
          { root: t.dir, projectId: 'p1' },
        ),
      ).toThrow(/Yönetici birleştirme kaydı/);
    // #134 M3: GitHub doğrulamalı yetki kaydı olmadan ya da farklı HEAD ile kayıt reddedilir.
    const ok = { ...input(), outcome: 'succeeded' as const, result_summary: 'merged' };
    expect(() => recordOperation(audit, ok, { root: t.dir, projectId: 'p1' })).toThrow(
      /match-head-commit/,
    );
    const facts = {
      pr: 7,
      state: 'OPEN',
      base: 'main',
      head: HEAD,
      required: ['check'],
      checks: { check: 'success' },
    };
    recordMergeAuthorization(audit, { task_id: 'other-task' }, facts, { projectId: 'p1' });
    expect(() => recordOperation(audit, ok, { root: t.dir, projectId: 'p1' })).toThrow(
      /match-head-commit/,
    );
    recordMergeAuthorization(audit, ok, { ...facts, head: 'f'.repeat(40) }, { projectId: 'p1' });
    expect(() => recordOperation(audit, ok, { root: t.dir, projectId: 'p1' })).toThrow(
      /match-head-commit/,
    );
    recordMergeAuthorization(audit, ok, facts, { projectId: 'p1' });
    expect(() =>
      recordOperation(
        audit,
        { ...ok, commit_hash: HEAD.slice(0, 7) },
        { root: t.dir, projectId: 'p1' },
      ),
    ).toThrow(/match-head-commit/);
    recordOperation(
      audit,
      { ...input(), outcome: 'succeeded', result_summary: 'merged', reference: 'https://x/pr/1' },
      { root: t.dir, projectId: 'p1' },
    );
    // L-a: yetki tek kullanımlık; aynı yetkiyle ikinci birleştirme kaydı reddedilir.
    expect(() => recordOperation(audit, ok, { root: t.dir, projectId: 'p1' })).toThrow(
      /match-head-commit/,
    );
    const lines = readFileSync(join(audit, 'operations.jsonl'), 'utf8').trim().split(/\r?\n/);
    expect(JSON.parse(lines[0]!)).toMatchObject({
      kind: 'merge-authorization',
      github: { head: HEAD },
    });
    const rec = JSON.parse(lines[lines.length - 1]!);
    expect(rec).toMatchObject({
      admin_override: true,
      reviewer: 'independent-reviewer',
      independent_review_evidence: 'evidence/review.md',
      reviewed_commit: HEAD,
      test_evidence: 'evidence/tests.txt',
      unresolved_max_severity: 'low',
    });
  });

  it('istisnasız normal birleştirme davranışı değişmez', () => {
    const plain = input({ admin_override: undefined });
    expect(authorizeOperation(plain, ctx)).toEqual([]);
    delete policy.admin_merge_exception;
    expect(authorizeOperation(plain, ctx)).toEqual([]);
  });
});

describe('inceleme bir Anafor inceleme işinden gelir (#119 adım 3, #136)', () => {
  const base = (over: Partial<ReviewJobView> = {}): ReviewJobView => ({
    id: 'J1',
    taskId: 't1',
    role: 'review',
    worker: 'codex',
    state: 'needs_review',
    baseSha: BASE,
    instructions: INSTR,
    ...WT(over.id ?? 'J1'),
    reviewScope: { ...SCOPE },
    inputs: {},
    result: { status: 'completed', review: { level: 'standard', findings: [{ severity: 'low' }] } },
    ...over,
  });
  const high = (id: string, over: Partial<ReviewJobView> = {}, sev = 'high') =>
    base({
      id,
      worker: 'antigravity',
      ...over,
      result: { status: 'completed', review: { level: 'standard', findings: [{ severity: sev }] } },
    });
  const OLD = 'e'.repeat(40);
  const run = (
    jobs: ReviewJobView | null | ReviewJobView[],
    over: Partial<OperationInput> = {},
    ctxOver: Partial<AuthorizeContext> = {},
    maxAllowed: 'none' | 'low' | 'medium' = 'medium',
  ) => {
    const list = jobs === null ? [] : Array.isArray(jobs) ? jobs : [jobs];
    return reviewJobReasons(
      {
        operation: 'merge',
        reason: 'x',
        task_id: 't1',
        actor: 'claude',
        commit_hash: HEAD,
        review_job_id: 'J1',
        reviewer: 'codex',
        unresolved_max_severity: 'low',
        ...over,
      } as OperationInput,
      {
        root: '.',
        projectId: 'p1',
        policy: { admin_merge_exception: { manager_provider: 'anthropic' } } as OperationPolicy,
        checkpoint: null,
        lastImplementationAt: null,
        developers: ['cirak'],
        provider,
        prCommits: () => [C1],
        jobs: () => list,
        reviewLedger: () => ledgerFor(list),
        reviewMergeBase: () => BASE,
        isAncestor: () => false,
        prFiles: () => ['src/a.ts'],
        ...ctxOver,
      },
      maxAllowed,
    ).join(' ');
  };

  it('uygun iş: ret yok', () => expect(run(base())).toBe(''));

  it('iş kimliği zorunlu; bulunamayan, başka göreve ait ya da inceleme olmayan iş ret', () => {
    expect(run(base(), { review_job_id: undefined })).toMatch(/review_job_id gerekli/);
    expect(run(null)).toMatch(/bulunamadı/);
    expect(run(base({ taskId: 't2' }))).toMatch(/bulunamadı/);
    expect(run(base({ role: 'implementation' }))).toMatch(/inceleme işi değil/);
  });

  it('tamamlanmamış ya da sonuçsuz iş ret', () => {
    expect(run(base({ state: 'cancelled' }))).toMatch(/tamamlanmamış/);
    expect(run(base({ result: null }))).toMatch(/inceleme sonucu yok/);
    const none = base();
    none.result!.review.level = 'none';
    expect(run(none)).toMatch(/inceleme sonucu yok/);
  });

  it('geliştirici ya da birleştiren işçi inceleyemez; beyan edilen inceleyici iş işçisi olmalı', () => {
    expect(run(base({ worker: 'cirak' }), { reviewer: 'cirak' })).toMatch(/bağımsız olmalı/);
    expect(run(base({ worker: 'claude-sub' }), { reviewer: 'claude-sub' })).toMatch(
      /bağımsız olmalı/,
    );
    expect(run(base(), { reviewer: 'someone' })).toMatch(/inceleme işinin işçisi/);
  });

  // F1/F2: kanıt tam olarak incelenen commit'e bağlıdır; sonradan gelen değişiklik geçersiz kılar.
  it('kapsam kaydı yoksa ya da başka HEAD incelendiyse ret (dispatch tabanı kanıt değildir)', () => {
    expect(run(base({ reviewScope: null, baseSha: HEAD }))).toMatch(/ağaç kaydı yok/);
    expect(run(base({ reviewScope: { ...SCOPE, head: 'f'.repeat(40) } }))).toMatch(
      /HEAD üzerinde çalışmadı/,
    );
    expect(run(base(), { commit_hash: 'c'.repeat(40) })).toMatch(/HEAD üzerinde çalışmadı/);
  });

  it('commit edilmemiş değişiklikle ya da iş sırasında değişen ağaçla yapılan inceleme ret', () => {
    const dirty = {
      ...SCOPE,
      clean: false,
      verified: false,
      invalid_reason: 'başta commit edilmemiş 1 değişiklik',
    };
    expect(run(base({ reviewScope: dirty }))).toMatch(
      /kapsamı doğrulanmadı: başta commit edilmemiş/,
    );
    const moved = { ...SCOPE, verified: false, invalid_reason: 'HEAD iş sırasında değişti' };
    expect(run(base({ reviewScope: moved }))).toMatch(/HEAD iş sırasında değişti/);
    expect(run(base({ reviewScope: { ...SCOPE, verified: null } }))).toMatch(/bitiş denetimi yok/);
  });

  it('incelenen aralık PR değişikliklerinin tamamını kapsamalı', () => {
    expect(run(base({ reviewScope: { ...SCOPE, base: null } }))).toMatch(/tabanı bilinmiyor/);
    const later = { ...SCOPE, base: 'd'.repeat(40) };
    expect(run(base({ reviewScope: later }))).toMatch(/tamamını kapsamıyor/);
    expect(run(base({ reviewScope: later }), {}, { isAncestor: () => true })).toBe('');
    expect(run(base(), {}, { reviewMergeBase: () => null })).toMatch(
      /birleştirme tabanı okunamadı/,
    );
  });

  it('seviye bulgulardan hesaplanır; yüksek bulgu ya da düşük beyan ret', () => {
    expect(run(high('J1', { worker: 'codex' }), { unresolved_max_severity: 'high' })).toMatch(
      /'high' seviyesinde/,
    );
    const med = base();
    med.result!.review.findings = [{ severity: 'medium' }];
    expect(run(med, { unresolved_max_severity: 'low' })).toMatch(/hesaplanan 'medium'/);
    expect(run(med, { unresolved_max_severity: 'medium' })).toBe('');
    const info = base();
    info.result!.review.findings = [{ severity: 'info' }];
    expect(run(info, { unresolved_max_severity: 'none' })).toBe('');
  });

  // F5: kritik hiçbir koşulda göz ardı edilmez.
  it('critical_count, bilinmeyen ya da miras anahtar seviye ve karşılanmamış ölçüt seviyeyi yükseltir', () => {
    const cc = base();
    cc.result!.review.critical_count = 2;
    expect(run(cc)).toMatch(/'critical' seviyesinde/);
    for (const sev of ['blocker', 'toString']) {
      const odd = base();
      odd.result!.review.findings = [{ severity: sev }];
      expect(run(odd)).toMatch(/'critical' seviyesinde/);
    }
    const missing = base();
    missing.result!.requirements_missing = ['Ölçüt 2 karşılanmadı'];
    expect(run(missing)).toMatch(/hesaplanan 'medium'/);
    const testsOnly = base();
    testsOnly.result!.requirements_missing = ['Testler çalıştırılamadı (izin gerektirdi)'];
    expect(run(testsOnly)).toBe('');
    expect(
      reviewResultRank({
        status: 'completed',
        review: { level: 'x', critical_count: 1, findings: [] },
      }),
    ).toBe(4);
  });

  // F4: onaylayanı seçmek ya da görev değiştirmek sonucu değiştirmez.
  it('aynı HEAD’deki tüm incelemelerin (her görev, başarısız/kısmi dahil) en yüksek seviyesi esastır', () => {
    expect(run([base(), high('J2', { taskId: 't-başka' }, 'critical')])).toMatch(
      /'critical' seviyesinde bulgu var \(J2\)/,
    );
    const partial = high('J3', { state: 'failed' }, 'critical');
    partial.result!.status = 'partial';
    expect(run([base(), partial])).toMatch(/\(J3\)/);
  });

  it('süren inceleme (aynı görev ya da aynı HEAD) beklenir', () => {
    const running = base({ id: 'J5', taskId: 't-başka', state: 'running', result: null });
    expect(run([base(), running])).toMatch(/Süren inceleme işi var \(J5\)/);
  });

  // Geçmiş denetim kaydından okunur: veritabanını değiştirmek ya da silmek geçmişi değiştirmez.
  it('denetim kaydı esastır: kayıt yok, uyuşmazlık ya da bozuk zincir ret', () => {
    expect(run(base(), {}, { reviewLedger: () => ledgerOf([]) })).toMatch(/denetim kaydında yok/);
    expect(run(base(), {}, { reviewLedger: () => null })).toMatch(/okunamadı/);
    expect(run(base(), {}, { reviewLedger: () => ledgerOf([outcome(base())], [], false) })).toMatch(
      /zinciri bozuk/,
    );
    // Veritabanındaki sonuç sonradan yumuşatıldı: kayıtta kritik, veritabanında düşük.
    const softened = ledgerOf([outcome(base(), { rank: 4 })]);
    expect(run(base(), {}, { reviewLedger: () => softened })).toMatch(/uyuşmuyor/);
    const otherInstr = ledgerOf([outcome(base(), { dispatch_sha256: 'x' })]);
    expect(run(base(), {}, { reviewLedger: () => otherInstr })).toMatch(/uyuşmuyor/);
    // Veritabanından silinen kritik inceleme kayıtta durur.
    const gone = outcome(high('J0', { reviewScope: { ...SCOPE, head: OLD } }, 'critical'));
    expect(run(base(), {}, { reviewLedger: () => ledgerOf([outcome(base()), gone]) })).toMatch(
      /Açık 'critical' bulgu \(J0/,
    );
  });

  // Açık yüksek/kritik bulgular: iptal, zaman aşımı, yeni görev ya da yeni PR ile kaybolmaz.
  it('açık yüksek bulgu aynı görevde, ata commit’te ve aynı dosyayı değiştiren yeni PR’da taşınır', () => {
    const old = high('J0', { reviewScope: { ...SCOPE, head: OLD } });
    expect(run([base(), old])).toMatch(/Açık 'high' bulgu \(J0, görev t1\)/);
    // Yeni görev ve yeni PR (ata değil) ama bulgunun dosyasını değiştiriyor: yine açık.
    const foreign = high('J0', { taskId: 't-yeni-pr', reviewScope: { ...SCOPE, head: OLD } });
    foreign.result!.review.findings = [{ severity: 'high', title: 'açık', file: 'src/a.ts' }];
    expect(run([base(), foreign])).toMatch(/Açık 'high' bulgu \(J0, görev t-yeni-pr\)/);
    // Ata commit: dosya bilinmese de açık.
    const anc = high('J0', { taskId: 't-eski', reviewScope: { ...SCOPE, head: OLD } });
    expect(run([base(), anc], {}, { isAncestor: (a) => a === OLD })).toMatch(/\(J0/);
    // Yeniden denetim yeni PR'ın önünü açar; yalnız dosya örtüşmesi olduğundan bulgu kapanmaz.
    let closed: string[] = ['?'];
    const recheck = base({ inputs: { priorJobIds: ['J0'] } });
    expect(run([recheck, foreign], {}, { onReviewClosure: (ids) => (closed = ids) })).toBe('');
    expect(closed).toEqual([]);
    // Aynı görevde düzeltme sonrası yeniden denetim: kapanır ve kapanış bildirilir.
    expect(run([recheck, old], {}, { onReviewClosure: (ids) => (closed = ids) })).toBe('');
    expect(closed).toEqual(['J0']);
    // Önceki bir yetkide kapatılmış: açık değil.
    expect(
      run(
        [base(), old],
        {},
        { reviewLedger: () => ledgerOf([outcome(base()), outcome(old)], ['J0']) },
      ),
    ).toBe('');
  });

  // H1 (4. tur): başka PR'ın bulgusu bu birleştirmeyi engellemez ve onunla kapanmaz.
  it('ilgisiz PR’ın açık bulgusu ne engeller ne de bu birleştirmeyle kapanır', () => {
    const other = high(
      'J0',
      { taskId: 't-başka-pr', reviewScope: { ...SCOPE, head: OLD } },
      'critical',
    );
    other.result!.review.findings = [{ severity: 'critical', title: 'x', file: 'src/b.ts' }];
    expect(run([base(), other])).toBe('');
    let closed: string[] = ['?'];
    const lists = base({ inputs: { priorJobIds: ['J0'] } });
    expect(run([lists, other], {}, { onReviewClosure: (ids) => (closed = ids) })).toBe('');
    expect(closed).toEqual([]);
  });

  it('politika sınırının üstündeki orta bulgu da taşınır (low politika)', () => {
    const med = high('J0', { reviewScope: { ...SCOPE, head: OLD } }, 'medium');
    expect(run([base(), med], {}, {}, 'low')).toMatch(/Açık 'medium' bulgu \(J0/);
    expect(run([base(), med], {}, {}, 'medium')).toBe('');
  });

  // L1: yeniden denetlenen işler denetim kaydından okunur; veritabanı sonradan değiştirilemez.
  it('veritabanına sonradan eklenen prior_job_ids bulguyu kapatmaz', () => {
    const old = high('J0', { reviewScope: { ...SCOPE, head: OLD } });
    const edited = base({ inputs: { priorJobIds: ['J0'] } });
    const ledger = ledgerOf([outcome(base()), outcome(old)]);
    expect(run([edited, old], {}, { reviewLedger: () => ledger })).toMatch(/uyuşmuyor|Açık 'high'/);
  });

  it('başka bir incelemenin ya da aynı HEAD’deki yeniden denetimin bulguyu kapatması yetmez', () => {
    const old = high('J0', { reviewScope: { ...SCOPE, head: OLD } });
    // Aynı HEAD'deki başka bir inceleme J0'ı listeledi ama yetkiye esas inceleme değil.
    const lenient = base({ id: 'J9', worker: 'cirak', inputs: { priorJobIds: ['J0'] } });
    expect(run([base(), old, lenient])).toMatch(/Açık 'high' bulgu \(J0/);
    // Düzeltme yok (aynı HEAD): yeniden denetim yüksek bulguyu kapatamaz.
    const sameHead = high('J2');
    expect(run([base({ inputs: { priorJobIds: ['J2'] } }), sameHead])).toMatch(
      /'high' seviyesinde bulgu var \(J2\)/,
    );
  });

  // Sonuçsuz incelemeler: başarılı sayılmaz, kalıcı engel de değildir; güvenli yeniden deneme.
  it('sonuçsuz biten inceleme yalnız aynı işçi ve gönderimle, gerekçeli yeniden denemeyle aşılır', () => {
    for (const state of ['cancelled', 'timed_out', 'invalid_output', 'failed']) {
      const lost = base({ id: 'J4', state, result: null });
      expect(run([base(), lost])).toMatch(new RegExp(`J4: ${state}`));
    }
    const lost = base({ id: 'J4', state: 'timed_out', result: null });
    const retry = (over: Partial<ReviewJobView> = {}) =>
      base({ inputs: { priorJobIds: ['J4'], retryReason: 'kullanım limiti yenilendi' }, ...over });
    expect(run([retry(), lost])).toBe('');
    // Daha elverişli sonuç için inceleyici, talimat, model ya da süre değiştirilemez.
    expect(run([retry({ worker: 'antigravity' }), lost], { reviewer: 'antigravity' })).toMatch(
      /J4: timed_out/,
    );
    expect(run([retry({ instructions: 'yalnız README.md' }), lost])).toMatch(/J4: timed_out/);
    expect(run([retry({ model: 'daha-zayıf' }), lost])).toMatch(/J4: timed_out/);
    expect(run([retry({ timeoutS: 10 }), lost])).toMatch(/J4: timed_out/);
    expect(run([base({ inputs: { priorJobIds: ['J4'] } }), lost])).toMatch(/J4: timed_out/);
  });

  // M1 (4. tur): her sonuçsuz inceleme kendi yeniden denemesiyle aşılır; kalıcı engel yok.
  it('farklı işçilerin sonuçsuz incelemeleri ayrı yeniden denemelerle aşılır', () => {
    const lostA = base({ id: 'J4', worker: 'codex', state: 'timed_out', result: null });
    const lostB = base({ id: 'J5', worker: 'gemini', state: 'cancelled', result: null });
    const retryA = base({
      id: 'J6',
      worker: 'codex',
      inputs: { priorJobIds: ['J4'], retryReason: 'limit yenilendi' },
    });
    const retryB = base({
      id: 'J7',
      worker: 'gemini',
      inputs: { priorJobIds: ['J5'], retryReason: 'yanlış iptal' },
    });
    const cited = base({ worker: 'antigravity' });
    const opts = { reviewer: 'antigravity' };
    expect(run([cited, lostA, lostB], opts)).toMatch(/J4: timed_out.*J5: cancelled/);
    expect(run([cited, lostA, lostB, retryA], opts)).toMatch(/J5: cancelled/);
    expect(run([cited, lostA, lostB, retryA, retryB], opts)).toBe('');
    // Yeniden denemenin kendisi de sonuçsuz kaldıysa onun yeniden denemesi zinciri kapatır.
    const lostRetry = base({
      id: 'J6',
      worker: 'codex',
      state: 'timed_out',
      result: null,
      inputs: { priorJobIds: ['J4'], retryReason: 'limit' },
    });
    const retry2 = base({
      id: 'J8',
      worker: 'codex',
      inputs: { priorJobIds: ['J6'], retryReason: 'limit yine' },
    });
    expect(run([cited, lostA, lostRetry], opts)).toMatch(/J4: timed_out/);
    expect(run([cited, lostA, lostRetry, retry2], opts)).toBe('');
  });

  // M2 (4. tur): seçici iptal sınırlı; aşılırsa yalnız yönetici istisnası kapanır.
  it('PR’da ikiden fazla sonuçsuz inceleme (her görev) yönetici istisnasını kapatır; kullanım limiti sayılmaz', () => {
    const jobs: ReviewJobView[] = [base()];
    // Yardımcı görevlerde aynı HEAD: yine sayılır (#136 M2, 5. tur).
    for (const [n, state] of [
      [1, 'cancelled'],
      [2, 'failed'],
      [3, 'timed_out'],
    ] as const) {
      jobs.push(base({ id: `C${n}`, taskId: `yardımcı-${n}`, state, result: null }));
      jobs.push(
        base({
          id: `R${n}`,
          taskId: `yardımcı-${n}`,
          inputs: { priorJobIds: [`C${n}`], retryReason: 'yeniden' },
        }),
      );
    }
    expect(run(jobs.slice(0, 5))).toBe('');
    expect(run(jobs)).toMatch(/3 inceleme sonuçsuz kaldı \(kullanım limiti hariç; sınır 2\)/);
    // Kullanım limitiyle biten sayılmaz.
    const ledger = ledgerFor(jobs);
    ledger.outcomes.set('C3', { ...ledger.outcomes.get('C3')!, rate_limited: true });
    expect(run(jobs, {}, { reviewLedger: () => ledger })).toBe('');
  });

  // M1 (5. tur): devredilen inceleme sonuçsuz sayılmaz; yerine geçen iş normal incelemedir.
  it('failed_over kaydı sonuçsuz sayılmaz', () => {
    const parent = base({ id: 'J0', state: 'failed_over', result: null, workdir: '/wt/J1' });
    const ledger = ledgerOf([outcome(base()), outcome(parent)]);
    expect(run([base(), parent], {}, { reviewLedger: () => ledger })).toBe('');
  });

  // M3 (5. tur): yalnız dosya örtüşmesi engeller ama kapatmaz.
  it('dosya örtüşmesiyle ilişkili başka PR bulgusu yeniden denetimle bu birleştirmeyi açar, kapanmaz', () => {
    const other = high('J0', { taskId: 't-B', reviewScope: { ...SCOPE, head: OLD } }, 'critical');
    other.result!.review.findings = [{ severity: 'critical', title: 'x', file: './src/a.ts:42' }];
    expect(run([base(), other])).toMatch(/Açık 'critical' bulgu \(J0/);
    let closed: string[] = ['?'];
    const lists = base({ inputs: { priorJobIds: ['J0'] } });
    expect(run([lists, other], {}, { onReviewClosure: (ids) => (closed = ids) })).toBe('');
    expect(closed).toEqual([]);
    // Aynı görevde ya da ata commit'te ise kapanır.
    const anc = { ...other, taskId: 't1' };
    expect(run([lists, anc], {}, { onReviewClosure: (ids) => (closed = ids) })).toBe('');
    expect(closed).toEqual(['J0']);
  });

  it('bulgu yolu normalleştirilir (./, :satır, ters bölü, kök öneki)', () => {
    for (const file of ['src\\a.ts', './src/a.ts:7:3', 'C:/repo/src/a.ts']) {
      const other = high('J0', { taskId: 't-B', reviewScope: { ...SCOPE, head: OLD } });
      other.result!.review.findings = [{ severity: 'high', title: 'x', file }];
      expect(run([base(), other], {}, { root: 'C:/repo' })).toMatch(/Açık 'high' bulgu \(J0/);
    }
  });

  // M3 (4. tur): bitiş kaydı düşmeden öldürülen inceleme geçmişte sonuçsuz kalır.
  it('yalnız başlangıç kaydı olan inceleme sonuçsuz sayılır; veritabanından silinse de', () => {
    const started = outcome(base({ id: 'J4' }), { state: 'unknown', rank: -1, findings: [] });
    const ledger = ledgerOf([outcome(base()), started]);
    expect(run([base()], {}, { reviewLedger: () => ledger })).toMatch(/J4: unknown/);
  });

  it('ilgisiz sonuçsuz inceleme engellemez; ata ilişkisi kesin değilse ilgili sayılmaz', () => {
    const elsewhere = base({
      id: 'J4',
      taskId: 't-başka',
      state: 'cancelled',
      result: null,
      reviewScope: { ...SCOPE, head: OLD },
    });
    expect(run([base(), elsewhere])).toBe('');
    expect(run([base(), elsewhere], {}, { isAncestor: () => true })).toMatch(/J4: cancelled/);
    expect(run([base(), elsewhere], {}, { isAncestor: undefined })).toBe('');
  });

  it('denetim kaydına düşmemiş (çöken) sonuçsuz inceleme de sayılır', () => {
    const lost = base({ id: 'J4', state: 'failed', result: null });
    const onlyOwn = ledgerOf([outcome(base())]);
    expect(run([base(), lost], {}, { reviewLedger: () => onlyOwn })).toMatch(/J4: failed/);
  });

  // Kullanıcı onayı istisnası yok: yönetici kendi kendini onaylayamaz.
  it('explicit_user_approval sonuçsuz incelemeyi ya da açık bulguyu aşmaz', () => {
    const t = tempDir();
    try {
      writeFileSync(join(t.dir, 'onay.md'), 'onay\n');
      const approved = { explicit_user_approval: true, approval_evidence: 'onay.md' };
      const lost = base({ id: 'J4', state: 'cancelled', result: null });
      expect(run([base(), lost], approved, { root: t.dir })).toMatch(/J4: cancelled/);
      const old = high('J0', { reviewScope: { ...SCOPE, head: OLD } }, 'critical');
      expect(run([base(), old], approved, { root: t.dir })).toMatch(/Açık 'critical' bulgu/);
    } finally {
      t.cleanup();
    }
  });

  // M3: paylaşılan dizinde dosyalar inceleme sırasında değiştirilip geri alınabilir.
  it('inceleme yalnız kendisine ayrılmış worktree’de çalışmalı', () => {
    expect(run(base({ workspaceMode: 'readonly', workdir: '/repo' }))).toMatch(
      /ayrılmış bir worktree/,
    );
    expect(run(base({ inputs: { targetJobId: 'J-impl' } }))).toMatch(/ayrılmış bir worktree/);
    const impl = base({
      id: 'J-impl',
      role: 'implementation',
      workdir: '/wt/J1',
      reviewScope: null,
    });
    expect(run([base(), impl])).toMatch(/başka işlerce de kullanıldı \(J-impl\)/);
    const parent = base({
      id: 'J0',
      state: 'failed_over',
      result: null,
      reviewScope: null,
      workdir: '/wt/J1',
    });
    expect(run([base(), parent])).toBe('');
  });

  // #137: bağımsızlık sağlayıcı, oturum ve commit bağı üzerinden.
  describe('inceleyici bağımsızlığı (#137)', () => {
    const dev = (over: Partial<ReviewJobView> = {}): ReviewJobView =>
      base({
        id: 'D1',
        role: 'implementation',
        worker: 'cirak',
        reviewScope: null,
        result: null,
        state: 'merged',
        sessionRef: 'S-dev',
        ...over,
      });
    it('farklı adlı ama aynı sağlayıcıdan inceleyici reddedilir', () => {
      expect(run([base(), dev({ worker: 'codex' })])).toMatch(
        /\[sağlayıcı\] İnceleyici \(codex\) geliştirici işle \(D1, codex\) aynı sağlayıcıdan \(openai\)/,
      );
      const reviewer = base({ worker: 'gemini' });
      expect(run([reviewer, dev({ worker: 'antigravity' })], { reviewer: 'gemini' })).toMatch(
        /aynı sağlayıcıdan \(google\)/,
      );
    });
    it('farklı sağlayıcıdan inceleyici kabul edilir', () => {
      expect(run([base(), dev()])).toBe('');
    });
    it('yöneticiyle aynı sağlayıcıdan inceleyici reddedilir', () => {
      expect(run([base({ worker: 'cirak' })], { reviewer: 'cirak', actor: 'yönetici' })).toMatch(
        /yöneticiyle aynı sağlayıcıdan \(anthropic\)/,
      );
    });
    it('sağlayıcısı bilinmeyen inceleyici ya da geliştirici reddedilir', () => {
      expect(run([base({ worker: 'local' })], { reviewer: 'local' })).toMatch(
        /İnceleyicinin \(local, model varsayılan\) sağlayıcısı bilinmiyor/,
      );
      expect(run([base(), dev({ worker: 'opencode' })])).toMatch(
        /Geliştirici işin \(D1, opencode\) sağlayıcısı bilinmiyor/,
      );
    });
    it('yöneticinin sağlayıcısı politikada yoksa reddedilir', () => {
      const policy = { admin_merge_exception: {} } as OperationPolicy;
      expect(run([base()], {}, { policy })).toMatch(/Yöneticinin sağlayıcısı politikada yok/);
    });
    it('devralma işi yöneticinin sağlayıcısıdır; devralan inceleyici olamaz', () => {
      const takeover = dev({ worker: 'director' });
      expect(run([base({ worker: 'cirak' }), takeover], { reviewer: 'cirak' })).toMatch(
        /geliştirici işle \(D1, director\) aynı sağlayıcıdan \(anthropic\)/,
      );
      expect(run([base(), takeover], { reviewer: 'claude', actor: 'claude' })).toMatch(
        /\[devralma\]/,
      );
      expect(run([base(), takeover])).toBe('');
    });
    it('geliştirici oturumunu sürdüren inceleme reddedilir', () => {
      const d = dev({ worker: 'gemini', sessionRef: 'S-1' });
      expect(run([base({ sessionRef: 'S-1' }), d])).toMatch(/\[oturum\]/);
    });
    it('hiçbir işe bağlanmayan PR commit’i reddedilir', () => {
      const extra = 'f'.repeat(40);
      expect(run([base()], {}, { prCommits: () => [C1, extra] })).toMatch(
        /\[commit\] PR'da bu görevin hiçbir işine bağlanmayan 1 commit var \(ffffffffffff\)/,
      );
      expect(run([base()], {}, { prCommits: () => null })).toMatch(/commit'leri okunamadı/);
      // Başka görevin commit'i bu göreve bağlanmaz.
      const other = { ...ledgerFor([base()]), commits: new Map([['t2', new Set([C1])]]) };
      expect(run([base()], {}, { reviewLedger: () => other })).toMatch(/bağlanmayan 1 commit/);
    });
    it('önek çakışması (kısa actor adı) kapalı başarısızlık olarak kalır', () => {
      expect(run([base()], { actor: 'co' })).toMatch(/bağımsız olmalı/);
    });
  });
});
