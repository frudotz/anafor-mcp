import { isAbsolute, relative, resolve } from 'node:path';
import type { PreToolUseInput } from './director.js';

// İşçi korumasının ön süzgeci (#107). Hook'un hızlı yolunda yüklenir: yalnız tip içe aktarır.

export const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
export const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);

/**
 * Ucuz ön süzgeç: kuralların hiçbirini tetikleyemeyecek çağrılarda ağır modüller yüklenmez.
 * Kuralların tetikleyicilerinin üst kümesidir (test edilir).
 */
export function workerGuardRelevant(input: PreToolUseInput): boolean {
  const tool = input.tool_name ?? '';
  const ti = input.tool_input ?? {};
  if (SHELL_TOOLS.has(tool)) {
    const cmd = String(ti.command ?? '');
    return /\b(?:claude|codex|gemini|skills?|anafor)\b|\.anafor|\.mcp\.json/i.test(cmd);
  }
  if (EDIT_TOOLS.has(tool)) {
    const raw = String(ti.file_path ?? ti.notebook_path ?? '');
    if (!raw) return false;
    // İşçinin worktree'si `.anafor/worktrees/` altındadır: çalışma dizini içindeki yollar göreli,
    // dışındakiler (`../../policy.json` dahil) çözülmüş mutlak yolla denetlenir.
    const abs = isAbsolute(raw) ? raw : resolve(input.cwd ?? process.cwd(), raw);
    let p = abs;
    if (input.cwd) {
      const r = relative(input.cwd, abs);
      if (!r.startsWith('..') && !isAbsolute(r)) p = r;
    }
    return /skills|\.mcp\.json|\.anafor/i.test(p);
  }
  return tool === 'Skill' || tool.startsWith('mcp__');
}
