import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { auditDirFor } from '../core/audit-path.js';
import { newId, nowIso } from '../core/ids.js';
import { acceptBaseline, baselineState } from '../governance/protected-state.js';

/** Yöneticinin bir pürüz nedeniyle süreli ve yol kısıtlı düzenleme izni. */
export interface Grant {
  grant_id: string;
  reason: string;
  paths: string[];
  task_id: string | null;
  created_at: string;
  expires_at: string;
}

export const MAX_GRANT_MINUTES = 30;
/** Görev devralma (takeover) izinleri için üst sınır. */
export const MAX_TAKEOVER_MINUTES = 240;

const grantsDir = (root: string) => join(root, '.anafor', 'grants');
function audit(root: string, record: object): void {
  // Benchmark ve test kayıtları ANAFOR_AUDIT_CONTEXT ile ayrı dizine yazılır (#110).
  const dir = auditDirFor(join(root, '.anafor', 'audit'));
  mkdirSync(dir, { recursive: true });
  appendFileSync(
    join(dir, 'interventions.jsonl'),
    JSON.stringify({ ts: nowIso(), ...record }) + '\n',
  );
}

export function createGrant(
  root: string,
  input: {
    reason: string;
    paths: string[];
    ttlMin: number;
    taskId?: string | null;
    kind?: 'intervene' | 'takeover';
  },
): Grant {
  if (!input.reason.trim()) throw new Error('Müdahale gerekçesi zorunlu');
  if (input.paths.length === 0) throw new Error('En az bir yol (glob) gerekli');
  const max = input.kind === 'takeover' ? MAX_TAKEOVER_MINUTES : MAX_GRANT_MINUTES;
  const ttl = Math.min(Math.max(input.ttlMin, 1), max);
  const now = Date.now();
  const grant: Grant = {
    grant_id: newId('G'),
    reason: input.reason,
    paths: input.paths.map((p) => p.replace(/\\/g, '/')),
    task_id: input.taskId ?? null,
    created_at: new Date(now).toISOString(),
    expires_at: new Date(now + ttl * 60_000).toISOString(),
  };
  mkdirSync(grantsDir(root), { recursive: true });
  writeFileSync(join(grantsDir(root), `${grant.grant_id}.json`), JSON.stringify(grant, null, 2));
  acceptBaseline(root, `grant ${grant.grant_id}`, [`.anafor/grants/${grant.grant_id}.json`]);
  audit(root, { event: 'intervene_start', ...grant });
  return grant;
}

export function endGrant(root: string, grantId: string, summary: string): Grant {
  const file = join(grantsDir(root), `${grantId}.json`);
  if (!existsSync(file)) throw new Error(`Müdahale izni bulunamadı: ${grantId}`);
  const grant = JSON.parse(readFileSync(file, 'utf8')) as Grant;
  rmSync(file);
  acceptBaseline(root, `grant end ${grantId}`, [`.anafor/grants/${grantId}.json`]);
  audit(root, { event: 'intervene_end', grant_id: grantId, summary });
  return grant;
}

/** Süresi dolmamış izinler; süresi dolanlar temizlenir ve audit'e yazılır. */
export function activeGrants(root: string, now = Date.now()): Grant[] {
  const dir = grantsDir(root);
  if (!existsSync(dir)) return [];
  const out: Grant[] = [];
  // Korunan durum (#110): temel kayıt varsa yalnız Anafor'un kendi yazdığı (özeti kayıtta olan)
  // grant'ler geçerlidir; dışarıdan bırakılan grant dosyası yok sayılır.
  // Bozuk temel kayıt: hiçbir grant geçerli değildir (fail-closed). Kayıt yoksa (ilk kullanım)
  // eski davranış sürer.
  const state = baselineState(root);
  if (state === 'corrupt') return [];
  const base = state === 'missing' ? null : state;
  const expired: string[] = [];
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.json'))) {
    try {
      const buf = readFileSync(join(dir, f));
      if (base) {
        const entry = base[`.anafor/grants/${f}`];
        if (!entry || entry.sha256 !== createHash('sha256').update(buf).digest('hex')) continue;
      }
      const g = JSON.parse(buf.toString('utf8')) as Grant;
      if (Date.parse(g.expires_at) > now) out.push(g);
      else {
        rmSync(join(dir, f), { force: true });
        expired.push(`.anafor/grants/${f}`);
        audit(root, { event: 'intervene_expired', grant_id: g.grant_id });
      }
    } catch {
      // bozuk dosya yok sayılır
    }
  }
  if (expired.length) acceptBaseline(root, 'grant expired', expired);
  return out;
}

export function recordViolation(root: string, record: object): void {
  audit(root, { event: 'director_violation', ...record });
}

/** İşçi korumasının (#107) engellediği ya da uyardığı çağrılar. */
export function recordWorkerViolation(root: string, record: object): void {
  audit(root, { event: 'worker_guard_violation', ...record });
}
