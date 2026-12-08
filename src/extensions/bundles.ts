import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative } from 'node:path';
import {
  hashTree,
  readRegistry,
  upsertEntry,
  type ExtensionEntry,
  type ExtStatus,
} from './registry.js';

/**
 * Eklenti paketleri (#109, ADR-0023). Claude Code marketplace eklentileri skill, ajan, hook ve
 * MCP sunucusu taşır; tek tek skill'ler gibi SkillSpector kapısından geçer. Kayıt kullanıcı
 * kapsamındadır (`~/.anafor/extensions.json`, `kind: bundle`).
 *
 * Denetim iki kademelidir: hızlı özet (yol + boyut + mtime) eşleşirse içerik okunmaz; eşleşmezse
 * tam içerik özeti (`hashTree`) karşılaştırılır. Tam özet tutarsa hızlı özet yenilenir, tutmazsa
 * paket "değişti" sayılır ve yeniden taranana kadar işçide kapalıdır.
 */
export interface InstalledBundle {
  id: string;
  path: string;
  version: string;
  provider: 'claude';
}

export interface BundleComponents {
  skills: number;
  agents: number;
  commands: number;
  hooks: boolean;
  mcp: boolean;
}

const SKIP = new Set(['.git', 'node_modules', '__pycache__', '.venv']);

/** Claude Code'un kurulu eklenti listesi (`plugins/installed_plugins.json`, sürüm 2). */
export function installedClaudeBundles(
  configDir = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'),
): InstalledBundle[] {
  let raw: { plugins?: Record<string, unknown> };
  try {
    raw = JSON.parse(readFileSync(join(configDir, 'plugins', 'installed_plugins.json'), 'utf8'));
  } catch {
    return [];
  }
  const out: InstalledBundle[] = [];
  for (const [id, v] of Object.entries(raw.plugins ?? {})) {
    if (id.endsWith('@builtin')) continue;
    const first = (Array.isArray(v) ? v[0] : v) as
      { installPath?: unknown; version?: unknown } | undefined;
    if (!first || typeof first.installPath !== 'string' || !existsSync(first.installPath)) continue;
    out.push({
      id,
      path: first.installPath,
      version: typeof first.version === 'string' ? first.version : '',
      provider: 'claude',
    });
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

/** Hızlı özet: göreli yol, boyut ve değişiklik zamanı. İçerik okunmaz. Sembolik bağ reddedilir. */
export function quickDigest(dir: string): string {
  const h = createHash('sha256');
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      if (SKIP.has(name)) continue;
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

/** Paketin kayıt durumu. Tam özet tutup hızlı özet eskiyse hızlı özet yenilenir. */
export function bundleStatus(
  b: InstalledBundle,
  env?: NodeJS.ProcessEnv,
  /** Hızlı özet eşleşse de tam içerik özetini karşılaştır (`anafor ext check --deep`). */
  deep = false,
): ExtStatus {
  const e = findEntry(b.id, env);
  if (!e) return 'unregistered';
  try {
    const quick = quickDigest(b.path);
    if (!deep && e.quick_digest === quick && e.source === b.path) return 'ok';
    if (hashTree(b.path) !== e.sha256) return 'changed';
    // Özet sırasında içerik değiştiyse hızlı özet yenilenmez.
    if (quickDigest(b.path) !== quick) return 'changed';
    upsertEntry('', { ...e, source: b.path, quick_digest: quick }, env);
    return 'ok';
  } catch {
    return 'changed';
  }
}

/**
 * Kayda yazılacak paket alanları (tarama sonucu gate tarafından eklenir). Hızlı özet tam özetten
 * önce ve sonra alınır; arada içerik değiştiyse hata verir.
 */
export function bundleFields(
  b: InstalledBundle,
): Pick<ExtensionEntry, 'sha256' | 'quick_digest' | 'version' | 'provider' | 'components'> {
  const quick = quickDigest(b.path);
  const sha256 = hashTree(b.path);
  if (quickDigest(b.path) !== quick) throw new Error(`bundle changed while hashing: ${b.id}`);
  return {
    sha256,
    quick_digest: quick,
    version: b.version,
    provider: b.provider,
    components: bundleComponents(b.path),
  };
}

/** İşçide açık kalması istenen paketler (`workers.cirak.plugins`); yalnız bunlar işçiyi etkiler. */
export function workerBundleIds(config: {
  workers?: Record<string, { plugins?: string[] } | undefined>;
}): string[] {
  const w = config.workers ?? {};
  return [...new Set([...(w['claude-lite']?.plugins ?? []), ...(w.cirak?.plugins ?? [])])];
}
