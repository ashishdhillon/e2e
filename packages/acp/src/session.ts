/**
 * One ACP agent process and one session in it.
 *
 * The agent process normally starts in the project directory, so a command
 * installed there resolves. The session gets a temporary workspace and the
 * step tools as an MCP server. The
 * client advertises no file system or terminal capability, and answers
 * permission requests itself: calls of the step tools are allowed, anything
 * else is rejected. Each `prompt` is one `session/prompt` and resolves when
 * the agent's turn ends.
 */

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import type {
  ClientContext,
  ContentBlock,
  InitializeResponse,
  NewSessionResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionConfigOption,
  SessionNotification,
  ToolCallUpdate,
  Usage,
} from '@agentclientprotocol/sdk/unstable';
import { redactSecrets, registerProviderKey, registerProviderKeys } from 'e2e/agent';
import { ConfigurationError } from 'e2e/engine';
import { serveTools, type ServedTool, type ToolResult, type ToolServer } from './mcp.ts';
import { allowsStepTool, type ToolIdentity } from './tool-identity.ts';

/** The ACP SDK's request names, which `selectMode` takes from the session that loaded the SDK. */
type AcpMethods = typeof import('@agentclientprotocol/sdk/unstable').methods;

/** ACP's error code for a request the agent refuses until the user signs in. */
const AUTH_REQUIRED = -32000;

/** Variables e2e reads secret and credential values from: the agent never needs them. Any case, since Windows reads names that way. */
const SECRET_VARIABLE = /^E2E_(?:SECRET|USER)_/i;

/** How much of the agent's stderr is kept for the error of an agent that exits. */
const STDERR_KEPT = 65_536;

/** How to start one agent and what its session gets. */
export interface AgentLaunch {
  readonly command: string;
  readonly args: readonly string[];
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly model?: string | undefined;
  readonly effort?: string | undefined;
  readonly mode?: string | undefined;
  readonly sessionMeta?: Readonly<Record<string, unknown>> | undefined;
  /** How the user signs the agent in, for a session it refuses until they do. */
  readonly signIn?: string | undefined;
  /** Narrows the startup authentication code for agents that reuse it for other errors. */
  readonly isSignInError?: (error: Error) => boolean;
  /** Reads a preset's tool identity format. Undefined means the format is absent. */
  readonly toolIdentity?: ToolIdentity;
  /** What to do when a turn is refused although the session opened: credentials the provider no longer accepts. */
  readonly loginRefused?: string | undefined;
}

/** What one prompt turn reported. */
export interface TurnReport {
  readonly startedAt: string;
  readonly durationMs: number;
  readonly stopReason: string;
  readonly usage?: Usage;
  /** The turn's cost in USD, when the agent reports a session cost. */
  readonly costUsd?: number;
  /** The agent's text replies during the turn. */
  readonly text: string;
  /** Tool calls of the agent's own that asked permission and were rejected. */
  readonly rejected: readonly string[];
  /** Tool calls of the agent's own that ran without asking. */
  readonly ran: readonly string[];
}

/**
 * A turn's tool calls by call id: the step tools' calls allowed when they
 * asked, and of the agent's own, the ones rejected when they asked and the
 * ones that ran anyway.
 */
interface OwnCalls {
  readonly allowed: Set<string>;
  readonly rejected: Map<string, string>;
  readonly ran: Map<string, string>;
}

/** A base64 image, as a prompt sends one and a tool result returns one. */
export type PromptImage = NonNullable<ToolResult['image']>;

/** A running agent session. */
export interface AcpSession {
  /** One prompt turn; `images` are sent after the text, for an agent that `acceptsImages`. */
  prompt(text: string, images?: readonly PromptImage[]): Promise<TurnReport>;
  /** Whether the agent takes images in a prompt. */
  readonly acceptsImages: boolean;
  /** Cancels the turn in flight, if any. */
  cancel(): void;
  close(): void;
  /** The model the session runs, when the agent names it. */
  readonly modelId: string | undefined;
  readonly agentName: string | undefined;
  readonly serverName: string;
}

/**
 * Starts the agent, initializes it, and opens a session with the tools.
 * Aborting `signal` before the session is open stops the agent and the tool
 * server and rejects. `onOwnTool` hears of every tool of the agent's own
 * that runs without asking, as soon as it starts or finishes.
 */
export async function startSession(
  launch: AgentLaunch,
  tools: readonly ServedTool[],
  signal: AbortSignal,
  onOwnTool: (title: string) => void,
): Promise<AcpSession> {
  signal.throwIfAborted();
  // Loaded when the first session starts, not when the config imports this package: a process that never runs an ACP step never loads it.
  const { client, methods, ndJsonStream, PROTOCOL_VERSION } = await import('@agentclientprotocol/sdk/unstable');
  // Nothing awaits between this check and the abort listener below, so an abort during the import is not missed.
  signal.throwIfAborted();
  const directory = mkdtempSync(join(tmpdir(), 'e2e-acp-'));
  const env = agentEnvironment(process.env, launch.env);
  let server: ToolServer | undefined;
  // Keep the step server distinct from MCP servers configured by the agent.
  const serverName = `e2e${randomBytes(8).toString('hex')}`;
  // Started before anything can fail, so teardown can close it even when the startup race is lost while it binds.
  const serving = serveTools(tools, serverName);
  serving.catch(() => undefined);
  const toolServerFailed = serving.then(started => started.failed);
  toolServerFailed.catch(() => undefined);
  // A key the agent gets from its own `env` and not the runner's is one the run has not seen yet.
  registerAgentProviderKeys(env);
  const child = spawn(launch.command, launch.args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    env,
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (data: string) => {
    // Kept raw, and far longer than what is shown of it: a key in pieces across two writes is whole again here.
    stderr = (stderr + data).slice(-STDERR_KEPT);
  });
  // A dead agent must not take the test worker down with a pipe error.
  child.stdin.on('error', () => undefined);
  const exited = new Promise<never>((_, reject) => {
    child.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') {
        reject(new Error(`could not start ${launch.command}: ${error.message}`));
        return;
      }
      reject(new Error(`ACP executable ${launch.command} was not found. Install the agent's CLI or adapter and put its executable on PATH, or set command to its absolute path. See https://e2e.com/docs/subscriptions#use-your-coding-agent`, { cause: error }));
    });
    child.on('exit', (code, exitSignal) =>
      reject(new Error(`the agent exited (${exitSignal ?? `code ${code}`})${stderr === '' ? '' : `: ${lastLine(stderr)}`}`)),
    );
  });
  exited.catch(() => undefined);
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(new Error('the step ended while the agent was starting'));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  aborted.catch(() => undefined);
  /** Ends startup if the agent or tool server fails, or the attempt ends. */
  const startup = <T>(step: Promise<T>): Promise<T> => Promise.race([toolServerFailed, exited, aborted, step]);

  const ours = new Set(tools.map((tool) => tool.name));
  const allowsTool: AllowsTool = (call, requestMeta) =>
    launch.toolIdentity?.(call, requestMeta, serverName, ours) ?? allowsStepTool(call, requestMeta, serverName, ours);
  const calls = new Map<string, Partial<ToolCallUpdate>>();
  const turn: TurnState = { cost: undefined, text: '', own: { allowed: new Set(), rejected: new Map(), ran: new Map() } };
  const connection = client({ name: 'e2e' })
    .onRequest(methods.client.session.requestPermission, ({ params }) => answerPermission(params, calls, turn.own, allowsTool))
    .onNotification(methods.client.session.update, ({ params }) => observe(params, calls, turn, onOwnTool, allowsTool))
    .connect(ndJsonStream(Writable.toWeb(child.stdin) as WritableStream<Uint8Array>, Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>));
  const agent = connection.agent;
  const teardown = () => {
    connection.close();
    child.stdin.end();
    child.kill('SIGTERM');
    setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }, 3_000).unref();
    void serving.then((started) => started.close(), () => undefined);
    // Try at once, then once the agent is gone: removing at once avoids
    // leaking the directory when the worker exits before the agent does,
    // and on Windows a process the agent started in the directory still
    // holds it, so early removal throws EPERM.
    void rm(directory, { recursive: true, force: true }).catch(() =>
      exited
        .catch(() => rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }))
        .catch(() => undefined),
    );
  };

  let initialize: InitializeResponse;
  let sessionId: string;
  let modelId: string | undefined;
  try {
    server = await startup(serving);
    initialize = await startup(
      agent.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'e2e', version: '1' },
      }),
    );
    const session = await startup(
      agent.request(methods.agent.session.new, {
        cwd: directory,
        mcpServers: [initialize.agentCapabilities?.mcpCapabilities?.http === true
          ? { type: 'http', name: serverName, url: server.url, headers: [] }
          : server.stdioConfig()],
        ...(launch.sessionMeta === undefined ? {} : { _meta: { ...launch.sessionMeta } }),
      }),
    );
    sessionId = session.sessionId;
    let configOptions = session.configOptions;
    const modelOption = configOptions?.find((option) => option.category === 'model' || option.id === 'model');
    if (launch.model !== undefined) {
      const offered = modelOption === undefined ? [] : selectValues(modelOption);
      if (modelOption === undefined || !offered.includes(launch.model)) {
        throw new ConfigurationError(
          'INVALID_CONFIG',
          `the agent does not offer model ${launch.model}${offered.length === 0 ? '' : `; it offers ${offered.join(', ')}`}`,
        );
      }
      const updated = await startup(agent.request(methods.agent.session.setConfigOption, { sessionId, configId: modelOption.id, value: launch.model }));
      if (updated.configOptions !== undefined && updated.configOptions.length > 0) configOptions = updated.configOptions;
      modelId = launch.model;
    } else if (modelOption?.type === 'select' && modelOption.currentValue !== '') {
      modelId = String(modelOption.currentValue);
    }
    if (launch.effort !== undefined) {
      const effortOption = configOptions?.find((option) => option.category === 'thought_level');
      const offered = effortOption === undefined ? [] : selectValues(effortOption);
      if (effortOption === undefined || !offered.includes(launch.effort)) {
        throw new ConfigurationError(
          'INVALID_CONFIG',
          `the agent does not offer reasoning effort ${launch.effort}${offered.length === 0 ? '' : `; it offers ${offered.join(', ')}`}`,
        );
      }
      await startup(agent.request(methods.agent.session.setConfigOption, { sessionId, configId: effortOption.id, value: launch.effort }));
    }
    if (launch.mode !== undefined) await startup(selectMode(agent, session, launch.mode, methods));
  } catch (error) {
    teardown();
    if (isAuthRequired(error) && (launch.isSignInError?.(error)
        ?? (launch.signIn !== undefined || /^(?:Authentication required|Please (?:log|sign) in)\b/i.test(error.message)))) {
      throw signedOut(launch, error);
    }
    throw withDetails(error);
  } finally {
    if (onAbort !== undefined) signal.removeEventListener('abort', onAbort);
  }

  let closed = false;
  return {
    modelId,
    serverName,
    agentName: initialize.agentInfo?.name,
    acceptsImages: initialize.agentCapabilities?.promptCapabilities?.image === true,
    async prompt(text, images = []) {
      turn.text = '';
      turn.own = { allowed: new Set(), rejected: new Map(), ran: new Map() };
      const costBefore = turn.cost;
      const started = Date.now();
      const prompt: ContentBlock[] = [{ type: 'text', text }, ...images.map((image) => ({ type: 'image' as const, ...image }))];
      const response = await Promise.race([agent.request(methods.agent.session.prompt, { sessionId, prompt }), toolServerFailed, exited]).catch((error: unknown) => {
        if (launch.loginRefused !== undefined && isAuthRequired(error)) {
          throw new Error(`the agent's credentials were refused: ${launch.loginRefused}`, { cause: error });
        }
        throw withDetails(error);
      });
      const costUsd = turn.cost === undefined ? undefined : turn.cost - (costBefore ?? 0);
      return {
        startedAt: new Date(started).toISOString(),
        durationMs: Date.now() - started,
        stopReason: response.stopReason,
        ...(response.usage == null ? {} : { usage: response.usage }),
        ...(costUsd === undefined ? {} : { costUsd }),
        text: turn.text,
        rejected: [...turn.own.rejected.values()],
        ran: [...turn.own.ran.values()],
      };
    },
    cancel() {
      void agent.notify(methods.agent.session.cancel, { sessionId }).catch(() => undefined);
    },
    close() {
      if (closed) return;
      closed = true;
      // Synchronous to the end, so a worker exiting right after the attempt still stops the agent.
      if (initialize.agentCapabilities?.sessionCapabilities?.close != null) {
        void agent.request(methods.agent.session.close, { sessionId }).catch(() => undefined);
      }
      teardown();
    },
  };
}

/**
 * What a process an executor starts gets of `env`: not the variables e2e
 * reads secrets from, wherever they came from, and not `NODE_DEBUG`, which
 * makes a Node agent print the environment of each process it starts in
 * turn, keys included, to its log or to the run's output.
 */
export function agentEnvironment(
  inherited: NodeJS.ProcessEnv,
  overrides: NodeJS.ProcessEnv = {},
  platform = process.platform,
): NodeJS.ProcessEnv {
  // Remove inherited aliases before Node selects one spelling per Windows variable.
  const overridden = new Set(platform === 'win32' ? Object.keys(overrides).map((name) => name.toUpperCase()) : []);
  const env = Object.fromEntries(Object.entries(inherited).filter(([name]) => !overridden.has(name.toUpperCase())));
  return Object.fromEntries(Object.entries({ ...env, ...overrides }).filter(([name]) => !SECRET_VARIABLE.test(name) && name.toUpperCase() !== 'NODE_DEBUG'));
}

/** The provider keys an agent sees, including on peers that predate these two names. */
export function registerAgentProviderKeys(env: NodeJS.ProcessEnv, platform = process.platform): void {
  registerProviderKeys(env);
  // Windows passes the first spelling of a key in lexicographic order to the child.
  const windowsNames = platform === 'win32' ? Object.keys(env).toSorted() : undefined;
  for (const key of ['GEMINI_API_KEY', 'WINDSURF_API_KEY']) {
    const name = windowsNames === undefined ? key : windowsNames.find((entry) => entry.toUpperCase() === key);
    if (name !== undefined) registerProviderKey(key, env[name]);
  }
}

/** `error` with what the agent said about it beyond its message appended, if anything. */
function withDetails(error: unknown): unknown {
  const details = detailsOf(error);
  return details === undefined ? error : new Error(`${error instanceof Error ? error.message : String(error)}: ${details}`, { cause: error });
}

/** What an agent said about a refused request beyond its message: the Claude adapter's `data.details`, the Codex adapter's `data.message`. */
function detailsOf(error: unknown): string | undefined {
  const data = typeof error === 'object' && error !== null ? (error as { data?: unknown }).data : undefined;
  const fields = typeof data === 'object' && data !== null ? (data as { details?: unknown; message?: unknown }) : undefined;
  const details = fields === undefined ? data : (fields.details ?? fields.message);
  return typeof details === 'string' && details !== '' ? details : undefined;
}

function isAuthRequired(error: unknown): error is Error {
  return error instanceof Error && 'code' in error && error.code === AUTH_REQUIRED;
}

/** The sign-in instructions for a request the agent refused with AUTH_REQUIRED. */
function signedOut(launch: AgentLaunch, cause: unknown): Error {
  return new Error(`the agent is not signed in: ${launch.signIn ?? 'sign in with the agent CLI or configure its credentials. See https://e2e.com/docs/subscriptions#use-your-coding-agent'}`, { cause });
}

async function selectMode(agent: ClientContext, session: NewSessionResponse, mode: string, methods: AcpMethods): Promise<void> {
  const option = session.configOptions?.find((entry) => entry.category === 'mode');
  if (option !== undefined && selectValues(option).includes(mode)) {
    await agent.request(methods.agent.session.setConfigOption, { sessionId: session.sessionId, configId: option.id, value: mode });
  } else if (session.modes?.availableModes.some((entry) => entry.id === mode) === true) {
    await agent.request(methods.agent.session.setMode, { sessionId: session.sessionId, modeId: mode });
  } else {
    throw new ConfigurationError('INVALID_CONFIG', `the agent has no mode ${mode}`);
  }
}

/** The values of a select config option, groups flattened. */
function selectValues(option: SessionConfigOption): string[] {
  if (option.type !== 'select') return [];
  return option.options.flatMap((entry) => ('group' in entry ? entry.options.map((inner) => inner.value) : [entry.value]));
}

/** What the session gathers over one prompt turn. */
interface TurnState {
  cost: number | undefined;
  text: string;
  own: OwnCalls;
}

/** Whether a session allows the tool named by a structured ACP call. */
type AllowsTool = (call: Partial<ToolCallUpdate>, requestMeta?: Record<string, unknown>) => boolean;

function observe(
  { update }: SessionNotification,
  calls: Map<string, Partial<ToolCallUpdate>>,
  turn: TurnState,
  onOwnTool: (title: string) => void,
  allowsTool: AllowsTool,
): void {
  switch (update.sessionUpdate) {
    case 'tool_call':
    case 'tool_call_update': {
      const { sessionUpdate: _, ...fields } = update;
      const call = mergeCall(calls.get(update.toolCallId), fields);
      calls.set(update.toolCallId, call);
      // A call of the agent's own that started or finished without a permission we rejected ran without asking:
      // caught when it starts, so a long one cannot feed what it read to the step tools before it ends.
      const started = call.status === 'in_progress' || call.status === 'completed' || call.status === 'failed';
      const { allowed, rejected, ran: already } = turn.own;
      const ran = started && !allowed.has(update.toolCallId) && !rejected.has(update.toolCallId) && !already.has(update.toolCallId);
      if (ran && !allowsTool(call)) {
        const title = titleOf(call);
        turn.own.ran.set(update.toolCallId, title);
        onOwnTool(title);
      }
      break;
    }
    case 'agent_message_chunk':
      if (update.content.type === 'text') turn.text += update.content.text;
      break;
    case 'usage_update':
      if (update.cost != null && update.cost.currency === 'USD') turn.cost = update.cost.amount;
      break;
    default:
      break;
  }
}

/** Allows calls of the step tools and an adapter's supported MCP discovery. */
function answerPermission(
  params: RequestPermissionRequest,
  calls: Map<string, Partial<ToolCallUpdate>>,
  own: OwnCalls,
  allowsTool: AllowsTool,
): RequestPermissionResponse {
  const toolCall = mergeCall(calls.get(params.toolCall.toolCallId), params.toolCall);
  const allowed = allowsTool(toolCall, params['_meta'] ?? undefined);
  // Remembered, since the call's later updates may not carry what the request named it by.
  if (allowed) own.allowed.add(params.toolCall.toolCallId);
  else own.rejected.set(params.toolCall.toolCallId, titleOf(toolCall));
  const kinds = allowed ? ['allow_once', 'allow_always'] : ['reject_once', 'reject_always'];
  const option = kinds.map((kind) => params.options.find((entry) => entry.kind === kind)).find((entry) => entry !== undefined);
  return option === undefined ? { outcome: { outcome: 'cancelled' } } : { outcome: { outcome: 'selected', optionId: option.optionId } };
}

function titleOf(call: Partial<ToolCallUpdate>): string {
  return call.title ?? call.kind ?? 'tool';
}

/** Tool-call updates can report metadata one field at a time. */
function mergeCall(
  previous: Partial<ToolCallUpdate> | undefined,
  update: Partial<ToolCallUpdate>,
): Partial<ToolCallUpdate> {
  const call = { ...previous, ...Object.fromEntries(Object.entries(update).filter(([, field]) => field != null)) };
  if (previous?.['_meta'] != null) call['_meta'] = { ...previous['_meta'], ...call['_meta'] };
  return call;
}

/** The end of the last line the agent wrote. Redacted whole, before the line is taken and cut: a value can span lines, and half a key is no longer a match. */
function lastLine(text: string): string {
  const written = redactSecrets(text.trim());
  return written.slice(written.lastIndexOf('\n') + 1).slice(-2000);
}
