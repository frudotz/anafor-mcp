import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  classifyOutput,
  extractSignals,
  signalsFromLines,
  stepKey,
} from '../../src/metrics/provider-signals.js';
import {
  aggregate,
  attributeInterventions,
  failureSource,
  collectJobMetrics,
  type JobMetrics,
} from '../../src/metrics/worker-metrics.js';
import type { Job, Store } from '../../src/store/store.js';
import { tempDir } from '../helpers.js';

// #110, #122: sağlayıcılar arası karşılaştırılabilir metrikler.
const cmd = (command: string, exit_code: number, aggregated_output = '') =>
  JSON.stringify({
    type: 'item.completed',
    item: { type: 'command_execution', command, exit_code, aggregated_output },
  });

// agy 1.5.x gerçek biçimi (bkz. test/unit/agy-commands.test.ts).
const agyStep = (state: string, command: string, output: string, error?: string) =>
  JSON.stringify({
    event: 'step_update',
    step_update: {
      state,
      step_type: 'tool',
      tool_name: 'run_command',
      tool_info: {
        name: 'run_command',
        parameters: { CommandLine: command },
        output,
        ...(error ? { error: { message: error } } : {}),
      },
    },
  });
const exited = (code: number, out: string) =>
  `Created At: x\nCommand exited with code ${code}.\n\nCommand output:\n${out}`;

// Claude Code stream-json: tool_use (assistant) ↔ tool_result (user).
const ccUse = (id: string, command: string, name = 'Bash') =>
  JSON.stringify({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', id, name, input: { command } }] },
  });
const ccResult = (id: string, is_error: boolean, content: string) =>
  JSON.stringify({
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: id, is_error, content }] },
  });

describe('çıktı sınıflandırması', () => {
  it('uyarılar ve test adları sayılmaz; hata biçimleri sayılır', () => {
    expect(
      classifyOutput("warning: unable to access '/x/.config/git/ignore': Permission denied"),
    ).toEqual([]);
    expect(classifyOutput('✓ authz > EACCES sınıflandırması (3 ms)\n1 failed')).toEqual([]);
    expect(classifyOutput('Error: EPERM, Permission denied: C:\\tmp\\x')).toEqual(['sandbox']);
    expect(classifyOutput("Error: spawn EPERM\n  code: 'EPERM'")).toEqual(['sandbox']);
    expect(classifyOutput('getaddrinfo ENOTFOUND registry.npmjs.org')).toEqual(['network']);
    expect(classifyOutput('This command requires approval')).toEqual(['approval']);
    expect(classifyOutput('user denied permission to run command')).toEqual(['approval']);
  });

  it('adım anahtarı: sarmalayıcı atılır, bayraklar atlanır, bileşik komutta son parça', () => {
    const a = stepKey('shell', `"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -Command 'npm test'`);
    expect(a).toBe('shell:npm test');
    expect(stepKey('shell', 'npm test -- --run')).toBe(a);
    expect(stepKey('shell', "bash -lc 'npm run build'")).toBe('shell:npm run build');
    expect(stepKey('shell', 'curl -sS https://registry.example')).not.toBe(
      stepKey('shell', 'curl -sS http://localhost'),
    );
    expect(stepKey('shell', 'git -C web status')).not.toBe(stepKey('shell', 'git -C web push'));
    expect(stepKey('shell', "bash -lc 'cd web && npm install'")).toBe('shell:npm install');
    expect(stepKey('shell', 'npm test | tail -5')).toBe('shell:npm test');
  });

  it('npm ve Python ağ hataları', () => {
    expect(classifyOutput('npm error code ENOTFOUND')).toEqual(['network']);
    expect(classifyOutput('Temporary failure in name resolution')).toEqual(['network']);
  });
});

describe('dosya araçları hedefe göre ayrılır', () => {
  const ccTool = (id: string, name: string, input: Record<string, unknown>) =>
    JSON.stringify({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id, name, input }] },
    });
  it('cirak: başka dosyaya başarılı yazma, reddedilen yazmayı kurtarmaz', () => {
    expect(
      signalsFromLines('cirak', [
        ccTool('w1', 'Write', { file_path: '/etc/x' }),
        ccResultRaw('w1', true, "EACCES: permission denied, open '/etc/x'"),
        ccTool('w2', 'Write', { file_path: 'src/a.ts' }),
        ccResultRaw('w2', false, 'ok'),
        ccTool('e1', 'Edit', { file_path: '../outside.ts' }),
        ccResultRaw('e1', true, 'Permission to use Edit has been denied.'),
        ccTool('e2', 'Edit', { file_path: 'src/a.ts' }),
        ccResultRaw('e2', false, 'ok'),
        JSON.stringify({ type: 'result', permission_denials: [{ tool_use_id: 'e1' }] }),
      ]),
    ).toEqual({ sandbox: 1, approval: 1 });
  });

  it('Antigravity: kurtarılmış adım reddi varken denied_actions sayılmaz', () => {
    expect(
      signalsFromLines('antigravity', [
        agyStep('ERROR', 'npm test', '', 'user denied permission to run command'),
        agyStep('DONE', 'npm test', exited(0, 'ok')),
        JSON.stringify({ event: 'result', result: { denied_actions: ['npm test'] } }),
      ]),
    ).toEqual({});
  });
});

function ccResultRaw(id: string, is_error: boolean, content: string) {
  return JSON.stringify({
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: id, is_error, content }] },
  });
}

describe('sağlayıcı akışları: aynı adım modeli', () => {
  it('Codex: kurtarılan hata sayılmaz, değişen bayraklarla yeniden deneme de kurtarır', () => {
    expect(
      signalsFromLines('codex', [
        cmd('npm test', 1, 'Error: spawn EPERM'),
        cmd('npm test -- --run', 0),
        cmd('npm run build', 1, 'Error: spawn EPERM'),
        cmd('npm run lint', 1, 'lint hatası'),
        '{yarım',
      ]),
    ).toEqual({ sandbox: 1 });
  });

  it('Antigravity: DONE + sıfır olmayan çıkış kodu başarısızlıktır; anahtar parameters', () => {
    expect(
      signalsFromLines('antigravity', [
        agyStep('DONE', 'npm install', exited(1, 'getaddrinfo ENOTFOUND registry.npmjs.org')),
        agyStep('DONE', 'git status', exited(0, 'clean')),
      ]),
    ).toEqual({ network: 1 });
    expect(
      signalsFromLines('antigravity', [
        agyStep('DONE', 'npm install', exited(1, 'getaddrinfo ENOTFOUND x')),
        agyStep('DONE', 'npm install --offline', exited(0, '')),
      ]),
    ).toEqual({});
    expect(
      signalsFromLines('antigravity', [
        agyStep('ERROR', 'rm -rf x', '', 'user denied permission to run command'),
      ]),
    ).toEqual({ approval: 1 });
  });

  it('Antigravity denied_actions yalnız adım düzeyinde ret yoksa sayılır', () => {
    const res = JSON.stringify({ event: 'result', result: { denied_actions: ['a', 'b'] } });
    expect(signalsFromLines('antigravity', [res])).toEqual({ approval: 2 });
    expect(
      signalsFromLines('antigravity', [
        agyStep('ERROR', 'rm x', '', 'user denied permission to run command'),
        res,
      ]),
    ).toEqual({ approval: 1 });
  });

  it('cirak: araç sonucu hataları ve izin retleri adım üzerinden, kurtarma dahil', () => {
    expect(
      signalsFromLines('cirak', [
        ccUse('t1', 'npm install'),
        ccResult('t1', true, 'npm error getaddrinfo ENOTFOUND registry.npmjs.org'),
        ccUse('t2', 'codex --version'),
        ccResult('t2', true, 'This command requires approval'),
        ccUse('t3', 'git push origin x'),
        ccResult('t3', true, 'Permission to use Bash has been denied.'),
        ccUse('t4', 'git push origin x'),
        ccResult('t4', false, 'ok'),
        JSON.stringify({
          type: 'result',
          permission_denials: [{ tool_use_id: 't2' }, { tool_use_id: 't3' }, { tool_name: 'X' }],
        }),
      ]),
    ).toEqual({ network: 1, approval: 1 });
  });

  it('ölçülemeyen işçi ya da dosya: null', () => {
    expect(extractSignals('fake', 'yok')).toBeNull();
    expect(extractSignals('codex', join('yok', 'stdout.log'))).toBeNull();
  });
});

describe('başarısızlık kaynağı', () => {
  const base = {
    state: 'needs_review' as const,
    interrupted: true,
    hasResult: true,
    error: null,
    signals: {},
    declared: [] as string[],
  };
  it('olay sinyalleri önce; sonra iş durumu; sonuçla biten başarısızlık model', () => {
    expect(failureSource({ ...base, interrupted: false })).toBeNull();
    expect(failureSource({ ...base, signals: { sandbox: 1, network: 1 } })).toBe('sandbox');
    expect(failureSource({ ...base, signals: { approval: 2 } })).toBe('authorization');
    expect(failureSource({ ...base, signals: { network: 1 } })).toBe('environment');
    expect(failureSource({ ...base, state: 'failed_over', hasResult: false })).toBe('quota');
    expect(failureSource({ ...base, state: 'timed_out', hasResult: false })).toBe('timeout');
    expect(failureSource({ ...base, state: 'invalid_output', hasResult: false })).toBe('adapter');
    expect(
      failureSource({ ...base, state: 'failed', hasResult: false, error: 'İşçi çıkış kodu 1' }),
    ).toBe('adapter');
    expect(
      failureSource({ ...base, state: 'failed', hasResult: false, error: 'worktree_setup x' }),
    ).toBe('environment');
    expect(failureSource({ ...base, declared: ['tool-missing'] })).toBe('environment');
    expect(failureSource(base)).toBe('model');
    // Kaynak etiketi (Anafor'un bildiği) ileti metninden önce; olay sinyalinden sonra.
    const failed = { ...base, state: 'failed' as const, hasResult: false, error: 'x' };
    expect(failureSource({ ...failed, tagged: 'sandbox' })).toBe('sandbox');
    expect(failureSource({ ...failed, tagged: 'authorization' })).toBe('authorization');
    expect(failureSource({ ...failed, tagged: 'adapter', signals: { network: 1 } })).toBe(
      'environment',
    );
    expect(failureSource({ ...failed, tagged: 'bogus' })).toBe('unknown');
    // Devredilecek işçi yokken kota: işçi çıkışı etiketine (adapter) rağmen quota.
    expect(
      failureSource({
        ...failed,
        error: 'İşçi çıkış kodu 1: You have hit your usage limit',
        tagged: 'adapter',
        declared: ['rate-limit'],
      }),
    ).toBe('quota');
    // Şema dışı çıktı: şemayı işçi zorlamıyorsa output.
    const inv = { ...base, state: 'invalid_output' as const, hasResult: false };
    expect(failureSource({ ...inv, structured: 'prompted' })).toBe('output');
    expect(failureSource({ ...inv, structured: 'native' })).toBe('adapter');
    // İşçi çıkış hatası sonuçtan önce gelir.
    expect(failureSource({ ...base, state: 'failed', error: 'İşçi çıkış kodu 1' })).toBe('adapter');
    expect(failureSource({ ...base, state: 'failed', hasResult: false, error: '?' })).toBe(
      'unknown',
    );
    // Ham akış yoksa işçi beyanı sinyal yerine kullanılır.
    expect(failureSource({ ...base, signals: null, declared: ['sandbox'] })).toBe('sandbox');
  });
});

const row = (o: Partial<JobMetrics>): JobMetrics => ({
  difficulty: 'standard',
  model: 'default',
  os: 'win32',
  config: 'sandbox=native',
  failure_source: null,
  job_id: 'j',
  task_id: 't',
  worker: 'codex',
  role: 'implementation',
  cohort: 'historical',
  version: null,
  completed: true,
  reviewed: true,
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
  it('tamamlanma ve M3 bağımsız; kabul incelenmiş işler içinde; kohortlar ayrı', () => {
    const rows = [
      row({}),
      row({ completed: false, accepted: false, changes_requested: true, duration_s: 30 }),
      row({ completed: false, interrupted_authz_event: true, signals: { sandbox: 1 } }),
      row({
        completed: false,
        reviewed: false,
        accepted: false,
        interrupted_authz_event: null,
        signals: null,
        interventions: 2,
      }),
      row({ cohort: 'current', worker: 'antigravity' }),
    ];
    const [codex] = aggregate(rows, 'historical');
    expect(codex).toMatchObject({
      worker: 'codex',
      jobs: 4,
      completion_rate: 25,
      acceptance_rate: 66.7,
      changes_requested_rate: 33.3,
      m3_event: 66.7,
      m3_event_jobs: 3,
      median_duration_s: 10,
      interventions_per_10: 5,
      signals: { sandbox: 1 },
    });
    expect(aggregate(rows, 'current').map((r) => r.worker)).toEqual(['antigravity']);
    expect(aggregate(rows, 'all')).toHaveLength(2);
    expect(codex!.group).toBeNull();
    expect(codex!.failure_sources).toEqual({});
  });

  it('boyuta göre gruplama ve kesinti kaynakları', () => {
    const rows = [
      row({ role: 'implementation', completed: false, failure_source: 'sandbox' }),
      row({ role: 'implementation' }),
      row({ role: 'review', completed: false, failure_source: 'model' }),
    ];
    const g = aggregate(rows, 'all', 'role');
    expect(g.map((x) => [x.worker, x.group, x.jobs, x.completion_rate])).toEqual([
      ['codex', 'implementation', 2, 50],
      ['codex', 'review', 1, 0],
    ]);
    expect(g[0]!.failure_sources).toEqual({ sandbox: 1 });
    expect(g[1]!.failure_sources).toEqual({ model: 1 });
  });

  it('müdahale aynı görevde ondan önce biten son işe yazılır (çift sayım yok)', () => {
    const j = (id: string, taskId: string, endedAt: string | null, worker = 'codex') =>
      ({ id, taskId, endedAt, worker }) as Job;
    const jobs = [
      j('a', 'T1', '2026-12-08T09:00:00Z'),
      j('b', 'T1', '2026-12-08T10:00:00Z', 'cirak'),
      j('c', 'T1', '2026-12-08T11:00:00Z'),
      j('d', 'T1', '2026-12-08T10:30:00Z', 'director'),
    ];
    const m = attributeInterventions(jobs, [
      { ts: '2026-12-08T10:45:00Z', task_id: 'T1' },
      { ts: '2026-12-08T08:00:00Z', task_id: 'T1' },
      { ts: '2026-12-08T10:45:00Z', task_id: null },
    ]);
    expect([...m.entries()]).toEqual([['b', 1]]);
  });
});

describe('store üzerinden', () => {
  let t: ReturnType<typeof tempDir>;
  beforeEach(() => {
    t = tempDir();
  });
  afterEach(() => t.cleanup());

  it('kohort runtime olayından; yönetici işleri alınmaz', () => {
    const jobDir = (id: string) => join(t.dir, 'jobs', id);
    mkdirSync(jobDir('a'), { recursive: true });
    writeFileSync(join(jobDir('a'), 'stdout.log'), cmd('npm test', 1, 'Error: spawn EPERM') + '\n');
    mkdirSync(join(t.dir, '.anafor', 'audit'), { recursive: true });
    writeFileSync(
      join(t.dir, '.anafor', 'audit', 'interventions.jsonl'),
      JSON.stringify({ ts: '2026-12-08T10:05:00Z', event: 'intervene_start', task_id: 'T1' }),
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
      { ...base, id: 'b', state: 'merged', result: { status: 'completed' }, endedAt: null },
      { ...base, id: 'c', state: 'running', result: null },
      { ...base, id: 'e', state: 'failed', result: null, error: 'Runner başlatılamadı' },
      { ...base, id: 'd', worker: 'director', state: 'merged', result: { status: 'completed' } },
    ];
    const fake = {
      paths: { root: t.dir, jobDir },
      listJobs: () => jobs,
      listEvents: (id: string) =>
        id === 'e'
          ? [{ type: 'failure_source', summary: 'environment' }]
          : id === 'b'
            ? [
                { type: 'runtime', summary: 'anafor 0.10.0 metrics=1 os=linux' },
                {
                  type: 'runtime_config',
                  summary: 'sandbox=native structured=native model=gpt-x windows_sandbox=n/a',
                },
              ]
            : [],
    } as unknown as Store;
    const ms = collectJobMetrics(fake);
    expect(ms.map((x) => x.job_id)).toEqual(['a', 'b', 'e']);
    expect(ms[2]).toMatchObject({ failure_source: 'environment', model: 'default' });
    expect(ms[0]).toMatchObject({
      cohort: 'historical',
      completed: false,
      reviewed: false,
      interrupted_authz_event: true,
      failure_source: 'sandbox',
      os: 'unknown',
      config: 'unknown',
      interventions: 1,
      duration_s: 60,
      auto_check: false,
    });
    expect(ms[1]).toMatchObject({
      cohort: 'current',
      version: '0.10.0',
      os: 'linux',
      config: 'sandbox=native structured=native windows_sandbox=n/a',
      model: 'gpt-x',
      completed: true,
      accepted: true,
      signals: null,
      interrupted_authz_event: null,
    });
  });
});
