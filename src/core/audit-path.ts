import { join } from 'node:path';

/**
 * Denetim kaydı bağlamı (#110). Benchmark ve güvenlik testleri gerçek proje denetim kaydını
 * kirletmesin diye `ANAFOR_AUDIT_CONTEXT=bench|test` ile ayrı alt dizine yazılır.
 * Tanınmayan değerler yok sayılır (gerçek kayda yazılır): kayıt hiçbir zaman kaybolmaz.
 */
export const AUDIT_CONTEXTS = ['bench', 'test'] as const;
export type AuditContext = (typeof AUDIT_CONTEXTS)[number];

export function auditContext(env: NodeJS.ProcessEnv = process.env): AuditContext | null {
  const v = env.ANAFOR_AUDIT_CONTEXT;
  return (AUDIT_CONTEXTS as readonly string[]).includes(v ?? '') ? (v as AuditContext) : null;
}

/** `<auditDir>` ya da bağlam varsa `<auditDir>/<bağlam>`. */
export function auditDirFor(auditDir: string, env: NodeJS.ProcessEnv = process.env): string {
  const ctx = auditContext(env);
  return ctx ? join(auditDir, ctx) : auditDir;
}
