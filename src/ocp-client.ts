/**
 * @fileoverview The Codeman-side client for `ocp` (oc-quota): a small, typed
 * wrapper over the machine-readable commands the proxy control plane exposes.
 *
 * The contract is deliberately narrow and credential-free:
 * - `pick` returns a proxy KEY (`host:port`), never its URL;
 * - `report` records a verdict (`ok` / `limited` / `dead`);
 * - `status` returns pool counters and per-key cooldowns.
 *
 * The URL (which carries proxy credentials) stays inside `ocp`, which reads the
 * 0600 proxy file and injects the env vars into the OpenCode child. Codeman
 * never puts a proxy URL into settings, state.json, logs or an API response.
 *
 * @module ocp-client
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { dataPath } from './config/instance.js';

export type OcpProxyStatus = 'ok' | 'limited' | 'dead';

export interface OcpPool {
  total: number;
  ready: number;
  limited: number;
  dead: number;
  earliestCooldownAt: number | null;
}

export interface OcpProxy {
  key: string;
}

export interface OcpPickResult {
  ok: boolean;
  proxy?: OcpProxy;
  pool?: OcpPool;
  error?: string;
  lastError?: string | null;
}

export interface OcpReportResult {
  ok: boolean;
  proxy?: OcpProxy & { status: OcpProxyStatus; until: number | null; note: string };
  error?: string;
}

export interface OcpStatusEntry {
  key: string;
  status: OcpProxyStatus | 'new';
  until: number | null;
  note: string;
}

export interface OcpStatusResult {
  ok: boolean;
  config?: { model?: string; proxyFile?: string; stateFile?: string };
  pool: OcpPool;
  entries: OcpStatusEntry[];
  error?: string;
  message?: string;
}

export interface OcpSettings {
  enabled: boolean;
  bin: string;
  configDir?: string;
  autoRotate: boolean;
  maxRotations: number;
  resumePrompt: string;
  pickTimeoutMs: number;
  openCodeOnly: boolean;
}

export const OCP_DEFAULTS: OcpSettings = {
  enabled: false,
  bin: 'ocp',
  autoRotate: true,
  maxRotations: 3,
  resumePrompt: 'continue',
  pickTimeoutMs: 15_000,
  openCodeOnly: false,
};

/** Proxy keys are `host:port` or `[ipv6]:port`; the same shape `ocp` validates. */
export const OCP_PROXY_KEY_PATTERN = /^(?:[A-Za-z0-9._-]+|\[[0-9A-Fa-f:]+\]):\d{1,5}$/;

export class OcpError extends Error {
  constructor(
    readonly code: 'OCP_NOT_FOUND' | 'OCP_TIMEOUT' | 'OCP_BAD_OUTPUT' | 'OCP_COMMAND_FAILED',
    message: string,
    readonly detail?: string
  ) {
    super(message);
    this.name = 'OcpError';
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function parseJson(stdout: string, stderr: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(stdout);
    const record = asRecord(parsed);
    if (!record) throw new Error('not an object');
    return record;
  } catch {
    throw new OcpError(
      'OCP_BAD_OUTPUT',
      'ocp returned output Codeman could not parse',
      (stderr || stdout).slice(0, 500)
    );
  }
}

/**
 * Read the OCP block out of the app's `settings.json`. A malformed settings
 * file must not take the whole server down: fall back to the defaults, which
 * leave OCP OFF and therefore keep the existing plain-OpenCode behavior.
 */
export async function readOcpSettings(): Promise<OcpSettings> {
  let raw: Record<string, unknown> = {};
  try {
    const text = await fs.readFile(dataPath('settings.json'), 'utf-8');
    const parsed = JSON.parse(text);
    raw = asRecord(parsed) ?? {};
  } catch {
    // Missing or unreadable settings are normal on a fresh install.
  }

  const enabled = typeof raw.ocpEnabled === 'boolean' ? raw.ocpEnabled : OCP_DEFAULTS.enabled;
  const bin = asString(raw.ocpBin)?.trim() || OCP_DEFAULTS.bin;
  const configDir = asString(raw.ocpConfigDir)?.trim() || undefined;
  const autoRotate = typeof raw.ocpAutoRotate === 'boolean' ? raw.ocpAutoRotate : OCP_DEFAULTS.autoRotate;
  const maxRotations = asNumber(raw.ocpMaxRotations);
  const resumePrompt = asString(raw.ocpResumePrompt) ?? OCP_DEFAULTS.resumePrompt;
  const pickTimeoutMs = asNumber(raw.ocpPickTimeoutMs);

  return {
    enabled,
    bin,
    configDir,
    autoRotate,
    maxRotations:
      maxRotations !== undefined ? Math.max(1, Math.min(20, Math.trunc(maxRotations))) : OCP_DEFAULTS.maxRotations,
    resumePrompt: resumePrompt.slice(0, 200),
    pickTimeoutMs:
      pickTimeoutMs !== undefined
        ? Math.max(1_000, Math.min(60_000, Math.trunc(pickTimeoutMs)))
        : OCP_DEFAULTS.pickTimeoutMs,
    openCodeOnly: raw.opencodeOnly === true,
  };
}

/** The OCP CLI wrapper. One instance is cheap; callers construct it per operation. */
export class OcpClient {
  constructor(private readonly settings: OcpSettings) {}

  private env(): NodeJS.ProcessEnv {
    return {
      ...process.env,
      ...(this.settings.configDir ? { OCP_CONFIG_DIR: this.settings.configDir } : {}),
    };
  }

  private run(args: string[], timeoutMs = this.settings.pickTimeoutMs): Promise<string> {
    return new Promise((resolve, reject) => {
      execFile(
        this.settings.bin,
        args,
        {
          timeout: timeoutMs,
          maxBuffer: 1024 * 1024,
          env: this.env(),
          windowsHide: true,
        },
        (error, stdout, stderr) => {
          if (!error) {
            resolve(String(stdout));
            return;
          }
          const err = error as NodeJS.ErrnoException & { killed?: boolean };
          if (err.code === 'ENOENT') {
            reject(new OcpError('OCP_NOT_FOUND', `ocp not found: ${this.settings.bin}`));
            return;
          }
          if (err.killed || err.code === 'ETIMEDOUT') {
            reject(
              new OcpError(
                'OCP_TIMEOUT',
                `ocp ${args[0] ?? ''} timed out after ${timeoutMs}ms`,
                String(stderr).slice(0, 300)
              )
            );
            return;
          }
          // JSON commands exit 0 even for a normal "no proxy" answer. A non-zero
          // exit here is a real command failure; surface stderr without leaking
          // anything (ocp never prints proxy URLs).
          reject(
            new OcpError(
              'OCP_COMMAND_FAILED',
              `ocp ${args[0] ?? ''} failed`,
              (String(stderr) || String(stdout)).slice(0, 500)
            )
          );
        }
      );
    });
  }

  async pick(exclude: string[] = []): Promise<OcpPickResult> {
    const args = ['pick', '--json'];
    for (const key of exclude) args.push('--exclude', key);
    const stdout = await this.run(args);
    const record = parseJson(stdout, '');
    const proxy = asRecord(record.proxy);
    const pool = asRecord(record.pool);
    return {
      ok: record.ok === true,
      proxy: proxy && asString(proxy.key) ? { key: asString(proxy.key)! } : undefined,
      pool: pool
        ? {
            total: asNumber(pool.total) ?? 0,
            ready: asNumber(pool.ready) ?? 0,
            limited: asNumber(pool.limited) ?? 0,
            dead: asNumber(pool.dead) ?? 0,
            earliestCooldownAt: asNumber(pool.earliestCooldownAt) ?? null,
          }
        : undefined,
      error: asString(record.error),
      lastError: asString(record.lastError) ?? null,
    };
  }

  async report(key: string, status: OcpProxyStatus, note = ''): Promise<OcpReportResult> {
    if (!OCP_PROXY_KEY_PATTERN.test(key)) {
      throw new OcpError('OCP_COMMAND_FAILED', `invalid proxy key: ${key}`);
    }
    const args = ['report', '--json', '--proxy', key, '--status', status];
    if (note) args.push('--note', note.replace(/[\r\n]+/g, ' ').slice(0, 200));
    const stdout = await this.run(args);
    const record = parseJson(stdout, '');
    const proxy = asRecord(record.proxy);
    return {
      ok: record.ok === true,
      proxy:
        proxy && asString(proxy.key)
          ? {
              key: asString(proxy.key)!,
              status: (asString(proxy.status) as OcpProxyStatus) ?? status,
              until: asNumber(proxy.until) ?? null,
              note: asString(proxy.note) ?? '',
            }
          : undefined,
      error: asString(record.error),
    };
  }

  async status(): Promise<OcpStatusResult> {
    const stdout = await this.run(['status', '--json', '--all']);
    const record = parseJson(stdout, '');
    const pool = asRecord(record.pool);
    const entries = Array.isArray(record.entries) ? record.entries : [];
    return {
      ok: record.ok === true,
      config: asRecord(record.config) as OcpStatusResult['config'],
      pool: pool
        ? {
            total: asNumber(pool.total) ?? 0,
            ready: asNumber(pool.ready) ?? 0,
            limited: asNumber(pool.limited) ?? 0,
            dead: asNumber(pool.dead) ?? 0,
            earliestCooldownAt: asNumber(pool.earliestCooldownAt) ?? null,
          }
        : { total: 0, ready: 0, limited: 0, dead: 0, earliestCooldownAt: null },
      entries: entries.flatMap((value) => {
        const entry = asRecord(value);
        const key = entry && asString(entry.key);
        if (!entry || !key) return [];
        return [
          {
            key,
            status: (asString(entry.status) as OcpStatusEntry['status']) ?? 'new',
            until: asNumber(entry.until) ?? null,
            note: asString(entry.note) ?? '',
          },
        ];
      }),
      error: asString(record.error),
      message: asString(record.message),
    };
  }
}
