/**
 * İnceleyici bağımsızlığı (#137): ad değil, kararı veren modelin SAĞLAYICISI esastır.
 *
 * Sağlayıcı serbest metinden değil, adaptörden ve modelden belirlenir:
 * - sabit sağlayıcılı adaptörler (codex → openai, cirak → anthropic, gemini ve antigravity → google;
 *   antigravity yalnız `gemini-*` modellerini çalıştırır, ADR-0010);
 * - modele göre değişenler (opencode, local) yalnız modeli bilinen bir sağlayıcıya
 *   aitse tanınır; model yoksa ya da tanınmıyorsa sağlayıcı BİLİNMEZ ve kapı reddeder;
 * - `director` (yöneticinin devraldığı iş) yöneticinin sağlayıcısıdır (politika);
 * - `fake` (test adaptörü, hazır sonuç üretir) ve bilinmeyen işçiler hiçbir sağlayıcı sayılmaz:
 *   inceleyici olarak her zaman reddedilir.
 */
export const PROVIDERS = ['anthropic', 'openai', 'google'] as const;
export type Provider = (typeof PROVIDERS)[number];

export const isProvider = (v: unknown): v is Provider =>
  typeof v === 'string' && (PROVIDERS as readonly string[]).includes(v);

const MODEL_PROVIDER: [RegExp, Provider][] = [
  [/claude|anthropic|opus|sonnet|haiku/i, 'anthropic'],
  [/gemini|google/i, 'google'],
  [/gpt|openai|codex|(^|[/:-])o[1-9]([-.]|$)/i, 'openai'],
];

/** Model adından sağlayıcı; birden çok sağlayıcıya uyan ya da tanınmayan ad: null. */
export function modelProvider(model: string | null | undefined): Provider | null {
  if (!model?.trim()) return null;
  const hits = new Set(MODEL_PROVIDER.filter(([re]) => re.test(model)).map(([, p]) => p));
  return hits.size === 1 ? [...hits][0]! : null;
}

const FIXED: Record<string, Provider> = {
  codex: 'openai',
  cirak: 'anthropic',
  'claude-lite': 'anthropic',
  gemini: 'google',
  antigravity: 'google',
};
const BY_MODEL = new Set(['opencode', 'local']);

/**
 * İşin sağlayıcısı. `model`, işin gönderim modeli ya da işçinin yapılandırılmış varsayılanı.
 * Sabit adaptörde model başka bir sağlayıcıyı gösteriyorsa (ör. codex + claude) bilinmez sayılır.
 */
export function workerProvider(
  worker: string,
  model: string | null | undefined,
  managerProvider: Provider | null,
): Provider | null {
  if (worker === 'director') return managerProvider;
  const fixed = FIXED[worker];
  if (fixed) {
    const byModel = modelProvider(model);
    return model?.trim() && byModel !== null && byModel !== fixed ? null : fixed;
  }
  return BY_MODEL.has(worker) ? modelProvider(model) : null;
}
