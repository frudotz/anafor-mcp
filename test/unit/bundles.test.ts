import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CirakAdapter } from '../../src/adapters/cirak.js';
import {
  bundleStatus,
  installedClaudeBundles,
  quickDigest,
  workerBundleIds,
} from '../../src/extensions/bundles.js';
import { adoptBundle } from '../../src/extensions/gate.js';
import { checkExtensions, readRegistry } from '../../src/extensions/registry.js';
import type { ScanResult } from '../../src/extensions/skillspector.js';
import { decideWorker } from '../../src/hooks/worker-guard.js';
import { tempDir } from '../helpers.js';

// #109 (ADR-0023): eklenti paketlerinin SkillSpector kapısı; işçide fail-closed.
const safe: ScanResult = {
  ok: true,
  scanner: 'skillspector',
  score: 5,
  severity: 'LOW',
  recommendation: 'SAFE',
  counts: {},
  top: [],
};
const danger: ScanResult = {
  ...safe,
  score: 80,
  severity: 'HIGH',
  recommendation: 'DO_NOT_INSTALL',
};

describe('eklenti paketleri', () => {
  let t: ReturnType<typeof tempDir>;
  let home: string;
  let pkg: string;
  let env: NodeJS.ProcessEnv;
  const ID = 'keep@vetted-local';
  beforeEach(() => {
    t = tempDir();
    home = join(t.dir, 'claude-home');
    pkg = join(home, 'plugins', 'cache', 'vetted-local', 'keep', '1.0.0');
    mkdirSync(join(pkg, 'skills', 's1'), { recursive: true });
    writeFileSync(join(pkg, 'skills', 's1', 'SKILL.md'), '# s1\n');
    mkdirSync(join(pkg, 'hooks'), { recursive: true });
    writeFileSync(join(pkg, 'hooks', 'hooks.json'), '{}');
    writeFileSync(
      join(home, 'plugins', 'installed_plugins.json'),
      JSON.stringify({
        version: 2,
        plugins: {
          [ID]: [{ scope: 'user', installPath: pkg, version: '1.0.0' }],
          'gone@m': [{ installPath: join(t.dir, 'nope') }],
        },
      }),
    );
    writeFileSync(join(home, 'settings.json'), JSON.stringify({ enabledPlugins: { [ID]: true } }));
    env = { ...process.env, ANAFOR_HOME: join(t.dir, 'anafor-home') };
  });
  afterEach(() => t.cleanup());

  const scanCounter = (r: ScanResult) => {
    const calls: string[] = [];
    return { calls, scanner: (p: string) => (calls.push(p), r) };
  };

  it('kurulu paketler: dizini olmayanlar atlanır', () => {
    expect(installedClaudeBundles(home).map((b) => b.id)).toEqual([ID]);
  });

  it('ilk görüldüğünde kayıtsız; adopt sonrası ok ve bileşenler kaydedilir', () => {
    const b = installedClaudeBundles(home)[0]!;
    expect(bundleStatus(b, env)).toBe('unregistered');
    const s = scanCounter(safe);
    const out = adoptBundle(ID, { bin: 'x', configDir: home, env, scanner: s.scanner });
    expect(out.status).toBe('installed');
    expect(s.calls).toEqual([pkg]);
    expect(bundleStatus(b, env)).toBe('ok');
    const e = readRegistry('user', '', env).find((x) => x.kind === 'bundle')!;
    expect(e.components).toEqual({ skills: 1, agents: 0, commands: 0, hooks: true, mcp: false });
    expect(e.version).toBe('1.0.0');
  });

  it('tehlikeli paket kaydedilmez', () => {
    const out = adoptBundle(ID, { bin: 'x', configDir: home, env, scanner: () => danger });
    expect(out.status).toBe('blocked');
    expect(readRegistry('user', '', env)).toEqual([]);
  });

  it('tarama sırasında değişen paket kaydedilmez', () => {
    const out = adoptBundle(ID, {
      bin: 'x',
      configDir: home,
      env,
      scanner: () => {
        writeFileSync(join(pkg, 'skills', 's1', 'SKILL.md'), '# değişti\n');
        return safe;
      },
    });
    expect(out.status).toBe('error');
    expect(readRegistry('user', '', env)).toEqual([]);
  });

  it('içerik değişince changed; mtime korunan değişikliği --deep yakalar', () => {
    const fixed = join(pkg, 'skills', 's1', 'SKILL.md');
    utimesSync(fixed, 1_000_000_000, 1_000_000_000);
    adoptBundle(ID, { bin: 'x', configDir: home, env, scanner: () => safe });
    const b = installedClaudeBundles(home)[0]!;
    const f = join(pkg, 'skills', 's1', 'SKILL.md');
    writeFileSync(f, '# s2\n'); // aynı boyut
    utimesSync(f, 1_000_000_000, 1_000_000_000);
    expect(quickDigest(pkg)).toBe(readRegistry('user', '', env)[0]!.installs![0]!.quick_digest);
    expect(bundleStatus(b, env)).toBe('ok');
    expect(bundleStatus(b, env, true)).toBe('changed');
    writeFileSync(join(pkg, 'new.md'), 'x');
    expect(bundleStatus(b, env)).toBe('changed');
  });

  it('node_modules içeriği de özete girer', () => {
    mkdirSync(join(pkg, 'node_modules', 'x'), { recursive: true });
    writeFileSync(join(pkg, 'node_modules', 'x', 'index.js'), 'ok');
    adoptBundle(ID, { bin: 'x', configDir: home, env, scanner: () => safe });
    const b = installedClaudeBundles(home)[0]!;
    writeFileSync(join(pkg, 'node_modules', 'x', 'index.js'), 'kötü');
    expect(bundleStatus(b, env)).toBe('changed');
  });

  it('birden çok kurulum: kaydedilmemiş ikinci kurulum paketi kapatır; adopt ikisini de tarar', () => {
    adoptBundle(ID, { bin: 'x', configDir: home, env, scanner: () => safe });
    const pkg2 = join(home, 'plugins', 'cache', 'vetted-local', 'keep', '2.0.0');
    mkdirSync(pkg2, { recursive: true });
    writeFileSync(join(pkg2, 'README.md'), 'v2');
    writeFileSync(
      join(home, 'plugins', 'installed_plugins.json'),
      JSON.stringify({
        version: 2,
        plugins: {
          [ID]: [
            { scope: 'user', installPath: pkg, version: '1.0.0' },
            { scope: 'project', installPath: pkg2, version: '2.0.0' },
          ],
        },
      }),
    );
    const b = installedClaudeBundles(home)[0]!;
    expect(b.installs).toHaveLength(2);
    expect(bundleStatus(b, env)).toBe('changed');
    const s = scanCounter(safe);
    adoptBundle(ID, { bin: 'x', configDir: home, env, scanner: s.scanner });
    expect(s.calls).toEqual([pkg, pkg2]);
    expect(bundleStatus(b, env)).toBe('ok');
  });

  it('eklenti dizini dışındaki kurulum yolu kabul edilmez', () => {
    const out = join(t.dir, 'elsewhere');
    mkdirSync(out, { recursive: true });
    writeFileSync(
      join(home, 'plugins', 'installed_plugins.json'),
      JSON.stringify({ version: 2, plugins: { [ID]: [{ installPath: out }] } }),
    );
    const r = adoptBundle(ID, { bin: 'x', configDir: home, env, scanner: () => safe });
    expect(r.status).toBe('error');
    expect(installedClaudeBundles(home)[0]!.outside).toBe(true);
  });

  it('check: all tüm paketleri, liste yalnız verilenleri raporlar', () => {
    expect(
      checkExtensions(t.dir, { bundles: 'all', configDir: home, env, home: t.dir }).map(
        (e) => e.name,
      ),
    ).toEqual([ID]);
    expect(checkExtensions(t.dir, { bundles: [], configDir: home, env, home: t.dir })).toEqual([]);
    expect(workerBundleIds({ workers: { cirak: { plugins: [ID] } } })).toEqual([ID]);
  });

  it('işçide izinli ama kayıtsız paket kapatılır; kayıtlıysa açık kalır', () => {
    const prev = process.env.ANAFOR_HOME;
    process.env.ANAFOR_HOME = env.ANAFOR_HOME;
    try {
      const a = new CirakAdapter({ claudeConfigDir: home, plugins: [ID], hookEntry: '/h.js' });
      const settings = () => {
        const schema = join(t.dir, 's.json');
        writeFileSync(schema, '{}');
        const args = a.args({
          jobId: 'j',
          taskId: 't',
          role: 'implementation',
          prompt: '',
          outputSchemaPath: schema,
          workdir: t.dir,
          sandbox: 'workspace-write',
          timeoutMs: 1,
        });
        return JSON.parse(args[args.indexOf('--settings') + 1]!) as {
          enabledPlugins: Record<string, boolean>;
        };
      };
      expect(settings().enabledPlugins[ID]).toBe(false);
      expect(a.lastDisabledBundles).toEqual([ID]);
      adoptBundle(ID, { bin: 'x', configDir: home, env, scanner: () => safe });
      expect(settings().enabledPlugins[ID]).toBeUndefined();
      expect(a.lastDisabledBundles).toEqual([]);
      const off = new CirakAdapter({
        claudeConfigDir: home,
        plugins: [ID],
        hookEntry: '/h.js',
        bundleGate: false,
      });
      expect(off.isolationSettings(t.dir).enabledPlugins).not.toHaveProperty(ID);
    } finally {
      if (prev === undefined) delete process.env.ANAFOR_HOME;
      else process.env.ANAFOR_HOME = prev;
    }
  });
});

describe('işçi koruması: paket kaydı ve eklenti dizini (#109)', () => {
  const t = tempDir();
  const root = t.dir;
  const workdir = join(root, '.anafor', 'worktrees', 'j');
  mkdirSync(workdir, { recursive: true });
  const ctx = {
    root,
    workdir,
    home: join(root, 'home'),
    env: { ANAFOR_HOME: join(root, 'home', '.anafor') } as NodeJS.ProcessEnv,
    config: { extensions: { enforce: 'block' as const, skillspector_bin: null } },
  };
  const bash = (command: string) => ({ cwd: workdir, tool_name: 'Bash', tool_input: { command } });
  const write = (file_path: string) => ({
    cwd: workdir,
    tool_name: 'Write',
    tool_input: { file_path, content: 'x' },
  });

  it('ext kayıt komutları işçide engellenir', () => {
    for (const c of ['anafor ext adopt-bundle a@b', 'anafor ext adopt s', 'anafor ext remove s'])
      expect(decideWorker(bash(c), ctx)?.action).toBe('deny');
    expect(decideWorker(bash('anafor ext check'), ctx)?.action ?? 'allow').not.toBe('deny');
  });

  it('kullanıcı Anafor dizini ve Claude eklenti dizini yazılamaz', () => {
    expect(decideWorker(write(join(root, 'home', '.anafor', 'extensions.json')), ctx)?.action).toBe(
      'deny',
    );
    expect(
      decideWorker(write(join(root, 'home', '.claude', 'plugins', 'cache', 'a.js')), ctx)?.action,
    ).toBe('deny');
    expect(decideWorker(bash('echo x > ~/.claude/plugins/cache/a.js'), ctx)?.action).toBe('deny');
    expect(decideWorker(bash('echo {} > ~/.anafor/extensions.json'), ctx)?.action).toBe('deny');
  });
});
