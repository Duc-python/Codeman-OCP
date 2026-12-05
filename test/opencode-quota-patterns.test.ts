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

  it('detects the OpenCode 2.4.5 free-messages wall', () => {
    const detection = detectOpenCodeFailure(
      [
        "You've used today's free messages. They reset at 7:00 AM · 12/6/2026.",
        'Upgrade to OpenCode Go → /connect · Switch model → /models',
      ].join('\n')
    );
    expect(detection).toMatchObject({ kind: 'quota' });
    expect(detection?.matched).toContain("today's free messages");
    expect(ocpStatusForFailure('quota')).toBe('limited');
  });

  it('turns a noisy repaint into a stable key and a short snippet', () => {
    const wall = "You've used today's free messages. They reset at 7:00 AM · 12/6/2026.";
    // The charset designation and the cursor-style CSI with an intermediate
    // space are what the old simple strip left behind; the spinner frames are
    // what changes between repaints.
    const first = `\x1b(B\x1b[1 q ⠹ New seson \x1b(B \x1b[38;5;2m ${wall} Upgrade to OpenCode Go`;
    const second = `\x1b(B\x1b[?25l \x1b[2K • another spinner frame ${wall} \x1b(B Upgrade to OpenCode Go`;
    const a = detectOpenCodeFailure(first);
    const b = detectOpenCodeFailure(second);
    expect(a?.kind).toBe('quota');
    expect(a?.matched).not.toContain('\x1b');
    expect(a?.matched.length).toBeLessThan(250);
    expect(a?.matched).toContain("today's free messages");
    expect(a?.key).toBe(b?.key);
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
