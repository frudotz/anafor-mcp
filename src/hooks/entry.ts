import { resolveProjectRoot } from '../core/project-root.js';

/**
 * Hook olaylarının ortak giriş noktası (#111).
 *
 * Erken dönüş koşulları ağır modüller yüklenmeden değerlendirilir; olayın modülü yalnız
 * gerektiğinde dinamik `import()` ile yüklenir. Kararlar eski `main.js hook` yoluyla birebir
 * aynıdır: her olay modülü kendi kontrollerini yine yapar, buradaki kontroller yalnız hızlı yoldur.
 */
export async function runHook(
  event: string,
  raw: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const input = JSON.parse(raw || '{}') as Record<string, unknown>;
  const cwd = (input.cwd as string | undefined) ?? process.cwd();
  // İşçi koruması (#107): yalnız işçi oturumlarına `--settings` ile verilir. Ön süzgeçten
  // geçmeyen çağrılarda ayar ve eklenti modülleri hiç yüklenmez.
  if (event === 'worker-guard') {
    const { workerGuardRelevant } = await import('./worker-guard-filter.js');
    if (!workerGuardRelevant(input)) return '';
    return (await import('./worker-guard.js')).runWorkerGuard(input, env);
  }
  // Yönetici hook'ları işçi sürecinde uygulanmaz (director ve session-start ile aynı kural).
  if ((event === 'pre-tool-use' || event === 'session-start') && env.ANAFOR_WORKER === '1')
    return '';
  // Anafor projesi değilse hiçbir hook iş yapmaz.
  if (!resolveProjectRoot(env, cwd).initialized) return '';
  switch (event) {
    case 'pre-tool-use':
      return (await import('./director.js')).runPreToolUse(input, env);
    case 'session-start':
      return (await import('./session-start.js')).runSessionStart(input as { cwd?: string }, env);
    case 'user-prompt-submit':
      return (await import('./user-prompt-submit.js')).runUserPromptSubmit(
        input as { cwd?: string },
        env,
      );
    case 'permission-denied':
      (await import('./permission-denied.js')).recordPermissionDenied(input, env);
      return '';
    default:
      return '';
  }
}

/** stdin'i okuyup olayı işler. Hata durumunda iş akışını kilitlememek için sessizce izin verir. */
export async function runHookProcess(event: string): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  try {
    const out = await runHook(event, Buffer.concat(chunks).toString('utf8'));
    if (out) process.stdout.write(out);
  } catch (e) {
    process.stderr.write(`[anafor hook] ${(e as Error).message}\n`);
    // İşçi koruması bir güvenlik kapısıdır: hata durumunda reddeder (fail-closed).
    if (event === 'worker-guard') process.stdout.write(WORKER_GUARD_ERROR_DENY);
  }
}

const WORKER_GUARD_ERROR_DENY = JSON.stringify({
  hookSpecificOutput: {
    hookEventName: 'PreToolUse',
    permissionDecision: 'deny',
    permissionDecisionReason: 'Anafor worker guard error; the call was blocked (fail-closed).',
  },
});
