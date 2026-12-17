/**
 * What the module graph read of each script in earlier runs, kept in
 * `<output>/dependency-graph.json` so a run parses only the scripts whose
 * content changed: the specifiers a script imports and its statements as
 * `exports.ts` reads them. Script records are keyed by the SHA-256 of the
 * script's bytes and its extension,
 * so the graph still reads and hashes every file each run, and resolves
 * aliases and packages again. Local extension matches are keyed by the
 * directory's current contents. A new file, deletion, tsconfig or lockfile
 * change counts as it does without the record. The record holds no source
 * text, file path, or path a script fetches, only specifiers, names,
 * extension indexes and hashes. A
 * record of another analyzer, one that is no JSON, or one that does not
 * match `schema/dependency-graph-v1.schema.json` counts as none.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256Hex } from '@e2e-dev/core/lib/internal/ids';
import { isPlainObject } from '@e2e-dev/core/lib/internal/options';
import { writeTextReport } from '../../report/write.ts';
import type { ModuleExports } from './exports.ts';
import type { RequestExport } from './requests.ts';

/** A script's imports. Scripts with known request paths are parsed again to keep URLs out of the record. */
type StoredImports = {
  readonly specifiers: readonly string[];
  readonly unknown: boolean;
};

/** An export of `ModuleExports` as the record keeps it. */
type StoredExport = { readonly statement: number; readonly bindings: readonly string[] } | { readonly specifier: string; readonly name: string | null };

/** A `ModuleExports` as the record keeps it, its maps as arrays of entries in their order. */
type StoredModule = {
  readonly statements: readonly { readonly hash: string; readonly runs: boolean; readonly names: readonly string[]; readonly imports: readonly string[] }[];
  readonly declarations: readonly (readonly [string, readonly number[]])[];
  readonly imports: readonly (readonly [string, string, string | null])[];
  readonly exports: readonly (readonly [string, StoredExport])[];
  readonly stars: readonly string[];
};

/** The `schemaVersion` of a `dependency-graph.json`; the shape is `schema/dependency-graph-v1.schema.json`. */
const SCHEMA_VERSION = 'dependency-graph-1';

/** A record larger than this is read as none, rather than parsed, and not written. */
const MAX_RECORD_BYTES = 64 * 1024 * 1024;

const RECORD_KEY = /^[a-f\d]{64}(?:\.d)?\.[a-z]+$/u;

/** A declaration file's extension, which oxc parses apart from a script with the same last extension. */
const DECLARATION = /\.d\.[^./]+$/u;

/**
 * A specifier the record does not keep, since it may hold a secret or a
 * machine's own path: one with a scheme other than `node:`, such as a URL
 * or a Windows drive, an absolute or home path, one with a query or
 * fragment, whitespace, or one longer than a module name needs.
 */
const UNSAFE_SPECIFIER = /^(?!node:)[a-z][a-z\d+.-]*:|^[/~\\]|.[?#]|\s|^.{300}/isu;

/** A binding or export name the record keeps: an identifier's characters, so a string export name holds no secret. */
const SAFE_NAME = /^[\p{L}\p{N}\p{Mn}\p{Mc}\p{Pc}$\u200c\u200d]{1,256}$/u;

const SHA256 = /^[a-f\d]{64}$/u;

/**
 * The digest of the code whose output the record keeps: every module of
 * this directory, the parser's version, and the framework's redirecting
 * exports. A change to any of them makes every record of the earlier code
 * count as none, without a version to bump by hand.
 */
export function analyzerIdentity(requestExports: readonly RequestExport[] = []): string {
  const self = fileURLToPath(import.meta.url);
  const directory = path.dirname(self);
  const modules = readdirSync(directory)
    .filter((name) => path.extname(name) === path.extname(self))
    .toSorted()
    .map((name) => `${name}\0${sha256Hex(readFileSync(path.join(directory, name)))}`);
  const parser: unknown = createRequire(import.meta.url)('oxc-parser/package.json');
  const version = isPlainObject(parser) ? String(parser.version) : '';

  return sha256Hex([SCHEMA_VERSION, version, JSON.stringify(requestExports), ...modules].join('\n'));
}

/** The record key of a script's content hash and extension, a declaration file's both extensions. */
function recordKey(file: string, hash: string): string {
  return `${hash}${DECLARATION.exec(file)?.[0] ?? path.extname(file)}`;
}

function isSpecifier(value: unknown): value is string {
  return typeof value === 'string' && !UNSAFE_SPECIFIER.test(value);
}

function isSpecifiers(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isSpecifier);
}

function isName(value: unknown): value is string {
  return typeof value === 'string' && SAFE_NAME.test(value);
}

function isNames(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isName);
}

function isIndexes(value: unknown, length: number): value is number[] {
  return Array.isArray(value) && value.every((item) => Number.isInteger(item) && item >= 0 && item < length);
}

/**
 * Whether `value` is stored imports the record keeps. Checked when read and
 * before written alike, so a record holds no string a run would not write.
 */
function isStoredImports(value: unknown): value is StoredImports {
  return isPlainObject(value) && isSpecifiers(value.specifiers) && typeof value.unknown === 'boolean';
}

function isImported(value: unknown): value is { readonly specifier: string; readonly name: string | null } {
  return isPlainObject(value) && isSpecifier(value.specifier) && (value.name === null || isName(value.name));
}

/**
 * Whether `value` is a stored module the record keeps, whose statement
 * indexes all name a statement, as `needed` reads them. Checked when read
 * and before written alike.
 */
function isStoredModule(value: unknown): value is StoredModule {
  if (!isPlainObject(value) || !Array.isArray(value.statements) || !Array.isArray(value.declarations) || !Array.isArray(value.imports) || !Array.isArray(value.exports) || !isSpecifiers(value.stars)) {
    return false;
  }

  const count = value.statements.length;

  return (
    value.statements.every((statement) => isPlainObject(statement) && typeof statement.hash === 'string' && SHA256.test(statement.hash) && typeof statement.runs === 'boolean' && isNames(statement.names) && isSpecifiers(statement.imports)) &&
    value.declarations.every((entry) => Array.isArray(entry) && entry.length === 2 && isName(entry[0]) && isIndexes(entry[1], count)) &&
    value.imports.every((entry) => Array.isArray(entry) && entry.length === 3 && isName(entry[0]) && isSpecifier(entry[1]) && (entry[2] === null || isName(entry[2]))) &&
    value.exports.every(
      (entry) =>
        Array.isArray(entry) &&
        entry.length === 2 &&
        isName(entry[0]) &&
        ((isPlainObject(entry[1]) && isIndexes([entry[1].statement], count) && isNames(entry[1].bindings)) || isImported(entry[1])),
    )
  );
}

/** The records of `section` whose key and value pass `check`, or undefined when one does not, so one bad record drops the whole document. */
function checkedSection<T>(section: unknown, check: (value: unknown) => value is T, pattern = RECORD_KEY): Map<string, T> | undefined {
  if (!isPlainObject(section)) {
    return undefined;
  }

  const records = new Map<string, T>();

  for (const [key, value] of Object.entries(section)) {
    if (!pattern.test(key) || !check(value)) {
      return undefined;
    }

    records.set(key, value);
  }

  return records;
}

function storedModule(module: ModuleExports): StoredModule {
  return {
    statements: module.statements.map((statement) => ({ hash: statement.hash, runs: statement.runs, names: [...statement.names], imports: statement.imports })),
    declarations: [...module.declarations],
    imports: [...module.imports].map(([local, { specifier, name }]) => [local, specifier, name ?? null]),
    exports: [...module.exports].map(([name, found]) => [name, 'statement' in found ? found : { specifier: found.specifier, name: found.name ?? null }]),
    stars: module.stars,
  };
}

function moduleOfStored(stored: StoredModule): ModuleExports {
  return {
    statements: stored.statements.map((statement) => ({ ...statement, names: new Set(statement.names) })),
    declarations: new Map(stored.declarations),
    imports: new Map(stored.imports.map(([local, specifier, name]) => [local, { specifier, name: name ?? undefined }])),
    exports: new Map(stored.exports.map(([name, found]) => [name, 'statement' in found ? found : { specifier: found.specifier, name: found.name ?? undefined }])),
    stars: stored.stars,
  };
}

/** The specifiers and names of a stored record, where a secret the run redacts could be. */
function recordStrings(stored: StoredImports | StoredModule): readonly string[] {
  if ('specifiers' in stored) {
    return stored.specifiers;
  }

  return [
    ...stored.statements.flatMap((statement) => [...statement.names, ...statement.imports]),
    ...stored.declarations.map(([name]) => name),
    ...stored.imports.flatMap(([local, specifier, name]) => [local, specifier, name ?? '']),
    ...stored.exports.flatMap(([name, found]) => ('statement' in found ? [name, ...found.bindings] : [name, found.specifier, found.name ?? ''])),
    ...stored.stars,
  ];
}

/** The checksum of a record's sections, so a record edited or cut short into another valid shape, such as one missing a specifier, counts as none. */
function checksum(imports: unknown, exports: unknown, resolutions: unknown): string {
  return sha256Hex(JSON.stringify([imports, exports, resolutions]));
}

/**
 * The record of one analysis: what earlier runs read, and what this one
 * reads, which `save` keeps. Records this run neither reads nor adds, such
 * as those of a deleted or edited script, are left out of what it saves.
 */
export class GraphCache {
  private readonly storedImports: ReadonlyMap<string, StoredImports>;
  private readonly storedExports: ReadonlyMap<string, StoredModule | null>;
  private readonly usedImports = new Map<string, StoredImports>();
  private readonly usedExports = new Map<string, StoredModule | null>();
  private readonly storedResolutions: ReadonlyMap<string, readonly number[]>;
  private readonly usedResolutions = new Map<string, readonly number[]>();
  private readonly analyzer: string;
  private readonly checkedNames = new Set<string>();
  private added = false;

  constructor(
    private readonly file: string,
    requestExports: readonly RequestExport[],
    private readonly redact: ((text: string) => string) | undefined,
    document: unknown,
  ) {
    this.analyzer = analyzerIdentity(requestExports);
    const fresh = isPlainObject(document) && document.schemaVersion === SCHEMA_VERSION && document.analyzer === this.analyzer && document.checksum === checksum(document.imports, document.exports, document.resolutions);
    const imports = fresh ? checkedSection(document.imports, isStoredImports) : undefined;
    const exports = fresh ? checkedSection(document.exports, (value): value is StoredModule | null => value === null || isStoredModule(value)) : undefined;
    const resolutions = fresh ? checkedSection(document.resolutions, (value): value is number[] => isIndexes(value, Number.MAX_SAFE_INTEGER), SHA256) : undefined;
    const valid = imports !== undefined && exports !== undefined && resolutions !== undefined;

    this.storedImports = valid ? imports : new Map();
    this.storedExports = valid ? exports : new Map();
    this.storedResolutions = valid ? resolutions : new Map();
    this.added = !valid;
  }

  /** Read the record alongside project discovery. Validation needs the discovered framework. */
  static async read(file: string): Promise<unknown> {
    try {
      return (await stat(file)).size > MAX_RECORD_BYTES ? undefined : JSON.parse(await readFile(file, 'utf8'));
    } catch {
      // A record that is missing or no JSON counts as none: the run parses
      // every script, and `save` writes a new record over it.
      return undefined;
    }
  }

  /** The extension indexes an earlier walk resolved for this exact directory and target. */
  resolution(key: string, choices: number): readonly number[] | undefined {
    const indexes = this.storedResolutions.get(key);

    if (indexes !== undefined && indexes.every((index) => index < choices)) {
      this.usedResolutions.set(key, indexes);
      return indexes;
    }

    return undefined;
  }

  /** Keep only indexes into the resolver's own candidates, never paths supplied by the cache. */
  addResolution(key: string, indexes: readonly number[]): void {
    this.usedResolutions.set(key, indexes);
    this.added = true;
  }

  /** What the script `file`, whose content hash is `hash`, imports, as an earlier run read it. */
  imports(file: string, hash: string): StoredImports | undefined {
    const key = recordKey(file, hash);
    const stored = this.storedImports.get(key);

    if (stored === undefined || this.holdsSecret(stored)) {
      return undefined;
    }

    this.usedImports.set(key, stored);
    // A route can remain unvisited for many runs. Retain its export
    // summary without decoding it until a test needs it.
    const module = this.storedExports.get(key);

    if (module !== undefined && (module === null || !this.holdsSecret(module))) {
      this.usedExports.set(key, module);
    }

    return stored;
  }

  /** Keeps what the script `file`, whose content hash is `hash`, imports, unless it holds a string the record does not keep. */
  addImports(file: string, hash: string, stored: StoredImports): void {
    const key = recordKey(file, hash);

    if (RECORD_KEY.test(key) && isStoredImports(stored) && !this.holdsSecret(stored)) {
      this.usedImports.set(key, stored);
      this.added = true;
    }
  }

  /** The script's statements as an earlier run read them: null for one `exports.ts` cannot read, undefined for none read. */
  exports(file: string, hash: string): ModuleExports | null | undefined {
    const key = recordKey(file, hash);
    const stored = this.storedExports.get(key);

    if (stored === undefined || (stored !== null && this.holdsSecret(stored))) {
      return undefined;
    }

    this.usedExports.set(key, stored);
    return stored === null ? null : moduleOfStored(stored);
  }

  /**
   * Keeps the statements of the script `file`, read from the bytes whose
   * content hash is `hash`, unless they hold a string the record does not
   * keep; undefined for one `exports.ts` cannot read.
   */
  addExports(file: string, hash: string, module: ModuleExports | undefined): void {
    const stored = module === undefined ? null : storedModule(module);

    const key = recordKey(file, hash);

    if (RECORD_KEY.test(key) && (stored === null || (isStoredModule(stored) && !this.holdsSecret(stored)))) {
      this.usedExports.set(key, stored);
      this.added = true;
    }
  }

  /** Whether `stored` holds a string `redact` changes. */
  private holdsSecret(stored: StoredImports | StoredModule): boolean {
    const { redact } = this;
    if (redact === undefined) {
      return false;
    }

    for (const text of recordStrings(stored)) {
      if (!this.checkedNames.has(text)) {
        if (redact(text) !== text) {
          return true;
        }

        this.checkedNames.add(text);
      }
    }

    return false;
  }

  /**
   * Writes what this run read over the record, atomically, unless it read
   * nothing new and left no earlier record out, or the record would be
   * larger than a run reads.
   */
  async save(): Promise<void> {
    if (!this.added && this.usedImports.size === this.storedImports.size && this.usedExports.size === this.storedExports.size && this.usedResolutions.size === this.storedResolutions.size) {
      return;
    }

    const imports = JSON.stringify(Object.fromEntries(this.usedImports));
    const exports = JSON.stringify(Object.fromEntries(this.usedExports));
    const resolutions = JSON.stringify(Object.fromEntries(this.usedResolutions));

    // Each section is serialized once for both the checksum and the record:
    // the text is what `checksum` hashes and what `JSON.stringify` of the
    // whole document writes, without a second pass over a large graph.
    const text = `{"schemaVersion":${JSON.stringify(SCHEMA_VERSION)},"analyzer":${JSON.stringify(this.analyzer)},"checksum":"${sha256Hex(`[${imports},${exports},${resolutions}]`)}","imports":${imports},"exports":${exports},"resolutions":${resolutions}}\n`;

    if (Buffer.byteLength(text) <= MAX_RECORD_BYTES) {
      await writeTextReport(this.file, text);
    }
  }
}
