import { spawnSync } from 'node:child_process';
import { hostname } from 'node:os';
import { mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appendChained,
  chainFiles,
  lockStale,
  processAlive,
  verifyChain,
} from '../../src/governance/audit-chain.js';
import { migrateFromOrchestrator } from '../../src/governance/migrate.js';
import { Store } from '../../src/store/store.js';
import { tempDir } from '../helpers.js';

// #119 adım 6: denetim kaydı hash zinciri.
describe('denetim kaydı zinciri', () => {
  let t: ReturnType<typeof tempDir>;
  let file: string;
  beforeEach(() => {
    t = tempDir();
    file = join(t.dir, 'operations.jsonl');
  });
  afterEach(() => t.cleanup());
  const lines = () => readFileSync(file, 'utf8').split('\n').filter(Boolean);

  it('ilk kayıt null, sonrakiler öncekinin özeti; sağlam zincir', () => {
    expect(appendChained(file, { n: 1 }).prev_sha256).toBeNull();
    expect(appendChained(file, { n: 2 }).prev_sha256).toMatch(/^[a-f0-9]{64}$/);
    appendChained(file, { n: 3 });
    expect(verifyChain(file)).toMatchObject({ records: 3, legacy: 0, chained: 3, broken: [] });
  });

  it('zincir öncesi kayıtlar kabul edilir; zincir sonuncudan başlar', () => {
    writeFileSync(file, JSON.stringify({ old: 1 }) + '\n' + JSON.stringify({ old: 2 }) + '\n');
    appendChained(file, { n: 1 });
    expect(verifyChain(file)).toMatchObject({ legacy: 2, chained: 1, broken: [] });
  });

  it('değiştirme, silme, araya zincirsiz ekleme ve bozuk satır görülür', () => {
    for (let i = 1; i <= 4; i++) appendChained(file, { n: i });
    const orig = lines();
    // değiştirme: 2. satır değişirse 3. satırın özeti tutmaz
    writeFileSync(
      file,
      [orig[0], orig[1]!.replace('"n":2', '"n":9'), orig[2], orig[3]].join('\n') + '\n',
    );
    expect(verifyChain(file).broken).toEqual([3]);
    // silme
    writeFileSync(file, [orig[0], orig[2], orig[3]].join('\n') + '\n');
    expect(verifyChain(file).broken).toEqual([2]);
    // araya zincirsiz kayıt
    writeFileSync(file, [orig[0], orig[1], '{"x":1}', orig[2], orig[3]].join('\n') + '\n');
    expect(verifyChain(file).broken).toEqual([3, 4]);
    // bozuk satır
    writeFileSync(file, [orig[0], 'bozuk', orig[1]].join('\n') + '\n');
    expect(verifyChain(file).broken).toEqual([2, 3]);
  });

  it('dosya yoksa boş rapor; bağlam alt dizinleri bulunur', () => {
    expect(verifyChain(file)).toMatchObject({ records: 0, broken: [] });
    mkdirSync(join(t.dir, 'bench'));
    appendChained(join(t.dir, 'bench', 'operations.jsonl'), { n: 1 });
    appendChained(file, { n: 1 });
    expect(
      chainFiles(t.dir).map((f) =>
        f
          .slice(t.dir.length + 1)
          .split('\\')
          .join('/'),
      ),
    ).toEqual(['bench/operations.jsonl', 'operations.jsonl']);
  });

  it('kilit kalkar; bayat kilit aşılır', () => {
    appendChained(file, { n: 1 });
    expect(() => readFileSync(`${file}.lock`)).toThrow();
    writeFileSync(`${file}.lock`, '');
    const old = new Date(Date.now() - 60_000);
    utimesSync(`${file}.lock`, old, old);
    appendChained(file, { n: 2 });
    expect(verifyChain(file).broken).toEqual([]);
    expect(readdirSync(t.dir).filter((n) => n.includes('.lock'))).toEqual([]);
    expect(lines().every((l) => !l.includes('chain_lock'))).toBe(true);
  });

  it('büyük dosyada son satır doğru bulunur (yalnız son kısım okunur)', () => {
    const big = Array.from({ length: 3000 }, (_, i) => JSON.stringify({ i, pad: 'x'.repeat(40) }));
    writeFileSync(file, big.join('\n') + '\n');
    appendChained(file, { n: 1 });
    expect(verifyChain(file)).toMatchObject({ legacy: 3000, chained: 1, broken: [] });
    // Son satır 64 KB'tan uzunsa parça büyütülür.
    appendChained(file, { long: 'y'.repeat(200_000) });
    appendChained(file, { n: 2 });
    expect(verifyChain(file).broken).toEqual([]);
  });
});

describe('göç ve zincir (#131 M1)', () => {
  let t: ReturnType<typeof tempDir>;
  afterEach(() => t.cleanup());

  it('zincirli kayda eski kayıtların göçü zinciri bozmaz', () => {
    t = tempDir();
    const store = new Store(t.dir);
    try {
      const file = join(store.paths.auditDir, 'operations.jsonl');
      mkdirSync(store.paths.auditDir, { recursive: true });
      appendChained(file, { n: 1 });
      appendChained(file, { n: 2 });
      const old = join(t.dir, '.orchestrator', 'audit');
      mkdirSync(old, { recursive: true });
      writeFileSync(join(old, 'operations.jsonl'), '{"old":1}\n{"old":2}\n');
      migrateFromOrchestrator(store);
      const r = verifyChain(file);
      expect(r).toMatchObject({ records: 4, chained: 4, broken: [] });
    } finally {
      store.close();
    }
  });
});

describe('kilit sahipliği (#131 L-a)', () => {
  const deadPid = () => {
    const r = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
    return r.pid!;
  };
  it('canlı yazıcının kilidi yavaş diye kırılmaz', () => {
    const me = { token: 't', pid: process.pid, host: hostname() };
    expect(lockStale(me, 5_000)).toBe(false);
    expect(lockStale(me, 29_000)).toBe(false);
    expect(lockStale(me, 31_000)).toBe(true); // askıda kalmış süreç
  });
  it('çökmüş yazıcının kilidi hemen devralınır', () => {
    expect(processAlive(process.pid)).toBe(true);
    const pid = deadPid();
    expect(processAlive(pid)).toBe(false);
    expect(lockStale({ token: 't', pid, host: hostname() }, 10)).toBe(true);
  });
  it('başka makinedeki sahip yalnız uzun sürede; okunamayan kilit kısa eşikte', () => {
    expect(lockStale({ token: 't', pid: 1, host: 'baska-makine' }, 5_000)).toBe(false);
    expect(lockStale(null, 1_000)).toBe(false);
    expect(lockStale(null, 3_000)).toBe(true);
  });
  it('çökmüş sahibin taze kilidi beklemeden aşılır', () => {
    const t = tempDir();
    try {
      const file = join(t.dir, 'operations.jsonl');
      writeFileSync(
        `${file}.lock`,
        JSON.stringify({ token: 'x', pid: deadPid(), host: hostname() }),
      );
      const t0 = Date.now();
      appendChained(file, { n: 1 });
      expect(Date.now() - t0).toBeLessThan(1_000);
      expect(readFileSync(file, 'utf8')).not.toContain('chain_lock');
    } finally {
      t.cleanup();
    }
  });
});
