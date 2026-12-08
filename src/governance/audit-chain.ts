import { createHash, randomUUID } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';

/**
 * Kurcalamaya dayanıklı denetim kaydı (#119, adım 6). Her yeni kayıt, dosyadaki bir önceki satırın
 * SHA-256 özetini `prev_sha256` alanında taşır; ilk kayıtta `null`. Aradaki bir kaydın silinmesi,
 * değiştirilmesi ya da araya zincirsiz kayıt eklenmesi `anafor doctor` ile görülür.
 *
 * Sınırlar: dosyanın tamamını yeniden yazabilen biri zinciri baştan kurabilir ya da alanı her
 * kayıttan silip günlüğü "zincir öncesi" gösterebilir (dış çapa yok); sondaki kayıtların silinmesi
 * zinciri bozmaz. Zincir kurcalamayı GÖRÜNÜR kılar, engellemez.
 */

const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

/** Kilit normalde milisaniyeler tutulur; bu süreden eski kilit, çökmüş yazıcıdan kalmıştır. */
const LOCK_STALE_MS = 2_000;
/** Bekleme bayatlık eşiğinden UZUN: çökmüş yazıcının kilidi beklerken aşılır. */
const LOCK_WAIT_MS = 5_000;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Bayat kilidi devralır. Kilit önce benzersiz bir ada taşınır, sonra içeriği gözlenen belirteçle
 * karşılaştırılır: arada başka bir yazıcının taze kilidi taşındıysa geri konur (yarış, #131 L1).
 */
function breakStale(lock: string): void {
  let token: string;
  try {
    if (Date.now() - statSync(lock).mtimeMs <= LOCK_STALE_MS) return;
    token = readFileSync(lock, 'utf8');
  } catch {
    return; // kilit bu arada kalktı
  }
  const moved = `${lock}.${randomUUID()}.stale`;
  try {
    renameSync(lock, moved);
  } catch {
    return; // başka bir bekleyen önce davrandı
  }
  try {
    if (readFileSync(moved, 'utf8') !== token && !existsSync(lock)) renameSync(moved, lock);
    else unlinkSync(moved);
  } catch {
    // en kötü durumda kilit kalkar; zincir kırılırsa doctor görür
  }
}

/**
 * Eşzamanlı yazıcılar aynı önceki kaydı göstermesin diye kısa süreli dosya kilidi. Kilit
 * alınamazsa kayıt yine yazılır (`chain_lock: "timeout"`): denetim kaydı kaybolmaz.
 */
function withLock<T>(file: string, fn: (locked: boolean) => T): T {
  const lock = `${file}.lock`;
  const token = randomUUID();
  const deadline = Date.now() + LOCK_WAIT_MS;
  let fd: number | null = null;
  while (fd === null) {
    try {
      fd = openSync(lock, 'wx');
      writeSync(fd, token);
    } catch {
      if (Date.now() > deadline) return fn(false);
      breakStale(lock);
      sleepSync(20);
    }
  }
  try {
    return fn(true);
  } finally {
    closeSync(fd);
    try {
      if (readFileSync(lock, 'utf8') === token) unlinkSync(lock);
    } catch {
      // kilit zaten kalkmış
    }
  }
}

/** Dosyanın son satırı; dosyanın yalnız sonu okunur (#131 L2). */
function lastLine(file: string): string | null {
  if (!existsSync(file)) return null;
  const fd = openSync(file, 'r');
  try {
    const size = fstatSync(fd).size;
    let chunk = 64 * 1024;
    for (;;) {
      const start = Math.max(0, size - chunk);
      const buf = Buffer.alloc(size - start);
      readSync(fd, buf, 0, buf.length, start);
      const lines = buf.toString('utf8').split('\n').filter(Boolean);
      // Baştaki parça yarım satır olabilir: en az iki satır ya da dosyanın başı gerekir.
      if (lines.length >= 2 || start === 0) return lines.length ? lines[lines.length - 1]! : null;
      chunk *= 4;
    }
  } finally {
    closeSync(fd);
  }
}

/** Kaydı zincire bağlayıp ekler; yazılan kaydı döndürür. */
export function appendChained<T extends object>(
  file: string,
  record: T,
): T & { prev_sha256: string | null } {
  return withLock(file, (locked) => {
    const prev = lastLine(file);
    const chained = {
      ...record,
      ...(locked ? {} : { chain_lock: 'timeout' }),
      prev_sha256: prev === null ? null : sha(prev),
    };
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
