/**
 * @fileoverview Launch-time glue between an OpenCode session and OCP.
 *
 * Every local OpenCode session on an OCP-enabled install is pinned to one proxy
 * KEY before the `Session` is constructed. The key (never the URL) rides
 * `OpenCodeConfig` into the registry's `ocp tui --proxy <key>` variant. If OCP is
 * enabled but cannot supply a proxy, the caller MUST refuse the launch rather
 * than silently running direct: the user's whole point is that OpenCode runs
 * through the pool.
 *
 * Remote and Docker sessions keep the plain launcher: `ocp` is a host-local
 * binary and the proxy file is host-local too, so promising a proxy there would
 * be a lie.
 *
 * @module ocp-session
 */

import type { OpenCodeConfig } from './types/session.js';
import { supportsOcpProxy } from './config/cli-registry/registry.js';
import { OcpClient, OcpError, readOcpSettings } from './ocp-client.js';
import { createOpenCodeSessionId } from './opencode-session-create.js';

export type OcpLaunchPreparation = { ok: true; config: OpenCodeConfig | undefined } | { ok: false; message: string };

export interface OcpLaunchOptions {
  remote?: boolean;
  docker?: boolean;
  /**
   * Directory the conversation belongs to. When set, a NEW OpenCode session is
   * created by OpenCode's own server before the TUI starts: a client-minted
   * `ses_<codeman-id>` is rejected by the free tier before the first reply,
   * while a server-created id can be resumed across proxy rotations.
   */
  workingDir?: string;
}

/**
 * Give the TUI a session id that OpenCode itself created. Without this, the
 * first prompt on a free-tier session dies with `provider.free-limit` on every
 * proxy — rotating the proxy cannot help because the wall is not IP-scoped.
 */
async function withServerCreatedSession(
  config: OpenCodeConfig,
  workingDir: string | undefined
): Promise<OpenCodeConfig> {
  if (config.continueSession || !workingDir) return config;
  const id = await createOpenCodeSessionId({
    cwd: workingDir,
    env: config.configContent ? { OPENCODE_CONFIG_CONTENT: config.configContent } : undefined,
  });
  return id ? { ...config, continueSession: id } : config;
}

function formatPool(pool: {
  total: number;
  ready: number;
  limited: number;
  dead: number;
  earliestCooldownAt: number | null;
}): string {
  const retry =
    pool.earliestCooldownAt && pool.earliestCooldownAt > Date.now()
      ? ` Earliest cooldown ends at ${new Date(pool.earliestCooldownAt).toISOString()}.`
      : '';
  return `Pool: ${pool.total} proxies, ${pool.ready} ready, ${pool.limited} limited, ${pool.dead} dead/other cooling.${retry}`;
}

function unavailableMessage(result: { error?: string; pool?: Parameters<typeof formatPool>[0] }): string {
  const pool = result.pool ? ` ${formatPool(result.pool)}` : '';
  return `OCP is enabled but has no proxy for this session (${result.error ?? 'no_proxy_ready'}).${pool} Run \`ocp doctor\`, then \`ocp scan\` and \`ocp probe\` in WSL.`;
}

function errorMessage(error: unknown): string {
  if (error instanceof OcpError) {
    const detail = error.detail ? ` ${error.detail}` : '';
    return `${error.message}.${detail} Check \`ocp doctor\` in WSL and the OCP settings.`;
  }
  return `OCP could not start this OpenCode session: ${error instanceof Error ? error.message : String(error)}. Check \`ocp doctor\` in WSL.`;
}

/**
 * Resolve the launcher/proxy for one OpenCode launch.
 *
 * `enabled=false` forces the plain binary even if the caller sent `launcher:
 * 'ocp'`, so a stale request cannot bypass the install-wide switch.
 */
export async function prepareOpenCodeLaunch(
  mode: string,
  config: OpenCodeConfig | undefined,
  options: OcpLaunchOptions = {}
): Promise<OcpLaunchPreparation> {
  if (!supportsOcpProxy(mode)) return { ok: true, config };

  if (options.remote || options.docker) {
    return { ok: true, config: { ...(config ?? {}), launcher: 'opencode' } };
  }

  const settings = await readOcpSettings();
  if (!settings.enabled) {
    return { ok: true, config: { ...(config ?? {}), launcher: 'opencode' } };
  }

  try {
    const client = new OcpClient(settings);
    const picked = await client.pick();
    if (!picked.ok || !picked.proxy) {
      return { ok: false, message: unavailableMessage(picked) };
    }
    const pinned: OpenCodeConfig = { ...(config ?? {}), launcher: 'ocp', proxyKey: picked.proxy.key };
    return { ok: true, config: await withServerCreatedSession(pinned, options.workingDir) };
  } catch (error) {
    return { ok: false, message: errorMessage(error) };
  }
}
