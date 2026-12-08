import { spawnSync } from 'node:child_process';

/**
 * Yönetici birleştirme istisnası için doğrulanabilir GitHub verisi (#119, adım 1–2). Beyan alanları
 * (`repository`, `base_branch`, `commit_hash`, `ci_passed`) GitHub'dan okunan durumla
 * karşılaştırılır. Gerekli kontroller koda gömülmez: deponun kural kümelerinden (yoksa dal
 * korumasından) okunur ve her biri HEAD üzerinde `success` olmalıdır. Doğrulanamayan her durum
 * kapalı başarısızlıktır (ret).
 */

export type GhRunner = (args: string[]) => { code: number; stdout: string; stderr: string };

export const defaultGh: GhRunner = (args) => {
  const r = spawnSync('gh', args, { encoding: 'utf8', windowsHide: true, timeout: 30_000 });
  return { code: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? String(r.error ?? '') };
};

export interface MergeFacts {
  pr: number;
  state: string;
  base: string;
  head: string;
  required: string[];
  checks: Record<string, string>;
}

export interface MergeVerifyInput {
  repository?: string | undefined;
  base_branch?: string | undefined;
  commit_hash?: string | undefined;
  ci_passed?: boolean | undefined;
  pr_number?: number | undefined;
}

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

function json<T>(
  gh: GhRunner,
  args: string[],
): { ok: true; value: T } | { ok: false; error: string } {
  const r = gh(args);
  if (r.code !== 0) return { ok: false, error: (r.stderr || r.stdout).trim().slice(0, 200) };
  try {
    return { ok: true, value: JSON.parse(r.stdout) as T };
  } catch {
    return { ok: false, error: 'GitHub yanıtı JSON değil' };
  }
}

/** Zorunlu bir kontrol: ad ve (varsa) sabitlenmiş kaynak uygulama. */
export interface RequiredCheck {
  context: string;
  appId: number | null;
}

const BRANCH_SAFE = /^(?!.*\.\.)[A-Za-z0-9._/-]+$/;

/** Dalın zorunlu kontrolleri: kural kümeleri, yoksa dal koruması (kaynak uygulama dahil). */
export function requiredChecks(
  gh: GhRunner,
  repo: string,
  base: string,
): { ok: true; checks: RequiredCheck[] } | { ok: false; error: string } {
  const rules = json<
    {
      type?: string;
      parameters?: { required_status_checks?: { context?: string; integration_id?: number }[] };
    }[]
  >(gh, ['api', `repos/${repo}/rules/branches/${encodeURIComponent(base)}`]);
  if (!rules.ok) return rules;
  const out = new Map<string, RequiredCheck>();
  const add = (context: string | undefined, appId: number | undefined) => {
    if (context) out.set(`${context}\0${appId ?? ''}`, { context, appId: appId ?? null });
  };
  for (const r of Array.isArray(rules.value) ? rules.value : [])
    if (r.type === 'required_status_checks')
      for (const c of r.parameters?.required_status_checks ?? []) add(c.context, c.integration_id);
  if (!out.size) {
    const prot = json<{
      contexts?: string[];
      checks?: { context?: string; app_id?: number | null }[];
    }>(gh, [
      'api',
      `repos/${repo}/branches/${encodeURIComponent(base)}/protection/required_status_checks`,
    ]);
    if (prot.ok) {
      const pinned = new Set((prot.value.checks ?? []).map((c) => c.context));
      for (const c of prot.value.checks ?? []) add(c.context, c.app_id ?? undefined);
      for (const c of prot.value.contexts ?? []) if (!pinned.has(c)) add(c, undefined);
    }
  }
  return {
    ok: true,
    checks: [...out.values()].sort((a, b) => a.context.localeCompare(b.context)),
  };
}

interface CheckRun {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  app?: { id?: number } | null;
  check_suite?: { id?: number | null } | null;
}

/** HEAD üzerindeki tüm check-run'lar ve eski durumlar; sayfalanamayan fazlalık reddedilir. */
export function headRuns(
  gh: GhRunner,
  repo: string,
  sha: string,
): { ok: true; runs: CheckRun[]; statuses: Record<string, string> } | { ok: false; error: string } {
  const res = json<{ total_count?: number; check_runs?: CheckRun[] }>(gh, [
    'api',
    `repos/${repo}/commits/${sha}/check-runs?per_page=100&filter=all`,
  ]);
  if (!res.ok) return res;
  const runs = res.value.check_runs ?? [];
  if ((res.value.total_count ?? runs.length) > runs.length)
    return {
      ok: false,
      error: `HEAD'de ${res.value.total_count} çalıştırma var, ${runs.length} okunabildi; doğrulanamıyor`,
    };
  const st = json<{ statuses?: { context: string; state: string }[] }>(gh, [
    'api',
    `repos/${repo}/commits/${sha}/status`,
  ]);
  const statuses: Record<string, string> = {};
  if (st.ok) for (const s of st.value.statuses ?? []) statuses[s.context] ??= s.state;
  return { ok: true, runs, statuses };
}

/**
 * Bir zorunlu kontrolün sonucu (#134 H1, M1, M-a):
 * - kaynak uygulama sabitlenmişse yalnız o uygulamanın çalıştırmaları sayılır;
 * - çalıştırmalar `check_suite` (iş akışı çalıştırması) başına gruplanır; her grupta en son
 *   çalıştırma (`id`) esastır ve TÜM gruplar başarılı olmalıdır. Böylece PR dalına eklenen aynı
 *   adlı ikinci bir iş akışı (aynı uygulama, ör. GitHub Actions) başarısızlığı gölgeleyemez;
 *   aynı iş akışının meşru yeniden çalıştırması ise önceki başarısızlığın yerine geçer;
 * - en son çalıştırması tamamlanmamış grup beklemede sayılır;
 * - eski durum API'si yalnız uygulama sabitlenmemişse ve o adda check-run yoksa sayılır.
 */
export function checkResult(
  req: RequiredCheck,
  runs: CheckRun[],
  statuses: Record<string, string>,
): string {
  const named = runs.filter((r) => r.name === req.context);
  const mine = req.appId === null ? named : named.filter((r) => r.app?.id === req.appId);
  if (!mine.length) return req.appId === null ? (statuses[req.context] ?? 'missing') : 'missing';
  const latest = new Map<string, CheckRun>();
  for (const r of mine) {
    // Grup bilgisi yoksa her çalıştırma kendi grubudur (daha katı).
    const k = r.check_suite?.id != null ? `s${r.check_suite.id}` : `r${r.id}`;
    const cur = latest.get(k);
    if (!cur || r.id > cur.id) latest.set(k, r);
  }
  const heads = [...latest.values()];
  const pending = heads.find((r) => r.status !== 'completed');
  if (pending) return pending.status;
  const bad = heads.find((r) => r.conclusion !== 'success');
  return bad ? (bad.conclusion ?? 'none') : 'success';
}

/** Beyanı GitHub durumuyla karşılaştırır; ret nedenleri ve kayda girecek olgular. */
export function verifyMergeState(
  input: MergeVerifyInput,
  gh: GhRunner = defaultGh,
): { reasons: string[]; facts: MergeFacts | null } {
  const repo = input.repository ?? '';
  const base = input.base_branch ?? '';
  const n = input.pr_number;
  if (!Number.isInteger(n) || (n as number) <= 0)
    return {
      reasons: ['PR numarası (pr_number) gerekli; GitHub durumu doğrulanamıyor.'],
      facts: null,
    };
  if (!REPO.test(repo) || !BRANCH_SAFE.test(base))
    return { reasons: ['Depo ya da hedef dal biçimi geçersiz.'], facts: null };
  const head = (input.commit_hash ?? '').trim().toLowerCase();
  if (!/^[a-f0-9]{40}$/.test(head))
    return {
      reasons: [
        'commit_hash tam 40 karakterlik SHA olmalı; birleştirme `--match-head-commit` ile bu SHA’ya sabitlenir.',
      ],
      facts: null,
    };
  const pr = json<{
    state: string;
    baseRefName: string;
    headRefOid: string;
    isCrossRepository?: boolean;
  }>(gh, [
    'pr',
    'view',
    String(n),
    '--repo',
    repo,
    '--json',
    'state,baseRefName,headRefOid,isCrossRepository',
  ]);
  if (!pr.ok) return { reasons: [`GitHub PR durumu okunamadı: ${pr.error}`], facts: null };
  const reasons: string[] = [];
  const p = pr.value;
  if (p.state !== 'OPEN') reasons.push(`PR açık değil (${p.state}).`);
  if (p.baseRefName !== base)
    reasons.push(`Beyan edilen hedef dal '${base}', GitHub'da '${p.baseRefName}'.`);
  if (p.isCrossRepository) reasons.push('Çatal (fork) PR yönetici istisnası kapsamında değil.');
  if (p.headRefOid.toLowerCase() !== head)
    reasons.push(`Beyan edilen commit '${head}', PR HEAD'i '${p.headRefOid}'.`);
  const req = requiredChecks(gh, repo, base);
  if (!req.ok)
    return { reasons: [...reasons, `Zorunlu kontroller okunamadı: ${req.error}`], facts: null };
  if (!req.checks.length)
    reasons.push('Hedef dalda zorunlu kontrol tanımlı değil; CI doğrulanamıyor.');
  const runs = headRuns(gh, repo, p.headRefOid);
  if (!runs.ok)
    return { reasons: [...reasons, `HEAD kontrolleri okunamadı: ${runs.error}`], facts: null };
  const results = req.checks.map((c) => ({
    name: c.appId === null ? c.context : `${c.context}@app${c.appId}`,
    result: checkResult(c, runs.runs, runs.statuses),
  }));
  const failing = results.filter((r) => r.result !== 'success');
  if (failing.length)
    reasons.push(
      `Zorunlu kontroller HEAD üzerinde başarılı değil: ${failing.map((r) => `${r.name}=${r.result}`).join(', ')}.`,
    );
  if (input.ci_passed === true && failing.length)
    reasons.push('ci_passed beyanı GitHub ile çelişiyor.');
  return {
    reasons,
    facts: {
      pr: n as number,
      state: p.state,
      base: p.baseRefName,
      head: p.headRefOid,
      required: results.map((r) => r.name),
      checks: Object.fromEntries(results.map((r) => [r.name, r.result])),
    },
  };
}
