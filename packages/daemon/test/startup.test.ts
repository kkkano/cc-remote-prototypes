import { describe, expect, it } from 'vitest';
import { detectClaudeStartupPrompt } from '../src/state/startup.ts';

describe('detectClaudeStartupPrompt', () => {
  it('Bypass Permissions 默认停在 1. No, exit 时发送 Down + Enter 选中 Yes, I accept', () => {
    const screen = [
      'WARNING: Claude Code running in Bypass Permissions mode',
      'In Bypass Permissions mode, Claude Code will not ask for your approval before running potentially dangerous commands.',
      '',
      '❯ 1. No, exit',
      '  2. Yes, I accept',
      '',
      'Enter to confirm · Esc to exit',
    ].join('\n');
    expect(detectClaudeStartupPrompt(screen)).toEqual({
      kind: 'bypass',
      keys: ['\x1b[B', '\r'],
    });
  });

  it('Bypass Permissions 已选中 Yes, I accept 时仅发送 Enter', () => {
    const screen = [
      'WARNING: Claude Code running in Bypass Permissions mode',
      '  1. No, exit',
      '❯ 2. Yes, I accept',
    ].join('\n');
    expect(detectClaudeStartupPrompt(screen)).toEqual({
      kind: 'bypass',
      keys: ['\r'],
    });
  });

  it('目录信任确认默认停在 1. Yes, I trust this folder 时直接 Enter', () => {
    const screen = [
      'Quick safety check: Is this a project you created or one you trust?',
      'C:\\Users\\demo\\workspace',
      '',
      '❯ 1. Yes, I trust this folder',
      '  2. No, exit',
    ].join('\n');
    expect(detectClaudeStartupPrompt(screen)).toEqual({
      kind: 'trust',
      keys: ['\r'],
    });
  });

  it('Custom API Key 确认默认停在 2. No 时发送 Up + Enter 选中 1. Yes', () => {
    const screen = [
      'Detected a custom API key in your environment',
      'Do you want to use this API key?',
      '  1. Yes',
      '❯ 2. No (recommended)',
    ].join('\n');
    expect(detectClaudeStartupPrompt(screen)).toEqual({
      kind: 'custom_api_key',
      keys: ['\x1b[A', '\r'],
    });
  });

  it('普通工具权限审批与主界面不会被误判', () => {
    const toolApproval = [
      'Bash command',
      '  rm -rf ./dist',
      'Do you want to proceed?',
      '❯ 1. Yes',
      '  2. Yes, and don\'t ask again',
      '  3. No',
    ].join('\n');
    expect(detectClaudeStartupPrompt(toolApproval)).toBeNull();
    expect(detectClaudeStartupPrompt('❯ Try "refactor auth.ts"\n? for shortcuts')).toBeNull();
  });
});
