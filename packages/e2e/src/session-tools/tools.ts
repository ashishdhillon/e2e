/**
 * The bridge from the agent's AI SDK tools to the MCP `call` tool. The
 * testing agent's vocabulary (the grammar, the engine packs, the project's
 * `defineTool` values) is a set of AI SDK tools: a description, a zod input
 * schema, and an execute function. The server keeps its own tool list fixed
 * and small, and serves that vocabulary as a catalog: `tools` renders it from
 * the same descriptions and schemas the testing agent reads, and `call`
 * validates the arguments against the schema, runs the tool, and renders its
 * output in the MCP result envelope.
 *
 * The schemas are read through the AI SDK's `asSchema` when it is installed,
 * and through the schema's own Standard Schema (zod's, among others) when it
 * is not. The SDK is an optional peer dependency: this module reaches it only
 * through the lazy loader, never a static import, since the CLI loads this
 * module for every command and `e2e init` runs before `ai` is installed.
 */

import type { JSONSchema7, Tool, ToolExecutionOptions, ToolSet } from 'ai';
import type { z } from 'zod';
import { loadAiSdk, loadAiSdkIfInstalled, loadedAiSdk } from '@e2e-dev/core/lib/agent/ai-sdk';
import { GRAMMAR_TOOL_NAMES } from '@e2e-dev/core/lib/agent/action-names';
import type { ExecutorObservation } from '@e2e-dev/core/lib/agent/executor';
import { isFailedResult } from '@e2e-dev/core/lib/agent/loop-guards';
import { ScreenPresenter } from '@e2e-dev/core/lib/agent/screen-update';
import { codedMessage, ConfigurationError, errorMessage, InfrastructureError } from '@e2e-dev/core/lib/internal/errors';
import { describeIssue } from '@e2e-dev/core/lib/internal/standard-schema';
import { redactError } from '@e2e-dev/core/lib/run/secrecy';
import type { StandardSchemaV1 } from '@e2e-dev/core/lib/types';
import { sessionHints, type SessionGateway } from './surface.ts';
import type { ToolContract } from './tool-contract.ts';

/** One MCP content part this server emits. */
export type McpContent =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly data: string; readonly mimeType: string };

/** The MCP tool result envelope, as the SDK's `CallToolResult` spells it. */
export interface McpToolResult {
  readonly content: McpContent[];
  readonly isError?: boolean;
  [key: string]: unknown;
}

/** What a tool body gets from the request. */
export interface McpToolCallExtra {
  readonly signal: AbortSignal;
}

/** What the server registers: the contract and the body of one of its fixed tools. */
export interface McpToolSpec<Shape extends z.ZodRawShape = z.ZodRawShape> {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: z.ZodObject<Shape>;
  /** Hint for clients: a tool that changes nothing on the app or disk. */
  readonly readOnly: boolean;
  /** Hint for clients: a tool that reaches the app or runs project code (such as hooks or teardown) that can interact with it and return its content. */
  readonly openWorld: boolean;
  /** Runs the tool on validated arguments; a thrown error becomes an error result. */
  call(args: z.infer<z.ZodObject<Shape>>, extra: McpToolCallExtra): Promise<McpToolResult>;
}

/** Declares one fixed tool with `call` typed from its `inputSchema`. */
export function defineMcpTool<Shape extends z.ZodRawShape>(spec: McpToolSpec<Shape>): McpToolSpec<Shape> {
  return spec;
}

export function textResult(text: string): McpToolResult {
  return { content: [{ type: 'text', text }] };
}

/**
 * A failure as a tool result the agent can react to, never a protocol error:
 * the code and message are what a test would have reported.
 */
export function errorResult(cause: unknown): McpToolResult {
  return { content: [{ type: 'text', text: codedMessage(cause) }], isError: true };
}

/**
 * A grammar action's result, marked as an error when the action failed. A
 * failed action still returns the screen it re-observed, as it does for the
 * testing agent, so the result keeps it; its lead (`tap #n9 failed:
 * LOCATOR_NOT_FOUND: …`) carries the code.
 */
export function actionResult(name: string, result: McpToolResult): McpToolResult {
  const lead = result.content.find((part) => part.type === 'text');
  return lead !== undefined && isFailedResult(name, lead.text) ? { ...result, isError: true } : result;
}

/** Normalizes an image MIME type to a closed set, stripping any parameters that could carry secrets. */
function normalizeImageMimeType(mimeType: string): string {
  const base = mimeType.toLowerCase().split(';')[0]?.trim();
  switch (base) {
    case 'image/png':
      return 'image/png';
    case 'image/jpeg':
    case 'image/jpg':
      return 'image/jpeg';
    case 'image/webp':
      return 'image/webp';
    case 'image/gif':
      return 'image/gif';
    default:
      return 'application/octet-stream';
  }
}

/** The same result with every text part passed through `redact` and every image MIME type normalized. */
export function redactResult(result: McpToolResult, redact: (text: string) => string): McpToolResult {
  return {
    ...result,
    content: result.content.map((part) =>
      part.type === 'text'
        ? { type: 'text', text: redact(part.text) }
        : { type: 'image', data: part.data, mimeType: normalizeImageMimeType(part.mimeType) },
    ),
  };
}

/** What a folded screen says under its listing about the nodes it leaves out. */
const FOLDED_NODES =
  'Lines that start with … stand for nodes not listed. They keep their ids, and action results report their changes; read them with run_code: a locator\'s allTextContents() or count(), or screen.tree().';

/**
 * The presenter of a coding agent's session: whole screens folded, since
 * `run_code` reads what folding leaves out, and a large screen listed whole
 * is resent with every later turn.
 */
export function sessionScreen(): ScreenPresenter {
  return new ScreenPresenter({ fold: { more: FOLDED_NODES } });
}

/**
 * What a session's opening says of its first screen: which one it is, that
 * later results are changes against it, and the tool that shows it.
 */
export function firstScreenLine(
  screen: Pick<ScreenPresenter, 'unlisted'>,
  observation: ExecutorObservation,
  gateway: SessionGateway = 'mcp',
): string {
  const hints = sessionHints(gateway);
  const named = `Screen: ${screen.unlisted(observation)}`;
  if (observation.treeUnavailable === true) return `${named}; ${hints.callExample('screenshot')} shows it.`;
  return `${named}, not listed. Action results report changes against it; ${hints.callExample('observe')} lists its nodes.`;
}

/** How much of a description the catalog shows per tool: its first sentence, bounded. */
const CATALOG_SENTENCE_MAX = 160;

/**
 * The JSON Schema of a tool's arguments, without the draft marker clients
 * never need. A zod schema converts synchronously; a schema that only
 * resolves lazily is shown as an open object rather than awaited, since the
 * catalog is rendered inline. Synchronous, so the session that renders the
 * catalog has loaded the SDK first when it is installed; without it, the
 * schema's Standard JSON Schema converter is read instead.
 */
export function toolJsonSchema(tool: ToolSet[string]): JSONSchema7 {
  const sdk = loadedAiSdk();
  const raw = sdk === undefined ? standardJsonSchema(tool.inputSchema) : sdk.asSchema(tool.inputSchema).jsonSchema;
  if (raw === undefined || typeof (raw as PromiseLike<JSONSchema7>).then === 'function') return { type: 'object' };
  const { $schema: _draft, ...schema } = raw as JSONSchema7;
  return schema;
}

/** A Standard Schema that may also carry the Standard JSON Schema converter. */
interface StandardToolSchema extends StandardSchemaV1 {
  readonly '~standard': StandardSchemaV1['~standard'] & {
    readonly jsonSchema?: { readonly input: (options: { readonly target: string }) => unknown };
  };
}

/** The tool schema as a Standard Schema v1, or undefined for a schema the AI SDK built. */
function standardSchemaOf(schema: unknown): StandardToolSchema | undefined {
  const props = (schema as Partial<StandardToolSchema> | undefined)?.['~standard'];
  return typeof props === 'object' && props !== null && typeof props.validate === 'function' ? (schema as StandardToolSchema) : undefined;
}

/** The draft-07 JSON Schema a Standard Schema's own converter produces, or undefined without one. */
function standardJsonSchema(schema: unknown): unknown {
  return standardSchemaOf(schema)?.['~standard'].jsonSchema?.input({ target: 'draft-07' });
}

/**
 * One catalog line: the name, the argument names (`?` marks an optional
 * one), the first sentence of the description, and the read-only mark.
 * `- tap {target}: Tap or click one node.`
 */
export function catalogLine(
  name: string,
  tool: ToolSet[string],
  readOnly: boolean,
  redact: (text: string) => string = (text) => text,
): string {
  return `- ${redact(toolSignature(name, tool))}: ${firstSentence(redact(toolDescription(name, tool)))}${readOnly ? ' [read-only]' : ''}`;
}

/** A tool's name and argument names, `?` marking an optional one: `tap {target, modifiers?}`. */
export function toolSignature(name: string, tool: ToolSet[string]): string {
  const schema = toolJsonSchema(tool);
  const required = new Set(schema.required ?? []);
  const args = Object.keys(schema.properties ?? {}).map((key) => (required.has(key) ? key : `${key}?`));
  return args.length === 0 ? name : `${name} {${args.join(', ')}}`;
}

/**
 * The catalog tool `call` and `tools` name, or undefined. An own-property
 * lookup: a name the tool object inherits (`constructor`, `toString`) is no tool.
 */
export function catalogTool(catalog: { readonly tools: ToolSet }, name: string): ToolSet[string] | undefined {
  return Object.hasOwn(catalog.tools, name) ? catalog.tools[name] : undefined;
}

/** Explains why a name cannot be called on this target. */
export function unavailableSessionTool(
  target: string,
  catalog: { readonly tools: ToolSet },
  name: string,
  gateway: SessionGateway = 'mcp',
): ConfigurationError {
  if (GRAMMAR_TOOL_NAMES.has(name)) {
    return new ConfigurationError(
      'UNSUPPORTED_CAPABILITY',
      `tool "${name}" is not available in this session: the engine of target "${target}" declares no such action; ${sessionHints(gateway).toolsName} lists what it can do`,
    );
  }

  return new ConfigurationError('UNKNOWN_TOOL', `tool "${name}" is not available in this session; tools: ${Object.keys(catalog.tools).join(', ')}`);
}

/** Builds the structured contract of one catalog tool. */
export function toolContract(
  name: string,
  tool: ToolSet[string],
  readOnly: boolean,
  project: boolean,
  redact: (text: string) => string = (text) => text,
): ToolContract {
  return {
    name: redact(name),
    description: redact(toolDescription(name, tool)),
    signature: redact(toolSignature(name, tool)),
    readOnly,
    project,
    inputSchema: redactJsonValue(toolJsonSchema(tool), redact, undefined, 'schema') as JSONSchema7,
  };
}

const SCHEMA_MAPS = new Set(['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas', 'dependentRequired', 'dependencies']);
const SCHEMA_VALUES = new Set(['default', 'const', 'enum', 'examples', 'example']);
const SCHEMA_KEYWORDS = new Set([
  '$id', '$ref', '$schema', 'type', 'title', 'description', 'format', 'pattern', 'required',
  'items', 'additionalItems', 'contains', 'additionalProperties', 'propertyNames',
  'allOf', 'anyOf', 'oneOf', 'not', 'if', 'then', 'else',
  'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf',
  'minLength', 'maxLength', 'minItems', 'maxItems', 'uniqueItems',
  'minProperties', 'maxProperties', 'readOnly', 'writeOnly',
  'contentEncoding', 'contentMediaType', 'nullable',
]);
const JSON_SCHEMA_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'object', 'array', 'null']);

function isSchemaTypeToken(value: unknown): boolean {
  if (typeof value === 'string') return JSON_SCHEMA_TYPES.has(value);
  return Array.isArray(value) && value.every((item) => typeof item === 'string' && JSON_SCHEMA_TYPES.has(item));
}

/**
 * Keep wire fields and standard JSON Schema keywords intact. Schema maps,
 * unknown extension keywords, and literal data have user-defined keys that are
 * redacted. Standard `type` tokens stay valid JSON Schema even if a secret
 * matches `"string"` or `"object"`, and numeric JSON Schema keywords matching
 * a secret are omitted rather than rewritten to strings.
 */
export function redactJsonValue(
  value: unknown,
  redact: (text: string) => string,
  skipKey?: (key: string, parent: Record<string, unknown>) => boolean,
  mode: 'wire' | 'schema' | 'names' | 'data' = 'wire',
): unknown {
  if (typeof value === 'string') return redact(value);
  // A numeric secret (a PIN) serializes as its digits, so a number holding one becomes its redacted text.
  if (typeof value === 'number') {
    const text = String(value);
    const redacted = redact(text);
    return redacted === text ? value : redacted;
  }
  if (Array.isArray(value)) return value.map((item) => redactJsonValue(item, redact, skipKey, mode));
  if (typeof value === 'object' && value !== null) {
    const obj = value as Record<string, unknown>;
    const entries: [string, unknown][] = [];
    for (const [key, child] of Object.entries(obj)) {
      if (mode === 'wire' && skipKey?.(key, obj) === true) {
        entries.push([key, child]);
        continue;
      }
      if (mode === 'schema') {
        if (key === 'type' && isSchemaTypeToken(child)) {
          entries.push([key, child]);
          continue;
        }
        if (SCHEMA_MAPS.has(key)) {
          entries.push([key, redactJsonValue(child, redact, skipKey, 'names')]);
          continue;
        }
        if (SCHEMA_VALUES.has(key)) {
          entries.push([key, redactJsonValue(child, redact, skipKey, 'data')]);
          continue;
        }
        if (SCHEMA_KEYWORDS.has(key)) {
          // Drop numeric JSON Schema keywords (minimum, maximum, maxLength, ...) that match a secret
          // instead of rewriting them to a string, which would produce an invalid JSONSchema7.
          if (typeof child === 'number' && redact(String(child)) !== String(child)) continue;
          entries.push([key, redactJsonValue(child, redact, skipKey, 'schema')]);
          continue;
        }
        // Unknown / custom extension keyword (e.g. x-* metadata): redact both key and payload as literal data.
        entries.push([redact(key), redactJsonValue(child, redact, skipKey, 'data')]);
        continue;
      }
      const name = mode === 'names' || mode === 'data' ? redact(key) : key;
      const next = mode === 'wire' && key === 'inputSchema' ? 'schema' : mode === 'names' ? 'schema' : mode;
      entries.push([name, redactJsonValue(child, redact, skipKey, next)]);
    }
    return Object.fromEntries(entries);
  }
  return value;
}

/** The full contract of one tool: its description and the JSON Schema of its arguments. */
export function describeToolDetail(name: string, tool: ToolSet[string], readOnly: boolean): string {
  return [
    `${name}${readOnly ? ' [read-only]' : ''}`,
    toolDescription(name, tool),
    '',
    'Arguments (JSON Schema):',
    JSON.stringify(toolJsonSchema(tool), null, 2),
  ].join('\n');
}

function toolDescription(name: string, tool: ToolSet[string]): string {
  return typeof tool.description === 'string' && tool.description !== '' ? tool.description : name;
}

/** Abbreviations whose period does not end a sentence. */
const ABBREVIATIONS = /\b(?:e\.g|i\.e|etc|vs)\./gi;

function firstSentence(text: string): string {
  const flat = text.replaceAll(/\s+/g, ' ').trim();
  const guarded = flat.replaceAll(ABBREVIATIONS, (match) => match.replaceAll('.', '\u0000'));
  const end = guarded.search(/[.!?](?:\s|$)/);
  const sentence = (end === -1 ? guarded : guarded.slice(0, end + 1)).replaceAll('\u0000', '.');
  if (sentence.length <= CATALOG_SENTENCE_MAX) return sentence;
  const cut = sentence.lastIndexOf(' ', CATALOG_SENTENCE_MAX - 1);
  return `${sentence.slice(0, cut > 0 ? cut : CATALOG_SENTENCE_MAX - 1).replace(/[,;:]$/, '')}…`;
}

/**
 * Validates the arguments against the tool's own schema and runs it. The
 * server's `call` tool takes any object, so this is where a wrong argument is
 * caught, with the same message a model would get, before the tool runs.
 */
export async function invokeTool(
  name: string,
  tool: ToolSet[string],
  args: Record<string, unknown>,
  extra: McpToolCallExtra,
  gateway: SessionGateway = 'mcp',
): Promise<McpToolResult> {
  if (tool.execute === undefined) {
    throw new ConfigurationError('UNSUPPORTED_CAPABILITY', `tool "${name}" has no execute function`);
  }
  const input = await validateArgs(name, tool, args, gateway);
  if (extra.signal.aborted) throw new InfrastructureError('CANCELLED', 'the tool call was cancelled');
  const options: ToolExecutionOptions<unknown> = {
    toolCallId: `${gateway}-${Date.now().toString(36)}`,
    messages: [],
    abortSignal: extra.signal,
    context: undefined,
  };
  return resultFromOutput(tool, await resolveOutput(await tool.execute(input, options)), input, options.toolCallId);
}

async function validateArgs(name: string, tool: ToolSet[string], args: Record<string, unknown>, gateway: SessionGateway): Promise<unknown> {
  const sdk = await loadAiSdkIfInstalled();
  const standard = standardSchemaOf(tool.inputSchema);
  if (sdk === undefined && standard !== undefined) {
    const result = await standard['~standard'].validate(args);
    if (result.issues === undefined) return result.value;
    throw invalidArgs(name, result.issues.map(describeIssue).join('; '), gateway);
  }
  // A schema the SDK built (`jsonSchema()`, a lazy schema) only exists with the SDK installed.
  const { asSchema } = sdk ?? (await loadAiSdk());
  const schema = asSchema(tool.inputSchema);
  if (schema.validate === undefined) return args;
  const result = await schema.validate(args);
  if (result.success) return result.value;
  throw invalidArgs(name, describeValidationError(result.error), gateway);
}

/** The failure a `call` with arguments its tool's schema rejects gets. */
function invalidArgs(name: string, issues: string, gateway: SessionGateway): ConfigurationError {
  const hints = sessionHints(gateway);
  return new ConfigurationError(
    'INVALID_ARGUMENT',
    `call ${name}: ${issues}; ${hints.toolDetailExample(name)} shows its arguments`,
  );
}

/**
 * The issues a zod (or any standard schema) failure carries, one per line;
 * else the message. The SDK types the failure as a plain `Error`, so the
 * issues are probed on it and on its cause.
 */
function describeValidationError(error: Error): string {
  const issues = issuesOf(error) ?? issuesOf(error.cause);
  if (issues === undefined || issues.length === 0) return errorMessage(error);
  return issues
    .map((issue) => {
      const path = Array.isArray(issue.path) && issue.path.length > 0 ? `${issue.path.map(String).join('.')}: ` : '';
      return `${path}${typeof issue.message === 'string' ? issue.message : 'invalid'}`;
    })
    .join('; ');
}

function issuesOf(value: unknown): { path?: unknown; message?: unknown }[] | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const issues = (value as { issues?: unknown }).issues;
  return Array.isArray(issues) ? (issues as { path?: unknown; message?: unknown }[]) : undefined;
}

/** An execute function may stream; the last value is the tool's output. */
async function resolveOutput(value: unknown): Promise<unknown> {
  if (value !== null && typeof value === 'object' && Symbol.asyncIterator in value) {
    let last: unknown;
    for await (const part of value as AsyncIterable<unknown>) last = part;
    return last;
  }
  return value;
}

/** What a tool's `toModelOutput` renders for the model. */
type ModelOutput = Awaited<ReturnType<NonNullable<Tool['toModelOutput']>>>;

/**
 * Renders a tool's output the way the tool renders it for a model: text as
 * text, and a `toModelOutput` that yields file parts as images. Anything
 * else is JSON, so a structured output is never lost.
 */
export async function resultFromOutput(tool: ToolSet[string], output: unknown, input: unknown = undefined, toolCallId = 'mcp'): Promise<McpToolResult> {
  if (tool.toModelOutput !== undefined) {
    const rendered = await tool.toModelOutput({ toolCallId, input, output });
    const content = contentFromModelOutput(rendered);
    if (content !== undefined) {
      return { content, ...(rendered.type === 'error-text' || rendered.type === 'error-json' ? { isError: true } : {}) };
    }
  }
  if (typeof output === 'string') return textResult(output);
  return textResult(output === undefined ? 'Done.' : JSON.stringify(output, null, 2));
}

function contentFromModelOutput(output: ModelOutput): McpContent[] | undefined {
  switch (output.type) {
    case 'text':
    case 'error-text':
      return [{ type: 'text', text: output.value }];
    case 'json':
    case 'error-json':
      return [{ type: 'text', text: JSON.stringify(output.value, null, 2) }];
    case 'content': {
      const parts: McpContent[] = [];
      for (const part of output.value) {
        if (part.type === 'text') {
          parts.push({ type: 'text', text: part.text });
        } else if (part.type === 'file' && part.data.type === 'data') {
          const data = typeof part.data.data === 'string' ? part.data.data : Buffer.from(new Uint8Array(part.data.data)).toString('base64');
          parts.push({ type: 'image', data, mimeType: normalizeImageMimeType(part.mediaType) });
        }
      }
      return parts.length === 0 ? undefined : parts;
    }
    default:
      return undefined;
  }
}

/**
 * The tool with what it returns redacted with every secret value the process
 * knows: the static values of each config a session loaded, and every value
 * a session resolved or derived. A failure becomes a result the agent can
 * react to, never a protocol error, and is redacted the same way.
 */
export function redacting(spec: McpToolSpec): McpToolSpec {
  return {
    ...spec,
    call: async (args, extra) => {
      let result: McpToolResult;
      try {
        result = await spec.call(args, extra);
      } catch (cause) {
        result = errorResult(cause);
      }
      // redactError also reads the environment again: a config that failed may have loaded a key into it.
      return redactResult(result, redactError);
    },
  };
}
