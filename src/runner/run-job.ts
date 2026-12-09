import { spawnSync } from 'node:child_process';
import { recordJobObservation } from '../governance/authz-observe.js';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AdapterRegistry } from '../adapters/registry.js';
import type { RunHandle, WorkerEvent } from '../adapters/types.js';
import {
  extractJson,
  validateWorkerResult,
  WORKER_RESULT_SCHEMA_PATH,
} from '../contracts/worker-result.js';
import { loadConfig } from '../core/config.js';
import { jobDeltas, recordJobCost } from '../capacity/capacity.js';
import {
  currentLimits,
  formatWindows,
  limitAccount,
  recordLimits,
  statusFrom,
  rateLimitedUntil,
  recordRateLimitedUntil,
} from '../limits/limits.js';
import { nowIso } from '../core/ids.js';
import { memoryContext } from '../core/memory-context.js';
import { applyDepCache } from '../git/dep-cache.js';
import { git, isGitRepo } from '../git/git.js';
import { reviewOutcomeOf } from '../governance/operations.js';
import { recordReviewOutcome, recordReviewStarted } from '../governance/review-ledger.js';
import {
  captureReviewScope,
  confirmReviewScope,
  scopeDiffStat,
  type ReviewScope,
} from '../governance/review-scope.js';
import { type McpGrant, trustedGrants } from '../extensions/mcp-trust.js';
import { compilePrompt } from '../core/prompt.js';
import { resolveEffort } from '../core/token-profile.js';
import { recordMemoryMetric } from '../governance/memory.js';
import {
  describeDiff,
  diffEmpty,
  diffProtected,
  ensureBaseline,
  loadBaseline,
  restoreProtected,
  securityAudit,
  snapshot,
  type ProtectedSnapshot,
} from '../governance/protected-state.js';
import { ACTIVE_JOB_STATES } from '../core/states.js';
import { isRateLimitError } from '../core/rate-limit.js';
import {
  detectTestCommand,
  generateTestEvidenceAsync,
  verificationCommands,
} from '../governance/evidence.js';
import { StoreError, type Job, type Store, type TokenUsage } from '../store/store.js';
import { m } from '../i18n/index.js';

export interface RunJobOptions {
  env?: NodeJS.ProcessEnv;
}

function summarize(ev: WorkerEvent): string {
  switch (ev.type) {
    case 'session':
      return ev.sessionRef;
    case 'message':
      return ev.text.slice(0, 300);
    case 'command':
      return `${ev.command.slice(0, 200)} → ${ev.exitCode ?? '?'}`;
    case 'file_change':
      return `${ev.kind} ${ev.path}`;
    case 'usage':
      return `in=${ev.inputTokens ?? '?'} out=${ev.outputTokens ?? '?'}`;
    case 'error':
      return `${ev.fatal ? 'FATAL ' : ''}${ev.message.slice(0, 300)}`;
    case 'limits':
      return formatWindows(ev.windows);
  }
}

/** Geçiş başka bir süreç (ör. job_cancel) tarafından önce yapıldıysa sessizce yok sayar. */
function tryTransition(fn: () => Job): Job | null {
  try {
    return fn();
  } catch (e) {
    if (e instanceof StoreError && e.code === 'INVALID_STATE') return null;
    throw e;
  }
}

/** Görevin tüm işleri bittiyse görevi incelemeye alır. */
function settleTask(store: Store, taskId: string): void {
  const task = store.getTask(taskId);
  if (!task || task.state !== 'in_progress') return;
  if (store.listJobs({ taskId, states: ACTIVE_JOB_STATES }).length === 0) {
    store.updateTask(taskId, { state: 'in_review' });
  }
}

/**
 * Bir işi baştan sona yürütür: prompt → adaptör → olaylar → doğrulama → son durum.
 * Ayrık runner sürecinde veya testlerde süreç içinde çağrılır.
 */
export async function runJob(
  store: Store,
  jobId: string,
  adapters: AdapterRegistry,
  opts: RunJobOptions = {},
): Promise<Job> {
  const job = store.mustGetJob(jobId);
  const task = store.mustGetTask(job.taskId);
  const artifactsDir = store.paths.jobDir(job.id);
  mkdirSync(artifactsDir, { recursive: true });
  const eventsFile = join(artifactsDir, 'events.jsonl');

  // İnceleme geçmişi (#136): başlamış her inceleme işinin sonucu zincirli denetim kaydına yazılır.
  let rateLimitedEnd = false;
  const ledger = () => {
    try {
      const j = store.mustGetJob(job.id);
      if (j.role === 'review' && j.reviewScope)
        recordReviewOutcome(store.paths.auditDir, store.paths.projectId, {
          ...reviewOutcomeOf(j),
          ...(rateLimitedEnd ? { rate_limited: true } : {}),
        });
    } catch (e) {
      store.appendEvent(job.id, 'error', `review_ledger: ${(e as Error).message}`);
    }
  };
  // `source`: Anafor'un kendi bildiği kesinti kaynağı (#110, #122; ölçüm). İleti metnine bağlı değildir.
  const fail = (
    error: string,
    to: 'failed' | 'timed_out' | 'cancelled' = 'failed',
    source?: 'sandbox' | 'authorization' | 'environment' | 'adapter',
  ) => {
    store.appendEvent(job.id, 'error', error);
    if (source) store.appendEvent(job.id, 'failure_source', source);
    tryTransition(() => store.transitionJob(job.id, to, { error, endedAt: nowIso() }));
    ledger();
    settleTask(store, job.taskId);
    const done = store.mustGetJob(job.id);
    recordJobObservation(store.paths.root, done); // #110 A0, yalnız kayıt
    return done;
  };

  if (job.state !== 'starting' && !tryTransition(() => store.transitionJob(job.id, 'starting'))) {
    return store.mustGetJob(job.id); // iptal edilmiş veya zaten başlatılmış
  }

  const adapter = adapters.get(job.worker);
  if (!adapter) return fail(`Bilinmeyen işçi: ${job.worker}`, 'failed', 'adapter');
  // Ölçüm boyutları (#110, #122): çalışma yapılandırması. Kayıt hatası işi etkilemez.
  try {
    const caps = adapter.capabilities();
    const rc = {
      sandbox: caps.sandbox,
      structured: caps.structuredOutput,
      ...(verifyEligible(loadConfig(store.paths.root), job, caps) ? { verify: 'on' } : {}),
      ...(adapter.runtimeConfig?.({ model: job.model, env: opts.env ?? process.env }) ?? {}),
    };
    store.appendEvent(
      job.id,
      'runtime_config',
      Object.entries(rc)
        .map(([k, v]) => `${k}=${v}`)
        .join(' '),
    );
  } catch {
    // yalnız ölçüm
  }

  // Korunan durum (#110): işten ÖNCE de denetlenir. Temel kayıtla uyuşmayan (ör. önceki bir işten
  // sonra arka planda değiştirilmiş) yetki ve ayar dosyalarıyla iş başlatılmaz.
  const protectedBase = ensureBaseline(store.paths.root);
  if (!protectedBase) return fail(m().service.protectedNoBaseline, 'failed', 'authorization');
  const preDiff = diffProtected(protectedBase, snapshot(store.paths.root));
  if (!diffEmpty(preDiff))
    return fail(m().service.protectedMismatch(describeDiff(preDiff)), 'failed', 'authorization');

  // Yeni worktree'de bağımlılık kurulumu (config: worktree_setup).
  const config = loadConfig(store.paths.root);
  // OS sandbox zorunluluğu (#110): yazma işleri sandbox'sız işçiye verilmez.
  if (
    config.security.require_os_sandbox &&
    (job.role === 'implementation' || job.role === 'test') &&
    adapter.capabilities().sandbox !== 'native'
  )
    return fail(m().service.osSandboxRequired(job.worker), 'failed', 'sandbox');
  const setup = config.worktree_setup;
  const failoverContinuation =
    job.parentJobId !== null && store.getJob(job.parentJobId)?.state === 'failed_over';
  const freshWorktree =
    job.workspaceMode === 'worktree' &&
    !job.isCorrection &&
    !job.sessionRef &&
    !failoverContinuation;
  // Bağımlılık önbelleği (config: worktree_cache): uygulanırsa worktree_setup atlanır.
  let cached = false;
  if (config.worktree_cache && freshWorktree) {
    const c = await applyDepCache(store.paths.root, job.workdir, config.worktree_cache);
    cached = c.applied;
    store.appendEvent(
      job.id,
      'cache',
      c.applied
        ? `${config.worktree_cache.paths.join(', ')}: ${c.files} dosya hardlink, ${c.ms} ms`
        : `önbellek kullanılmadı: ${c.reason}`,
    );
  }
  if (setup && freshWorktree && !cached) {
    store.appendEvent(job.id, 'setup', setup);
    const r = spawnSync(setup, {
      cwd: job.workdir,
      shell: true,
      encoding: 'utf8',
      timeout: 15 * 60_000,
      windowsHide: true,
    });
    writeFileSync(
      join(artifactsDir, 'setup.log'),
      `${r.stdout ?? ''}
${r.stderr ?? ''}`,
    );
    if (r.status !== 0)
      return fail(`worktree_setup başarısız (${r.status}): ${setup}`, 'failed', 'environment');
  }

  // Yerel şema zorlaması olmayan işçilere şema prompt'ta verilir; çıktı extractJson ile ayıklanır.
  const prompted = adapter.capabilities().structuredOutput === 'prompted';
  // Lat.md hafızası: yalnızca yeni oturumlarda (düzeltme/devam oturumunda bağlam zaten var).
  const memory =
    config.memory_context && !job.isCorrection && !job.sessionRef
      ? memoryContext(store.paths.root, `${task.title} ${task.objective} ${job.instructions}`)
      : null;
  if (memory) {
    store.appendEvent(job.id, 'memory', `${memory.method}: ${memory.sections} bölüm`);
    try {
      recordMemoryMetric(join(store.paths.anaforDir, 'memory'), store.paths.projectId, {
        task_id: task.id,
        query_label: `job/${job.id}`,
        method: memory.method === 'lat-cli' ? 'lat-cli' : 'manual',
        index_status: 'unknown',
        query_count: 1,
        sections_retrieved: memory.sections,
        content_characters: memory.text.length,
        outcome: memory.method === 'lat-cli' ? 'completed' : 'manual-fallback',
      });
    } catch {
      // ölçüm işi durdurmaz
    }
  }
  const resumed = !!(job.sessionRef && adapter.resume);
  let environment: { working: string[]; unavailable: string[]; note: string } | undefined;
  if (config.env_probe !== false && job.worker === 'codex' && process.platform === 'win32') {
    try {
      const probeAdapter = adapter as typeof adapter & {
        probeEnvironment?: (
          cwd: string,
          tools: string[],
          cacheDir: string,
        ) => Promise<{ tools: Record<string, { ok: boolean; preferred?: string }> } | null>;
      };
      const command = config.test_command ?? detectTestCommand(job.workdir);
      const names = [
        'node',
        'git',
        'npm',
        'npx',
        'bun',
        'lat',
        'python',
        'cargo',
        ...(command ? [command.split(/\s+/)[0]!] : []),
      ];
      const result = await probeAdapter.probeEnvironment?.(
        job.workdir,
        names,
        store.paths.anaforDir,
      );
      if (result) {
        const working = Object.entries(result.tools)
          .filter(([, v]) => v.ok)
          .map(([n, v]) => v.preferred ?? n);
        const unavailable = Object.entries(result.tools)
          .filter(([, v]) => !v.ok)
          .map(([n]) => n);
        environment = {
          working,
          unavailable,
          note: 'Testleri Anafor iş sonrasında sandbox dışında çalıştıracak; çalışmayan araç için alternatif arama.',
        };
      }
    } catch {
      /* optional discovery must not fail a job */
    }
  }
  // İşe özgü ağ izni (#105): istenmiş ve BU işçide, BU çalışma alanında uygulanabiliyorsa açık.
  // Devir, düzeltme ve otomatik devam işleri girdiyi devralır; karar her iş için ayrı kaydedilir.
  const networkRequested = job.inputs.network === true;
  const networkApplied =
    networkRequested &&
    adapter.capabilities().network === 'per-job' &&
    job.workspaceMode !== 'readonly';
  if (networkRequested)
    store.appendEvent(job.id, 'network', networkApplied ? 'enabled' : 'requested-not-applied');
  // Güvenilir MCP kaydı (#110 A1): yalnız kullanıcı kapsamlı, her işte yeniden doğrulanan kayıtlar;
  // onay listelenen araçlara ve rollere. Değişen kayıt geçersiz sayılır ve kaydedilir.
  let mcpGrants: McpGrant[] = [];
  if (adapter.capabilities().mcpTrust && config.workers[job.worker]?.mcp_trust !== false) {
    const t = trustedGrants(store.paths.root, job.role, opts.env ?? process.env);
    mcpGrants = t.grants;
    if (t.grants.length)
      store.appendEvent(
        job.id,
        'mcp_trust',
        t.grants.map((g) => `${g.name}: ${g.tools.join(', ')}`).join(' | '),
      );
    for (const r of t.rejected)
      store.appendEvent(job.id, 'mcp_trust_rejected', `${r.name}: ${r.reason}`);
  }
  // K4 (#110 A1): salt okunur inceleme ve analiz işine doğrulama komutları (yerel anahtarla). Testler
  // incelenen işçinin yazdığı kodu çalıştırır: yalnız OS sandbox'ı altında çalışan işçilere verilir.
  const verifyCommands = verifyEligible(config, job, adapter.capabilities())
    ? verificationCommands(job.workdir, config.test_command)
    : [];
  if (verifyCommands.length)
    store.appendEvent(job.id, 'verify_commands', verifyCommands.join(' | '));
  // Test çerçeveleri snapshot ya da önbellek yazabilir: iş öncesi durum, sonda karşılaştırılır.
  const verifyBefore = verifyCommands.length ? gitStatusLines(job.workdir) : null;
  // Yeniden denetlenecek önceki inceleme bulguları (#136 M2).
  const priorFindings =
    job.role === 'review'
      ? (job.inputs.priorJobIds ?? []).flatMap(
          (id) => store.getJob(id)?.result?.review.findings ?? [],
        )
      : [];
  // İncelenen ağaç (#136 F1/F2): gönderimde değil iş başlarken okunur, iş bitince yeniden denetlenir.
  let reviewContext = job.inputs.reviewContext;
  let reviewScope: ReviewScope | null = null;
  if (job.role === 'review' && isGitRepo(job.workdir)) {
    const target = job.inputs.targetJobId ? store.getJob(job.inputs.targetJobId) : null;
    reviewScope = captureReviewScope(job.workdir, job.inputs.reviewBase, target?.baseSha ?? null);
    store.patchJob(job.id, { reviewScope });
    // Başlangıç kaydı (#136 M3): süreç bitiş kaydından önce ölse de inceleme geçmişte kalır.
    try {
      recordReviewStarted(
        store.paths.auditDir,
        store.paths.projectId,
        reviewOutcomeOf(store.mustGetJob(job.id)),
      );
    } catch (e) {
      return fail(`review_ledger: ${(e as Error).message}`, 'failed', 'environment');
    }
    store.appendEvent(
      job.id,
      'review_scope',
      `head=${reviewScope.head ?? '?'} base=${reviewScope.base ?? '?'} clean=${reviewScope.clean}`,
    );
    if (job.inputs.reviewBase) {
      const range = `${reviewScope.base?.slice(0, 12) ?? '?'}...${reviewScope.head?.slice(0, 12) ?? '?'}`;
      const stat = scopeDiffStat(job.workdir, reviewScope) || '(fark yok)';
      const prior = reviewContext ? `\n\n${reviewContext.diffSummary}` : '';
      reviewContext = {
        ...(reviewContext ?? {}),
        diffSummary: `İnceleme aralığı ${range} (${job.inputs.reviewBase}); bu aralıktaki tüm değişiklikleri incele (git diff ${range}):\n${stat}${prior}`,
      };
    }
  }
  const prompt = compilePrompt(task, job, {
    ...(verifyCommands.length ? { verifyCommands } : {}),
    ...(networkApplied ? { network: true } : {}),
    ...(resumed ? { resumed } : {}),
    ...(memory ? { memory } : {}),
    ...(job.inputs.findings ? { findings: job.inputs.findings } : {}),
    ...(prompted ? { schemaText: readFileSync(WORKER_RESULT_SCHEMA_PATH, 'utf8') } : {}),
    ...(environment ? { environment } : {}),
    ...(reviewContext ? { reviewContext } : {}),
    ...(priorFindings.length ? { priorFindings } : {}),
  });
  writeFileSync(join(artifactsDir, 'prompt.md'), prompt);

  const spec = {
    jobId: job.id,
    taskId: job.taskId,
    role: job.role,
    model: job.model ?? undefined,
    prompt,
    outputSchemaPath: WORKER_RESULT_SCHEMA_PATH,
    workdir: job.workdir,
    sandbox:
      job.workspaceMode === 'readonly' ? ('read-only' as const) : ('workspace-write' as const),
    network: networkApplied,
    mcpGrants: mcpGrants.length ? mcpGrants : undefined,
    verifyCommands: verifyCommands.length ? verifyCommands : undefined,
    timeoutMs: job.timeoutS * 1000,
    resumeSessionRef: job.sessionRef ?? undefined,
    effort: resolveEffort(config.token_profile, job.role, config.workers[job.worker]?.effort),
  };
  // ANAFOR_WORKER: işçi süreci (ör. cirak) yönetici hook'larına takılmasın.
  // ANAFOR_GUARD_ROOT: işçi korumasının proje kökü başlatmada sabitlenir; işçinin yazabildiği
  // dizinlerden (worktree) kök veya ayar okunmaz (#114 incelemesi).
  const ctx = {
    artifactsDir,
    env: {
      ...(opts.env ?? process.env),
      ANAFOR_WORKER: '1',
      ANAFOR_GUARD_ROOT: store.paths.root,
    },
  };

  // Kapasite ölçümü (F20): işten önceki limit gözlemi.
  const account = limitAccount(job.worker);
  const limitsBefore = currentLimits(account, opts.env);
  const startedMs = Date.now();

  // Korunan durum (#110): işten önceki durum ve temel kayıt.
  const protectedPre = { base: protectedBase, snap: snapshot(store.paths.root) };

  let handle: RunHandle;
  try {
    handle =
      job.sessionRef && adapter.resume ? adapter.resume(spec, ctx) : adapter.start(spec, ctx);
  } catch (e) {
    return fail(`Başlatma hatası: ${(e as Error).message}`, 'failed', 'environment');
  }
  // Eklenti paketi kapısı (#109): işçide kapatılan izinli paketler bildirilir.
  const disabledBundles = (adapter as { lastDisabledBundles?: string[] }).lastDisabledBundles;
  if (disabledBundles?.length)
    store.appendEvent(job.id, 'warning', m().gate.bundleDisabled(disabledBundles.join(', ')));

  if (
    !tryTransition(() =>
      store.transitionJob(job.id, 'running', { pid: handle.pid ?? null, startedAt: nowIso() }),
    )
  ) {
    await handle.cancel('cancel');
    return store.mustGetJob(job.id);
  }

  const timer = setTimeout(() => void handle.cancel('timeout'), spec.timeoutMs);
  let usage = null as TokenUsage | null;
  let lastError: string | null = null;
  let lastErrorFatal = false;
  let rateResetAt: number | null = null;
  let streamError: unknown = null;
  try {
    for await (const ev of handle.events) {
      appendFileSync(eventsFile, JSON.stringify({ ts: nowIso(), ...ev }) + '\n');
      store.appendEvent(job.id, ev.type, summarize(ev));
      if (ev.type === 'session') store.patchJob(job.id, { sessionRef: ev.sessionRef });
      if (ev.type === 'error') {
        lastError = ev.message;
        lastErrorFatal ||= ev.fatal;
      }
      if (ev.type === 'limits') {
        const resets = ev.windows
          .filter((w) => w.used_percent >= config.failover.threshold_percent)
          .map((w) => w.resets_at)
          .filter((v): v is number => v !== null && v * 1000 > Date.now());
        if (resets.length) rateResetAt = Math.max(rateResetAt ?? 0, ...resets);
        recordLimits({
          worker: limitAccount(job.worker),
          source: `${job.worker} akışı`,
          observed_at: nowIso(),
          status: statusFrom(ev.windows),
          windows: ev.windows,
        });
      }
      if (ev.type === 'usage') {
        usage = {
          inputTokens: (usage?.inputTokens ?? 0) + (ev.inputTokens ?? 0),
          cachedInputTokens: (usage?.cachedInputTokens ?? 0) + (ev.cachedInputTokens ?? 0),
          outputTokens: (usage?.outputTokens ?? 0) + (ev.outputTokens ?? 0),
          reasoningOutputTokens:
            (usage?.reasoningOutputTokens ?? 0) + (ev.reasoningOutputTokens ?? 0),
        };
        store.patchJob(job.id, { usage });
      }
    }
  } catch (e) {
    // Olay akışı hatası korunan durum denetimini atlatmaz; denetimden sonra yeniden fırlatılır.
    streamError = e;
  } finally {
    clearTimeout(timer);
  }
  const outcome = streamError ? await handle.done.catch(() => null) : await handle.done;
  if (!streamError) learnCost();
  let verifyWrites: string[] = [];
  if (verifyBefore) {
    const before = new Set(verifyBefore);
    verifyWrites = (gitStatusLines(job.workdir) ?? []).filter((l) => !before.has(l));
    if (verifyWrites.length)
      store.appendEvent(job.id, 'verify_writes', verifyWrites.slice(0, 20).join(' | '));
  }

  // Korunan durum (#110): iş bittikten sonra yetki ve ayar dosyaları temel kayıtla karşılaştırılır.
  // Fark varsa (yönetici o sırada meşru bir yazım yapmadıysa) geri yüklenir ve iş başarısız sayılır.
  let tampered: string | null;
  try {
    tampered = await checkProtectedAfterJob(store.paths.root, protectedPre);
  } catch (e) {
    // Denetim ya da geri yükleme başarısızsa iş başarısız sayılır (fail-closed).
    tampered = `restore failed: ${(e as Error).message}`;
  }
  if (tampered) {
    store.appendEvent(job.id, 'error', `protected_state_tampered: ${tampered}`);
    securityAudit(store.paths.root, {
      event: 'protected_state_tampered',
      job_id: job.id,
      task_id: job.taskId,
      worker: job.worker,
      detail: tampered,
    });
    return fail(m().service.protectedTampered(tampered), 'failed', 'authorization');
  }
  if (streamError || !outcome) {
    // #110 A0: akış hatası da gözlenir (iş durumu çağıran tarafından güncellenir).
    recordJobObservation(store.paths.root, {
      ...store.mustGetJob(job.id),
      state: 'failed',
      error: String((streamError as Error | undefined)?.message ?? streamError),
    });
    throw streamError;
  }

  if (outcome.sessionRef) {
    store.patchJob(job.id, { sessionRef: outcome.sessionRef });
    store.saveSession(job.taskId, job.role, job.worker, outcome.sessionRef, job.id);
  }
  if (outcome.timedOut) return fail(`Zaman aşımı (${job.timeoutS} sn)`, 'timed_out');
  if (outcome.cancelled) return fail('İptal edildi', 'cancelled');
  const rateLimitError = lastError ?? '';
  const rateLimited =
    (outcome.exitCode !== 0 || lastErrorFatal) && isRateLimitError(rateLimitError);
  if (outcome.exitCode !== 0 || rateLimited) {
    const error = rateLimitError;
    if (rateLimited) {
      if (job.inputs.explicitWorker) {
        store.appendEvent(
          job.id,
          'failover',
          m().service.failoverExplicit(job.worker, error.slice(0, 200)),
        );
      } else if (config.failover.enabled) {
        const until = rateResetAt ?? Math.floor(Date.now() / 1000) + 15 * 60;
        recordRateLimitedUntil(job.worker, until, opts.env);
        const chain = [...new Set([...(config.routing[job.role] ?? []), config.default_worker])];
        const after = chain.slice(Math.max(0, chain.indexOf(job.worker) + 1));
        const alternate = (
          await Promise.all(
            after.map(async (id) => {
              const candidate = adapters.get(id);
              if (!candidate || !candidate.capabilities().roles.includes(job.role)) return null;
              const reviewTargetWorker = job.inputs.reviewContext?.targetWorker;
              if (
                job.role === 'review' &&
                (limitAccount(id) === limitAccount(job.worker) ||
                  (reviewTargetWorker !== undefined &&
                    limitAccount(id) === limitAccount(reviewTargetWorker)))
              )
                return null;
              if (rateLimitedUntil(id, opts.env)) return null;
              const limit = currentLimits(limitAccount(id), opts.env);
              const now = Date.now() / 1000;
              if (
                limit?.windows.some(
                  (w) =>
                    (w.used_percent >= 100 ||
                      ((w.name.startsWith('five_hour') || w.name.startsWith('seven_day')) &&
                        w.used_percent >= config.failover.threshold_percent)) &&
                    (w.resets_at === null || w.resets_at > now),
                )
              )
                return null;
              if (
                store.listJobs({ states: ACTIVE_JOB_STATES }).filter((j) => j.worker === id)
                  .length >= candidate.capabilities().maxConcurrency
              )
                return null;
              const detected = await candidate.detect();
              return detected.available && detected.authOk !== false ? id : null;
            }),
          )
        ).find((id): id is string => id !== null);
        if (alternate) {
          let next: Job | null = null;
          store.db.exec('BEGIN IMMEDIATE');
          try {
            if (!store.listJobs({ taskId: job.taskId }).some((j) => j.state === 'failed_over')) {
              next = store.createJob({
                taskId: job.taskId,
                role: job.role,
                worker: alternate,
                model: config.workers[alternate]?.model ?? null,
                workspaceMode: job.workspaceMode,
                workdir: job.workdir,
                branch: job.branch,
                instructions: `${job.instructions}\n\n${m().service.failoverContinuation}`,
                inputs: { ...job.inputs, explicitWorker: false },
                timeoutS: job.timeoutS,
                baseSha: job.baseSha,
                parentJobId: job.id,
              });
              store.transitionJob(job.id, 'failed_over', {
                error: `Rate limit: ${error.slice(0, 300)}`,
                endedAt: nowIso(),
                inputs: { ...job.inputs, failoverJobId: next.id },
              });
              store.appendEvent(
                job.id,
                'failover',
                m().service.failoverTransferred(job.worker, alternate, next.id),
              );
            }
            store.db.exec('COMMIT');
          } catch (e) {
            store.db.exec('ROLLBACK');
            throw e;
          }
          if (next) {
            // Devredilen inceleme geçmişte `failed_over` olarak kapanır (#136 M1, 5. tur).
            ledger();
            settleTask(store, job.taskId);
            // #110 A0: devredilen iş de kesinti olarak gözlenir (kota/oran sınırı).
            recordJobObservation(store.paths.root, store.mustGetJob(job.id));
            await runJob(store, next.id, adapters, opts);
            return store.mustGetJob(job.id);
          }
        }
      }
    }
    rateLimitedEnd = rateLimited;
    return fail(
      `İşçi çıkış kodu ${outcome.exitCode}${lastError ? `: ${lastError}` : ''}`,
      'failed',
      'adapter',
    );
  }

  if (!tryTransition(() => store.transitionJob(job.id, 'validating', { exitCode: 0 }))) {
    return store.mustGetJob(job.id);
  }

  let parsed: unknown;
  try {
    parsed = extractJson(outcome.finalMessage ?? '');
  } catch (e) {
    return invalid(`Son mesaj JSON değil: ${(e as Error).message}`);
  }
  const v = validateWorkerResult(parsed, { taskId: job.taskId, jobId: job.id, role: job.role });
  if (!v.ok) return invalid(v.errors.join('; '));

  writeFileSync(join(artifactsDir, 'result.json'), JSON.stringify(v.value, null, 2));
  let resultWarnings = v.warnings;
  if (verifyWrites.length)
    resultWarnings = [
      ...resultWarnings,
      m().service.verifyWrites(verifyWrites.slice(0, 20).join(', ')),
    ];
  if (config.auto_check && job.role === 'implementation' && job.workspaceMode === 'worktree') {
    const command = config.test_command ?? detectTestCommand(job.workdir);
    const evidenceDir = join(store.paths.root, '.anafor', 'evidence');
    if (command) {
      const checked = await generateTestEvidenceAsync(
        store.paths.root,
        job.workdir,
        evidenceDir,
        `${job.taskId}-${job.id}-auto`,
        command,
        config.auto_check_timeout_s * 1000,
      );
      const autoCheck = {
        command,
        passed: checked.passed,
        exit_code: checked.passed ? 0 : 1,
        summary: checked.summary,
        evidence: checked.path,
        workdir: job.workdir,
        head_sha: git(job.workdir, ['rev-parse', 'HEAD']).stdout.trim() || undefined,
      };
      store.patchJob(job.id, { autoCheck });
      writeFileSync(
        join(evidenceDir, `${job.taskId}-${job.id}-auto-check.json`),
        JSON.stringify(autoCheck, null, 2),
      );
      store.appendEvent(job.id, 'auto_check', `${command} → ${autoCheck.exit_code}`);
    } else {
      resultWarnings = [...v.warnings, 'auto_check: test komutu bulunamadı'];
      store.appendEvent(job.id, 'auto_check', 'Test komutu bulunamadı; otomatik kontrol atlandı');
    }
  }
  if (reviewScope)
    store.patchJob(job.id, { reviewScope: confirmReviewScope(job.workdir, reviewScope) });
  store.transitionJob(job.id, 'needs_review', {
    result: v.value,
    warnings: resultWarnings,
    endedAt: nowIso(),
    autoContinuePending: (() => {
      const task = store.getTask(job.taskId);
      return Boolean(
        config.auto_continue.enabled &&
        job.role === 'implementation' &&
        v.value.agent_role === 'implementation' &&
        v.value.status === 'partial' &&
        v.value.requirements_missing.length > 0 &&
        v.value.blockers.length === 0 &&
        (v.value.review?.critical_count ?? 0) === 0 &&
        !job.inputs.failoverJobId &&
        task &&
        ['open', 'in_progress'].includes(task.state),
      );
    })(),
  });
  ledger();
  settleTask(store, job.taskId);
  const done = store.mustGetJob(job.id);
  recordJobObservation(store.paths.root, done); // #110 A0, yalnız kayıt
  return done;

  /** İş tek başına çalıştıysa (aynı hesapta başka iş yoksa) pencere farkını maliyet olarak kaydet. */
  function learnCost(): void {
    try {
      const others = store
        .listJobs({ states: ACTIVE_JOB_STATES })
        .filter((j) => j.id !== job.id && limitAccount(j.worker) === account);
      if (others.length) return;
      const deltas = jobDeltas(limitsBefore, currentLimits(account, opts.env), startedMs);
      recordJobCost(account, job.role, deltas, opts.env);
      if (Object.keys(deltas).length) {
        store.appendEvent(
          job.id,
          'capacity',
          Object.entries(deltas)
            .map(([w, d]) => `${w} +${d} KP`)
            .join(', '),
        );
      }
    } catch {
      // ölçüm işi durdurmaz
    }
  }

  function invalid(error: string): Job {
    store.appendEvent(job.id, 'error', `invalid_output: ${error}`);
    store.transitionJob(job.id, 'invalid_output', { error, endedAt: nowIso() });
    ledger();
    settleTask(store, job.taskId);
    const done = store.mustGetJob(job.id);
    recordJobObservation(store.paths.root, done); // #110 A0, yalnız kayıt
    return done;
  }
}

/**
 * İşten sonra korunan durumu denetler (#110). Yalnız iş SÜRESİNCE olan ve Anafor'un meşru bir
 * yazıcısından (temel kaydı güncelleyen) gelmeyen değişiklikler kurcalama sayılır; işler arasındaki
 * kullanıcı düzenlemeleri bu denetimin konusu değildir (onları yetki kapısı ve `doctor` bildirir).
 * Kurcalanan yollar işten önceki içeriğe (iş sırasında meşru güncellenenler temel kayda) döner.
 */
export async function checkProtectedAfterJob(
  root: string,
  pre: { snap: ProtectedSnapshot; base: ProtectedSnapshot },
  settleMs = 300,
): Promise<string | null> {
  const tampered = () => {
    const cur = snapshot(root);
    const during = diffProtected(pre.snap, cur);
    if (diffEmpty(during)) return null;
    const baseNow = loadBaseline(root) ?? pre.base;
    // Hedef: işten önceki durum + iş sırasında temel kayda meşru yansıyan güncellemeler.
    const target: ProtectedSnapshot = { ...pre.snap };
    for (const k of new Set([...Object.keys(baseNow), ...Object.keys(pre.base)])) {
      if (baseNow[k]?.sha256 === pre.base[k]?.sha256) continue;
      if (baseNow[k]) target[k] = baseNow[k];
      else delete target[k];
    }
    const diff = diffProtected(target, cur);
    return diffEmpty(diff) ? null : { target, diff };
  };
  if (!tampered()) return null;
  await new Promise((r) => setTimeout(r, settleMs));
  const t = tampered();
  if (!t) return null;
  restoreProtected(root, t.target);
  return describeDiff(t.diff);
}

/** K4 uygunluğu: anahtar açık, salt okunur inceleme ya da analiz, işçi OS sandbox'ı altında. */
export function verifyEligible(
  config: { review: { verify_commands?: boolean } },
  job: { workspaceMode: string; role: string },
  caps: { sandbox: 'native' | 'none' },
): boolean {
  return (
    config.review.verify_commands === true &&
    caps.sandbox === 'native' &&
    job.workspaceMode === 'readonly' &&
    (job.role === 'review' || job.role === 'analysis')
  );
}

/**
 * Çalışma alanının git durum satırları (izlenmeyenler dahil) ve içerik özeti; git yoksa null. Özet,
 * iş öncesinde zaten değişmiş bir dosyaya yeniden yazılmasını da yakalar.
 */
export function gitStatusLines(cwd: string): string[] | null {
  const r = git(cwd, ['status', '--porcelain=v1', '-uall']);
  if (r.code !== 0) return null;
  return r.stdout
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const path = line.slice(3).split(' -> ').pop() ?? '';
      try {
        const digest = createHash('sha256')
          .update(readFileSync(join(cwd, path.replace(/^"|"$/g, ''))))
          .digest('hex')
          .slice(0, 12);
        return `${line} #${digest}`;
      } catch {
        return line; // silinmiş ya da okunamayan
      }
    });
}
