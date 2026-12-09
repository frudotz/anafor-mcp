import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { auditDirFor } from '../core/audit-path.js';
import { appendChained, verifyChain } from './audit-chain.js';

/**
 * İnceleme geçmişi (#136): başlamış her inceleme işinin sonucu zincirli denetim kaydına yazılır.
 * Yönetici birleştirme kapısı geçmişi buradan okur; durum veritabanındaki iş kaydını silmek ya da
 * değiştirmek geçmişi değiştirmez. Zincir kurcalamayı fark edilir kılar (değiştirilemez kılmaz;
 * bkz. #138): bozuk zincirde kapı reddeder.
 */
export interface ReviewOutcome {
  job_id: string;
  task_id: string;
  worker: string;
  /**
   * Bitiş durumu: needs_review (sonuçlu) ya da cancelled / timed_out / invalid_output / failed;
   * başlangıç kaydı olup bitiş kaydı olmayan iş `unknown` (ör. süreç öldürüldü).
   */
  state: string;
  head: string | null;
  base: string | null;
  verified: boolean | null;
  /** Gönderim parmak izi: talimat, model, inceleme tabanı, dosyalar, ağ, süre sınırı (#136 M2). */
  dispatch_sha256: string;
  prior_job_ids: string[];
  retry_reason: string | null;
  /** Çözülmemiş en yüksek seviye (0 none … 4 critical); sonuç yoksa -1. */
  rank: number;
  findings: { severity: string; title: string; file: string | null }[];
  /** Sonuçsuz bitiş kullanım/oran sınırından mı (#136 M2: yeniden deneme sınırına sayılmaz). */
  rate_limited?: boolean;
}

export interface ReviewLedger {
  intact: boolean;
  broken: number[];
  /** İş başına son kayıt. */
  outcomes: Map<string, ReviewOutcome>;
  /** Bir yönetici birleştirme yetkisinde bağımsız incelemeyle yeniden denetlenmiş işler. */
  closed: Set<string>;
  /** Görev başına Anafor'un kabulde attığı commit'ler (iş commit'i ve görev dalı birleşmesi; #137). */
  commits: Map<string, Set<string>>;
}

/** Görev kabulünde Anafor'un attığı commit (#137): PR commit'leri buna bağlanmalı. */
export interface JobCommit {
  task_id: string;
  job_id: string;
  worker: string;
  /** İş dalındaki commit (değişiklik yoksa null). */
  commit: string | null;
  /** Görev dalına birleştirme commit'i. */
  integration: string | null;
}

export function recordJobCommit(auditDir: string, projectId: string, c: JobCommit): void {
  mkdirSync(auditDirFor(auditDir), { recursive: true });
  appendChained(ledgerFile(auditDir), {
    schema_version: 1,
    kind: 'job-commit',
    project_id: projectId,
    timestamp_utc: new Date().toISOString(),
    ...c,
  });
}

export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

const ledgerFile = (auditDir: string) => join(auditDirFor(auditDir), 'operations.jsonl');

/** İnceleme başlarken (kapsam okununca) yazılır: bitiş kaydı düşmese de iş geçmişte kalır (M3). */
export function recordReviewStarted(
  auditDir: string,
  projectId: string,
  outcome: ReviewOutcome,
): void {
  mkdirSync(auditDirFor(auditDir), { recursive: true });
  appendChained(ledgerFile(auditDir), {
    schema_version: 1,
    kind: 'review-started',
    project_id: projectId,
    timestamp_utc: new Date().toISOString(),
    ...outcome,
    state: 'unknown',
    rank: -1,
    findings: [],
  });
}

export function recordReviewOutcome(
  auditDir: string,
  projectId: string,
  outcome: ReviewOutcome,
): void {
  mkdirSync(auditDirFor(auditDir), { recursive: true });
  appendChained(ledgerFile(auditDir), {
    schema_version: 1,
    kind: 'review-outcome',
    project_id: projectId,
    timestamp_utc: new Date().toISOString(),
    ...outcome,
  });
}

/** Zincirli kayıttan inceleme geçmişi ve kapatılmış işler. */
export function readReviewLedger(auditDir: string): ReviewLedger {
  const file = ledgerFile(auditDir);
  const outcomes = new Map<string, ReviewOutcome>();
  const closed = new Set<string>();
  const commits = new Map<string, Set<string>>();
  if (!existsSync(file)) return { intact: true, broken: [], outcomes, closed, commits };
  const report = verifyChain(file);
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    let r: Record<string, unknown>;
    try {
      r = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (r.kind === 'review-outcome' && typeof r.job_id === 'string')
      outcomes.set(r.job_id, r as unknown as ReviewOutcome);
    // Bitiş kaydı yoksa başlangıç kaydı geçerlidir: sonuçsuz (`unknown`) sayılır.
    if (r.kind === 'review-started' && typeof r.job_id === 'string' && !outcomes.has(r.job_id))
      outcomes.set(r.job_id, r as unknown as ReviewOutcome);
    if (r.kind === 'job-commit' && typeof r.task_id === 'string') {
      const set = commits.get(r.task_id) ?? new Set<string>();
      for (const c of [r.commit, r.integration])
        if (typeof c === 'string') set.add(c.toLowerCase());
      commits.set(r.task_id, set);
    }
    const review = (r.kind === 'merge-authorization' ? r.review : null) as {
      rechecked?: unknown;
    } | null;
    if (Array.isArray(review?.rechecked))
      for (const id of review.rechecked) if (typeof id === 'string') closed.add(id);
  }
  return { intact: report.broken.length === 0, broken: report.broken, outcomes, closed, commits };
}
