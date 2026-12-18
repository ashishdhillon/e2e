/**
 * Commander registration for `e2e session`. Imports no heavy modules (no zod,
 * no AI SDK, no daemon code); each subcommand lazy-imports `./session.ts` when
 * invoked so `e2e run`, `e2e list`, and `--help` stay fast.
 */

import { Command, Option } from 'commander';
import { redactError } from '@e2e-dev/core/lib/run/secrecy';
import { SESSION_BOUNDS } from '../session-tools/bounds.ts';
import type { Telemetry } from '../telemetry/telemetry.ts';
import { docsLine, examples } from './help.ts';
import type {
  SessionCallFlags,
  SessionCloseFlags,
  SessionListFlags,
  SessionOpenFlags,
  SessionServeFlags,
  SessionToolsFlags,
} from './session.ts';

function collectFile(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

/**
 * Whether usage errors print as the `--json` failure envelope, read from the
 * raw command line: a usage error can stop commander before it reaches the
 * flag. Help asked for alongside `--json` prints as usual.
 */
function jsonUsageErrors(argv: readonly string[]): boolean {
  const end = argv.indexOf('--');
  const flags = end === -1 ? argv : argv.slice(0, end);
  return flags.includes('--json');
}

/** Prints commander's usage error as the failure envelope every `e2e session --json` failure prints. */
function writeUsageError(diagnostic: string): void {
  const message = redactError(diagnostic.trim().replace(/^error: /, ''));
  process.stdout.write(`${JSON.stringify({ ok: false, code: 'INVALID_ARGUMENT', category: 'configuration', message }, null, 2)}\n`);
}

/** Registers `e2e session` and its subcommands (`open`, `list`, `tools`, `call`, `close`) on `program`. */
export function registerSessionCommand(
  program: Command,
  version: string,
  telemetry: Telemetry,
  parseMaxSessions: (value: string) => number,
  argv: readonly string[],
): void {
  const sessionCommand = program
    .command('session')
    .summary('drive a live app session from the CLI without an MCP server')
    .description(
      'Open a live app session in a background daemon, inspect the tools available for its config and engine, invoke tools one call at a time, and close the session when done. Shares the same engine, tool catalog, run_code, and secret redaction as e2e mcp.',
    )
    .addHelpText(
      'after',
      [
        '',
        examples([
          'e2e session open',
          'e2e session open --engine @e2e-dev/web --url http://localhost:3000',
          'e2e session tools',
          'e2e session tools tap',
          'e2e session call observe',
          'e2e session call tap \'{"target":"n42"}\'',
          'e2e session call run_code --file code=script.js',
          'e2e session close',
        ]),
        '',
        docsLine('/reference/cli#e2e-session'),
      ].join('\n'),
    );
  // Set before the subcommands are added, so each one inherits it.
  if (jsonUsageErrors(argv)) {
    sessionCommand.configureOutput({
      outputError: writeUsageError,
      // Drops the usage hint commander adds on stderr after the error.
      writeErr: () => undefined,
    });
  } else {
    sessionCommand.configureOutput({
      outputError: (diagnostic, write) => write(redactError(diagnostic)),
    });
  }

  sessionCommand
    .command('open')
    .summary('open a live session on a target or an engine package')
    .description(
      'Start a live session (booting the scope daemon if one is not running) and print the session ID, available tools, and first screen. In a project without an e2e config file, pass --engine with --url, --bundle-id, --app-path, or --app.',
    )
    .option('--config <path>', 'config file (default: the nearest e2e.config.ts, .mts, .js, or .mjs)')
    .option('--target <name>', 'target name from the config; required when the config declares several')
    .option('--headed', 'show the UI while the session is open, when the engine supports it')
    .option('--path <urlPath>', 'page to open against the app URL or a device app.linkBase, e.g. /settings')
    .option('--test <spec>', 'run one test first (e.g. tests/checkout.e2e.ts:12) and stop on the screen where it ended')
    .option('--attach <id>', 'attach to a held test by the ID in its pause header; excludes other target flags')
    .option(
      '--engine <pkg-or-json>',
      'only without a config file: engine package name ("@e2e-dev/web") or JSON factory call (\'{"package":"@e2e-dev/mobile","options":{"platform":"ios"}}\')',
    )
    .option('--app <json>', 'with --engine: target app object as JSON (e.g. \'{"url":"http://localhost:3000"}\')')
    .option('--url <url>', 'with --engine: shorthand for app.url')
    .option('--bundle-id <id>', 'with --engine: shorthand for app.bundleId')
    .option('--app-path <path>', 'with --engine: shorthand for app.appPath')
    .option(
      '--max-sessions <n>',
      `sessions open at once in the daemon, ${SESSION_BOUNDS.min} through ${SESSION_BOUNDS.max} (default: ${SESSION_BOUNDS.default}; 1 on Bun)`,
      parseMaxSessions,
    )
    .option('--json', 'print the response as JSON')
    .addHelpText(
      'after',
      [
        '',
        examples([
          'e2e session open',
          'e2e session open --target web --headed',
          'e2e session open --test tests/checkout.e2e.ts:12',
          'e2e session open --engine @e2e-dev/web --url http://localhost:3000',
          'e2e session open --engine \'{"package":"@e2e-dev/mobile","options":{"platform":"ios"}}\' --bundle-id com.example.app',
          'e2e session open --attach k3f9',
        ]),
        '',
        docsLine('/reference/cli#e2e-session'),
      ].join('\n'),
    )
    .action(async (options: SessionOpenFlags) => {
      const { runSessionOpen } = await import('./session.ts');
      process.exitCode = await runSessionOpen(version, options, telemetry);
    });

  sessionCommand
    .command('list')
    .summary('list currently open sessions')
    .description('Show open sessions for the current project or working directory, or across every live daemon with --all.')
    .option('--config <path>', 'config file (default: the nearest e2e.config.ts, .mts, .js, or .mjs)')
    .option('--all', 'list open sessions across all directories on this machine')
    .option('--json', 'print the session list as JSON')
    .action(async (options: SessionListFlags) => {
      const { runSessionList } = await import('./session.ts');
      process.exitCode = await runSessionList(version, options, telemetry);
    });

  sessionCommand
    .command('tools')
    .summary('list tools for an open session or inspect one tool schema')
    .description('Print every tool available in the session (built-in grammar verbs, locate, run_code, test_lines, recording, and project tools), or pass a tool name to print its full description and JSON Schema.')
    .argument('[tool]', 'tool name to inspect in full')
    .option('--session <id>', 'session ID from e2e session open; optional while one session is open')
    .option('--config <path>', 'config file (default: the nearest e2e.config.ts, .mts, .js, or .mjs)')
    .option('--json', 'print the tool catalog or contract as JSON')
    .action(async (tool: string | undefined, options: SessionToolsFlags) => {
      const { runSessionTools } = await import('./session.ts');
      process.exitCode = await runSessionTools(version, tool, options, telemetry);
    });

  sessionCommand
    .command('call')
    .summary('run one tool in an open session')
    .description(
      'Validate arguments against the tool schema, run the tool inside the live session, and print its redacted result. Pass arguments as a JSON object (or "-" to read JSON from stdin), or pass --file <field=path> (use "-" for stdin) for multi-line values such as run_code.',
    )
    .argument('<tool>', 'tool name, e.g. observe, tap, locate, run_code, screenshot')
    .argument('[args]', 'tool arguments as a JSON object, or "-" to read JSON from stdin')
    .option('--session <id>', 'session ID from e2e session open; optional while one session is open')
    .option('--config <path>', 'config file (default: the nearest e2e.config.ts, .mts, .js, or .mjs)')
    .option('--file <field=path>', 'read UTF-8 text from path (or "-" for stdin) into args.<field>; repeatable', collectFile)
    .option('--out <path>', 'file path to save an inline image returned by the tool (e.g. screenshot)')
    .option('--inline-images', 'with --json: include base64 image data inline instead of only the saved file path')
    .option('--json', 'print the tool result as JSON')
    .addHelpText(
      'after',
      [
        '',
        examples([
          'e2e session call observe',
          'e2e session call tap \'{"target":"n42"}\'',
          'e2e session call type \'{"target":"n12","value":"hello@example.com"}\'',
          'e2e session call screenshot --out shot.png',
          'e2e session call run_code --file code=script.js',
          'printf \'await app.open();\' | e2e session call run_code --file code=-',
        ]),
        '',
        docsLine('/reference/cli#e2e-session'),
      ].join('\n'),
    )
    .action(async (tool: string, args: string | undefined, options: SessionCallFlags) => {
      const { runSessionCall } = await import('./session.ts');
      process.exitCode = await runSessionCall(version, tool, args, options, telemetry);
    });

  sessionCommand
    .command('close')
    .summary('close an open session')
    .description('Close one session (or all sessions with --all). A standalone session saves any running recording and stops its engine, app processes, and services; an attached session detaches and leaves the held test running. The background daemon exits automatically once no sessions remain.')
    .option('--session <id>', 'session ID from e2e session open; optional while one session is open')
    .option('--config <path>', 'config file (default: the nearest e2e.config.ts, .mts, .js, or .mjs)')
    .option('--all', 'close every open session on the current daemon')
    .option('--json', 'print the close result as JSON')
    .action(async (options: SessionCloseFlags) => {
      const { runSessionClose } = await import('./session.ts');
      process.exitCode = await runSessionClose(version, options, telemetry);
    });

  const serveCommand = new Command('__serve')
    .requiredOption('--scope <scope>')
    .option('--log <file>')
    .option('--config <path>')
    .addOption(new Option('--max-sessions <n>').argParser(parseMaxSessions))
    .action(async (options: SessionServeFlags) => {
      const { runSessionServe } = await import('./session.ts');
      process.exitCode = await runSessionServe(version, options, telemetry);
    });
  sessionCommand.addCommand(serveCommand, { hidden: true });
}
