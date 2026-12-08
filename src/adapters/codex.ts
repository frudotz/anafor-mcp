import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { warnOnce } from '../core/warn-once.js';
import { runLineProcess } from './process.js';
import { m } from '../i18n/index.js';
import type {
  JobContext,
  JobSpec,
  RunHandle,
  WorkerAdapter,
  WorkerAvailability,
  WorkerCapabilities,
  WorkerEvent,
} from './types.js';

/** Codex `exec --json` olaylarını normalize olaylara çevirir. Bkz. vault F0 bulguları. */
export function parseCodexLine(line: string): WorkerEvent[] {
  if (!line.trim().startsWith('{')) return [];
  const ev = JSON.parse(line) as Record<string, unknown>;
  const type = ev.type;
  if (type === 'thread.started' && typeof ev.thread_id === 'string') {
    return [{ type: 'session', sessionRef: ev.thread_id }];
  }
  if (type === 'item.completed' && ev.item && typeof ev.item === 'object') {
    const item = ev.item as Record<string, unknown>;
    if (item.type === 'agent_message' && typeof item.text === 'string') {
      return [{ type: 'message', text: item.text }];
    }
    if (item.type === 'command_execution') {
      return [
        {
          type: 'command',
          command: String(item.command ?? ''),
          exitCode: typeof item.exit_code === 'number' ? item.exit_code : null,
        },
      ];
    }
    if (item.type === 'file_change' && Array.isArray(item.changes)) {
      return (item.changes as Record<string, unknown>[]).map((c) => ({
        type: 'file_change' as const,
        path: String(c.path ?? ''),
        kind: String(c.kind ?? 'update'),
      }));
    }
    return [];
  }
  if (type === 'turn.completed' && ev.usage && typeof ev.usage === 'object') {
    const u = ev.usage as Record<string, unknown>;
    const n = (k: string) => (typeof u[k] === 'number' ? u[k] : undefined);
    return [
      {
        type: 'usage',
        inputTokens: n('input_tokens'),
        cachedInputTokens: n('cached_input_tokens'),
        outputTokens: n('output_tokens'),
        reasoningOutputTokens: n('reasoning_output_tokens'),
      },
    ];
  }
  if (type === 'error') {
    return [{ type: 'error', message: String(ev.message ?? 'bilinmeyen hata'), fatal: false }];
  }
  if (type === 'turn.failed') {
    const err = (ev.error ?? {}) as Record<string, unknown>;
    return [{ type: 'error', message: String(err.message ?? 'tur başarısız'), fatal: true }];
  }
  return [];
}

export type CodexWindowsSandbox = 'elevated' | 'unelevated';

export function withWorkerSafetyRules(prompt: string): string {
  return `${prompt}\n\n${m().adapters.workerSafetyRules}`;
}

/**
 * `~/.codex/config.toml` içindeki `[windows] sandbox` değeri (yalnızca bu anahtar okunur;
 * kimlik bilgisine dokunulmaz). Yoksa null.
 */
export function readCodexWindowsSandbox(
  env: NodeJS.ProcessEnv = process.env,
): CodexWindowsSandbox | null {
  try {
    const toml = readFileSync(
      join(env.CODEX_HOME || join(homedir(), '.codex'), 'config.toml'),
      'utf8',
    );
    return parseWindowsSandbox(toml);
  } catch {
    return null;
  }
}

export function parseWindowsSandbox(toml: string): CodexWindowsSandbox | null {
  return parseCodexUserConfig(toml).windowsSandbox ?? null;
}

export interface CodexUserConfig {
  model?: string;
  /** Kept only to warn: provider tables may contain secrets and are not forwarded. */
  model_provider?: string;
  model_reasoning_effort?: string;
  windowsSandbox?: CodexWindowsSandbox;
}

/** Read only Codex settings explicitly safe to pass into an isolated worker. */
export function parseCodexUserConfig(toml: string): CodexUserConfig {
  const result: CodexUserConfig = {};
  let section = '';
  let multilineQuote: '"""' | "'''" | null = null;
  let arrayDepth = 0;
  for (const raw of toml.split(/\r?\n/)) {
    if (multilineQuote) {
      if (raw.includes(multilineQuote)) multilineQuote = null;
      continue;
    }
    const line = stripTomlComment(raw).trim();
    if (arrayDepth > 0) {
      arrayDepth += (line.match(/\[/g) ?? []).length - (line.match(/\]/g) ?? []).length;
      continue;
    }
    const sectionMatch = /^\[([^\]]+)\]$/.exec(line);
    if (sectionMatch) {
      section = sectionMatch[1]!.trim();
      continue;
    }
    if (/^\[\[.*\]\]$/.test(line)) {
      section = '\0array-table';
      continue;
    }
    if (line.startsWith('[')) {
      section = '\0invalid-table';
      continue;
    }
    const pair = /^("(?:\\.|[^"\\])*"|'[^']*'|[A-Za-z_][\w.-]*)\s*=\s*(.*)$/.exec(line);
    if (!pair) continue;
    const key = parseTomlKey(pair[1]!);
    const source = pair[2]!;
    if (section === '' && key === 'windows') {
      const inlineSandbox = /^\{\s*sandbox\s*=\s*("(?:\\.|[^"\\])*"|'[^']*')\s*\}\s*$/.exec(source);
      const inlineValue = inlineSandbox ? parseTomlString(inlineSandbox[1]!) : null;
      if (inlineValue === 'elevated' || inlineValue === 'unelevated')
        result.windowsSandbox = inlineValue;
      continue;
    }
    if (source.trimStart().startsWith('[')) {
      arrayDepth = (source.match(/\[/g) ?? []).length - (source.match(/\]/g) ?? []).length;
      continue;
    }
    if (source.startsWith('"""') || source.startsWith("'''")) {
      const quote = source.slice(0, 3) as '"""' | "'''";
      if (source.indexOf(quote, 3) === -1) multilineQuote = quote;
      continue;
    }
    const value = parseTomlString(source);
    if (value === null) continue;
    if (section === '' && ['model', 'model_provider', 'model_reasoning_effort'].includes(key)) {
      result[key as 'model' | 'model_provider' | 'model_reasoning_effort'] = value;
    } else if (
      (section === 'windows' && key === 'sandbox') ||
      (section === '' && key === 'windows.sandbox')
    ) {
      if (value === 'elevated' || value === 'unelevated') result.windowsSandbox = value;
    }
  }
  return result;
}

function parseTomlKey(source: string): string {
  if (source.startsWith('"')) {
    try {
      return JSON.parse(source) as string;
    } catch {
      return '';
    }
  }
  return source.startsWith("'") ? source.slice(1, -1) : source;
}

function stripTomlComment(line: string): string {
  let quote = '';
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if ((c === '"' || c === "'") && (i === 0 || line[i - 1] !== '\\'))
      quote = quote === c ? '' : quote || c;
    if (c === '#' && !quote) return line.slice(0, i);
  }
  return line;
}

function parseTomlString(source: string): string | null {
  const s = source.trim();
  if (s.startsWith('"')) {
    const match = /^"((?:\\.|[^"\\])*)"\s*$/.exec(s);
    if (!match) return null;
    try {
      return JSON.parse(`"${match[1]}"`) as string;
    } catch {
      return null;
    }
  }
  const single = /^'([^']*)'\s*$/.exec(s);
  return single?.[1] ?? null;
}

/** Başlangıç dizininden yukarı doğru `.git` içeren ilk dizin. */
function nearestGitRoot(start: string): string | null {
  let dir = resolve(start);
  for (;;) {
    if (existsSync(join(dir, '.git'))) return dir;
    const parent = resolve(dir, '..');
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * Kullanıcı düzeyi Codex skill dosyaları (#112): `~/.agents/skills/<ad>/SKILL.md` ve
 * `$CODEX_HOME/skills/<ad>/SKILL.md` (yerleşik `.system` hariç). Okunamayan dizin atlanır.
 */
export function codexUserSkillFiles(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
  workdir?: string,
): string[] {
  // İşin en yakın depo kökü ev dizininin kendisiyse (ör. dotfiles) `~/.agents/skills` projenin
  // skill dizinidir (Codex depo köküne kadar tarar): kapatılmaz.
  const homeIsProject = workdir ? nearestGitRoot(workdir) === resolve(home) : false;
  const dirs = [
    ...(homeIsProject ? [] : [join(home, '.agents', 'skills')]),
    join(env.CODEX_HOME || join(home, '.codex'), 'skills'),
  ];
  const files: string[] = [];
  for (const dir of dirs) {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names.sort()) {
      if (name.startsWith('.')) continue;
      const file = join(dir, name, 'SKILL.md');
      if (existsSync(file)) files.push(file.split('\\').join('/'));
    }
  }
  return files;
}

/** `skills.config` girdisi: verilen SKILL.md dosyalarını bu oturum için kapatır (yola göre). */
export function skillsDisableConfig(files: string[]): string {
  return skillsDisableConfigWithin(files).arg;
}

/**
 * Windows'ta npm `.cmd` kabuğu cmd.exe üzerinden çalışır: komut satırı en fazla 8191 karakter.
 * Diğer argümanlara pay bırakılarak `skills.config` bu bütçeyle sınırlandırılır.
 */
export const SKILLS_CONFIG_BUDGET = 6000;

/**
 * `skills.config` argümanı ve dışarıda kalan dosyalar. cmd.exe'nin genişlettiği `%` ve `!`
 * içeren yollar güvenle aktarılamaz; bütçeyi aşan girişler de atlanır. Atlananlar açık kalır.
 */
export function skillsDisableConfigWithin(
  files: string[],
  budget = SKILLS_CONFIG_BUDGET,
): { arg: string; omitted: string[] } {
  const entries: string[] = [];
  const omitted: string[] = [];
  let len = 'skills.config=[]'.length;
  for (const f of files) {
    const e = `{path=${JSON.stringify(f)},enabled=false}`;
    if (/[%!\u007f]/.test(f) || len + e.length + 1 > budget) {
      omitted.push(f);
      continue;
    }
    entries.push(e);
    len += e.length + 1;
  }
  return { arg: `skills.config=[${entries.join(',')}]`, omitted };
}

export function readCodexUserConfig(env: NodeJS.ProcessEnv = process.env): CodexUserConfig {
  try {
    const text = readFileSync(
      join(env.CODEX_HOME || join(homedir(), '.codex'), 'config.toml'),
      'utf8',
    );
    return parseCodexUserConfig(text);
  } catch {
    return {};
  }
}

/**
 * Windows'ta Codex'in "unelevated" (restricted token) sandbox'ı isimli pipe oluşturmaya izin
 * vermez: pipe'lı stdio ile her alt süreç `spawn EPERM` verir (vitest forks, npm betikleri,
 * test koşucuları). "elevated" sandbox (ayrı CodexSandbox* hesapları) bunu engellemez. Bkz. F16.
 */
export function windowsSandboxWarning(effective: CodexWindowsSandbox | null): string | null {
  if (effective === 'elevated') return null;
  const t = m().adapters;
  return t.windowsSandbox(effective ?? t.sandboxDefault);
}

export function codexProviderWarning(config: CodexUserConfig, userConfig: string): string | null {
  return userConfig !== 'inherit' && config.model_provider && config.model_provider !== 'openai'
    ? m().adapters.codexProviderNeedsInherit
    : null;
}

export interface CodexAdapterOptions {
  /** codex çalıştırılabilir dosyası; varsayılan ANAFOR_CODEX_BIN veya PATH'teki `codex`. */
  bin?: string;
  maxConcurrency?: number;
  /** Yalnızca Windows: Codex `windows.sandbox` ayarını Anafor işleri için ezer. */
  windowsSandbox?: CodexWindowsSandbox;
  userConfig?: 'isolate' | 'inherit';
  /** `approval_policy="never"` açıkça verilir (#110 A1; varsayılan true). */
  explicitApproval?: boolean;
  /** Test için ev dizini ezmesi (kullanıcı skill'leri `~/.agents/skills`). */
  homeDir?: string;
  /** Test için platform ezmesi. */
  platform?: NodeJS.Platform;
  probeRunner?: (
    bin: string,
    args: string[],
    workdir: string,
    input: string,
  ) => { status: number | null; stdout: string };
}

export interface EnvironmentProbe {
  at: string;
  tools: Record<string, { ok: boolean; preferred?: string }>;
}

/** Extract the first complete JSON object, ignoring prose and code fences around it. */
function firstJsonObject(text: string): string | null {
  let start = -1;
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    if (start < 0) {
      if (char === '{') {
        start = i;
        depth = 1;
      }
      continue;
    }
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quoted = false;
      continue;
    }
    if (char === '"') quoted = true;
    else if (char === '{') depth++;
    else if (char === '}' && --depth === 0) return text.slice(start, i + 1);
  }
  return null;
}

export class CodexAdapter implements WorkerAdapter {
  readonly id = 'codex';
  private readonly bin: string;
  private readonly explicitApproval: boolean;
  private readonly maxConcurrency: number;
  private readonly windowsSandbox: CodexWindowsSandbox | undefined;
  private readonly platform: NodeJS.Platform;
  private readonly userConfig: 'isolate' | 'inherit';
  private readonly homeDir: string;
  private readonly probeRunner: NonNullable<CodexAdapterOptions['probeRunner']>;

  constructor(opts: CodexAdapterOptions = {}) {
    this.bin = opts.bin ?? process.env.ANAFOR_CODEX_BIN ?? 'codex';
    this.maxConcurrency = opts.maxConcurrency ?? 2;
    this.windowsSandbox = opts.windowsSandbox;
    this.platform = opts.platform ?? process.platform;
    this.userConfig = opts.userConfig ?? 'isolate';
    this.explicitApproval = opts.explicitApproval !== false;
    this.homeDir = opts.homeDir ?? homedir();
    this.probeRunner =
      opts.probeRunner ??
      ((bin, args, cwd, input) => {
        const r = spawnSync(bin, args, {
          cwd,
          encoding: 'utf8',
          windowsHide: true,
          timeout: 120_000,
          input,
        });
        return { status: r.status, stdout: r.stdout ?? '' };
      });
  }

  async probeEnvironment(
    workdir: string,
    tools: string[],
    cacheDir: string,
  ): Promise<EnvironmentProbe | null> {
    const file = join(cacheDir, 'env-probe.json');
    try {
      const cached = JSON.parse(readFileSync(file, 'utf8')) as EnvironmentProbe;
      if (
        Date.now() - Date.parse(cached.at) < 24 * 60 * 60_000 &&
        tools.every((t) => cached.tools[t])
      )
        return cached;
    } catch {
      /* cache miss */
    }
    const requested = [...new Set(tools)];
    const checks = requested
      .map(
        (tool, i) =>
          `$b${i}=${JSON.stringify(tool)}; $n${i}=$b${i}; $p${i}=Get-Command $n${i} -ErrorAction SilentlyContinue; if ($p${i} -and $p${i}.Source -like '*.ps1' -and (Get-Command ($n${i}+'.cmd') -ErrorAction SilentlyContinue)) { $n${i}=$n${i}+'.cmd' }; try { & $n${i} --version *> $null; $ok${i}=($LASTEXITCODE -eq 0) } catch { $ok${i}=$false }; $r[$b${i}]=@{ok=$ok${i};preferred=$n${i}}`,
      )
      .join('; ');
    const script = `$r=@{}; ${checks}; $r | ConvertTo-Json -Compress -Depth 3`;
    const prompt = `Run this harmless PowerShell tool availability probe in the current sandbox and return only JSON map tool => {ok,preferred?}: ${script}`;
    const args = [
      'exec',
      '--json',
      '-s',
      'read-only',
      '--skip-git-repo-check',
      ...(this.userConfig !== 'inherit'
        ? ['--ignore-user-config', ...this.isolationArgs(process.env, workdir)]
        : []),
      ...this.sandboxArgs(),
      ...this.approvalArgs(),
      '-',
    ];
    let result: EnvironmentProbe = {
      at: new Date().toISOString(),
      tools: Object.fromEntries(requested.map((name) => [name, { ok: false }])),
    };
    try {
      const run = this.probeRunner(this.bin, args, workdir, prompt);
      const message = run.stdout
        .split(/\r?\n/)
        .reverse()
        .map((line) => {
          try {
            const event = JSON.parse(line) as {
              type?: string;
              item?: { type?: string; text?: string };
            };
            return event.type === 'item.completed' && event.item?.type === 'agent_message'
              ? event.item.text
              : undefined;
          } catch {
            return undefined;
          }
        })
        .find(Boolean);
      if (run.status !== 0 || !message) return null;
      const json = firstJsonObject(message);
      if (!json) return null;
      const parsed = JSON.parse(json) as Record<string, { ok?: boolean; preferred?: string }>;
      if (!requested.every((name) => parsed[name] && typeof parsed[name]!.ok === 'boolean'))
        return null;
      for (const name of requested)
        result.tools[name] = {
          ok: parsed[name]!.ok!,
          ...(parsed[name]!.preferred ? { preferred: parsed[name]!.preferred } : {}),
        };
      mkdirSync(cacheDir, { recursive: true });
      writeFileSync(file, JSON.stringify(result, null, 2));
    } catch {
      return null;
    }
    return result;
  }

  runtimeConfig(ctx: { model: string | null; env: NodeJS.ProcessEnv }): Record<string, string> {
    // Çalıştırmayla aynı kaynak: işçi ortamındaki Codex kullanıcı ayarı (yalnız model ve sandbox).
    const cfg = readCodexUserConfig(ctx.env);
    const custom = Boolean(cfg.model_provider && cfg.model_provider !== 'openai');
    return {
      model: ctx.model || (custom ? 'provider-default' : (cfg.model ?? 'codex-default')),
      windows_sandbox:
        this.platform === 'win32'
          ? (this.windowsSandbox ?? cfg.windowsSandbox ?? 'default')
          : 'n/a',
      user_config: this.userConfig,
      // Geri alındığında isolate modunda kullanıcı ayarı okunmaz: Codex'in kendi varsayılanı geçerli.
      approval: this.explicitApproval
        ? 'never'
        : this.userConfig === 'inherit'
          ? 'user'
          : 'default',
    };
  }

  get configuredWindowsSandbox(): CodexWindowsSandbox | undefined {
    return this.windowsSandbox;
  }

  /** Windows'ta Anafor ezmesi varsa `-c windows.sandbox=...`. */
  sandboxArgs(): string[] {
    return this.platform === 'win32' && this.windowsSandbox
      ? ['-c', `windows.sandbox="${this.windowsSandbox}"`]
      : [];
  }

  /** Effort (token profili) ve telemetri kapatma; resmi config anahtarları. */
  tuningArgs(job: JobSpec): string[] {
    return [
      '-c',
      'analytics.enabled=false',
      ...(job.effort ? ['-c', `model_reasoning_effort="${job.effort}"`] : []),
    ];
  }

  async detect(): Promise<WorkerAvailability> {
    const v = spawnSync(this.bin, ['--version'], { encoding: 'utf8', windowsHide: true });
    if (v.error || v.status !== 0) {
      return { available: false, reason: v.error?.message ?? `codex --version: ${v.status}` };
    }
    const auth = spawnSync(this.bin, ['login', 'status'], { encoding: 'utf8', windowsHide: true });
    const warn =
      this.platform === 'win32'
        ? windowsSandboxWarning(this.windowsSandbox ?? readCodexWindowsSandbox())
        : null;
    const providerWarning = codexProviderWarning(readCodexUserConfig(process.env), this.userConfig);
    const reasons = [auth.status === 0 ? null : m().adapters.codexLogin, warn, providerWarning];
    const reason = reasons.filter(Boolean).join(' · ');
    return {
      available: true,
      version: v.stdout.trim(),
      authOk: auth.status === 0,
      ...(reason ? { reason } : {}),
    };
  }

  capabilities(): WorkerCapabilities {
    return {
      roles: ['implementation', 'review', 'analysis', 'test'],
      structuredOutput: 'native',
      resume: true,
      sandbox: 'native',
      network: 'per-job',
      mcpTrust: true,
      writesFiles: true,
      costTier: 'medium',
      maxConcurrency: this.maxConcurrency,
    };
  }

  start(job: JobSpec, ctx: JobContext): RunHandle {
    return this.run(this.startArgs(job, ctx), job, ctx);
  }

  startArgs(job: JobSpec, ctx: JobContext): string[] {
    const args = [
      'exec',
      '--json',
      '--output-schema',
      job.outputSchemaPath,
      '-o',
      this.lastMessagePath(ctx),
      '-s',
      job.sandbox,
      '--skip-git-repo-check',
      ...(this.userConfig !== 'inherit' ? ['--ignore-user-config'] : []),
      ...(this.userConfig !== 'inherit' ? this.isolationArgs(ctx.env, job.workdir) : []),
      ...this.inheritedSafeConfigArgs(job, ctx),
      ...this.sandboxArgs(),
      ...this.tuningArgs(job),
      ...this.networkArgs(job),
      ...this.approvalArgs(),
      ...this.mcpArgs(job),
      ...(job.model ? ['-m', job.model] : []),
      '-',
    ];
    return args;
  }

  /**
   * Güvenilir MCP kaydından gelen onaylar (#110 A1): sunucu bu işe bağlanır ve YALNIZ listelenen
   * araçlar etkin (`enabled_tools`) ve onaylı (`approval_mode="approve"`); diğer araçlar oturumda
   * görünmez (gerçek Codex 0.174 ile doğrulandı). Sandbox ve onay politikası değişmez.
   */
  mcpArgs(job: JobSpec): string[] {
    const out: string[] = [];
    for (const g of job.mcpGrants ?? []) {
      const k = `mcp_servers.${g.name}`;
      out.push('-c', `${k}.command=${JSON.stringify(g.command)}`);
      out.push('-c', `${k}.args=${JSON.stringify(g.args)}`);
      out.push('-c', `${k}.cwd=${JSON.stringify(g.cwd)}`);
      // Oturumda yalnız güvenilen araçlar görünür (araç bazında sınırlama).
      out.push('-c', `${k}.enabled_tools=${JSON.stringify(g.tools)}`);
      // Başka yapılandırma katmanlarından ortam değişkeni karışmasın (ör. NODE_OPTIONS).
      out.push('-c', `${k}.env={}`);
      for (const tool of g.tools) out.push('-c', `${k}.tools.${tool}.approval_mode="approve"`);
    }
    return out;
  }

  /**
   * Onay politikası (#110 A1): headless `exec` onay soramaz. Varsayılan zaten "never"dır; açıkça
   * verilmesi, `user_config: inherit` ile kullanıcının `on-request` gibi bir ayarının sessiz
   * retlere yol açmasını önler. Sandbox sınırını gevşetmez: komutlar yine sandbox içinde çalışır.
   */
  approvalArgs(): string[] {
    return this.explicitApproval ? ['-c', 'approval_policy="never"'] : [];
  }

  /**
   * İşe özgü ağ izni (#105): workspace-write sandbox'ında karar HER ZAMAN açıkça verilir, böylece
   * `user_config: inherit` ile kullanıcının `network_access = true` ayarı örtük olarak işlemez.
   */
  networkArgs(job: JobSpec): string[] {
    if (job.sandbox !== 'workspace-write') return [];
    return ['-c', `sandbox_workspace_write.network_access=${job.network === true}`];
  }

  resume(job: JobSpec, ctx: JobContext): RunHandle {
    return this.run(this.resumeArgs(job, ctx), job, ctx);
  }

  resumeArgs(job: JobSpec, ctx: JobContext): string[] {
    if (!job.resumeSessionRef) throw new Error('resume için oturum gerekli');
    // F0: `exec resume` -s/-C almaz; sandbox config ile, dizin cwd ile verilir.
    const args = [
      'exec',
      'resume',
      job.resumeSessionRef,
      ...(this.userConfig !== 'inherit' ? ['--ignore-user-config'] : []),
      ...(this.userConfig !== 'inherit' ? this.isolationArgs(ctx.env, job.workdir) : []),
      ...this.inheritedSafeConfigArgs(job, ctx),
      '--json',
      '--output-schema',
      job.outputSchemaPath,
      '-o',
      this.lastMessagePath(ctx),
      '-c',
      `sandbox_mode="${job.sandbox}"`,
      ...this.sandboxArgs(),
      ...this.tuningArgs(job),
      ...this.networkArgs(job),
      ...this.approvalArgs(),
      ...this.mcpArgs(job),
      ...(job.model ? ['-m', job.model] : []),
      '-',
    ];
    return args;
  }

  private inheritedSafeConfigArgs(job: JobSpec, ctx: JobContext): string[] {
    if (this.userConfig === 'inherit') return [];
    const cfg = readCodexUserConfig(ctx.env);
    const args: string[] = [];
    const hasCustomProvider = Boolean(cfg.model_provider && cfg.model_provider !== 'openai');
    const model = job.model || hasCustomProvider ? undefined : cfg.model;
    const effort = job.effort ? undefined : cfg.model_reasoning_effort;
    const sandbox = this.windowsSandbox ? undefined : cfg.windowsSandbox;
    if (model) args.push('-c', `model=${JSON.stringify(model)}`);
    if (effort) args.push('-c', `model_reasoning_effort=${JSON.stringify(effort)}`);
    if (this.platform === 'win32' && sandbox)
      args.push('-c', `windows.sandbox=${JSON.stringify(sandbox)}`);
    return args;
  }

  private isolationArgs(env: NodeJS.ProcessEnv, workdir?: string): string[] {
    const userSkills = codexUserSkillFiles(env, this.homeDir, workdir);
    const disable = skillsDisableConfigWithin(userSkills);
    if (disable.omitted.length)
      warnOnce(
        `codex-skills-omitted:${disable.omitted.length}`,
        `[anafor] codex: ${disable.omitted.length} user skill(s) could not be disabled for workers (command-line budget or unsafe characters); they stay visible.`,
      );
    return [
      '-c',
      'features.apps=false',
      '-c',
      'features.image_generation=false',
      '-c',
      'web_search="disabled"',
      // #112: işçi yalnız projenin kendi skill'lerini (`.agents/skills`) görür.
      '-c',
      'skills.bundled.enabled=false',
      '-c',
      'features.plugins=false',
      ...(userSkills.length > disable.omitted.length ? ['-c', disable.arg] : []),
    ];
  }

  private lastMessagePath(ctx: JobContext): string {
    return join(ctx.artifactsDir, 'last-message.json');
  }

  private run(args: string[], job: JobSpec, ctx: JobContext): RunHandle {
    const lastPath = this.lastMessagePath(ctx);
    return runLineProcess({
      command: this.bin,
      args,
      cwd: job.workdir,
      env: ctx.env,
      stdin: withWorkerSafetyRules(job.prompt),
      artifactsDir: ctx.artifactsDir,
      parseLine: parseCodexLine,
      finalize: ({ lastMessage, sessionRef }) => ({
        finalMessage: existsSync(lastPath) ? readFileSync(lastPath, 'utf8') : lastMessage,
        sessionRef,
      }),
    });
  }
}
