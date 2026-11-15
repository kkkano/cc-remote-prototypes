import { describe, expect, it } from 'vitest';
import { needsRefresh } from './version.ts';

describe('网页与后台版本', () => {
  it('相同版本不提示，升级和回退都提示手动刷新', () => {
    expect(needsRefresh('0.1.0', '0.1.0')).toBe(false);
    expect(needsRefresh('0.2.0', '0.1.0')).toBe(true);
    expect(needsRefresh('0.1.0', '0.2.0')).toBe(true);
  });
});
