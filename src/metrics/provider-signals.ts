import { closeSync, openSync, readSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';

/**
 * Sağlayıcının ham akışından (iş dizinindeki `stdout.log`) doğrulanabilir ret olayları (#110).
 * İşçinin beyanı değil, sağlayıcının ya da işletim sisteminin ürettiği sinyaller okunur. Üç sağlayıcı
 * aynı modelle ölçülür: her araç ya da komut çağrısı bir ADIMDIR; adım başarısızsa çıktısı
 * sınıflandırılır, reddedildiyse `approval` sayılır. Yalnız KURTARILMAMIŞ adımlar sayılır: aynı
 * anahtarlı adım sonradan başarılı olduysa o hata sayılmaz.
 * - Codex: `command_execution` (exit_code, aggregated_output), `mcp_tool_call` (status).
 * - cirak (Claude Code): `tool_use` ↔ `tool_result` (is_error, içerik); `result.permission_denials`
 *   ilgili adımı reddedilmiş işaretler.
 * - Antigravity: `step_update` araç adımları (ERROR ya da çıktıdaki "exited with code N").
 * Adım anahtarı: araç adı + komutun ilk bayraktan önceki en çok üç sözcüğü (kabuk sarmalayıcısı
 * atılır); `npm test` ile `npm test -- --run` aynı, `npm run build` ile `npm run lint` farklıdır. `warning:` satırları yok sayılır.
 */
export type SignalClass = 'sandbox' | 'network' | 'approval' | 'mcp' | 'permission';
export type ProviderSignals = Partial<Record<SignalClass, number>>;

/** Ölçülebilen işçiler (ham akış biçimi bilinen). */
export const MEASURED_WORKERS: readonly string[] = ['codex', 'cirak', 'claude-lite', 'antigravity'];

// Hata kodları yalnız hata biçimlerinde (ör. test adlarında geçen "EACCES" sayılmaz).
const OUTPUT_RULES: [SignalClass, RegExp][] = [
  [
    'sandbox',
    /(?:Error:? |spawn |code: ')E(?:PERM|ACCES)\b|\bE(?:PERM|ACCES)[,:] |Access is denied|Erişim engellendi|read-only file system/i,
  ],
  [
    'network',
    /(?:getaddrinfo |connect |code: '|Error: )E(?:NOTFOUND|AI_AGAIN|CONNREFUSED|CONNRESET)\b|network is unreachable|fetch failed/i,
  ],
  ['permission', /permission denied|operation not permitted/i],
];

const DENIAL_RE =
  /requires approval|denied permission|permission to use \S+ (?:has been|was) denied|user (?:denied|rejected)/i;

/** Komut ya da araç çıktısının sınıfları; `warning:` satırları atılır. */
export function classifyOutput(text: string): SignalClass[] {
  const t = text
    .slice(0, 200_000)
    .split('\n')
    .filter((l) => !/^\s*warning:/i.test(l))
    .join('\n');
  const found = OUTPUT_RULES.filter(([, re]) => re.test(t)).map(([c]) => c);
  if (DENIAL_RE.test(t)) found.push('approval');
  // "EPERM, Permission denied" tek bir sandbox reddidir; iki sınıfta sayılmaz.
  return found.includes('sandbox') ? found.filter((c) => c !== 'permission') : found;
}

/** Adım anahtarı: kabuk sarmalayıcısı atılmış komutun ilk bayraktan önceki en çok üç sözcüğü. */
export function stepKey(tool: string, command: string | null): string {
  if (command === null) return tool;
  let c = command.trim();
  const wrap =
    /^(?:"[^"]*(?:pwsh|powershell|bash|cmd)(?:\.exe)?"|\S*(?:pwsh|powershell|bash|sh|cmd)(?:\.exe)?)\s+(?:-NoProfile\s+)?(?:-Command|-c|\/c|-lc)\s+(.*)$/is.exec(
      c,
    );
  if (wrap) c = wrap[1]!.trim().replace(/^['"]|['"]$/g, '');
  const words: string[] = [];
  for (const w of c.split(/\s+/)) {
    if (w.startsWith('-') || words.length === 3) break;
    words.push(w);
  }
  return `${tool}:${words.join(' ')}`;
}

interface StepState {
  key: string;
  classes: SignalClass[] | null;
}

/** Akış satırlarını adım durumlarına çeviren, sağlayıcıya özgü durum makinesi. */
export class SignalCollector {
  private readonly last = new Map<string, SignalClass[] | null>();
  private readonly pending = new Map<string, string>(); // cirak tool_use_id -> anahtar
  private readonly cirakKeys = new Map<string, string>();
  private fallbackApproval = 0;
  constructor(private readonly worker: string) {}

  private set(s: StepState) {
    this.last.set(s.key, s.classes);
  }

  line(line: string): void {
    if (!line.startsWith('{')) return;
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return; // yarım satır
    }
    if (this.worker === 'codex') this.codex(ev);
    else if (this.worker === 'cirak' || this.worker === 'claude-lite') this.cirak(ev);
    else if (this.worker === 'antigravity') this.agy(ev);
  }

  private codex(ev: Record<string, unknown>) {
    const item = ev.item as Record<string, unknown> | undefined;
    if (ev.type !== 'item.completed' || !item) return;
    if (item.type === 'command_execution' && typeof item.command === 'string') {
      const failed = typeof item.exit_code === 'number' && item.exit_code !== 0;
      const out = typeof item.aggregated_output === 'string' ? item.aggregated_output : '';
      this.set({
        key: stepKey('shell', item.command),
        classes: failed ? classifyOutput(out) : null,
      });
    } else if (item.type === 'mcp_tool_call') {
      const failed = item.status === 'failed';
      this.set({
        key: `mcp:${String(item.server)}:${String(item.tool)}`,
        classes: failed ? ['mcp'] : null,
      });
    }
  }

  private cirak(ev: Record<string, unknown>) {
    const content = (ev.message as { content?: unknown } | undefined)?.content;
    if (ev.type === 'assistant' && Array.isArray(content)) {
      for (const c of content as Record<string, unknown>[]) {
        if (c.type !== 'tool_use' || typeof c.id !== 'string') continue;
        const input = (c.input ?? {}) as Record<string, unknown>;
        const name = String(c.name ?? '?');
        const key = name.startsWith('mcp__')
          ? `mcp:${name}`
          : stepKey(name, typeof input.command === 'string' ? input.command : null);
        this.pending.set(c.id, key);
        this.cirakKeys.set(c.id, key);
      }
    } else if (ev.type === 'user' && Array.isArray(content)) {
      for (const c of content as Record<string, unknown>[]) {
        if (c.type !== 'tool_result' || typeof c.tool_use_id !== 'string') continue;
        const key = this.pending.get(c.tool_use_id);
        if (!key) continue;
        this.pending.delete(c.tool_use_id);
        const text =
          typeof c.content === 'string'
            ? c.content
            : Array.isArray(c.content)
              ? (c.content as { text?: unknown }[])
                  .map((x) => (typeof x.text === 'string' ? x.text : ''))
                  .join('\n')
              : '';
        let classes: SignalClass[] | null = null;
        if (c.is_error === true) {
          classes = classifyOutput(text);
          if (key.startsWith('mcp:') && !classes.length) classes = ['mcp'];
        }
        this.set({ key, classes });
      }
    } else if (ev.type === 'result' && Array.isArray(ev.permission_denials)) {
      for (const d of ev.permission_denials as { tool_use_id?: unknown }[]) {
        const key =
          typeof d.tool_use_id === 'string' ? this.cirakKeys.get(d.tool_use_id) : undefined;
        if (!key) {
          this.fallbackApproval++;
          continue;
        }
        const cur = this.last.get(key);
        // Reddedilen adım sonradan başarıyla yeniden çalıştıysa (null) kurtarılmış sayılır.
        if (cur !== null) this.last.set(key, [...new Set([...(cur ?? []), 'approval' as const])]);
      }
    }
  }

  private agy(ev: Record<string, unknown>) {
    if (ev.event === 'result') {
      const r = ev.result as Record<string, unknown> | undefined;
      // Adımla eşlenemeyen retler: yalnız adım düzeyinde hiç ret görülmediyse sayılır.
      if (r && Array.isArray(r.denied_actions)) this.fallbackApproval += r.denied_actions.length;
      return;
    }
    const s = ev.step_update as Record<string, unknown> | undefined;
    if (ev.event !== 'step_update' || s?.step_type !== 'tool') return;
    if (s.state !== 'DONE' && s.state !== 'ERROR') return;
    const info = (s.tool_info ?? {}) as {
      parameters?: Record<string, unknown>;
      error?: { message?: unknown };
      output?: unknown;
    };
    const p = info.parameters ?? {};
    const cmd = p.CommandLine ?? p.Command ?? p.command;
    const name = String(s.tool_name ?? '?');
    const target = typeof cmd === 'string' ? cmd : String(p.Path ?? p.path ?? p.TargetFile ?? '');
    const output = typeof info.output === 'string' ? info.output : '';
    const exit = /exited with code (-?\d+)/.exec(output);
    const failed = s.state === 'ERROR' || (exit !== null && Number(exit[1]) !== 0);
    const msg = [info.error?.message, output].filter((x) => typeof x === 'string').join('\n');
    this.set({
      key: typeof cmd === 'string' ? stepKey(name, cmd) : `${name}:${target}`,
      classes: failed ? classifyOutput(msg) : null,
    });
  }

  result(): ProviderSignals {
    const out: ProviderSignals = {};
    for (const classes of this.last.values())
      for (const c of classes ?? []) out[c] = (out[c] ?? 0) + 1;
    if (this.fallbackApproval && !out.approval) out.approval = this.fallbackApproval;
    return out;
  }
}

export function signalsFromLines(worker: string, lines: Iterable<string>): ProviderSignals {
  const c = new SignalCollector(worker);
  for (const l of lines) c.line(l);
  return c.result();
}

const CHUNK = 1024 * 1024;
const MAX_BYTES = 256 * 1024 * 1024;

/** Dosyayı parça parça satır satır okur (tamamı belleğe alınmaz). */
function forEachLine(path: string, fn: (line: string) => void): boolean {
  let fd: number;
  try {
    fd = openSync(path, 'r');
  } catch {
    return false;
  }
  try {
    const buf = Buffer.alloc(CHUNK);
    const dec = new StringDecoder('utf8');
    let rest = '';
    let pos = 0;
    for (;;) {
      const n = readSync(fd, buf, 0, CHUNK, pos);
      if (n <= 0 || pos >= MAX_BYTES) break;
      pos += n;
      const parts = (rest + dec.write(buf.subarray(0, n))).split('\n');
      rest = parts.pop() ?? '';
      // Çok uzun tek satır belleği şişirmesin.
      if (rest.length > 64 * 1024 * 1024) rest = '';
      for (const l of parts) fn(l);
    }
    if (rest) fn(rest);
    return true;
  } catch {
    return false;
  } finally {
    closeSync(fd);
  }
}

/** İşin ham akış dosyasından sinyaller. Ölçülemeyen işçi ya da okunamayan dosya: null. */
export function extractSignals(worker: string, stdoutPath: string): ProviderSignals | null {
  if (!MEASURED_WORKERS.includes(worker)) return null;
  const c = new SignalCollector(worker);
  return forEachLine(stdoutPath, (l) => c.line(l)) ? c.result() : null;
}
