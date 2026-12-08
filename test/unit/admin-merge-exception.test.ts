import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  adminMergeReasons,
  authorizeOperation,
  recordOperation,
  type AuthorizeContext,
  type OperationInput,
} from '../../src/governance/operations.js';
import { defaultPolicy, type OperationPolicy } from '../../src/governance/policy.js';
import { tempDir } from '../helpers.js';

const HEAD = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';

describe('yönetici birleştirme istisnası', () => {
  let t: ReturnType<typeof tempDir>;
  let policy: OperationPolicy;
  let ctx: AuthorizeContext;

  beforeEach(() => {
    t = tempDir();
    mkdirSync(join(t.dir, 'evidence'));
    for (const f of ['tests.txt', 'scan.txt', 'review.md'])
      writeFileSync(join(t.dir, 'evidence', f), 'ok\n');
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
    independent_review_evidence: 'evidence/review.md',
    reviewed_commit: HEAD,
    unresolved_max_severity: 'low',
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
  });

  it('çözülmemiş yüksek veya kritik bulgu varsa ret; seviye zorunlu', () => {
    expect(adminMergeReasons(input({ unresolved_max_severity: 'high' }), ctx).join()).toMatch(
      /high/,
    );
    expect(adminMergeReasons(input({ unresolved_max_severity: 'critical' }), ctx)).not.toEqual([]);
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

  it('istisna yalnız insan incelemesini kapsayabilir', () => {
    policy.admin_merge_exception!.bypass = 'status_checks' as never;
    expect(adminMergeReasons(input(), ctx).join()).toMatch(/yalnız zorunlu insan/);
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
    recordOperation(
      audit,
      { ...input(), outcome: 'succeeded', result_summary: 'merged', reference: 'https://x/pr/1' },
      { root: t.dir, projectId: 'p1' },
    );
    const rec = JSON.parse(readFileSync(join(audit, 'operations.jsonl'), 'utf8').trim());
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
