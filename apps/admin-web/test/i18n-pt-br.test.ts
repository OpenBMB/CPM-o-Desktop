/**
 * Built-in pt-BR messages: conditional messages must stay correct in every branch (on / off, zero, singular, missing or
 * empty arguments). Replaces the checks that covered the former JSON pack, where one template held a single branch.
 */
import { describe, expect, it } from 'vitest';
import { getMessages } from '../src/i18n/messages';

const m = getMessages('pt-BR');

describe('built-in pt-BR messages', () => {
  it('boolean arguments: the text states what actually happened', () => {
    expect(m.settings.agents.saved('claude', true)).toMatch(/ ativad/);
    expect(m.settings.agents.saved('claude', false)).toMatch(/desativad/);
    expect(m.settings.agents.modeSaved('claude', false)).not.toBe(m.settings.agents.modeSaved('claude', true));
    expect(m.settings.speakerLock.modelCard.effect.active('Observar', false)).not.toMatch(/não são/);
    expect(m.settings.speakerLock.modelCard.effect.off(false)).not.toMatch(/automaticamente/);
    expect(m.settings.appearance.transparencyValue(40, false)).not.toBe(m.settings.appearance.transparencyValue(40, true));
    expect(m.activity.playback.voiceAria(true)).not.toBe(m.activity.playback.voiceAria(false));
    expect(m.activity.playback.utteranceAria('Ana', true)).not.toBe(m.activity.playback.utteranceAria('Ana', false));
  });

  it('counts: zero is hidden or explained, and one is singular', () => {
    expect(m.tasks.filters.active(0)).not.toMatch(/0/);
    expect(m.tasks.filters.failed(0)).not.toMatch(/0/);
    expect(m.tasks.filters.active(3)).toMatch(/3/);
    expect(m.tasks.filters.failed(2)).toMatch(/2/);
    expect(m.asr.card.idleRelease(0)).toMatch(/nunca/i);
    expect(m.pet.ui.endChoiceTasks(1)).toBe('1 tarefa em segundo plano');
    expect(m.pet.ui.endChoiceTasks(2)).toBe('2 tarefas em segundo plano');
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
    for (const text of texts) expect(text).not.toMatch(/undefined|\[object Object\]|\(\s*\)|""|“”|\/\s*$|·\s*$|·\s*MB|#\s*$|, \)/);
    expect(m.automation.perception.either(['A'])).toBe('A');
    expect(m.shell.voiceLink.label.queued({ position: 3, length: 7, wait: '~40 s' })).toContain('3');
  });
});
