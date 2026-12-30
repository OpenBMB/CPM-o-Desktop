/**
 * ACP（Agent Client Protocol v1）中我们用到的子集类型，字段名对照 @agentclientprotocol/sdk 1.6.0 的
 * schema/types.gen.d.ts。只建模客户端需要读写的字段；其余字段一律宽松透传（各家 agent 常带私有 `_meta`）。
 */

export const ACP_PROTOCOL_VERSION = 1;

/** 方法名（agent 侧：我们发起；client 侧：agent 向我们发起）。 */
export const ACP_METHODS = {
  initialize: 'initialize',
  sessionNew: 'session/new',
  sessionLoad: 'session/load',
  sessionResume: 'session/resume',
  sessionPrompt: 'session/prompt',
  sessionSteering: '_session/steering',
  sessionSetMode: 'session/set_mode',
  sessionCancel: 'session/cancel',
  sessionUpdate: 'session/update',
  requestPermission: 'session/request_permission',
  elicitationCreate: 'elicitation/create',
  elicitationComplete: 'elicitation/complete',
  cancelRequest: '$/cancel_request',
} as const;

export type AcpMeta = Record<string, unknown> | null | undefined;

export interface AcpHttpHeader {
  name: string;
  value: string;
}

export type AcpMcpServer =
  | { type: 'http' | 'sse'; name: string; url: string; headers: AcpHttpHeader[] }
  | { name: string; command: string; args: string[]; env: Array<{ name: string; value: string }> };

export interface AcpImplementation {
  name: string;
  title?: string | null;
  version: string;
}

export interface AcpAgentCapabilities {
  loadSession?: boolean;
  promptCapabilities?: { image?: boolean; audio?: boolean; embeddedContext?: boolean };
  mcpCapabilities?: { http?: boolean; sse?: boolean };
  sessionCapabilities?: {
    resume?: Record<string, unknown> | null;
    close?: Record<string, unknown> | null;
    list?: Record<string, unknown> | null;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface AcpAuthMethod {
  id: string;
  name: string;
  description?: string | null;
}

export interface AcpInitializeResponse {
  protocolVersion: number;
  _meta?: { steering?: { supported?: boolean } };
  agentCapabilities?: AcpAgentCapabilities;
  authMethods?: AcpAuthMethod[];
  agentInfo?: AcpImplementation | null;
}

export type AcpStopReason = 'end_turn' | 'max_tokens' | 'max_turn_requests' | 'refusal' | 'cancelled';

export interface AcpUsage {
  totalTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  thoughtTokens?: number | null;
  cachedReadTokens?: number | null;
  cachedWriteTokens?: number | null;
}

export interface AcpPromptResponse {
  stopReason: AcpStopReason | string;
  usage?: AcpUsage | null;
}

export interface AcpContentBlock {
  type: string;
  text?: string;
  [key: string]: unknown;
}

export type AcpToolKind =
  | 'read'
  | 'edit'
  | 'delete'
  | 'move'
  | 'search'
  | 'execute'
  | 'think'
  | 'fetch'
  | 'switch_mode'
  | 'other';

export type AcpToolCallStatus = 'pending' | 'in_progress' | 'completed' | 'failed';

/** tool_call / tool_call_update / request_permission.toolCall 的公共形状（全部字段可缺）。 */
export interface AcpToolCallFields {
  toolCallId?: string;
  title?: string | null;
  name?: string | null;
  kind?: AcpToolKind | string | null;
  status?: AcpToolCallStatus | string | null;
  content?: Array<{ type: string; content?: AcpContentBlock; [key: string]: unknown }> | null;
  /** 涉及的文件位置（ACP ToolCallLocation）；越界判定要并入它。 */
  locations?: Array<{ path?: string; line?: number | null; [key: string]: unknown }> | null;
  rawInput?: unknown;
  rawOutput?: unknown;
  _meta?: AcpMeta;
}

export interface AcpPlanEntry {
  content: string;
  priority?: string;
  status?: 'pending' | 'in_progress' | 'completed' | string;
}

/** session/update 的 update 字段（按 sessionUpdate 区分；未知变体原样保留）。 */
export type AcpSessionUpdate = {
  sessionUpdate: string;
  content?: AcpContentBlock;
  entries?: AcpPlanEntry[];
  used?: number;
  size?: number;
  cost?: { amount: number; currency: string } | null;
  [key: string]: unknown;
} & AcpToolCallFields;

export interface AcpSessionNotification {
  sessionId: string;
  update: AcpSessionUpdate;
}

export type AcpPermissionOptionKind = 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always';

export interface AcpPermissionOption {
  optionId: string;
  name: string;
  kind: AcpPermissionOptionKind | string;
}

export interface AcpRequestPermissionRequest {
  sessionId: string;
  toolCall: AcpToolCallFields;
  options: AcpPermissionOption[];
  _meta?: AcpMeta;
}

export type AcpRequestPermissionResponse = {
  outcome: { outcome: 'cancelled' } | { outcome: 'selected'; optionId: string };
};

/** elicitation/create 的属性 schema（只建模我们会映射的部分）。 */
export interface AcpElicitationProperty {
  type?: string;
  title?: string | null;
  description?: string | null;
  enum?: string[] | null;
  oneOf?: Array<{ const: string; title: string }> | null;
  items?: { enum?: string[]; anyOf?: Array<{ const: string; title: string }>; [key: string]: unknown };
  default?: unknown;
}

export interface AcpCreateElicitationRequest {
  mode?: string;
  message: string;
  sessionId?: string;
  requestedSchema?: {
    properties?: Record<string, AcpElicitationProperty>;
    required?: string[] | null;
  };
  [key: string]: unknown;
}

export type AcpElicitationContentValue = string | number | boolean | string[];

export type AcpCreateElicitationResponse =
  | { action: 'accept'; content?: Record<string, AcpElicitationContentValue> }
  | { action: 'decline' }
  | { action: 'cancel' };
