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
const BRANCH = /^[A-Za-z0-9._/-]+$/;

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

/** Dalın zorunlu kontrolleri: kural kümeleri, yoksa dal koruması. */
export function requiredChecks(
  gh: GhRunner,
  repo: string,
  base: string,
): { ok: true; checks: string[] } | { ok: false; error: string } {
  const rules = json<
    { type?: string; parameters?: { required_status_checks?: { context?: string }[] } }[]
  >(gh, ['api', `repos/${repo}/rules/branches/${base}`]);
  if (!rules.ok) return rules;
  const out = new Set<string>();
  for (const r of Array.isArray(rules.value) ? rules.value : [])
    if (r.type === 'required_status_checks')
      for (const c of r.parameters?.required_status_checks ?? []) if (c.context) out.add(c.context);
  if (!out.size) {
    const prot = json<{ contexts?: string[]; checks?: { context?: string }[] }>(gh, [
      'api',
      `repos/${repo}/branches/${base}/protection/required_status_checks`,
    ]);
    if (prot.ok) {
      for (const c of prot.value.contexts ?? []) out.add(c);
      for (const c of prot.value.checks ?? []) if (c.context) out.add(c.context);
    }
  }
  return { ok: true, checks: [...out].sort() };
}

/** HEAD üzerindeki kontrol sonuçları (aynı ada sahip en son çalıştırma; eski durum API'si dahil). */
export function headChecks(
  gh: GhRunner,
  repo: string,
  sha: string,
): { ok: true; checks: Record<string, string> } | { ok: false; error: string } {
  const runs = json<{
    check_runs?: { name: string; status: string; conclusion: string | null; started_at?: string }[];
  }>(gh, ['api', `repos/${repo}/commits/${sha}/check-runs?per_page=100`]);
  if (!runs.ok) return runs;
  const latest = new Map<string, { at: string; result: string }>();
  for (const c of runs.value.check_runs ?? []) {
    const at = c.started_at ?? '';
    const prev = latest.get(c.name);
    if (!prev || at > prev.at)
      latest.set(c.name, {
        at,
        result: c.status === 'completed' ? (c.conclusion ?? 'none') : c.status,
      });
  }
  const out: Record<string, string> = {};
  for (const [k, v] of latest) out[k] = v.result;
  const st = json<{ statuses?: { context: string; state: string }[] }>(gh, [
    'api',
    `repos/${repo}/commits/${sha}/status`,
  ]);
  if (st.ok) for (const s of st.value.statuses ?? []) out[s.context] ??= s.state;
  return { ok: true, checks: out };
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
  if (!REPO.test(repo) || !BRANCH.test(base))
    return { reasons: ['Depo ya da hedef dal biçimi geçersiz.'], facts: null };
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
  const head = (input.commit_hash ?? '').trim().toLowerCase();
  if (head.length < 7 || !p.headRefOid.toLowerCase().startsWith(head))
    reasons.push(`Beyan edilen commit '${head}', PR HEAD'i '${p.headRefOid.slice(0, 12)}'.`);
  const req = requiredChecks(gh, repo, base);
  if (!req.ok)
    return { reasons: [...reasons, `Zorunlu kontroller okunamadı: ${req.error}`], facts: null };
  if (!req.checks.length)
    reasons.push('Hedef dalda zorunlu kontrol tanımlı değil; CI doğrulanamıyor.');
  const runs = headChecks(gh, repo, p.headRefOid);
  if (!runs.ok)
    return { reasons: [...reasons, `HEAD kontrolleri okunamadı: ${runs.error}`], facts: null };
  const failing = req.checks.filter((c) => runs.checks[c] !== 'success');
  if (failing.length)
    reasons.push(
      `Zorunlu kontroller HEAD üzerinde başarılı değil: ${failing.map((c) => `${c}=${runs.checks[c] ?? 'yok'}`).join(', ')}.`,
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
      required: req.checks,
      checks: Object.fromEntries(req.checks.map((c) => [c, runs.checks[c] ?? 'missing'])),
    },
  };
}
