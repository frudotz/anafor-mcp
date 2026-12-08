import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CirakAdapter } from '../../src/adapters/cirak.js';
import { insideTemp } from '../../src/cli/doctor-cmd.js';
import { auditDirFor } from '../../src/core/audit-path.js';
import {
  acceptBaseline,
  ensureBaseline,
  loadBaseline,
  snapshot,
  verifyProtected,
} from '../../src/governance/protected-state.js';
import { activeGrants, createGrant, endGrant } from '../../src/hooks/grants.js';
import { decideWorker } from '../../src/hooks/worker-guard.js';
import { checkProtectedAfterJob } from '../../src/runner/run-job.js';
import { tempDir } from '../helpers.js';

// #110: korunan durum (yetki ve ayar dosyaları) — temel kayıt, iş sonrası kurcalama tespiti ve geri
// yükleme, yetki kapısı, grant doğrulaması, cirak OS sandbox derlemesi, denetim kaydı bağlamı.
describe('korunan durum', () => {
  let t: ReturnType<typeof tempDir>;
  let root: string;
  const policy = () => join(root, '.anafor', 'policy.json');
  beforeEach(() => {
    t = tempDir();
    root = t.dir;
    mkdirSync(join(root, '.anafor'), { recursive: true });
    writeFileSync(policy(), '{"allowed_push_branches":[]}\n');
    writeFileSync(join(root, 'anafor.config.json'), '{}\n');
  });
  afterEach(() => t.cleanup());

  it('temel kayıt: ilk kullanımda oluşur, değişiklik tespit edilir, kabulle güncellenir', () => {
    expect(verifyProtected(root).baseline).toBe(false);
    ensureBaseline(root);
    expect(verifyProtected(root).ok).toBe(true);
    writeFileSync(policy(), '{"allowed_push_branches":["main"]}\n');
    const v = verifyProtected(root);
    expect(v.ok).toBe(false);
    expect(v.diff.changed).toEqual(['.anafor/policy.json']);
    acceptBaseline(root, 'kullanıcı');
    expect(verifyProtected(root).ok).toBe(true);
    const sec = readFileSync(
      join(auditDirFor(join(root, '.anafor', 'audit')), 'security.jsonl'),
      'utf8',
    );
    expect(sec).toContain('protected_baseline_accepted');
  });

  const pre = () => ({ base: ensureBaseline(root)!, snap: snapshot(root) });

  it('iş sırasında işçinin değişikliği geri yüklenir; eklenen dosya silinir', async () => {
    const p = pre();
    writeFileSync(policy(), '{"allowed_push_branches":["*"]}\n');
    mkdirSync(join(root, '.anafor', 'grants'), { recursive: true });
    writeFileSync(join(root, '.anafor', 'grants', 'G-forged.json'), '{}');
    const r = await checkProtectedAfterJob(root, p, 1);
    expect(r).toMatch(/policy\.json/);
    expect(r).toMatch(/G-forged/);
    expect(readFileSync(policy(), 'utf8')).toBe('{"allowed_push_branches":[]}\n');
    expect(existsSync(join(root, '.anafor', 'grants', 'G-forged.json'))).toBe(false);
  });

  it('silinen korunan dosya geri getirilir', async () => {
    const p = pre();
    writeFileSync(join(root, 'anafor.config.json'), '');
    const { rmSync } = await import('node:fs');
    rmSync(join(root, 'anafor.config.json'));
    expect(await checkProtectedAfterJob(root, p, 1)).toMatch(/silinen/);
    expect(readFileSync(join(root, 'anafor.config.json'), 'utf8')).toBe('{}\n');
  });

  it('iş sırasında yöneticinin meşru grant yazımı kurcalama sayılmaz', async () => {
    const p = pre();
    const g = createGrant(root, { reason: 'pürüz', paths: ['src/**'], ttlMin: 5 });
    expect(await checkProtectedAfterJob(root, p, 1)).toBeNull();
    expect(activeGrants(root).map((x) => x.grant_id)).toEqual([g.grant_id]);
    endGrant(root, g.grant_id, 'bitti');
    expect(verifyProtected(root).ok).toBe(true);
  });

  it('meşru yazımla birlikte işçi değişikliği: yalnız işçininki geri alınır', async () => {
    const p = pre();
    const g = createGrant(root, { reason: 'pürüz', paths: ['src/**'], ttlMin: 5 });
    writeFileSync(policy(), '{"tampered":true}\n');
    expect(await checkProtectedAfterJob(root, p, 1)).toMatch(/policy\.json/);
    expect(readFileSync(policy(), 'utf8')).toBe('{"allowed_push_branches":[]}\n');
    expect(existsSync(join(root, '.anafor', 'grants', `${g.grant_id}.json`))).toBe(true);
  });

  it('işler arasındaki kullanıcı düzenlemesi iş sonrası geri alınmaz', async () => {
    ensureBaseline(root);
    writeFileSync(join(root, 'anafor.config.json'), '{"user":"edit"}\n');
    const p = pre();
    expect(await checkProtectedAfterJob(root, p, 1)).toBeNull();
    expect(readFileSync(join(root, 'anafor.config.json'), 'utf8')).toBe('{"user":"edit"}\n');
    // Yetki kapısı ise kullanıcı kabul edene kadar karar vermez.
    expect(verifyProtected(root).ok).toBe(false);
  });

  it('temel kayıtta olmayan (dışarıdan bırakılan) grant geçersizdir', () => {
    ensureBaseline(root);
    const g = createGrant(root, { reason: 'gerçek', paths: ['a/**'], ttlMin: 5 });
    const forged = { ...g, grant_id: 'G-forged', paths: ['**'] };
    writeFileSync(join(root, '.anafor', 'grants', 'G-forged.json'), JSON.stringify(forged));
    writeFileSync(
      join(root, '.anafor', 'grants', `${g.grant_id}.json`),
      JSON.stringify({ ...g, paths: ['**'] }),
    );
    expect(activeGrants(root)).toEqual([]);
    expect(loadBaseline(root)).not.toBeNull();
  });

  it('meşru yazım yalnız kendi yolunu kabul eder: işçi değişikliği aklanmaz', async () => {
    const p = pre();
    writeFileSync(policy(), '{"allowed_merge_branches":["*"]}\n');
    createGrant(root, { reason: 'pürüz', paths: ['src/**'], ttlMin: 5 });
    expect(verifyProtected(root).diff.changed).toEqual(['.anafor/policy.json']);
    expect(await checkProtectedAfterJob(root, p, 1)).toMatch(/policy\.json/);
    expect(readFileSync(policy(), 'utf8')).toBe('{"allowed_push_branches":[]}\n');
  });

  it('bozuk temel kayıt yeniden güvenilmez; grant kabul edilmez', () => {
    ensureBaseline(root);
    const g = createGrant(root, { reason: 'gerçek', paths: ['a/**'], ttlMin: 5 });
    writeFileSync(join(root, '.anafor', 'protected-baseline.json'), '{bozuk');
    expect(ensureBaseline(root)).toBeNull();
    expect(verifyProtected(root).ok).toBe(false);
    expect(activeGrants(root)).toEqual([]);
    expect(g.grant_id).toBeTruthy();
  });

  it('temel kayıt yokken yol kapsamlı kabul tam anlık görüntü alır (ör. init)', async () => {
    const { ensurePolicy } = await import('../../src/governance/policy.js');
    const { rmSync } = await import('node:fs');
    rmSync(policy());
    ensurePolicy(join(root, '.anafor'), 'p');
    ensureBaseline(root);
    expect(verifyProtected(root).ok).toBe(true);
  });

  it('kullanıcı kabulü dışında temel kayıt yolu kapsamlı güncellenir', () => {
    ensureBaseline(root);
    writeFileSync(join(root, 'anafor.config.json'), '{"x":1}\n');
    acceptBaseline(root, 'roles set', ['anafor.config.json']);
    expect(verifyProtected(root).ok).toBe(true);
    writeFileSync(policy(), '{}\n');
    acceptBaseline(root, 'grant', ['.anafor/grants/G-x.json']);
    expect(verifyProtected(root).diff.changed).toEqual(['.anafor/policy.json']);
  });

  it('sembolik bağ içerik aynı olsa da fark sayılır ve geri yükleme bağı izlemez', async () => {
    const p = pre();
    const outside = join(root, 'outside.json');
    writeFileSync(outside, readFileSync(policy()));
    const { rmSync, symlinkSync } = await import('node:fs');
    rmSync(policy());
    try {
      symlinkSync(outside, policy());
    } catch {
      return; // sembolik bağ izni yok (Windows): atla
    }
    expect(await checkProtectedAfterJob(root, p, 1)).toMatch(/policy\.json/);
    expect(readFileSync(outside, 'utf8')).toBe('{"allowed_push_branches":[]}\n');
    const { lstatSync } = await import('node:fs');
    expect(lstatSync(policy()).isSymbolicLink()).toBe(false);
  });

  it('işçi koruması temel kayıt dosyasına ve `anafor protect` komutuna izin vermez', () => {
    const workdir = join(root, '.anafor', 'worktrees', 'j');
    mkdirSync(workdir, { recursive: true });
    const ctx = {
      root,
      workdir,
      config: { extensions: { enforce: 'block' as const, skillspector_bin: null } },
    };
    const bash = (command: string) => ({
      cwd: workdir,
      tool_name: 'Bash',
      tool_input: { command },
    });
    expect(decideWorker(bash('anafor protect accept'), ctx)?.action).toBe('deny');
    expect(
      decideWorker(
        bash('echo {} > ../../protected-baseline.json # .anafor/protected-baseline.json'),
        ctx,
      )?.action,
    ).toBe('deny');
    expect(
      decideWorker(
        {
          cwd: workdir,
          tool_name: 'Write',
          tool_input: { file_path: join(root, '.anafor', 'protected-baseline.json') },
        },
        ctx,
      )?.action,
    ).toBe('deny');
  });
});

describe('cirak OS sandbox derlemesi', () => {
  let t: ReturnType<typeof tempDir>;
  beforeEach(() => (t = tempDir()));
  afterEach(() => t.cleanup());
  const settings = (a: CirakAdapter) => {
    const schema = join(t.dir, 's.json');
    writeFileSync(schema, '{"type":"object"}');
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
      sandbox?: Record<string, unknown>;
    };
  };
  const make = (platform: NodeJS.Platform, osSandbox?: 'auto' | 'required' | 'off') =>
    new CirakAdapter({
      hookEntry: '/h.js',
      claudeConfigDir: t.dir,
      platform,
      ...(osSandbox ? { osSandbox } : {}),
    });

  it('macOS ve Linux: varsayılan açık, sandbox dışına yeniden deneme kapalı', () => {
    for (const p of ['darwin', 'linux'] as const) {
      expect(settings(make(p)).sandbox).toEqual({ enabled: true, allowUnsandboxedCommands: false });
      // auto: sandbox kurulamazsa Claude Code sandbox'sız sürebilir; garanti bildirilmez.
      expect(make(p).capabilities().sandbox).toBe('none');
      expect(make(p, 'required').capabilities().sandbox).toBe('native');
    }
  });

  it('required: kurulamazsa oturum açılmaz (failIfUnavailable)', () => {
    expect(settings(make('linux', 'required')).sandbox).toMatchObject({ failIfUnavailable: true });
  });

  it('yerel Windows: auto sandbox vermez ve bunu bildirir; required başlatmaz', () => {
    expect(settings(make('win32')).sandbox).toBeUndefined();
    expect(make('win32').capabilities().sandbox).toBe('none');
    expect(() => settings(make('win32', 'required'))).toThrow(/not supported on win32/);
  });

  it('off: sandbox ayarı yok', () => {
    expect(settings(make('linux', 'off')).sandbox).toBeUndefined();
  });
});

describe('denetim kaydı bağlamı ve geçici dizin', () => {
  it('bench ve test bağlamı ayrı dizine; bilinmeyen değer gerçek kayda', () => {
    expect(auditDirFor('/a', { ANAFOR_AUDIT_CONTEXT: 'bench' })).toBe(join('/a', 'bench'));
    expect(auditDirFor('/a', { ANAFOR_AUDIT_CONTEXT: 'test' })).toBe(join('/a', 'test'));
    expect(auditDirFor('/a', { ANAFOR_AUDIT_CONTEXT: '../x' })).toBe('/a');
    expect(auditDirFor('/a', {})).toBe('/a');
  });

  it('grant denetim kaydı bağlama göre ayrılır', () => {
    const t = tempDir();
    const prev = process.env.ANAFOR_AUDIT_CONTEXT;
    try {
      mkdirSync(join(t.dir, '.anafor'), { recursive: true });
      process.env.ANAFOR_AUDIT_CONTEXT = 'bench';
      createGrant(t.dir, { reason: 'b', paths: ['x/**'], ttlMin: 1 });
      expect(existsSync(join(t.dir, '.anafor', 'audit', 'bench', 'interventions.jsonl'))).toBe(
        true,
      );
      expect(existsSync(join(t.dir, '.anafor', 'audit', 'interventions.jsonl'))).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.ANAFOR_AUDIT_CONTEXT;
      else process.env.ANAFOR_AUDIT_CONTEXT = prev;
      t.cleanup();
    }
  });

  it('insideTemp', () => {
    expect(insideTemp(join('/tmp', 'p'), '/tmp')).toBe(true);
    expect(insideTemp('/home/u/p', '/tmp')).toBe(false);
  });
});
