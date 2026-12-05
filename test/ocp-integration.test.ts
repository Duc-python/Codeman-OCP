/**
 * @fileoverview OCP launch/validation contract.
 *
 * `prepareOpenCodeLaunch()` is the one place that decides whether an OpenCode
 * session runs direct or through `ocp tui`. The tests pin the three answers that
 * matter: OCP off → plain launcher; OCP on with a proxy → `ocp` + key; OCP on
 * with no proxy → a refusal (never a silent direct launch). Remote sessions are
 * always plain because `ocp` and the proxy file are host-local.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const state = vi.hoisted(() => ({
  settings: {
    enabled: false,
    bin: 'ocp',
    autoRotate: true,
    maxRotations: 3,
    resumePrompt: 'continue',
    pickTimeoutMs: 15_000,
    openCodeOnly: false,
  },
  pick: null as null | {
    ok: boolean;
    proxy?: { key: string };
    pool?: { total: number; ready: number; limited: number; dead: number; earliestCooldownAt: number | null };
    error?: string;
  },
  throws: null as null | Error,
}));

const precreate = vi.hoisted(() => ({ id: null as string | null, calls: 0, dirs: [] as string[] }));

vi.mock('../src/opencode-session-create.js', () => ({
  createOpenCodeSessionId: vi.fn(async (options: { cwd: string }) => {
    precreate.calls += 1;
    precreate.dirs.push(options.cwd);
    return precreate.id;
  }),
}));

vi.mock('../src/ocp-client.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/ocp-client.js')>();
  return {
    ...real,
    readOcpSettings: vi.fn(async () => ({ ...state.settings })),
    OcpClient: class {
      async pick(): Promise<typeof state.pick> {
        if (state.throws) throw state.throws;
        return state.pick;
      }
    },
  };
});

import { prepareOpenCodeLaunch } from '../src/ocp-session.js';
import { defaultAgentMode, setOpenCodeOnly, resetOpenCodeOnlyCache } from '../src/opencode-only.js';
import { CreateSessionSchema, SettingsUpdateSchema } from '../src/web/schemas.js';

describe('prepareOpenCodeLaunch', () => {
  beforeEach(() => {
    state.throws = null;
    state.pick = null;
    state.settings = {
      enabled: false,
      bin: 'ocp',
      autoRotate: true,
      maxRotations: 3,
      resumePrompt: 'continue',
      pickTimeoutMs: 15_000,
      openCodeOnly: false,
    };
    precreate.id = null;
    precreate.calls = 0;
    precreate.dirs = [];
  });

  it('keeps the plain launcher while OCP is disabled', async () => {
    const result = await prepareOpenCodeLaunch('opencode', { launcher: 'ocp', proxyKey: 'old:1' });
    expect(result).toEqual({ ok: true, config: { launcher: 'opencode', proxyKey: 'old:1' } });
  });

  it('pins the picked proxy key and the ocp launcher when OCP is on', async () => {
    state.settings.enabled = true;
    state.pick = { ok: true, proxy: { key: 'proxy.example:3128' } };

    const result = await prepareOpenCodeLaunch('opencode', { model: 'free' });
    expect(result).toEqual({
      ok: true,
      config: { model: 'free', launcher: 'ocp', proxyKey: 'proxy.example:3128' },
    });
  });

  it('pins a server-created session id for a new local session', async () => {
    state.settings.enabled = true;
    state.pick = { ok: true, proxy: { key: 'proxy.example:3128' } };
    precreate.id = 'ses_serverCreated123';

    const result = await prepareOpenCodeLaunch('opencode', { model: 'free' }, { workingDir: '/tmp/work' });
    expect(result).toEqual({
      ok: true,
      config: {
        model: 'free',
        launcher: 'ocp',
        proxyKey: 'proxy.example:3128',
        continueSession: 'ses_serverCreated123',
      },
    });
    expect(precreate.calls).toBe(1);
    expect(precreate.dirs).toEqual(['/tmp/work']);
  });

  it('resumes an explicit session id without minting another one', async () => {
    state.settings.enabled = true;
    state.pick = { ok: true, proxy: { key: 'proxy.example:3128' } };

    const result = await prepareOpenCodeLaunch(
      'opencode',
      { continueSession: 'ses_existing' },
      { workingDir: '/tmp/work' }
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.config?.continueSession).toBe('ses_existing');
    expect(precreate.calls).toBe(0);
  });

  it('keeps the legacy client-minted fallback when pre-creation fails', async () => {
    state.settings.enabled = true;
    state.pick = { ok: true, proxy: { key: 'proxy.example:3128' } };
    precreate.id = null;

    const result = await prepareOpenCodeLaunch('opencode', undefined, { workingDir: '/tmp/work' });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.config?.continueSession).toBeUndefined();
    expect(precreate.calls).toBe(1);
  });

  it('never pre-creates a session for a remote or docker launch', async () => {
    state.settings.enabled = true;
    state.pick = { ok: true, proxy: { key: 'proxy.example:3128' } };

    await prepareOpenCodeLaunch('opencode', undefined, { remote: true, workingDir: '/tmp/work' });
    await prepareOpenCodeLaunch('opencode', undefined, { docker: true, workingDir: '/tmp/work' });
    expect(precreate.calls).toBe(0);
  });

  it('refuses the launch when the pool has no proxy', async () => {
    state.settings.enabled = true;
    state.pick = {
      ok: false,
      error: 'no_proxy_ready',
      pool: { total: 4, ready: 0, limited: 4, dead: 0, earliestCooldownAt: Date.now() + 60_000 },
    };

    const result = await prepareOpenCodeLaunch('opencode', undefined);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.message).toContain('no_proxy_ready');
      expect(result.message).toContain('4 proxies');
    }
  });

  it('turns an OCP crash into a refusal with a doctor hint', async () => {
    state.settings.enabled = true;
    state.throws = new Error('spawn ocp ENOENT');

    const result = await prepareOpenCodeLaunch('opencode', undefined);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain('ocp doctor');
  });

  it('never runs ocp for a remote session', async () => {
    state.settings.enabled = true;
    state.pick = { ok: true, proxy: { key: 'proxy.example:3128' } };

    const result = await prepareOpenCodeLaunch('opencode', { launcher: 'ocp' }, { remote: true });
    expect(result).toEqual({ ok: true, config: { launcher: 'opencode' } });
  });

  it('is a no-op for every other mode', async () => {
    state.settings.enabled = true;
    const result = await prepareOpenCodeLaunch('claude', undefined);
    expect(result).toEqual({ ok: true, config: undefined });
  });
});

describe('opencodeOnly', () => {
  afterEach(() => {
    resetOpenCodeOnlyCache();
  });

  it('rejects every agent mode except opencode, but keeps the shell', () => {
    setOpenCodeOnly(true);
    const base = { workingDir: '/tmp' };

    expect(CreateSessionSchema.safeParse({ ...base, mode: 'claude' }).success).toBe(false);
    expect(CreateSessionSchema.safeParse({ ...base, mode: 'codex' }).success).toBe(false);
    expect(CreateSessionSchema.safeParse({ ...base, mode: 'opencode' }).success).toBe(true);
    expect(CreateSessionSchema.safeParse({ ...base, mode: 'shell' }).success).toBe(true);
    expect(defaultAgentMode()).toBe('opencode');

    setOpenCodeOnly(false);
    expect(CreateSessionSchema.safeParse({ ...base, mode: 'claude' }).success).toBe(true);
    expect(defaultAgentMode()).toBe('claude');
  });
});

describe('OCP settings schema', () => {
  it('accepts the documented OCP block', () => {
    const parsed = SettingsUpdateSchema.safeParse({
      ocpEnabled: true,
      ocpBin: '/usr/local/bin/ocp',
      ocpConfigDir: '/home/me/.config/ocp',
      ocpAutoRotate: true,
      ocpMaxRotations: 5,
      ocpResumePrompt: 'continue',
      ocpPickTimeoutMs: 20_000,
      opencodeOnly: true,
    });
    expect(parsed.success).toBe(true);
  });

  it('rejects out-of-range rotation settings', () => {
    expect(SettingsUpdateSchema.safeParse({ ocpMaxRotations: 0 }).success).toBe(false);
    expect(SettingsUpdateSchema.safeParse({ ocpPickTimeoutMs: 500 }).success).toBe(false);
    expect(SettingsUpdateSchema.safeParse({ ocpResumePrompt: '' }).success).toBe(false);
  });
});
