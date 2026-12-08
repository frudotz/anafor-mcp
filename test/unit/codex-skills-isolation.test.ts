import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CodexAdapter,
  codexUserSkillFiles,
  skillsDisableConfig,
  skillsDisableConfigWithin,
  SKILLS_CONFIG_BUDGET,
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

  it('özel karakterli yollar geçerli TOML üretir; %, ! ve DEL içerenler atlanır', () => {
    const files = [
      'C:/Users/Ali Veli/.agents/skills/a "b"/SKILL.md',
      'C:/Users/Çağrı/.agents/skills/ğüş/SKILL.md',
      'C:/x/%PATH%/SKILL.md',
      'C:/x/bang!/SKILL.md',
    ];
    const r = skillsDisableConfigWithin(files);
    expect(r.omitted).toEqual([files[2], files[3]]);
    expect(r.arg).toBe(
      'skills.config=[{path="C:/Users/Ali Veli/.agents/skills/a \\"b\\"/SKILL.md",enabled=false},' +
        '{path="C:/Users/Çağrı/.agents/skills/ğüş/SKILL.md",enabled=false}]',
    );
  });

  it('çok sayıda skill: argüman bütçeyi aşmaz, fazlası atlanır ve uyarılır', () => {
    const files = Array.from(
      { length: 200 },
      (_, i) => `C:/Users/someone/.agents/skills/skill-number-${i}/SKILL.md`,
    );
    const r = skillsDisableConfigWithin(files);
    expect(r.arg.length).toBeLessThanOrEqual(SKILLS_CONFIG_BUDGET);
    expect(r.omitted.length).toBeGreaterThan(0);
    expect(r.omitted.length).toBeLessThan(200);
    for (let i = 0; i < 200; i++)
      mkdirSync(join(home, '.agents', 'skills', `s${i}`), { recursive: true });
    for (let i = 0; i < 200; i++)
      writeFileSync(join(home, '.agents', 'skills', `s${i}`, 'SKILL.md'), 'x');
    const args = new CodexAdapter({ homeDir: home }).startArgs(job, {
      artifactsDir: '.',
      env: { CODEX_HOME: codexHome },
    });
    const cfg = args.find((a) => a.startsWith('skills.config='))!;
    expect(cfg.length).toBeLessThanOrEqual(SKILLS_CONFIG_BUDGET);
  });

  it('ev dizini depo ve iş onun içindeyse ~/.agents/skills projenin skill’idir, kapatılmaz', () => {
    const work = join(home, 'proj');
    mkdirSync(work);
    // Ev dizini depo değilken kapatılır.
    expect(
      codexUserSkillFiles({ CODEX_HOME: codexHome }, home, work).some((f) =>
        f.includes('/.agents/skills/'),
      ),
    ).toBe(true);
    mkdirSync(join(home, '.git'));
    // Arada kendi deposu olan bir proje varsa ~/.agents/skills kullanıcı düzeyidir, kapatılır.
    const nested = join(home, 'code', 'app');
    mkdirSync(join(nested, '.git'), { recursive: true });
    expect(
      codexUserSkillFiles({ CODEX_HOME: codexHome }, home, nested).some((f) =>
        f.includes('/.agents/skills/'),
      ),
    ).toBe(true);
    const files = codexUserSkillFiles({ CODEX_HOME: codexHome }, home, work);
    expect(files.some((f) => f.includes('/.agents/skills/'))).toBe(false);
    expect(files.some((f) => f.includes('my-skill'))).toBe(true);
  });
});
