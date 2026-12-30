/** Textos da superfície "desktop" (devem espelhar zh-CN/desktop.ts). */
import type { desktop as zh } from '../zh-CN/desktop';
import type { Shape } from '../zh-CN';

export const desktop: Shape<typeof zh> = {
  reveal: {
    mac: 'Mostrar no Finder',
    windows: 'Mostrar no Explorador de Arquivos',
    linux: 'Abrir no gerenciador de arquivos',
  },
  revealFailed: (reason) => `Não foi possível abrir o local: ${reason}`,
  openLinkFailed: (reason) => `Não foi possível abrir o link no navegador: ${reason}`,
  errors: {
    platform_unsupported: 'Esta ação não está disponível neste sistema',
    opener_unavailable: 'Nenhum programa para abrir foi encontrado neste sistema (o Linux precisa do xdg-open, geralmente instalado com o xdg-utils)',
    opener_failed: 'O sistema não conseguiu concluir a abertura',
  },
  screenShare: {
    mac: 'O compartilhamento de tela não começou: o cliente para desktop não permite compartilhar a tela dentro do app em versões do macOS anteriores à 15. Vá em Configurações › Sobre e atualizações, clique em “Abrir no navegador” e compartilhe por lá.',
    windows: 'O compartilhamento de tela não começou: o sistema não permitiu que o cliente para desktop compartilhasse a tela. Você pode ir em Configurações › Sobre e atualizações, clicar em “Abrir no navegador” e compartilhar por lá.',
    linux: 'O compartilhamento de tela não começou: o cliente para desktop não permite compartilhar a tela dentro do app no Linux. Vá em Configurações › Sobre e atualizações, clique em “Abrir no navegador” e compartilhe por lá.',
    browser: 'Este navegador não permite compartilhar a tela. Use uma versão recente do Chrome, Edge ou Safari.',
  },
};
