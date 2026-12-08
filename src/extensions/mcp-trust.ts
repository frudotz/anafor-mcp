import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { Role } from '../contracts/worker-result.js';
import { anaforHome } from '../limits/limits.js';
import { decideGate } from './gate.js';
import type { ScanResult } from './skillspector.js';

/**
 * Güvenilir MCP kaydı (#110 A1). Bir MCP sunucusunun araçlarının işçide OTOMATİK onaylanması yalnız
 * bu kayda dayanır. Kayıt kullanıcı kapsamındadır (`~/.anafor/mcp-trust.json`): işçi korumaları
 * (worker-guard) ve OS sandbox'ı bu dizine yazmayı engeller; kayıt yalnız etkileşimli terminalde
 * `anafor ext trust` ile oluşur.
 *
 * Güven tek başına güvenlik garantisi değildir; her işte yeniden doğrulanır:
 * - komut birebir aynı;
 * - çalıştırılabilir dosyanın ve dosya argümanlarının SHA-256 özeti aynı;
 * - kaynak dizinin tam ağaç özeti (bağımlılıklar `node_modules`, `.venv` ve sürüm dosyaları dahil)
 *   aynı.
 * Herhangi biri değişirse kayıt geçersiz sayılır ve kalıcı olarak işaretlenir; yeniden tarama
 * (`anafor ext trust`) gerekir. Onay sunucunun tamamına değil, listelenen araçlara ve isteğe bağlı
 * rollere verilir. Kaynağı proje içinde olan sunucular güvenilir sayılamaz (işçi değiştirebilir);
 * onlar mevcut denetimle (eklenti kapısı ve sağlayıcı izinleri) çalışmaya devam eder.
 *
 * Bu modül sağlayıcıdan bağımsızdır: `trustedGrants` sonucunu her adaptör kendi biçimine çevirir
 * (Codex: `mcp_servers.<ad>.tools.<araç>.approval_mode`).
 */

export interface McpTrustRecord {
  name: string;
  /** Kaydın geçerli olduğu proje (gerçek yol). */
  project_root: string;
  command: string[];
  executable: { path: string; sha256: string };
  /** Komuttaki dosya argümanları (kaynak dizin dışında kalanlar). */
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

const trustFile = (env?: NodeJS.ProcessEnv) => join(anaforHome(env), 'mcp-trust.json');

const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');

export function readTrust(env?: NodeJS.ProcessEnv): McpTrustRecord[] {
  try {
    const d = JSON.parse(readFileSync(trustFile(env), 'utf8')) as { servers?: McpTrustRecord[] };
    return Array.isArray(d.servers) ? d.servers : [];
  } catch {
    return [];
  }
}

function writeTrust(list: McpTrustRecord[], env?: NodeJS.ProcessEnv): void {
  const file = trustFile(env);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ version: 1, servers: list }, null, 2) + '\n');
  renameSync(tmp, file);
}

/**
 * Bağımlılıklar dahil tam ağaç özeti (yalnız `.git` hariç). Sembolik bağlar hedef metniyle
 * özetlenir (npm `.bin` bağları) ve izlenmez.
 */
export function treeDigest(dir: string): string {
  const h = createHash('sha256');
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      if (name === '.git') continue;
      const p = join(d, name);
      const st = lstatSync(p, { throwIfNoEntry: false });
      if (!st) continue;
      const rel = relative(dir, p).split('\\').join('/');
      if (st.isSymbolicLink()) h.update(`L ${rel}\0${readlinkSync(p)}\0`);
      else if (st.isDirectory()) walk(p);
      else h.update(`F ${rel}\0`).update(readFileSync(p)).update('\0');
    }
  };
  walk(dir);
  return h.digest('hex');
}

/** Komutun çalıştırılabilir dosyası: yol ya da PATH araması (Windows'ta PATHEXT). */
export function resolveExecutable(
  cmd: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const isFile = (p: string) => {
    try {
      return statSync(p).isFile();
    } catch {
      return false;
    }
  };
  if (isAbsolute(cmd) || cmd.includes('/') || cmd.includes('\\'))
    return isFile(resolve(cmd)) ? realpathSync(resolve(cmd)) : null;
  const exts =
    process.platform === 'win32'
      ? ['', ...(env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').map((e) => e.toLowerCase())]
      : [''];
  for (const dir of (env.PATH ?? env.Path ?? '').split(delimiter).filter(Boolean))
    for (const ext of exts) {
      const p = join(dir, cmd + ext);
      if (isFile(p)) return realpathSync(p);
    }
  return null;
}

const inside = (parent: string, child: string) => {
  const r = relative(parent, child);
  return r === '' || (!r.startsWith('..') && !isAbsolute(r));
};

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
function measure(command: string[], sourceDir: string, env?: NodeJS.ProcessEnv) {
  const exe = resolveExecutable(command[0]!, env);
  if (!exe) throw new Error(`çalıştırılabilir dosya bulunamadı: ${command[0]}`);
  const files: Record<string, string> = {};
  for (const a of command.slice(1)) {
    const p = resolve(sourceDir, a);
    if (existsSync(p) && statSync(p).isFile() && !inside(sourceDir, p))
      files[realpathSync(p)] = sha(readFileSync(p));
  }
  return {
    executable: { path: exe, sha256: sha(readFileSync(exe)) },
    files,
    source: { dir: sourceDir, tree_sha256: treeDigest(sourceDir), version: versionOf(sourceDir) },
  };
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
  if (!i.command.length || !i.command[0]) throw new Error('komut boş');
  const root = realpathSync(i.root);
  const sourceDir = realpathSync(resolve(i.sourceDir));
  if (!statSync(sourceDir).isDirectory()) throw new Error(`kaynak dizin değil: ${sourceDir}`);
  if (inside(root, sourceDir))
    throw new Error(
      'kaynağı proje içinde olan sunucu güvenilir sayılamaz (işçiler değiştirebilir); mevcut denetimle kullanın',
    );
  const scan = i.scanner(sourceDir);
  const d = decideGate(scan, false);
  if (d.action !== 'allow' || d.decision !== 'allow' || !scan.ok)
    throw new Error(`tarama güven için yeterli değil: ${d.reason}`);
  const rec: McpTrustRecord = {
    name: i.name,
    project_root: root,
    command: i.command,
    ...measure(i.command, sourceDir, i.env),
    scan: {
      scanner: scan.scanner,
      score: scan.score,
      recommendation: scan.recommendation,
      scanned_at: new Date().toISOString(),
    },
    tools,
    roles: [...new Set(i.roles ?? [])],
    trusted_at: new Date().toISOString(),
  };
  const list = readTrust(i.env).filter((r) => !(r.name === i.name && r.project_root === root));
  writeTrust([...list, rec], i.env);
  return rec;
}

export function untrustServer(root: string, name: string, env?: NodeJS.ProcessEnv): boolean {
  const real = realpathSync(root);
  const list = readTrust(env);
  const rest = list.filter((r) => !(r.name === name && r.project_root === real));
  if (rest.length === list.length) return false;
  writeTrust(rest, env);
  return true;
}

/** Kaydın o anki durumu; değişiklik nedeni ile. */
export function trustStatus(
  r: McpTrustRecord,
  env?: NodeJS.ProcessEnv,
): { status: TrustStatus; reason?: string } {
  if (r.invalidated) return { status: 'invalidated', reason: r.invalidated.reason };
  let now: ReturnType<typeof measure>;
  try {
    now = measure(r.command, r.source.dir, env);
  } catch (e) {
    return { status: 'missing', reason: (e as Error).message };
  }
  if (now.executable.path !== r.executable.path || now.executable.sha256 !== r.executable.sha256)
    return { status: 'changed', reason: `çalıştırılabilir dosya değişti: ${r.executable.path}` };
  for (const [p, h] of Object.entries(r.files))
    if (now.files[p] !== h) return { status: 'changed', reason: `dosya değişti: ${p}` };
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
  const all = readTrust(env);
  const grants: McpGrant[] = [];
  const rejected: { name: string; reason: string }[] = [];
  let dirty = false;
  for (const r of all) {
    if (r.project_root !== real) continue;
    if (r.roles.length && !r.roles.includes(role)) continue;
    const s = trustStatus(r, env);
    if (s.status === 'ok') {
      grants.push({
        name: r.name,
        command: r.command[0]!,
        args: r.command.slice(1),
        cwd: r.source.dir,
        tools: r.tools,
      });
      continue;
    }
    rejected.push({ name: r.name, reason: s.reason ?? s.status });
    if (s.status === 'changed') {
      r.invalidated = { at: new Date().toISOString(), reason: s.reason ?? 'changed' };
      dirty = true;
    }
  }
  if (dirty) {
    try {
      writeTrust(all, env);
    } catch {
      // işaretleme yazılamasa da bu işte onay verilmez
    }
  }
  return { grants, rejected };
}
