import { describe, expect, it } from 'vitest';
import { verifyMergeState } from '../../src/governance/github-verify.js';
import { fakeGh } from './gh-fake.js';

// #119 adım 1–2: beyan yerine GitHub verisi; zorunlu kontroller depodan.
const HEAD = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const input = (o: Record<string, unknown> = {}) => ({
  repository: 'owner/repo',
  base_branch: 'main',
  commit_hash: HEAD,
  ci_passed: true,
  pr_number: 7,
  ...o,
});

describe('GitHub doğrulaması', () => {
  it('her şey uyuşuyorsa ret yok; olgular kaydedilebilir', () => {
    const r = verifyMergeState(input(), fakeGh(HEAD));
    expect(r.reasons).toEqual([]);
    expect(r.facts).toMatchObject({ pr: 7, head: HEAD, required: ['check', 'guard'] });
    expect(r.facts!.checks).toEqual({ check: 'success', guard: 'success' });
  });

  it('beyan GitHub ile çelişirse ret', () => {
    const j = (r: { reasons: string[] }) => r.reasons.join(' ');
    expect(j(verifyMergeState(input({ pr_number: undefined }), fakeGh(HEAD)))).toMatch(/pr_number/);
    expect(j(verifyMergeState(input({ commit_hash: 'deadbeef' }), fakeGh(HEAD)))).toMatch(/HEAD/);
    expect(j(verifyMergeState(input({ base_branch: 'dev' }), fakeGh(HEAD)))).toMatch(/hedef dal/);
    expect(
      j(
        verifyMergeState(
          input(),
          fakeGh(HEAD, { pr: { state: 'MERGED', baseRefName: 'main', headRefOid: HEAD } }),
        ),
      ),
    ).toMatch(/açık değil/);
    expect(
      j(
        verifyMergeState(
          input(),
          fakeGh(HEAD, {
            pr: { state: 'OPEN', baseRefName: 'main', headRefOid: HEAD, isCrossRepository: true },
          }),
        ),
      ),
    ).toMatch(/fork/);
    expect(j(verifyMergeState(input({ repository: 'x; rm' }), fakeGh(HEAD)))).toMatch(/biçimi/);
  });

  it('zorunlu kontroller: eksik, başarısız, sürüyor; en son çalıştırma esas', () => {
    const runs = (guard: Record<string, unknown>[]) => [
      {
        name: 'check',
        status: 'completed',
        conclusion: 'success',
        started_at: '2026-12-08T10:00:00Z',
      },
      ...guard,
    ];
    const j = (over: Parameters<typeof fakeGh>[1]) =>
      verifyMergeState(input(), fakeGh(HEAD, over)).reasons.join(' ');
    expect(j({ checkRuns: runs([]) })).toMatch(/guard=yok/);
    expect(
      j({
        checkRuns: runs([
          {
            name: 'guard',
            status: 'completed',
            conclusion: 'failure',
            started_at: '2026-12-08T10:00:00Z',
          },
        ]),
      }),
    ).toMatch(/guard=failure.*ci_passed/);
    expect(
      j({
        checkRuns: runs([
          {
            name: 'guard',
            status: 'in_progress',
            conclusion: null,
            started_at: '2026-12-08T10:00:00Z',
          },
        ]),
      }),
    ).toMatch(/guard=in_progress/);
    // Eski başarısız, yeni başarılı: geçer.
    expect(
      j({
        checkRuns: runs([
          {
            name: 'guard',
            status: 'completed',
            conclusion: 'failure',
            started_at: '2026-12-08T09:00:00Z',
          },
          {
            name: 'guard',
            status: 'completed',
            conclusion: 'success',
            started_at: '2026-12-08T10:00:00Z',
          },
        ]),
      }),
    ).toBe('');
    // Eski durum API'si de sayılır.
    expect(j({ checkRuns: runs([]), statuses: [{ context: 'guard', state: 'success' }] })).toBe('');
  });

  it('kural kümesi yoksa dal koruması; hiçbiri yoksa ret; okunamazsa kapalı başarısızlık', () => {
    const j = (over: Parameters<typeof fakeGh>[1]) =>
      verifyMergeState(input(), fakeGh(HEAD, over)).reasons.join(' ');
    expect(j({ rules: [], protection: { contexts: ['check', 'guard'] } })).toBe('');
    expect(j({ rules: [], protection: null })).toMatch(/zorunlu kontrol tanımlı değil/);
    expect(j({ pr: null })).toMatch(/okunamadı/);
    expect(j({ rules: null })).toMatch(/okunamadı/);
    expect(j({ checkRuns: null })).toMatch(/okunamadı/);
  });
});
