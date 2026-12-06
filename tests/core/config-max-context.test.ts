import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MODEL_MAX_CONTEXT,
  normalizeMaxContext,
} from '../../packages/coderix-core/src/config.js';

describe('DEFAULT_MODEL_MAX_CONTEXT', () => {
  it('is 512K tokens', () => {
    expect(DEFAULT_MODEL_MAX_CONTEXT).toBe(512 * 1024);
    expect(DEFAULT_MODEL_MAX_CONTEXT).toBe(524288);
  });
});

describe('normalizeMaxContext', () => {
  it('falls back to 512K when the window is missing or non-positive', () => {
    expect(normalizeMaxContext(undefined)).toBe(512 * 1024);
    expect(normalizeMaxContext(0)).toBe(512 * 1024);
    expect(normalizeMaxContext(-1)).toBe(512 * 1024);
  });

  it('preserves an explicitly declared positive window', () => {
    expect(normalizeMaxContext(128_000)).toBe(128_000);
    expect(normalizeMaxContext(1_000_000)).toBe(1_000_000);
    expect(normalizeMaxContext(512 * 1024)).toBe(512 * 1024);
  });
});
