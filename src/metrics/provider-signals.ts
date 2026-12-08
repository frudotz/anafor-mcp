import { closeSync, openSync, readSync, statSync } from 'node:fs';

/**
 * Sağlayıcının ham akışından (iş dizinindeki `stdout.log`) doğrulanabilir ret olayları (#110).
 * İşçinin kendi beyanı değil, sağlayıcının ya da işletim sisteminin ürettiği sinyaller okunur:
 * - Codex: başarısız `command_execution` çıktısındaki hata kodları, başarısız MCP çağrıları.
 * - cirak (Claude Code): `result.permission_denials`.
 * - Antigravity: `result.denied_actions`, hatalı araç adımları.
 * Yalnız kurtarılmamış hatalar sayılır: aynı komut ya da araç adımı sonradan başarıyla yeniden
 * çalıştıysa o hata sayılmaz. `warning:` satırları (ör. git'in sandbox'ta okuyamadığı genel ayar
 * dosyası) yok sayılır. Serbest metin taranmaz.
 */
export type SignalClass = 'sandbox' | 'network' | 'approval' | 'mcp' | 'permission';
export type ProviderSignals = Partial<Record<SignalClass, number>>;

const OUTPUT_RULES: [SignalClass, RegExp][] = [
  ['sandbox', /\bEPERM\b|\bEACCES\b|Access is denied|Erişim engellendi|read-only file system/i],
  [
    'network',
    /\bENOTFOUND\b|\bEAI_AGAIN\b|\bECONNREFUSED\b|\bECONNRESET\b|getaddrinfo|network is unreachable/i,
  ],
  ['permission', /permission denied|operation not permitted/i],
];

const MAX_BYTES = 32 * 1024 * 1024;

function readCapped(path: string): string | null {
  try {
    const size = statSync(path).size;
    const fd = openSync(path, 'r');
    try {
      const len = Math.min(size, MAX_BYTES);
      const buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, 0);
      return buf.toString('utf8');
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

/** Komut çıktısının sınıfları; `warning:` satırları atılır. */
export function classifyOutput(text: string): SignalClass[] {
  const t = text
    .slice(0, 200_000)
    .split('\n')
    .filter((l) => !/^\s*warning:/i.test(l))
    .join('\n');
  const found = OUTPUT_RULES.filter(([, re]) => re.test(t)).map(([c]) => c);
  // "EPERM, Permission denied" tek bir sandbox reddidir; iki sınıfta sayılmaz.
  return found.includes('sandbox') ? found.filter((c) => c !== 'permission') : found;
}

/** Bir akış satırının sonucu: adım (komut, araç) ya da doğrudan sayılan ret. */
export type LineOutcome =
  | { kind: 'step'; key: string; failed: boolean; classes: SignalClass[] }
  | { kind: 'direct'; cls: SignalClass; count: number }
  | null;

export function lineOutcome(worker: string, ev: Record<string, unknown>): LineOutcome {
  if (worker === 'codex') {
    const item = ev.item as Record<string, unknown> | undefined;
    if (ev.type !== 'item.completed' || !item) return null;
    if (item.type === 'command_execution' && typeof item.command === 'string') {
      const failed = typeof item.exit_code === 'number' && item.exit_code !== 0;
      const out = typeof item.aggregated_output === 'string' ? item.aggregated_output : '';
      return {
        kind: 'step',
        key: `cmd:${item.command}`,
        failed,
        classes: failed ? classifyOutput(out) : [],
      };
    }
    if (item.type === 'mcp_tool_call') {
      const failed = item.status === 'failed';
      return {
        kind: 'step',
        key: `mcp:${String(item.server)}:${String(item.tool)}`,
        failed,
        classes: failed ? ['mcp'] : [],
      };
    }
    return null;
  }
  if (worker === 'cirak' || worker === 'claude-lite') {
    if (ev.type === 'result' && Array.isArray(ev.permission_denials))
      return { kind: 'direct', cls: 'approval', count: ev.permission_denials.length };
    return null;
  }
  if (worker === 'antigravity') {
    const r = ev.result as Record<string, unknown> | undefined;
    if (ev.event === 'result' && r && Array.isArray(r.denied_actions))
      return { kind: 'direct', cls: 'approval', count: r.denied_actions.length };
    const s = ev.step_update as Record<string, unknown> | undefined;
    if (
      ev.event === 'step_update' &&
      s?.step_type === 'tool' &&
      (s.state === 'ERROR' || s.state === 'DONE')
    ) {
      const info = s.tool_info as
        | { name?: unknown; args?: unknown; error?: { message?: unknown }; output?: unknown }
        | undefined;
      const failed = s.state === 'ERROR';
      const msg = [info?.error?.message, info?.output]
        .filter((x) => typeof x === 'string')
        .join('\n');
      return {
        kind: 'step',
        key: `tool:${String(info?.name)}:${JSON.stringify(info?.args ?? null)}`,
        failed,
        classes: failed ? classifyOutput(msg) : [],
      };
    }
  }
  return null;
}

/** Akış satırlarından kurtarılmamış ret sinyalleri. */
export function signalsFromLines(worker: string, lines: Iterable<string>): ProviderSignals {
  const last = new Map<string, SignalClass[] | null>();
  const out: ProviderSignals = {};
  for (const line of lines) {
    if (!line.startsWith('{')) continue;
    let o: LineOutcome;
    try {
      o = lineOutcome(worker, JSON.parse(line) as Record<string, unknown>);
    } catch {
      continue; // yarım satır
    }
    if (!o) continue;
    if (o.kind === 'direct') {
      if (o.count > 0) out[o.cls] = (out[o.cls] ?? 0) + o.count;
    } else last.set(o.key, o.failed ? o.classes : null);
  }
  for (const classes of last.values()) for (const c of classes ?? []) out[c] = (out[c] ?? 0) + 1;
  return out;
}

/** İşin ham akış dosyasından sinyaller. Dosya yoksa ya da okunamazsa null (ölçülemedi). */
export function extractSignals(worker: string, stdoutPath: string): ProviderSignals | null {
  const text = readCapped(stdoutPath);
  return text === null ? null : signalsFromLines(worker, text.split('\n'));
}
