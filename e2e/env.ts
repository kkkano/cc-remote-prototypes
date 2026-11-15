// E2E 后台程序和测试共用的固定参数。
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const E2E_PORT = 47231;
export const E2E_TOKEN = 'e2e-token-0123456789abcdef0123456789';
/** 后台程序的运行目录；每次启动时清空 */
export const E2E_HOME = join(tmpdir(), 'ccremote-e2e');
/** fake-claude 把收到的原始输入追加到这里 */
export const E2E_INPUT_LOG = join(E2E_HOME, 'input.log');
/** 会话的工作目录 */
export const E2E_WORK = join(E2E_HOME, 'work').replace(/\\/g, '/');
/** 推送记录（内存渠道写到这里，每行一条 JSON） */
export const E2E_PUSH_LOG = join(E2E_HOME, 'push.log');
/** 密码登录的哈希文件（测试里临时开启） */
export const E2E_PASSWORD_FILE = join(E2E_HOME, 'password.json');
