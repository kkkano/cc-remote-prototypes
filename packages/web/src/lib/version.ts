// 版本不同（含回退）只提示用户手动刷新，保留正在输入的草稿。
export const CLIENT_VERSION = import.meta.env.VITE_CCREMOTE_VERSION;
export function needsRefresh(serverVersion: string, clientVersion = CLIENT_VERSION): boolean {
  return serverVersion !== clientVersion;
}
