import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  classifyText,
  collectWorkerAuthz,
  observeJob,
  recordObservation,
} from '../../src/governance/authz-observe.js';
import { auditDirFor } from '../../src/core/audit-path.js';
import { Store } from '../../src/store/store.js';
import { tempDir } from '../helpers.js';

// #110 A0: gözlem; davranış değişmez.
describe('sağlayıcı reddi sınıflandırması', () => {
  it('gerçek engel metinleri', () => {
    expect(classifyText('npm run check spawn EPERM nedeniyle başlatamadı')).toEqual(['sandbox']);
    expect(classifyText('Vitest fork havuzunda child worker başlatma hatası')).toEqual(['sandbox']);
    expect(classifyText('This command requires approval')).toEqual(['approval']);
    expect(classifyText('getaddrinfo ENOTFOUND registry.npmjs.org')).toEqual(['network']);
    expect(classifyText('cancelled: interactive approval is unavailable in exec mode')).toContain(
      'mcp',
    );
    expect(classifyText('Codex CLI bu ortamda bulunamadı')).toEqual(['tool-missing']);
    expect(classifyText('vitest aşamasında 8 test başarısız oldu')).toEqual(['task']);
    // Depo adı mcp sınıfına düşmez; EPERMX tam sözcük değil.
    expect(classifyText('anafor-mcp deposunda EPERMX')).toEqual([]);
  });

  it('tamamlanan işte sınıf yok; sınıfsız kesinti other', () => {
    const base = { id: 'j', worker: 'codex', role: 'implementation' as const, error: null };
    expect(
      observeJob({ ...base, result: { status: 'completed', blockers: ['EPERM'] } }).classes,
    ).toEqual([]);
    expect(
      observeJob({ ...base, result: { status: 'partial', blockers: ['bilinmez'] } }).classes,
    ).toEqual(['other']);
    expect(observeJob({ ...base, result: null, error: 'spawn EPERM' }).classes).toEqual([
      'sandbox',
    ]);
  });
});

describe('işçi raporu ve gözlem kaydı', () => {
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

  it('boş geçmiş', () => {
    expect(collectWorkerAuthz(store)).toEqual([]);
  });

  it('gözlem kaydı test bağlamında ayrı dosyaya yazılır', () => {
    const prev = process.env.ANAFOR_AUDIT_CONTEXT;
    process.env.ANAFOR_AUDIT_CONTEXT = 'test';
    try {
      recordObservation(t.dir, {
        job_id: 'j1',
        worker: 'codex',
        role: 'implementation',
        status: 'partial',
        classes: ['sandbox'],
      });
      const f = join(auditDirFor(join(t.dir, '.anafor', 'audit')), 'authorizations.jsonl');
      expect(existsSync(f)).toBe(true);
      expect(JSON.parse(readFileSync(f, 'utf8').trim())).toMatchObject({
        mode: 'observe',
        decision: 'provider-rejected',
        classes: ['sandbox'],
      });
      expect(existsSync(join(t.dir, '.anafor', 'audit', 'authorizations.jsonl'))).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.ANAFOR_AUDIT_CONTEXT;
      else process.env.ANAFOR_AUDIT_CONTEXT = prev;
    }
  });
});
