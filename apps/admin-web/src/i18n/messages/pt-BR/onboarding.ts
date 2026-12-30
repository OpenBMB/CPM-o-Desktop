/** Textos da superfície "onboarding" (devem espelhar zh-CN/onboarding.ts): o guia de configuração pós-instalação. */
import type { onboarding as zh } from '../zh-CN/onboarding';
import type { Shape } from '../zh-CN';

export const onboarding: Shape<typeof zh> = {
  shell: {
    title: 'Guia de configuração',
    progress: (index: number, total: number): string => `Etapa ${index} de ${total}`,
  },
  steps: {
    welcome: { title: 'Boas-vindas', brief: 'Cerca de 3 minutos' },
    models: {
      title: 'Modelos',
      brief: 'Obrigatório · entre com uma conta ou configure manualmente',
      intro: 'As sessões de voz precisam de um modelo de voz em primeiro plano, e as tarefas passadas para o segundo plano precisam de um modelo de tarefas. Escolha uma forma de conectar os dois:',
    },
    voice: {
      title: 'Modelo de voz (MiniCPM-o 5.5)',
      brief: 'Obrigatório · modelo de conversa das sessões de voz',
      intro:
        'É ele que ouve e responde na sessão de voz: sem ele não dá para conversar. Informe o endereço do serviço do modelo de voz e, se houver autenticação, o token.',
    },
    brain: {
      title: 'Modelo de tarefas',
      brief: 'Obrigatório · raciocínio e ferramentas em segundo plano',
      intro: 'As tarefas em segundo plano são analisadas, executadas com ferramentas e concluídas por este modelo: informe um endpoint compatível com OpenAI, o nome do modelo e uma chave de API.',
    },
    asr: {
      title: 'Transcrição de fala (ASR)',
      brief: 'Recomendado · ativado por padrão, torna as sessões pesquisáveis',
      intro: 'A transcrição local vem ativada por padrão: transforma o que você diz em texto, e assim os registros das sessões podem ser pesquisados e revistos. Na primeira vez, um modelo de cerca de 228 MB (cerca de 78 MB em máquinas com até 8 GB de memória) é baixado automaticamente em segundo plano; o áudio nunca sai deste computador. Se não quiser, desative aqui.',
    },
    embedding: {
      title: 'Busca na memória por embedding',
      brief: 'Opcional · lembrar a memória de longo prazo pelo sentido',
      intro: 'É o que permite recuperar a memória de longo prazo pelo sentido. Roda neste computador por padrão e o texto nunca sai da máquina; o modelo (cerca de 129 MB) nunca é baixado automaticamente: clique em “Baixar” no cartão do modelo abaixo. Pular não tem problema: a busca na memória passa a usar palavras-chave no texto completo.',
    },
    preferences: {
      title: 'Preferências',
      brief: 'Opcional · palavra de ativação e nível de permissão',
      intro: 'A palavra de ativação funciona com “Chamar pelo nome para conversar”, da mascote (ative em Configurações › Mascote; desativado por padrão); o nível de permissão define se o segundo plano pergunta antes de agir. Os dois podem ser alterados depois em Configurações.',
    },
    appearance: {
      title: 'Aparência',
      brief: 'Opcional · Liquid Glass e paleta',
      intro: 'Escolha um estilo de interface e uma paleta de cores. Cada escolha vale na hora: a janela recarrega uma vez e você continua nesta etapa. Dá para mudar os dois quando quiser em Configurações › Aparência; desativar o Liquid Glass (escolha “Normal”) reduz o uso de GPU e bateria.',
    },
    finish: { title: 'Conclusão', brief: 'Veja como ficou' },
  },
  welcome: {
    title: 'Boas-vindas ao CPM-o Desktop',
    titleRestart: 'Refazer a configuração',
    lead: 'Antes de começar, configure quatro itens: ',
    leadRestart: 'A seguir, revise quatro itens em ordem: ',
    body: 'o modelo de voz, o modelo de tarefas, a transcrição de fala e a busca na memória. Leva cerca de 3 minutos e só os dois primeiros são obrigatórios; todas as etapas podem ser puladas, e você pode refazer isto quando quiser em Configurações › Sobre e atualizações › Refazer o guia de configuração.',
    essentials: {
      voice: { title: 'Modelo de voz', note: 'Modelo de conversa das sessões de voz (obrigatório)' },
      brain: { title: 'Modelo de tarefas', note: 'Raciocínio e ferramentas em segundo plano (obrigatório)' },
      asr: { title: 'Transcrição de fala', note: 'Registros de sessão pesquisáveis (ativado por padrão, o áudio fica neste computador)' },
      embedding: { title: 'Busca na memória', note: 'Busca semântica por embedding (opcional)' },
    },
    start: 'Começar a configuração',
  },
  config: {
    loadFailed: (namespace: string): string => `Falha ao carregar as configurações: ${namespace}`,
    fileFallbackName: 'arquivo de configuração',
    fileProvided: (count: number): string => `${count} ${count === 1 ? 'item vem' : 'itens vêm'} do arquivo de configuração e aqui ${count === 1 ? 'é somente leitura' : 'são somente leitura'}`,
    fileProvidedEdit: (labels: string[]): string => `${labels.join(', ')}: para alterar, edite`,
    fileProvidedRestart: 'e reinicie o app.',
    reachable: (latencyMs: number): string => `Acessível (${latencyMs} ms)`,
    unreachable: 'Inacessível',
    checkFailed: 'Falha na solicitação de teste de conexão',
  },
  permission: {
    title: 'Nível de permissão',
    hint: 'Define se o segundo plano pergunta antes de agir; é salvo ao selecionar, e a próxima rodada de ferramentas já segue o novo nível',
  },
  preferences: {
    kwsTitle: 'Palavra de ativação',
    kwsHint: 'Com “Chamar pelo nome para conversar” ativado em Configurações › Mascote (desativado por padrão), dizer uma palavra de ativação daqui inicia uma conversa; quando desativado, o worker da palavra de ativação não roda',
  },
  appearance: {
    continueHint: 'Você ainda pode continuar: siga para a próxima etapa e ajuste isto depois em Configurações › Aparência.',
  },
  finish: {
    titleReady: 'Configuração concluída',
    titlePending: 'Veja o que ainda falta',
    checklistTitle: 'Prontidão atual',
    note: 'Cada linha abre a configuração correspondente. Esta lista também fica no topo de Configurações › Modelos e endpoints; para passar pelo guia de novo, use Configurações › Modelos e endpoints › Abrir o guia de configuração.',
    start: 'Começar',
    settings: 'Abrir configurações',
  },
};
