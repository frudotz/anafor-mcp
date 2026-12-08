import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { Role } from '../contracts/worker-result.js';
import { withLock } from '../governance/audit-chain.js';
import { anaforHome } from '../limits/limits.js';
import { decideGate } from './gate.js';
import type { ScanResult } from './skillspector.js';

/**
 * Güvenilir MCP kaydı (#110 A1). Bir MCP sunucusunun araçlarının işçide OTOMATİK onaylanması yalnız
 * bu kayda dayanır. Kayıt kullanıcı kapsamındadır (`~/.anafor/mcp-trust.json`) ve yalnız
 * etkileşimli terminalde `anafor ext trust` ile oluşur. İşçi korumaları dosya araçlarıyla bu
 * dosyaya yazmayı ve `ext trust|untrust` komutlarını engeller; Codex işçisinin sandbox'ı bu dizine
 * ulaşamaz. OS sandbox'ı olmayan bir işçinin kabuğu yine de yazabilir: bu yüzden kayıt tek başına
 * güvenlik garantisi değildir (bkz. `security.require_os_sandbox`).
 *
 * Her işte yeniden doğrulanır:
 * - komut birebir aynı; çalıştırılabilir dosyanın ve dosya argümanlarının SHA-256 özeti aynı;
 * - kaynak dizinin tam ağaç özeti (bağımlılıklar `node_modules`, `.venv` ve sürüm dosyaları dahil).
 *   Sembolik bağlar ve bağlantı noktaları hedeflerine kadar izlenir ve hedef içerik özetlenir;
 *   hedef proje içindeyse kayıt güvenilir sayılmaz.
 * Herhangi biri değişirse kayıt kalıcı olarak geçersiz işaretlenir; yeniden tarama gerekir. Onay
 * sunucunun tamamına değil, listelenen araçlara ve isteğe bağlı rollere verilir.
 *
 * Sağlayıcıdan bağımsızdır: `trustedGrants` sonucunu her adaptör kendi biçimine çevirir.
 */

export interface McpTrustRecord {
  name: string;
  /** Kaydın geçerli olduğu proje (gerçek yol). */
  project_root: string;
  command: string[];
  executable: { path: string; sha256: string };
  /** Komuttaki dosya argümanları (kaynak dizin dışında kalanlar; gerçek yol → özet). */
  files: Record<string, string>;
  source: { dir: string; tree_sha256: string; version: string | null };
  scan: { scanner: string; score: number; recommendation: string; scanned_at: string };
  /** Otomatik onaylanan araçlar (boş olamaz). */
  tools: string[];
  /** Yalnız bu rollerde (boşsa tüm roller). */
  roles: Role[];
  trusted_at: string;
  invalidated?: { at: string; reason: string };
}

export interface McpGrant {
  name: string;
  /** Doğrulanmış çalıştırılabilir dosyanın tam yolu (sağlayıcı yeniden çözümlemez). */
  command: string;
  args: string[];
  /** Sunucunun çalışma dizini: kaynak dizin (göreli argümanlar doğrulandığı gibi çözülür). */
  cwd: string;
  tools: string[];
}

export type TrustStatus = 'ok' | 'changed' | 'missing' | 'invalidated';

const NAME = /^[A-Za-z0-9_-]{1,64}$/;
/** Araç adı TOML anahtarına doğrudan girer: nokta ve tırnak yok. */
const TOOL = /^[A-Za-z0-9_-]{1,128}$/;
const ROLES: readonly Role[] = ['implementation', 'review', 'analysis', 'test'];
/** Satır içi kod, modül ya da ortam dosyası yükleyen uzun bayraklar (her komutta, harf duyarsız). */
const INLINE_LONG = new Set([
  '--eval',
  '--print',
  '--command',
  '--require',
  '--import',
  '--loader',
  '--experimental-loader',
  '--env-file',
  '--env-file-if-exists',
  '--encodedcommand',
]);
/**
 * Yorumlayıcılar ve kabuklar (#133 takip LOW-1/2): kısa bayrak kuralları yalnız bunlarda uygulanır.
 * Baştaki harf dizisinde `c`, `e`, `m`, `p`, `r` ya da `X` varsa (`-c`, `-cimport…`, `-mjson.tool`,
 * `-IsBuc`, `-Xdev`, `-Command`) ret; büyük harf duyarlıdır (Python `-E`, `-I`, `-B` serbest).
 * Diğer çalıştırılabilir dosyaların tek tireli seçenekleri (`-port`, `-dir`) etkilenmez.
 */
const INTERPRETER =
  /^(?:node|nodejs|python|pythonw|py|ruby|perl|php|deno|lua|luajit|julia|rscript|pwsh|powershell|bash|sh|zsh|dash|ksh|fish|cmd)(?:[\d.]*)$/;
const INLINE_SHORT = /^-[A-Za-z]*[cemprX]/;
/** Çalışma anında paket indiren/çalıştıran araçlar: içerik özete girmez. */
const RUNNERS = new Set([
  'npx',
  'pnpx',
  'bunx',
  'uvx',
  'pipx',
  'npm',
  'pnpm',
  'yarn',
  'bun',
  'deno',
  'uv',
]);
/** Ağaç özeti sınırları: her işte okunur, sınırsız olamaz. */
const MAX_FILES = 50_000;
const MAX_BYTES = 512 * 1024 * 1024;

const trustFile = (env?: NodeJS.ProcessEnv) => join(anaforHome(env), 'mcp-trust.json');

const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');

const inside = (parent: string, child: string) => {
  const r = relative(parent, child);
  return r === '' || (!r.startsWith('..') && !isAbsolute(r));
};

const absolute = (p: unknown): p is string => typeof p === 'string' && isAbsolute(p);

/** Okunan kaydın alanları yeniden doğrulanır; bozuk ya da sahte görünen kayıt yok sayılır. */
function validRecord(r: unknown): r is McpTrustRecord {
  const x = r as McpTrustRecord;
  return (
    !!x &&
    typeof x.name === 'string' &&
    NAME.test(x.name) &&
    x.name !== 'anafor' &&
    absolute(x.project_root) &&
    Array.isArray(x.command) &&
    x.command.length > 0 &&
    x.command.every((c) => typeof c === 'string') &&
    absolute(x.executable?.path) &&
    typeof x.executable.sha256 === 'string' &&
    absolute(x.source?.dir) &&
    typeof x.source.tree_sha256 === 'string' &&
    Array.isArray(x.tools) &&
    x.tools.length > 0 &&
    x.tools.every((t) => typeof t === 'string' && TOOL.test(t)) &&
    Array.isArray(x.roles) &&
    x.roles.every((ro) => ROLES.includes(ro)) &&
    typeof x.files === 'object' &&
    x.files !== null &&
    Object.keys(x.files).every(absolute)
  );
}

export function readTrust(env?: NodeJS.ProcessEnv): McpTrustRecord[] {
  try {
    const d = JSON.parse(readFileSync(trustFile(env), 'utf8')) as { servers?: unknown[] };
    return Array.isArray(d.servers) ? d.servers.filter(validRecord) : [];
  } catch {
    return [];
  }
}

/** Kilit altında oku-değiştir-yaz: eşzamanlı işler bir geçersizlemeyi ya da kaydı kaybetmez. */
function updateTrust(
  env: NodeJS.ProcessEnv | undefined,
  fn: (list: McpTrustRecord[]) => McpTrustRecord[],
): void {
  const file = trustFile(env);
  mkdirSync(dirname(file), { recursive: true });
  withLock(file, () => {
    const next = fn(readTrust(env));
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ version: 1, servers: next }, null, 2) + '\n');
    renameSync(tmp, file);
  });
}

function hashFile(
  p: string,
  budget: { files: number; bytes: number },
  h: ReturnType<typeof createHash>,
): void {
  const size = statSync(p).size;
  budget.files++;
  budget.bytes += size;
  if (budget.files > MAX_FILES || budget.bytes > MAX_BYTES)
    throw new Error(`kaynak ağacı özet sınırını aşıyor (${MAX_FILES} dosya / ${MAX_BYTES} bayt)`);
  const fd = openSync(p, 'r');
  try {
    const buf = Buffer.alloc(1024 * 1024);
    let n: number;
    while ((n = readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
  } finally {
    closeSync(fd);
  }
}

/**
 * Bağımlılıklar dahil tam ağaç özeti (yalnız `.git` hariç). Sembolik bağlar ve bağlantı noktaları
 * gerçek hedeflerine kadar izlenir; hedef `forbidden` dizinlerinden birinin içindeyse hata (işçi
 * değiştirebilir). Yalnız düzenli dosyalar okunur; FIFO, soket ve aygıt dosyaları reddedilir.
 */
export function treeDigest(dir: string, forbidden: string[] = []): string {
  const h = createHash('sha256');
  const budget = { files: 0, bytes: 0 };
  const visited = new Set<string>();
  const check = (real: string, rel: string) => {
    for (const f of forbidden)
      if (inside(f, real)) throw new Error(`bağ hedefi proje içinde: ${rel} → ${real}`);
  };
  const entry = (p: string, rel: string) => {
    const st = lstatSync(p, { throwIfNoEntry: false });
    if (!st) return;
    if (st.isSymbolicLink() || (!st.isFile() && !st.isDirectory())) {
      let real: string;
      try {
        real = realpathSync(p);
      } catch {
        h.update(`B ${rel}\0`); // kırık bağ
        return;
      }
      check(real, rel);
      const t = statSync(real);
      h.update(`L ${rel}\0`);
      if (t.isDirectory()) walk(real, rel);
      else if (t.isFile()) hashFile(real, budget, h.update(`F ${rel}\0`));
      else throw new Error(`düzenli dosya değil: ${rel}`);
      h.update('\0');
      return;
    }
    if (st.isDirectory()) walk(p, rel);
    else {
      hashFile(p, budget, h.update(`F ${rel}\0`));
      h.update('\0');
    }
  };
  const walk = (d: string, relBase: string) => {
    const real = realpathSync(d);
    // Projenin atasını gösteren bağ: proje dosyaları özetlenmez, reddedilir (#133 L4).
    for (const f of forbidden)
      if (inside(real, f))
        throw new Error(`bağ hedefi projeyi kapsıyor: ${relBase || '.'} → ${real}`);
    if (visited.has(real)) {
      h.update(`C ${relBase}\0`); // döngü
      return;
    }
    visited.add(real);
    for (const name of readdirSync(d).sort()) {
      if (name === '.git') continue;
      entry(join(d, name), relBase ? `${relBase}/${name}` : name);
    }
  };
  check(realpathSync(dir), '.');
  walk(dir, '');
  return h.digest('hex');
}

/** Komutun çalıştırılabilir dosyası: yol (kaynak dizine göre) ya da PATH araması. */
export function resolveExecutable(
  cmd: string,
  base: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const isFile = (p: string) => {
    try {
      return statSync(p).isFile();
    } catch {
      return false;
    }
  };
  if (isAbsolute(cmd) || cmd.includes('/') || cmd.includes('\\')) {
    const p = resolve(base, cmd);
    return isFile(p) ? realpathSync(p) : null;
  }
  // Windows'ta ortam anahtarları büyük/küçük harf duyarsız (#133 L1); yalnız doğrudan
  // başlatılabilen uzantılar (.JS/.VBS gibi betik ilişkilendirmeleri değil).
  const get = (k: string) =>
    env[k] ??
    (process.platform === 'win32'
      ? Object.entries(env).find(([key]) => key.toUpperCase() === k)?.[1]
      : undefined);
  const exts =
    process.platform === 'win32'
      ? [
          '',
          ...(get('PATHEXT') ?? '.COM;.EXE;.BAT;.CMD')
            .split(';')
            .map((e) => e.toLowerCase())
            .filter((e) => ['.com', '.exe', '.bat', '.cmd'].includes(e)),
        ]
      : [''];
  for (const dir of (get('PATH') ?? '').split(delimiter).filter(Boolean))
    for (const ext of exts) {
      const p = join(dir, cmd + ext);
      if (isFile(p)) return realpathSync(p);
    }
  return null;
}

function versionOf(dir: string): string | null {
  for (const f of ['package.json', 'pyproject.toml']) {
    try {
      const s = readFileSync(join(dir, f), 'utf8');
      const v = f.endsWith('.json')
        ? (JSON.parse(s) as { version?: string }).version
        : /^version\s*=\s*"([^"]+)"/m.exec(s)?.[1];
      if (v) return v;
    } catch {
      // yok
    }
  }
  return null;
}

/** Komut ve kaynak için o anki ölçümler. */
function measure(command: string[], sourceDir: string, root: string, env?: NodeJS.ProcessEnv) {
  const exe = resolveExecutable(command[0]!, sourceDir, env);
  if (!exe) throw new Error(`çalıştırılabilir dosya bulunamadı: ${command[0]}`);
  if (inside(root, exe)) throw new Error(`çalıştırılabilir dosya proje içinde: ${exe}`);
  const files: Record<string, string> = {};
  // `--flag=yol` biçimindeki değerler de dosya argümanı sayılır (#133 L2).
  const values = command
    .slice(1)
    .map((a) => (a.startsWith('-') && a.includes('=') ? a.slice(a.indexOf('=') + 1) : a))
    .filter(Boolean);
  for (const a of values) {
    const p = resolve(sourceDir, a);
    if (!existsSync(p)) continue;
    const real = realpathSync(p);
    if (inside(root, real)) throw new Error(`dosya argümanı proje içinde: ${a} → ${real}`);
    if (statSync(real).isFile() && !inside(sourceDir, real)) files[real] = sha(readFileSync(real));
  }
  return {
    executable: { path: exe, sha256: sha(readFileSync(exe)) },
    files,
    source: {
      dir: sourceDir,
      tree_sha256: treeDigest(sourceDir, [root]),
      version: versionOf(sourceDir),
    },
  };
}

/** Komut taranan kaynağa bağlı mı: satır içi kod ve paket çalıştırıcılar reddedilir. */
function commandProblem(
  command: string[],
  sourceDir: string,
  env?: NodeJS.ProcessEnv,
): string | null {
  const head = basename(command[0]!)
    .toLowerCase()
    .replace(/\.(exe|cmd|bat|com|ps1)$/, '');
  if (RUNNERS.has(head))
    return `paket çalıştırıcı (${head}) güvenilir kayda uygun değil: çalışma anında indirilen kod özete girmez`;
  const interp = INTERPRETER.test(head);
  const flag = command.slice(1).find((arg) => {
    const k = arg.split('=')[0]!;
    if (k.startsWith('--')) return INLINE_LONG.has(k.toLowerCase());
    if (!interp) return false;
    if (head === 'cmd') return /^\/[ck]/i.test(k);
    return INLINE_SHORT.test(k);
  });
  if (flag) return `satır içi kod ya da modül bayrağı (${flag}) güvenilir kayda uygun değil`;
  const exe = resolveExecutable(command[0]!, sourceDir, env);
  const script = command
    .slice(1)
    .filter((a) => !a.startsWith('-'))
    .map((a) => resolve(sourceDir, a))
    .find((p) => existsSync(p) && statSync(p).isFile());
  const tied =
    (exe && inside(sourceDir, realpathSync(exe))) ||
    (script && inside(sourceDir, realpathSync(script)));
  return tied
    ? null
    : 'komut taranan kaynağa bağlı değil: çalıştırılabilir dosya ya da betik kaynak dizinde olmalı';
}

export interface TrustInput {
  root: string;
  name: string;
  command: string[];
  sourceDir: string;
  tools: string[];
  roles?: Role[];
  scanner: (dir: string) => ScanResult;
  env?: NodeJS.ProcessEnv;
}

/**
 * Güven kaydı oluşturur (yalnız CLI, kullanıcı etkileşimiyle). Kaynak taze taranır; yalnız
 * `SAFE` karar kabul edilir (`accepted-risk` güven kaydına dönüşmez).
 */
export function trustServer(i: TrustInput): McpTrustRecord {
  if (!NAME.test(i.name) || i.name === 'anafor') throw new Error(`geçersiz sunucu adı: ${i.name}`);
  const tools = [...new Set(i.tools)];
  if (!tools.length)
    throw new Error('en az bir araç gerekli (--tools); tüm sunucuya onay verilmez');
  const bad = tools.find((t) => !TOOL.test(t));
  if (bad) throw new Error(`geçersiz araç adı: ${bad}`);
  const roles = [...new Set(i.roles ?? [])];
  const badRole = roles.find((r) => !ROLES.includes(r));
  if (badRole) throw new Error(`geçersiz rol: ${badRole}`);
  if (!i.command.length || !i.command[0]) throw new Error('komut boş');
  const root = realpathSync(i.root);
  const sourceDir = realpathSync(resolve(i.sourceDir));
  if (!statSync(sourceDir).isDirectory()) throw new Error(`kaynak dizin değil: ${sourceDir}`);
  if (inside(root, sourceDir) || inside(sourceDir, root))
    throw new Error(
      'kaynak proje içinde ya da projeyi kapsıyor: işçiler değiştirebilir; mevcut denetimle kullanın',
    );
  const problem = commandProblem(i.command, sourceDir, i.env);
  if (problem) throw new Error(problem);
  const scan = i.scanner(sourceDir);
  const d = decideGate(scan, false);
  if (d.action !== 'allow' || d.decision !== 'allow' || !scan.ok)
    throw new Error(`tarama güven için yeterli değil: ${d.reason}`);
  const rec: McpTrustRecord = {
    name: i.name,
    project_root: root,
    command: i.command,
    ...measure(i.command, sourceDir, root, i.env),
    scan: {
      scanner: scan.scanner,
      score: scan.score,
      recommendation: scan.recommendation,
      scanned_at: new Date().toISOString(),
    },
    tools,
    roles,
    trusted_at: new Date().toISOString(),
  };
  updateTrust(i.env, (list) => [
    ...list.filter((r) => !(r.name === i.name && r.project_root === root)),
    rec,
  ]);
  return rec;
}

export function untrustServer(root: string, name: string, env?: NodeJS.ProcessEnv): boolean {
  const real = realpathSync(root);
  let removed = false;
  updateTrust(env, (list) => {
    const rest = list.filter((r) => !(r.name === name && r.project_root === real));
    removed = rest.length !== list.length;
    return rest;
  });
  return removed;
}

/** Kaydın o anki durumu; değişiklik nedeni ile. */
export function trustStatus(
  r: McpTrustRecord,
  env?: NodeJS.ProcessEnv,
): { status: TrustStatus; reason?: string } {
  if (r.invalidated) return { status: 'invalidated', reason: r.invalidated.reason };
  let now: ReturnType<typeof measure>;
  try {
    now = measure(r.command, r.source.dir, r.project_root, env);
  } catch (e) {
    return { status: 'missing', reason: (e as Error).message };
  }
  if (now.executable.path !== r.executable.path || now.executable.sha256 !== r.executable.sha256)
    return { status: 'changed', reason: `çalıştırılabilir dosya değişti: ${r.executable.path}` };
  const paths = new Set([...Object.keys(r.files), ...Object.keys(now.files)]);
  for (const p of paths)
    if (now.files[p] !== r.files[p]) return { status: 'changed', reason: `dosya değişti: ${p}` };
  if (now.source.tree_sha256 !== r.source.tree_sha256)
    return {
      status: 'changed',
      reason: `kaynak ya da bağımlılıklar değişti (sürüm ${r.source.version ?? '?'} → ${now.source.version ?? '?'})`,
    };
  return { status: 'ok' };
}

/**
 * Bu iş için otomatik onay verilebilecek araçlar. Değişmiş kayıtlar kalıcı olarak geçersiz
 * işaretlenir (yeniden tarama gerekir) ve `rejected` içinde döner.
 */
export function trustedGrants(
  root: string,
  role: Role,
  env?: NodeJS.ProcessEnv,
): { grants: McpGrant[]; rejected: { name: string; reason: string }[] } {
  let real: string;
  try {
    real = realpathSync(root);
  } catch {
    return { grants: [], rejected: [] };
  }
  const grants: McpGrant[] = [];
  const rejected: { name: string; reason: string }[] = [];
  const changed = new Map<string, string>();
  for (const r of readTrust(env)) {
    if (r.project_root !== real) continue;
    if (r.roles.length && !r.roles.includes(role)) continue;
    const s = trustStatus(r, env);
    if (s.status === 'ok') {
      grants.push({
        name: r.name,
        command: r.executable.path,
        args: r.command.slice(1),
        cwd: r.source.dir,
        tools: r.tools,
      });
      continue;
    }
    rejected.push({ name: r.name, reason: s.reason ?? s.status });
    if (s.status === 'changed') changed.set(r.name, s.reason ?? 'changed');
  }
  if (changed.size) {
    try {
      const at = new Date().toISOString();
      updateTrust(env, (list) =>
        list.map((r) =>
          r.project_root === real && changed.has(r.name) && !r.invalidated
            ? { ...r, invalidated: { at, reason: changed.get(r.name)! } }
            : r,
        ),
      );
    } catch {
      // işaretleme yazılamasa da bu işte onay verilmez
    }
  }
  return { grants, rejected };
}
