import { describe, expect, it } from 'vitest';
import { detectOpenCodeFailure, ocpStatusForFailure } from '../src/opencode-quota-patterns.js';

describe('detectOpenCodeFailure', () => {
  it('detects the OpenCode free-tier wall', () => {
    const detection = detectOpenCodeFailure(
      '! Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going.'
    );
    expect(detection).toMatchObject({ kind: 'quota' });
    expect(detection?.matched).toContain('Free usage limit reached');
    expect(ocpStatusForFailure('quota')).toBe('limited');
  });

  it('detects a provider 429 only on an error line', () => {
    expect(detectOpenCodeFailure('! provider error: 429 Too Many Requests from upstream')).toMatchObject({
      kind: 'rate_limit',
    });
    expect(ocpStatusForFailure('rate_limit')).toBe('limited');
  });

  it('does not treat prose or code containing 429 as a quota wall', () => {
    expect(detectOpenCodeFailure('The HTTP status 429 means the client was rate limited.')).toBeNull();
    expect(detectOpenCodeFailure('const status = 429; // too many requests')).toBeNull();
  });

  it('does not treat a user prompt echoed in the pane as a quota wall', () => {
    expect(detectOpenCodeFailure('fix the rate limit error in src/http.ts')).toBeNull();
    expect(detectOpenCodeFailure('why does the provider error on 401?')).toBeNull();
  });

  it('detects a dead proxy on an error line', () => {
    expect(
      detectOpenCodeFailure('! ECONNREFUSED: Unable to connect. Is the computer able to access the url?')
    ).toMatchObject({ kind: 'proxy_dead' });
    expect(ocpStatusForFailure('proxy_dead')).toBe('dead');
  });

  it('detects ocp tui refusing a cooling or unreachable proxy', () => {
    expect(detectOpenCodeFailure('ocp: proxy unreachable: proxy.example:3128')).toMatchObject({
      kind: 'proxy_dead',
    });
    expect(detectOpenCodeFailure('ocp: proxy proxy.example:3128 is cooling until 2026-12-04T20:00:00Z')).toMatchObject({
      kind: 'proxy_dead',
    });
  });

  it('detects an auth failure on an error line', () => {
    expect(detectOpenCodeFailure('! Invalid credential: authentication_error')).toMatchObject({
      kind: 'auth',
    });
    expect(ocpStatusForFailure('auth')).toBe('dead');
  });

  it('returns the last actionable line', () => {
    const detection = detectOpenCodeFailure(
      ['! ECONNREFUSED: Unable to connect.', '! Free usage limit reached. Connect a provider.'].join('\n')
    );
    expect(detection?.kind).toBe('quota');
  });

  it('returns null for ordinary output', () => {
    expect(detectOpenCodeFailure('Build finished in 2.4s\nAll tests passed')).toBeNull();
    expect(detectOpenCodeFailure('')).toBeNull();
  });
});
