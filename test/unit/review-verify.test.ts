import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CirakAdapter, verifyRules } from '../../src/adapters/cirak.js';
import { compilePrompt } from '../../src/core/prompt.js';
import { loadConfig } from '../../src/core/config.js';
import { verificationCommands } from '../../src/governance/evidence.js';
import { gitStatusLines, verifyEligible } from '../../src/runner/run-job.js';
import { Store } from '../../src/store/store.js';
import { tempDir } from '../helpers.js';

// K4 (#110 A1): salt okunur inceleme ve analiz işine yazmayan doğrulama komutları.
describe('tanınmış doğrulama komutları', () => {
  let t: ReturnType<typeof tempDir>;
  beforeEach(() => {
    t = tempDir();
  });
  afterEach(() => t.cleanup());

  it('yalnız yazmayan betikler; build ve check alınmaz; test_command önce', () => {
    writeFileSync(
      join(t.dir, 'package.json'),
      JSON.stringify({
        scripts: {
          test: 'vitest run',
          lint: 'eslint .',
          typecheck: 'tsc --noEmit',
          'format:check': 'prettier --check .',
          build: 'tsc',
          check: 'npm run build && npm test',
          format: 'prettier --write .',
        },
      }),
    );
    expect(verificationCommands(t.dir)).toEqual([
      'npm test',
      'npm run lint',
      'npm run typecheck',
      'npm run format:check',
    ]);
    expect(verificationCommands(t.dir, 'npm test')[0]).toBe('npm test');
    expect(verificationCommands(t.dir, 'make verify')[0]).toBe('make verify');
  });

  it('package.json yoksa ya da bozuksa boş', () => {
    expect(verificationCommands(t.dir)).toEqual([]);
    writeFileSync(join(t.dir, 'package.json'), '{bozuk');
    expect(verificationCommands(t.dir)).toEqual([]);
  });

  it('cirak: birebir kural; joker ve kabuk metakarakteri kabul edilmez', () => {
    expect(verifyRules(['npm test', 'npm run format:check'])).toEqual([
      'Bash(npm test)',
      'PowerShell(npm test)',
      'Bash(npm run format:check)',
      'PowerShell(npm run format:check)',
    ]);
    expect(verifyRules(['npm test && rm -rf x', 'npm:*', 'a;b', 'x | y'])).toEqual([]);
    expect(verifyRules(undefined)).toEqual([]);
  });

  it('cirak salt okunur iş argümanları: doğrulama komutları eklenir, yazma araçları yasak kalır', () => {
    const cirak = new CirakAdapter({ userConfig: 'inherit', hookEntry: null });
    writeFileSync(join(t.dir, 's.json'), '{}');
    const args = cirak.args({
      jobId: 'j',
      taskId: 't',
      role: 'review',
      prompt: '',
      outputSchemaPath: join(t.dir, 's.json'),
      workdir: t.dir,
      sandbox: 'read-only',
      timeoutMs: 1,
      verifyCommands: ['npm test'],
    });
    expect(args).toContain('Bash(npm test)');
    expect(args).toContain('--disallowedTools');
    expect(args).not.toContain('Bash(npm:*)');
  });
});

describe('iş emri', () => {
  let t: ReturnType<typeof tempDir>;
  let store: Store;
  beforeEach(() => {
    t = tempDir();
    store = new Store(t.dir);
  });
  afterEach(() => {
    store.close();
    t.cleanup();
  });

  it('inceleme ve analizde liste; uygulamada yok', () => {
    const task = store.createTask({ title: 'T', objective: 'O' });
    const mk = (role: 'review' | 'implementation') =>
      store.createJob({
        taskId: task.id,
        role,
        worker: 'cirak',
        workspaceMode: role === 'review' ? 'readonly' : 'shared',
        workdir: t.dir,
        instructions: 'I',
        timeoutS: 30,
      });
    const extras = { verifyCommands: ['npm test', 'npm run lint'] };
    const review = compilePrompt(task, mk('review'), { ...extras, lang: 'tr' });
    expect(review).toContain('## Doğrulama komutları');
    expect(review).toContain('- `npm run lint`');
    expect(compilePrompt(task, mk('review'), { ...extras, lang: 'en' })).toContain(
      '## Verification commands',
    );
    expect(compilePrompt(task, mk('implementation'), { ...extras, lang: 'tr' })).not.toContain(
      '## Doğrulama komutları',
    );
    expect(compilePrompt(task, mk('review'), { lang: 'tr' })).not.toContain(
      '## Doğrulama komutları',
    );
  });
});

describe('inceleme bulguları (#129)', () => {
  let t: ReturnType<typeof tempDir>;
  beforeEach(() => {
    t = tempDir();
  });
  afterEach(() => t.cleanup());

  it('yalnız OS sandbox altında, salt okunur inceleme ya da analizde', () => {
    const on = { review: { verify_commands: true } };
    const ro = (role: string) => ({ workspaceMode: 'readonly', role });
    expect(verifyEligible(on, ro('review'), { sandbox: 'native' })).toBe(true);
    expect(verifyEligible(on, ro('analysis'), { sandbox: 'native' })).toBe(true);
    // Sandbox yok (Windows'ta cirak, Antigravity): komut verilmez, iş emrinde de listelenmez.
    expect(verifyEligible(on, ro('review'), { sandbox: 'none' })).toBe(false);
    expect(verifyEligible(on, ro('implementation'), { sandbox: 'native' })).toBe(false);
    expect(
      verifyEligible(on, { workspaceMode: 'shared', role: 'review' }, { sandbox: 'native' }),
    ).toBe(false);
    expect(verifyEligible({ review: {} }, ro('review'), { sandbox: 'native' })).toBe(false);
  });

  it('metakarakterli test_command listeye girmez', () => {
    expect(verificationCommands(t.dir, 'npm test && rm -rf x')).toEqual([]);
    expect(verificationCommands(t.dir, 'make verify')).toEqual(['make verify']);
  });

  it('anahtar yalnız yerel yapılandırmadan açılır', () => {
    writeFileSync(
      join(t.dir, 'anafor.config.json'),
      JSON.stringify({ review: { verify_commands: true } }),
    );
    expect(loadConfig(t.dir).review.verify_commands).toBe(false);
    mkdirSync(join(t.dir, '.anafor'), { recursive: true });
    writeFileSync(
      join(t.dir, '.anafor', 'config.json'),
      JSON.stringify({ review: { verify_commands: true } }),
    );
    expect(loadConfig(t.dir).review.verify_commands).toBe(true);
  });

  it('yazım tespiti: yeni dosya ve zaten değişmiş dosyaya yeniden yazım', () => {
    const g = (...a: string[]) => execFileSync('git', a, { cwd: t.dir, stdio: 'ignore' });
    g('init', '-q');
    g('config', 'user.email', 't@example.com');
    g('config', 'user.name', 't');
    writeFileSync(join(t.dir, 'a.txt'), '1');
    g('add', '.');
    g('commit', '-qm', 'i');
    writeFileSync(join(t.dir, 'a.txt'), '2'); // incelemeden önce değişmiş
    const before = new Set(gitStatusLines(t.dir));
    expect(gitStatusLines(t.dir)!.filter((l) => !before.has(l))).toEqual([]);
    writeFileSync(join(t.dir, 'a.txt'), '3');
    mkdirSync(join(t.dir, '__snapshots__'));
    writeFileSync(join(t.dir, '__snapshots__', 'x.snap'), 's');
    const changed = gitStatusLines(t.dir)!.filter((l) => !before.has(l));
    expect(changed.some((l) => l.includes('a.txt'))).toBe(true);
    expect(changed.some((l) => l.includes('x.snap'))).toBe(true);
    expect(gitStatusLines(join(t.dir, '..', 'nope-' + Date.now()))).toBeNull();
  });
});
