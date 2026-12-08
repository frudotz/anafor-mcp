import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { auditDirFor } from '../core/audit-path.js';
import { nowIso } from '../core/ids.js';
import type { Job, Store } from '../store/store.js';

/**
 * #110 A0, ölçüm (davranış değişmez): işçi sonuçlarındaki sağlayıcı retlerini sınıflandırır.
 * Sınıflar çakışabilir (bir iş hem sandbox hem ağ nedenli olabilir). Saf ve deterministiktir.
 */
export type RejectionClass =
  'sandbox' | 'approval' | 'network' | 'mcp' | 'permission' | 'tool-missing' | 'task' | 'other';

/** Yetki, sandbox ya da ağ nedenli sınıflar (M3 bunları sayar; task ve tool-missing saymaz). */
export const AUTHZ_CLASSES: readonly RejectionClass[] = [
  'sandbox',
  'approval',
  'network',
  'mcp',
  'permission',
];

const RULES: [RejectionClass, RegExp][] = [
  [
    'sandbox',
    /\bEPERM\b|\bEACCES\b|sandbox|access is denied|erişim engellendi|read-only file system|fork havuz|child (?:worker|process)|spawn (?:EPERM|UNKNOWN)/i,
  ],
  [
    'approval',
    /requires approval|approval request|rejects approval|approval is unavailable|onay (?:iste|gerek)/i,
  ],
  [
    'network',
    /network|ağ erişimi|\bENOTFOUND\b|\bEAI_AGAIN\b|\bECONNREFUSED\b|fetch failed|getaddrinfo/i,
  ],
  ['mcp', /mcp (?:tool|server|araç|sunucu)|mcp_servers|cancelled: interactive approval/i],
  [
    'permission',
    /permission denied|permission|izin (?:reddi|verilmedi|yok)|\bdenied\b|reddedildi/i,
  ],
  ['tool-missing', /bulunamadı|not found|not installed|kurulu değil|command not recognized/i],
  ['task', /test(?:ler)?S* başarısız|tests? failed|başarısızlık|\bfailing\b|eksik kaldı/i],
];

export interface JobObservation {
  job_id: string;
  worker: string;
  role: string;
  /** Sonuçtaki durum: completed, partial, blocked, failed ya da sonuç yoksa null. */
  status: string | null;
  classes: RejectionClass[];
}

/** Sonuç metinlerinden (engeller, testler, eksik gereksinimler, hata) ret sınıflarını çıkarır. */
export function classifyText(text: string): RejectionClass[] {
  const out = RULES.filter(([, re]) => re.test(text)).map(([c]) => c);
  return out;
}

function resultTexts(r: Record<string, unknown> | null, error: string | null): string {
  const parts: string[] = [];
  const add = (v: unknown) => {
    if (typeof v === 'string') parts.push(v);
    else if (Array.isArray(v)) v.forEach(add);
    else if (v && typeof v === 'object') Object.values(v).forEach(add);
  };
  if (r) for (const k of ['blockers', 'requirements_missing', 'tests', 'summary']) add(r[k]);
  if (error) parts.push(error);
  return parts.join('\n').slice(0, 50_000);
}

/** Tek işin gözlemi. Tamamlanan işte ret sınıfı aranmaz (kesinti yok). */
export function observeJob(
  job: Pick<Job, 'id' | 'worker' | 'role' | 'error'> & { result: unknown },
): JobObservation {
  const r =
    job.result && typeof job.result === 'object' ? (job.result as Record<string, unknown>) : null;
  const status = typeof r?.status === 'string' ? r.status : null;
  const interrupted = status !== 'completed';
  const classes = interrupted ? classifyText(resultTexts(r, job.error ?? null)) : [];
  return {
    job_id: job.id,
    worker: job.worker,
    role: job.role,
    status,
    classes: interrupted && !classes.length ? ['other'] : classes,
  };
}

export interface WorkerAuthzReport {
  worker: string;
  jobs: number;
  completed: number;
  interrupted: number;
  /** Tamamlanma oranı (sonucu olan işler içinde). */
  completion_rate: number | null;
  /** Yetki, sandbox ya da ağ nedenli kesintiler (AUTHZ_CLASSES). */
  authz_interrupted: number;
  /** M3: yetki, sandbox ya da ağ nedenli kesinti olmadan biten iş oranı. */
  m3: number | null;
  classes: Partial<Record<RejectionClass, number>>;
}

/** Store'daki işlerden işçi başına rapor (son `days` gün; 0 = tümü). */
export function collectWorkerAuthz(store: Store, days = 0, now = Date.now()): WorkerAuthzReport[] {
  const since = days > 0 ? now - days * 86_400_000 : 0;
  const by = new Map<string, WorkerAuthzReport>();
  for (const job of store.listJobs()) {
    if (since && Date.parse(job.createdAt) < since) continue;
    // Eski cirak adı (claude-lite) tek işçi altında toplanır (uyarı basmadan).
    const o = observeJob({ ...job, worker: job.worker === 'claude-lite' ? 'cirak' : job.worker });
    const w =
      by.get(o.worker) ??
      ({
        worker: o.worker,
        jobs: 0,
        completed: 0,
        interrupted: 0,
        completion_rate: null,
        authz_interrupted: 0,
        m3: null,
        classes: {},
      } as WorkerAuthzReport);
    w.jobs++;
    if (o.status === 'completed') w.completed++;
    else if (o.status !== null) w.interrupted++;
    for (const c of o.classes) w.classes[c] = (w.classes[c] ?? 0) + 1;
    if (o.classes.some((c) => AUTHZ_CLASSES.includes(c))) w.authz_interrupted++;
    by.set(o.worker, w);
  }
  for (const w of by.values()) {
    const n = w.completed + w.interrupted;
    const pct = (x: number) => Math.round(x * 1000) / 10;
    w.completion_rate = n ? pct(w.completed / n) : null;
    w.m3 = n ? pct(1 - w.authz_interrupted / n) : null;
  }
  return [...by.values()].sort((a, b) => b.jobs - a.jobs || (a.worker < b.worker ? -1 : 1));
}

/**
 * Gözlem modu: iş bitince `authorizations.jsonl`'a bir satır (karar `observed` ya da
 * `provider-rejected`). Yalnız kayıttır; hiçbir kararı etkilemez. Hata işi etkilemez.
 */
export function recordObservation(root: string, o: JobObservation): void {
  try {
    const dir = auditDirFor(join(root, '.anafor', 'audit'));
    mkdirSync(dir, { recursive: true });
    appendFileSync(
      join(dir, 'authorizations.jsonl'),
      JSON.stringify({
        ts: nowIso(),
        mode: 'observe',
        job_id: o.job_id,
        worker: o.worker,
        role: o.role,
        status: o.status,
        decision: o.classes.length ? 'provider-rejected' : 'observed',
        classes: o.classes,
      }) + '\n',
    );
  } catch {
    // gözlem kaydı işi etkilemez
  }
}
