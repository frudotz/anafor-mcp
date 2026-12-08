import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { DEFAULT_CONFIG, loadConfig } from '../core/config.js';
import { findAnaforRoot } from '../core/project-root.js';
import { extensionGuard } from '../extensions/guard.js';
import { m } from '../i18n/index.js';
import { classifyShell, type Decision, type PreToolUseInput } from './director.js';
import { recordWorkerViolation } from './grants.js';
import { EDIT_TOOLS, SHELL_TOOLS } from './worker-guard-filter.js';

export { workerGuardRelevant } from './worker-guard-filter.js';

/**
 * İşçi koruması (#107, ADR-0017 ve ADR-0024 §4). İşçi oturumuna oturumluk `--settings` ile verilir;
 * Anafor eklentisinin yönetici hook'ları işçide yüklenmez. Yalnız şu kuralları uygular:
 *  - eklenti kapısı: kurulum komutları, skill dizinlerine ve `.mcp.json`'a doğrudan yazma, ajanın
 *    `--accept-risk` vermesi (hem işçinin çalışma dizini hem ana proje için);
 *  - kendi kendine yetki genişletme yok: işçi Anafor'un yetki ve durum dosyalarını değiştiremez.
 * Yönetici disiplini kuralları (director) işçiye uygulanmaz.
 */

/** İşçinin değiştiremeyeceği Anafor durum dosyaları (yetki, grant, ayar, depo, denetim). */
const ANAFOR_STATE_PATH =
  /\.anafor[\\/]+(?:policy\.json|grants\b|permissions\b|config\.json|brain\.json|state\.db|audit\b|protected-baseline\.json|extensions\.json|mcp-trust\.json)/i;
/** Claude Code eklenti dizini (#109): kayıtlı paketlerin içeriği işçiden korunur. */
const PLUGIN_DIR_PATH = /\.claude[\\/]+plugins(?:[\\/]|$)/i;
/** Yetki veren Anafor komutları: yalnız kullanıcının kendi terminalinde çalışır. */
// Yetki ve ayar dosyalarını Anafor üzerinden değiştiren komutlar (#110): işçi çalıştıramaz.
const ANAFOR_GRANT_CMD =
  /(?:\banafor(?:\.cmd|\.exe)?|\bmain\.js)\s+(?:grant|protect|permissions\s+grant|roles\s+set|capacity|migrate|setup|init|ext\s+(?:add|adopt|adopt-bundle|add-mcp|remove|profile|trust|untrust))\b/i;

const inside = (base: string, abs: string): boolean => {
  const r = relative(base, abs);
  return r === '' || (!r.startsWith('..') && !isAbsolute(r));
};

/** Saf karar: işçinin çalışma dizini (`workdir`) ve ana proje kökü (`root`) için. */
export function decideWorker(
  input: PreToolUseInput,
  ctx: {
    root: string;
    workdir: string;
    config: { extensions: { enforce: 'block' | 'warn' | 'off'; skillspector_bin: string | null } };
    home?: string;
    env?: NodeJS.ProcessEnv;
  },
): Decision | null {
  const tool = input.tool_name ?? '';
  const ti = input.tool_input ?? {};
  const t = m().guard;

  // Kendi kendine yetki genişletme yok (her modda engellenir; eklenti kapısı ayarından bağımsız).
  if (EDIT_TOOLS.has(tool)) {
    const p = String(ti.file_path ?? ti.notebook_path ?? '');
    if (p) {
      const abs = isAbsolute(p) ? p : resolve(input.cwd ?? ctx.workdir, p);
      // Ana projenin `.anafor/` dizini (worktree dışı) ve çalışma dizininde yeni bir `.anafor/`
      // (sahte proje kökü yaratma) yazılamaz. İşçi kökte çalışıyorsa ikisi aynı dizindir.
      if (
        inside(join(ctx.workdir, '.anafor'), abs) ||
        (inside(join(ctx.root, '.anafor'), abs) && !inside(ctx.workdir, abs))
      )
        return { action: 'deny', reason: t.anaforState };
      // Kullanıcı Anafor dizini (eklenti kaydı) ve Claude Code eklenti dizini (#109).
      const env = ctx.env ?? process.env;
      const home = ctx.home ?? homedir();
      if (
        inside(env.ANAFOR_HOME ?? join(home, '.anafor'), abs) ||
        inside(join(env.CLAUDE_CONFIG_DIR ?? join(home, '.claude'), 'plugins'), abs)
      )
        return { action: 'deny', reason: t.anaforState };
    }
  }
  if (SHELL_TOOLS.has(tool)) {
    const cmd = String(ti.command ?? '');
    // Okuma serbest; durum dosyasını anan ve dosya değiştiren komut ya da yetki komutu engellenir.
    if (
      ANAFOR_GRANT_CMD.test(cmd) ||
      ((ANAFOR_STATE_PATH.test(cmd) || PLUGIN_DIR_PATH.test(cmd)) && classifyShell(cmd) !== null)
    )
      return { action: 'deny', reason: t.anaforState };
  }

  // Eklenti kapısı: işçinin çalışma dizini ve ana proje için ayrı ayrı.
  for (const root of new Set([ctx.workdir, ctx.root])) {
    const g = extensionGuard(input, {
      root,
      config: ctx.config,
      ...(ctx.home ? { home: ctx.home } : {}),
      ...(ctx.env ? { env: ctx.env } : {}),
    });
    if (g && g.action !== 'allow') return g;
  }
  return null;
}

/**
 * Korumanın proje kökü. Öncelik: başlatmada sabitlenen `ANAFOR_GUARD_ROOT` (işçi değiştiremez).
 * Yoksa yukarı arama yapılır ama çalışma dizini içindeki `.anafor/` dizinleri atlanır: işçi
 * worktree'sinde kendi `.anafor/config.json`'ını yaratıp korumayı kapatamaz.
 * `ANAFOR_PROJECT_ROOT` ve `CLAUDE_PROJECT_DIR` burada kullanılmaz.
 */
export function guardRoot(
  env: NodeJS.ProcessEnv,
  workdir: string,
  home?: string,
): { root: string; initialized: boolean } {
  if (env.ANAFOR_GUARD_ROOT) return { root: resolve(env.ANAFOR_GUARD_ROOT), initialized: true };
  let start = workdir;
  for (;;) {
    const found = findAnaforRoot(start, home);
    if (!found) return { root: workdir, initialized: false };
    // Başka bir `.anafor/` dizininin içindeki (ör. `.anafor/worktrees/<iş>`) kök sahte sayılır.
    const nested = found.split(/[\\/]+/).some((seg) => seg.toLowerCase() === '.anafor');
    if (!nested && !inside(workdir, found)) return { root: found, initialized: true };
    const parent = dirname(found);
    if (parent === found) return { root: workdir, initialized: false };
    start = parent;
  }
}

/** Hook giriş noktası: Claude Code PreToolUse çıktısı üretir (deny) ya da boş döner. */
export function runWorkerGuard(
  input: PreToolUseInput,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const workdir = resolve(input.cwd ?? process.cwd());
  const project = guardRoot(env, workdir);
  // Proje bulunamazsa (beklenmez: worktree proje altında) varsayılan ayarla, çalışma dizini için uygulanır.
  const root = project.initialized ? project.root : workdir;
  const config = project.initialized ? loadConfig(root) : DEFAULT_CONFIG;
  const d = decideWorker(input, { root, workdir, config, env });
  if (!d || d.action === 'allow') return '';
  if (project.initialized) {
    try {
      recordWorkerViolation(root, {
        tool: input.tool_name,
        action: d.action,
        reason: d.reason,
        session_id: input.session_id ?? null,
      });
    } catch {
      // Denetim kaydı yazılamasa da karar uygulanır.
    }
  }
  if (d.action === 'warn') return '';
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: d.reason,
    },
  });
}
