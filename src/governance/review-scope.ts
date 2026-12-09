import { git } from '../git/git.js';

/**
 * İnceleme işinin gerçekten incelediği ağaç (#136 F1/F2). İş BAŞLARKEN (gönderimde değil) çalışma
 * alanından okunur, iş BİTİNCE yeniden denetlenir. Yönetici birleştirme kapısı yalnız `verified`
 * kapsamı kabul eder: başta ve sonda aynı HEAD, commit edilmemiş değişiklik yok, inceleme aralığı
 * (`base...head`) biliniyor. Böylece kanıt tam olarak incelenen commit'e bağlıdır; sonradan gelen
 * her commit kapsamı geçersiz kılar.
 */
export interface ReviewScope {
  /** İş başladığında çalışma alanının HEAD'i (tam SHA). */
  head: string | null;
  /** İncelenen aralığın tabanı (tam SHA); bilinmiyorsa null. */
  base: string | null;
  /** Tabanın kaynağı: `review_base` ref'i ya da hedef işin tabanı. */
  base_source: string | null;
  /** Başta commit edilmemiş değişiklik var mıydı (izlenmeyen .anafor/ dosyaları hariç)? */
  clean: boolean;
  dirty_count: number;
  /** Sonda aynı HEAD ve temiz ağaç doğrulandı mı? Doğrulanmadıysa null. */
  verified: boolean | null;
  /** Doğrulanmadıysa nedeni. */
  invalid_reason?: string;
}

const FULL_SHA = /^[a-f0-9]{40}$/;
/** `review_base` ref biçimi: bayrak olarak yorumlanamaz, aralık sözdizimi yok. */
export const REVIEW_BASE_SAFE = /^(?!-)(?!.*\.\.)[A-Za-z0-9._/-]{1,200}$/;

function rev(cwd: string, ref: string): string | null {
  const r = git(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  const sha = r.stdout.trim().toLowerCase();
  return r.code === 0 && FULL_SHA.test(sha) ? sha : null;
}

/** Commit edilmemiş değişiklik satırları (izlenmeyenler dahil; Anafor'un kendi dizini hariç). */
export function dirtyLines(cwd: string): string[] | null {
  const r = git(cwd, ['status', '--porcelain=v1', '-uall']);
  if (r.code !== 0) return null;
  return (
    r.stdout
      .split(/\r?\n/)
      .filter((l) => l.trim())
      // Yalnız izlenmeyen Anafor durum dosyaları; PR'ın izlenen .anafor/ dosyalarındaki değişiklik sayılır.
      .filter((l) => !/^\?\? "?\.anafor\//.test(l))
  );
}

/**
 * Başlangıç kapsamı. `reviewBase` (ör. `origin/main`) verilirse taban `merge-base(reviewBase, HEAD)`
 * olur; yoksa `fallbackBase` (hedefli incelemede hedef işin tabanı).
 */
export function captureReviewScope(
  workdir: string,
  reviewBase: string | undefined,
  fallbackBase: string | null,
): ReviewScope {
  const head = rev(workdir, 'HEAD');
  const dirty = dirtyLines(workdir);
  let base: string | null = null;
  let source: string | null = null;
  if (head && reviewBase && REVIEW_BASE_SAFE.test(reviewBase) && rev(workdir, reviewBase)) {
    const mb = git(workdir, ['merge-base', reviewBase, head]);
    const sha = mb.stdout.trim().toLowerCase();
    if (mb.code === 0 && FULL_SHA.test(sha)) {
      base = sha;
      source = reviewBase;
    }
  } else if (!reviewBase && fallbackBase && FULL_SHA.test(fallbackBase.toLowerCase())) {
    base = fallbackBase.toLowerCase();
    source = 'target';
  }
  return {
    head,
    base,
    base_source: source,
    clean: dirty !== null && dirty.length === 0,
    dirty_count: dirty?.length ?? -1,
    verified: null,
  };
}

/** Bitiş denetimi: HEAD aynı ve ağaç hâlâ temiz mi? */
export function confirmReviewScope(workdir: string, scope: ReviewScope): ReviewScope {
  const head = rev(workdir, 'HEAD');
  const dirty = dirtyLines(workdir);
  let reason: string | undefined;
  if (!scope.head) reason = 'başlangıç HEAD okunamadı';
  else if (!scope.clean) reason = `başta commit edilmemiş ${scope.dirty_count} değişiklik`;
  else if (!scope.base) reason = 'inceleme aralığının tabanı bilinmiyor';
  else if (head !== scope.head) reason = `HEAD iş sırasında değişti (${head ?? '?'})`;
  else if (dirty === null || dirty.length)
    reason = 'iş sırasında commit edilmemiş değişiklik oluştu';
  return {
    ...scope,
    verified: !reason,
    ...(reason ? { invalid_reason: reason } : {}),
  };
}

/** İnceleme aralığının dosya özeti (inceleyiciye gösterilir). */
export function scopeDiffStat(workdir: string, scope: ReviewScope): string {
  if (!scope.base || !scope.head) return '';
  const r = git(workdir, ['diff', '--stat', `${scope.base}...${scope.head}`, '--']);
  return r.code === 0 ? r.stdout.trim() : '';
}
