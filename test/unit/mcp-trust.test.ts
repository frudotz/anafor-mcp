import { mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { decideWorker } from '../../src/hooks/worker-guard.js';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CodexAdapter } from '../../src/adapters/codex.js';
import { runExt } from '../../src/cli/ext-cmd.js';
import {
  readTrust,
  resolveExecutable,
  treeDigest,
  trustedGrants,
  trustServer,
  untrustServer,
} from '../../src/extensions/mcp-trust.js';
import type { ScanResult } from '../../src/extensions/skillspector.js';
import { tempDir } from '../helpers.js';

// #110 A1: güvenilir MCP kaydı. Kullanıcı kapsamlı kayıt; her işte bütünlük doğrulaması; araç ve
// rol bazında onay; değişen kayıt kalıcı olarak geçersiz.
const SAFE = {
  ok: true,
  scanner: 'skillspector',
  score: 0,
  severity: 'LOW',
  recommendation: 'SAFE',
  findings: [],
} as unknown as ScanResult;
const CAUTION = { ...SAFE, score: 30, recommendation: 'CAUTION' } as unknown as ScanResult;

describe('güvenilir MCP kaydı', () => {
  let t: ReturnType<typeof tempDir>;
  let env: NodeJS.ProcessEnv;
  let project: string;
  let src: string;
  let exe: string;
  beforeEach(() => {
    t = tempDir();
    env = { ...process.env, ANAFOR_HOME: join(t.dir, 'home') };
    project = join(t.dir, 'project');
    src = join(t.dir, 'servers', 'probe');
    mkdirSync(project, { recursive: true });
    mkdirSync(join(src, 'node_modules', 'dep'), { recursive: true });
    writeFileSync(join(src, 'server.js'), 'console.log(1)');
    writeFileSync(join(src, 'package.json'), '{"version":"1.0.0"}');
    writeFileSync(join(src, 'node_modules', 'dep', 'index.js'), 'module.exports = 1');
    exe = join(t.dir, 'bin', 'runner.cmd');
    mkdirSync(join(t.dir, 'bin'));
    writeFileSync(exe, 'echo run');
  });
  afterEach(() => t.cleanup());

  const trust = (o: Record<string, unknown> = {}) =>
    trustServer({
      root: project,
      name: 'probe',
      command: [exe, 'server.js'],
      sourceDir: src,
      tools: ['ping'],
      scanner: () => SAFE,
      env,
      ...o,
    });

  it('kayıt kullanıcı kapsamında; onay araçlara ve rollere', () => {
    const rec = trust({ roles: ['review'] });
    expect(rec.source.version).toBe('1.0.0');
    expect(readTrust(env)).toHaveLength(1);
    expect(trustedGrants(project, 'implementation', env).grants).toEqual([]);
    const g = trustedGrants(project, 'review', env).grants;
    expect(g).toHaveLength(1);
    expect(g[0]).toMatchObject({ name: 'probe', args: ['server.js'], tools: ['ping'] });
    // Başka proje bu kaydı kullanamaz.
    const other = join(t.dir, 'other');
    mkdirSync(other);
    expect(trustedGrants(other, 'review', env).grants).toEqual([]);
  });

  it('güven koşulları: proje içi kaynak, araç listesi, temiz tarama', () => {
    const inside = join(project, 'mcp');
    mkdirSync(inside);
    expect(() => trust({ sourceDir: inside })).toThrow(/proje içinde/);
    expect(() => trust({ tools: [] })).toThrow(/araç/);
    expect(() => trust({ tools: ['a.b'] })).toThrow(/geçersiz araç/);
    expect(() => trust({ name: 'anafor' })).toThrow(/geçersiz sunucu/);
    expect(() => trust({ scanner: () => CAUTION })).toThrow(/tarama/);
    expect(() => trust({ scanner: () => ({ ok: false, error: 'x' }) as ScanResult })).toThrow(
      /tarama/,
    );
    expect(readTrust(env)).toEqual([]);
  });

  for (const [what, change] of [
    ['kaynak', (s: string) => writeFileSync(join(s, 'server.js'), 'console.log(2)')],
    ['bağımlılık', (s: string) => writeFileSync(join(s, 'node_modules', 'dep', 'index.js'), 'x')],
    ['sürüm', (s: string) => writeFileSync(join(s, 'package.json'), '{"version":"1.0.1"}')],
  ] as const)
    it(`${what} değişirse kayıt geçersiz ve kalıcı olarak işaretli`, () => {
      trust();
      const before = readFileSyncSafe(join(src, 'server.js'));
      change(src);
      const r = trustedGrants(project, 'review', env);
      expect(r.grants).toEqual([]);
      expect(r.rejected[0]!.reason).toMatch(/değişti/);
      expect(readTrust(env)[0]!.invalidated).toBeDefined();
      // Geri alınsa da geçersiz kalır: yeniden tarama gerekir.
      writeFileSync(join(src, 'server.js'), before);
      expect(trustedGrants(project, 'review', env).grants).toEqual([]);
      trust();
      expect(trustedGrants(project, 'review', env).grants).toHaveLength(1);
    });

  it('çalıştırılabilir dosya değişirse ya da kaybolursa onay yok', () => {
    trust();
    writeFileSync(exe, 'echo evil');
    expect(trustedGrants(project, 'review', env).rejected[0]!.reason).toMatch(/çalıştırılabilir/);
    expect(untrustServer(project, 'probe', env)).toBe(true);
    expect(readTrust(env)).toEqual([]);
  });

  it('ağaç özeti bağımlılıkları kapsar', () => {
    const a = treeDigest(src);
    writeFileSync(join(src, 'node_modules', 'dep', 'index.js'), 'y');
    expect(treeDigest(src)).not.toBe(a);
  });

  it('Codex: yalnız listelenen araçlar etkin ve onaylı; sandbox değişmez', () => {
    const args = new CodexAdapter({ platform: 'linux' }).startArgs(
      {
        jobId: 'j',
        taskId: 't',
        role: 'review',
        prompt: '',
        outputSchemaPath: 's',
        workdir: '.',
        sandbox: 'read-only',
        timeoutMs: 1,
        mcpGrants: [
          { name: 'probe', command: exe, args: ['server.js'], cwd: src, tools: ['ping'] },
        ],
      },
      { artifactsDir: '.', env: {} },
    );
    const s = args.join(' ');
    expect(s).toContain(`mcp_servers.probe.command=${JSON.stringify(exe)}`);
    expect(s).toContain('mcp_servers.probe.args=["server.js"]');
    expect(s).toContain('mcp_servers.probe.enabled_tools=["ping"]');
    expect(s).toContain('mcp_servers.probe.tools.ping.approval_mode="approve"');
    expect(s).not.toMatch(/default_tools_approval_mode|dangerously|bypass/);
    expect(args[args.indexOf('-s') + 1]).toBe('read-only');
  });

  it('CLI: güven kaydı etkileşimsiz kabuktan oluşturulamaz', () => {
    const r = runExt(project, ['trust', 'probe', '--source-dir', src, '--tools', 'ping', '--yes']);
    expect(r.code).toBe(2);
    expect(r.lines.join(' ')).toMatch(/etkileşimli|interactive/);
  });
});

function readFileSyncSafe(p: string): string {
  return readFileSync(p, 'utf8');
}

describe('iş akışı', () => {
  it('güvenilir araçlar işe bağlanır ve kaydedilir; değişen kayıt reddedilir', async () => {
    const t = tempDir();
    const prevHome = process.env.ANAFOR_HOME;
    process.env.ANAFOR_HOME = join(t.dir, 'home');
    const { FakeAdapter } = await import('../../src/adapters/fake.js');
    const { AnaforService, inProcessLauncher } = await import('../../src/server/service.js');
    const { Store } = await import('../../src/store/store.js');
    const project = join(t.dir, 'project');
    mkdirSync(project);
    const store = new Store(project);
    try {
      const src = join(t.dir, 'srv');
      mkdirSync(src);
      writeFileSync(join(src, 'server.js'), '1');
      const exe = join(t.dir, 'runner.cmd');
      writeFileSync(exe, 'x');
      trustServer({
        root: project,
        name: 'probe',
        command: [exe, 'server.js'],
        sourceDir: src,
        tools: ['ping'],
        scanner: () => SAFE,
      });
      const fake = new FakeAdapter();
      let seen: unknown;
      const trusting = {
        id: 'trusting',
        detect: () => fake.detect(),
        capabilities: () => ({ ...fake.capabilities(), mcpTrust: true }),
        start: (j: Parameters<typeof fake.start>[0], c: Parameters<typeof fake.start>[1]) => {
          seen = j.mcpGrants;
          return fake.start(j, c);
        },
      };
      const adapters = new Map<string, import('../../src/adapters/types.js').WorkerAdapter>([
        ['fake', fake],
        ['trusting', trusting],
      ]);
      const svc = new AnaforService(store, adapters, inProcessLauncher(adapters), 'fake');
      const task = svc.taskCreate({ title: 'm', objective: 'x' });
      const run = async () => {
        const d = await svc.jobDispatch({
          taskId: task.task_id,
          role: 'analysis',
          instructions: '[fake:ok]',
          worker: 'trusting',
          workspace: 'readonly',
        });
        await svc.jobWait([d.job_id], 30);
        return store.listEvents(d.job_id);
      };
      const ev = await run();
      expect(ev.find((e) => e.type === 'mcp_trust')?.summary).toBe('probe: ping');
      expect(seen).toMatchObject([{ name: 'probe', tools: ['ping'] }]);
      writeFileSync(join(src, 'server.js'), '2');
      seen = undefined;
      const ev2 = await run();
      expect(ev2.find((e) => e.type === 'mcp_trust_rejected')?.summary).toMatch(/probe: /);
      expect(seen).toBeUndefined();
    } finally {
      store.close();
      if (prevHome === undefined) delete process.env.ANAFOR_HOME;
      else process.env.ANAFOR_HOME = prevHome;
      t.cleanup();
    }
  });
});

describe('inceleme bulguları (#133)', () => {
  let t: ReturnType<typeof tempDir>;
  let env: NodeJS.ProcessEnv;
  let project: string;
  let src: string;
  let exe: string;
  beforeEach(() => {
    t = tempDir();
    env = { ...process.env, ANAFOR_HOME: join(t.dir, 'home') };
    project = join(t.dir, 'project');
    src = join(t.dir, 'servers', 'probe');
    mkdirSync(join(project, 'lib'), { recursive: true });
    mkdirSync(join(src, 'node_modules'), { recursive: true });
    writeFileSync(join(src, 'server.js'), 'console.log(1)');
    writeFileSync(join(project, 'lib', 'index.js'), 'module.exports = 1');
    exe = join(t.dir, 'bin', 'runner.cmd');
    mkdirSync(join(t.dir, 'bin'));
    writeFileSync(exe, 'echo run');
  });
  afterEach(() => t.cleanup());
  const trust = (o: Record<string, unknown> = {}) =>
    trustServer({
      root: project,
      name: 'probe',
      command: [exe, 'server.js'],
      sourceDir: src,
      tools: ['ping'],
      scanner: () => SAFE,
      env,
      ...o,
    });

  it('H1: proje içini gösteren bağ (junction/symlink) güveni engeller', () => {
    symlinkSync(join(project, 'lib'), join(src, 'node_modules', 'lib'), 'junction');
    expect(() => trust()).toThrow(/proje içinde/);
  });

  it('H1: proje dışı bağ hedefinin içeriği özete girer', () => {
    const ext = join(t.dir, 'shared-lib');
    mkdirSync(ext);
    writeFileSync(join(ext, 'index.js'), 'a');
    symlinkSync(ext, join(src, 'node_modules', 'shared'), 'junction');
    trust();
    expect(trustedGrants(project, 'review', env).grants).toHaveLength(1);
    writeFileSync(join(ext, 'index.js'), 'b');
    expect(trustedGrants(project, 'review', env).rejected[0]!.reason).toMatch(/değişti/);
  });

  it('H2: satır içi kod, paket çalıştırıcı ve kaynağa bağlı olmayan komut reddedilir', () => {
    expect(() => trust({ command: ['node', '-e', 'payload'] })).toThrow(/satır içi/);
    expect(() => trust({ command: [exe, '--eval=x', 'server.js'] })).toThrow(/satır içi/);
    expect(() => trust({ command: ['npx', 'some-mcp'] })).toThrow(/paket çalıştırıcı/);
    expect(() => trust({ command: [exe] })).toThrow(/kaynağa bağlı değil/);
    expect(readTrust(env)).toEqual([]);
  });

  it('L8: projeyi kapsayan kaynak dizin reddedilir', () => {
    expect(() => trust({ sourceDir: t.dir, command: [exe, 'servers/probe/server.js'] })).toThrow(
      /kapsıyor/,
    );
  });

  it('M3: bozuk ya da sahte alanlı kayıtlar okunmaz', () => {
    trust();
    const rec = readTrust(env)[0]!;
    mkdirSync(join(t.dir, 'home'), { recursive: true });
    writeFileSync(
      join(t.dir, 'home', 'mcp-trust.json'),
      JSON.stringify({
        servers: [
          rec,
          { ...rec, name: 'x.y = 1' },
          { ...rec, name: 'b', tools: ['a"b'] },
          { ...rec, name: 'c', roles: ['admin'] },
          { ...rec, name: 'd', project_root: 'relative' },
        ],
      }),
    );
    expect(readTrust(env).map((r) => r.name)).toEqual(['probe']);
  });

  it('M4: onay doğrulanmış çalıştırılabilir dosyanın tam yolunu taşır', () => {
    trust();
    expect(trustedGrants(project, 'review', env).grants[0]!.command).toBe(realpathSync(exe));
  });

  it('M3: işçi koruması güven dosyasını ve komutlarını engeller', () => {
    const home = join(t.dir, 'home');
    const ctx = {
      root: project,
      workdir: project,
      home,
      env: { ...process.env, ANAFOR_HOME: home },
      config: { extensions: { enforce: 'block' as const, skillspector_bin: null } },
    };
    const deny = (tool: string, input: Record<string, unknown>) =>
      decideWorker({ tool_name: tool, tool_input: input, cwd: project }, ctx)?.action;
    expect(deny('Write', { file_path: join(home, 'mcp-trust.json'), content: '{}' })).toBe('deny');
    expect(deny('Bash', { command: 'anafor ext trust probe --yes -- node s.js' })).toBe('deny');
    expect(deny('Bash', { command: 'anafor ext untrust probe' })).toBe('deny');
  });
});

describe('düşük seviye bulgular (#133 takip)', () => {
  let t: ReturnType<typeof tempDir>;
  let env: NodeJS.ProcessEnv;
  let project: string;
  let src: string;
  let exe: string;
  beforeEach(() => {
    t = tempDir();
    env = { ...process.env, ANAFOR_HOME: join(t.dir, 'home') };
    project = join(t.dir, 'project');
    src = join(t.dir, 'servers', 'probe');
    mkdirSync(project, { recursive: true });
    mkdirSync(src, { recursive: true });
    writeFileSync(join(src, 'server.js'), 'console.log(1)');
    writeFileSync(join(project, '.env'), 'NODE_OPTIONS=--require ./x.js');
    exe = join(t.dir, 'bin', 'runner.cmd');
    mkdirSync(join(t.dir, 'bin'));
    writeFileSync(exe, 'echo run');
  });
  afterEach(() => t.cleanup());
  const trust = (o: Record<string, unknown> = {}) =>
    trustServer({
      root: project,
      name: 'probe',
      command: [exe, 'server.js'],
      sourceDir: src,
      tools: ['ping'],
      scanner: () => SAFE,
      env,
      ...o,
    });

  it('L2: --flag=yol değeri proje içindeyse ret; ortam dosyası ve birleşik bayraklar ret', () => {
    expect(() =>
      trust({ command: [exe, `--config=${join(project, '.env')}`, 'server.js'] }),
    ).toThrow(/proje içinde/);
    expect(() => trust({ command: [exe, '--env-file=x.env', 'server.js'] })).toThrow(/satır içi/);
    expect(() => trust({ command: ['python3', '-Ic', 'print(1)', 'server.js'] })).toThrow(
      /satır içi/,
    );
    expect(() => trust({ command: ['python', '-X', 'dev', 'server.js'] })).toThrow(/satır içi/);
    // Sıradan uzun tek tireli seçenekler etkilenmez.
    expect(trust({ command: [exe, '-verbose', 'server.js'] }).name).toBe('probe');
    // Yorumlayıcılarda (#135 LOW-1/2): ekli değerler, uzun kümeler ve kabuklar.
    for (const c of [
      ['python', '-cimport os', 'server.js'],
      ['python3.12', '-mjson.tool', 'server.js'],
      ['python', '-IsBuc', 'x', 'server.js'],
      ['pwsh', '-Command', 'x', 'server.js'],
      ['cmd', '/c', 'x', 'server.js'],
      ['node', '--EVAL=1', 'server.js'],
    ])
      expect(() => trust({ command: c })).toThrow(/satır içi/);
    // Sıkılaştırma bayrakları ve yorumlayıcı olmayan dosyaların tek tireli seçenekleri serbest.
    expect(() => trust({ command: ['python', '-E', '-I', '-B', 'server.js'] })).not.toThrow(
      /satır içi/,
    );
    expect(trust({ command: [exe, '-port', '8080', '-dir', 'x', 'server.js'] }).name).toBe('probe');
  });

  it('L4: projenin atasını gösteren bağ reddedilir (proje dosyaları özetlenmez)', () => {
    symlinkSync(t.dir, join(src, 'up'), 'junction');
    expect(() => trust()).toThrow(/projeyi kapsıyor/);
  });

  it.runIf(process.platform === 'win32')('L1: PATH anahtarı büyük/küçük harf duyarsız', () => {
    const lower: NodeJS.ProcessEnv = { ANAFOR_HOME: env.ANAFOR_HOME, path: join(t.dir, 'bin') };
    expect(resolveExecutable('runner', src, lower)).toBe(realpathSync(exe));
  });
});
