import type { McpGrant } from '../extensions/mcp-trust.js';
import type { Role } from '../contracts/worker-result.js';
import type { LimitWindow } from '../limits/limits.js';

/** Yeni bir işçi eklemek = bu arayüzü uygulayan bir modül + config girdisi. */

export interface WorkerAvailability {
  available: boolean;
  version?: string;
  authOk?: boolean;
  reason?: string;
}

export interface WorkerCapabilities {
  roles: Role[];
  /** native: işçi şemayı kendisi zorlar (Codex --output-schema); prompted: prompt + çıkarma. */
  structuredOutput: 'native' | 'prompted';
  resume: boolean;
  sandbox: 'native' | 'none';
  /** İşe özgü ağ izni denetimi (#105); yoksa işçi `network` isteğini uygulayamaz. */
  network?: 'per-job';
  /** Güvenilir MCP kaydına dayalı araç onayını uygulayabilir (#110 A1). */
  mcpTrust?: boolean;
  writesFiles: boolean;
  costTier: 'low' | 'medium' | 'high';
  maxConcurrency: number;
  /** Gerçek araçla uyum testi henüz yapılmadıysa true. */
  experimental?: boolean;
}

export interface JobSpec {
  jobId: string;
  taskId: string;
  role: Role;
  model?: string | undefined;
  prompt: string;
  outputSchemaPath: string;
  workdir: string;
  sandbox: 'read-only' | 'workspace-write';
  /** İşe özgü ağ izni (#105); yalnız `workspace-write` sandbox'ında uygulanır. */
  network?: boolean | undefined;
  /** Güvenilir MCP kaydından bu işe verilen araç onayları (#110 A1). */
  mcpGrants?: McpGrant[] | undefined;
  /** Salt okunur işte izinli doğrulama komutları (K4); birebir. */
  verifyCommands?: string[] | undefined;
  timeoutMs: number;
  resumeSessionRef?: string | undefined;
  /** Akıl yürütme düzeyi (token profili, F22); desteklemeyen işçi yok sayar. */
  effort?: Effort | undefined;
}

export type Effort = 'low' | 'medium' | 'high';

export interface JobContext {
  artifactsDir: string;
  env: NodeJS.ProcessEnv;
}

export type WorkerEvent =
  | { type: 'session'; sessionRef: string }
  | { type: 'message'; text: string }
  | { type: 'command'; command: string; exitCode: number | null }
  | { type: 'file_change'; path: string; kind: string }
  | {
      type: 'usage';
      inputTokens?: number;
      cachedInputTokens?: number;
      outputTokens?: number;
      reasoningOutputTokens?: number;
    }
  | { type: 'error'; message: string; fatal: boolean }
  | { type: 'limits'; windows: LimitWindow[] };

export interface RawOutcome {
  exitCode: number | null;
  /** İşçinin son mesajı (yapılandırılmış sonuç bunun içinde). */
  finalMessage: string | null;
  sessionRef: string | null;
  timedOut: boolean;
  cancelled: boolean;
}

export interface RunHandle {
  pid: number | undefined;
  events: AsyncIterable<WorkerEvent>;
  done: Promise<RawOutcome>;
  cancel(reason: 'timeout' | 'cancel'): Promise<void>;
}

export interface WorkerAdapter {
  readonly id: string;
  detect(): Promise<WorkerAvailability>;
  capabilities(): WorkerCapabilities;
  start(job: JobSpec, ctx: JobContext): RunHandle;
  resume?(job: JobSpec, ctx: JobContext): RunHandle;
  /**
   * Ölçüm için çalışma yapılandırması (#110, #122): sandbox kipi, kullanıcı ayarı yalıtımı gibi
   * sağlayıcıya özgü, gizli olmayan değerler ve işte ETKİLİ olan model. Kimlik bilgisi ya da yol
   * içermez. `env`, işçiye verilen ortamdır (ör. CODEX_HOME).
   */
  runtimeConfig?(ctx: { model: string | null; env: NodeJS.ProcessEnv }): Record<string, string>;
}
