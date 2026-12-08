import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runPreToolUse } from '../../src/hooks/director.js';
import { runHook } from '../../src/hooks/entry.js';
import { runSessionStart } from '../../src/hooks/session-start.js';
import { tempDir } from '../helpers.js';

// #111: hafif giriş noktası eski `main.js hook` yoluyla birebir aynı kararları vermeli.
describe('hook giriş noktası (runHook)', () => {
  let t: ReturnType<typeof tempDir>;
  beforeEach(() => {
    t = tempDir();
    mkdirSync(join(t.dir, '.anafor'), { recursive: true });
  });
  afterEach(() => t.cleanup());

  const inputs = [
    { tool_name: 'Write', tool_input: { file_path: 'src/a.ts' } },
    { tool_name: 'Bash', tool_input: { command: 'git status' } },
    { tool_name: 'Bash', tool_input: { command: 'rm -rf src' } },
    { tool_name: 'Bash', tool_input: { command: 'claude plugin install foo' } },
    { tool_name: 'Bash', tool_input: { command: 'npx skills add owner/repo' } },
    { tool_name: 'Write', tool_input: { file_path: '.mcp.json' } },
    { tool_name: 'Read', tool_input: { file_path: 'a.ts' } },
  ];

  it('pre-tool-use kararları runPreToolUse ile aynı', async () => {
    const env = { ANAFOR_PROJECT_ROOT: t.dir } as NodeJS.ProcessEnv;
    for (const i of inputs) {
      const input = { ...i, cwd: t.dir };
      const expected = runPreToolUse(input, env);
      expect(await runHook('pre-tool-use', JSON.stringify(input), env)).toBe(expected);
    }
    // Eşitlik "ikisi de boş" ile geçmesin: eklenti kapısı girdileri gerçekten reddedilir.
    for (const i of inputs.slice(3, 6)) {
      const out = await runHook('pre-tool-use', JSON.stringify({ ...i, cwd: t.dir }), env);
      expect(out, JSON.stringify(i)).toContain('"permissionDecision":"deny"');
    }
  });

  it('worker-guard: hata durumunda reddeder (fail-closed)', async () => {
    const { runHookProcess } = await import('../../src/hooks/entry.js');
    expect(typeof runHookProcess).toBe('function');
    // Bozuk JSON runHook'ta hata fırlatır; süreç sarmalayıcısı worker-guard için deny yazar.
    await expect(runHook('worker-guard', '{bozuk')).rejects.toThrow();
  });

  it('session-start çıktısı runSessionStart ile aynı', async () => {
    const env = { ANAFOR_PROJECT_ROOT: t.dir } as NodeJS.ProcessEnv;
    const input = { cwd: t.dir };
    const out = await runHook('session-start', JSON.stringify(input), env);
    expect(out).toBe(runSessionStart(input, env));
    expect(out).toContain('[Anafor]');
  });

  it('işçi sürecinde yönetici hook’ları boş döner', async () => {
    const env = { ANAFOR_PROJECT_ROOT: t.dir, ANAFOR_WORKER: '1' } as NodeJS.ProcessEnv;
    const deny = JSON.stringify({ ...inputs[3], cwd: t.dir });
    expect(await runHook('pre-tool-use', deny, env)).toBe('');
    expect(await runHook('session-start', JSON.stringify({ cwd: t.dir }), env)).toBe('');
  });

  it('Anafor projesi değilse hiçbir olay iş yapmaz', async () => {
    const plain = tempDir();
    try {
      const env = {} as NodeJS.ProcessEnv;
      for (const event of [
        'pre-tool-use',
        'session-start',
        'user-prompt-submit',
        'permission-denied',
      ]) {
        const raw = JSON.stringify({ ...inputs[3], cwd: plain.dir });
        expect(await runHook(event, raw, env)).toBe('');
      }
      expect(existsSync(join(plain.dir, '.anafor'))).toBe(false);
    } finally {
      plain.cleanup();
    }
  });

  it('permission-denied kaydı yazılır, çıktı üretmez', async () => {
    const env = { ANAFOR_PROJECT_ROOT: t.dir } as NodeJS.ProcessEnv;
    const raw = JSON.stringify({ cwd: t.dir, tool_name: 'Bash', reason: 'x' });
    expect(await runHook('permission-denied', raw, env)).toBe('');
    expect(existsSync(join(t.dir, '.anafor', 'metrics', 'permissions.jsonl'))).toBe(true);
  });

  it('bilinmeyen olay boş döner', async () => {
    const env = { ANAFOR_PROJECT_ROOT: t.dir } as NodeJS.ProcessEnv;
    expect(await runHook('nope', '{}', env)).toBe('');
  });
});

// Derlenmiş giriş noktaları: yeni `hook.js <olay>` ve eski `main.js hook <olay>` aynı çıktıyı verir.
describe.runIf(existsSync(resolve('dist/cli/hook.js')))('derlenmiş hook giriş noktaları', () => {
  it('hook.js ve main.js hook aynı kararı verir', () => {
    const t = tempDir();
    try {
      mkdirSync(join(t.dir, '.anafor'), { recursive: true });
      const input = JSON.stringify({
        cwd: t.dir,
        tool_name: 'Bash',
        tool_input: { command: 'claude plugin install foo' },
      });
      const env: NodeJS.ProcessEnv = { ...process.env, ANAFOR_PROJECT_ROOT: t.dir };
      delete env.ANAFOR_WORKER; // test bir Anafor işçisinde çalışsa da yönetici yolu ölçülür
      const run = (args: string[]) =>
        spawnSync(process.execPath, args, { input, env, encoding: 'utf8' }).stdout;
      const fresh = run([resolve('dist/cli/hook.js'), 'pre-tool-use']);
      const legacy = run([resolve('dist/cli/main.js'), 'hook', 'pre-tool-use']);
      expect(fresh).toContain('"permissionDecision":"deny"');
      expect(fresh).toBe(legacy);
    } finally {
      t.cleanup();
    }
  });

  it('worker-guard süreci bozuk girdide reddeder (fail-closed)', () => {
    const r = spawnSync(process.execPath, [resolve('dist/cli/hook.js'), 'worker-guard'], {
      input: '{bozuk',
      encoding: 'utf8',
    });
    expect(r.stdout).toContain('"permissionDecision":"deny"');
  });
});
