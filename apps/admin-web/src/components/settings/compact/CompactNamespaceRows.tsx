/**
 * 某配置面的紧凑行列表：useConfig(ns) 取 descriptor → compactRowsOf 过滤（档位 / only / exclude / 能力页与系统提示词组接管的字段 / visibleWhen / 搜索）
 * → 每字段一行 CompactFieldRow（名称在前 · 控件在后 · 说明进右侧解释面板）。顶部不渲染标题（由调用方 / 主弹窗渲染），空结果一行次要文字。
 * focusField：挂载后滚到该行（data-key）并高亮 2.4s（useFocusFlash）。
 * 组名（分组短名，没有短名用注册表 label）传给每行：光秃秃的「启用」开关显示成「启用 + 组名」（enabledSwitch.ts）。
 * 容器上把主题 token 写成 --cpm-cfg-* 变量供 compact.css 取色（随配色 / 玻璃主题，不写死白底）。
 */
import { useMemo, useRef, type CSSProperties } from 'react';
import { Alert, Spin } from 'antd';
import { useConfig } from '../../../hooks/useConfig';
import { useMessages } from '../../../i18n/messages';
import { ACCENT, LINE_STRONG, STATUS_CRITICAL, STATUS_OK, STATUS_WARNING, TEXT_PRIMARY, TEXT_SECONDARY } from '../../../theme/tokens';
import type { CompactTier } from '../../../store/advancedSettings';
import { rowHiddenFieldsOf } from '../promptFields';
import { namespaceShortLabel } from '../settingsSections';
import { CompactFieldRow } from './CompactFieldRow';
import { compactRowsOf } from './compactModel';
import { useFocusFlash } from './useFocusFlash';

export interface CompactNamespaceRowsProps {
  namespace: string;
  /** 默认 'common'。 */
  tier?: CompactTier;
  only?: readonly string[];
  exclude?: readonly string[];
  enumLabels?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** 滚动到该行并高亮 2.4s（data-key 属性）。 */
  focusField?: string;
  /** 按标签 / 说明 / 键名过滤（二级弹窗搜索框）。 */
  filter?: string;
  /** 末尾列锁定项（只读）；默认 tier !== 'common'。 */
  showLocked?: boolean;
  dense?: boolean;
  /** 没有一行可出时什么都不渲染（缺省出一句「没有匹配的设置项」）。 */
  hideEmpty?: boolean;
}

/** compact.css 取色用的变量（JS 主题 token → CSS 变量；主弹窗 body 与本容器各设一次，二级弹窗是 portal 所以自己也设）。 */
export const COMPACT_THEME_STYLE = {
  '--cpm-cfg-accent': ACCENT,
  '--cpm-cfg-text-primary': TEXT_PRIMARY,
  '--cpm-cfg-text-secondary': TEXT_SECONDARY,
  '--cpm-cfg-status-ok': STATUS_OK,
  '--cpm-cfg-status-warning': STATUS_WARNING,
  '--cpm-cfg-status-critical': STATUS_CRITICAL,
  '--cpm-cfg-status-neutral': LINE_STRONG,
} as CSSProperties;

export function CompactNamespaceRows({ namespace, tier = 'common', only, exclude, enumLabels, focusField, filter, showLocked, dense, hideEmpty = false }: CompactNamespaceRowsProps) {
  const m = useMessages();
  const effectiveEnumLabels = namespace === 'o5-adapter'
    ? {
        ...(enumLabels ?? {}),
        refAudioLang: m.settings.modelsPanel.editor.fields.refAudioLangOptions,
        maxSliceNums: { default: m.common.default },
      }
    : enumLabels;
  const { data, isLoading, error } = useConfig(namespace);
  const rows = useMemo(
    () =>
      compactRowsOf(data, {
        tier,
        ...(only !== undefined ? { only } : {}),
        ...(exclude !== undefined ? { exclude } : {}),
        hidden: rowHiddenFieldsOf(namespace),
        ...(filter !== undefined ? { filter } : {}),
        ...(showLocked !== undefined ? { showLocked } : {}),
      }),
    [data, tier, only, exclude, namespace, filter, showLocked],
  );

  const rootRef = useRef<HTMLDivElement>(null);
  const flashKey = useFocusFlash(rootRef, focusField, data !== undefined);
  if (isLoading && data === undefined) {
    return (
      <div className="cpm-cfg-rows cpm-cfg-rows-loading" data-namespace={namespace} style={COMPACT_THEME_STYLE}>
        <Spin size="small" style={{ display: 'block', margin: '12px auto' }} />
      </div>
    );
  }
  if (error || data === undefined) {
    return <Alert type="error" showIcon message={m.settings.namespacePanel.loadFailed(namespace)} description={error !== null && error !== undefined ? String(error) : undefined} />;
  }
  const groupName = namespaceShortLabel(m.settings, namespace) ?? data.label;
  if (rows.length === 0 && hideEmpty) return null;
  return (
    <div ref={rootRef} className="cpm-cfg-rows" data-namespace={namespace} data-tier={tier} style={COMPACT_THEME_STYLE}>
      {rows.length === 0 ? (
        <div className="cpm-cfg-empty">{m.settings.compact.noFields}</div>
      ) : (
        rows.map((row) => (
          <CompactFieldRow
            key={row.field.key}
            namespace={namespace}
            row={row}
            enumLabels={effectiveEnumLabels}
            dense={dense}
            focused={flashKey === row.field.key}
            groupName={groupName}
          />
        ))
      )}
    </div>
  );
}
