/**
 * Pure argument parsing, image persistence, and table formatting helpers for
 * `e2e session` subcommands.
 */

import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import picocolors from 'picocolors';
import { ConfigurationError, errorMessage, InfrastructureError } from '@e2e-dev/core/lib/internal/errors';
import { visibleWidth } from '../report/format.ts';
import type { ListedSession } from '../session/daemon/client.ts';
import type { FactoryRef } from '../session/default-engine.ts';
import { FactoryRefSchema } from '../session/open-options.ts';
import { formatBytes } from './format-bytes.ts';

/** Parses a JSON string and verifies it is a non-null plain object (never an array or primitive). */
function parseJsonObject(label: string, raw: string, example?: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    // Do not echo V8's JSON.parse excerpt, which can disclose secrets from CLI input.
    throw new ConfigurationError('INVALID_ARGUMENT', `${label} must be a valid JSON object`, { cause });
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new ConfigurationError(
      'INVALID_ARGUMENT',
      example === undefined ? `${label} must be a JSON object` : `${label} must be a JSON object, e.g. ${example}`,
    );
  }
  return Object.fromEntries(Object.entries(parsed as Record<string, unknown>));
}

/** Parses `--engine`: either a package specifier (`@e2e-dev/web`) or a JSON `FactoryRef` object. */
export function parseEngineOption(raw: string): string | FactoryRef {
  const trimmed = raw.trim();
  if (trimmed === '') {
    throw new ConfigurationError('INVALID_ARGUMENT', '--engine must name a package or a JSON factory object');
  }
  if (!trimmed.startsWith('{')) return trimmed;
  const parsed = parseJsonObject('--engine', trimmed);
  const checked = FactoryRefSchema.safeParse(parsed);
  if (!checked.success) {
    const issue = checked.error.issues.map((i) => `${i.path.length > 0 ? `${i.path.join('.')}: ` : ''}${i.message}`).join('; ');
    throw new ConfigurationError('INVALID_ARGUMENT', `--engine factory object is invalid: ${issue}`);
  }
  return checked.data;
}

export interface AppFlagInput {
  readonly app?: string | undefined;
  readonly url?: string | undefined;
  readonly bundleId?: string | undefined;
  readonly appPath?: string | undefined;
}

/**
 * Merges `--app <json>` with `--url`, `--bundle-id`, and `--app-path`,
 * refusing duplicate keys. When `cwd` is provided, relativized `appPath`
 * values are resolved against the client's working directory.
 */
export function parseAppOptions(input: AppFlagInput, cwd?: string): Record<string, unknown> | undefined {
  let base = input.app === undefined ? undefined : parseJsonObject('--app', input.app, `'{"url":"http://localhost:3000"}'`);

  const sugar: readonly (readonly [key: string, flag: string, value: string | undefined])[] = [
    ['url', '--url', input.url],
    ['bundleId', '--bundle-id', input.bundleId],
    ['appPath', '--app-path', input.appPath],
  ];

  for (const [key, flag, value] of sugar) {
    if (value === undefined) continue;
    if (base !== undefined && Object.hasOwn(base, key)) {
      throw new ConfigurationError('INVALID_ARGUMENT', `cannot set "${key}" in both --app and ${flag}`);
    }
    base ??= {};
    base[key] = value;
  }

  if (base !== undefined && cwd !== undefined && typeof base['appPath'] === 'string' && base['appPath'] !== '' && !path.isAbsolute(base['appPath'])) {
    base['appPath'] = path.resolve(cwd, base['appPath']);
  }

  return base;
}

/**
 * Parses `e2e session call <tool> [args]` arguments from an optional JSON
 * positional (or `-` for stdin) and repeatable `--file <field=path>` flags.
 */
export async function parseCallArgs(
  positional: string | undefined,
  files: readonly string[],
  io: {
    readonly readFile: (filePath: string) => string;
    readonly readStdin: () => Promise<string>;
  },
): Promise<Record<string, unknown>> {
  // Every --file is checked before anything is read, so a mistake in one never consumes stdin first.
  const fields = new Set<string>();
  const sources = files.map((entry) => {
    const eq = entry.indexOf('=');
    const field = eq === -1 ? '' : entry.slice(0, eq).trim();
    const filePath = eq === -1 ? '' : entry.slice(eq + 1);
    if (field === '' || filePath === '') {
      throw new ConfigurationError('INVALID_ARGUMENT', `--file must have the form <field>=<path>, got ${JSON.stringify(entry)}`);
    }
    if (fields.has(field)) {
      throw new ConfigurationError('INVALID_ARGUMENT', `argument "${field}" was provided more than once via --file`);
    }
    fields.add(field);
    return { field, filePath };
  });
  const stdinReads = (positional === '-' ? 1 : 0) + sources.filter(({ filePath }) => filePath === '-').length;
  if (stdinReads > 1) {
    throw new ConfigurationError('INVALID_ARGUMENT', 'stdin ("-") can only be read once per call');
  }

  let args: Record<string, unknown> = {};
  if (positional !== undefined) {
    const raw = positional === '-' ? await io.readStdin() : positional;
    args = parseJsonObject('tool arguments', raw, `'{"target":"n42"}'`);
  }
  const both = sources.find(({ field }) => Object.hasOwn(args, field));
  if (both !== undefined) {
    throw new ConfigurationError('INVALID_ARGUMENT', `argument "${both.field}" was provided in both JSON args and --file`);
  }

  for (const { field, filePath } of sources) {
    if (filePath === '-') {
      setOwn(args, field, await io.readStdin());
      continue;
    }
    let contents: string;
    try {
      contents = io.readFile(filePath);
    } catch (cause) {
      throw new ConfigurationError(
        'INVALID_ARGUMENT',
        `could not read --file ${field}=${filePath}: ${cause instanceof Error ? cause.message : String(cause)}`,
        { cause },
      );
    }
    setOwn(args, field, contents);
  }

  return args;
}

/** Sets `field` as an own property, as JSON args keep one: assigning `__proto__` would set the prototype instead. */
function setOwn(args: Record<string, unknown>, field: string, value: string): void {
  Object.defineProperty(args, field, { value, enumerable: true, writable: true, configurable: true });
}

function imageExtension(mimeType: string): string {
  const normalized = mimeType.toLowerCase().split(';')[0]?.trim();
  switch (normalized) {
    case 'image/png':
      return '.png';
    case 'image/jpeg':
    case 'image/jpg':
      return '.jpg';
    case 'image/webp':
      return '.webp';
    case 'image/gif':
      return '.gif';
    default:
      return '.bin';
  }
}

export interface SavedImage {
  readonly path: string;
  readonly mimeType: string;
  readonly bytes: number;
}

/** Saves an inline base64 image part to disk with mode 0o600 and returns its metadata. */
export function saveImagePart(
  part: { readonly data: string; readonly mimeType: string },
  options: {
    readonly out?: string | undefined;
    readonly index: number;
    readonly total: number;
    readonly sessionId: string;
    readonly outputDir?: string | undefined;
    readonly fallbackDir: string;
    readonly cwd: string;
  },
): SavedImage {
  const buffer = Buffer.from(part.data, 'base64');
  const ext = imageExtension(part.mimeType);
  let destination: string;
  if (options.out !== undefined) {
    const resolved = path.resolve(options.cwd, options.out);
    if (options.total === 1) {
      destination = resolved;
    } else {
      const parsed = path.parse(resolved);
      destination = path.join(parsed.dir, `${parsed.name}-${options.index + 1}${parsed.ext || ext}`);
    }
  } else if (options.outputDir !== undefined) {
    destination = path.join(
      options.outputDir,
      'sessions',
      options.sessionId,
      `screenshot-${Date.now()}-${options.index + 1}${ext}`,
    );
  } else {
    destination = path.join(
      options.fallbackDir,
      'screenshots',
      `${options.sessionId}-${Date.now()}-${options.index + 1}${ext}`,
    );
  }
  writePrivateFile(destination, buffer);
  return { path: destination, mimeType: part.mimeType, bytes: buffer.length };
}

/**
 * Writes `buffer` to a fresh 0o600 sibling file and atomically renames it to
 * `destination`, so symlinks are never followed and no existing open descriptor
 * can read the new screenshot bytes.
 */
function writePrivateFile(destination: string, buffer: Buffer): void {
  const dir = path.dirname(destination);
  const tmp = path.join(dir, `.e2e-shot-${process.pid}-${randomBytes(6).toString('hex')}.tmp`);
  let created = false;
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const fd = fs.openSync(tmp, 'wx', 0o600);
    created = true;
    try {
      if (process.platform !== 'win32') fs.fchmodSync(fd, 0o600);
      fs.writeFileSync(fd, buffer);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, destination);
    created = false;
  } catch (cause) {
    if (created) fs.rmSync(tmp, { force: true });
    throw new InfrastructureError('ARTIFACT_WRITE_FAILED', `could not save the screenshot to ${destination}: ${errorMessage(cause)}`, { cause });
  }
}

/** Formats one saved image line for terminal text output. */
export function formatSavedImageLine(saved: SavedImage): string {
  return `Saved screenshot: ${saved.path} (${saved.mimeType}, ${formatBytes(saved.bytes)})`;
}

/** Formats live sessions into an aligned table for `e2e session list`; `scope` adds the daemon scope each session belongs to (`--all`). */
export function formatSessionTable(
  sessions: readonly ListedSession[],
  options: { readonly now?: number; readonly color?: boolean; readonly scope?: boolean } = {},
): string {
  if (sessions.length === 0) return 'No sessions open.';
  const now = options.now ?? Date.now();
  const pc = picocolors.createColors(options.color === true);
  const showScope = options.scope === true;
  const header = ['SESSION', 'TARGET', 'PLATFORM', 'MODE', 'ACTIONS', 'IDLE', ...(showScope ? ['SCOPE'] : [])];
  const rows = sessions.map((session) => [
    session.id,
    session.target,
    session.platform ?? '-',
    session.kind === 'attached' ? 'attached' : session.headed ? 'headed' : 'headless',
    String(session.actions),
    formatIdle(session.lastActivityAt, now),
    ...(showScope ? [session.scope] : []),
  ]);
  const widths = header.map((title, col) =>
    Math.max(visibleWidth(title), ...rows.map((row) => visibleWidth(row[col]!))),
  );
  const render = (cells: readonly string[]): string =>
    cells
      .map((cell, col) => (col === cells.length - 1 ? cell : cell + ' '.repeat(widths[col]! - visibleWidth(cell))))
      .join('  ')
      .trimEnd();
  return [pc.bold(render(header)), ...rows.map(render)].join('\n');
}

function formatIdle(iso: string, now: number): string {
  const ms = Math.max(0, now - Date.parse(iso));
  if (!Number.isFinite(ms) || ms < 1_000) return '0s';
  if (ms < 60_000) return `${Math.floor(ms / 1_000)}s`;
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h`;
}
