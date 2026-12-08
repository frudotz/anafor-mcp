import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { auditDirFor } from '../core/audit-path.js';
import type { JobState } from '../core/states.js';
import { observeJob, AUTHZ_CLASSES } from '../governance/authz-observe.js';
import type { Job, Store } from '../store/store.js';
import { extractSignals, type ProviderSignals } from './provider-signals.js';

/**
 * Sağlayıcılar arası karşılaştırılabilir işçi metrikleri (#110, #122). Her ölçüt ayrı bir başarı
 * kriteridir; biri diğerinin yerine geçmez:
 * - tamamlanma: işçinin sonucu `completed` (genel görev tamamlama, M3'ten bağımsız);
 * - kabul ve düzeltme isteği: incelenmiş işler (`approved`, `merged`, `changes_requested`) içinde;
 * - otomatik kontrol: projenin test komutu geçti;
 * - M3 (olay): sağlayıcı akışında doğrulanabilir yetki/sandbox/ağ reddi görülen kesintiler hariç
 *   oran; M3 (beyan): işçinin sonuç metninden (karşılaştırma için);
 * - süre, token; müdahale: yönetici müdahalesi (`intervene_start`) aynı görevde ondan önce biten
 *   SON işe yazılır (24 saat içinde; görevsiz müdahaleler sayılamaz).
 * Kohort: `runtime` olayı (iş oluşturulurken yazılır) olan işler `current`, olmayanlar `historical`.
 * Yönetici devralma işleri (`director`) sağlayıcı olmadığı için alınmaz.
 */
export type Cohort = 'historical' | 'current';

const FINISHED_EXCLUDED: readonly JobState[] = [
  'queued',
  'starting',
  'running',
  'validating',
  'cancelled',
];

export interface JobMetrics {
  job_id: string;
  task_id: string;
  worker: string;
  role: string;
  cohort: Cohort;
  version: string | null;
  completed: boolean;
  reviewed: boolean;
  accepted: boolean;
  changes_requested: boolean;
  auto_check: boolean | null;
  duration_s: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cached_tokens: number | null;
  /** null: ham akış yok (ölçülemedi). */
  signals: ProviderSignals | null;
  interrupted_authz_event: boolean | null;
  interrupted_authz_declared: boolean;
  interventions: number;
}

interface Intervention {
  ts: string;
  task_id?: string | null;
}

function readInterventions(root: string): Intervention[] {
  try {
    // Bağlama göre (ör. ANAFOR_AUDIT_CONTEXT=bench) denetim dizini.
    return readFileSync(
      join(auditDirFor(join(root, '.anafor', 'audit')), 'interventions.jsonl'),
      'utf8',
    )
      .split('\n')
      .filter((l) => l.includes('"intervene_start"'))
      .flatMap((l) => {
        try {
          return [JSON.parse(l) as Intervention];
        } catch {
          return [];
        }
      });
  } catch {
    return [];
  }
}

const RUNTIME_RE = /^anafor (\S+)/;

export function jobMetrics(store: Store, job: Job, interventions = 0): JobMetrics | null {
  if (FINISHED_EXCLUDED.includes(job.state) || job.worker === 'director') return null;
  const worker = job.worker === 'claude-lite' ? 'cirak' : job.worker;
  const runtime = store.listEvents(job.id, 0, 20).find((e) => e.type === 'runtime');
  const version = runtime ? (RUNTIME_RE.exec(runtime.summary)?.[1] ?? null) : null;
  const obs = observeJob(job);
  const interrupted = obs?.interrupted ?? true;
  const signals = extractSignals(job.worker, join(store.paths.jobDir(job.id), 'stdout.log'));
  const authzSignal = signals ? Object.values(signals).some((n) => (n ?? 0) > 0) : null;
  const start = job.startedAt ? Date.parse(job.startedAt) : NaN;
  const end = job.endedAt ? Date.parse(job.endedAt) : NaN;
  const u = job.usage;
  return {
    job_id: job.id,
    task_id: job.taskId,
    worker,
    role: job.role,
    cohort: runtime ? 'current' : 'historical',
    version,
    completed: obs?.status === 'completed',
    reviewed: ['approved', 'merged', 'changes_requested'].includes(job.state),
    accepted: job.state === 'approved' || job.state === 'merged',
    changes_requested: job.state === 'changes_requested',
    auto_check: job.autoCheck ? job.autoCheck.passed : null,
    duration_s:
      Number.isFinite(start) && Number.isFinite(end) ? Math.round((end - start) / 1000) : null,
    input_tokens: u?.inputTokens ?? null,
    output_tokens: u?.outputTokens ?? null,
    cached_tokens: u?.cachedInputTokens ?? null,
    signals,
    interrupted_authz_event: authzSignal === null ? null : interrupted && authzSignal,
    interrupted_authz_declared: Boolean(obs?.classes.some((c) => AUTHZ_CLASSES.includes(c))),
    interventions,
  };
}

export interface WorkerMetricsRow {
  worker: string;
  cohort: Cohort | 'all';
  jobs: number;
  /** Genel görev tamamlama, % (bağımsız başarı kriteri). */
  completion_rate: number | null;
  acceptance_rate: number | null;
  changes_requested_rate: number | null;
  auto_check_pass_rate: number | null;
  /** M3, olay tabanlı, %: ham akışı olan işler üzerinden. */
  m3_event: number | null;
  /** Olay tabanlı ölçümün kapsadığı iş sayısı. */
  m3_event_jobs: number;
  /** M3, işçi beyanından, % (karşılaştırma için). */
  m3_declared: number | null;
  median_duration_s: number | null;
  median_input_tokens: number | null;
  median_output_tokens: number | null;
  /** 10 iş başına yönetici müdahalesi. */
  interventions_per_10: number | null;
  signals: ProviderSignals;
}

const pct = (a: number, b: number) => (b ? Math.round((a / b) * 1000) / 10 : null);
function median(xs: (number | null)[]): number | null {
  const v = xs.filter((x): x is number => typeof x === 'number').sort((a, b) => a - b);
  if (!v.length) return null;
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m]! : Math.round((v[m - 1]! + v[m]!) / 2);
}

export function aggregate(rows: JobMetrics[], cohort: Cohort | 'all'): WorkerMetricsRow[] {
  const by = new Map<string, JobMetrics[]>();
  for (const r of rows)
    if (cohort === 'all' || r.cohort === cohort) by.set(r.worker, [...(by.get(r.worker) ?? []), r]);
  return [...by.entries()]
    .map(([worker, js]) => {
      const n = js.length;
      const measured = js.filter((j) => j.interrupted_authz_event !== null);
      const checked = js.filter((j) => j.auto_check !== null);
      const reviewed = js.filter((j) => j.reviewed);
      const signals: ProviderSignals = {};
      for (const j of js)
        for (const [k, v] of Object.entries(j.signals ?? {}))
          signals[k as keyof ProviderSignals] =
            (signals[k as keyof ProviderSignals] ?? 0) + (v ?? 0);
      return {
        worker,
        cohort,
        jobs: n,
        completion_rate: pct(js.filter((j) => j.completed).length, n),
        acceptance_rate: pct(reviewed.filter((j) => j.accepted).length, reviewed.length),
        changes_requested_rate: pct(
          reviewed.filter((j) => j.changes_requested).length,
          reviewed.length,
        ),
        auto_check_pass_rate: pct(checked.filter((j) => j.auto_check).length, checked.length),
        m3_event: pct(measured.filter((j) => !j.interrupted_authz_event).length, measured.length),
        m3_event_jobs: measured.length,
        m3_declared: pct(js.filter((j) => !j.interrupted_authz_declared).length, n),
        median_duration_s: median(js.map((j) => j.duration_s)),
        median_input_tokens: median(js.map((j) => j.input_tokens)),
        median_output_tokens: median(js.map((j) => j.output_tokens)),
        interventions_per_10: n
          ? Math.round((js.reduce((a, j) => a + j.interventions, 0) / n) * 100) / 10
          : null,
        signals,
      };
    })
    .sort((a, b) => b.jobs - a.jobs || (a.worker < b.worker ? -1 : 1));
}

/** Müdahaleyi, aynı görevde ondan önce (24 saat içinde) biten son işe yazar. */
export function attributeInterventions(
  jobs: Job[],
  interventions: Intervention[],
): Map<string, number> {
  const out = new Map<string, number>();
  for (const iv of interventions) {
    const t = Date.parse(iv.ts);
    if (!iv.task_id || !Number.isFinite(t)) continue;
    let best: Job | null = null;
    let bestEnd = -Infinity;
    for (const j of jobs) {
      if (j.taskId !== iv.task_id || !j.endedAt || j.worker === 'director') continue;
      const e = Date.parse(j.endedAt);
      if (e <= t && t - e < 86_400_000 && e > bestEnd) {
        best = j;
        bestEnd = e;
      }
    }
    if (best) out.set(best.id, (out.get(best.id) ?? 0) + 1);
  }
  return out;
}

/** Store'daki bitmiş işlerin metrikleri. */
export function collectJobMetrics(store: Store): JobMetrics[] {
  const jobs = store.listJobs();
  const counts = attributeInterventions(jobs, readInterventions(store.paths.root));
  return jobs.flatMap((j) => {
    const m = jobMetrics(store, j, counts.get(j.id) ?? 0);
    return m ? [m] : [];
  });
}
