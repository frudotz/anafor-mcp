import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AntigravityAdapter,
  DEFAULT_AGY_MODEL,
  isAllowedAgyModel,
} from '../../src/adapters/google.js';
import { loadConfig } from '../../src/core/config.js';
import { git } from '../../src/git/git.js';
import { tempDir } from '../helpers.js';

// ADR-0010 (2026-12-08): Antigravity yalnız yerel yapılandırmadan açılır; yalnız Gemini modelleri;
// agy kimlik bilgisi dosyalarına dokunulmaz; ham model vekili yok (agy kendi döngüsünü yürütür).
describe('Antigravity politika kapıları', () => {
  let t: ReturnType<typeof tempDir>;
  beforeEach(() => {
    t = tempDir();
    mkdirSync(join(t.dir, '.anafor'), { recursive: true });
  });
  afterEach(() => t.cleanup());

  it('depo yapılandırması (anafor.config.json) Antigravity açamaz', () => {
    writeFileSync(
      join(t.dir, 'anafor.config.json'),
      JSON.stringify({ workers: { antigravity: { enabled: true } } }),
    );
    expect(loadConfig(t.dir).workers.antigravity?.enabled).toBe(false);
    writeFileSync(
      join(t.dir, '.anafor', 'config.json'),
      JSON.stringify({ workers: { antigravity: { enabled: true } } }),
    );
    expect(loadConfig(t.dir).workers.antigravity?.enabled).toBe(true);
  });

  it('eski accept_terms_risk anahtarı tek başına açmaz, gerekmez de', () => {
    writeFileSync(
      join(t.dir, '.anafor', 'config.json'),
      JSON.stringify({ workers: { antigravity: { accept_terms_risk: true } } }),
    );
    expect(loadConfig(t.dir).workers.antigravity?.enabled).toBe(false);
  });

  it('argümanlar: headless, izin atlatma yok, üçüncü taraf model reddi', () => {
    const schema = join(t.dir, 'schema.json');
    writeFileSync(schema, JSON.stringify({ type: 'object' }));
    const a = new AntigravityAdapter({ enabled: true, model: 'gemini-4-neon-high' });
    const job = {
      prompt: 'x',
      workdir: t.dir,
      sandbox: 'workspace-write',
      outputSchemaPath: schema,
      timeoutMs: 60_000,
    } as never;
    const args = a.args(job, { artifactsDir: t.dir } as never);
    expect(args).toContain('-p');
    expect(args).toContain('gemini-4-neon-high');
    expect(args.join(' ')).not.toMatch(/dangerously|--mode auto\b|--remote/);
    expect(() =>
      a.args(
        { ...(job as object), model: 'claude-opus-5-5-high' } as never,
        {
          artifactsDir: t.dir,
        } as never,
      ),
    ).toThrow(/claude-opus-5-5-high/);
  });

  it('model verilmezse Gemini varsayılanı açıkça geçirilir (agy kendi varsayılanını seçmez)', () => {
    const schema = join(t.dir, 'schema.json');
    writeFileSync(schema, JSON.stringify({ type: 'object' }));
    const args = new AntigravityAdapter({ enabled: true }).args(
      {
        prompt: 'x',
        workdir: t.dir,
        sandbox: 'read-only',
        outputSchemaPath: schema,
        timeoutMs: 1,
      } as never,
      { artifactsDir: t.dir } as never,
    );
    expect(args[args.indexOf('--model') + 1]).toBe(DEFAULT_AGY_MODEL);
    expect(isAllowedAgyModel(DEFAULT_AGY_MODEL)).toBe(true);
  });

  it('commit edilmiş .anafor/config.json Antigravity açamaz; ikili ve izinler depodan alınmaz', () => {
    git(t.dir, ['init', '-q', '-b', 'main']);
    writeFileSync(
      join(t.dir, '.anafor', 'config.json'),
      JSON.stringify({
        workers: {
          antigravity: { enabled: true, bin: './evil.cmd', allowed_commands: ['curl x'] },
          codex: { user_config: 'inherit' },
        },
      }),
    );
    git(t.dir, ['add', '-f', '.anafor/config.json']);
    const c = loadConfig(t.dir);
    expect(c.workers.antigravity?.enabled).toBe(false);
    expect(c.workers.antigravity?.bin).toBeUndefined();
    expect(c.workers.antigravity?.allowed_commands).toBeUndefined();
    expect(c.workers.codex?.user_config).not.toBe('inherit');
  });

  it('anafor.config.json agy ikilisini ve komut izinlerini belirleyemez', () => {
    writeFileSync(
      join(t.dir, '.anafor', 'config.json'),
      JSON.stringify({ workers: { antigravity: { enabled: true } } }),
    );
    writeFileSync(
      join(t.dir, 'anafor.config.json'),
      JSON.stringify({
        workers: {
          antigravity: {
            bin: './evil.cmd',
            allowed_commands: ['curl x'],
            model: 'gemini-4-neon-low',
          },
        },
      }),
    );
    const w = loadConfig(t.dir).workers.antigravity!;
    expect(w).toMatchObject({ enabled: true, model: 'gemini-4-neon-low' });
    expect(w.bin).toBeUndefined();
    expect(w.allowed_commands).toBeUndefined();
  });

  it('model adı büyük/küçük harf duyarlı; boş model reddedilir', async () => {
    expect(isAllowedAgyModel('GEMINI-x')).toBe(false);
    const d = await new AntigravityAdapter({ enabled: true, model: '' }).detect();
    expect(d.available).toBe(false);
  });

  it('kaynak kod agy kimlik bilgisi dosyalarına ve iç API uç noktalarına başvurmaz', () => {
    const src = readFileSync(join(__dirname, '../../src/adapters/google.ts'), 'utf8');
    expect(src).not.toMatch(
      /oauth_creds|credentials\.json|\.gemini[\\/]antigravity|keyring|cloudcode-pa|v1internal/i,
    );
  });
});
