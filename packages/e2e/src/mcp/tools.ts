/**
 * The four fixed MCP tools (`open_session`, `tools`, `call`, `close_session`)
 * backed by a shared `SessionHost`, each redacting what it returns.
 */

import { z } from 'zod';
import { ConfigurationError } from '@e2e-dev/core/lib/internal/errors';
import type { SessionHost } from '../session/host.ts';
import { OpenSessionArgsSchema } from '../session/open-options.ts';
import { defineMcpTool, redacting, textResult, type McpToolSpec } from '../session-tools/tools.ts';

/** The `session` argument of every tool that takes one. */
const SESSION_ARGUMENT = 'Session ID from open_session; optional while one session is open';

/** Builds the four fixed MCP tool specs bound to `host`, each redacting its output. */
export function mcpToolSpecs(host: SessionHost): readonly McpToolSpec[] {
  return [openSpec(host), catalogSpec(host), callSpec(host), closeSpec(host)].map(redacting);
}

function openSpec(host: SessionHost): McpToolSpec {
  return defineMcpTool({
    name: 'open_session',
    description: [
      'Open a live session on one target of an e2e project, or on an app with no project. The reply has the session ID and its tools.',
      "The target's config decides the engine, the app URL or pinned app, and any app command.",
      'In a project without an e2e config file, pass engine and app: {engine: "@e2e-dev/web", app: {url: "http://localhost:3000"}}, or, for a desktop app on this computer, {engine: "@e2e-dev/desktop", app: {bundleId: "<app>"}}.',
      'Pass test to run one test first; the session opens on the screen where it passed or failed, and a failure and its line lead the reply.',
      'To use a held test, pass only attach: {attach: "k3f9"}.',
    ].join(' '),
    inputSchema: OpenSessionArgsSchema,
    readOnly: false,
    openWorld: true,
    call: async (args, extra) => textResult((await host.open(args, extra.signal)).text),
  });
}

function catalogSpec(host: SessionHost): McpToolSpec {
  return defineMcpTool({
    name: 'tools',
    description: "List the tools a session runs through call, one line each. With tool, shows that tool's full description and the JSON Schema of its arguments.",
    inputSchema: z.object({
      tool: z.string().min(1).optional().describe('A catalog tool name, for its full contract'),
      session: z.string().min(1).optional().describe(SESSION_ARGUMENT),
    }).strict(),
    readOnly: true,
    openWorld: false,
    call: async (args) => textResult((await host.catalog(args.session, args.tool)).text),
  });
}

function callSpec(host: SessionHost): McpToolSpec {
  return defineMcpTool({
    name: 'call',
    description:
      'Run one tool of a session by name, with its arguments as an object: call {tool: "tap", args: {target: "n42"}, session: "<id>"}. The arguments may also sit beside tool: call {tool: "tap", target: "n42"}. open_session and tools name the tools and their arguments.',
    inputSchema: z.object({
      tool: z.string().min(1).describe('A tool of the session, e.g. "observe", "tap"'),
      args: z.record(z.string(), z.unknown()).optional().describe("The tool's arguments; omit for a tool without any"),
      session: z.string().min(1).optional().describe(SESSION_ARGUMENT),
    }).catchall(z.unknown()),
    readOnly: false,
    openWorld: true,
    call: ({ tool, args, session, ...beside }, extra) => {
      // Agents often write the tool's arguments beside its name; the tool's own schema still refuses a key it does not declare.
      if (args !== undefined && Object.keys(beside).length > 0) {
        throw new ConfigurationError('INVALID_ARGUMENT', `call ${tool}: pass the tool's arguments in args or beside tool, not both (${Object.keys(beside).join(', ')})`);
      }
      return host.call(session, tool, args ?? beside, extra).then((called) => called.result);
    },
  });
}

function closeSpec(host: SessionHost): McpToolSpec {
  return defineMcpTool({
    name: 'close_session',
    description: 'Close a session: saves a running recording and stops the engine and the app processes started for it. An attached session detaches and leaves its test held.',
    inputSchema: z.object({
      session: z.string().min(1).optional().describe(SESSION_ARGUMENT),
    }).strict(),
    readOnly: false,
    openWorld: true,
    call: async (args) => textResult((await host.close('closed by the agent', args.session)).text),
  });
}
