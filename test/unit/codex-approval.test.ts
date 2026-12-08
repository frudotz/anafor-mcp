import { describe, expect, it } from 'vitest';
import { CodexAdapter } from '../../src/adapters/codex.js';

// #110 A1: Codex'e approval_policy="never" açıkça verilir; `explicit_approval: false` geri alır.
const spec = (o: Record<string, unknown> = {}) => ({
  jobId: 'j',
  taskId: 't',
  role: 'implementation' as const,
  prompt: '',
  outputSchemaPath: 's',
  workdir: '.',
  sandbox: 'workspace-write' as const,
  timeoutMs: 1,
  ...o,
});
const ctx = { artifactsDir: '.', env: {} };
const FLAG = 'approval_policy="never"';

describe('Codex onay politikası', () => {
  it('varsayılan: başlatma ve devamda açık, isolate ve inherit', () => {
    for (const userConfig of ['isolate', 'inherit'] as const) {
      const codex = new CodexAdapter({ platform: 'linux', userConfig });
      const start = codex.startArgs(spec(), ctx);
      expect(start[start.indexOf(FLAG) - 1]).toBe('-c');
      expect(codex.startArgs(spec({ sandbox: 'read-only' }), ctx)).toContain(FLAG);
      expect(codex.resumeArgs(spec({ resumeSessionRef: 's' }), ctx)).toContain(FLAG);
      expect(codex.runtimeConfig({ model: null, env: {} }).approval).toBe('never');
    }
  });
  it('geri alma anahtarı', () => {
    expect(
      new CodexAdapter({
        platform: 'linux',
        explicitApproval: false,
        userConfig: 'inherit',
      }).runtimeConfig({ model: null, env: {} }).approval,
    ).toBe('user');
    const codex = new CodexAdapter({ platform: 'linux', explicitApproval: false });
    expect(codex.startArgs(spec(), ctx)).not.toContain(FLAG);
    expect(codex.resumeArgs(spec({ resumeSessionRef: 's' }), ctx)).not.toContain(FLAG);
    expect(codex.runtimeConfig({ model: null, env: {} }).approval).toBe('default');
  });
  it('tehlikeli atlatma bayrağı hiçbir durumda yok', () => {
    const args = new CodexAdapter({ platform: 'linux' }).startArgs(spec(), ctx).join(' ');
    expect(args).not.toMatch(/dangerously|bypass/);
  });
});
