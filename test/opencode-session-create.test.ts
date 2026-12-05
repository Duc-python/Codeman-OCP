/**
 * @fileoverview Parsing contract for the OpenCode session pre-create probe.
 *
 * The probe runs `opencode --standalone api POST /api/session`; this suite pins
 * the response shapes the CLI/OpenAPI layer has produced (single line, pretty
 * JSON, an unrelated log line) and the rejection cases that must fall back to
 * the legacy client-minted id.
 */

import { describe, expect, it } from 'vitest';
import { buildOpenCodeSessionCreateArgs, parseOpenCodeSessionId } from '../src/opencode-session-create.js';

describe('parseOpenCodeSessionId', () => {
  it('reads the server-generated id from the documented response', () => {
    expect(parseOpenCodeSessionId('{"data":{"id":"ses_dbb46ca2dffeAhTFOhTNtF5yg8"}}')).toBe(
      'ses_dbb46ca2dffeAhTFOhTNtF5yg8'
    );
  });

  it('tolerates pretty-printed JSON', () => {
    const stdout = JSON.stringify({ data: { id: 'ses_serverCreated123' } }, null, 2);
    expect(parseOpenCodeSessionId(stdout)).toBe('ses_serverCreated123');
  });

  it('skips a log line before the response', () => {
    const stdout = ['level=error msg="warming catalog"', '{"data":{"id":"ses_afterLog123"}}'].join('\n');
    expect(parseOpenCodeSessionId(stdout)).toBe('ses_afterLog123');
  });

  it('rejects a response without a valid ses_ id', () => {
    expect(parseOpenCodeSessionId('{"data":{}}')).toBeNull();
    expect(parseOpenCodeSessionId('{"data":{"id":"not-a-session"}}')).toBeNull();
    expect(parseOpenCodeSessionId('{"error":"boom"}')).toBeNull();
    expect(parseOpenCodeSessionId('')).toBeNull();
  });
});

describe('buildOpenCodeSessionCreateArgs', () => {
  it('creates a session without sending a prompt', () => {
    expect(buildOpenCodeSessionCreateArgs()).toEqual(['--standalone', 'api', 'POST', '/api/session', '-d', '{}']);
  });
});
