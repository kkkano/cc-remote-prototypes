import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Profile } from '../src/config/schema.ts';

export const FAKE_CLAUDE = fileURLToPath(new URL('../../../fixtures/fake-agent/fake-claude.mjs', import.meta.url));
export const FAKE_CODEX = fileURLToPath(new URL('../../../fixtures/fake-agent/fake-codex.mjs', import.meta.url));

export function tmp(prefix = 'ccremote-test-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const a = s.address();
      const port = typeof a === 'object' && a ? a.port : 0;
      s.close(() => resolve(port));
    });
  });
}

export function profile(p: Partial<Profile> & { name: string }): Profile {
  return Profile.parse(p);
}

export function fakeProfile(name = 'fake', extra: Partial<Profile> = {}): Profile {
  return profile({ name, agent: 'claude', exec: process.execPath, args: [FAKE_CLAUDE], ...extra });
}

export async function until<T>(fn: () => T | undefined | null | false, timeoutMs = 10000, label = 'condition'): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error(`timeout waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}
