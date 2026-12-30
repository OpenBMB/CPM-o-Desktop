/** Textos da superfície "start" (devem espelhar zh-CN/start.ts). */
import type { start as zh } from '../zh-CN/start';
import type { Shape } from '../zh-CN';

export const start: Shape<typeof zh> = {
  greeting: {
    night: 'Já é tarde.',
    morning: 'Bom dia.',
    afternoon: 'Boa tarde.',
    evening: 'Boa noite.',
  },
  brief: {
    lastTime: (brief: string): string => `Da última vez: ${brief}`,
    firstMeeting: 'Este é o primeiro encontro de vocês. Diga algo, e aos poucos ele vai conhecer você.',
    seeMemory: 'Ver o que ele lembra',
  },
  backgroundRecap: {
    lead: (done: number, failed: number, afterSession = true): string => {
      const since = afterSession ? 'Depois da sua última sessão, ' : '';
      const doneText = `${done} ${done === 1 ? 'tarefa em segundo plano foi concluída' : 'tarefas em segundo plano foram concluídas'}`;
      const failedVerb = failed === 1 ? 'falhou' : 'falharam';
      return done > 0 && failed > 0
        ? `${since}${doneText} e ${failed} ${failedVerb}`
        : done > 0
          ? `${since}${doneText}`
          : `${since}${failed} ${failed === 1 ? 'tarefa' : 'tarefas'} em segundo plano ${failedVerb}`;
    },
    list: (items: string[], more: number): string =>
      `: ${items.join('; ')}${more > 0 ? `${items.length > 1 ? ';' : ''} e mais ${more}` : ''}.`,
    view: 'Ver',
    dismiss: 'Não lembrar de novo',
  },
  mic: {
    startTalking: 'Começar a falar',
    connecting: 'Conectando…',
    sharedMemory: 'Memória compartilhada',
  },
  pet: {
    label: 'Mascote',
    tooltip: {
      on: 'Mascote: ativada. Clique para desativar',
      off: 'Mascote: desativada. Clique para ativar',
      hidden: 'Mascote: oculta por enquanto. Clique para mostrar',
    },
    state: {
      on: 'Mascote: ativada',
      off: 'Mascote: desativada',
      hidden: 'Mascote: oculta por enquanto',
    },
    toggleFailed: (reason: string): string => `Não foi possível alternar a mascote: ${reason}`,
  },
  summary: {
    thisSession: (parts: string): string => `Esta sessão: ${parts}`,
    showOptions: 'Opções da sessão',
    hideOptions: 'Ocultar opções',
  },
  group: {
    label: 'Grupo da nova sessão',
    defaultGroup: 'Grupo padrão',
  },
  channels: {
    text: 'Texto',
    voice: 'Voz',
    video: 'Vídeo',
    toolCalls: 'Ferramentas',
    tripleComingSoon: 'Texto + voz + vídeo em breve',
    voiceWith: (model: string): string => `Voz (${model})`,
    videoUnsupported: 'O GPT-Live não é compatível com vídeo',
    toolCallsGptLive: 'O GPT-Live não chama ferramentas em primeiro plano: consultas e ações continuam passando para o segundo plano normalmente',
  },
  request: {
    label: 'Esta sessão solicita',
    hint: '· Vídeo ativado define mode=video; com as ferramentas desativadas, a sessão roda como duplex simples e “Passar para o segundo plano” fica indisponível',
    tooltip: 'mode: a modalidade de entrada desta sessão. audio = só voz, video = voz + imagem. fc: function calling, ou seja, se o modelo de voz em primeiro plano pode chamar ferramentas (incluindo “Passar para o segundo plano”).',
  },
  options: {
    videoSource: 'Fonte de vídeo',
    camera: 'Câmera',
    screenShare: 'Compartilhar tela',
    screenWithCamera: 'Tela + câmera',
    memorySpace: 'Espaço de memória',
    sharedMemory: 'Memória compartilhada',
    sharedMemoryEmpty: 'Memória compartilhada · vazia',
    sharedMemoryWithCount: (n: number): string => `Memória compartilhada · ${n} ${n === 1 ? 'registro' : 'registros'}`,
    sharedMemoryAtLeast: (n: number): string => `Memória compartilhada · ${n}+ registros`,
    separateSpace: (name: string): string => `Espaço separado · ${name}`,
    newSpacePlaceholder: 'Nome do novo espaço separado (ex.: teste)',
    useIt: 'Usar',
    permission: 'Permissão',
    permissionGlobal: 'Global',
    permissionGlobalHint: 'Alterar aqui é o mesmo que alterar em Configurações › Acesso e segurança: vale para todas as sessões e tarefas em segundo plano',
    promptLanguage: 'Idioma',
    promptLanguageAuto: (label: string): string => `Seguir o idioma da interface (${label})`,
    promptLanguageCustom: (label: string, tag: string): string => `${label} · ${tag}`,
    promptLanguageHint: 'Idioma dos prompts de sistema desta sessão (edite os prompts de cada idioma em Configurações › Prompts de sistema)',
    muteOnConnect: 'Começar com o microfone desligado',
    shareFullText: 'Compartilhar o texto completo com as tarefas em segundo plano',
  },
  running: {
    title: 'Ainda em execução em segundo plano',
    count: (n: number): string => `${n}`,
    startedAtStep: (clock: string, step: number): string => `Início ${clock} · etapa ${step}`,
  },
};
