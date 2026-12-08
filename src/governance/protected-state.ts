import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { auditDirFor } from '../core/audit-path.js';

/**
 * Korunan durum (#110, ADR-0024 §4, Yetkilendirme Katmanı §6.1).
 *
 * Asıl sınır işletim sistemi yalıtımıdır (Codex sandbox'ı; macOS/Linux'ta cirak sandbox'ı). Bu
 * modül işçiden bağımsız ikinci savunma hattıdır:
 *  - Anafor'un meşru yazıcıları (politika oluşturma, grant, kurulum, kullanıcının
 *    `anafor protect accept` komutu) her yazımdan sonra temel kaydı günceller.
 *  - Runner her işten sonra diski temel kayıtla karşılaştırır; fark varsa geri yükler ve işi
 *    başarısız sayar.
 *  - Yetki kararları (`operation_authorize`) temel kayıtla uyuşmayan durumda verilmez.
 *
 * Sınır: OS sandbox'ı olmayan bir işçi (yerel Windows'ta cirak) temel kayıt dosyasını da
 * değiştirebilir. Bu yüzden bu katman tek başına güvenlik sınırı sayılmaz.
 */

export const BASELINE_FILE = 'protected-baseline.json';

export interface ProtectedEntry {
  sha256: string;
  /** base64 */
  content: string;
}
export type ProtectedSnapshot = Record<string, ProtectedEntry>;
export interface ProtectedDiff {
  changed: string[];
  added: string[];
  removed: string[];
}

const anaforDir = (root: string) => join(root, '.anafor');
const baselinePath = (root: string) => join(anaforDir(root), BASELINE_FILE);
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

/** Korunan dosyalar (kökten göreli, `/` ile): yetki, ayar ve grant dosyaları. */
export function protectedFiles(root: string): string[] {
  const files = ['.anafor/policy.json', '.anafor/config.json', 'anafor.config.json'].filter((f) =>
    existsSync(join(root, f)),
  );
  try {
    for (const name of readdirSync(join(anaforDir(root), 'grants')).sort())
      if (name.endsWith('.json')) files.push(`.anafor/grants/${name}`);
  } catch {
    // grant dizini yok
  }
  return files;
}

export function snapshot(root: string): ProtectedSnapshot {
  const out: ProtectedSnapshot = {};
  for (const rel of protectedFiles(root)) {
    try {
      const buf = readFileSync(join(root, rel));
      out[rel] = { sha256: sha(buf), content: buf.toString('base64') };
    } catch {
      // okunamayan dosya yok sayılır; fark olarak görünür
    }
  }
  return out;
}

export function loadBaseline(root: string): ProtectedSnapshot | null {
  try {
    const v = JSON.parse(readFileSync(baselinePath(root), 'utf8')) as { files?: ProtectedSnapshot };
    return v.files && typeof v.files === 'object' ? v.files : null;
  } catch {
    return null;
  }
}

export function securityAudit(
  root: string,
  record: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env,
): void {
  try {
    const dir = auditDirFor(join(anaforDir(root), 'audit'), env);
    mkdirSync(dir, { recursive: true });
    appendFileSync(
      join(dir, 'security.jsonl'),
      JSON.stringify({ ts: new Date().toISOString(), ...record }) + '\n',
    );
  } catch {
    // denetim kaydı yazılamasa da karar uygulanır
  }
}

/** Meşru bir yazımdan sonra güncel durumu temel kayıt olarak kabul eder. */
export function acceptBaseline(
  root: string,
  reason: string,
  env: NodeJS.ProcessEnv = process.env,
): ProtectedSnapshot {
  const files = snapshot(root);
  if (!existsSync(anaforDir(root))) return files;
  writeFileSync(
    baselinePath(root),
    JSON.stringify({ updated_at: new Date().toISOString(), reason, files }, null, 2) + '\n',
  );
  securityAudit(
    root,
    { event: 'protected_baseline_accepted', reason, files: Object.keys(files) },
    env,
  );
  return files;
}

/** Temel kayıt yoksa oluşturur (ilk kullanımda güven). */
export function ensureBaseline(root: string): ProtectedSnapshot {
  return loadBaseline(root) ?? acceptBaseline(root, 'initial');
}

export function diffProtected(base: ProtectedSnapshot, cur: ProtectedSnapshot): ProtectedDiff {
  const changed: string[] = [];
  const added: string[] = [];
  const removed: string[] = [];
  for (const [k, v] of Object.entries(cur)) {
    if (!base[k]) added.push(k);
    else if (base[k].sha256 !== v.sha256) changed.push(k);
  }
  for (const k of Object.keys(base)) if (!cur[k]) removed.push(k);
  return { changed, added, removed };
}

export const diffEmpty = (d: ProtectedDiff) =>
  d.changed.length + d.added.length + d.removed.length === 0;

/** Temel kayıtla karşılaştırma. Temel kayıt yoksa `baseline: false` döner. */
export function verifyProtected(root: string): {
  ok: boolean;
  baseline: boolean;
  diff: ProtectedDiff;
} {
  const base = loadBaseline(root);
  if (!base) return { ok: false, baseline: false, diff: { changed: [], added: [], removed: [] } };
  const diff = diffProtected(base, snapshot(root));
  return { ok: diffEmpty(diff), baseline: true, diff };
}

/** Diski temel kayda döndürür; geri yüklenen yolları verir. */
export function restoreProtected(root: string, base: ProtectedSnapshot): string[] {
  const diff = diffProtected(base, snapshot(root));
  const touched: string[] = [];
  for (const rel of [...diff.changed, ...diff.removed]) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, Buffer.from(base[rel]!.content, 'base64'));
    touched.push(rel);
  }
  for (const rel of diff.added) {
    rmSync(join(root, rel), { force: true });
    touched.push(rel);
  }
  return touched;
}

export function describeDiff(d: ProtectedDiff): string {
  const parts = [
    d.changed.length ? `değişen: ${d.changed.join(', ')}` : '',
    d.added.length ? `eklenen: ${d.added.join(', ')}` : '',
    d.removed.length ? `silinen: ${d.removed.join(', ')}` : '',
  ].filter(Boolean);
  return parts.join('; ');
}
