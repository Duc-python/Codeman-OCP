/**
 * @fileoverview Commander metadata for `codeman room …`.
 *
 * Like `cli-agent-commands.ts`, registration is split from the implementation so
 * `--help` does not load the HTTP client's dependencies. The verbs are the
 * Control Room contract: `post`, `read`, `wait`, `link`, `unlink`.
 *
 * @module cli-room-commands
 */

import type { Command } from 'commander';

type RoomModule = typeof import('./cli-room.js');

function dispatch<T>(work: (mod: RoomModule) => T | Promise<T>): Promise<T> {
  return import('./cli-room.js').then(work);
}

/** Register `codeman room …` on the program. */
export function registerRoomCommands(program: Command): Command {
  const room = program
    .command('room')
    .description('Control Room: post typed messages, read the log, wait, or link a task');

  room
    .command('post <room> <text...>')
    .description(
      'Store ONE typed message in a room (quote the text; multi-line is stored as-is). Nothing is typed into any session'
    )
    .option('--kind <kind>', 'status | request | result | decision | note', 'note')
    .option('--json', 'Machine-readable output')
    // Markdown and file contents often start with `-`; keep them as text, not options.
    .allowUnknownOption()
    .action((roomArg: string, words: string[], options: { kind: string; json?: boolean }) =>
      dispatch((mod) =>
        mod.runRoom(Boolean(options.json), (deps) => {
          const message = mod.roomPostTextFromArgs(words);
          if ('error' in message) return Promise.resolve(mod.fail(deps, message.error, mod.EXIT.refused));
          return mod.roomPost(deps, { room: roomArg, text: message.text, kind: options.kind });
        })
      )
    );

  room
    .command('read <room>')
    .description("Print a room's messages (optionally after an id). Reading removes nothing")
    .option('--since <id>', 'Only messages after this message id')
    .option('--limit <n>', 'At most this many messages (1–500)', '100')
    .option('--json', 'Machine-readable output')
    .action((roomArg: string, options: { since?: string; limit: string; json?: boolean }) =>
      dispatch((mod) =>
        mod.runRoom(Boolean(options.json), (deps) =>
          mod.roomRead(deps, {
            room: roomArg,
            since: options.since,
            limit: mod.parsePositiveInt(options.limit, 100, '--limit'),
          })
        )
      )
    );

  room
    .command('wait <room>')
    .description('Block until a new message is posted; exit 0 with it, 1 on timeout')
    .option('-t, --timeout <ms>', 'Wait budget in ms', String(300_000))
    .option('--json', 'Machine-readable output')
    .action((roomArg: string, options: { timeout: string; json?: boolean }) =>
      dispatch((mod) =>
        mod.runRoom(Boolean(options.json), (deps) =>
          mod.roomWait(deps, {
            room: roomArg,
            timeoutMs: mod.parsePositiveInt(options.timeout, 300_000),
          })
        )
      )
    );

  room
    .command('link <room> <task>')
    .description('Link a room to a workspace Task (re-linking replaces the previous task)')
    .option('--json', 'Machine-readable output')
    .action((roomArg: string, taskId: string, options: { json?: boolean }) =>
      dispatch((mod) => mod.runRoom(Boolean(options.json), (deps) => mod.roomLink(deps, { room: roomArg, taskId })))
    );

  room
    .command('unlink <room>')
    .description("Clear a room's linked task")
    .option('--json', 'Machine-readable output')
    .action((roomArg: string, options: { json?: boolean }) =>
      dispatch((mod) => mod.runRoom(Boolean(options.json), (deps) => mod.roomUnlink(deps, { room: roomArg })))
    );

  return room;
}
