/** Textos da superfície "readiness" (devem espelhar zh-CN/readiness.ts). */
import type { readiness as zh } from '../zh-CN/readiness';
import type { Shape } from '../zh-CN';

export const readiness: Shape<typeof zh> = {
  title: 'Prontidão',
  refresh: 'Verificar novamente',
  close: 'Fechar',
  cadence: 'As verificações rodam automaticamente a cada 30 segundos',
  summary: {
    checking: 'Verificando…',
    unavailable: 'Verificação de integridade indisponível',
    unavailableHint: 'Não foi possível acessar /health/precheck. Confirme que o servidor está em execução e clique em “Verificar novamente”.',
    ready: 'Tudo certo para começar',
    pending: (n) => `Pronto para começar · ${n} ${n === 1 ? 'item pede' : 'itens pedem'} atenção`,
    blocked: (n) => `${n === 1 ? 'Falta' : 'Faltam'} ${n} ${n === 1 ? 'item' : 'itens'} para começar`,
    blockedNames: (names) => `Pendências: ${names.join(', ')}`,
    counts: (ok, total) => `${ok}/${total} OK`,
  },
  goHandle: 'Resolver',
  link: {
    title: 'Conexão de voz',
    line: (state) => `Conexão atual: ${state}`,
    lineWithReason: (state, reason) => `Conexão atual: ${state} (${reason})`,
    idle: 'ociosa',
    unknown: 'desconhecida',
  },
  entry: {
    open: 'Clique para abrir Prontidão',
  },
  footer: {
    rerunGuide: 'Refazer o guia de configuração',
    rerunGuideHint: 'Passe por ele de novo: escolha um modelo de voz, preencha o endpoint, diga uma frase de teste.',
  },
};
