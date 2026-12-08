import type { ExtensionEntry } from './registry.js';

/**
 * Yetenek yönetim katmanı (#108, ADR-0022), ilk dilim: profil türü ve saf çözümleyici.
 *
 * Çözümleyici deterministiktir: LLM, ağ ya da dosya erişimi yoktur. Girdi görev metni, bağlam
 * yolları ve roldür; çıktı her yetenek için bir karar ve gerekçedir. Bu dilimde yalnız `advise`
 * modu vardır (iş olayına yazılır, davranış değişmez). `enforce`, ADR-0022'deki net yarar kuralı
 * benchmark ile doğrulanana kadar eklenmez.
 *
 * Ölçüm değerleri güncellenebilir varsayımlardır: ölçüldüğü içerik özeti (`measured_sha256`)
 * değişmiş ya da geçerlilik süresi dolmuşsa yarar "ölçülmemiş" sayılır ve karar temkinli tarafa
 * yuvarlanır (adla anma yapılmaz).
 */
export interface CapabilitySignature {
  /** Görev metninde geçen sözcükler (büyük/küçük harf duyarsız, tam sözcük). */
  keywords?: string[];
  /** Bağlam yollarıyla eşleşen önekler ya da uzantılar (ör. `src/ui/`, `.tsx`). */
  paths?: string[];
  strength: 'weak' | 'strong';
}

export interface CapabilityProfile {
  cost?: { context_tokens?: number; cost_factor?: number; ram_mb?: number; hook_ms?: number };
  benefit: 'unmeasured' | 'measured' | 'no-effect';
  signatures?: CapabilitySignature[];
  /** `on`: her işte açık; `off`: yalnız açık istekle; `on-demand`: imza eşleşirse. */
  default: 'on' | 'off' | 'on-demand';
  /** `budget` ve `approval` açılacak yeteneği kapıya düşürür (bu dilimde yalnız raporlanır). */
  gate: 'none' | 'budget' | 'approval';
  /** Rol kısıtı (boşsa tüm roller). */
  roles?: string[];
  measured_sha256?: string;
  measured_at?: string;
  valid_days?: number;
}

export interface ResolveInput {
  text: string;
  contextRefs?: string[];
  role: string;
  /** Yöneticinin açık isteği (çözümleyiciyi geçersiz kılar). */
  enable?: string[];
  disable?: string[];
}

export type CapabilityDecision = 'enabled' | 'disabled' | 'gated';

export interface CapabilityResult {
  name: string;
  kind: ExtensionEntry['kind'];
  decision: CapabilityDecision;
  reason: string;
  /** Prompt'a adıyla anma (≤ 40 token) önerilir mi? */
  inject: boolean;
  stale: boolean;
}

export interface Resolution {
  results: CapabilityResult[];
  /** Profili olmayan kayıtlar: davranışları değişmez. */
  unprofiled: string[];
}

const DAY = 86_400_000;

/** Ölçüm bayat mı? İçerik değiştiyse ya da geçerlilik süresi dolduysa. */
export function isStale(e: ExtensionEntry, now: number): boolean {
  const c = e.capability;
  if (!c || c.benefit === 'unmeasured') return false;
  if (!c.measured_sha256 || c.measured_sha256 !== e.sha256) return true;
  if (!c.measured_at) return true;
  const at = Date.parse(c.measured_at);
  if (Number.isNaN(at)) return true;
  return now - at > (c.valid_days ?? 90) * DAY;
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** En güçlü eşleşen imza: `strong`, `weak` ya da yok. */
export function matchStrength(
  sigs: CapabilitySignature[] | undefined,
  text: string,
  refs: string[],
): 'strong' | 'weak' | null {
  let best: 'strong' | 'weak' | null = null;
  for (const s of sigs ?? []) {
    const kw = (s.keywords ?? []).some((k) =>
      new RegExp(`(^|[^\\p{L}\\p{N}_])${escape(k)}($|[^\\p{L}\\p{N}_])`, 'iu').test(text),
    );
    const path = (s.paths ?? []).some((p) =>
      refs.some((r) => {
        const n = r.replace(/\\/g, '/');
        return p.startsWith('.') && !p.includes('/') ? n.endsWith(p) : n.startsWith(p);
      }),
    );
    if (!kw && !path) continue;
    if (s.strength === 'strong') return 'strong';
    best = 'weak';
  }
  return best;
}

/** Saf ve deterministik çözümleyici (ADR-0022). Sıra: kayıt sırası, sonra ada göre. */
export function resolveCapabilities(
  input: ResolveInput,
  entries: ExtensionEntry[],
  now = Date.now(),
): Resolution {
  const results: CapabilityResult[] = [];
  const unprofiled: string[] = [];
  const refs = input.contextRefs ?? [];
  const enable = new Set(input.enable ?? []);
  const disable = new Set(input.disable ?? []);
  const sorted = [...entries].sort((a, b) => a.name.localeCompare(b.name));
  for (const e of sorted) {
    const c = e.capability;
    if (!c) {
      unprofiled.push(e.name);
      continue;
    }
    const stale = isStale(e, now);
    const push = (decision: CapabilityDecision, reason: string, inject = false) =>
      results.push({ name: e.name, kind: e.kind, decision, reason, inject, stale });
    if (disable.has(e.name)) {
      push('disabled', 'manager disable');
      continue;
    }
    if (c.roles?.length && !c.roles.includes(input.role) && !enable.has(e.name)) {
      push('disabled', `role ${input.role} not in profile`);
      continue;
    }
    const m = matchStrength(c.signatures, input.text, refs);
    let want: boolean;
    let reason: string;
    if (enable.has(e.name)) {
      want = true;
      reason = 'manager enable';
    } else if (c.benefit === 'no-effect' && !stale) {
      want = false;
      reason = 'measured: no effect';
    } else if (c.default === 'on') {
      want = true;
      reason = 'default on';
    } else if (c.default === 'on-demand') {
      want = m !== null;
      reason = m ? `signature match (${m})` : 'no signature match';
    } else {
      want = false;
      reason = 'default off';
    }
    if (!want) {
      push('disabled', reason);
      continue;
    }
    if (c.gate !== 'none' && !enable.has(e.name)) {
      push('gated', `${reason}; gate ${c.gate}`);
      continue;
    }
    // Adla anma: güçlü eşleşme, ölçülmüş yarar ve bayat olmayan varsayım (yalnız skill).
    const inject = e.kind === 'skill' && m === 'strong' && c.benefit === 'measured' && !stale;
    push('enabled', reason, inject);
  }
  return { results, unprofiled };
}

/** İş olayı için kısa özet (≤ ~300 karakter). */
export function summarizeResolution(r: Resolution): string {
  const by = (d: CapabilityDecision) =>
    r.results.filter((x) => x.decision === d).map((x) => x.name + (x.stale ? '*' : ''));
  const parts = [
    `enabled: ${by('enabled').join(', ') || '-'}`,
    `disabled: ${by('disabled').join(', ') || '-'}`,
    `gated: ${by('gated').join(', ') || '-'}`,
  ];
  const inject = r.results.filter((x) => x.inject).map((x) => x.name);
  if (inject.length) parts.push(`inject: ${inject.join(', ')}`);
  return `advise · ${parts.join(' · ')}`;
}

const ENUMS = {
  benefit: ['unmeasured', 'measured', 'no-effect'],
  default: ['on', 'off', 'on-demand'],
  gate: ['none', 'budget', 'approval'],
} as const;

/** Profil doğrulaması (CLI ve kayıt okuma). Hata listesi boşsa geçerli. */
export function validateProfile(p: unknown): string[] {
  const errs: string[] = [];
  if (!p || typeof p !== 'object' || Array.isArray(p)) return ['profile must be an object'];
  const o = p as Record<string, unknown>;
  for (const [k, vals] of Object.entries(ENUMS))
    if (!(vals as readonly string[]).includes(String(o[k])))
      errs.push(`${k} must be one of ${vals.join('|')}`);
  if (o.signatures !== undefined) {
    if (!Array.isArray(o.signatures)) errs.push('signatures must be an array');
    else
      o.signatures.forEach((s, i) => {
        const x = s as Record<string, unknown>;
        if (x?.strength !== 'weak' && x?.strength !== 'strong')
          errs.push(`signatures[${i}].strength must be weak|strong`);
        for (const f of ['keywords', 'paths'])
          if (
            x?.[f] !== undefined &&
            !(Array.isArray(x[f]) && (x[f] as unknown[]).every((v) => typeof v === 'string'))
          )
            errs.push(`signatures[${i}].${f} must be a string array`);
      });
  }
  if (
    o.roles !== undefined &&
    !(Array.isArray(o.roles) && o.roles.every((r) => typeof r === 'string'))
  )
    errs.push('roles must be a string array');
  return errs;
}
