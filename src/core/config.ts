import { DEFAULT_BALANCER, type BalancerConfig } from '../capacity/balancer.js';
import { DEFAULT_CAPACITY, type CapacityConfig } from '../capacity/capacity.js';
import { DEFAULT_EXTENSIONS, type ExtensionsConfig } from '../extensions/guard.js';
import type { DepCacheConfig } from '../git/dep-cache.js';
import type { EffortSetting, TokenProfile } from './token-profile.js';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { m } from '../i18n/index.js';
import { warnOnce } from './warn-once.js';

export type DirectorMode = 'enforce' | 'warn' | 'off';
export type RoutingMode = 'static' | 'adaptive';

export interface AnaforConfig {
  review: {
    require_for: 'standard' | 'deep' | 'none';
    worker: string;
    model: string;
    /**
     * K4 (#110 A1): salt okunur inceleme ve analiz işlerine projenin tanınmış doğrulama komutları
     * (yazmayanlar) verilir. Varsayılan kapalı; benchmark sonrası karar verilir.
     */
    verify_commands?: boolean;
  };
  /** Statusline'da limitleri gösterilecek işçiler. */
  statusline: { workers: string[] };
  /** Yönetici modunda Claude'un doğrudan düzenleme yapması: engelle / uyar / serbest. */
  director_mode: DirectorMode;
  /** Yönetici modunda her zaman düzenlenebilir yollar (proje köküne göre glob). */
  allow_paths: string[];
  /** Doğrulama komutlarına (test, lint, build) izin ver. */
  allow_verify_commands: boolean;
  /** Varsayılan işçi. */
  default_worker: string;
  /** Yeni worktree'de işçiden önce çalışacak kurulum komutu (ör. "npm ci"). */
  worktree_setup: string | null;
  /** Worktree bağımlılık önbelleği (hardlink); null = kapalı. */
  worktree_cache: DepCacheConfig | null;
  /** İşçiler başarısız olunca yöneticinin görevi devralma eşikleri. */
  escalation: { failure_threshold: number; stall_minutes: number; takeover_minutes: number };
  /** Kanıt üretiminde kullanılacak test komutu (yoksa package.json'dan tahmin). */
  test_command: string | null;
  auto_check: boolean;
  auto_continue: { enabled: boolean; max: number };
  env_probe: boolean;
  auto_check_timeout_s: number;
  /** İşçi başına ayarlar. */
  workers: Record<string, WorkerSettings>;
  /** Rol → tercih edilen işçi sırası (ilk uygun olan seçilir). */
  routing: Partial<Record<'implementation' | 'review' | 'analysis' | 'test', string[]>>;
  /** Uyarlamalı yönlendirme: yeterli geçmişi olan işçileri kabul oranıyla sırala. */
  routing_mode: RoutingMode;
  /** Makine genelinde aynı anda çalışabilecek toplam iş (tüm işçiler ve projeler). */
  max_parallel_jobs: number;
  /** Yeni işlerde Lat.md hafızasından ilgili bölümleri iş emrine ekle (lat.md/ varsa). */
  memory_context: boolean;
  /** Kullanıcının abonelikleri (meta profili kimlikleri; ör. "claude-max", "chatgpt-plus"). */
  subscriptions: string[];
  /** Kapasite modeli: rezervler ve tempo eşiği. */
  capacity: CapacityConfig;
  /** Harici skill/MCP kapısı (SkillSpector). */
  extensions: ExtensionsConfig;
  /**
   * Güvenlik (#110). `require_os_sandbox`: yazma işleri (implementation, test) yalnız OS sandbox'ı
   * etkin işçilere verilir. Yerel ya da proje ayarından herhangi biri `true` derse açıktır.
   */
  security: { require_os_sandbox: boolean };
  /** Yük dengeleyici: rol zincirini abonelik kapasitesine göre yeniden sıralar. */
  balancer: BalancerConfig;
  /** Rol başına akıl yürütme düzeyi profili (saver | balanced | quality | off). */
  token_profile: TokenProfile;
  limits: { brain: { warn_at: number; pause_at: number; pause_at_weekly: number } };
  failover: { enabled: boolean; threshold_percent: number };
  loop: {
    turn_timeout_min: number;
    min_turn_gap_sec: number;
    recover_on_crash: boolean;
    on_finish: 'none' | 'shutdown';
  };
  brain: { lean: boolean; model?: string; effort?: import('../adapters/types.js').Effort };
}

export interface WorkerSettings {
  bin?: string;
  model?: string;
  max_concurrency?: number;
  allowed_tools?: string[];
  enabled?: boolean;
  /** OpenAI uyumlu uç nokta (local). */
  base_url?: string;
  /** API anahtarının okunacağı ortam değişkeni adı. */
  api_key_env?: string;
  /** Eski Antigravity onay anahtarı (ADR-0010, 2026-12-08 öncesi); artık etkisiz. */
  acknowledge_terms?: boolean;
  /** Eski Antigravity onay anahtarı (ADR-0010, 2026-12-08 öncesi); artık etkisiz. */
  accept_terms_risk?: boolean;
  /** OpenCode'da anthropic/* modellerine (yalnızca API anahtarıyla) izin. */
  allow_anthropic_api?: boolean;
  /** Codex, yalnızca Windows: işler için `windows.sandbox` ("elevated" testlerin alt süreç başlatabilmesi için). */
  windows_sandbox?: 'elevated' | 'unelevated';
  /** Personal CLI config isolation. */
  user_config?: 'isolate' | 'inherit';
  /**
   * Codex (#110 A1): `approval_policy="never"` her işte açıkça verilir (varsayılan `true`). `false`
   * geri alma anahtarıdır; o zaman `user_config: inherit` ile kullanıcının onay politikası geçerli olur.
   */
  explicit_approval?: boolean;
  /**
   * Güvenilir MCP kaydına dayalı araç onayı (#110 A1; varsayılan `true`, kayıt yoksa etkisiz).
   * `false` geri alma anahtarıdır: güven kaydı olsa da sunucu bağlanmaz.
   */
  mcp_trust?: boolean;
  /** cirak, `isolate` modu: işçide açık kalacak kullanıcı eklentileri (`ad@marketplace`; varsayılan yok). */
  plugins?: string[];
  /** cirak: işletim sistemi sandbox'ı (#110): `auto` (varsayılan; macOS/Linux), `required`, `off`. */
  os_sandbox?: 'auto' | 'required' | 'off';
  /** Antigravity: headless modda izin verilen BİREBİR komutlar (test_command otomatik eklenir). */
  allowed_commands?: string[];
  /** Akıl yürütme düzeyi: tek değer veya rol başına (token_profile'ı ezer). */
  effort?: EffortSetting;
}

let legacyWorkerWarned = false;
export function canonicalWorkerId(id: string): string {
  if (id !== 'claude-lite') return id;
  if (!legacyWorkerWarned) {
    legacyWorkerWarned = true;
    console.warn(m().adapters.legacyWorkerAlias);
  }
  return 'cirak';
}

export const DEFAULT_CONFIG: AnaforConfig = {
  review: { require_for: 'standard', worker: 'cirak', model: 'sonnet', verify_commands: false },
  statusline: { workers: ['codex'] },
  director_mode: 'enforce',
  allow_paths: [
    'lat.md/**',
    '.anafor/evidence/**',
    'anafor.config.json',
    'CLAUDE.md',
    'AGENTS.md',
    'docs/**',
    '**/*.md',
  ],
  allow_verify_commands: true,
  default_worker: 'codex',
  routing_mode: 'static',
  max_parallel_jobs: 4,
  memory_context: true,
  subscriptions: [],
  capacity: DEFAULT_CAPACITY,
  extensions: DEFAULT_EXTENSIONS,
  security: { require_os_sandbox: false },
  balancer: DEFAULT_BALANCER,
  token_profile: 'balanced',
  limits: { brain: { warn_at: 75, pause_at: 90, pause_at_weekly: 95 } },
  failover: { enabled: true, threshold_percent: 95 },
  loop: { turn_timeout_min: 60, min_turn_gap_sec: 30, recover_on_crash: true, on_finish: 'none' },
  brain: { lean: true },
  worktree_setup: null,
  worktree_cache: null,
  escalation: { failure_threshold: 3, stall_minutes: 60, takeover_minutes: 120 },
  test_command: null,
  auto_check: true,
  auto_continue: { enabled: true, max: 1 },
  env_probe: true,
  auto_check_timeout_s: 900,
  workers: { codex: { user_config: 'isolate' }, cirak: { user_config: 'isolate' } },
  routing: {
    implementation: ['codex', 'cirak'],
    test: ['cirak', 'codex'],
    analysis: ['cirak', 'codex'],
    review: ['codex', 'cirak'],
  },
};

/** `.anafor/config.json` + proje `anafor.config.json` (proje dosyası önceliklidir). */
const trackedCache = new Map<string, boolean>();
/**
 * `.anafor/config.json` git tarafından izleniyor mu? İzleniyorsa depo içeriğidir: yalnız yerel
 * yapılandırmaya güvenilen ayarlar (Antigravity açma, agy ikilisi ve komut izinleri, user_config
 * inherit) bu dosyadan alınmaz. Git yoksa ya da depo değilse izlenmiyor sayılır. Süreç başına önbellek.
 */
export function localConfigTracked(root: string): boolean {
  const hit = trackedCache.get(root);
  if (hit !== undefined) return hit;
  const r = spawnSync('git', ['ls-files', '--error-unmatch', '--', '.anafor/config.json'], {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 5_000,
  });
  // Kapalı başarısızlık: yalnız "izlenmiyor" (çıkış 1) ya da "git deposu değil" güvenilir sayılır.
  // Git yok, zaman aşımı, sahiplik reddi (128) gibi durumlarda dosya depo içeriği sayılır.
  const notRepo = r.status === 128 && /not a git repository/i.test(r.stderr ?? '');
  const tracked = !(r.status === 1 || notRepo);
  trackedCache.set(root, tracked);
  return tracked;
}

export function loadConfig(root: string): AnaforConfig {
  const read = (p: string): Partial<AnaforConfig> => {
    if (!existsSync(p)) return {};
    try {
      return JSON.parse(readFileSync(p, 'utf8')) as Partial<AnaforConfig>;
    } catch {
      return {};
    }
  };
  const local = read(join(root, '.anafor', 'config.json'));
  const project = read(join(root, 'anafor.config.json'));
  // Yerel yapılandırma depoya commit edilmişse yerel güven gerektiren ayarlar ondan alınmaz.
  const tracked = existsSync(join(root, '.anafor', 'config.json')) && localConfigTracked(root);
  if (tracked) warnOnce('local-config-tracked', m().adapters.localConfigTracked);
  const trusted: Partial<AnaforConfig> = tracked ? {} : local;
  // Antigravity yalnız yerel yapılandırmadan açılır (ADR-0010): depo içeriği kullanıcının yerine açamaz.
  if (
    project.workers?.antigravity?.enabled === true &&
    local.workers?.antigravity?.enabled !== true
  )
    warnOnce('agy-project-enable', m().adapters.projectAntigravityEnableIgnored);
  // K4 doğrulama komutları da yalnız yerel yapılandırmadan açılır: depo içeriği açamaz.
  if (project.review?.verify_commands === true && trusted.review?.verify_commands !== true)
    warnOnce('verify-project-enable', m().adapters.projectVerifyIgnored);
  for (const cfg of [local, project]) {
    if (cfg.workers?.['claude-lite'])
      cfg.workers.cirak = { ...cfg.workers['claude-lite'], ...cfg.workers.cirak };
    if (cfg.routing)
      for (const role of Object.keys(cfg.routing) as (keyof AnaforConfig['routing'])[]) {
        const chain = cfg.routing[role];
        if (chain) cfg.routing[role] = chain.map(canonicalWorkerId);
      }
    if (cfg.statusline?.workers)
      cfg.statusline.workers = cfg.statusline.workers.map(canonicalWorkerId);
  }
  const workerIds = new Set([
    ...Object.keys(DEFAULT_CONFIG.workers),
    ...Object.keys(local.workers ?? {}),
    ...Object.keys(project.workers ?? {}),
  ]);
  const workers: Record<string, WorkerSettings> = {};
  for (const id of workerIds) {
    workers[id] = {
      ...DEFAULT_CONFIG.workers[id],
      ...local.workers?.[id],
      ...project.workers?.[id],
    };
  }
  if (workers.antigravity) {
    // ADR-0010: açma, çalıştırılacak ikili ve komut izinleri yalnız güvenilen yerel yapılandırmadan.
    const own = trusted.workers?.antigravity;
    workers.antigravity = {
      ...workers.antigravity,
      enabled: own?.enabled === true,
      bin: own?.bin,
      allowed_commands: own?.allowed_commands,
    };
  }
  const result = {
    ...DEFAULT_CONFIG,
    ...local,
    ...project,
    review: {
      ...DEFAULT_CONFIG.review,
      ...local.review,
      ...project.review,
      verify_commands: trusted.review?.verify_commands === true,
    },
    statusline: { workers: ['codex'], ...local.statusline, ...project.statusline },
    workers,
    capacity: { ...DEFAULT_CAPACITY, ...local.capacity, ...project.capacity },
    extensions: { ...DEFAULT_EXTENSIONS, ...local.extensions, ...project.extensions },
    security: {
      require_os_sandbox:
        local.security?.require_os_sandbox === true ||
        project.security?.require_os_sandbox === true,
    },
    balancer: { ...DEFAULT_BALANCER, ...local.balancer, ...project.balancer },
    limits: {
      brain: { ...DEFAULT_CONFIG.limits.brain, ...local.limits?.brain, ...project.limits?.brain },
    },
    failover: { ...DEFAULT_CONFIG.failover, ...local.failover, ...project.failover },
    auto_continue: {
      ...DEFAULT_CONFIG.auto_continue,
      ...local.auto_continue,
      ...project.auto_continue,
    },
    loop: { ...DEFAULT_CONFIG.loop, ...local.loop, ...project.loop },
    brain: { ...DEFAULT_CONFIG.brain, ...local.brain, ...project.brain },
  };
  if (
    typeof result.auto_continue.enabled !== 'boolean' ||
    !Number.isInteger(result.auto_continue.max) ||
    result.auto_continue.max < 0
  ) {
    throw new Error('auto_continue requires enabled:boolean and max:non-negative integer');
  }
  for (const id of ['codex', 'cirak']) {
    const localValue = trusted.workers?.[id]?.user_config;
    const projectValue = project.workers?.[id]?.user_config;
    if (projectValue === 'inherit') console.warn(m().adapters.projectInheritIgnored(id));
    const value =
      localValue ??
      (projectValue === 'inherit' ? DEFAULT_CONFIG.workers[id]?.user_config : projectValue);
    if (value !== undefined && value !== 'isolate' && value !== 'inherit') {
      throw new Error(m().adapters.invalidUserConfig(id, String(value)));
    }
    const settings = result.workers[id]!;
    delete settings.user_config;
    if (value !== undefined) settings.user_config = value;
  }
  return result;
}

// Hook'ların hafif yolu için ayrı modülde (#111); geriye uyumluluk için buradan da dışa aktarılır.
export { findAnaforRoot, resolveProjectRoot } from './project-root.js';
