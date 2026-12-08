import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { classifyOutput, signalsFromLines } from '../../src/metrics/provider-signals.js';
import { aggregate, collectJobMetrics, type JobMetrics } from '../../src/metrics/worker-metrics.js';
import type { Store } from '../../src/store/store.js';
import { tempDir } from '../helpers.js';

// #110, #122: sağlayıcılar arası karşılaştırılabilir metrikler.
const cmd = (command: string, exit_code: number, aggregated_output = '') =>
  JSON.stringify({
    type: 'item.completed',
    item: { type: 'command_execution', command, exit_code, aggregated_output },
  });

describe('sağlayıcı akışından doğrulanabilir sinyaller', () => {
  it('git uyarısı sayılmaz; EPERM tek sandbox reddi', () => {
    expect(
      classifyOutput("warning: unable to access '/x/.config/git/ignore': Permission denied"),
    ).toEqual([]);
    expect(classifyOutput('Error: EPERM, Permission denied: C:\\tmp\\x')).toEqual(['sandbox']);
    expect(classifyOutput('getaddrinfo ENOTFOUND registry.npmjs.org')).toEqual(['network']);
  });

  it('Codex: yalnız kurtarılmamış komut hataları', () => {
    expect(
      signalsFromLines('codex', [
        cmd('npm test', 1, 'spawn EPERM'),
        cmd('npm test', 0),
        cmd('npm run build', 1, 'spawn EPERM'),
        cmd('npm run lint', 1, 'lint hatası'),
        '{yarım',
      ]),
    ).toEqual({ sandbox: 1 });
  });

  it('cirak ve Antigravity ret alanları', () => {
    expect(
      signalsFromLines('cirak', [JSON.stringify({ type: 'result', permission_denials: [{}, {}] })]),
    ).toEqual({ approval: 2 });
    const step = (state: string, output: string) =>
      JSON.stringify({
        event: 'step_update',
        step_update: {
          step_type: 'tool',
          state,
          tool_info: { name: 'run', args: { c: 'x' }, output },
        },
      });
    expect(
      signalsFromLines('antigravity', [
        step('ERROR', 'ECONNREFUSED'),
        JSON.stringify({ event: 'result', result: { denied_actions: ['a'] } }),
      ]),
    ).toEqual({ network: 1, approval: 1 });
    expect(
      signalsFromLines('antigravity', [step('ERROR', 'ECONNREFUSED'), step('DONE', '')]),
    ).toEqual({});
  });
});

const row = (o: Partial<JobMetrics>): JobMetrics => ({
  job_id: 'j',
  task_id: 't',
  worker: 'codex',
  role: 'implementation',
  cohort: 'historical',
  version: null,
  completed: true,
  accepted: true,
  changes_requested: false,
  auto_check: null,
  duration_s: 10,
  input_tokens: 100,
  output_tokens: 10,
  cached_tokens: null,
  signals: {},
  interrupted_authz_event: false,
  interrupted_authz_declared: false,
  interventions: 0,
  ...o,
});

describe('toplama', () => {
  it('tamamlanma ve M3 bağımsız; kohortlar ayrı; ölçülemeyen iş M3 paydasında yok', () => {
    const rows = [
      row({}),
      row({ completed: false, accepted: false, changes_requested: true, duration_s: 30 }),
      row({ completed: false, interrupted_authz_event: true, signals: { sandbox: 1 } }),
      row({ completed: false, interrupted_authz_event: null, signals: null, interventions: 2 }),
      row({ cohort: 'current', worker: 'antigravity' }),
    ];
    const [codex] = aggregate(rows, 'historical');
    expect(codex).toMatchObject({
      worker: 'codex',
      jobs: 4,
      completion_rate: 25,
      m3_event: 66.7,
      m3_event_jobs: 3,
      median_duration_s: 10,
      interventions_per_10: 5,
      signals: { sandbox: 1 },
    });
    expect(aggregate(rows, 'current').map((r) => r.worker)).toEqual(['antigravity']);
    expect(aggregate(rows, 'all')).toHaveLength(2);
  });
});

describe('store üzerinden', () => {
  let t: ReturnType<typeof tempDir>;
  beforeEach(() => {
    t = tempDir();
  });
  afterEach(() => t.cleanup());

  it('kohort runtime olayından; müdahale işten sonra aynı görevde', () => {
    const jobDir = (id: string) => join(t.dir, 'jobs', id);
    mkdirSync(jobDir('a'), { recursive: true });
    writeFileSync(join(jobDir('a'), 'stdout.log'), cmd('npm test', 1, 'spawn EPERM') + '\n');
    mkdirSync(join(t.dir, '.anafor', 'audit'), { recursive: true });
    writeFileSync(
      join(t.dir, '.anafor', 'audit', 'interventions.jsonl'),
      [
        { ts: '2026-12-08T10:05:00Z', event: 'intervene_start', task_id: 'T1' },
        { ts: '2026-12-08T09:00:00Z', event: 'intervene_start', task_id: 'T1' },
        { ts: '2026-12-08T10:05:00Z', event: 'intervene_start', task_id: 'T2' },
      ]
        .map((x) => JSON.stringify(x))
        .join('\n'),
    );
    const base = {
      taskId: 'T1',
      worker: 'codex',
      role: 'implementation',
      error: null,
      createdAt: '2026-12-08T10:00:00Z',
      startedAt: '2026-12-08T10:00:00Z',
      endedAt: '2026-12-08T10:01:00Z',
      usage: { inputTokens: 5, outputTokens: 1 },
      autoCheck: { passed: false },
    };
    const jobs = [
      { ...base, id: 'a', state: 'needs_review', result: { status: 'partial' } },
      { ...base, id: 'b', state: 'merged', result: { status: 'completed' } },
      { ...base, id: 'c', state: 'running', result: null },
    ];
    const fake = {
      paths: { root: t.dir, jobDir },
      listJobs: () => jobs,
      listEvents: (id: string) =>
        id === 'b' ? [{ type: 'runtime', summary: 'anafor 0.10.0 metrics=1' }] : [],
    } as unknown as Store;
    const ms = collectJobMetrics(fake);
    expect(ms.map((x) => x.job_id)).toEqual(['a', 'b']);
    expect(ms[0]).toMatchObject({
      cohort: 'historical',
      completed: false,
      interrupted_authz_event: true,
      interventions: 1,
      duration_s: 60,
      auto_check: false,
    });
    expect(ms[1]).toMatchObject({
      cohort: 'current',
      version: '0.10.0',
      completed: true,
      accepted: true,
      signals: null,
      interrupted_authz_event: null,
    });
  });
});
