/** Textos da superfície "embedding" (devem espelhar zh-CN/embedding.ts). */
import type { embedding as zh } from '../zh-CN/embedding';
import type { Shape } from '../zh-CN';

export const embedding: Shape<typeof zh> = {
  card: {
    title: 'Modelo de embedding local',
    intro:
      'Por padrão, a busca na memória calcula os embeddings neste computador: o texto nunca sai da máquina e nenhuma chave de API é necessária. O modelo nunca é baixado automaticamente: clique em “Baixar” aqui (o modelo padrão tem cerca de 129 MB e passa a valer assim que o download termina). Sem ele tudo continua funcionando; a busca na memória apenas usa correspondência textual por palavras-chave em vez de recuperação semântica.',
    loadFailed: 'Não foi possível ler o status do embedding local',
    state: {
      remote: 'Usando endpoint externo',
      notDownloaded: 'Modelo não baixado',
      downloading: 'Baixando',
      downloadFailed: 'Falha no download',
      failed: 'Indisponível',
      ready: 'Pronto',
    },
    downloadDefault: (mb) => `Baixar o modelo padrão (~${mb} MB)`,
    downloadSelected: (mb) => `Baixar o modelo selecionado (~${mb} MB)`,
    retryDownload: 'Tentar o download novamente',
    skipHint: 'Funciona sem ele: a busca na memória usa apenas correspondência textual por palavras-chave.',
    remoteNote: 'O método de embedding atual é um endpoint externo: o texto da memória é enviado para lá para ser vetorizado. Para voltar ao local, escolha “local” em “Método de embedding” acima; os modelos locais ainda podem ser baixados com antecedência ou excluídos aqui.',
    downloadStarted: 'Download iniciado; passa a valer automaticamente ao terminar',
    removed: 'Modelo excluído',
    models: 'Modelos',
    inUse: 'Em uso',
    selected: 'Selecionado',
    installed: 'Baixado',
    notInstalled: 'Não baixado',
    size: (mb) => `${mb} MB`,
    dim: (n) => `${n} dim.`,
    resident: (mb) => `~${mb} MB na memória depois de carregado`,
    download: 'Baixar',
    redownload: 'Baixar novamente',
    remove: 'Excluir',
    removeConfirm: (label) => `Excluir “${label}”? Será preciso baixá-lo de novo para ter recuperação semântica; até lá, a busca na memória volta à correspondência textual por palavras-chave.`,
    retry: 'Tentar novamente',
    progress: (receivedMb, totalMb, speedMb, source) => `${receivedMb}/${totalMb} MB${speedMb !== '' ? ` · ${speedMb} MB/s` : ''}${source !== '' ? ` · ${source}` : ''}`,
    verifying: 'Baixado, verificando SHA256…',
    failed: (error) => `Falha no download: ${error}`,
    engine: {
      title: 'Motor vetorial: ',
      idle: 'Não carregado (não usa memória; carrega automaticamente na primeira busca, com o modelo no lugar)',
      loading: 'Carregando…',
      ready: 'Carregado',
      failed: (detail) => `Indisponível: ${detail}`,
      loadMs: (ms) => `carregado em ${ms} ms`,
      lastEmbed: (ms) => `último embedding: ${ms} ms`,
    },
    vector: {
      on: 'Recuperação semântica ativa: busca na memória = texto por palavras-chave + similaridade vetorial, combinados.',
      off: 'No momento, apenas correspondência textual por palavras-chave (sem recuperação vetorial).',
    },
    dir: 'Pasta do modelo: ',
    source: 'Os modelos são baixados diretamente de fontes públicas (hf-mirror, um espelho do Hugging Face, ou huggingface.co) e verificados por SHA256; eles não vêm no instalador.',
  },
  modelNames: {
    'multilingual-e5-small': 'multilingual-e5-small int8 (padrão)',
    'multilingual-e5-large': 'multilingual-e5-large q8',
  },
};
