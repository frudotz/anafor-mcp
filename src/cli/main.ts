#!/usr/bin/env node
/** anafor CLI: init | doctor | mcp | version */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultAdapters } from '../adapters/registry.js';
import { migrateFromOrchestrator, migrateWorkerConfigs } from '../governance/migrate.js';
import { ensurePolicy } from '../governance/policy.js';
import { acceptBaseline, describeDiff, verifyProtected } from '../governance/protected-state.js';
import { startServer } from '../server/main.js';
import { Store } from '../store/store.js';
import { ANAFOR_VERSION, SOURCE_NOTICE } from '../version.js';
import { resolveProjectRoot, loadConfig } from '../core/config.js';
import {
  AttributionSettingsError,
  configurePrAttribution,
  isPrAttributionActive,
  readAttributionSettings,
} from '../core/attribution.js';
import { waitForJobs } from '../core/job-wait.js';
import { jobsTable, runChat } from './chat.js';
import { buildGoalPrompt, type RunGoalOptions } from './run.js';
import { runSetup } from './setup-cmd.js';
import { runExt } from './ext-cmd.js';
import { lang, m, parseLang } from '../i18n/index.js';
import { runDoctor } from './doctor-cmd.js';
import { runLoopCommand } from './loop-cmd.js';
import { recoverEnabled, recoverTrigger } from '../loop/recover.js';
import { healthSignals, loopStatusText, statusLine, statuslineWorkers } from './health.js';
import { collectWorkerAuthz } from '../governance/authz-observe.js';
import {
  aggregate,
  collectJobMetrics,
  DIMENSIONS,
  type Dimension,
} from '../metrics/worker-metrics.js';
import { formatMetrics } from './metrics-cmd.js';
import {
  collectPermissionReport,
  formatPermissionReport,
  formatWorkerAuthz,
} from './permissions-cmd.js';
import {
  availableUpdate,
  readUpdateCache,
  refreshInBackground,
  refreshUpdateCache,
  runUpdate,
} from './update.js';
import { formatCapacity, runRecommend } from './capacity-cmd.js';
import { AnaforService } from '../server/service.js';
import { readSetupState } from '../setup/setup.js';
import { configureAnaforIgnore } from './gitignore.js';
import {
  formatWindows,
  anaforHome,
  parseClaudeStatusline,
  readCodexLimits,
  refreshCodexLimits,
  readStoredLimits,
  recordLimits,
  statusFrom,
  type WorkerLimits,
} from '../limits/limits.js';

const [cmd = 'help', ...rest] = process.argv.slice(2);
const root = resolve(rest.find((a) => !a.startsWith('-')) ?? process.cwd());

/** `--ad değer` biçimindeki seçeneği okur. */
function flag(name: string): string | undefined {
  const i = rest.indexOf(`--${name}`);
  return i >= 0 ? rest[i + 1] : undefined;
}

/** Anafor projesinin kökü (cwd'den yukarı); yoksa açıklayıcı hata. */
function projectRoot(): string {
  const explicitRoot = flag('project-root');
  const resolved = resolveProjectRoot(
    explicitRoot ? { ...process.env, ANAFOR_PROJECT_ROOT: resolve(explicitRoot) } : process.env,
  );
  if (!resolved.initialized) {
    console.error(m().cli.notProject);
    process.exit(1);
  }
  return resolved.root;
}

function codexBin(): string {
  const project = resolveProjectRoot();
  return (
    (project.initialized ? loadConfig(project.root).workers.codex?.bin : undefined) ??
    process.env.ANAFOR_CODEX_BIN ??
    'codex'
  );
}

const ROLES = ['implementation', 'review', 'analysis', 'test'] as const;

function serverEntry(): string {
  return fileURLToPath(new URL('../server/main.js', import.meta.url));
}

async function init(root: string): Promise<void> {
  const store = new Store(root);
  ensurePolicy(store.paths.anaforDir, store.paths.projectId);
  store.close();
  if (configureAnaforIgnore(root, rest.includes('--exclude-local')))
    console.log(m().cli.gitignoreUpdated);
  const mcp = join(root, '.mcp.json');
  if (readSetupState()?.plugin_installed) {
    console.log(m().cli.pluginMcp);
  } else if (!existsSync(mcp)) {
    const cfg = {
      mcpServers: {
        anafor: {
          command: process.execPath,
          args: [serverEntry()],
          env: { ANAFOR_PROJECT_ROOT: root },
        },
      },
    };
    writeFileSync(mcp, JSON.stringify(cfg, null, 2) + '\n');
    console.log(m().cli.mcpCreated);
  } else {
    console.log(m().cli.mcpExists);
    console.log(
      JSON.stringify({ anafor: { command: process.execPath, args: [serverEntry()] } }, null, 2),
    );
  }
  console.log(m().cli.ready(join(root, '.anafor')));
  if (
    rest.includes('--yes') ||
    (process.stdin.isTTY &&
      process.stdout.isTTY &&
      (await (async () => {
        const { p } = await import('./ui.js');
        const result = await p.confirm({ message: m().attribution.ask, initialValue: true });
        return !p.isCancel(result) && result;
      })()))
  ) {
    const file = join(root, '.claude', 'settings.json');
    try {
      if (!isPrAttributionActive(readAttributionSettings(file))) {
        const result = configurePrAttribution(
          file,
          true,
          parseLang(process.env.ANAFOR_LANG) ?? lang(),
        );
        if (result === 'Attribution disabled globally' || result === '')
          console.warn(m().attribution.optedOut);
      }
    } catch (error) {
      if (error instanceof AttributionSettingsError) console.warn(m().attribution[error.code]);
      else throw error;
    }
  }
}

switch (cmd) {
  case 'loop':
    process.exitCode = await runLoopCommand(projectRoot(), rest);
    break;
  case 'init':
    await init(root);
    break;
  case 'attribution': {
    const action = rest[0];
    const file = join(projectRoot(), '.claude', 'settings.json');
    if (!['enable', 'disable', 'status'].includes(action ?? '')) {
      console.error(m().attribution.usage);
      process.exitCode = 2;
    } else if (action === 'status') {
      try {
        const value = readAttributionSettings(file).attribution as
          false | { pr?: string } | undefined;
        console.log(
          value === false
            ? m().attribution.optedOut
            : value?.pr === ''
              ? m().attribution.optedOut
              : String(value?.pr ?? m().attribution.defaultPr),
        );
      } catch (error) {
        if (error instanceof AttributionSettingsError) {
          console.error(m().attribution[error.code]);
          process.exitCode = 1;
        } else throw error;
      }
    } else {
      try {
        const before = readAttributionSettings(file);
        const value = before.attribution as false | { pr?: string } | undefined;
        if (value === false || value?.pr === '') {
          console.warn(m().attribution.optedOut);
          break;
        }
        const result = configurePrAttribution(
          file,
          action === 'enable',
          parseLang(process.env.ANAFOR_LANG) ?? lang(),
        );
        if (result === 'Attribution disabled globally') console.warn(m().attribution.optedOut);
        else console.log(action === 'enable' ? m().attribution.enabled : m().attribution.disabled);
      } catch (error) {
        if (error instanceof AttributionSettingsError) {
          console.error(m().attribution[error.code]);
          process.exitCode = 1;
        } else throw error;
      }
    }
    break;
  }
  case 'setup':
    process.exitCode = await runSetup({
      yes: rest.includes('--yes'),
      lang: rest.includes('--lang')
        ? (parseLang(rest[rest.indexOf('--lang') + 1]) ?? undefined)
        : undefined,
      subscriptions: rest.includes('--subscriptions')
        ? (rest[rest.indexOf('--subscriptions') + 1] ?? '').split(',').filter(Boolean)
        : undefined,
      plugin: !rest.includes('--no-plugin'),
      statusline: !rest.includes('--no-statusline'),
      project: !rest.includes('--no-project'),
      init,
    });
    break;
  case 'doctor':
    process.exitCode = await runDoctor(root, rest.includes('--json'));
    break;
  case 'protect': {
    // Korunan durum (#110): yalnız kullanıcının kendi terminalinde (işçi koruması bu komutu engeller).
    const pr = projectRoot();
    if (rest[0] === 'accept') {
      // Kabulden önce fark gösterilir; `--yes` olmadan kabul edilmez.
      const v = verifyProtected(pr);
      if (v.ok) {
        console.log(m().cli.protectOk);
        break;
      }
      console.log(m().cli.protectDiff(v.baseline ? describeDiff(v.diff) : null));
      if (!rest.includes('--yes')) {
        console.log(m().cli.protectConfirm);
        process.exitCode = 1;
        break;
      }
      const files = acceptBaseline(pr, 'user accept (anafor protect accept)');
      console.log(m().cli.protectAccepted(Object.keys(files).length));
    } else if (rest[0] && rest[0] !== 'status') {
      console.error(m().cli.protectUsage);
      process.exitCode = 2;
    } else {
      const v = verifyProtected(pr);
      if (rest.includes('--json')) console.log(JSON.stringify(v, null, 2));
      else
        console.log(
          v.ok ? m().cli.protectOk : m().cli.protectDiff(v.baseline ? describeDiff(v.diff) : null),
        );
      process.exitCode = v.ok ? 0 : 1;
    }
    break;
  }
  case 'metrics': {
    // Sağlayıcılar arası metrikler (#110, #122): kohort ayrı (historical | current | all).
    const cohort = (flag('cohort') ?? 'all') as 'historical' | 'current' | 'all';
    if (!['historical', 'current', 'all'].includes(cohort)) {
      console.error(m().metrics.badCohort);
      process.exitCode = 2;
      break;
    }
    const by = flag('by') as Dimension | undefined;
    if (by !== undefined && !DIMENSIONS.includes(by)) {
      console.error(m().metrics.badBy);
      process.exitCode = 2;
      break;
    }
    const store = new Store(projectRoot());
    try {
      const rows = aggregate(collectJobMetrics(store), cohort, by);
      if (rest.includes('--json')) console.log(JSON.stringify(rows, null, 2));
      else formatMetrics(rows).forEach((line) => console.log(line));
    } finally {
      store.close();
    }
    break;
  }
  case 'permissions': {
    if (rest.includes('--workers')) {
      // #110 A0: işçi retleri (sağlayıcı reddi sınıfları), davranış değişmez.
      const store = new Store(projectRoot());
      try {
        const days = Number(flag('days') ?? 0);
        if (!Number.isFinite(days) || days < 0) {
          console.error(m().permissions.badDays);
          process.exitCode = 2;
          break;
        }
        const rows = collectWorkerAuthz(store, days);
        if (rest.includes('--json')) console.log(JSON.stringify(rows, null, 2));
        else formatWorkerAuthz(rows).forEach((line) => console.log(line));
      } finally {
        store.close();
      }
      break;
    }
    const report = collectPermissionReport(projectRoot(), Number(flag('days') ?? 7));
    if (rest.includes('--json')) console.log(JSON.stringify(report, null, 2));
    else formatPermissionReport(report).forEach((line) => console.log(line));
    break;
  }
  case 'update':
    try {
      process.exitCode = await runUpdate((l) => console.log(l), rest.includes('--check'));
    } catch (e) {
      console.error(m().update.failed((e as Error).message));
      process.exitCode = 1;
    }
    break;
  case 'update-check':
    // statusline'ın arka planda başlattığı denetim (çıktı yok)
    await refreshUpdateCache();
    break;
  case 'mcp':
    await startServer(process.env.ANAFOR_PROJECT_ROOT ?? (rest[0] ? root : undefined));
    break;
  case 'migrate': {
    const store = new Store(root);
    try {
      ensurePolicy(store.paths.anaforDir, store.paths.projectId);
      const workerConfigs = migrateWorkerConfigs(root);
      console.log(
        JSON.stringify(
          { ...migrateFromOrchestrator(store), worker_configs: workerConfigs },
          null,
          2,
        ),
      );
    } catch (e) {
      console.error(m().cli.migrateFailed((e as Error).message));
      process.exitCode = 1;
    } finally {
      store.close();
    }
    break;
  }
  case 'chat': {
    const once = flag('once');
    const model = flag('model');
    const permissionMode = flag('permission-mode');
    process.exitCode = await runChat({
      ...(permissionMode ? { permissionMode } : {}),
      root: projectRoot(),
      ...(rest.includes('--new') ? { newSession: true } : {}),
      ...(once ? { once } : {}),
      ...(model ? { model } : {}),
    });
    break;
  }
  case 'run': {
    const goal = rest.find(
      (a) => !a.startsWith('-') && a !== flag('worker') && a !== flag('review'),
    );
    if (!goal) {
      console.error(m().cli.runUsage);
      process.exit(2);
    }
    const model = flag('model');
    const cfg = loadConfig(projectRoot());
    process.exitCode = await runChat({
      root: projectRoot(),
      newSession: true,
      lean: cfg.brain.lean,
      model: model ?? cfg.brain.model,
      effort: cfg.brain.effort,
      merge: rest.includes('--merge'),
      once: buildGoalPrompt({
        goal,
        accept: rest.includes('--accept'),
        merge: rest.includes('--merge'),
        worker: flag('worker'),
        reviewLevel: flag('review') as RunGoalOptions['reviewLevel'],
      }),
    });
    break;
  }
  case 'jobs': {
    const store = new Store(projectRoot());
    try {
      jobsTable(store, rest.includes('--all')).forEach((l) => console.log(l));
    } finally {
      store.close();
    }
    break;
  }
  case 'job': {
    if (rest[0] !== 'wait') {
      console.error(m().cli.jobWaitUsage);
      process.exitCode = 1;
      break;
    }
    const optionValue = (name: string) => {
      const i = rest.indexOf(`--${name}`);
      return i < 0 ? undefined : rest[i + 1];
    };
    const modeValue = optionValue('mode') ?? 'all';
    const timeoutRaw = optionValue('timeout');
    const silenceRaw = optionValue('silence');
    const ids = rest
      .slice(1)
      .filter((a, i, arr) => !a.startsWith('--') && (i === 0 || !arr[i - 1]!.startsWith('--')));
    const timeoutS = timeoutRaw === undefined ? undefined : Number(timeoutRaw);
    const silenceS = silenceRaw === undefined ? 300 : Number(silenceRaw);
    if (
      !ids.length ||
      !['any', 'all'].includes(modeValue) ||
      (timeoutS !== undefined && (!Number.isFinite(timeoutS) || timeoutS < 0)) ||
      !Number.isFinite(silenceS) ||
      silenceS < 0
    ) {
      console.error(m().cli.jobWaitUsage);
      process.exitCode = 1;
      break;
    }
    const store = new Store(projectRoot());
    try {
      const result = await waitForJobs(store, ids, {
        mode: modeValue as 'any' | 'all',
        ...(timeoutS === undefined ? {} : { timeoutS }),
        silenceS,
        onSilence: (job) => console.warn(m().cli.jobWaitSilence(job.id)),
      });
      const now = Date.now();
      for (const job of result.finished) {
        const duration = job.startedAt
          ? Math.max(
              0,
              Math.round(
                ((job.endedAt ? Date.parse(job.endedAt) : now) - Date.parse(job.startedAt)) / 1000,
              ),
            )
          : 0;
        console.log(
          m().cli.jobWaitSummary(
            job.id,
            job.worker,
            job.state,
            duration,
            job.result?.summary?.replace(/\s+/g, ' ').slice(0, 160) ?? '',
          ),
        );
      }
      if (result.timedOut) {
        console.error(m().cli.jobWaitTimeout(result.pending.map((j) => j.id).join(', ')));
        process.exitCode = 2;
      }
    } catch (e) {
      const missing = ids.find((id) => {
        try {
          store.mustGetJob(id);
          return false;
        } catch {
          return true;
        }
      });
      console.error(missing ? m().cli.jobWaitUnknown(missing) : (e as Error).message);
      process.exitCode = 1;
    } finally {
      store.close();
    }
    break;
  }
  case 'watch': {
    // Canlı iş akışı: Ctrl+C ile çıkılır.
    const store = new Store(projectRoot());
    const seen = new Map<string, number>();
    console.log(m().cli.watching);
    for (;;) {
      for (const j of store.listJobs()) {
        const evs = store.listEvents(j.id, seen.get(j.id) ?? 0, 50);
        for (const e of evs) {
          console.log(
            `${e.ts.slice(11, 19)} ${j.id} ${j.worker.padEnd(11)} ${e.type.padEnd(11)} ${e.summary.replace(/\s+/g, ' ').slice(0, 120)}`,
          );
          seen.set(j.id, e.seq);
        }
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  case 'roles': {
    const r = projectRoot();
    const file = join(r, 'anafor.config.json');
    if (rest[0] === 'set') {
      const role = rest[1] as (typeof ROLES)[number];
      const workers = (rest[2] ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      if (!ROLES.includes(role) || !workers.length) {
        console.error(m().cli.rolesUsage(ROLES.join('|')));
        process.exit(2);
      }
      const known = [...defaultAdapters(loadConfig(r)).keys()];
      const unknown = workers.filter((w) => !known.includes(w));
      if (unknown.length)
        console.warn(m().cli.unknownWorkers(unknown.join(', '), known.join(', ')));
      const cfg = existsSync(file)
        ? (JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>)
        : {};
      cfg.routing = { ...((cfg.routing as object | undefined) ?? {}), [role]: workers };
      writeFileSync(file, JSON.stringify(cfg, null, 2) + '\n');
      acceptBaseline(r, 'roles set', ['anafor.config.json']);
      console.log(`${role} → ${workers.join(' → ')} (anafor.config.json)`);
      break;
    }
    const cfg = loadConfig(r);
    console.log(m().cli.brainRow);
    for (const role of ROLES)
      console.log(`${role.padEnd(11)} ${(cfg.routing[role] ?? [cfg.default_worker]).join(' → ')}`);
    console.log(m().cli.balancer(cfg.balancer.strategy));
    console.log(m().cli.workers([...defaultAdapters(cfg).keys()].join(', ')));
    console.log(m().cli.rolesHint);
    break;
  }
  case 'limits': {
    const stored = readStoredLimits();
    const rows: WorkerLimits[] = [];
    let codex = stored.codex ?? null;
    if (rest.includes('--refresh')) {
      codex = await refreshCodexLimits(process.env, codexBin());
    }
    if (codex) rows.push(codex);
    for (const [k, v] of Object.entries(stored)) if (k !== 'codex' || !codex) rows.push(v);
    if (!rows.length) console.log(m().cli.noLimits);
    for (const r of rows) {
      const age = Math.round((Date.now() - Date.parse(r.observed_at)) / 60_000);
      console.log(
        `${r.worker.padEnd(12)} ${r.status.padEnd(8)} ${formatWindows(r.windows)}  ${m().cli.ago(age, r.source)}`,
      );
    }
    break;
  }
  case 'limits-refresh': {
    await refreshCodexLimits(process.env, codexBin());
    break;
  }
  case 'capacity': {
    const r = projectRoot();
    if (rest[0] === 'recommend') {
      const ids = (rest[1] && !rest[1].startsWith('-') ? rest[1] : '')
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean);
      runRecommend(r, ids, rest.includes('--apply')).forEach((l) => console.log(l));
      break;
    }
    const cfg = loadConfig(r);
    const store = new Store(r);
    try {
      const svc = new AnaforService(
        store,
        defaultAdapters(cfg),
        undefined,
        cfg.default_worker,
        cfg.routing,
        cfg.routing_mode,
        cfg.max_parallel_jobs,
      );
      const rep = svc.capacityStatus();
      if (rest.includes('--json')) console.log(JSON.stringify(rep, null, 2));
      else formatCapacity(rep).forEach((l) => console.log(l));
    } finally {
      store.close();
    }
    break;
  }
  case 'ext': {
    const res = runExt(projectRoot(), rest);
    res.lines.forEach((l) => console.log(l));
    process.exitCode = res.code;
    break;
  }
  case 'statusline': {
    // Claude Code statusLine komutu: limitleri kaydeder; sürüm, güncelleme ve sağlık önerisi yazar.
    const chunks: Buffer[] = [];
    for await (const ch of process.stdin) chunks.push(ch as Buffer);
    let input: Record<string, unknown> = {};
    try {
      input = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>;
    } catch {
      // geçersiz girdi: yalnızca sürüm yazılır
    }
    let windows: ReturnType<typeof parseClaudeStatusline> = [];
    try {
      windows = parseClaudeStatusline(input);
      if (windows.length)
        recordLimits({
          worker: 'claude',
          source: 'claude statusline',
          observed_at: new Date().toISOString(),
          status: statusFrom(windows),
          windows,
        });
    } catch {
      // limit kaydı statusline'ı durdurmaz
    }
    let signals: ReturnType<typeof healthSignals> = [];
    try {
      const workspace = input.workspace as { current_dir?: string } | undefined;
      if (process.env.ANAFOR_DISABLE_BACKGROUND !== '1') {
        refreshInBackground();
        const loopProject = resolveProjectRoot(
          process.env,
          workspace?.current_dir ?? (input.cwd as string | undefined) ?? process.cwd(),
        );
        if (
          loopProject.initialized &&
          loadConfig(loopProject.root).loop.recover_on_crash &&
          recoverEnabled(loopProject.root)
        )
          recoverTrigger(loopProject.root);
        const lastCodex = readStoredLimits().codex;
        const refreshMarker = join(anaforHome(), 'codex-limits-refresh');
        let lastAttempt = 0;
        try {
          lastAttempt = Number(readFileSync(refreshMarker, 'utf8')) || 0;
        } catch {
          /* first refresh */
        }
        if (
          (!lastCodex || Date.now() - Date.parse(lastCodex.observed_at) > 5 * 60_000) &&
          Date.now() - lastAttempt > 5 * 60_000
        ) {
          writeFileSync(refreshMarker, String(Date.now()));
          const child = spawn(
            process.execPath,
            [fileURLToPath(import.meta.url), 'limits-refresh'],
            {
              detached: true,
              stdio: 'ignore',
              windowsHide: true,
            },
          );
          child.unref();
        }
      }
      signals = healthSignals(workspace?.current_dir ?? (input.cwd as string | undefined));
    } catch {
      // sağlık sinyali statusline'ı durdurmaz
    }
    process.stdout.write(
      statusLine({
        version: ANAFOR_VERSION,
        model: (input.model as { display_name?: string } | undefined)?.display_name,
        windows,
        update: availableUpdate(readUpdateCache()),
        signals,
        loop: loopStatusText(
          (input.workspace as { current_dir?: string } | undefined)?.current_dir ??
            (input.cwd as string | undefined),
        ),
        workers: (() => {
          const configured = statuslineWorkers(
            (input.workspace as { current_dir?: string } | undefined)?.current_dir ??
              (input.cwd as string | undefined),
          );
          const stored = readStoredLimits();
          return configured.flatMap((worker) => (stored[worker] ? [stored[worker]!] : []));
        })(),
      }),
    );
    break;
  }
  case 'hook':
    await hook(rest[0] ?? '');
    break;
  case '--version':
    console.log(ANAFOR_VERSION);
    break;
  case 'version':
    // AGPL-3.0 §7(b) atıf (NOTICE): kaynak ve lisans her sürümde görünür kalmalı.
    console.log(`${ANAFOR_VERSION}
${SOURCE_NOTICE}`);
    break;
  default:
    console.log(m().help(ANAFOR_VERSION));
}

/** Claude Code hook'ları (eski komut satırı; yeni kurulumlar `dist/cli/hook.js` kullanır). */
async function hook(event: string): Promise<void> {
  await (await import('../hooks/entry.js')).runHookProcess(event);
}
