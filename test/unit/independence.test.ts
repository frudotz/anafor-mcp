import { describe, expect, it } from 'vitest';
import { modelProvider, workerProvider } from '../../src/governance/independence.js';

describe('işçi sağlayıcısı (#137)', () => {
  it('sabit adaptörler', () => {
    expect(workerProvider('codex', null, null)).toBe('openai');
    expect(workerProvider('cirak', 'sonnet', null)).toBe('anthropic');
    expect(workerProvider('gemini', 'gemini-2.5-pro', null)).toBe('google');
    // Sabit adaptörde başka sağlayıcının modeli: bilinmez.
    expect(workerProvider('codex', 'claude-opus', null)).toBeNull();
  });
  it('modele göre değişen adaptörler yalnız bilinen modelle tanınır', () => {
    expect(workerProvider('antigravity', null, null)).toBe('google');
    expect(workerProvider('antigravity', 'gemini-3-pro', null)).toBe('google');
    expect(workerProvider('antigravity', 'claude-sonnet-4.5', null)).toBeNull();
    expect(workerProvider('opencode', 'openai/gpt-5', null)).toBe('openai');
    expect(workerProvider('local', 'qwen3-coder', null)).toBeNull();
    expect(workerProvider('bilinmeyen', 'gpt-5', null)).toBeNull();
    // Test adaptörü hazır sonuç üretir: hiçbir sağlayıcı sayılmaz.
    expect(workerProvider('fake', null, null)).toBeNull();
    expect(workerProvider('fake', 'gpt-5', null)).toBeNull();
  });
  it('devralma işi yöneticinin sağlayıcısı', () => {
    expect(workerProvider('director', null, 'anthropic')).toBe('anthropic');
    expect(workerProvider('director', null, null)).toBeNull();
  });
  it('belirsiz model adı bilinmez sayılır', () => {
    expect(modelProvider('gemini-vs-claude')).toBeNull();
    expect(modelProvider('o3')).toBe('openai');
    expect(modelProvider('')).toBeNull();
  });
});
