/**
 * 语言切换器（引导页右上角 / 设置 › 语言 共用）：「跟随系统（当前解析结果）」+ 内置七种语言 + 自定义语言包，各语言用自己的写法显示。
 * 切换即生效（zustand store + localStorage），不需要刷新；自定义语言包加载完成后（store revision 变化）自动刷新选项。
 */
import { GlobalOutlined } from '@ant-design/icons';
import { Select } from 'antd';
import { useMessages } from './messages';
import { LOCALES, customLocaleCodes, localeMeta, resolveLocale, useLocaleStore, type LocalePreference } from './locale';

export interface LocaleSwitcherProps {
  size?: 'small' | 'middle' | 'large';
  style?: React.CSSProperties;
  /** 不出「跟随系统」项（只列语言）。 */
  hideAuto?: boolean;
  /** 出地球小图标前缀。 */
  icon?: boolean;
}

export function LocaleSwitcher({ size = 'small', style, hideAuto = false, icon = true }: LocaleSwitcherProps) {
  const m = useMessages();
  const preference = useLocaleStore((state) => state.preference);
  const setPreference = useLocaleStore((state) => state.setPreference);
  const autoNative = localeMeta(resolveLocale('auto')).native;
  const options: Array<{ value: LocalePreference; label: string }> = [
    ...(hideAuto ? [] : [{ value: 'auto' as const, label: m.common.language.autoResolved(autoNative) }]),
    ...LOCALES.map((locale) => ({ value: locale as LocalePreference, label: localeMeta(locale).native })),
    ...customLocaleCodes().map((locale) => ({ value: locale as LocalePreference, label: localeMeta(locale).native })),
  ];
  return (
    <Select<LocalePreference>
      className="cpm-locale-switcher"
      size={size}
      value={preference}
      options={options}
      onChange={(value) => setPreference(value)}
      aria-label={m.common.language.label}
      style={{ minWidth: 168, ...style }}
      {...(icon ? { prefix: <GlobalOutlined /> } : {})}
    />
  );
}
