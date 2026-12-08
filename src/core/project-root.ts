import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

// Bu modül hook giriş noktasının hızlı yolunda yüklenir (#111): yalnız node: modülleri içe aktarır.

/** Başlangıç dizininden yukarı doğru `.anafor/` içeren ilk dizini bulur. */
export function findAnaforRoot(start: string, home = homedir()): string | null {
  let dir = resolve(start);
  // Ev dizinindeki ~/.anafor kullanıcı düzeyi veridir (limitler), proje değildir.
  const homeNorm = resolve(home).toLowerCase();
  for (;;) {
    // Ev dizinine gelince dur: ev dizini proje değildir, üstü de aranmaz.
    if (dir.toLowerCase() === homeNorm) return null;
    const candidate = join(dir, '.anafor');
    if (existsSync(candidate) && statSync(candidate).isDirectory()) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** Shared project-root precedence for MCP, hooks, and CLI. */
export function resolveProjectRoot(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()) {
  if (env.ANAFOR_PROJECT_ROOT) return { root: resolve(env.ANAFOR_PROJECT_ROOT), initialized: true };
  const start = env.CLAUDE_PROJECT_DIR ?? cwd;
  const found = findAnaforRoot(start);
  return found ? { root: found, initialized: true } : { root: resolve(start), initialized: false };
}
