import type { ExtensionEntry } from './registry.js';

/**
 * Yetenek yönetim katmanı (#108), ilk dilim: profil türü ve saf çözümleyici.
 *
 * Çözümleyici deterministiktir: LLM, ağ ya da dosya erişimi yoktur. Girdi görev metni, bağlam
 * yolları ve roldür; çıktı her yetenek için bir karar ve gerekçedir. Bu dilimde yalnız `advise`
 * modu vardır (iş olayına yazılır, davranış değişmez). `enforce`, #108'deki net yarar kuralı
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
  /** Geçersiz profilli kayıtlar: atlanır. */
  invalid: string[];
}

const DAY = 86_400_000;

/** Girdi sınırları: depodan gelen profil dağıtımı yavaşlatamaz (#123 incelemesi). */
export const LIMITS = {
  signatures: 32,
  keywords: 64,
  paths: 64,
  keywordLength: 64,
  minKeywordLength: 2,
  text: 20_000,
  refs: 200,
  summary: 300,
} as const;

/** Karşılaştırma biçimi: NFC, Türkçe kurallı küçük harf, noktasız ı → i. */
// İ/I/ı/i birbirine eşlenir: Türkçe ve İngilizce anahtar sözcükler aynı metinde doğru eşleşir.
const fold = (s: string) => s.normalize('NFC').toLocaleLowerCase('tr').replace(/ı/g, 'i');
const WORD = /[\p{L}\p{M}\p{N}_]/u;

/** Ölçüm bayat mı? İçerik değiştiyse, süre dolduysa ya da tarih geçersiz/ileride ise. */
export function isStale(e: ExtensionEntry, now: number): boolean {
  const c = e.capability;
  if (!c || c.benefit === 'unmeasured') return false;
  if (!c.measured_sha256 || c.measured_sha256 !== e.sha256) return true;
  if (!c.measured_at) return true;
  const at = Date.parse(c.measured_at);
  if (Number.isNaN(at) || at > now) return true;
  const days = typeof c.valid_days === 'number' && c.valid_days > 0 ? c.valid_days : 90;
  return now - at > days * DAY;
}

/** Tam sözcük araması (düzenli ifade derlenmez; doğrusal tarama). */
function hasWord(text: string, word: string): boolean {
  for (let i = text.indexOf(word); i >= 0; i = text.indexOf(word, i + 1)) {
    const before = i === 0 ? '' : text[i - 1]!;
    const after = text[i + word.length] ?? '';
    if ((!before || !WORD.test(before)) && (!after || !WORD.test(after))) return true;
  }
  return false;
}

const normPath = (p: string) => fold(p.replace(/\\/g, '/').replace(/^(\.\/)+/, ''));

/** Yol imzası: `.uzantı` sonek; `dizin/` önek; diğerleri tam yol ya da yol bileşeni öneki. */
function pathMatches(pattern: string, ref: string): boolean {
  const p = normPath(pattern);
  const r = normPath(ref);
  if (!p) return false;
  if (p.startsWith('.') && !p.includes('/')) return r.endsWith(p);
  if (p.endsWith('/')) return r.startsWith(p);
  return r === p || r.startsWith(`${p}/`);
}

/** En güçlü eşleşen imza: `strong`, `weak` ya da yok. Girdiler sınırlarla kırpılır. */
export function matchStrength(
  sigs: CapabilitySignature[] | undefined,
  text: string,
  refs: string[],
): 'strong' | 'weak' | null {
  const t = fold(text.slice(0, LIMITS.text));
  const rs = refs.slice(0, LIMITS.refs);
  let best: 'strong' | 'weak' | null = null;
  for (const s of (sigs ?? []).slice(0, LIMITS.signatures)) {
    const kw = (s.keywords ?? [])
      .slice(0, LIMITS.keywords)
      .map(fold)
      .filter((k) => k.length >= LIMITS.minKeywordLength && k.length <= LIMITS.keywordLength)
      .some((k) => hasWord(t, k));
    const path =
      !kw && (s.paths ?? []).slice(0, LIMITS.paths).some((p) => rs.some((r) => pathMatches(p, r)));
    if (!kw && !path) continue;
    if (s.strength === 'strong') return 'strong';
    best = 'weak';
  }
  return best;
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Saf ve deterministik çözümleyici. Sıra: ad, sonra tür, sonra kapsam (kod birimi karşılaştırması;
 * yerel ayardan bağımsız). Geçersiz profiller tek tek atlanır (`invalid`).
 *
 * Not: yöneticinin `enable` isteği bu dilimde `gate` kapısını geçer (yalnız raporlanır). Uygulama
 * modunda `approval` kapısı yönetici isteğiyle geçilemeyecek; onay kullanıcıya aittir.
 */
export function resolveCapabilities(
  input: ResolveInput,
  entries: ExtensionEntry[],
  now = Date.now(),
): Resolution {
  const results: CapabilityResult[] = [];
  const unprofiled: string[] = [];
  const invalid: string[] = [];
  const refs = input.contextRefs ?? [];
  const enable = new Set(input.enable ?? []);
  const disable = new Set(input.disable ?? []);
  const sorted = [...entries].sort(
    (a, b) => cmp(a.name, b.name) || cmp(a.kind, b.kind) || cmp(a.scope, b.scope),
  );
  for (const e of sorted) {
    const c = e.capability;
    if (!c) {
      unprofiled.push(e.name);
      continue;
    }
    if (validateProfile(c).length) {
      invalid.push(e.name);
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
  return { results, unprofiled, invalid };
}

/** Olaya yazılacak ad: kontrol karakterleri temizlenir, uzunluk sınırlanır. */
const safeName = (s: string) =>
  // eslint-disable-next-line no-control-regex
  s.replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, 64);

/** İş olayı için kısa özet (en çok LIMITS.summary karakter). */
export function summarizeResolution(r: Resolution): string {
  const by = (d: CapabilityDecision) =>
    r.results.filter((x) => x.decision === d).map((x) => safeName(x.name) + (x.stale ? '*' : ''));
  const parts = [
    `enabled: ${by('enabled').join(', ') || '-'}`,
    `disabled: ${by('disabled').join(', ') || '-'}`,
    `gated: ${by('gated').join(', ') || '-'}`,
  ];
  const inject = r.results.filter((x) => x.inject).map((x) => safeName(x.name));
  if (inject.length) parts.push(`inject: ${inject.join(', ')}`);
  if (r.invalid.length) parts.push(`invalid: ${r.invalid.map(safeName).join(', ')}`);
  const out = `advise · ${parts.join(' · ')}`;
  return out.length > LIMITS.summary ? `${out.slice(0, LIMITS.summary - 1)}…` : out;
}

const ENUMS = {
  benefit: ['unmeasured', 'measured', 'no-effect'],
  default: ['on', 'off', 'on-demand'],
  gate: ['none', 'budget', 'approval'],
} as const;

const strArray = (v: unknown, max: number, minLen = 1) =>
  Array.isArray(v) &&
  v.length <= max &&
  v.every((x) => typeof x === 'string' && x.trim().length >= minLen && x.length <= 256);

/** Profil doğrulaması (CLI ve çözümleyici). Hata listesi boşsa geçerli. */
export function validateProfile(p: unknown): string[] {
  const errs: string[] = [];
  if (!p || typeof p !== 'object' || Array.isArray(p)) return ['profile must be an object'];
  const o = p as Record<string, unknown>;
  for (const [k, vals] of Object.entries(ENUMS))
    if (!(vals as readonly string[]).includes(String(o[k])))
      errs.push(`${k} must be one of ${vals.join('|')}`);
  if (o.signatures !== undefined) {
    if (!Array.isArray(o.signatures) || o.signatures.length > LIMITS.signatures)
      errs.push(`signatures must be an array of at most ${LIMITS.signatures}`);
    else
      o.signatures.forEach((s, i) => {
        const x = s as Record<string, unknown>;
        if (x?.strength !== 'weak' && x?.strength !== 'strong')
          errs.push(`signatures[${i}].strength must be weak|strong`);
        if (
          x?.keywords !== undefined &&
          !strArray(x.keywords, LIMITS.keywords, LIMITS.minKeywordLength)
        )
          errs.push(
            `signatures[${i}].keywords must be at most ${LIMITS.keywords} strings of ${LIMITS.minKeywordLength}+ characters`,
          );
        if (x?.paths !== undefined && !strArray(x.paths, LIMITS.paths))
          errs.push(`signatures[${i}].paths must be at most ${LIMITS.paths} non-empty strings`);
      });
  }
  if (o.roles !== undefined && !strArray(o.roles, 16)) errs.push('roles must be a string array');
  if (o.valid_days !== undefined && !(typeof o.valid_days === 'number' && o.valid_days > 0))
    errs.push('valid_days must be a positive number');
  if (o.measured_at !== undefined && Number.isNaN(Date.parse(String(o.measured_at))))
    errs.push('measured_at must be an ISO date');
  return errs;
}
