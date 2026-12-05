/**
 * @fileoverview Pure agent-skill path helpers.
 *
 * These live apart from `hooks-config.ts` because `src/cli.ts` needs them while
 * registering the `skill` commands, and `hooks-config.ts` pulls in the workspace
 * settings/hook graph (route helpers, git-fetch, keep-warm). Keeping the path
 * arithmetic here keeps `codeman --help` cheap; `hooks-config.ts` re-exports every
 * symbol so existing imports keep working.
 *
 * @module config/agent-skill-paths
 */

import { join } from 'node:path';
import type { AgentSkillDir, CliCapabilities } from './cli-registry/types.js';

/**
 * Claude Code's project skills directory, and the meaning `agentSkillInjection: true`
 * had before `capabilities.agentSkillDir` existed.
 */
export const CLAUDE_AGENT_SKILL_DIR: AgentSkillDir = '.claude/skills';

/**
 * The workspace-relative skills directory this CLI scans, i.e. where its sessions get
 * the skill, or `null` when they get none. Pure registry data, so no call site
 * branches on a CLI id.
 */
export function agentSkillDir(
  capabilities: Pick<CliCapabilities, 'agentSkillInjection' | 'agentSkillDir'> | undefined
): AgentSkillDir | null {
  if (!capabilities?.agentSkillInjection) return null;
  return capabilities.agentSkillDir ?? CLAUDE_AGENT_SKILL_DIR;
}

/** `<casePath>/<dir>/codeman`, the directory the skill's SKILL.md lives in. */
export function agentSkillDirFor(casePath: string, dir: AgentSkillDir): string {
  return join(casePath, dir, 'codeman');
}
