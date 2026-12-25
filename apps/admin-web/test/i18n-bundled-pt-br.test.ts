/**
 * Bundled pt-BR pack (public/locales/pt-BR.json): a JSON template keeps one branch of a conditional message, so
 * messages whose branches differ in meaning, or whose arguments can be empty / objects, must stay correct in every case.
 */
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { en } from '../src/i18n/messages/en';
import { getMessages, leafPaths, registerCustomLocaleMessages, unregisterCustomLocaleMessages, type Messages } from '../src/i18n/messages';

const pack = JSON.parse(fs.readFileSync(fileURLToPath(new URL('../public/locales/pt-BR.json', import.meta.url)), 'utf8')) as { messages: Record<string, unknown> };

function leafAt(root: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((node, key) => (typeof node === 'object' && node !== null ? (node as Record<string, unknown>)[key] : undefined), root);
}

let m: Messages;
beforeAll(() => {
  registerCustomLocaleMessages('pt-BR', pack.messages);
  m = getMessages('pt-BR');
});
afterAll(() => unregisterCustomLocaleMessages('pt-BR'));

describe('bundled pt-BR pack', () => {
  it('templates only use placeholders that the built-in message receives', () => {
    for (const path of leafPaths(pack.messages)) {
      const template = leafAt(pack.messages, path);
      const reference = leafAt(en, path);
      if (typeof template !== 'string' || typeof reference !== 'function') continue;
      for (const [, index] of template.matchAll(/\{(\d+)\}/g)) expect(Number(index), path).toBeLessThan(reference.length);
    }
  });

  it('boolean arguments: the text never states the opposite of what happened', () => {
    expect(m.settings.agents.saved('claude', false)).not.toMatch(/ ativad/);
    expect(m.settings.agents.modeSaved('claude', false)).not.toMatch(/nativa/);
    expect(m.settings.speakerLock.modelCard.effect.active('Observar', false)).not.toMatch(/não são/);
    expect(m.settings.speakerLock.modelCard.effect.off(false)).not.toMatch(/automaticamente/);
    expect(m.settings.appearance.transparencyValue(40, false)).toBe('40');
    for (const playing of [true, false]) {
      expect(m.activity.playback.voiceAria(playing)).toMatch(/^Reproduzir ou pausar/);
      expect(m.activity.playback.utteranceAria('Ana', playing)).toBe('Reproduzir ou pausar fala: Ana');
    }
    expect(m.asr.card.idleRelease(0)).toContain('0 = nunca');
  });

  it('empty, missing, list and object arguments do not leak into the text', () => {
    const texts = [
      m.shell.voiceLink.label.queued({ position: 3, length: 7, wait: '~40 s' }),
      m.shell.voiceLink.label.queued({}),
      m.shell.voiceLink.label.preparingCatchUp({ units: 4 }),
      m.shell.voiceLink.tag.queued(undefined),
      m.shell.installerCleanup.leftover('setup.exe', ''),
      m.start.backgroundRecap.lead(1, 0),
      m.start.backgroundRecap.list(['Relatório'], 0),
      m.settings.speakerLock.modelCard.progress('3', '27', '', ''),
      m.asr.card.progress('3', '27', '', ''),
      m.embedding.card.progress('3', '27', '', ''),
      m.settings.appearance.paletteAria('Azul', []),
      m.settings.prompts.segmentCondition('web-search', undefined),
      m.about.update.latestRelease('0.2.74', ''),
      m.about.update.downloaded('12 MB', ''),
      m.activity.progress.parallel(1, 3, []),
      m.rotation.toast.failed(''),
      m.rotation.toast.mediaFailed(''),
      m.audio.toast.lostFallback('USB', ''),
      m.voices.session.replaced('Ana', undefined),
      m.automation.perception.either(['A']),
    ];
    for (const text of texts) expect(text).not.toMatch(/undefined|\[object Object\]|\(\s*\)|""|\/\s*$|·\s*$|·\s*MB|#\s*$|, \)/);
    expect(m.automation.perception.either(['A'])).toBe('A');
    expect(m.shell.voiceLink.label.queued({ position: 3, length: 7, wait: '~40 s' })).toContain('3');
  });
});
