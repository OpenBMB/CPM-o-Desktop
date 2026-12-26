/**
 * 工具描述文案覆盖层：能力页（前台工具 / 后台工具 / 热注册）每行和详情抽屉里那段描述，是服务端目录给的中文原文
 * ——同一串文本也是喂给模型的 tool schema description，**不能把它翻译掉**（会改模型行为）。
 * 所以翻译只发生在前端这一层：拿服务端当场给的描述与 sources.ts 记的原文比对，一致才换成 tools/<locale> 的译文，
 * 对不上就照实显示服务端那一份。缺项回落：目标语言 → en → 服务端原文。
 *
 * 「对上原文才换」这条是本覆盖层与 config/ 覆盖层（按 namespace.key 直接替换）的唯一区别，为的是两种漂移：
 * - 上游改了提示词而译文没跟上：界面回到中文原文，不拿过期译文冒充；
 * - 用户在抽屉里「编辑工具提示词」覆盖过：显示他自己写的那份。
 *
 * 不认按名字定位，是因为同名工具前后台两份描述不同（calculate / map_search）：两个面都试一遍，按原文匹配自然选中对的那条。
 * 热注册工具与 MCP 工具的描述来自用户清单 / 三方服务端，不在本表里，一律原样显示。
 */
import { useMemo } from 'react';
import { isBuiltinLocale, SOURCE_LOCALE, useLocale, type BuiltinLocale, type Locale } from '../locale';
import { en } from './en';
import { TOOL_SOURCES } from './sources';

/** 键 `<surface>.<工具名>`（与 sources.ts 同一套键），值为该语言的译文。 */
export type ToolDescriptionOverlay = Record<string, string>;

const OVERLAYS: Partial<Record<BuiltinLocale, ToolDescriptionOverlay>> = { en };
/** 回落基准：只备了 en 时，fr / pt-BR / ru / ja / ko 也先给英文（与 config 覆盖层 help 回落同口径）。 */
const BASE: ToolDescriptionOverlay = en;
/** 同名工具的两份描述：按打开它的面优先，再试另一面。 */
const SURFACES = ['foreground', 'background'] as const;

function pickText(locale: Locale, id: string): string | undefined {
  return (isBuiltinLocale(locale) ? OVERLAYS[locale]?.[id] : undefined) ?? BASE[id];
}

/**
 * 服务端给的工具描述 → 当前语言的展示文案。原文语言、没收录、对不上原文时原样返回。
 * runtimeTail 的条目（原文尾巴是服务端每轮现算的，如 run_agent 的可用档位、show_canvas 的收藏模板清单）
 * 按静态前缀匹配，那截现算的尾巴空一格原样接在译文后面——宁可中英混排，也不吞掉运行期事实。
 */
export function localizeToolDescription(locale: Locale, name: string, description: string): string {
  if (locale === SOURCE_LOCALE) return description;
  const served = description.trim();
  if (served === '') return description;
  for (const surface of SURFACES) {
    const id = `${surface}.${name}`;
    const source = TOOL_SOURCES[id];
    const text = pickText(locale, id);
    if (source === undefined || text === undefined) continue;
    const head = source.text.trim();
    if (served === head) return text;
    if (source.runtimeTail === true && served.startsWith(head)) return `${text} ${served.slice(head.length).trimStart()}`;
  }
  return description;
}

/** 组件里用：`const shown = useToolDescription(tool.name, tool.description)`。 */
export function useToolDescription(name: string, description: string): string {
  const locale = useLocale();
  return useMemo(() => localizeToolDescription(locale, name, description), [locale, name, description]);
}
