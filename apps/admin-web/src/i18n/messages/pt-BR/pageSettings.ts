/** Textos da superfície "pageSettings" (devem espelhar zh-CN/pageSettings.ts). */
import type { pageSettings as zh } from '../zh-CN/pageSettings';
import type { Shape } from '../zh-CN';

export const pageSettings: Shape<typeof zh> = {
  button: 'Configurações',
  buttonHint: (title: string) => `Abrir ${title}`,
  close: 'Fechar configurações',
  empty: 'Nada para ajustar nesta página ainda: os painéis de configuração dela não estão no registro de configurações (o plugin está desativado ou o servidor é antigo).',
  registry: 'Registro de configurações',
  where: {
    memoryNamespace: 'Configurações desta página › Central de memória › Namespace de memória',
    memoryCenter: 'Configurações desta página › Central de memória',
    perception: 'Configurações desta página › Palavra de ativação e detecção de rosto',
  },
  pages: {
    memory: {
      title: 'Configurações de memória',
      description: 'A central de memória (namespace, quantidade e orçamento de tokens da injeção de memória de longo prazo, destilação L2) e como a memória da sessão em primeiro plano é comprimida. As alterações são salvas na hora e aplicadas imediatamente.',
    },
    automation: {
      title: 'Configurações de automação',
      description: 'Chaves, limiares e histerese da palavra de ativação e da detecção de rosto, além dos limiares do filtro de entrada das regras e das ações de disparo automático. As alterações são salvas na hora e aplicadas imediatamente.',
    },
    capabilities: {
      title: 'Configurações de capacidades',
      description: 'Configurações de serviço das ferramentas integradas (provedores de busca e chaves, tempo limite do read_web, …), o perfil padrão dos subagentes, substituições de perfil e limite de concorrência, e como as ferramentas dinâmicas são revisadas. As chaves por ferramenta continuam nas abas; o assistente de leitura no navegador está em Configurações › Leitura no navegador.',
    },
    canvas: {
      title: 'Configurações de canvas',
      description: 'Regras para os canvas criados pelo modelo em segundo plano: se código personalizado é permitido, limites de tamanho do código e de canvas por sessão, e se os eventos do canvas voltam para o segundo plano. Os modelos são gerenciados nesta página.',
    },
  },
  notes: {
    brainTools: 'As chaves por ferramenta estão na aba “Ferramentas de segundo plano” desta página; aqui ficam apenas as configurações de serviço.',
    agentRunner: 'A detecção local, o modo de execução e a chave de cada perfil estão na aba “Subagentes” desta página; aqui ficam o perfil padrão, o JSON bruto das substituições de perfil e o limite de concorrência.',
    toolRegistry: 'Ferramentas dinâmicas aguardando revisão são aprovadas ou rejeitadas na aba “Dinâmicas” desta página.',
  },
};
