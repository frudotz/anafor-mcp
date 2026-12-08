import { createHash } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { join } from 'node:path';

/**
 * Kurcalamaya dayanıklı denetim kaydı (#119, adım 6). Her yeni kayıt, dosyadaki bir önceki satırın
 * SHA-256 özetini `prev_sha256` alanında taşır; ilk kayıtta `null`. Aradaki bir kaydın silinmesi,
 * değiştirilmesi ya da araya zincirsiz kayıt eklenmesi `anafor doctor` ile görülür.
 *
 * Sınırlar: dosyanın tamamını yeniden yazabilen biri zinciri baştan kurabilir; sondaki kayıtların
 * silinmesi zinciri bozmaz. Zincir kurcalamayı GÖRÜNÜR kılar, engellemez.
 */

const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

const LOCK_STALE_MS = 10_000;
const LOCK_WAIT_MS = 3_000;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Eşzamanlı yazıcılar aynı önceki kaydı göstermesin diye kısa süreli dosya kilidi. */
function withLock<T>(file: string, fn: () => T): T {
  const lock = `${file}.lock`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  let fd: number | null = null;
  while (fd === null) {
    try {
      fd = openSync(lock, 'wx');
    } catch {
      try {
        if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) unlinkSync(lock);
      } catch {
        // kilit bu arada kalktı
      }
      if (Date.now() > deadline) throw new Error(`denetim kaydı kilidi alınamadı: ${lock}`);
      sleepSync(20);
    }
  }
  try {
    return fn();
  } finally {
    closeSync(fd);
    try {
      unlinkSync(lock);
    } catch {
      // kilit zaten kalkmış
    }
  }
}

function lastLine(file: string): string | null {
  if (!existsSync(file)) return null;
  const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean);
  return lines.length ? lines[lines.length - 1]! : null;
}

/** Kaydı zincire bağlayıp ekler; yazılan kaydı döndürür. */
export function appendChained<T extends object>(
  file: string,
  record: T,
): T & { prev_sha256: string | null } {
  return withLock(file, () => {
    const prev = lastLine(file);
    const chained = { ...record, prev_sha256: prev === null ? null : sha(prev) };
    appendFileSync(file, JSON.stringify(chained) + '\n');
    return chained;
  });
}

export interface ChainReport {
  file: string;
  records: number;
  /** Zincir öncesi (alan taşımayan) baştaki kayıtlar. */
  legacy: number;
  chained: number;
  /** Zinciri bozan satırlar (1 tabanlı). */
  broken: number[];
}

/** Bir denetim dosyasının zincirini doğrular. */
export function verifyChain(file: string): ChainReport {
  const lines = existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
  const report: ChainReport = { file, records: lines.length, legacy: 0, chained: 0, broken: [] };
  let started = false;
  lines.forEach((line, i) => {
    let rec: { prev_sha256?: unknown };
    try {
      rec = JSON.parse(line) as { prev_sha256?: unknown };
    } catch {
      report.broken.push(i + 1);
      return;
    }
    if (!Object.hasOwn(rec, 'prev_sha256')) {
      if (started) report.broken.push(i + 1);
      else report.legacy++;
      return;
    }
    started = true;
    report.chained++;
    const expected = i === 0 ? null : sha(lines[i - 1]!);
    if (rec.prev_sha256 !== expected) report.broken.push(i + 1);
  });
  return report;
}

/** Denetim dizinindeki (bağlam alt dizinleri dahil) zincirli kayıt dosyaları. */
export function chainFiles(auditDir: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number) => {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const n of names) {
      const p = join(dir, n);
      if (n === 'operations.jsonl') out.push(p);
      else if (depth < 1 && !n.includes('.')) walk(p, depth + 1);
    }
  };
  walk(auditDir, 0);
  return out.sort();
}
