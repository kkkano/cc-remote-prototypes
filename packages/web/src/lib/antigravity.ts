import { validDesktopModel } from '@ccremote/protocol/antigravity';

export function desktopOperationId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

// ConversationService 与 send-message 都接受别名和完整模型 ID。深度是具体型号的一部分。
const gemini = ['low', 'medium', 'high', 'xhigh'];
const claude = ['low', 'medium', 'high', 'max'];
export const desktopEffortLabels: Record<string, string> = { low: '低', medium: '中', high: '高', xhigh: '极高', max: '最高' };
export const desktopModels: { id: string; label: string; levels: string[]; defaultLevel?: string }[] = [
  { id: 'flash_lite', label: 'Flash Lite', levels: [] },
  { id: 'flash', label: 'Flash', levels: [] },
  { id: 'pro', label: 'Pro', levels: [] },
  { id: 'gemini-4-neon', label: 'Gemini 4 Neon', levels: gemini, defaultLevel: 'high' },
  { id: 'gemini-helium', label: 'Gemini Helium', levels: gemini, defaultLevel: 'high' },
  { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon', levels: ['low', 'medium', 'high'] },
  { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', levels: gemini },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', levels: claude },
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', levels: claude },
];

export function desktopModelInfo(id?: string) {
  for (const model of desktopModels) {
    if (!model.levels.length && id === model.id) return { model, label: model.label };
    const effort = model.levels.find((level) => `${model.id}-${level}` === id);
    if (effort) return { model, effort, label: `${model.label} · ${effort}` };
  }
  return { label: id || '跟随桌面' };
}

// 只影响当前页面里这个会话后续发送的消息。最近实际使用的型号由桌面记录回报。
export function selectedDesktopModel(sid: string): string | undefined {
  try {
    const value = sessionStorage.getItem(`ccremote.model.${sid}`);
    if (value && validDesktopModel(value)) return value;
  } catch { /* 浏览器禁用本机存储 */ }
}

export function saveDesktopModel(sid: string, value?: string) {
  try {
    if (value) sessionStorage.setItem(`ccremote.model.${sid}`, value);
    else sessionStorage.removeItem(`ccremote.model.${sid}`);
  } catch { /* 选择仍保留在当前输入栏中 */ }
}
