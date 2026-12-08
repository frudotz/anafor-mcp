import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import {
  hashTree,
  readRegistry,
  upsertEntry,
  type BundleInstall,
  type ExtensionEntry,
  type ExtStatus,
} from './registry.js';

/**
 * Eklenti paketleri (#109, ADR-0023). Claude Code marketplace eklentileri skill, ajan, hook ve
 * MCP sunucusu taşır; tek tek skill'ler gibi SkillSpector kapısından geçer. Kayıt kullanıcı
 * kapsamındadır (`~/.anafor/extensions.json`, `kind: bundle`).
 *
 * Bir paket kimliği birden çok kurulum taşıyabilir (kullanıcı ve proje kapsamı, farklı sürümler).
 * Kimlik yalnız TÜM kurulumları kayıtlı ve değişmemişse "ok" sayılır.
 *
 * Denetim iki kademelidir: hızlı özet (yol + boyut + mtime) eşleşirse içerik okunmaz; eşleşmezse
 * tam içerik özeti karşılaştırılır. Paket özeti `node_modules` ve `.venv` dahil her şeyi kapsar
 * (yalnız `.git` hariç): paketler MCP sunucularını ve hook'larını oradan çalıştırır.
 *
 * Sınır: hızlı özet değişiklik zamanını koruyan bir değişikliği görmez. OS sandbox'ı olmayan bir
 * işçi bunu bilerek yapabilir; bu yüzden cirak sandbox'sız çalışırken dağıtım tam özet kullanır.
 */
export interface InstalledBundle {
  id: string;
  /** Diskte bulunan kurulumlar. */
  installs: { path: string; version: string }[];
  /** Eklenti dizini (`<configDir>/plugins`) dışında gösterilen kurulum yolu var mı? */
  outside: boolean;
  provider: 'claude';
}

export interface BundleComponents {
  skills: number;
  agents: number;
  commands: number;
  hooks: boolean;
  mcp: boolean;
}

/** Paket özetinde yalnız `.git` atlanır. */
export const BUNDLE_SKIP = new Set(['.git']);

const claudeDir = (configDir?: string) =>
  configDir ?? process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude');

const inside = (base: string, p: string) => {
  const r = relative(resolve(base), resolve(p));
  return r !== '' && !r.startsWith('..') && !isAbsolute(r);
};

/** Claude Code'un kurulu eklenti listesi (`plugins/installed_plugins.json`, sürüm 2). */
export function installedClaudeBundles(configDir?: string): InstalledBundle[] {
  const dir = claudeDir(configDir);
  let raw: { plugins?: Record<string, unknown> };
  try {
    raw = JSON.parse(readFileSync(join(dir, 'plugins', 'installed_plugins.json'), 'utf8'));
  } catch {
    return [];
  }
  const out: InstalledBundle[] = [];
  for (const [id, v] of Object.entries(raw.plugins ?? {})) {
    const list = (Array.isArray(v) ? v : [v]) as (
      { installPath?: unknown; version?: unknown } | undefined
    )[];
    const installs: InstalledBundle['installs'] = [];
    let outside = false;
    for (const e of list) {
      if (!e || typeof e.installPath !== 'string' || !existsSync(e.installPath)) continue;
      if (!inside(join(dir, 'plugins'), e.installPath)) outside = true;
      installs.push({
        path: e.installPath,
        version: typeof e.version === 'string' ? e.version : '',
      });
    }
    if (installs.length) out.push({ id, installs, outside, provider: 'claude' });
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

/** Hızlı özet: göreli yol, boyut ve değişiklik zamanı. İçerik okunmaz. Sembolik bağ reddedilir. */
export function quickDigest(dir: string): string {
  const h = createHash('sha256');
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      if (BUNDLE_SKIP.has(name)) continue;
      const p = join(d, name);
      const st = lstatSync(p, { throwIfNoEntry: false });
      if (!st) continue;
      const rel = relative(dir, p).replace(/\\/g, '/');
      if (st.isSymbolicLink()) throw new Error(`symbolic link not supported: ${rel}`);
      if (st.isDirectory()) walk(p);
      else h.update(`${rel}\0${st.size}\0${Math.trunc(st.mtimeMs)}\n`);
    }
  };
  walk(dir);
  return h.digest('hex');
}

const fullDigest = (dir: string) => hashTree(dir, BUNDLE_SKIP);

/** Pakette vendored bağımlılık dizini (node_modules, .venv) var mı? */
export function hasVendored(dir: string): boolean {
  const walk = (d: string): boolean => {
    for (const name of readdirSync(d)) {
      if (name === '.git') continue;
      if (name === 'node_modules' || name === '.venv') return true;
      const st = lstatSync(join(d, name), { throwIfNoEntry: false });
      if (st?.isDirectory() && walk(join(d, name))) return true;
    }
    return false;
  };
  return walk(dir);
}

/** Paketin bileşen sayımı (kayıt ve rapor için). */
export function bundleComponents(dir: string): BundleComponents {
  const count = (sub: string, pick: (n: string, p: string) => boolean) => {
    const d = join(dir, sub);
    if (!existsSync(d)) return 0;
    return readdirSync(d).filter((n) => pick(n, join(d, n))).length;
  };
  return {
    skills: count('skills', (_n, p) => existsSync(join(p, 'SKILL.md'))),
    agents: count('agents', (n) => n.endsWith('.md')),
    commands: count('commands', (n) => n.endsWith('.md')),
    hooks: existsSync(join(dir, 'hooks', 'hooks.json')),
    mcp: existsSync(join(dir, '.mcp.json')),
  };
}

const findEntry = (id: string, env?: NodeJS.ProcessEnv) =>
  readRegistry('user', '', env).find((x) => x.kind === 'bundle' && x.name === id);

/** Bir kurulumun özetini önce ve sonra hızlı özetle çevreleyerek alır (arada değişirse hata). */
function digestInstall(path: string): BundleInstall {
  const quick = quickDigest(path);
  const sha256 = fullDigest(path);
  if (quickDigest(path) !== quick) throw new Error(`bundle changed while hashing: ${path}`);
  return { path, sha256, quick_digest: quick };
}

/**
 * Paketin kayıt durumu. Her kurulum kayıtta olmalı ve içeriği tutmalı.
 * `full`: hızlı özet eşleşse de tam özeti karşılaştır (`ext check --deep`, sandbox'sız işçi).
 */
export function bundleStatus(b: InstalledBundle, env?: NodeJS.ProcessEnv, full = false): ExtStatus {
  const e = findEntry(b.id, env);
  if (!e) return 'unregistered';
  if (b.outside) return 'changed';
  const recorded = new Map((e.installs ?? []).map((i) => [resolve(i.path), i]));
  try {
    for (const inst of b.installs) {
      const r = recorded.get(resolve(inst.path));
      if (!r) return 'changed';
      const quick = quickDigest(inst.path);
      if (!full && r.quick_digest === quick) continue;
      if (fullDigest(inst.path) !== r.sha256) return 'changed';
      if (quickDigest(inst.path) !== quick) return 'changed';
      if (r.quick_digest !== quick) refreshQuick(b.id, inst.path, r.sha256, quick, env);
    }
    return 'ok';
  } catch {
    return 'changed';
  }
}

/**
 * Hızlı özeti yeniler. Kayıt yazmadan hemen önce yeniden okunur; kayıt silinmiş ya da başka bir
 * içerikle yeniden kaydedilmişse yazılmaz (eşzamanlı `ext remove` geri alınmaz).
 */
function refreshQuick(
  id: string,
  path: string,
  sha256: string,
  quick: string,
  env?: NodeJS.ProcessEnv,
): void {
  const e = findEntry(id, env);
  const i = e?.installs?.find((x) => resolve(x.path) === resolve(path));
  if (!e || !i || i.sha256 !== sha256) return;
  upsertEntry(
    '',
    {
      ...e,
      installs: e.installs!.map((x) => (x === i ? { ...x, quick_digest: quick } : x)),
    },
    env,
  );
}

/** Kayda yazılacak paket alanları: her kurulumun özeti (tarama sonucu gate tarafından eklenir). */
export function bundleFields(
  b: InstalledBundle,
): Pick<ExtensionEntry, 'sha256' | 'installs' | 'version' | 'provider' | 'components'> {
  if (b.outside) throw new Error(`install path outside the Claude Code plugin directory: ${b.id}`);
  const installs = b.installs.map((i) => digestInstall(i.path));
  return {
    sha256: createHash('sha256')
      .update(installs.map((i) => i.sha256).join('\n'))
      .digest('hex'),
    installs,
    version: b.installs.map((i) => i.version).join(', '),
    provider: b.provider,
    components: bundleComponents(b.installs[0]!.path),
  };
}

/** İşçide açık kalması istenen paketler (`workers.cirak.plugins`); yalnız bunlar işçiyi etkiler. */
export function workerBundleIds(config: {
  workers?: Record<string, { plugins?: string[]; user_config?: string } | undefined>;
}): string[] {
  const w = config.workers ?? {};
  const cirak = { ...w['claude-lite'], ...w.cirak };
  // `inherit` modunda paket kapısı uygulanmaz; raporlanacak işçi paketi yoktur.
  if (cirak.user_config === 'inherit') return [];
  return [...new Set(cirak.plugins ?? [])];
}
