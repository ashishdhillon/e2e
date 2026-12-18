/**
 * Gateway-specific phrasing for live sessions. Both `e2e mcp` and `e2e session`
 * drive the same `SessionHost` and tool catalog; only the hints in replies and
 * error messages name the gateway's own commands.
 */

export type SessionGateway = 'mcp' | 'cli';

export interface SessionHints {
  readonly gateway: SessionGateway;
  readonly openName: string;
  readonly closeName: string;
  /** How the gateway spells one of `open_session`'s arguments: `target` over MCP, `--target` on the command line. */
  readonly argName: (name: string) => string;
  /** What a call to a session that has ended is told to do. */
  readonly reopenHint: string;
  /** How the gateway names listing a session's tools. */
  readonly toolsName: string;
  /** Where project tools are served, for the shadowed-tool warning. */
  readonly servedIn: string;
  readonly callExample: (tool: string) => string;
  readonly toolDetailExample: (tool?: string) => string;
  readonly callSyntax: string;
  readonly passSession: (id: string) => string;
  readonly passSessionPrompt: string;
  readonly targetHint: string;
  readonly maxSessionsFlag: (limit: number) => string;
  readonly originConfig: (file: string) => string;
  readonly originEngine: (pkg: string) => string;
  readonly writingGuide: string;
  readonly closeWhenDone: string;
  readonly detachHint: string;
  readonly closeSessionFirst: (id: string) => string;
  /** What to do when every session slot is taken. */
  readonly closeOneFirst: string;
  /** Why `engine` is refused where `found` is a config file, and what to pass instead. */
  readonly engineWithConfig: (found: string) => string;
  readonly missingConfigHint: string;
  readonly rerunTest: (test: string) => string;
}

const MCP_HINTS: SessionHints = {
  gateway: 'mcp',
  openName: 'open_session',
  closeName: 'close_session',
  argName: (name) => name,
  reopenHint: 'open_session again',
  toolsName: 'tools',
  servedIn: 'over MCP',
  callExample: (tool) => `call {tool: ${JSON.stringify(tool)}}`,
  toolDetailExample: (tool) => (tool === undefined ? 'tools {tool}' : `tools {tool: ${JSON.stringify(tool)}}`),
  callSyntax: 'call {tool, args}',
  passSession: (id) => `Pass session "${id}" to tools, call, and close_session.`,
  passSessionPrompt: 'pass session to name one',
  targetHint: 'pass target to open_session, or start e2e mcp --target <name>',
  maxSessionsFlag: (limit) => `e2e mcp --max-sessions ${limit}`,
  originConfig: (file) => `config ${file}, read with the e2e mcp server's environment, not your shell's.`,
  originEngine: (pkg) =>
    `no config file: one target on ${pkg}, every other setting at its default. e2e run and open_session {test} need an e2e.config.ts (npx e2e init writes one).`,
  writingGuide: 'Before you write or edit a test, read the e2e skill: the resource e2e://guide, or .agents/skills/e2e/SKILL.md.',
  closeWhenDone: 'Call close_session when you are done.',
  detachHint: 'Use close_session to detach. The test stays held until you press Enter in its terminal or run npx e2e run --step next.',
  closeSessionFirst: (id) => `close_session ${id} first`,
  closeOneFirst: 'close_session one first',
  engineWithConfig: (found) =>
    `engine opens a session where there is no config file, and ${found} exists; leave engine out to open one of its targets, and pass path to open on one page of its app`,
  missingConfigHint:
    'pass engine to open_session to open a session without one: {engine: "@e2e-dev/web", app: {url: "<app URL>"}}, or {engine: {package: "@e2e-dev/mobile", options: {platform: "ios"}}, app: {bundleId: "<app>"}}',
  rerunTest: (test) => `close_session, then open_session {test: "${test}"}`,
};

const CLI_HINTS: SessionHints = {
  gateway: 'cli',
  openName: 'e2e session open',
  closeName: 'e2e session close',
  argName: (name) => `--${name}`,
  reopenHint: 'run e2e session open again',
  toolsName: 'e2e session tools',
  servedIn: 'in e2e session',
  callExample: (tool) => `e2e session call ${tool}`,
  toolDetailExample: (tool) => (tool === undefined ? 'e2e session tools <tool>' : `e2e session tools ${tool}`),
  callSyntax: 'e2e session call <tool> [args]',
  passSession: (id) => `Pass --session ${id} to e2e session tools, call, and close.`,
  passSessionPrompt: 'pass --session <id> to name one',
  targetHint: 'pass --target <name> to e2e session open',
  maxSessionsFlag: (limit) => `e2e session open --max-sessions ${limit}`,
  originConfig: (file) => `config ${file}, read with the session daemon's environment.`,
  originEngine: (pkg) =>
    `no config file: one target on ${pkg}, every other setting at its default. e2e run and e2e session open --test need an e2e.config.ts (npx e2e init writes one).`,
  writingGuide: 'Before you write or edit a test, read the e2e skill: .agents/skills/e2e/SKILL.md.',
  closeWhenDone: 'Run e2e session close when you are done.',
  detachHint: 'Use e2e session close to detach. The test stays held until you press Enter in its terminal or run npx e2e run --step next.',
  closeSessionFirst: (id) => `e2e session close --session ${id} first`,
  closeOneFirst: 'run e2e session close --session <id> first',
  engineWithConfig: (found) =>
    `--engine opens a session where there is no config file, and ${found} exists; leave --engine out to open one of its targets, and pass --path to open on one page of its app`,
  missingConfigHint:
    'pass --engine to e2e session open to open a session without one: --engine @e2e-dev/web --url <app URL>, or --engine \'{"package":"@e2e-dev/mobile","options":{"platform":"ios"}}\' --bundle-id <app>',
  rerunTest: (test) => `e2e session close, then e2e session open --test ${JSON.stringify(test)}`,
};

/** Returns the command hints for the given gateway. */
export function sessionHints(gateway: SessionGateway): SessionHints {
  return gateway === 'cli' ? CLI_HINTS : MCP_HINTS;
}
