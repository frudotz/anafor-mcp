import type { GhRunner } from '../../src/governance/github-verify.js';

/** Sahte `gh` (#119): PR, kural kümesi ve HEAD kontrolleri için ayarlanabilir yanıtlar. */
export interface FakeGhState {
  pr?: Record<string, unknown> | null;
  rules?: unknown[] | null;
  protection?: Record<string, unknown> | null;
  checkRuns?: unknown[] | null;
  statuses?: unknown[];
}

export function fakeGh(head: string, over: FakeGhState = {}): GhRunner & { calls: string[][] } {
  const s: Required<FakeGhState> = {
    pr: { state: 'OPEN', baseRefName: 'main', headRefOid: head, isCrossRepository: false },
    rules: [
      {
        type: 'required_status_checks',
        parameters: { required_status_checks: [{ context: 'check' }, { context: 'guard' }] },
      },
    ],
    protection: null,
    checkRuns: [
      {
        name: 'check',
        status: 'completed',
        conclusion: 'success',
        started_at: '2026-12-08T10:00:00Z',
      },
      {
        name: 'guard',
        status: 'completed',
        conclusion: 'success',
        started_at: '2026-12-08T10:00:00Z',
      },
    ],
    statuses: [],
    ...over,
  };
  const calls: string[][] = [];
  const ok = (v: unknown) => ({ code: 0, stdout: JSON.stringify(v), stderr: '' });
  const nf = { code: 1, stdout: '', stderr: 'HTTP 404' };
  const fn = ((args: string[]) => {
    calls.push(args);
    const path = args[1] ?? '';
    if (args[0] === 'pr') return s.pr ? ok(s.pr) : nf;
    if (path.includes('/rules/branches/')) return s.rules ? ok(s.rules) : nf;
    if (path.includes('/protection/')) return s.protection ? ok(s.protection) : nf;
    if (path.includes('/check-runs')) return s.checkRuns ? ok({ check_runs: s.checkRuns }) : nf;
    if (path.endsWith('/status')) return ok({ statuses: s.statuses });
    return nf;
  }) as GhRunner & { calls: string[][] };
  fn.calls = calls;
  return fn;
}
