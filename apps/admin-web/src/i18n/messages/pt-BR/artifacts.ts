/** Textos da superfície "artifacts" (devem espelhar zh-CN/artifacts.ts). */
import type { artifacts as zh } from '../zh-CN/artifacts';
import type { Shape } from '../zh-CN';

export const artifacts: Shape<typeof zh> = {
  description: 'O que o segundo plano produziu e fotografou: artefatos, notas, saídas de comandos e fotos, organizados por dia',
  searchPlaceholder: 'Busca textual + semântica',
  all: (n: number): string => `Tudo ${n}`,
  empty: 'Nada aqui ainda. Em uma conversa, peça ao assistente para cuidar de alguma coisa.',
  emptyFiltered: 'Nada corresponde.',
  taskRef: (id: string): string => `Tarefa ${id}`,
  runNotExited: '[não encerrou corretamente]',
  resizeHandle: 'Arraste para redimensionar o painel de detalhes',
  closeDetail: 'Fechar detalhes',
  loadingBody: 'Buscando o texto completo…',
  bodyUnavailable: '(Texto completo indisponível: ele pode ter sido limpo ou não estar no namespace de memória atual. Esta é a prévia)',
};
