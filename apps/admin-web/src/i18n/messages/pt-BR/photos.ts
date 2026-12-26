/** Textos da superfície "photos" (devem espelhar zh-CN/photos.ts). */
import type { photos as zh } from '../zh-CN/photos';
import type { Shape } from '../zh-CN';

export const photos: Shape<typeof zh> = {
  kind: 'Foto',
  takenToast: 'Foto tirada e salva em Artefatos',
  alt: (time: string): string => `Foto tirada em ${time}`,
  previewHint: 'Clique para ver em tamanho real',
  missing: 'Esta foto não está mais disponível',
  save: 'Salvar',
  saveHint: 'Salvar na pasta Downloads',
  savedToast: (file: string): string => `Salva em Downloads: ${file}`,
  saveFailed: (reason: string): string => `Falha ao salvar: ${reason}`,
  delete: 'Excluir',
  deleteConfirm: 'Excluir esta foto?',
  deleteConfirmHint: 'O arquivo de imagem também é excluído e não pode ser recuperado.',
  deleteOk: 'Excluir',
  deleteCancel: 'Cancelar',
  deletedToast: 'Foto excluída',
  deleteFailed: (reason: string): string => `Falha ao excluir: ${reason}`,
  artifacts: {
    filter: (n: number): string => `Fotos ${n}`,
    title: (time: string): string => `Foto · ${time}`,
    resolution: 'Resolução',
    size: 'Tamanho',
    takenAt: 'Tirada em',
    openSession: 'Abrir sessão',
  },
  shutter: {
    countdownLabel: (seconds: number): string => `Tirando foto em ${seconds} s`,
  },
};
