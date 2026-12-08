import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  lstatSync,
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
 * Meşru yazıcılar temel kaydı yalnız KENDİ yazdıkları yollar için günceller; böylece o anda diskte
 * duran başka bir değişiklik (ör. işçinin) meşru bir yazımla birlikte kabul edilmez.
 *
 * Sınır: OS sandbox'ı olmayan bir işçi kullanıcıyla aynı yetkiyle çalışır; temel kayıt dosyasını
 * da yeniden yazabilir. Dosya tabanlı hiçbir bütünlük denetimi buna karşı sınır olamaz. Bu yüzden
 * bu katman tek başına güvenlik sınırı sayılmaz; `security.require_os_sandbox` yazma işlerini
 * yalnız OS sandbox'lı işçilere verir.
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
      // Sembolik bağ içerikten bağımsız olarak fark sayılır (hedefi sonradan değiştirilebilir).
      if (lstatSync(join(root, rel)).isSymbolicLink()) {
        out[rel] = { sha256: 'symlink', content: '' };
        continue;
      }
      const buf = readFileSync(join(root, rel));
      out[rel] = { sha256: sha(buf), content: buf.toString('base64') };
    } catch {
      // okunamayan dosya yok sayılır; fark olarak görünür
    }
  }
  return out;
}

export function loadBaseline(root: string): ProtectedSnapshot | null {
  const s = baselineState(root);
  return s === 'missing' || s === 'corrupt' ? null : s;
}

/** Temel kayıt durumu: yok, bozuk ya da kayıt. Bozuk kayıt ilk kullanım sayılmaz (fail-closed). */
export function baselineState(root: string): ProtectedSnapshot | 'missing' | 'corrupt' {
  if (!existsSync(baselinePath(root))) return 'missing';
  try {
    const v = JSON.parse(readFileSync(baselinePath(root), 'utf8')) as { files?: ProtectedSnapshot };
    return v.files && typeof v.files === 'object' && !Array.isArray(v.files) ? v.files : 'corrupt';
  } catch {
    return 'corrupt';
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

/**
 * Güncel durumu temel kayda işler. `paths` verilirse yalnız o yollar güncellenir (meşru
 * yazıcılar); verilmezse tüm korunan dosyalar kabul edilir (ilk kullanım ya da kullanıcının
 * `anafor protect accept` komutu). Temel kayıt yoksa ya da bozuksa yol kapsamlı çağrı yalnız o
 * yolları yazar; diğer dosyalar kayıtsız kalır ve fark olarak görünür.
 */
export function acceptBaseline(
  root: string,
  reason: string,
  paths?: string[],
  env: NodeJS.ProcessEnv = process.env,
): ProtectedSnapshot {
  const cur = snapshot(root);
  let files: ProtectedSnapshot = cur;
  // Temel kayıt hiç yoksa (ilk kullanım) yol kapsamlı çağrı da tam anlık görüntü alır; aksi halde
  // kısmi bir kayıt ilk kullanım görüntüsünün yerini tutar ve kullanıcıya haksız fark gösterilir.
  const prior = baselineState(root);
  if (paths && prior !== 'missing') {
    files = { ...(prior === 'corrupt' ? {} : prior) };
    for (const p of paths.map((x) => x.split('\\').join('/'))) {
      if (cur[p]) files[p] = cur[p];
      else delete files[p];
    }
  }
  if (!existsSync(anaforDir(root))) return files;
  writeFileSync(
    baselinePath(root),
    JSON.stringify({ updated_at: new Date().toISOString(), reason, files }, null, 2) + '\n',
  );
  securityAudit(
    root,
    {
      event: 'protected_baseline_accepted',
      reason,
      scope: paths && prior !== 'missing' ? 'paths' : 'all',
      files: paths && prior !== 'missing' ? paths : Object.keys(files),
    },
    env,
  );
  return files;
}

/**
 * Temel kayıt yoksa oluşturur (ilk kullanımda güven). Bozuk kayıt yeniden güvenilmez: `null`.
 */
export function ensureBaseline(root: string): ProtectedSnapshot | null {
  const s = baselineState(root);
  if (s === 'corrupt') return null;
  return s === 'missing' ? acceptBaseline(root, 'initial') : s;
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

/**
 * Diski temel kayda döndürür; geri yüklenen yolları verir. Yazmadan önce hedef silinir: işçinin
 * bıraktığı sembolik bağ ya da bağlantı izlenmez, Anafor başka bir dosyanın üzerine yazmaz.
 */
export function restoreProtected(root: string, base: ProtectedSnapshot): string[] {
  const diff = diffProtected(base, snapshot(root));
  const touched: string[] = [];
  for (const rel of [...diff.changed, ...diff.removed]) {
    // Sembolik bağ kaydı içerik taşımaz: geri yüklenemez, iş başarısız sayılır (fail-closed).
    if (base[rel]!.sha256 === 'symlink') throw new Error(`cannot restore symbolic link: ${rel}`);
    const abs = join(root, rel);
    const parent = dirname(abs);
    const pst = lstatSync(parent, { throwIfNoEntry: false });
    if (pst && !pst.isDirectory()) rmSync(parent, { force: true });
    mkdirSync(parent, { recursive: true });
    rmSync(abs, { force: true, recursive: true });
    writeFileSync(abs, Buffer.from(base[rel]!.content, 'base64'), { flag: 'wx' });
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
