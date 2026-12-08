import { SAFE_COMMAND } from '../governance/evidence.js';
import { spawnSync } from 'node:child_process';
import { bundleStatus, installedClaudeBundles } from '../extensions/bundles.js';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseClaudeRateLimitInfo } from '../limits/limits.js';
import { runLineProcess } from './process.js';
import type {
  JobContext,
  JobSpec,
  RunHandle,
  WorkerAdapter,
  WorkerAvailability,
  WorkerCapabilities,
  WorkerEvent,
} from './types.js';

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);

/** Claude Code `-p --output-format stream-json --verbose` olaylarını normalize eder. */
export function parseClaudeLine(line: string): WorkerEvent[] {
  if (!line.trim().startsWith('{')) return [];
  const ev = JSON.parse(line) as Record<string, unknown>;
  const type = ev.type;
  if (type === 'system' && ev.subtype === 'init' && typeof ev.session_id === 'string') {
    return [{ type: 'session', sessionRef: ev.session_id }];
  }
  if (type === 'rate_limit_event' && ev.rate_limit_info && typeof ev.rate_limit_info === 'object') {
    const windows = parseClaudeRateLimitInfo(ev.rate_limit_info as Record<string, unknown>);
    const rejected =
      (ev.rate_limit_info as Record<string, unknown>).status === 'rejected' ||
      ev.status === 'rejected';
    return [
      ...(windows.length ? [{ type: 'limits' as const, windows }] : []),
      ...(rejected
        ? [{ type: 'error' as const, message: `rate_limit_event status rejected`, fatal: true }]
        : []),
    ];
  }
  if (type === 'system' && ev.subtype === 'permission_denied') {
    return [
      {
        type: 'error',
        message: `izin reddedildi: ${String(ev.tool_name ?? '?')}`,
        fatal: false,
      },
    ];
  }
  if (type === 'assistant' && ev.message && typeof ev.message === 'object') {
    const content = (ev.message as { content?: unknown }).content;
    if (!Array.isArray(content)) return [];
    const out: WorkerEvent[] = [];
    for (const c of content as Record<string, unknown>[]) {
      if (c.type === 'text' && typeof c.text === 'string' && c.text.trim()) {
        out.push({ type: 'message', text: c.text });
      } else if (c.type === 'tool_use') {
        const name = String(c.name ?? '');
        const input = (c.input ?? {}) as Record<string, unknown>;
        if (SHELL_TOOLS.has(name)) {
          out.push({ type: 'command', command: String(input.command ?? ''), exitCode: null });
        } else if (EDIT_TOOLS.has(name)) {
          out.push({
            type: 'file_change',
            path: String(input.file_path ?? input.notebook_path ?? ''),
            kind: name === 'Write' ? 'write' : 'update',
          });
        }
      }
    }
    return out;
  }
  if (type === 'result') {
    const out: WorkerEvent[] = [];
    const u = (ev.usage ?? {}) as Record<string, number | undefined>;
    const cacheRead = u.cache_read_input_tokens ?? 0;
    out.push({
      type: 'usage',
      inputTokens: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + cacheRead,
      cachedInputTokens: cacheRead,
      outputTokens: u.output_tokens ?? 0,
    });
    if (ev.is_error === true) {
      out.push({ type: 'error', message: String(ev.result ?? ev.subtype ?? 'hata'), fatal: true });
    }
    // Yapılandırılmış çıktı son mesaj olarak iletilir (runner bunu doğrular).
    if (ev.structured_output && typeof ev.structured_output === 'object') {
      out.push({ type: 'message', text: JSON.stringify(ev.structured_output) });
    } else if (typeof ev.result === 'string' && ev.result.trim()) {
      out.push({ type: 'message', text: ev.result });
    }
    return out;
  }
  return [];
}

export interface ClaudeLiteOptions {
  bin?: string;
  model?: string;
  maxConcurrency?: number;
  /** Yazma işlerinde izinli araçlar (Claude Code izin kuralı sözdizimi). */
  allowedTools?: string[];
  userConfig?: 'isolate' | 'inherit';
  /** `isolate` modunda işçide açık kalacak kullanıcı eklentileri (`ad@marketplace`). */
  plugins?: string[];
  /** Testler için: Claude Code kullanıcı ayar dizini (varsayılan CLAUDE_CONFIG_DIR veya ~/.claude). */
  claudeConfigDir?: string;
  /** Testler için: işçi koruması hook giriş noktası (`null` = yok). */
  hookEntry?: string | null;
  /** İşletim sistemi sandbox'ı (#110): `auto` (macOS/Linux'ta aç), `required` (açılamazsa başlama), `off`. */
  osSandbox?: CirakOsSandbox;
  /** Testler için platform. */
  platform?: NodeJS.Platform;
  /** Eklenti paketi kapısı (#109): izinli paketler yalnız taranmış ve değişmemişse açılır. */
  bundleGate?: boolean;
}

export type CirakOsSandbox = 'auto' | 'required' | 'off';

/** Claude Code sandbox'ını destekleyen platformlar (resmi belgeler: macOS, Linux, WSL2). */
const SANDBOX_PLATFORMS: NodeJS.Platform[] = ['darwin', 'linux'];

/**
 * İşçide kapatılan Claude Code yerleşik eklentileri (#107). `cc-plugin-privacy` (kimlik
 * sızıntısına karşı koruyucu) ve `cc-plugin-agents-md` (proje talimatı) açık kalır; tanınmayan
 * yerleşikler de açık kalır, böylece yeni bir Claude Code sürümü işçiyi bozmaz.
 */
export const DISABLED_BUILTIN_PLUGINS = [
  'cc-plugin-telemetry@builtin',
  'cc-plugin-plugin-authoring@builtin',
  'cc-plugin-verbs@builtin',
];

/** Ayar dosyalarında `true` olan eklenti kimlikleri. Okunamayan ya da bozuk dosya atlanır. */
export function enabledPluginIds(files: string[]): string[] {
  const ids = new Set<string>();
  for (const file of files) {
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8')) as { enabledPlugins?: unknown };
      const ep = raw.enabledPlugins;
      if (!ep || typeof ep !== 'object' || Array.isArray(ep)) continue;
      for (const [id, on] of Object.entries(ep as Record<string, unknown>)) if (on) ids.add(id);
    } catch {
      // dosya yok ya da bozuk: o kaynaktan eklenti gelmez
    }
  }
  return [...ids].sort();
}

const DEFAULT_HOOK_ENTRY = (): string | null => {
  const p = fileURLToPath(new URL('../cli/hook.js', import.meta.url));
  return existsSync(p) ? p : null;
};
const q = (p: string) => `"${p}"`;

export const DEFAULT_WRITE_TOOLS = [
  'Read',
  'Grep',
  'Glob',
  'Edit',
  'Write',
  'MultiEdit',
  'Bash(npm:*)',
  'Bash(npx:*)',
  'Bash(node:*)',
  'Bash(git status:*)',
  'Bash(git diff:*)',
  'PowerShell(npm:*)',
  'PowerShell(npx:*)',
  'PowerShell(node:*)',
];
/** K4: salt okunur işte doğrulama komutları birebir izin kuralı olarak (ek argüman yok). */
export function verifyRules(commands: readonly string[] | undefined): string[] {
  return (commands ?? [])
    .filter((c) => SAFE_COMMAND.test(c))
    .flatMap((c) => [`Bash(${c})`, `PowerShell(${c})`]);
}

const READ_TOOLS = [
  'Read',
  'Grep',
  'Glob',
  'Bash(git diff:*)',
  'Bash(git status:*)',
  'Bash(git log:*)',
];

/**
 * Claude Code'u (varsayılan: haiku) işçi olarak çalıştırır. Anafor MCP'si yüklenmez
 * (--strict-mcp-config), izin atlatma yok: yazma işlerinde acceptEdits + sınırlı araç listesi.
 */
export class CirakAdapter implements WorkerAdapter {
  readonly id = 'cirak';
  private readonly bin: string;
  private readonly model: string;
  private readonly maxConcurrency: number;
  private readonly allowedTools: string[];
  private readonly userConfig: 'isolate' | 'inherit';
  private readonly plugins: string[];
  private readonly claudeConfigDir: string | undefined;
  private readonly hookEntry: string | null | undefined;

  constructor(opts: ClaudeLiteOptions = {}) {
    this.bin = opts.bin ?? process.env.ANAFOR_CLAUDE_BIN ?? 'claude';
    this.model = opts.model ?? 'haiku';
    this.maxConcurrency = opts.maxConcurrency ?? 3;
    this.allowedTools = opts.allowedTools ?? DEFAULT_WRITE_TOOLS;
    this.userConfig = opts.userConfig ?? 'isolate';
    this.plugins = opts.plugins ?? [];
    this.claudeConfigDir = opts.claudeConfigDir;
    this.hookEntry = opts.hookEntry;
    this.osSandbox = opts.osSandbox ?? 'auto';
    this.platform = opts.platform ?? process.platform;
    this.bundleGate = opts.bundleGate ?? true;
  }

  private readonly osSandbox: CirakOsSandbox;
  private readonly platform: NodeJS.Platform;

  /**
   * İşçi OS sandbox'ı GARANTİLİ mi? Yalnız `required` modunda (`failIfUnavailable`): `auto` modunda
   * Claude Code sandbox kurulamazsa (ör. Linux'ta bubblewrap yoksa) sandbox'sız devam edebilir.
   */
  osSandboxActive(): boolean {
    return (
      this.osSandbox === 'required' &&
      this.userConfig !== 'inherit' &&
      SANDBOX_PLATFORMS.includes(this.platform)
    );
  }

  /**
   * Oturumluk Claude Code sandbox ayarı (#110). Bash/PowerShell komutları ve alt süreçleri yalnız
   * çalışma dizinine yazabilir; Anafor'un `.anafor/` durumu işçinin worktree'si dışında kalır.
   * Sandbox dışına yeniden deneme kapalı. `required` modunda sandbox kurulamazsa oturum açılmaz.
   */
  private sandboxSettings(): Record<string, unknown> | null {
    if (this.osSandbox === 'off') return null;
    if (!SANDBOX_PLATFORMS.includes(this.platform)) {
      if (this.osSandbox === 'required')
        throw new Error(
          `cirak os_sandbox "required": Claude Code sandbox is not supported on ${this.platform}; use WSL2 or set workers.cirak.os_sandbox to "auto".`,
        );
      return null;
    }
    return {
      enabled: true,
      allowUnsandboxedCommands: false,
      ...(this.osSandbox === 'required' ? { failIfUnavailable: true } : {}),
    };
  }

  private readonly bundleGate: boolean;
  /** Son oturum ayarında kapatılan izinli paketler (uyarı için). */
  lastDisabledBundles: string[] = [];

  /**
   * `isolate` modunda oturumluk ayar (#107). Kullanıcının ayar dosyalarına hiç yazılmaz.
   *  - Kullanıcı ve proje ayarındaki etkin eklentiler (izin listesi hariç) bu oturum için kapatılır.
   *  - Anafor'un kendi eklentisi de kapatılır; yerine yalnız işçi koruması hook'u verilir.
   *    Koruma giriş noktası bulunamazsa işçi başlatılmaz: eklentinin yönetici hook'ları işçide
   *    çalışmadığından onu açık bırakmak koruma sağlamaz (#114 incelemesi).
   */
  isolationSettings(workdir: string): Record<string, unknown> {
    const configDir =
      this.claudeConfigDir ?? process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude');
    const hookEntry = this.hookEntry === undefined ? DEFAULT_HOOK_ENTRY() : this.hookEntry;
    if (!hookEntry)
      throw new Error(
        'Anafor worker guard entry point (dist/cli/hook.js) not found; run `npm run build` or set workers.cirak.user_config to "inherit".',
      );
    const enabled = enabledPluginIds([
      join(configDir, 'settings.json'),
      join(workdir, '.claude', 'settings.json'),
      join(workdir, '.claude', 'settings.local.json'),
    ]);
    const enabledPlugins: Record<string, boolean> = {};
    // İzinli paketler de taranmamış ya da değişmişse kapatılır (fail-closed, #109). Yerleşik
    // eklentiler kurulu listede yer almaz; yalnız listede OLMAYAN `@builtin` kimlikleri muaftır.
    // OS sandbox'ı garantili değilse hızlı özete güvenilmez, tam içerik özeti karşılaştırılır.
    const allowed = new Set(this.plugins);
    const disabled: string[] = [];
    if (this.bundleGate && allowed.size) {
      const installed = new Map(installedClaudeBundles(configDir).map((b) => [b.id, b]));
      const full = !this.osSandboxActive();
      for (const id of [...allowed]) {
        const b = installed.get(id);
        if (!b && id.endsWith('@builtin')) continue;
        // Hiçbir ayarda açık olmayan kimlik yüklenmez: özet hesaplanmadan kapatılır.
        if (!enabled.includes(id)) {
          allowed.delete(id);
          disabled.push(id);
          continue;
        }
        if (!b || bundleStatus(b, undefined, full) !== 'ok') {
          allowed.delete(id);
          disabled.push(id);
        }
      }
    }
    this.lastDisabledBundles = disabled.filter((id) => enabled.includes(id));
    for (const id of [...enabled, ...DISABLED_BUILTIN_PLUGINS, ...disabled]) {
      if (allowed.has(id)) continue;
      enabledPlugins[id] = false;
    }
    const sandbox = this.sandboxSettings();
    return {
      enabledPlugins,
      ...(sandbox ? { sandbox } : {}),
      hooks: {
        PreToolUse: [
          {
            matcher: 'Edit|Write|MultiEdit|NotebookEdit|Bash|PowerShell',
            hooks: [
              {
                type: 'command',
                command: `${q(process.execPath)} ${q(hookEntry)} worker-guard`,
                timeout: 10,
              },
            ],
          },
        ],
      },
    };
  }

  async detect(): Promise<WorkerAvailability> {
    const v = spawnSync(this.bin, ['--version'], { encoding: 'utf8', windowsHide: true });
    if (v.error || v.status !== 0) {
      return { available: false, reason: v.error?.message ?? `claude --version: ${v.status}` };
    }
    return { available: true, version: v.stdout.trim(), authOk: true };
  }

  runtimeConfig(ctx: { model: string | null }): Record<string, string> {
    return { model: ctx.model ?? this.model, user_config: this.userConfig };
  }

  capabilities(): WorkerCapabilities {
    return {
      roles: ['implementation', 'review', 'analysis', 'test'],
      structuredOutput: 'native',
      resume: true,
      sandbox: this.osSandboxActive() ? 'native' : 'none',
      writesFiles: true,
      costTier: 'low',
      maxConcurrency: this.maxConcurrency,
    };
  }

  start(job: JobSpec, ctx: JobContext): RunHandle {
    return this.run(this.args(job), job, ctx);
  }

  resume(job: JobSpec, ctx: JobContext): RunHandle {
    if (!job.resumeSessionRef) throw new Error('resume için oturum gerekli');
    return this.run([...this.args(job), '--resume', job.resumeSessionRef], job, ctx);
  }

  args(job: JobSpec): string[] {
    // Claude CLI doğrulayıcısı draft 2020-12 meta-şema referansını tanımıyor: $schema/$id çıkarılır.
    const raw = JSON.parse(readFileSync(job.outputSchemaPath, 'utf8')) as Record<string, unknown>;
    delete raw.$schema;
    delete raw.$id;
    const schema = JSON.stringify(raw);
    const readonly = job.sandbox === 'read-only';
    return [
      '-p',
      '--model',
      job.model ?? this.model,
      ...(job.effort ? ['--effort', job.effort] : []),
      '--output-format',
      'stream-json',
      '--verbose',
      '--json-schema',
      schema,
      '--strict-mcp-config',
      ...(this.userConfig === 'inherit' && this.osSandbox === 'required'
        ? (() => {
            throw new Error(
              'cirak os_sandbox "required" needs user_config "isolate"; the sandbox settings are not applied in "inherit" mode.',
            );
          })()
        : []),
      ...(this.userConfig !== 'inherit'
        ? [
            '--disable-slash-commands',
            '--settings',
            JSON.stringify(this.isolationSettings(job.workdir)),
          ]
        : []),
      '--permission-mode',
      readonly ? 'default' : 'acceptEdits',
      '--allowedTools',
      ...(readonly ? [...READ_TOOLS, ...verifyRules(job.verifyCommands)] : this.allowedTools),
      ...(readonly ? ['--disallowedTools', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit'] : []),
    ];
  }

  private run(args: string[], job: JobSpec, ctx: JobContext): RunHandle {
    return runLineProcess({
      command: this.bin,
      args,
      cwd: job.workdir,
      env: subscriptionEnv(ctx.env),
      stdin: job.prompt,
      artifactsDir: ctx.artifactsDir,
      parseLine: parseClaudeLine,
      finalize: ({ lastMessage, sessionRef }) => ({ finalMessage: lastMessage, sessionRef }),
    });
  }
}

/**
 * `-p` modunda ANTHROPIC_API_KEY varsa abonelik yerine API faturalanır (Claude Code
 * kimlik doğrulama belgesi). İşçi, kullanıcının kendi abonelik oturumuyla çalışsın diye
 * anahtar çıkarılır; bilinçli API kullanımı için ANAFOR_CLAUDE_USE_API_KEY=1.
 */
export function subscriptionEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (env.ANAFOR_CLAUDE_USE_API_KEY === '1') return env;
  const { ANTHROPIC_API_KEY: _drop, ...rest } = env;
  return rest;
}
