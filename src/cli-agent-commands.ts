/**
 * @fileoverview Commander metadata for `codeman agent …`.
 *
 * Registration is deliberately separated from `cli-agent.ts`: the implementation
 * imports the CLI registry (and its Zod schema), which is a large module graph that
 * every `--help` and unrelated command would otherwise pay for. The actions here
 * import `cli-agent.js` on first use. Descriptions, options and defaults are the
 * command's public surface; keep them in sync with `skills/codeman` and
 * `test/cli-agent.test.ts`.
 *
 * @module cli-agent-commands
 */

import type { Command } from 'commander';

type AgentModule = typeof import('./cli-agent.js');

/**
 * Load the implementation only when a verb actually runs. `work` receives the
 * module so option-to-payload mapping can stay next to the command definition
 * without a static import.
 */
function dispatch<T>(work: (mod: AgentModule) => T | Promise<T>): Promise<T> {
  return import('./cli-agent.js').then(work);
}

/** Register `codeman agent …` on the program. */
export function registerAgentCommands(program: Command): Command {
  const agent = program
    .command('agent')
    .description(
      'Talk to other sessions from inside one (any CLI mode): list, spawn, send, wait, read, interrupt, rm, the inbox: post, report, assign, inbox, ack, and the experimental, opt-in inspect, stage, submit'
    );

  agent
    .command('ls')
    .alias('list')
    .description('List sessions; * marks this one')
    .option('--json', 'Machine-readable output')
    .action((options: { json?: boolean }) => dispatch((mod) => mod.run(Boolean(options.json), mod.agentLs)));

  agent
    .command('spawn [case]')
    .description('Start a worker in cwd, an existing directory, or a named case; wait for its composer where supported')
    .option('-m, --mode <mode>', 'Run mode id, as the Run menu names it', 'claude')
    .option('-n, --name <name>', 'Session name shown in the UI')
    .option(
      '--working-dir <directory>',
      'Existing project directory (defaults to cwd when no case is given; a cwd of HOME is refused, pass it explicitly)'
    )
    .option('--no-ready', 'Return as soon as the session exists, without the readiness wait')
    .option('-t, --timeout <ms>', 'Readiness budget in ms', '60000')
    .option('--json', 'Machine-readable output')
    .action(
      (
        caseName: string | undefined,
        options: { mode: string; name?: string; workingDir?: string; ready: boolean; timeout?: string; json?: boolean }
      ) =>
        dispatch((mod) =>
          mod.run(Boolean(options.json), (deps) =>
            mod.agentSpawn(deps, {
              caseName,
              workingDir: options.workingDir,
              mode: options.mode,
              name: options.name,
              ready: options.ready,
              timeoutMs: mod.parsePositiveInt(options.timeout, mod.DEFAULT_WAIT_MS),
            })
          )
        )
    );

  agent
    .command('send <id> <text...>')
    .description(
      'Type a prompt into another session and press Enter (ONE quoted argument, printable text only; a prompt that starts with "-" goes after --: send <id> -- "- fix the bug")'
    )
    .option('-w, --wait', 'Block until end of turn (the default signal set; see --until)')
    .option('-u, --until <signals>', 'Signals to wait for, comma list such as stop,exit (implies --wait)')
    .option('-t, --timeout <ms>', 'Wait budget in ms (with --wait)', '60000')
    .option('--no-enter', 'Type the text without submitting it')
    .option('--client-id <id>', 'Exactly-once tag (default: one per calling session)')
    .option(
      '--seq <n>',
      'Sequence number for the tag (default: the current epoch ms). Must stay monotonic per client id: a reused or lower value is a silent duplicate, nothing is typed'
    )
    .option('--json', 'Machine-readable output')
    .action(
      (
        id: string,
        words: string[],
        options: {
          wait?: boolean;
          until?: string;
          timeout?: string;
          enter: boolean;
          clientId?: string;
          seq?: string;
          json?: boolean;
        }
      ) =>
        dispatch((mod) =>
          mod.run(Boolean(options.json), (deps) => {
            const prompt = mod.sendPromptFromArgs(words);
            if ('error' in prompt) return Promise.resolve(mod.fail(deps, prompt.error, mod.EXIT.refused));
            return mod.agentSend(deps, {
              id,
              text: prompt.text,
              enter: options.enter,
              wait: options.until ?? (options.wait ? true : undefined),
              timeoutMs: mod.parsePositiveInt(options.timeout, mod.DEFAULT_WAIT_MS),
              clientId: options.clientId,
              seq: options.seq === undefined ? undefined : mod.parsePositiveInt(options.seq, 1, '--seq'),
            });
          })
        )
    );

  agent
    .command('wait <id>')
    .description(
      'Block until a signal (--until) or an output marker (--match) — timeout exits 2, a dead worker exits 3'
    )
    .option(
      '-u, --until <signals>',
      'Comma list: stop,idle,exit,working,blocked (stop needs hook signals for the session, blocked hooks or a dialog Codeman reads off the screen, as for codex; where there are none the server answers 400, passed through)'
    )
    .option(
      '-m, --match <marker>',
      'Literal substring to wait for in the output (ANSI-stripped, no regex). The echo of your own prompt is output too, so never put the marker verbatim in the prompt: ask for it in halves ("print WORKDONE followed by _4711") and wait on the joined form (WORKDONE_4711)'
    )
    .option('--from <where>', 'buffer (scan existing output first, the default) or now', 'buffer')
    .option('--nocase', 'Case-insensitive --match')
    .option('--fresh', 'Require an actual transition (--until only)')
    .option('-t, --timeout <ms>', 'Budget in ms', '60000')
    .option('--json', 'Machine-readable output')
    .action(
      (
        id: string,
        options: {
          until?: string;
          match?: string;
          from: string;
          nocase?: boolean;
          fresh?: boolean;
          timeout?: string;
          json?: boolean;
        }
      ) =>
        dispatch((mod) =>
          mod.run(Boolean(options.json), (deps) =>
            mod.agentWait(deps, {
              id,
              until: options.until,
              match: options.match,
              from: options.from === 'now' ? 'now' : 'buffer',
              nocase: options.nocase,
              fresh: options.fresh,
              timeoutMs: mod.parsePositiveInt(options.timeout, mod.DEFAULT_WAIT_MS),
            })
          )
        )
    );

  agent
    .command('inspect <id>')
    .description(
      'Experimental, opt-in (agentCoordinationEnabled): bounded transcript evidence or a labeled pane snapshot; opaque incremental cursors'
    )
    .option('--max-bytes <n>', 'UTF8 evidence budget (1–65536)', '8192')
    .option('--since <cursor>', 'Resume a cursor from the same owner, pane and transcript')
    .option('--json', 'Machine-readable output')
    .action((id: string, options: { maxBytes: string; since?: string; json?: boolean }) =>
      dispatch((mod) =>
        mod.run(Boolean(options.json), (deps) =>
          mod.agentInspect(deps, {
            id,
            maxBytes: mod.parsePositiveInt(options.maxBytes, 8192, '--max-bytes'),
            since: options.since,
          })
        )
      )
    );

  agent
    .command('stage <id>')
    .description(
      'Experimental, opt-in (agentCoordinationEnabled): type a printable single-line UTF8 file without Enter; requires a verifiable local Codex composer, and refuses slash or shell commands and a last word starting with @ or $ (use send)'
    )
    .requiredOption('--message-file <path>', 'Regular UTF8 file, at most 8192 bytes, no trailing newline')
    .option('--json', 'Machine-readable output')
    .action((id: string, options: { messageFile: string; json?: boolean }) =>
      dispatch((mod) =>
        mod.run(Boolean(options.json), (deps) => mod.agentStage(deps, { id, messageFile: options.messageFile }))
      )
    );

  agent
    .command('submit <id>')
    .description(
      'Experimental, opt-in (agentCoordinationEnabled): send Enter once only when the staged composer, pane and hash still match'
    )
    .requiredOption('--stage-id <receipt>', 'One-shot stage receipt')
    .requiredOption('--confirm-sha <hash>', 'Exact SHA-256 returned by stage')
    .option('--json', 'Machine-readable output')
    .action((id: string, options: { stageId: string; confirmSha: string; json?: boolean }) =>
      dispatch((mod) =>
        mod.run(Boolean(options.json), (deps) =>
          mod.agentSubmit(deps, { id, stageId: options.stageId, confirmSha: options.confirmSha })
        )
      )
    );

  agent
    .command('read <id>')
    .description("Print a session's last answer (as the server reads it for that mode) or, with --tail, its terminal")
    .option('--tail <bytes>', 'Raw terminal tail in bytes, ANSI stripped (works in every mode)')
    .option('--full', 'The whole conversation instead of the last assistant message')
    .option('--json', 'Machine-readable output')
    .action((id: string, options: { tail?: string; full?: boolean; json?: boolean }) =>
      dispatch((mod) =>
        mod.run(Boolean(options.json), (deps) =>
          mod.agentRead(deps, {
            id,
            tail: options.tail === undefined ? undefined : mod.parsePositiveInt(options.tail, 3000, '--tail'),
            full: options.full,
          })
        )
      )
    );

  agent
    .command('interrupt <id>')
    .description('Send a bare ESC to stop the current turn (the conversation survives; deleting would not)')
    .option('--json', 'Machine-readable output')
    .action((id: string, options: { json?: boolean }) =>
      dispatch((mod) => mod.run(Boolean(options.json), (deps) => mod.agentInterrupt(deps, { id })))
    );

  agent
    .command('post <id> <text...>')
    .description(
      "Leave a message in another session's inbox (ONE quoted argument; multi-line is fine). Nothing is typed into its pane unless --wake adds one nudge; it reads with `agent inbox`"
    )
    .option('--wake', 'After storing, type one nudge into the receiver so an idle agent reads its inbox now')
    .option('--json', 'Machine-readable output')
    // A message is often a file (`"$(cat task.md)"`) and markdown starts with `- ` or
    // `---` often enough; without this commander takes it for an unknown option.
    // `--json` and `-h` are still options: text that is exactly one goes after `--`.
    .allowUnknownOption()
    .action((id: string, words: string[], options: { json?: boolean; wake?: boolean }) =>
      dispatch((mod) =>
        mod.run(Boolean(options.json), (deps) => {
          const message = mod.postTextFromArgs(words);
          if ('error' in message) return Promise.resolve(mod.fail(deps, message.error, mod.EXIT.refused));
          return mod.agentPost(deps, { id, text: message.text, wake: Boolean(options.wake) });
        })
      )
    );

  agent
    .command('report <text...>')
    .description(
      'Send a report to the lead that spawned you: store it in its inbox, then wake it (ONE quoted argument). --to names another target, --no-wake stores only'
    )
    .option('--to <id>', 'Report target (default: CODEMAN_PARENT_SESSION_ID, the session that spawned this one)')
    .option('--no-wake', 'Store the report only; do not type a nudge into the target')
    .option('--json', 'Machine-readable output')
    // Same reason as post: a report read from a markdown file often starts with `-`.
    .allowUnknownOption()
    .action((words: string[], options: { to?: string; wake: boolean; json?: boolean }) =>
      dispatch((mod) =>
        mod.run(Boolean(options.json), (deps) => {
          const message = mod.postTextFromArgs(words);
          if ('error' in message) return Promise.resolve(mod.fail(deps, message.error, mod.EXIT.refused));
          return mod.agentReport(deps, { text: message.text, to: options.to, wake: options.wake });
        })
      )
    );

  agent
    .command('assign <ids...>')
    .description(
      'Fan out ONE brief to several sessions: store it in each inbox, then send a one-line prompt that starts the turn (the durable lead workflow)'
    )
    .requiredOption('-f, --file <path>', 'UTF-8 brief file (max 16384 bytes, the inbox message cap)')
    .option('-p, --prompt <text>', 'One-line prompt sent after posting (default: read the inbox and execute)')
    .option('--post-only', 'Only store the brief; start no turn')
    .option('--json', 'Machine-readable output')
    .action((ids: string[], options: { file: string; prompt?: string; postOnly?: boolean; json?: boolean }) =>
      dispatch((mod) =>
        mod.run(Boolean(options.json), async (deps) => {
          const brief = await mod.readAssignBrief(options.file);
          if ('error' in brief) return mod.fail(deps, brief.error, mod.EXIT.refused);
          return mod.agentAssign(deps, {
            ids,
            brief: brief.text,
            prompt: options.prompt,
            postOnly: options.postOnly,
          });
        })
      )
    );

  agent
    .command('inbox [id]')
    .description(
      "Read this session's inbox (or peek at another's with [id]). Reading removes nothing; `agent ack` does. --wait blocks while nothing is new: exit 2 on timeout"
    )
    .option('-w, --wait', 'Block until a new (unseen) message arrives')
    .option('-t, --timeout <ms>', 'Wait budget in ms (with --wait)', '60000')
    .option('--json', 'Machine-readable output')
    .action((id: string | undefined, options: { wait?: boolean; timeout?: string; json?: boolean }) =>
      dispatch((mod) =>
        mod.run(Boolean(options.json), (deps) =>
          mod.agentInboxRead(deps, {
            id,
            waitMs: options.wait ? mod.parsePositiveInt(options.timeout, mod.DEFAULT_WAIT_MS) : undefined,
          })
        )
      )
    );

  agent
    .command('ack <ids...>')
    .description("Remove messages from this session's inbox by id, once handled (unknown ids are not an error)")
    .option('--json', 'Machine-readable output')
    .action((ids: string[], options: { json?: boolean }) =>
      dispatch((mod) => mod.run(Boolean(options.json), (deps) => mod.agentAck(deps, { ids })))
    );

  agent
    .command('rm <id>')
    .description('Delete any session except this one (refuses your own id)')
    .option('--json', 'Machine-readable output')
    .action((id: string, options: { json?: boolean }) =>
      dispatch((mod) => mod.run(Boolean(options.json), (deps) => mod.agentRm(deps, { id })))
    );

  return agent;
}
