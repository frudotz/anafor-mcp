import { describe, expect, it } from 'vitest';
import { verifyMergeState } from '../../src/governance/github-verify.js';
import { fakeGh } from './gh-fake.js';

// #119 adım 1–2: beyan yerine GitHub verisi; zorunlu kontroller depodan, kaynak uygulamasıyla.
const HEAD = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const ACTIONS = 15368;
const OTHER = 999;
const input = (o: Record<string, unknown> = {}) => ({
  repository: 'owner/repo',
  base_branch: 'main',
  commit_hash: HEAD,
  ci_passed: true,
  pr_number: 7,
  ...o,
});
type Over = Parameters<typeof fakeGh>[1];
const why = (over: Over = {}, o: Record<string, unknown> = {}) =>
  verifyMergeState(input(o), fakeGh(HEAD, over)).reasons.join(' ');
const run = (
  id: number,
  name: string,
  conclusion: string | null,
  app = ACTIONS,
  status = 'completed',
  suite: number | null = null,
) => ({
  id,
  name,
  status,
  conclusion,
  app: { id: app },
  check_suite: suite === null ? null : { id: suite },
});
const pinned = (app: number) => [
  {
    type: 'required_status_checks',
    parameters: {
      required_status_checks: [
        { context: 'check', integration_id: app },
        { context: 'guard', integration_id: app },
      ],
    },
  },
];

describe('GitHub doğrulaması', () => {
  it('her şey uyuşuyorsa ret yok; olgular kaydedilebilir', () => {
    const r = verifyMergeState(input(), fakeGh(HEAD));
    expect(r.reasons).toEqual([]);
    expect(r.facts).toMatchObject({ pr: 7, head: HEAD, required: ['check', 'guard'] });
  });

  it('beyan GitHub ile çelişirse ret; commit tam SHA olmalı', () => {
    expect(why({}, { pr_number: undefined })).toMatch(/pr_number/);
    expect(why({}, { commit_hash: HEAD.slice(0, 7) })).toMatch(/40 karakter/);
    expect(why({}, { commit_hash: 'b'.repeat(40) })).toMatch(/PR HEAD/);
    expect(why({}, { base_branch: 'dev' })).toMatch(/hedef dal/);
    expect(why({}, { base_branch: 'a/../b' })).toMatch(/biçimi/);
    expect(why({}, { repository: 'x; rm' })).toMatch(/biçimi/);
    expect(why({ pr: { state: 'MERGED', baseRefName: 'main', headRefOid: HEAD } })).toMatch(
      /açık değil/,
    );
    expect(
      why({
        pr: { state: 'OPEN', baseRefName: 'main', headRefOid: HEAD, isCrossRepository: true },
      }),
    ).toMatch(/fork/);
  });

  it('H1: sabitlenmiş uygulama: başka uygulamanın aynı adlı başarılı işi sayılmaz', () => {
    const runs = [
      run(1, 'check', 'success'),
      run(2, 'guard', 'failure'),
      run(3, 'guard', 'success', OTHER),
    ];
    expect(why({ rules: pinned(ACTIONS), checkRuns: runs })).toMatch(/guard@app15368=failure/);
    // M-a: aynı uygulamada ikinci bir iş akışı (farklı suite) başarısızlığı gölgeleyemez.
    const suites = [
      run(1, 'check', 'success', ACTIONS, 'completed', 100),
      run(2, 'guard', 'failure', ACTIONS, 'completed', 100),
      run(5, 'guard', 'success', ACTIONS, 'completed', 200),
    ];
    expect(why({ rules: pinned(ACTIONS), checkRuns: suites })).toMatch(/guard@app15368=failure/);
    // L-b: aynı suite içinde meşru yeniden çalıştırma (daha büyük id) önceki başarısızlığın yerine geçer.
    const rerun = [...suites.slice(0, 2), run(6, 'guard', 'success', ACTIONS, 'completed', 100)];
    expect(why({ rules: pinned(ACTIONS), checkRuns: rerun })).toBe('');
    expect(why({ checkRuns: rerun })).toBe('');
    // Suite bilgisi yoksa her çalıştırma ayrı sayılır (katı).
    expect(
      why({ rules: pinned(ACTIONS), checkRuns: [...runs, run(4, 'guard', 'success')] }),
    ).toMatch(/guard@app15368=failure/);
    expect(why({ rules: pinned(ACTIONS), checkRuns: [runs[0]!, run(4, 'guard', 'success')] })).toBe(
      '',
    );
    expect(
      why({
        rules: pinned(ACTIONS),
        checkRuns: [run(1, 'check', 'success'), run(3, 'guard', 'success', OTHER)],
      }),
    ).toMatch(/guard@app15368=missing/);
  });

  it('H1: sabitlenmemiş: aynı adlı tüm çalıştırmalar başarılı olmalı; durum yalnız check-run yoksa', () => {
    expect(
      why({
        checkRuns: [
          run(1, 'check', 'success'),
          run(2, 'guard', 'failure'),
          run(3, 'guard', 'success', OTHER),
        ],
      }),
    ).toMatch(/guard=failure/);
    expect(
      why({
        checkRuns: [run(1, 'check', 'success')],
        statuses: [{ context: 'guard', state: 'success' }],
      }),
    ).toBe('');
    expect(
      why({
        checkRuns: [run(1, 'check', 'success'), run(2, 'guard', 'failure')],
        statuses: [{ context: 'guard', state: 'success' }],
      }),
    ).toMatch(/guard=failure/);
    expect(why({ checkRuns: [run(1, 'check', 'success')] })).toMatch(/guard=missing/);
  });

  it('M1: kuyruktaki yeniden çalıştırma beklemede sayılır', () => {
    expect(
      why({
        rules: pinned(ACTIONS),
        checkRuns: [
          run(1, 'check', 'success'),
          run(2, 'guard', 'success', ACTIONS, 'completed', 100),
          run(3, 'guard', null, ACTIONS, 'queued', 100),
        ],
      }),
    ).toMatch(/guard@app15368=queued/);
  });

  it('M2: okunamayan çalıştırmalar varsa ret', () => {
    expect(why({ totalCount: 150 })).toMatch(/150 çalıştırma/);
  });

  it('dal koruması yedeği (uygulama dahil); tanımsız ya da okunamazsa ret', () => {
    expect(why({ rules: [], protection: { contexts: ['check', 'guard'] } })).toBe('');
    expect(
      why({
        rules: [],
        protection: { contexts: ['check', 'guard'], checks: [{ context: 'guard', app_id: OTHER }] },
      }),
    ).toMatch(/guard@app999=missing/);
    expect(why({ rules: [], protection: null })).toMatch(/zorunlu kontrol tanımlı değil/);
    expect(why({ pr: null })).toMatch(/okunamadı/);
    expect(why({ rules: null })).toMatch(/okunamadı/);
    expect(why({ checkRuns: null })).toMatch(/okunamadı/);
  });
});
