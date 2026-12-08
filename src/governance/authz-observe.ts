import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { auditDirFor } from '../core/audit-path.js';
import { nowIso } from '../core/ids.js';
import type { JobState } from '../core/states.js';
import type { Job, Store } from '../store/store.js';

/**
 * #110 A0, ölçüm (davranış değişmez): işçi işlerinin kesintilerini ve sağlayıcı reddi sınıflarını
 * çıkarır. Sınıflar çakışabilir. Saf ve deterministiktir. Girdi işçi çıktısıdır (güvenilmez): metrik
 * yalnız gözlemdir; bir kapı olarak kullanılmadan önce olay tabanlı sınıflandırmayla desteklenmeli.
 */
export type RejectionClass =
  | 'sandbox'
  | 'approval'
  | 'network'
  | 'mcp'
  | 'permission'
  | 'rate-limit'
  | 'tool-missing'
  | 'task'
  | 'other';

/** Yetki, sandbox ya da ağ nedenli sınıflar: M3 yalnız bunları kesinti sayar. */
export const AUTHZ_CLASSES: readonly RejectionClass[] = [
  'sandbox',
  'approval',
  'network',
  'mcp',
  'permission',
];

// Desenler serbest metindeki konu adlarını (ör. "sandbox README", "permissions-cmd.ts") değil, hata
// ifadelerini yakalar. Girdi 50.000 karakterle sınırlı; desenlerde iç içe niceleyici yok.
const RULES: [RejectionClass, RegExp][] = [
  [
    'sandbox',
    /\bEPERM\b|\bEACCES\b|sandbox(?:ed)? (?:denied|blocked|restriction|error)|access is denied|erişim engellendi|read-only file system|fork havuz|child worker|spawn (?:EPERM|UNKNOWN)/i,
  ],
  [
    'approval',
    /requires approval|approval request|rejects approval|approval is unavailable|onay (?:iste|gerek)/i,
  ],
  [
    'network',
    /network (?:access|unreachable|disabled|error)|ağ erişimi|\bENOTFOUND\b|\bEAI_AGAIN\b|\bECONNREFUSED\b|\bETIMEDOUT\b|fetch failed|getaddrinfo/i,
  ],
  ['mcp', /mcp (?:tool|server|araç|sunucu)|mcp_servers|cancelled: interactive approval/i],
  [
    'permission',
    /permission denied|permissions? required|operation not permitted|izin (?:reddi|verilmedi|yok)|reddedildi/i,
  ],
  ['rate-limit', /rate limit|usage limit|quota exceeded|kota (?:doldu|aşıldı)/i],
  ['tool-missing', /bulunamadı|not found|not installed|kurulu değil|is not recognized/i],
  ['task', /tests? failed|test(?:ler)?\s+başarısız|başarısızlık|\bfailing\b/i],
];

/** Sınıflandırılmayan, henüz bitmemiş durumlar. */
const NOT_TERMINAL: readonly JobState[] = ['queued', 'starting', 'running', 'validating'];

export interface JobObservation {
  job_id: string;
  worker: string;
  role: string;
  /** Sonuç durumu (completed, partial, blocked…) ya da sonuç yoksa iş durumu. */
  status: string;
  interrupted: boolean;
  classes: RejectionClass[];
}

export function classifyText(text: string): RejectionClass[] {
  const t = text.slice(0, 50_000);
  return RULES.filter(([, re]) => re.test(t)).map(([c]) => c);
}

function resultTexts(r: Record<string, unknown> | null, error: string | null): string {
  const parts: string[] = [];
  const add = (v: unknown, depth: number) => {
    if (depth > 4) return;
    if (typeof v === 'string') parts.push(v);
    else if (Array.isArray(v)) v.forEach((x) => add(x, depth + 1));
    else if (v && typeof v === 'object') Object.values(v).forEach((x) => add(x, depth + 1));
  };
  // Özet (summary) bilerek alınmaz: düzyazıdaki kod ve konu adları yanlış pozitif üretir.
  if (r) for (const k of ['blockers', 'requirements_missing', 'tests']) add(r[k], 0);
  if (error) parts.push(error);
  return parts.join('\n');
}

/**
 * Tek işin gözlemi. Bitmemiş (queued, running…) ve iptal edilen işler için null.
 * Kesinti: sonuç `completed` değilse ya da iş sonuçsuz bittiyse (failed, timed_out, invalid_output,
 * failed_over).
 */
export function observeJob(
  job: Pick<Job, 'id' | 'worker' | 'role' | 'error' | 'state'> & { result: unknown },
): JobObservation | null {
  if (NOT_TERMINAL.includes(job.state) || job.state === 'cancelled') return null;
  const r =
    job.result && typeof job.result === 'object' ? (job.result as Record<string, unknown>) : null;
  const status = typeof r?.status === 'string' ? r.status : job.state;
  const interrupted = status !== 'completed';
  const found = interrupted ? classifyText(resultTexts(r, job.error ?? null)) : [];
  return {
    job_id: job.id,
    worker: job.worker,
    role: job.role,
    status,
    interrupted,
    classes: interrupted && !found.length ? ['other'] : found,
  };
}

export interface WorkerAuthzReport {
  worker: string;
  /** Bitmiş (iptal edilmemiş) işler. */
  jobs: number;
  completed: number;
  interrupted: number;
  /** Tamamlanma oranı, %. */
  completion_rate: number | null;
  /** Yetki, sandbox ya da ağ nedenli kesintiler (AUTHZ_CLASSES). */
  authz_interrupted: number;
  /**
   * M3, %: yetki, sandbox ya da ağ nedenli kesintiye uğramayan işlerin oranı. Görev, araç eksikliği,
   * kota ve sınıfsız kesintiler M3'ü düşürmez (tamamlanma oranı ayrıca verilir).
   */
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
    if (!o) continue;
    const w = by.get(o.worker) ?? {
      worker: o.worker,
      jobs: 0,
      completed: 0,
      interrupted: 0,
      completion_rate: null,
      authz_interrupted: 0,
      m3: null,
      classes: {},
    };
    w.jobs++;
    if (o.interrupted) w.interrupted++;
    else w.completed++;
    for (const c of o.classes) w.classes[c] = (w.classes[c] ?? 0) + 1;
    if (o.classes.some((c) => AUTHZ_CLASSES.includes(c))) w.authz_interrupted++;
    by.set(o.worker, w);
  }
  const pct = (x: number) => Math.round(x * 1000) / 10;
  for (const w of by.values()) {
    w.completion_rate = w.jobs ? pct(w.completed / w.jobs) : null;
    w.m3 = w.jobs ? pct((w.jobs - w.authz_interrupted) / w.jobs) : null;
  }
  return [...by.values()].sort((a, b) => b.jobs - a.jobs || (a.worker < b.worker ? -1 : 1));
}

/**
 * Gözlem modu: iş bitince `authorizations.jsonl`'a bir satır (karar `observed` ya da
 * `provider-rejected`). Yalnız kayıttır; hiçbir hata işi etkilemez.
 */
export function recordJobObservation(root: string, job: Parameters<typeof observeJob>[0]): void {
  try {
    const o = observeJob(job);
    if (!o) return;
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
        decision: o.classes.some((c) => AUTHZ_CLASSES.includes(c))
          ? 'provider-rejected'
          : 'observed',
        classes: o.classes,
      }) + '\n',
    );
  } catch {
    // gözlem kaydı işi etkilemez
  }
}
