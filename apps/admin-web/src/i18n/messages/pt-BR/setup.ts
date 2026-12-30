/** Textos da superfície "setup" (devem espelhar zh-CN/setup.ts). */
import type { setup as zh } from '../zh-CN/setup';
import type { Shape } from '../zh-CN';

/** "A, B is/are" — pick the verb by count. */
const verb = (count: number, singular: string, plural: string): string => (count === 1 ? singular : plural);

export const setup: Shape<typeof zh> = {
  essentials: {
    o5Adapter: { title: 'Modelo de voz (MiniCPM-o 5.5)', why: 'O modelo de conversa por trás das sessões de voz; sem ele não dá para começar a falar' },
    brain: { title: 'Modelo de tarefas', why: 'Raciocina sobre as tarefas passadas para o segundo plano, chama ferramentas e traz o resultado' },
    asr: { title: 'Transcrição de fala (ASR)', why: 'Transforma o que você diz em texto para que os logs de sessão possam ser pesquisados e revisados' },
    embedding: { title: 'Embedding (busca na memória)', why: 'Recupera memórias de longo prazo pelo sentido; o modelo local precisa de um clique para ser baixado, sem ele resta apenas a correspondência textual por palavras-chave' },
    perceptionKws: { title: 'Palavra de ativação', why: 'Viabiliza o “Chamar pelo nome para conversar” da mascote: depois de ativar em Configurações › Mascote (desativado por padrão), diga o nome para começar a falar, sem precisar procurar um botão' },
    executor: { title: 'Subagentes (agentes CLI)', why: 'Permitem que o segundo plano passe trabalho pesado para agentes de linha de comando como Claude Code e Codex; as perguntas e os pedidos de aprovação deles chegam até você' },
    promptFreshness: { title: 'Os prompts podem estar desatualizados', why: 'Um prompt salvo traz detalhes fixos de uma sessão passada, cita ferramentas aposentadas ou mantém regras antigas; recomenda-se restaurar o padrão' },
  },
  o5AdapterGptLive: { title: 'Modelo de voz (GPT-Live)', why: 'O modelo de conversa por trás das sessões de voz (OpenAI GPT-Live); sem ele não dá para começar a falar' },
  state: {
    ready: 'Pronto',
    unknown: 'Desconhecido',
  },
  action: {
    ok: 'Ver configurações',
    off: 'Ativar',
    warn: 'Abrir configurações',
    fail: 'Abrir configurações',
    unknown: 'Abrir configurações',
  },
  detail: {
    missing: 'Não informado pela verificação de prontidão (o plugin correspondente não está carregado)',
    loading: 'Lendo os resultados da verificação de prontidão…',
  },
  summary: {
    checking: 'Verificando a prontidão…',
    blocked: (missing: string[]): string => `Ainda não dá para começar: ${verb(missing.length, 'falta', 'faltam')} ${missing.join(', ')}`,
    ready: (ok: number, total: number): string => `Itens obrigatórios prontos, ${ok}/${total} disponíveis`,
    attention: (names: string[]): string => `Pronto para começar; ${names.join(', ')} ${verb(names.length, 'precisa', 'precisam')} de atenção`,
  },
  checklist: {
    title: 'Lista de prontidão',
    readyCount: (ok: number, total: number): string => `${ok}/${total} prontos`,
    runGuide: 'Abrir o guia de configuração',
    expand: 'Expandir',
    collapse: 'Recolher',
  },
  /** Stale-prompt reminder: shared by the checklist row and the settings field notice (reasons come from the structured precheck details). */
  promptFreshness: {
    action: 'Restaurar padrões',
    fields: {
      brain: { systemPrompt: 'Prompt de sistema do modelo de tarefas' },
      interaction: { taskPrompt: 'Prompt de tarefa do modelo de voz', delegationContract: 'Regras de delegação', taskPromptEn: 'Prompt de tarefa do modelo de voz (inglês)', delegationContractEn: 'Regras de delegação (inglês)' },
    },
    runtimeContext: 'contém o contexto de execução de uma sessão passada (session_id / current_time_iso …)',
    retiredTools: (tools: string): string => `cita ferramentas aposentadas ${tools}`,
    legacyRules: {
      'delegate-all-facts': 'mantém a antiga regra de delegação “delegar todo fato objetivo” (buscas simples, contas e cartões leves agora usam primeiro as ferramentas de primeiro plano)',
      'cron-for-time': 'mantém a antiga orientação “usar cron_schedule para obter a hora atual” (a hora agora vem no contexto de execução da sessão)',
      'legacy-default': 'é um texto padrão antigo, palavra por palavra (o padrão mudou desde então)',
    },
    fromFile: (line: string): string => `${line} (definido pelo arquivo de configuração; edite lá)`,
    line: (field: string, reasons: string): string => `${field}: ${reasons}`,
    listSep: '; ',
    reasonSep: ', ',
    toolSep: ', ',
    notice: (reasons: string): string => `Este prompt pode estar desatualizado: ${reasons}. Recomenda-se restaurar o padrão (nada é alterado automaticamente).`,
    fileHint: 'Este valor vem do arquivo de configuração: altere lá (ou remova para voltar ao padrão).',
    restore: 'Restaurar padrão',
    restoreConfirm: 'Substituir este prompt pelo padrão? O texto atual fica no Histórico para você recuperar.',
    restoreConfirmOk: 'Restaurar',
    restored: 'Padrão restaurado',
  },
};
