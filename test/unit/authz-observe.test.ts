import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  classifyText,
  collectWorkerAuthz,
  observeJob,
  recordJobObservation,
} from '../../src/governance/authz-observe.js';
import { auditDirFor } from '../../src/core/audit-path.js';
import type { JobState } from '../../src/core/states.js';
import { Store } from '../../src/store/store.js';
import { tempDir } from '../helpers.js';

// #110 A0: gözlem; davranış değişmez.
const job = (state: JobState, result: unknown, error: string | null = null) => ({
  id: 'j',
  worker: 'codex',
  role: 'implementation' as const,
  state,
  error,
  result,
});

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
    expect(classifyText('Rate limit: five_hour')).toEqual(['rate-limit']);
  });

  it('düzyazıdaki konu adları sınıf üretmez', () => {
    expect(
      classifyText('Updated permissions-cmd.ts; sandbox README; network-utils repo; anafor-mcp'),
    ).toEqual([]);
    expect(classifyText('EPERMX')).toEqual([]);
  });

  it('bitmemiş ve iptal edilen işler gözlenmez; sonuçsuz başarısızlık kesintidir', () => {
    expect(observeJob(job('running', null))).toBeNull();
    expect(observeJob(job('cancelled', null))).toBeNull();
    expect(
      observeJob(job('merged', { status: 'completed', blockers: ['EPERM'] }))?.classes,
    ).toEqual([]);
    expect(
      observeJob(job('needs_review', { status: 'partial', blockers: ['x'] }))?.classes,
    ).toEqual(['other']);
    expect(observeJob(job('failed', null, 'spawn EPERM'))).toMatchObject({
      status: 'failed',
      interrupted: true,
      classes: ['sandbox'],
    });
    // Özet düzyazısı sınıflandırılmaz.
    expect(
      observeJob(job('needs_review', { status: 'partial', summary: 'sandbox denied' }))?.classes,
    ).toEqual(['other']);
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

  it('M3 sonuçsuz başarısızlıkları da paydaya alır, negatif olmaz', () => {
    const jobs = [
      job('merged', { status: 'completed' }),
      job('failed', null, 'spawn EPERM'),
      job('failed', null, 'spawn EPERM'),
      job('running', null),
    ].map((j, i) => ({ ...j, id: `j${i}`, createdAt: new Date().toISOString() }));
    const fake = { listJobs: () => jobs } as unknown as Store;
    const [w] = collectWorkerAuthz(fake);
    expect(w).toMatchObject({ jobs: 3, completed: 1, interrupted: 2, authz_interrupted: 2 });
    expect(w!.m3).toBeCloseTo(33.3, 1);
    expect(w!.completion_rate).toBeCloseTo(33.3, 1);
  });

  it('gözlem kaydı test bağlamında ayrı dosyaya yazılır; hata işi etkilemez', () => {
    const prev = process.env.ANAFOR_AUDIT_CONTEXT;
    process.env.ANAFOR_AUDIT_CONTEXT = 'test';
    try {
      recordJobObservation(t.dir, job('needs_review', { status: 'partial', blockers: ['EPERM'] }));
      const f = join(auditDirFor(join(t.dir, '.anafor', 'audit')), 'authorizations.jsonl');
      expect(JSON.parse(readFileSync(f, 'utf8').trim())).toMatchObject({
        mode: 'observe',
        decision: 'provider-rejected',
        classes: ['sandbox'],
      });
      expect(existsSync(join(t.dir, '.anafor', 'audit', 'authorizations.jsonl'))).toBe(false);
      // Döngüsel sonuç nesnesi bile hata fırlatmaz.
      const cyc: Record<string, unknown> = { status: 'partial' };
      cyc.blockers = [cyc];
      expect(() => recordJobObservation(t.dir, job('needs_review', cyc))).not.toThrow();
    } finally {
      if (prev === undefined) delete process.env.ANAFOR_AUDIT_CONTEXT;
      else process.env.ANAFOR_AUDIT_CONTEXT = prev;
    }
  });
});
