import { m } from '../i18n/index.js';
import type { WorkerMetricsRow } from '../metrics/worker-metrics.js';

const v = (x: number | null, unit = '') => (x === null ? '-' : `${x}${unit}`);

/** `anafor metrics` çıktısı: her ölçüt ayrı sütun; biri diğerinin yerine geçmez. */
export function formatMetrics(rows: WorkerMetricsRow[]): string[] {
  if (!rows.length) return [m().metrics.none];
  const t = m().metrics;
  const out = [t.header(rows[0]!.cohort)];
  for (const r of rows) {
    const sig = Object.entries(r.signals)
      .map(([k, n]) => `${k} ${n}`)
      .join(' · ');
    out.push(
      `  ${(r.group === null ? r.worker : `${r.worker} · ${r.group}`).padEnd(12)} ${t.jobs(r.jobs)} · ${t.completion} ${v(r.completion_rate, '%')} · ${t.acceptance} ${v(r.acceptance_rate, '%')} · ${t.changes} ${v(r.changes_requested_rate, '%')} · ${t.autoCheck} ${v(r.auto_check_pass_rate, '%')}`,
    );
    out.push(
      `  ${''.padEnd(12)} M3 ${t.event} ${v(r.m3_event, '%')} (${r.m3_event_jobs}) · M3 ${t.declared} ${v(r.m3_declared, '%')} · ${t.duration} ${v(r.median_duration_s, ' s')} · ${t.tokens} ${v(r.median_input_tokens)}/${v(r.median_output_tokens)} · ${t.interventions} ${v(r.interventions_per_10)}${sig ? ` · ${sig}` : ''}`,
    );
    const src = Object.entries(r.failure_sources)
      .map(([k, n]) => `${k} ${n}`)
      .join(' · ');
    if (src) out.push(`  ${''.padEnd(12)} ${t.sources}: ${src}`);
  }
  return out;
}
