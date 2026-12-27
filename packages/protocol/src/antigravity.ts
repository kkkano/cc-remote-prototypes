// 独立安装的 Sidecar 和网页共用相同的参数边界，无需加载 WebSocket 协议依赖。
export const DESKTOP_OPERATION_ID = /^[a-f0-9]{32}$/;
export const DESKTOP_MODEL_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
export const DESKTOP_TEXT_LIMIT = 12_000;
export const DESKTOP_TITLE_LIMIT = 160;

export function validDesktopModel(model: unknown): boolean {
  return model === undefined || (typeof model === 'string' && DESKTOP_MODEL_ID.test(model));
}

export function desktopSid(sid: string): boolean {
  return /^ag_[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(sid);
}
