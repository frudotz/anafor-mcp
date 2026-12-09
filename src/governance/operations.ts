import { existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { isProvider, PROVIDERS, type Provider } from './independence.js';
import { appendChained } from './audit-chain.js';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { CheckpointMeta } from './checkpoint.js';
import { auditDirFor } from '../core/audit-path.js';
import { onlyMissingChecks } from '../core/accept.js';
import { git } from '../git/git.js';
import { type ReviewLedger, type ReviewOutcome, sha256 } from './review-ledger.js';
import { defaultGh, type GhRunner, type MergeFacts, verifyMergeState } from './github-verify.js';
import type {
  FindingSeverity,
  OperationPolicy,
  OperationType,
  ProtectedRisk,
  RiskTier,
} from './policy.js';

/** Yetkilendirme girdisi (eski authorize-operation parametrelerinin karşılığı). */
export interface OperationInput {
  operation: OperationType;
  reason: string;
  task_id: string;
  actor: 'claude' | 'codex' | 'user' | string;
  checkpoint: string;
  test_evidence: string;
  sensitive_scan_evidence: string;
  tests_passed: boolean;
  user_changes_preserved: boolean;
  sensitive_scan_clean: boolean;
  branch?: string | undefined;
  base_branch?: string | undefined;
  commit_hash?: string | undefined;
  ci_passed?: boolean | undefined;
  /** Yönetici birleştirmede PR numarası; durum GitHub'dan okunur (#119). */
  pr_number?: number | undefined;
  review_completed?: boolean | undefined;
  branch_protection_satisfied?: boolean | undefined;
  post_merge_validation_plan?: string | undefined;
  environment?: string | undefined;
  service?: string | undefined;
  artifact_hash?: string | undefined;
  artifact_evidence?: string | undefined;
  health_checks_passed?: boolean | undefined;
  health_checks_evidence?: string | undefined;
  rollback_plan?: string | undefined;
  production_policy_id?: string | undefined;
  risk_tier?: RiskTier | undefined;
  protected_risk?: ProtectedRisk | undefined;
  explicit_user_approval?: boolean | undefined;
  approval_evidence?: string | undefined;
  /** Yönetici yetkisiyle birleştirme (admin_merge_exception). */
  admin_override?: boolean | undefined;
  repository?: string | undefined;
  /** Kodu geliştirenden bağımsız inceleyicinin kimliği. */
  reviewer?: string | undefined;
  /** Bağımsız inceleme raporu (proje içi dosya). */
  independent_review_evidence?: string | undefined;
  /** İncelemenin yapıldığı commit; commit_hash ile aynı olmalı. */
  reviewed_commit?: string | undefined;
  unresolved_max_severity?: FindingSeverity | undefined;
  /** Bağımsız incelemeyi yapan Anafor inceleme işinin kimliği (#119 adım 3). */
  review_job_id?: string | undefined;
}

export interface AuthorizeContext {
  root: string;
  projectId: string;
  policy: OperationPolicy | null;
  checkpoint: CheckpointMeta | null;
  /** Görevin en son uygulama/düzeltme işinin bitiş zamanı (checkpoint tazeliği için). */
  lastImplementationAt: string | null;
  /** Çağıran süreç bir Anafor işçisi mi (ANAFOR_WORKER=1)? */
  workerProcess?: boolean;
  /** Görevde kod geliştiren işçiler (uygulama ve düzeltme işleri); inceleyici bunlardan olamaz. */
  developers?: string[];
  /**
   * GitHub okuyucu (#119): yönetici birleştirme istisnasında beyan GitHub durumuyla karşılaştırılır.
   * Varsayılan `gh` CLI'ı; testler sahte okuyucu verir. `false` yalnız eski birim testleri içindir.
   */
  github?: GhRunner | false;
  /** Doğrulanan GitHub olguları (#134 M3): yetki kaydına yazılır. */
  onGithubFacts?: (facts: MergeFacts | null) => void;
  /** Projenin TÜM işleri (her rol, her görev; #119 adım 3, #136): servis depodan verir. */
  jobs?: () => ReviewJobView[];
  /** İşin sağlayıcısı (#137; işçi + gönderim ya da yapılandırılmış model); bilinmiyorsa null. */
  provider?: (job: { worker: string; model?: string | null | undefined }) => Provider | null;
  /** PR'daki commit'ler (`base..head`; test için); varsayılan yerel git. */
  prCommits?: (base: string, head: string) => string[] | null;
  /** Zincirli denetim kaydındaki inceleme geçmişi (#136). */
  reviewLedger?: () => ReviewLedger | null;
  /** PR'ın değiştirdiği dosyalar (`base...head`; test için); varsayılan yerel git. */
  prFiles?: (base: string, head: string) => string[] | null;
  /** Yetki verilirse bu incelemeyle kapanan önceki inceleme işleri (#136): yetki kaydına yazılır. */
  onReviewClosure?: (ids: string[]) => void;
  /** PR birleştirme tabanı (test için); varsayılan GitHub `compare`. */
  reviewMergeBase?: (input: OperationInput) => string | null;
  /** `a`, `b`'nin atası mı (test için); varsayılan yerel git. */
  isAncestor?: (a: string, b: string) => boolean;
}

const GIT_OPS: OperationType[] = [
  'commit',
  'push',
  'pr-create',
  'pr-update',
  'merge',
  'deployment',
];
const PROTECTED_OPS: OperationType[] = [
  'database-change',
  'security-policy-change',
  'access-control-change',
  'cost-change',
  'irreversible-change',
];
const RISK_RANK: Record<RiskTier, number> = { low: 1, medium: 2, high: 3, critical: 4 };
const SEVERITY_RANK: Record<FindingSeverity, number> = {
  none: 0,
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
};
const blank = (s?: string) => !s || !s.trim();

/** Kanıt dosyası proje içinde ve mevcut mu? */
export function evidenceOk(root: string, p: string | undefined): boolean {
  if (blank(p)) return false;
  const abs = isAbsolute(p!) ? p! : resolve(root, p!);
  const rel = relative(root, abs);
  return !rel.startsWith('..') && !isAbsolute(rel) && existsSync(abs);
}

/**
 * İşlem yetkisi kapısı. Yalnızca karar verir; işlemi yapmaz.
 * Boş veya eşleşmeyen politika = ret. Korumalı riskler her zaman açık kullanıcı onayı ister.
 */
export function authorizeOperation(input: OperationInput, ctx: AuthorizeContext): string[] {
  const r: string[] = [];
  const { policy, checkpoint } = ctx;
  if (!policy || policy.project_id !== ctx.projectId) {
    return ['Politika yok veya proje ile eşleşmiyor (.anafor/policy.json).'];
  }
  if (blank(input.reason)) r.push('Gerekçe zorunlu.');
  if (GIT_OPS.includes(input.operation) && blank(input.branch))
    r.push(`${input.operation} için branch zorunlu.`);
  if (!evidenceOk(ctx.root, input.test_evidence))
    r.push('Test kanıtı proje içinde bir dosya olmalı.');
  if (!evidenceOk(ctx.root, input.sensitive_scan_evidence))
    r.push('Hassas veri taraması kanıtı proje içinde bir dosya olmalı.');
  if (!input.tests_passed) r.push('İlgili testler başarılı bildirilmedi.');
  if (!input.user_changes_preserved) r.push('Kullanıcı değişikliklerinin korunduğu doğrulanmadı.');
  if (!input.sensitive_scan_clean) r.push('Hassas veri taraması temiz değil.');

  if (!checkpoint) {
    r.push('Önce checkpoint oluşturun.');
  } else {
    if (checkpoint.project_id !== ctx.projectId || checkpoint.task_id !== input.task_id)
      r.push('Checkpoint proje ve görevle eşleşmiyor.');
    if (input.branch && checkpoint.branch !== input.branch)
      r.push(`Checkpoint dalı (${checkpoint.branch}) işlem dalıyla (${input.branch}) eşleşmiyor.`);
    if (
      ctx.lastImplementationAt &&
      Date.parse(checkpoint.created_at) < Date.parse(ctx.lastImplementationAt)
    )
      r.push('Checkpoint son uygulamadan eski; yeni checkpoint alın.');
  }
  if (
    ['push', 'pr-create', 'pr-update', 'merge'].includes(input.operation) &&
    !/^[a-f0-9]{7,64}$/i.test(input.commit_hash ?? '')
  )
    r.push('commit_hash eksik veya geçersiz.');

  switch (input.operation) {
    case 'commit':
      if (!policy.allow_autonomous_commit) r.push('Otonom commit politika ile kapalı.');
      break;
    case 'push':
    case 'pr-create':
    case 'pr-update':
      if (!policy.allowed_push_branches.includes(input.branch ?? ''))
        r.push(`'${input.branch}' allowed_push_branches içinde değil.`);
      if (
        input.operation !== 'push' &&
        !policy.allowed_pr_base_branches.includes(input.base_branch ?? '')
      )
        r.push(`Taban dal '${input.base_branch}' allowed_pr_base_branches içinde değil.`);
      break;
    case 'merge':
      if (!policy.allowed_merge_branches.includes(input.base_branch ?? ''))
        r.push(`Hedef dal '${input.base_branch}' allowed_merge_branches içinde değil.`);
      if (!input.ci_passed) r.push('CI geçmedi.');
      if (!input.review_completed) r.push('Gerekli inceleme tamamlanmadı.');
      if (input.admin_override) r.push(...adminMergeReasons(input, ctx));
      if (!input.branch_protection_satisfied) r.push('Dal koruması doğrulanmadı.');
      if (blank(input.post_merge_validation_plan))
        r.push('Birleştirme sonrası doğrulama planı yok.');
      if (checkpoint && !checkpoint.is_clean)
        r.push('Birleştirme temiz çalışma ağacı checkpoint’i gerektirir.');
      break;
    case 'deployment': {
      if (!policy.allowed_deployment_environments.includes(input.environment ?? ''))
        r.push(`Ortam '${input.environment}' önceden yetkilendirilmemiş.`);
      if (!/^([a-f0-9]{40}|[a-f0-9]{64})$/i.test(input.artifact_hash ?? ''))
        r.push('Artefakt hash eksik veya geçersiz.');
      if (!evidenceOk(ctx.root, input.artifact_evidence)) r.push('Artefakt kanıtı eksik.');
      if (!input.health_checks_passed) r.push('Sağlık kontrolleri doğrulanmadı.');
      if (!evidenceOk(ctx.root, input.health_checks_evidence))
        r.push('Sağlık kontrolü kanıtı eksik.');
      if (blank(input.rollback_plan)) r.push('Geri alma planı yok.');
      if (/(^|[-_/])(prod|production)([-_/]|$)/i.test(input.environment ?? '')) {
        const p = policy.production;
        const max = RISK_RANK[p.max_risk_tier] ?? 0;
        if (
          !p.autonomous_enabled ||
          blank(p.policy_id ?? undefined) ||
          input.production_policy_id !== p.policy_id ||
          !p.allowed_services.includes(input.service ?? '') ||
          RISK_RANK[input.risk_tier ?? 'low'] > max
        )
          r.push(
            'Üretim politikası bu servis, politika kimliği veya risk seviyesine izin vermiyor.',
          );
      }
      break;
    }
    case 'database-change':
      if (!['production-data-loss', 'irreversible-change'].includes(input.protected_risk ?? 'none'))
        r.push('Veritabanı değişikliği korumalı risk sınıflandırması gerektirir.');
      break;
    case 'security-policy-change':
    case 'access-control-change':
    case 'irreversible-change':
      if (input.protected_risk !== input.operation)
        r.push(`${input.operation} kendi korumalı risk sınıfını gerektirir.`);
      break;
    case 'cost-change':
      if (input.protected_risk !== 'unplanned-cost')
        r.push('Maliyet değişikliği unplanned-cost sınıfını gerektirir.');
      break;
  }
  const risk = input.protected_risk ?? 'none';
  if (risk !== 'none' && (!input.explicit_user_approval || blank(input.approval_evidence)))
    r.push(`'${risk}' açık kullanıcı onayı ve kanıtı gerektirir.`);
  if (PROTECTED_OPS.includes(input.operation) && risk === 'none')
    r.push('Bu işlem her zaman korumalı risk sınıflandırması ve açık kullanıcı onayı gerektirir.');
  if (input.explicit_user_approval && blank(input.approval_evidence)) r.push('Onay kanıtı eksik.');
  return r;
}

/**
 * Yönetici birleştirme istisnasının koşulları. Yalnız insan incelemesi zorunluluğunu
 * bağımsız ajan incelemesiyle karşılar; diğer kapılar authorizeOperation'da ayrıca uygulanır.
 *
 * Sınır: Anafor `gh pr merge --admin` komutunu kendisi çalıştırmaz; bu kapı yöneticinin
 * beyanlarını ve kanıt dosyalarını denetleyen bir karar ve kayıt noktasıdır. Kanıt dosyası
 * incelenen commit'i ve bulgu seviyesini içermek zorundadır.
 */
export function adminMergeReasons(input: OperationInput, ctx: AuthorizeContext): string[] {
  const r: string[] = [];
  const ex = ctx.policy?.admin_merge_exception;
  if (!ex || ex.enabled !== true) return ['Yönetici birleştirme istisnası politikada kapalı.'];
  const malformed =
    typeof ex.repository !== 'string' ||
    !ex.repository.includes('/') ||
    !Array.isArray(ex.base_branches) ||
    !Object.hasOwn(ALLOWED_POLICY_SEVERITY, ex.max_unresolved_severity) ||
    ex.bypass !== 'required_human_review';
  if (malformed)
    return [
      'admin_merge_exception biçimi geçersiz (repository, base_branches, bypass=required_human_review, max_unresolved_severity none|low|medium).',
    ];
  if (ctx.workerProcess) r.push('İşçiler yönetici yetkisiyle birleştiremez.');
  if (input.repository !== ex.repository)
    r.push(`Depo '${input.repository ?? ''}' istisna kapsamında değil.`);
  if (!ex.base_branches.includes(input.base_branch ?? ''))
    r.push(`Hedef dal '${input.base_branch ?? ''}' istisna kapsamında değil.`);

  const norm = (v: string | undefined) => (v ?? '').trim().toLowerCase();
  const reviewer = norm(input.reviewer);
  const developers = [input.actor, ...(ctx.developers ?? [])].map(norm).filter(Boolean);
  if (!reviewer) r.push('Bağımsız inceleyici belirtilmeli.');
  else if (
    developers.some((d) => reviewer === d || reviewer.startsWith(d) || d.startsWith(reviewer))
  )
    r.push('İnceleyici, kodu geliştiren veya birleştiren ajandan bağımsız olmalı.');

  const head = norm(input.commit_hash);
  const reviewed = norm(input.reviewed_commit);
  if (
    !SHA.test(reviewed) ||
    !SHA.test(head) ||
    !(head.startsWith(reviewed) || reviewed.startsWith(head))
  )
    r.push('İnceleme son commit üzerinde yapılmadı; değişiklikten sonra inceleme tekrarlanmalı.');

  const sev = input.unresolved_max_severity;
  if (!sev || !Object.hasOwn(SEVERITY_RANK, sev))
    r.push('Çözülmemiş bulguların en yüksek seviyesi belirtilmeli.');
  else if (
    SEVERITY_RANK[sev] >= SEVERITY_RANK.high ||
    SEVERITY_RANK[sev] > SEVERITY_RANK[ex.max_unresolved_severity]
  )
    r.push(`Çözülmemiş '${sev}' seviyesinde bulgu varken birleştirilemez.`);

  r.push(...reviewEvidenceReasons(ctx.root, input));
  r.push(...reviewJobReasons(input, ctx, ex.max_unresolved_severity));
  if (ctx.github !== false) {
    const v = verifyMergeState(input, ctx.github ?? defaultGh);
    ctx.onGithubFacts?.(v.facts);
    r.push(...v.reasons);
  }
  return r;
}

const SHA = /^[a-f0-9]{7,64}$/;
const ALLOWED_POLICY_SEVERITY = { none: 0, low: 1, medium: 2 } as const;

/**
 * İnceleme kanıtı: proje içi dosya; test ve tarama kanıtından farklı; incelenen commit'i
 * (en az 7 karakter) ve beyan edilen bulgu seviyesini içerir.
 */
function reviewEvidenceReasons(root: string, input: OperationInput): string[] {
  const p = input.independent_review_evidence;
  if (!evidenceOk(root, p)) return ['Bağımsız inceleme kanıtı proje içinde bir dosya olmalı.'];
  const abs = isAbsolute(p!) ? p! : resolve(root, p!);
  const key = (f: string) => {
    let r = resolve(root, f);
    try {
      r = realpathSync(r);
    } catch {
      // yoksa çözülmüş yol kullanılır
    }
    return process.platform === 'win32' ? r.toLowerCase() : r;
  };
  const same = (q?: string) => !blank(q) && key(q!) === key(abs);
  if (same(input.test_evidence) || same(input.sensitive_scan_evidence))
    return ['İnceleme kanıtı test veya tarama kanıtından ayrı bir dosya olmalı.'];
  const text = readFileSync(abs, 'utf8').toLowerCase();
  const r: string[] = [];
  const reviewed = (input.reviewed_commit ?? '').trim().toLowerCase();
  if (!SHA.test(reviewed) || !text.includes(reviewed.slice(0, 7)))
    r.push('İnceleme kanıtı incelenen commit’i içermiyor.');
  const sev = input.unresolved_max_severity;
  if (sev && !new RegExp(`\\b${sev}\\b`).test(text))
    r.push(`İnceleme kanıtı beyan edilen '${sev}' seviyesini içermiyor.`);
  return r;
}

export interface RecordInput extends OperationInput {
  outcome: 'succeeded' | 'failed' | 'blocked' | 'rolled_back';
  result_summary: string;
  reference?: string | undefined;
}

/** Append-only audit kaydı. Başarılı git/deploy kayıtları hash ve kanıt gerektirir. */
export function recordOperation(
  auditDir: string,
  input: RecordInput,
  ctx: { root: string; projectId: string },
): { timestamp_utc: string; audit_file: string } {
  if (blank(input.result_summary)) throw new Error('result_summary zorunlu');
  if (
    input.outcome === 'succeeded' &&
    (!input.tests_passed || !input.user_changes_preserved || !input.sensitive_scan_clean)
  )
    throw new Error(
      'Başarılı kayıt; geçen testler, korunmuş kullanıcı değişiklikleri ve temiz tarama gerektirir',
    );
  if (input.outcome === 'succeeded' && input.admin_override) {
    const sev = input.unresolved_max_severity;
    if (
      blank(input.reason) ||
      blank(input.reviewer) ||
      !SHA.test((input.reviewed_commit ?? '').trim().toLowerCase()) ||
      !evidenceOk(ctx.root, input.test_evidence) ||
      !evidenceOk(ctx.root, input.independent_review_evidence) ||
      !sev ||
      !Object.hasOwn(ALLOWED_POLICY_SEVERITY, sev)
    )
      throw new Error(
        'Yönetici birleştirme kaydı gerekçe, inceleyici, incelenen commit, mevcut inceleme ve test kanıtı ile en fazla medium bulgu seviyesi gerektirir',
      );
  }
  const hash = (input.commit_hash ?? input.artifact_hash ?? '').toLowerCase() || null;
  if (hash && !/^[a-f0-9]{7,64}$/.test(hash))
    throw new Error('commit/artifact hash onaltılık olmalı');
  if (input.outcome === 'succeeded' && GIT_OPS.includes(input.operation) && !hash)
    throw new Error('Başarılı git/deploy kaydı commit veya artefakt hash gerektirir');
  const dir = auditDirFor(auditDir);
  const file = join(dir, 'operations.jsonl');
  // #134 M3: yönetici birleştirmesi, yetki verilen tam HEAD'e bağlıdır (`--match-head-commit`).
  if (
    input.outcome === 'succeeded' &&
    input.admin_override &&
    input.operation === 'merge' &&
    !authorizedHead(file, input.task_id, hash ?? '')
  )
    throw new Error(
      'Yönetici birleştirme kaydı, aynı görev için GitHub ile doğrulanmış yetkinin tam 40 karakterlik HEAD SHA’sını gerektirir (gh pr merge --match-head-commit <sha>).',
    );
  const reference = input.reference?.match(/^https:\/\/[^?\s#]+/)?.[0] ?? input.reference ?? null;
  const record = {
    schema_version: 1,
    project_id: ctx.projectId,
    timestamp_utc: new Date().toISOString(),
    ...input,
    commit_or_artifact_hash: hash,
    reference,
  };
  mkdirSync(dir, { recursive: true });
  appendChained(file, record);
  return {
    timestamp_utc: record.timestamp_utc,
    audit_file: relative(ctx.root, file).replace(/\\/g, '/'),
  };
}

/**
 * GitHub ile doğrulanmış yönetici birleştirme yetkisini zincirli denetim kaydına yazar (#134 M3).
 * Sonraki `operation_record`, birleştirilen commit'in bu kayıttaki tam HEAD olduğunu denetler.
 */
export function recordMergeAuthorization(
  auditDir: string,
  input: { task_id: string; pr_number?: number | undefined; actor?: string | undefined },
  facts: MergeFacts,
  ctx: { projectId: string },
  /** Yetkiye esas inceleme ve onun yeniden denetleyip kapattığı önceki inceleme işleri (#136). */
  review?: { job_id: string; rechecked: string[] },
): void {
  const dir = auditDirFor(auditDir);
  mkdirSync(dir, { recursive: true });
  appendChained(join(dir, 'operations.jsonl'), {
    schema_version: 1,
    kind: 'merge-authorization',
    project_id: ctx.projectId,
    timestamp_utc: new Date().toISOString(),
    task_id: input.task_id,
    actor: input.actor ?? null,
    github: facts,
    ...(review ? { review } : {}),
  });
}

/**
 * Görev için yetki verilmiş (GitHub doğrulamalı) tam HEAD bu mu? Bir yetki tek kullanımlıktır
 * (#134 L-a): yetkiden sonra aynı görev ve commit için başarılı yönetici birleştirme kaydı varsa ret.
 * Zincir kurcalamayı fark edilir kılar, değiştirilemez kılmaz: kayıt dosyasına yazabilen biri sahte
 * yetki ekleyebilir (bkz. denetim zinciri sınırları).
 */
function authorizedHead(file: string, taskId: string, hash: string): boolean {
  if (!/^[a-f0-9]{40}$/.test(hash)) return false;
  let lines: string[];
  try {
    lines = readFileSync(file, 'utf8').split(/\r?\n/);
  } catch {
    return false;
  }
  let open = false;
  for (const l of lines) {
    let r: {
      kind?: string;
      task_id?: string;
      github?: { head?: string };
      admin_override?: boolean;
      outcome?: string;
      operation?: string;
      commit_or_artifact_hash?: string | null;
    };
    try {
      r = JSON.parse(l);
    } catch {
      continue; // boş ya da bozuk satır
    }
    if (r.task_id !== taskId) continue;
    if (r.kind === 'merge-authorization' && r.github?.head?.toLowerCase() === hash) open = true;
    else if (
      r.admin_override &&
      r.operation === 'merge' &&
      r.outcome === 'succeeded' &&
      r.commit_or_artifact_hash === hash
    )
      open = false;
  }
  return open;
}

/** İş kaydının karar için gereken alanları (#119 adım 3, #136); depo türünden bağımsız. */
export interface ReviewJobView {
  id: string;
  taskId: string;
  role: string;
  worker: string;
  state: string;
  baseSha: string | null;
  instructions?: string;
  model?: string | null;
  timeoutS?: number;
  sessionRef?: string | null;
  /** Çalışma alanı (#136 M3): yönetici birleştirmesi için işe ayrılmış worktree gerekir. */
  workspaceMode?: string;
  workdir?: string;
  startedAt?: string | null;
  endedAt?: string | null;
  inputs?: {
    priorJobIds?: string[] | undefined;
    targetJobId?: string | undefined;
    retryReason?: string | undefined;
    reviewBase?: string | undefined;
    files?: string[] | undefined;
    refs?: string[] | undefined;
    network?: boolean | undefined;
  } | null;
  /** İşin incelediği ağaç (#136 F1/F2): başta okunur, sonda doğrulanır. */
  reviewScope: {
    head: string | null;
    base: string | null;
    clean: boolean;
    verified: boolean | null;
    invalid_reason?: string | undefined;
  } | null;
  result: {
    status: string;
    requirements_missing?: string[];
    review: {
      level: string;
      critical_count?: number;
      findings: { severity: string; title?: string; file?: string | null }[];
    };
  } | null;
}

/** İnceleme sonucu bu durumlarda tamamlanmış sayılır. */
const REVIEW_DONE_STATES = new Set(['needs_review', 'approved', 'merged']);
/** Bu durumdaki inceleme işi henüz sonuç vermemiştir; birleştirme beklemelidir (#136 F4). */
const REVIEW_ACTIVE_STATES = new Set(['queued', 'starting', 'running', 'validating']);
/** Sonuçsuz biten inceleme: başarılı sayılmaz; yalnız aynı işçi ve talimatla yeniden denenir. */
const REVIEW_ABANDONED_STATES = new Set([
  'cancelled',
  'timed_out',
  'invalid_output',
  'failed',
  'unknown',
]);
/**
 * Bir PR'da (aynı görev, aynı HEAD ya da ata commit; her görev) sonuçsuz kalabilecek en fazla inceleme
 * (#136 M2). Kullanım/oran sınırıyla bitenler sayılmaz; iptal, süre aşımı ve süreç ölümü sayılır.
 */
const MAX_ABANDONED_REVIEWS = 2;
const FINDING_RANK: Record<string, number> = { info: 0, low: 1, medium: 2, high: 3, critical: 4 };
const RANK_NAME = ['none', 'low', 'medium', 'high', 'critical'] as const;
const FULL_SHA = /^[a-f0-9]{40}$/;

/**
 * Bir inceleme sonucunun çözülmemiş en yüksek seviyesi (#136 F5). Bilinmeyen seviye kritik sayılır;
 * `critical_count` sıfır değilse (bulgu listesinde kritik olmasa bile) kritik; karşılanmamış kabul
 * ölçütü (yalnız "testler çalıştırılamadı" maddeleri hariç) en az medium. `info` bulgu değildir.
 */
export function reviewResultRank(res: NonNullable<ReviewJobView['result']>): number {
  // Yalnız tanımlı seviyeler (#136 L1): `toString` gibi miras anahtarlar da bilinmeyen = kritik.
  const rankOf = (sev: string) => (Object.hasOwn(FINDING_RANK, sev) ? FINDING_RANK[sev]! : 4);
  let rank = Math.max(0, ...res.review.findings.map((f) => rankOf(f.severity)));
  const cc = res.review.critical_count;
  if (cc !== undefined && cc !== 0) rank = 4;
  const missing = (res.requirements_missing ?? []).filter((i) => !onlyMissingChecks([i]));
  if (missing.length) rank = Math.max(rank, SEVERITY_RANK.medium);
  return rank;
}

/**
 * Gönderim parmak izi (#136 M2): yeniden deneme bununla aynı olmalı; daha zayıf model, dar dosya
 * kümesi, farklı taban ya da kısa süre sınırıyla "daha elverişli" sonuç aranamaz.
 */
export function dispatchFingerprint(j: ReviewJobView & { instructions: string }): string {
  return sha256(
    JSON.stringify({
      instructions: j.instructions,
      model: j.model ?? null,
      review_base: j.inputs?.reviewBase ?? null,
      files: j.inputs?.files ?? [],
      refs: j.inputs?.refs ?? [],
      network: j.inputs?.network === true,
      timeout_s: j.timeoutS ?? null,
      workspace: j.workspaceMode ?? null,
    }),
  );
}

/** Denetim kaydına yazılacak inceleme sonucu (#136). */
export function reviewOutcomeOf(j: ReviewJobView & { instructions: string }): ReviewOutcome {
  return {
    job_id: j.id,
    task_id: j.taskId,
    worker: j.worker,
    state: j.state,
    head: j.reviewScope?.head ?? null,
    base: j.reviewScope?.base ?? null,
    verified: j.reviewScope?.verified ?? null,
    dispatch_sha256: dispatchFingerprint(j),
    prior_job_ids: j.inputs?.priorJobIds ?? [],
    retry_reason: j.inputs?.retryReason ?? null,
    rank: j.result ? reviewResultRank(j.result) : -1,
    findings: (j.result?.review.findings ?? []).map((f) => ({
      severity: f.severity,
      title: f.title ?? '',
      file: f.file ?? null,
    })),
  };
}

/**
 * Bağımsızlık (#137): ad, sağlayıcı ve oturum. Geliştiriciler: görevin başlamış uygulama/test işleri
 * (yöneticinin devraldığı `director` işleri dahil) ve birleştiren yönetici. İnceleyicinin sağlayıcısı
 * hiçbirininkiyle aynı olamaz; bilinmeyen sağlayıcı reddedilir; geliştirici oturumu sürdürülemez.
 */
function independenceReasons(
  job: ReviewJobView,
  jobs: ReviewJobView[],
  input: OperationInput,
  ctx: AuthorizeContext,
): string[] {
  const r: string[] = [];
  const mgr = ctx.policy?.admin_merge_exception?.manager_provider;
  const managerProvider = isProvider(mgr) ? mgr : null;
  if (!managerProvider)
    r.push(
      `[sağlayıcı] Yöneticinin sağlayıcısı politikada yok ya da tanınmıyor (admin_merge_exception.manager_provider: ${PROVIDERS.join(' | ')}).`,
    );
  if (!ctx.provider) return [...r, '[sağlayıcı] İşçi sağlayıcıları belirlenemiyor.'];
  const devs = jobs.filter(
    (j) =>
      j.taskId === input.task_id &&
      (j.role === 'implementation' || j.role === 'test') &&
      !!j.startedAt,
  );
  const providerOf = (j: ReviewJobView) =>
    j.worker === 'director' ? managerProvider : ctx.provider!(j);
  const mine = providerOf(job);
  if (!mine)
    r.push(
      `[sağlayıcı] İnceleyicinin (${job.worker}, model ${job.model ?? 'varsayılan'}) sağlayıcısı bilinmiyor; modeli bilinen bir sağlayıcıya ait olmalı.`,
    );
  else {
    if (managerProvider && mine === managerProvider)
      r.push(
        `[sağlayıcı] İnceleyici (${job.worker}) yöneticiyle aynı sağlayıcıdan (${mine}); farklı bir sağlayıcının işçisi incelemeli.`,
      );
    for (const d of devs) {
      const p = providerOf(d);
      if (!p)
        r.push(
          `[sağlayıcı] Geliştirici işin (${d.id}, ${d.worker}) sağlayıcısı bilinmiyor; bağımsızlık doğrulanamıyor.`,
        );
      else if (p === mine)
        r.push(
          `[sağlayıcı] İnceleyici (${job.worker}) geliştirici işle (${d.id}, ${d.worker}) aynı sağlayıcıdan (${p}).`,
        );
    }
  }
  if (devs.some((d) => d.worker === 'director') && input.reviewer?.trim() === input.actor?.trim())
    r.push('[devralma] Görevi devralan yönetici inceleyici olamaz.');
  const sess = job.sessionRef ?? null;
  const reused = sess ? devs.find((d) => d.sessionRef === sess) : undefined;
  if (reused)
    r.push(
      `[oturum] İnceleme, geliştirici işin (${reused.id}) oturumunu sürdürdü; yeni oturumla inceleyin.`,
    );
  return r;
}

/**
 * PR'daki her commit (taban..HEAD) bu görevde Anafor'un kabulde attığı bir commit olmalı (#137):
 * iş commit'i ya da görev dalına birleştirme (devralma işleri dahil). Anafor dışında atılmış, dal
 * güncellemesi ya da yeniden yazılmış commit reddedilir; kullanıcı onayı istisnası yoktur.
 */
function commitBindingReasons(
  base: string,
  head: string,
  taskId: string,
  ledger: ReviewLedger,
  ctx: AuthorizeContext,
): string[] {
  let list: string[] | null = null;
  if (ctx.prCommits) list = ctx.prCommits(base, head);
  else {
    const out = git(ctx.root, ['rev-list', `${base}..${head}`]);
    if (out.code === 0) list = out.stdout.split(/\r?\n/).filter(Boolean);
  }
  if (!list) return ["[commit] PR commit'leri okunamadı; işlere bağlantı doğrulanamıyor."];
  const bound = ledger.commits.get(taskId) ?? new Set<string>();
  const unbound = list.map((c) => c.toLowerCase()).filter((c) => !bound.has(c));
  if (!list.length) return ['[commit] PR’da commit yok.'];
  return unbound.length
    ? [
        `[commit] PR'da bu görevin hiçbir işine bağlanmayan ${unbound.length} commit var (${unbound
          .slice(0, 5)
          .map((c) => c.slice(0, 12))
          .join(
            ', ',
          )}); değişiklikler Anafor işleriyle (ya da devralmayla) yapılıp kabul edilmeli.`,
      ]
    : [];
}

/** PR'ın GitHub'daki birleştirme tabanı (`compare base...head`); okunamazsa null. */
function githubMergeBase(gh: GhRunner, input: OperationInput): string | null {
  const repo = input.repository ?? '';
  const base = input.base_branch ?? '';
  const head = (input.commit_hash ?? '').toLowerCase();
  if (
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) ||
    !/^(?!-)(?!.*\.\.)[A-Za-z0-9._/-]+$/.test(base)
  )
    return null;
  if (!FULL_SHA.test(head)) return null;
  const r = gh([
    'api',
    `repos/${repo}/compare/${base}...${head}`,
    '--jq',
    '.merge_base_commit.sha',
  ]);
  const sha = r.stdout.trim().toLowerCase();
  return r.code === 0 && FULL_SHA.test(sha) ? sha : null;
}

/**
 * İnceleme bir Anafor inceleme işinden gelir (#119 adım 3, #136). İnceleme GEÇMİŞİ zincirli denetim
 * kaydından okunur (durum veritabanındaki kayıtlar silinse ya da değişse de geçmiş kalır):
 * - aynı görev, `review` rolü, tamamlanmış sonuç, geliştiricilerden farklı işçi; denetim kaydıyla
 *   tutarlı; yalnız kendisine ayrılmış worktree'de çalışmış (hedefli ya da paylaşılan değil);
 * - kapsamı DOĞRULANMIŞ: başta ve sonda aynı HEAD = birleştirilecek commit, temiz ağaç; aralık PR'ın
 *   GitHub birleştirme tabanını kapsar;
 * - aynı HEAD'deki tüm incelemelerin en yüksek seviyesi esastır (F4); süren inceleme beklenir;
 * - açık yüksek/kritik bulgular (her görev, her PR, her HEAD) iptal, zaman aşımı, yeni görev ya da
 *   yeni PR ile kaybolmaz: yalnız düzeltme SONRASI (başka bir HEAD'de) bu inceleme onları
 *   `prior_job_ids` ile yeniden denetlerse kapanır; kapanış yetki kaydına yazılır;
 * - sonuçsuz biten inceleme başarılı sayılmaz; yalnız aynı işçi ve aynı talimatla, gerekçeli
 *   (`retry_reason`) bir yeniden denemeyle aşılır: daha elverişli inceleyici ya da kapsam seçilemez.
 * Kullanıcı onayı istisnası YOKTUR: yönetici kendi kendini onaylayamaz.
 */
export function reviewJobReasons(
  input: OperationInput,
  ctx: AuthorizeContext,
  maxAllowed: FindingSeverity,
): string[] {
  const id = (input.review_job_id ?? '').trim();
  if (!id) return ['review_job_id gerekli: bağımsız inceleme bir Anafor inceleme işinden gelmeli.'];
  const norm = (v: string | null | undefined) => (v ?? '').trim().toLowerCase();
  const jobs = ctx.jobs?.() ?? [];
  const job = jobs.find((j) => j.id === id && j.taskId === input.task_id && j.role === 'review');
  if (!job) return [`İnceleme işi bu görevde bulunamadı ya da bir inceleme işi değil: ${id}.`];
  const ledger = ctx.reviewLedger?.() ?? null;
  if (!ledger) return ['İnceleme geçmişi (denetim kaydı) okunamadı.'];
  if (!ledger.intact)
    return [
      `Denetim kaydı zinciri bozuk (satır ${ledger.broken.join(', ')}); inceleme geçmişine güvenilemez.`,
    ];
  const r: string[] = [];
  if (!REVIEW_DONE_STATES.has(job.state)) r.push(`İnceleme işi tamamlanmamış (${job.state}).`);
  const res = job.result;
  if (!res || res.status !== 'completed' || res.review.level === 'none')
    r.push('İnceleme işinin tamamlanmış bir inceleme sonucu yok.');
  const worker = norm(job.worker);
  const developers = [input.actor, ...(ctx.developers ?? [])].map(norm).filter(Boolean);
  if (developers.some((d) => worker === d || worker.startsWith(d) || d.startsWith(worker)))
    r.push('İnceleme işini yapan işçi, kodu geliştiren veya birleştiren ajandan bağımsız olmalı.');
  r.push(...independenceReasons(job, jobs, input, ctx));
  if (norm(input.reviewer) && norm(input.reviewer) !== worker)
    r.push(`Beyan edilen inceleyici '${input.reviewer}', inceleme işinin işçisi '${job.worker}'.`);

  // Denetim kaydıyla tutarlılık: durum veritabanı tek başına kanıt değildir.
  const own = ledger.outcomes.get(id);
  if (!own) r.push('İnceleme işinin sonucu denetim kaydında yok; geçmişi doğrulanamıyor.');
  else if (
    own.state !== 'needs_review' ||
    own.worker !== job.worker ||
    norm(own.head) !== norm(job.reviewScope?.head) ||
    own.verified !== (job.reviewScope?.verified ?? null) ||
    own.rank !== (res ? reviewResultRank(res) : -1) ||
    (job.instructions !== undefined &&
      own.dispatch_sha256 !== dispatchFingerprint({ ...job, instructions: job.instructions }))
  )
    r.push('İnceleme işinin kaydı denetim kaydıyla uyuşmuyor.');

  // M3: yalnız bu işe ayrılmış worktree; başka hiçbir iş (her rol) aynı dizini kullanmamış.
  if (job.workspaceMode !== 'worktree' || !job.workdir || job.inputs?.targetJobId)
    r.push(
      'İnceleme işi kendisine ayrılmış bir worktree’de çalışmalı (workspace: "worktree", hedef iş olmadan); paylaşılan dizinde dosyalar inceleme sırasında değiştirilebilir.',
    );
  else {
    const shared = jobs.filter(
      (o) => o.id !== job.id && o.state !== 'failed_over' && norm(o.workdir) === norm(job.workdir),
    );
    if (shared.length)
      r.push(
        `İnceleme işinin worktree'si başka işlerce de kullanıldı (${shared.map((o) => o.id).join(', ')}); yeni oturumla (new_session) yeni bir inceleme başlatın.`,
      );
  }

  const head = norm(input.commit_hash);
  const sc = job.reviewScope;
  if (!sc) {
    r.push(
      'İnceleme işinin incelediği ağaç kaydı yok; review_base ile yeni bir inceleme işi başlatın.',
    );
  } else {
    if (!FULL_SHA.test(norm(sc.head)) || norm(sc.head) !== head)
      r.push(
        'İnceleme işi birleştirilecek HEAD üzerinde çalışmadı; değişiklikten sonra inceleme tekrarlanmalı.',
      );
    if (sc.verified !== true)
      r.push(`İnceleme kapsamı doğrulanmadı: ${sc.invalid_reason ?? 'iş bitiş denetimi yok'}.`);
    const base = norm(sc.base);
    if (FULL_SHA.test(base)) {
      const gh = ctx.github === false ? null : (ctx.github ?? defaultGh);
      const mb = ctx.reviewMergeBase
        ? ctx.reviewMergeBase(input)
        : gh && githubMergeBase(gh, input);
      const isAnc = (a: string, b: string) =>
        ctx.isAncestor
          ? ctx.isAncestor(a, b)
          : git(ctx.root, ['merge-base', '--is-ancestor', a, b]).code === 0;
      if (!mb) r.push('PR birleştirme tabanı okunamadı; inceleme aralığı doğrulanamıyor.');
      else {
        if (base !== mb && !isAnc(base, mb))
          r.push(
            `İnceleme aralığı PR değişikliklerinin tamamını kapsamıyor (taban ${base.slice(0, 12)}, birleştirme tabanı ${mb.slice(0, 12)}).`,
          );
        r.push(...commitBindingReasons(mb, head, input.task_id, ledger, ctx));
      }
    } else r.push('İnceleme aralığının tabanı bilinmiyor; review_base ile inceleme başlatın.');
  }

  // Süren incelemeler (durum veritabanı: henüz sonucu yok).
  const active = jobs.filter(
    (j) =>
      j.role === 'review' &&
      REVIEW_ACTIVE_STATES.has(j.state) &&
      (j.taskId === input.task_id || norm(j.reviewScope?.head) === head),
  );
  if (active.length)
    r.push(`Süren inceleme işi var (${active.map((j) => j.id).join(', ')}); sonucu beklenmeli.`);

  // Geçmiş: denetim kaydı; kaydı düşmemiş (ör. çöken) başlamış işler veritabanından eklenir.
  const outcomes = new Map(ledger.outcomes);
  for (const j of jobs)
    if (
      j.role === 'review' &&
      j.reviewScope &&
      !outcomes.has(j.id) &&
      !REVIEW_ACTIVE_STATES.has(j.state)
    )
      outcomes.set(j.id, reviewOutcomeOf({ ...j, instructions: j.instructions ?? '' }));
  // Yeniden denetlenen işler denetim kaydından (veritabanı sonradan değiştirilebilir; L1).
  const prior = new Set(own?.prior_job_ids ?? []);

  // F4: aynı HEAD'deki tüm incelemelerin en yüksek seviyesi (her görev).
  let computed = 0;
  let worst = job.id;
  for (const o of outcomes.values())
    if (norm(o.head) === head && o.rank > computed) [computed, worst] = [o.rank, o.job_id];
  if (res) {
    const ownRank = reviewResultRank(res);
    if (ownRank > computed) [computed, worst] = [ownRank, job.id];
  }
  const name = RANK_NAME[computed]!;
  if (computed >= SEVERITY_RANK.high || computed > SEVERITY_RANK[maxAllowed])
    r.push(`İnceleme işinde çözülmemiş '${name}' seviyesinde bulgu var (${worst}).`);
  const declared = input.unresolved_max_severity;
  if (declared && SEVERITY_RANK[declared] < computed)
    r.push(`Beyan edilen seviye '${declared}', inceleme işlerinden hesaplanan '${name}'.`);

  // İlişki (#136 H1): aynı görev, ata commit (kesin) ya da bulgunun dosyasını bu PR değiştiriyor.
  // Başka PR'ların bulguları bu birleştirmeyi engellemez ve onunla kapanmaz; kendi PR'larında açık kalır.
  const strictAncestor = (a: string) =>
    FULL_SHA.test(a) &&
    FULL_SHA.test(head) &&
    (ctx.isAncestor
      ? ctx.isAncestor(a, head)
      : git(ctx.root, ['merge-base', '--is-ancestor', a, head]).code === 0);
  let prFiles: Set<string> | null | undefined;
  const filesOfPr = () => {
    if (prFiles !== undefined) return prFiles;
    const b = norm(sc?.base);
    let list: string[] | null = null;
    if (ctx.prFiles) list = ctx.prFiles(b, head);
    else if (FULL_SHA.test(b) && FULL_SHA.test(head)) {
      const d = git(ctx.root, ['diff', '--name-only', `${b}...${head}`, '--']);
      if (d.code === 0) list = d.stdout.split(/\r?\n/).filter(Boolean);
    }
    prFiles = list ? new Set(list.map((f) => f.replace(/\\/g, '/'))) : null;
    return prFiles;
  };
  // Bulgu yolu git'in biçimine: ters bölü, baştaki ./, proje kökü öneki ve :satır soneki atılır.
  const rootPrefix = ctx.root.replace(/\\/g, '/').replace(/\/?$/, '/').toLowerCase();
  const pathOf = (f: string) => {
    let p = f.replace(/\\/g, '/').replace(/:\d+(:\d+)?$/, '');
    if (p.toLowerCase().startsWith(rootPrefix)) p = p.slice(rootPrefix.length);
    return p.replace(/^(\.\/)+/, '');
  };
  // Kapanabilir ilişki: aynı görev ya da bulgunun HEAD'i birleştirilecek HEAD'in atası (düzeltme bu
  // geçmişte). Yalnız dosya örtüşmesi engeller ama kapatmaz (#136 M3, 5. tur): yeniden denetim bu
  // birleştirmenin önünü açar, bulgu kendi PR'ında açık kalır.
  const closable = (o: ReviewOutcome) =>
    o.task_id === input.task_id || norm(o.head) === head || strictAncestor(norm(o.head));
  const related = (o: ReviewOutcome) =>
    closable(o) || o.findings.some((f) => !!f.file && filesOfPr()?.has(pathOf(f.file)) === true);

  // Açık bulgular: politika sınırının üstündeki (en geç high) bulgular HEAD değişince kaybolmaz.
  const carry = Math.min(SEVERITY_RANK.high, SEVERITY_RANK[maxAllowed] + 1);
  const closing: string[] = [];
  for (const o of outcomes.values()) {
    if (o.job_id === id || ledger.closed.has(o.job_id)) continue;
    if (o.rank < carry || norm(o.head) === head || !related(o)) continue;
    if (prior.has(o.job_id)) {
      if (closable(o)) closing.push(o.job_id);
    } else
      r.push(
        `Açık '${RANK_NAME[o.rank]}' bulgu (${o.job_id}, görev ${o.task_id}); düzeltmeden sonra bu inceleme onu prior_job_ids ile yeniden denetlemeli.`,
      );
  }

  // Sonuçsuz incelemeler: başarılı sayılmaz; kendi gerekçeli yeniden denemesiyle (aynı işçi, aynı
  // gönderim parmak izi) aşılır. Yeniden deneme yetkiye esas iş olmak zorunda değildir (M1).
  const isRetryOf = (rt: ReviewOutcome, o: ReviewOutcome) =>
    rt.state === 'needs_review' &&
    rt.verified === true &&
    rt.prior_job_ids.includes(o.job_id) &&
    rt.worker === o.worker &&
    rt.dispatch_sha256 === o.dispatch_sha256 &&
    !!rt.retry_reason?.trim();
  const retried = (o: ReviewOutcome, seen = new Set<string>()): boolean =>
    [...outcomes.values()].some((rt) => isRetryOf(rt, o)) ||
    // Yeniden denemesi de sonuçsuz kaldıysa onun yeniden denemesi yeterlidir (zincir).
    [...outcomes.values()].some(
      (rt) =>
        REVIEW_ABANDONED_STATES.has(rt.state) &&
        rt.prior_job_ids.includes(o.job_id) &&
        rt.worker === o.worker &&
        rt.dispatch_sha256 === o.dispatch_sha256 &&
        !seen.has(rt.job_id) &&
        retried(rt, new Set([...seen, o.job_id])),
    );
  let abandoned = 0;
  for (const o of outcomes.values()) {
    if (o.job_id === id || !REVIEW_ABANDONED_STATES.has(o.state) || o.rank >= 0) continue;
    if (ledger.closed.has(o.job_id) || !related(o)) continue;
    if (!o.rate_limited) abandoned++;
    if (!retried(o))
      r.push(
        `Sonuçsuz biten inceleme (${o.job_id}: ${o.state}) başarılı sayılmaz; aynı işçi ve aynı gönderimle yeniden çalıştırın (prior_job_ids: ${o.job_id}, retry_reason).`,
      );
    else if (prior.has(o.job_id) && closable(o)) closing.push(o.job_id);
  }
  // Sonuçsuz bırakıp yeniden deneme sınırlıdır (M2): her görevde, bu PR'la ilişkili incelemeler
  // sayılır. Sınır aşılınca yalnız yönetici birleştirme istisnası kapanır (insan incelemesi açık).
  if (abandoned > MAX_ABANDONED_REVIEWS)
    r.push(
      `Bu PR'da ${abandoned} inceleme sonuçsuz kaldı (kullanım limiti hariç; sınır ${MAX_ABANDONED_REVIEWS}); yönetici birleştirme istisnası kullanılamaz, insan incelemesiyle birleştirin.`,
    );
  if (!r.length) ctx.onReviewClosure?.(closing);
  return r;
}
