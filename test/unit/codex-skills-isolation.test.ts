import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CodexAdapter,
  codexUserSkillFiles,
  skillsDisableConfig,
} from '../../src/adapters/codex.js';

// #112: isolate modunda Codex işçisi yalnız projenin kendi skill'lerini görür.
describe('Codex skill yalıtımı', () => {
  let home: string;
  let codexHome: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'anafor-codex-skills-'));
    codexHome = join(home, 'codex-home');
    const skill = (dir: string) => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'SKILL.md'), '---\nname: x\ndescription: x\n---\n');
    };
    skill(join(home, '.agents', 'skills', 'browser-agent'));
    skill(join(codexHome, 'skills', 'my-skill'));
    skill(join(codexHome, 'skills', '.system', 'imagegen'));
    mkdirSync(join(home, '.agents', 'skills', 'empty-dir'), { recursive: true });
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  const job = {
    jobId: 'j',
    taskId: 't',
    role: 'implementation' as const,
    prompt: '',
    outputSchemaPath: 's',
    workdir: '.',
    sandbox: 'workspace-write' as const,
    timeoutMs: 1,
    resumeSessionRef: 'session',
  };

  it('kullanıcı skill dosyalarını bulur: .system ve SKILL.md olmayan dizinler hariç', () => {
    const files = codexUserSkillFiles({ CODEX_HOME: codexHome }, home);
    expect(files).toHaveLength(2);
    expect(files[0]).toMatch(/\.agents\/skills\/browser-agent\/SKILL\.md$/);
    expect(files[1]).toMatch(/codex-home\/skills\/my-skill\/SKILL\.md$/);
    expect(files.every((f) => !f.includes('\\'))).toBe(true);
  });

  it('dizin yoksa boş liste', () => {
    expect(codexUserSkillFiles({ CODEX_HOME: join(home, 'yok') }, join(home, 'yok'))).toEqual([]);
  });

  it('skills.config girdisi yola göre kapatır (TOML)', () => {
    expect(skillsDisableConfig(['C:/u/.agents/skills/a/SKILL.md', '/h/b/SKILL.md'])).toBe(
      'skills.config=[{path="C:/u/.agents/skills/a/SKILL.md",enabled=false},{path="/h/b/SKILL.md",enabled=false}]',
    );
  });

  it('isolate: start ve resume yerleşik, eklenti ve kullanıcı skill’lerini kapatır', () => {
    const ctx = { artifactsDir: '.', env: { CODEX_HOME: codexHome } };
    const adapter = new CodexAdapter({ homeDir: home, platform: 'linux' });
    for (const args of [adapter.startArgs(job, ctx), adapter.resumeArgs(job, ctx)]) {
      expect(args).toContain('skills.bundled.enabled=false');
      expect(args).toContain('features.plugins=false');
      const cfg = args.find((a) => a.startsWith('skills.config='));
      expect(cfg).toContain('browser-agent/SKILL.md');
      expect(cfg).toContain('my-skill/SKILL.md');
      expect(cfg).not.toContain('.system');
    }
  });

  it('kullanıcı skill’i yoksa skills.config üretilmez', () => {
    const empty = join(home, 'empty-home');
    const ctx = { artifactsDir: '.', env: { CODEX_HOME: join(empty, 'c') } };
    const args = new CodexAdapter({ homeDir: empty, platform: 'linux' }).startArgs(job, ctx);
    expect(args.some((a) => a.startsWith('skills.config='))).toBe(false);
    expect(args).toContain('skills.bundled.enabled=false');
  });

  it('inherit: skill ayarlarına dokunulmaz', () => {
    const ctx = { artifactsDir: '.', env: { CODEX_HOME: codexHome } };
    const args = new CodexAdapter({ homeDir: home, userConfig: 'inherit' }).startArgs(job, ctx);
    expect(args).not.toContain('skills.bundled.enabled=false');
    expect(args).not.toContain('features.plugins=false');
    expect(args.some((a) => a.startsWith('skills.config='))).toBe(false);
  });
});
