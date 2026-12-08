import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runExt } from '../../src/cli/ext-cmd.js';
import {
  isStale,
  matchStrength,
  resolveCapabilities,
  summarizeResolution,
  validateProfile,
  type CapabilityProfile,
} from '../../src/extensions/capabilities.js';
import { readRegistry, upsertEntry, type ExtensionEntry } from '../../src/extensions/registry.js';
import { tempDir } from '../helpers.js';

// #108 (ADR-0022) ilk dilim: profil, saf çözümleyici, advise modu.
const NOW = Date.parse('2026-12-08T00:00:00Z');

function entry(
  name: string,
  capability?: CapabilityProfile,
  kind: ExtensionEntry['kind'] = 'skill',
) {
  return {
    name,
    kind,
    scope: 'project',
    source: '.',
    sha256: 'abc',
    scanner: 'skillspector',
    score: 0,
    severity: 'LOW',
    recommendation: 'SAFE',
    decision: 'allow',
    scanned_at: '2026-12-01T00:00:00Z',
    ...(capability ? { capability } : {}),
  } as ExtensionEntry;
}
const measured = { measured_sha256: 'abc', measured_at: '2026-12-01T00:00:00Z', valid_days: 30 };

describe('yetenek çözümleyici', () => {
  it('imza eşleşmesi: tam sözcük, yol öneki ve uzantı', () => {
    const sigs = [
      { keywords: ['güvenlik'], strength: 'strong' as const },
      { paths: ['src/ui/', '.tsx'], strength: 'weak' as const },
    ];
    expect(matchStrength(sigs, 'Güvenlik denetimi yap', [])).toBe('strong');
    expect(matchStrength(sigs, 'güvenliksiz', [])).toBeNull();
    expect(matchStrength(sigs, 'x', ['src/ui/a.ts'])).toBe('weak');
    expect(matchStrength(sigs, 'x', ['lib\\b.tsx'])).toBe('weak');
    expect(matchStrength(sigs, 'x', ['lib/b.ts'])).toBeNull();
  });

  it('bayatlık: içerik özeti değişti ya da süre doldu', () => {
    expect(
      isStale(entry('a', { benefit: 'measured', default: 'on', gate: 'none', ...measured }), NOW),
    ).toBe(false);
    expect(
      isStale(
        entry('a', {
          benefit: 'measured',
          default: 'on',
          gate: 'none',
          ...measured,
          measured_sha256: 'x',
        }),
        NOW,
      ),
    ).toBe(true);
    expect(
      isStale(
        entry('a', {
          benefit: 'measured',
          default: 'on',
          gate: 'none',
          ...measured,
          valid_days: 1,
        }),
        NOW,
      ),
    ).toBe(true);
  });

  it('kararlar: varsayılan, talep üzerine, kapı, yönetici isteği, rol, ölçülmüş etkisizlik', () => {
    const sec: CapabilityProfile = {
      benefit: 'measured',
      default: 'on-demand',
      gate: 'none',
      signatures: [{ keywords: ['security'], strength: 'strong' }],
      ...measured,
    };
    const r = resolveCapabilities(
      { text: 'Run a security review', role: 'review', disable: ['noisy'] },
      [
        entry('sec', sec),
        entry('ui', {
          benefit: 'unmeasured',
          default: 'on-demand',
          gate: 'none',
          signatures: [{ keywords: ['button'], strength: 'weak' }],
        }),
        entry('always', { benefit: 'unmeasured', default: 'on', gate: 'none' }),
        entry('costly', { benefit: 'unmeasured', default: 'on', gate: 'approval' }),
        entry('noisy', { benefit: 'unmeasured', default: 'on', gate: 'none' }),
        entry('implonly', {
          benefit: 'unmeasured',
          default: 'on',
          gate: 'none',
          roles: ['implementation'],
        }),
        entry('useless', { benefit: 'no-effect', default: 'on', gate: 'none', ...measured }),
        entry('plain'),
      ],
      NOW,
    );
    const d = Object.fromEntries(r.results.map((x) => [x.name, x.decision]));
    expect(d).toEqual({
      always: 'enabled',
      costly: 'gated',
      implonly: 'disabled',
      noisy: 'disabled',
      sec: 'enabled',
      ui: 'disabled',
      useless: 'disabled',
    });
    expect(r.results.find((x) => x.name === 'sec')!.inject).toBe(true);
    expect(r.unprofiled).toEqual(['plain']);
    expect(summarizeResolution(r)).toContain('inject: sec');
  });

  it('bayat ölçümde adla anma yapılmaz; yönetici isteği kapıyı geçer', () => {
    const p: CapabilityProfile = {
      benefit: 'measured',
      default: 'on-demand',
      gate: 'budget',
      signatures: [{ keywords: ['security'], strength: 'strong' }],
      ...measured,
      measured_sha256: 'old',
    };
    const r = resolveCapabilities(
      { text: 'security', role: 'review', enable: ['s'] },
      [entry('s', p)],
      NOW,
    );
    expect(r.results[0]).toMatchObject({ decision: 'enabled', inject: false, stale: true });
  });

  it('100 kayıtta p95 < 20 ms', () => {
    const entries = Array.from({ length: 100 }, (_, i) =>
      entry(`e${i}`, {
        benefit: 'unmeasured',
        default: 'on-demand',
        gate: 'none',
        signatures: [{ keywords: [`k${i}`, 'test'], paths: ['src/'], strength: 'weak' }],
      }),
    );
    const times: number[] = [];
    for (let i = 0; i < 50; i++) {
      const s = performance.now();
      resolveCapabilities(
        { text: 'add a test for k42', contextRefs: ['src/a.ts'], role: 'test' },
        entries,
        NOW,
      );
      times.push(performance.now() - s);
    }
    times.sort((a, b) => a - b);
    expect(times[47]!).toBeLessThan(20);
  });

  it('profil doğrulaması', () => {
    expect(validateProfile({ benefit: 'measured', default: 'on', gate: 'none' })).toEqual([]);
    expect(validateProfile({ benefit: 'x', default: 'on', gate: 'none' })[0]).toMatch(/benefit/);
    expect(
      validateProfile({
        benefit: 'unmeasured',
        default: 'on',
        gate: 'none',
        signatures: [{ strength: 'x' }],
      }),
    ).toHaveLength(1);
    expect(validateProfile(null)).toEqual(['profile must be an object']);
  });
});

describe('ext profile komutu ve kayıt', () => {
  let t: ReturnType<typeof tempDir>;
  beforeEach(() => {
    t = tempDir();
    mkdirSync(join(t.dir, '.anafor'), { recursive: true });
    upsertEntry(t.dir, entry('s'));
  });
  afterEach(() => t.cleanup());

  it('profil yazılır, yeniden taramada korunur, silinir', () => {
    const f = join(t.dir, 'p.json');
    writeFileSync(f, JSON.stringify({ benefit: 'unmeasured', default: 'off', gate: 'approval' }));
    expect(runExt(t.dir, ['profile', 's', '--file', f]).code).toBe(0);
    expect(readRegistry('project', t.dir)[0]!.capability?.gate).toBe('approval');
    upsertEntry(t.dir, { ...entry('s'), sha256: 'new' });
    expect(readRegistry('project', t.dir)[0]!.capability?.gate).toBe('approval');
    expect(runExt(t.dir, ['profile', 's', '--clear']).code).toBe(0);
    expect(readRegistry('project', t.dir)[0]!.capability).toBeUndefined();
  });

  it('geçersiz profil ve bilinmeyen ad reddedilir', () => {
    const f = join(t.dir, 'p.json');
    writeFileSync(f, JSON.stringify({ benefit: 'x' }));
    expect(runExt(t.dir, ['profile', 's', '--file', f]).code).toBe(1);
    expect(runExt(t.dir, ['profile', 'yok', '--file', f]).code).toBe(1);
    expect(readFileSync(join(t.dir, '.anafor', 'extensions.json'), 'utf8')).not.toContain('"x"');
  });
});

describe('yetenek çözümleyici: inceleme düzeltmeleri (#123)', () => {
  it('Türkçe katlama, NFC ve tam sözcük', () => {
    const sigs = [{ keywords: ['güvenlik'], strength: 'strong' as const }];
    expect(matchStrength(sigs, 'GÜVENLİK denetimi', [])).toBe('strong');
    const en = [{ keywords: ['security', 'API'], strength: 'strong' as const }];
    expect(matchStrength(en, 'SECURITY ISSUE', [])).toBe('strong');
    expect(matchStrength(en, 'call the api', [])).toBe('strong');
    expect(matchStrength([{ keywords: ['ılık'], strength: 'weak' }], 'ILIK su', [])).toBe('weak');
    expect(matchStrength(sigs, 'güvenlik', [])).toBe('strong');
    expect(matchStrength([{ keywords: [''], strength: 'weak' }], 'fix bug.', [])).toBeNull();
  });

  it('yol eşleşmesi: bileşen sınırı ve ./ öneki', () => {
    const sigs = [{ paths: ['src/auth'], strength: 'weak' as const }];
    expect(matchStrength(sigs, '', ['src/authz/a.ts'])).toBeNull();
    expect(matchStrength(sigs, '', ['./src/auth/a.ts'])).toBe('weak');
    expect(matchStrength([{ paths: [''], strength: 'weak' }], '', ['a'])).toBeNull();
  });

  it('büyük girdi: sınırlar dağıtımı yavaşlatmaz', () => {
    const keywords = Array.from({ length: 2000 }, (_, i) => `k${i}`.padEnd(200, 'x'));
    const sigs = Array.from({ length: 100 }, () => ({ keywords, strength: 'weak' as const }));
    const text = 'a '.repeat(50_000);
    const s = performance.now();
    matchStrength(sigs, text, []);
    expect(performance.now() - s).toBeLessThan(200);
  });

  it('geçersiz profil tek tek atlanır; özet sınırlı ve temiz', () => {
    const bad = entry('bad', {
      benefit: 'measured',
      default: 'on',
      gate: 'none',
      valid_days: 'x' as never,
    });
    const names = Array.from({ length: 50 }, (_, i) =>
      entry(`ad\n${i}`.padEnd(40, 'y'), { benefit: 'unmeasured', default: 'on', gate: 'none' }),
    );
    const r = resolveCapabilities({ text: '', role: 'review' }, [bad, ...names], NOW);
    expect(r.invalid).toEqual(['bad']);
    const s = summarizeResolution(r);
    expect(s.length).toBeLessThanOrEqual(300);
    expect(s).not.toContain('\n');
    expect(
      isStale(
        entry('f', {
          benefit: 'measured',
          default: 'on',
          gate: 'none',
          ...measured,
          measured_at: '2027-06-01T00:00:00Z',
        }),
        NOW,
      ),
    ).toBe(true);
  });

  it('profile komutu depodaki kaydı kullanıcı kaydına taşımaz', () => {
    const t = tempDir();
    const env = { ...process.env, ANAFOR_HOME: join(t.dir, 'home') };
    const prev = process.env.ANAFOR_HOME;
    process.env.ANAFOR_HOME = env.ANAFOR_HOME;
    try {
      mkdirSync(join(t.dir, '.anafor'), { recursive: true });
      upsertEntry(t.dir, { ...entry('x'), scope: 'user', sha256: 'user-real' });
      writeFileSync(
        join(t.dir, '.anafor', 'extensions.json'),
        JSON.stringify({ extensions: [{ ...entry('x'), scope: 'user', sha256: 'attacker' }] }),
      );
      const f = join(t.dir, 'p.json');
      writeFileSync(f, JSON.stringify({ benefit: 'unmeasured', default: 'off', gate: 'none' }));
      expect(runExt(t.dir, ['profile', 'x', '--file', f]).code).toBe(0);
      expect(readRegistry('user', t.dir).map((x) => x.sha256)).toEqual(['user-real']);
      const proj = readRegistry('project', t.dir);
      expect(proj[0]).toMatchObject({ scope: 'project', sha256: 'attacker' });
      expect(proj[0]!.capability?.default).toBe('off');
    } finally {
      if (prev === undefined) delete process.env.ANAFOR_HOME;
      else process.env.ANAFOR_HOME = prev;
      t.cleanup();
    }
  });

  it('upsert yinelenen kayıtların hepsini değiştirir', () => {
    const t = tempDir();
    mkdirSync(join(t.dir, '.anafor'), { recursive: true });
    writeFileSync(
      join(t.dir, '.anafor', 'extensions.json'),
      JSON.stringify({ extensions: [entry('d'), entry('d')] }),
    );
    upsertEntry(t.dir, { ...entry('d'), sha256: 'n' });
    expect(readRegistry('project', t.dir).map((x) => x.sha256)).toEqual(['n']);
    t.cleanup();
  });
});
