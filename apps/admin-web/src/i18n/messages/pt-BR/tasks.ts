/** Textos da superfície "tasks" (devem espelhar zh-CN/tasks.ts). */
import type { tasks as zh } from '../zh-CN/tasks';
import type { Shape } from '../zh-CN';

export const tasks: Shape<typeof zh> = {
  description: 'O que o segundo plano fez por você, agrupado por sessão',
  listTitle: 'a lista de tarefas',
  tabs: {
    background: 'Tarefas em segundo plano',
    todo: 'A fazer',
    cron: 'Agendadas',
  },
  filters: {
    bySession: 'Por sessão',
    active: (n: number): string => (n > 0 ? `Em andamento ${n}` : 'Em andamento'),
    failed: (n: number): string => (n > 0 ? `Com falha ${n}` : 'Com falha'),
    activeHint: 'Tarefas em andamento sempre ficam na lista (nunca são descartadas da memória), então esta contagem é completa',
    failedHintAll: 'Você chegou à tarefa mais antiga, então esta contagem é completa',
    failedHintPartial: 'Conta apenas as tarefas carregadas; para falhas mais antigas, use “Carregar tarefas anteriores” no fim da lista',
  },
  row: {
    pendingSends: (n: number): string => `Complementos ${n}`,
    openPipes: (n: number): string => `Pipes ${n}`,
    ago: (seconds: number): string => ` (há ${seconds}s)`,
  },
  group: {
    currentTag: 'Sessão atual',
    continuingTag: 'Sessão encerrada · ainda rodando',
    backToSession: 'Voltar à sessão',
    replay: 'Replay',
    sessionFallback: (id: string): string => `Sessão ${id}`,
    continued: 'você escolheu “deixar o segundo plano terminar”',
    doneAfterEnd: (n: number): string => `mais ${n} ${n === 1 ? 'concluída' : 'concluídas'} após o fim da sessão`,
    cron: {
      title: 'Tarefas agendadas',
      meta: 'Iniciadas automaticamente no horário · fora de qualquer sessão de voz',
    },
    orphan: {
      title: 'Automação / API externa',
      meta: 'Fora de qualquer sessão de voz',
    },
  },
  empty: {
    active: 'Nada em execução no momento.',
    failedAll: 'Nenhuma tarefa com falha.',
    failedLoaded: 'Nenhuma das tarefas carregadas falhou.',
    none: 'Nenhuma tarefa em segundo plano ainda. Em uma conversa, peça ao assistente algo mais pesado e a tarefa aparecerá aqui.',
  },
  attention: {
    title: 'Vale conferir',
    failed: (reason: string): string => `não deu certo: ${reason}`,
    unknownReason: 'motivo desconhecido',
  },
  ledger: {
    loaded: (n: number): string => `${n} ${n === 1 ? 'tarefa carregada' : 'tarefas carregadas'}`,
    total: (n: number): string => `${n} ${n === 1 ? 'tarefa' : 'tarefas'} no total`,
    hint: 'A lista começa com as tarefas mantidas na memória: as em andamento, as de sessões abertas, mais as 200 tarefas de conversa mais recentes e as 200 tarefas mais recentes iniciadas por agendamento, regra ou API externa (subtarefas acompanham a tarefa pai, em ordem de última atividade; logo após reiniciar, são os 200 registros mais recentes). As anteriores continuam no banco de dados local (brain_tasks): use “Carregar tarefas anteriores” no fim da lista. A contagem cobre apenas as tarefas principais carregadas; as subtarefas ficam recolhidas na tarefa pai',
  },
  earlier: {
    button: 'Carregar tarefas anteriores',
    loading: 'Buscando mais para trás…',
    noneNew: 'Nada novo desta vez: clique de novo para continuar voltando',
    added: (n: number): string => `${n === 1 ? '1 tarefa anterior encontrada e incluída' : `${n} tarefas anteriores encontradas e incluídas`} nos grupos acima`,
    addedWithFailed: (n: number, failed: number): string => `${n === 1 ? '1 tarefa anterior encontrada' : `${n} tarefas anteriores encontradas`} (${failed} com falha) e ${n === 1 ? 'incluída' : 'incluídas'} nos grupos acima`,
    pending: 'As tarefas anteriores continuam no banco de dados local',
    exhausted: 'Você chegou à tarefa mais antiga: esta lista é tudo o que existe',
    scopeNote: 'Agrupamento, filtros e contagens cobrem apenas o que foi carregado',
    note: (lead: string, tail: string): string => `${lead}. ${tail}`,
    loadFailed: (reason: string): string => `Falha ao carregar tarefas anteriores: ${reason}`,
  },
};
