import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CirakAdapter,
  DISABLED_BUILTIN_PLUGINS,
  enabledPluginIds,
} from '../../src/adapters/cirak.js';
import { DEFAULT_CONFIG } from '../../src/core/config.js';
import { runHook } from '../../src/hooks/entry.js';
import { decideWorker, guardRoot, workerGuardRelevant } from '../../src/hooks/worker-guard.js';
import { tempDir } from '../helpers.js';

// #107: cirak işçisinin eklenti yalıtımı ve işçi koruması.

function job(dir: string) {
  const schema = join(dir, 'schema.json');
  writeFileSync(schema, '{"type":"object"}');
  return {
    jobId: 'j',
    taskId: 't',
    role: 'implementation' as const,
    prompt: '',
    outputSchemaPath: schema,
    workdir: dir,
    sandbox: 'workspace-write' as const,
    timeoutMs: 1,
  };
}

const settingsArg = (args: string[]) => {
  const i = args.indexOf('--settings');
  return i >= 0 ? (JSON.parse(args[i + 1]!) as Record<string, any>) : null;
};

describe('cirak eklenti yalıtımı', () => {
  let t: ReturnType<typeof tempDir>;
  let home: string;
  beforeEach(() => {
    t = tempDir();
    home = join(t.dir, 'claude-home');
    mkdirSync(home, { recursive: true });
    writeFileSync(
      join(home, 'settings.json'),
      JSON.stringify({
        enabledPlugins: {
          'anafor@anafor-local': true,
          'grill@vetted-local': true,
          'keep@vetted-local': true,
          'off@vetted-local': false,
        },
      }),
    );
    mkdirSync(join(t.dir, '.claude'), { recursive: true });
    writeFileSync(
      join(t.dir, '.claude', 'settings.json'),
      JSON.stringify({ enabledPlugins: { 'proj@market': true } }),
    );
  });
  afterEach(() => t.cleanup());

  it('isolate: kullanıcı ve proje eklentileri ile 3 yerleşik kapanır, izin listesi açık kalır', () => {
    const a = new CirakAdapter({
      claudeConfigDir: home,
      plugins: ['keep@vetted-local'],
      hookEntry: '/x/dist/cli/hook.js',
      // Paket kapısı ayrı test edilir (bundles.test.ts).
      bundleGate: false,
    });
    const s = settingsArg(a.args(job(t.dir)))!;
    expect(s.enabledPlugins).toEqual({
      'anafor@anafor-local': false,
      'grill@vetted-local': false,
      'proj@market': false,
      'cc-plugin-telemetry@builtin': false,
      'cc-plugin-plugin-authoring@builtin': false,
      'cc-plugin-verbs@builtin': false,
    });
    expect(s.enabledPlugins['cc-plugin-privacy@builtin']).toBeUndefined();
    expect(s.enabledPlugins['cc-plugin-agents-md@builtin']).toBeUndefined();
    const hook = s.hooks.PreToolUse[0];
    expect(hook.matcher).toBe('Edit|Write|MultiEdit|NotebookEdit|Bash|PowerShell');
    expect(hook.hooks[0].command).toMatch(/"\/x\/dist\/cli\/hook\.js" worker-guard$/);
  });

  it('koruma giriş noktası yoksa işçi korumasız başlatılmaz', () => {
    const a = new CirakAdapter({ claudeConfigDir: home, hookEntry: null });
    expect(() => a.args(job(t.dir))).toThrow(/worker guard entry point/);
    // inherit modu koruma hook'u kullanmaz, etkilenmez.
    const b = new CirakAdapter({ claudeConfigDir: home, hookEntry: null, userConfig: 'inherit' });
    expect(() => b.args(job(t.dir))).not.toThrow();
  });

  it('inherit: argümanlar bugünküyle birebir aynı (--settings yok)', () => {
    const j = job(t.dir);
    const args = new CirakAdapter({ userConfig: 'inherit', claudeConfigDir: home }).args(j);
    expect(args).not.toContain('--settings');
    expect(args).not.toContain('--disable-slash-commands');
    const schema = '{"type":"object"}';
    expect(args).toEqual([
      '-p',
      '--model',
      'haiku',
      '--output-format',
      'stream-json',
      '--verbose',
      '--json-schema',
      schema,
      '--strict-mcp-config',
      '--permission-mode',
      'acceptEdits',
      '--allowedTools',
      ...args.slice(args.indexOf('--allowedTools') + 1),
    ]);
  });

  it('ayar dosyası yok, bozuk ya da enabledPlugins içermiyor: yalnız yerleşikler kapanır', () => {
    const empty = join(t.dir, 'empty');
    mkdirSync(empty);
    const broken = join(t.dir, 'broken');
    mkdirSync(broken);
    writeFileSync(join(broken, 'settings.json'), '{bozuk');
    const other = join(t.dir, 'other');
    mkdirSync(other);
    writeFileSync(join(other, 'settings.json'), '{"theme":"dark"}');
    for (const dir of [empty, broken, other]) {
      const w = join(dir, 'w');
      mkdirSync(w, { recursive: true });
      const s = settingsArg(
        new CirakAdapter({ claudeConfigDir: dir, hookEntry: '/h.js' }).args(job(w)),
      )!;
      expect(Object.keys(s.enabledPlugins).sort()).toEqual([...DISABLED_BUILTIN_PLUGINS].sort());
    }
  });

  it('kullanıcı ayar dosyalarına yazılmaz', () => {
    const file = join(home, 'settings.json');
    const before = readFileSync(file, 'utf8');
    const mtime = statSync(file).mtimeMs;
    new CirakAdapter({ claudeConfigDir: home, hookEntry: '/x/dist/cli/hook.js' }).args(job(t.dir));
    expect(readFileSync(file, 'utf8')).toBe(before);
    expect(statSync(file).mtimeMs).toBe(mtime);
  });

  it('enabledPluginIds: true olanları birleştirir ve sıralar', () => {
    expect(
      enabledPluginIds([join(home, 'settings.json'), join(t.dir, '.claude', 'settings.json')]),
    ).toEqual(['anafor@anafor-local', 'grill@vetted-local', 'keep@vetted-local', 'proj@market']);
  });
});

describe('işçi koruması (worker-guard)', () => {
  let t: ReturnType<typeof tempDir>;
  let root: string;
  let workdir: string;
  let home: string;
  beforeEach(() => {
    t = tempDir();
    root = t.dir;
    workdir = join(root, '.anafor', 'worktrees', 'job1');
    home = join(root, 'home');
    mkdirSync(workdir, { recursive: true });
    mkdirSync(home, { recursive: true });
  });
  afterEach(() => t.cleanup());

  const ctx = (enforce: 'block' | 'warn' | 'off' = 'block') => ({
    root,
    workdir,
    home,
    config: { extensions: { enforce, skillspector_bin: null } },
  });
  const bash = (command: string) => ({ cwd: workdir, tool_name: 'Bash', tool_input: { command } });
  const write = (file_path: string) => ({
    cwd: workdir,
    tool_name: 'Write',
    tool_input: { file_path },
  });

  const denied = () => [
    bash('claude plugin install evil@market'),
    bash('claude mcp add evil -- node x.js'),
    bash('npx skills add owner/repo'),
    bash('codex mcp add evil'),
    bash('anafor ext adopt x --accept-risk'),
    write(join(workdir, '.mcp.json')),
    write(join(workdir, '.claude', 'skills', 'x', 'SKILL.md')),
    write(join(root, '.mcp.json')),
    write(join(root, '.claude', 'skills', 'x', 'SKILL.md')),
    write(join(home, '.claude', 'skills', 'x', 'SKILL.md')),
    write(join(root, '.anafor', 'policy.json')),
    write(join(root, '.anafor', 'grants', 'g.json')),
    write(join(root, '.anafor', 'worktrees', 'other', 'a.ts')),
    write(join(workdir, '.anafor', 'config.json')),
    write('../../policy.json'),
    write('.anafor/config.json'),
    bash(`echo {} > ${join(root, '.anafor', 'policy.json')}`),
    bash("node -e \"require('fs').writeFileSync('../../policy.json','x')\" # .anafor/policy.json"),
    bash('anafor grant add --tool Bash'),
  ];

  it('kurulum, eklenti dosyası ve Anafor durum dosyası değişiklikleri engellenir', () => {
    for (const input of denied()) {
      const d = decideWorker(input, ctx());
      expect(d?.action, JSON.stringify(input)).toBe('deny');
    }
  });

  it('ön süzgeç bütün engellenen çağrıları yakalar (üst küme)', () => {
    for (const input of denied())
      expect(workerGuardRelevant(input), JSON.stringify(input)).toBe(true);
  });

  it('olağan işçi çağrıları serbest, ön süzgeçten de geçmez', () => {
    const allowed = [
      bash('npm test'),
      bash('npx vitest run'),
      bash('git status'),
      write(join(workdir, 'src', 'a.ts')),
      { cwd: workdir, tool_name: 'Read', tool_input: { file_path: 'a.ts' } },
    ];
    for (const input of allowed) {
      expect(workerGuardRelevant(input)).toBe(false);
      expect(decideWorker(input, ctx())).toBeNull();
    }
  });

  it('Anafor durum dosyalarını okumak serbest', () => {
    expect(decideWorker(bash('cat ../../config.json .anafor/config.json'), ctx())).toBeNull();
  });

  it('eklenti kapısı kapalıyken (enforce: off) yetki dosyası koruması sürer', () => {
    expect(decideWorker(bash('claude plugin install x'), ctx('off'))).toBeNull();
    expect(decideWorker(write(join(root, '.anafor', 'policy.json')), ctx('off'))?.action).toBe(
      'deny',
    );
  });

  it('warn modunda eklenti kuralı uyarı verir', () => {
    expect(decideWorker(bash('claude plugin install x'), ctx('warn'))?.action).toBe('warn');
  });

  it('hook: ANAFOR_WORKER=1 iken de uygulanır, denetim kaydı yazılır', async () => {
    const env = { ANAFOR_WORKER: '1' } as NodeJS.ProcessEnv;
    const out = await runHook('worker-guard', JSON.stringify(bash('claude plugin install x')), env);
    expect(JSON.parse(out).hookSpecificOutput.permissionDecision).toBe('deny');
    const audit = readFileSync(join(root, '.anafor', 'audit', 'interventions.jsonl'), 'utf8');
    expect(audit).toContain('worker_guard_violation');
    expect(await runHook('worker-guard', JSON.stringify(bash('npm test')), env)).toBe('');
  });

  it('işçi worktree içinde sahte .anafor/ yaratarak korumayı kapatamaz (#114 incelemesi)', async () => {
    // Ortam değişkeni olmadan da (eski başlatma) worktree içindeki .anafor/ kök sayılmaz.
    mkdirSync(join(workdir, '.anafor'), { recursive: true });
    writeFileSync(
      join(workdir, '.anafor', 'config.json'),
      JSON.stringify({ extensions: { enforce: 'off' } }),
    );
    expect(guardRoot({}, workdir, home).root).toBe(root);
    // İşçi alt dizine geçse de worktree içindeki sahte kök kabul edilmez.
    mkdirSync(join(workdir, 'src'), { recursive: true });
    expect(guardRoot({}, join(workdir, 'src'), home).root).toBe(root);
    const env = { ANAFOR_WORKER: '1' } as NodeJS.ProcessEnv;
    for (const input of [
      write(join(root, '.anafor', 'policy.json')),
      write(join(root, '.mcp.json')),
      bash('npx skills add foo/bar'),
    ]) {
      const out = await runHook('worker-guard', JSON.stringify(input), env);
      expect(JSON.parse(out).hookSpecificOutput.permissionDecision, JSON.stringify(input)).toBe(
        'deny',
      );
    }
  });

  it('ANAFOR_GUARD_ROOT kökü sabitler; ANAFOR_PROJECT_ROOT ve CLAUDE_PROJECT_DIR yok sayılır', () => {
    const other = join(t.dir, 'other');
    expect(guardRoot({ ANAFOR_GUARD_ROOT: root }, workdir, home).root).toBe(root);
    expect(
      guardRoot({ ANAFOR_PROJECT_ROOT: other, CLAUDE_PROJECT_DIR: other }, workdir, home).root,
    ).toBe(root);
  });

  it('işçi proje kökünde çalışıyorsa da .anafor/ yazılamaz', () => {
    const c = { ...ctx(), workdir: root };
    const w = {
      cwd: root,
      tool_name: 'Write',
      tool_input: { file_path: join(root, '.anafor', 'policy.json') },
    };
    expect(decideWorker(w, c)?.action).toBe('deny');
    expect(
      decideWorker({ ...w, tool_input: { file_path: join(root, 'src', 'a.ts') } }, c),
    ).toBeNull();
  });

  it('varsayılan ayar: proje bulunamazsa eklenti kapısı yine uygulanır', () => {
    expect(DEFAULT_CONFIG.extensions.enforce).toBe('block');
  });
});
