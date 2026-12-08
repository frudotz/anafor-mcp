import { describe, expect, it } from 'vitest';
import { compilePrompt } from '../../src/core/prompt.js';
import { Store } from '../../src/store/store.js';
import { tempDir } from '../helpers.js';

// ADR-0024 çalışma ilkesi: görev kapsamındaki düşük riskli işlemlerde onay beklenmez; ağ önce
// denenir; yetki dışı veya ciddi riskli işlemler atlatılmaz, blockers alanına yazılır (#105, #110).
describe('işçi otonomi ilkesi (iş emri sınırları)', () => {
  it.each([
    [
      'tr',
      'onay beklemeden yap',
      'Ağ gerektiren bir adımı yalnız projenin kendi komutlarıyla',
      'ağ veya gizli bilgi gerektiren adımları',
    ],
    [
      'en',
      'without waiting for approval',
      "Try a step that needs network access only through the project's own commands",
      'report steps that need network access or secrets',
    ],
  ] as const)('%s', (language, proceed, network, oldRule) => {
    const t = tempDir();
    const store = new Store(t.dir);
    try {
      const task = store.createTask({ title: 'T', objective: 'O' });
      for (const worker of ['codex', 'cirak']) {
        const job = store.createJob({
          taskId: task.id,
          role: 'implementation',
          worker,
          workspaceMode: 'shared',
          workdir: t.dir,
          instructions: 'I',
          timeoutS: 30,
        });
        const prompt = compilePrompt(task, job, { lang: language });
        expect(prompt).toContain(proceed);
        expect(prompt).toContain(network);
        expect(prompt).toContain('blockers');
        expect(prompt).not.toContain(oldRule);
        // Yetki dışı VEYA ciddi riskli: ikisi ayrı ayrı durdurma nedenidir (ADR-0024).
        expect(prompt).toContain(
          language === 'tr'
            ? 'yetkinin dışında kalan ya da ciddi risk taşıyan her işlemden önce dur'
            : 'beyond the authority you were given or carries serious risk',
        );
        // Ağ denemesi curl/wget yasağını başka araçla aşmaya izin vermez.
        expect(prompt).toContain(
          language === 'tr' ? 'geçici HTTP istemcisi yazma' : 'ad-hoc HTTP clients',
        );
      }
      // Başlık ve sınırlar iş emrinde tek kez yer alır (önceden iki kez ekleniyordu).
      for (const role of ['implementation', 'test', 'review', 'analysis'] as const) {
        const job = store.createJob({
          taskId: task.id,
          role,
          worker: 'codex',
          workspaceMode: 'shared',
          workdir: t.dir,
          instructions: 'I',
          timeoutS: 30,
        });
        const prompt = compilePrompt(task, job, { lang: language });
        const heading = language === 'tr' ? '## Sınırlar' : '## Boundaries';
        expect(prompt.split(heading).length - 1).toBe(1);
      }
    } finally {
      store.close();
      t.cleanup();
    }
  });
});
