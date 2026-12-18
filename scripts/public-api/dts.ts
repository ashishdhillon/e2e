/**
 * Extracts the reachable public TypeScript declaration surface of every
 * publishable workspace package, starting from each package's non-wildcard
 * `exports` entry points and walking only exported and transitively referenced
 * symbols.
 *
 * Comments and private class members are stripped before hashing/comparing so
 * JSDoc edits, internal refactors, and unexported helper classes in shared
 * files do not register as public API changes.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, normalize, relative } from 'node:path';

interface ImportBinding {
  readonly spec: string;
  readonly imported: string;
}

interface ReExportBinding {
  readonly spec: string;
  readonly imported: string;
  readonly exported: string;
}

interface ParsedDts {
  readonly imports: Map<string, ImportBinding>;
  readonly reExports: Map<string, ReExportBinding>;
  readonly starReExports: string[];
  readonly localExports: Map<string, string>;
  readonly exportedNames: Set<string>;
  readonly declarations: Map<string, string[]>;
}

interface Manifest {
  readonly name?: string;
  readonly private?: boolean;
  readonly exports?: Record<string, string | { readonly types?: string }>;
  readonly bin?: string | Record<string, string>;
}

const IDENTIFIER = /\b[A-Za-z_$][A-Za-z0-9_$]*\b/gu;
const INLINE_IMPORT = /import\(\s*['"]([^'"]+)['"]\s*\)\.([A-Za-z_$][A-Za-z0-9_$]*)/gu;
const BLOCK_DECL = /^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:interface|class|enum|namespace|module)\b/u;
const PRIVATE_MEMBER = /^[ \t]*private\s+(?:static\s+)?(?:readonly\s+)?(?:get\s+|set\s+)?[^;]+;\s*$/gmu;

/** Removes `//` and `/* ... *\/` comments while keeping string literals intact. */
export function stripComments(source: string): string {
  let out = '';
  let quote: string | null = null;
  let i = 0;
  while (i < source.length) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (quote !== null) {
      out += ch;
      if (ch === '\\' && next !== undefined) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      out += ch;
      i++;
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < source.length && source[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i++;
      i += 2;
      out += ' ';
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/** Splits comment-stripped `.d.ts` source into top-level statements. */
function splitTopLevelStatements(source: string): string[] {
  const statements: string[] = [];
  let start = 0;
  let brace = 0;
  let paren = 0;
  let bracket = 0;
  let quote: string | null = null;

  const push = (end: number): void => {
    const stmt = source.slice(start, end).trim();
    if (stmt.length > 0 && stmt !== ';') statements.push(stmt);
    start = end;
  };

  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!;
    if (quote !== null) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '(') paren++;
    else if (ch === ')') paren = Math.max(0, paren - 1);
    else if (ch === '[') bracket++;
    else if (ch === ']') bracket = Math.max(0, bracket - 1);
    else if (ch === '{') brace++;
    else if (ch === '}') {
      brace = Math.max(0, brace - 1);
      if (brace === 0 && paren === 0 && bracket === 0) {
        const prefix = source.slice(start, i + 1).trimStart();
        if (BLOCK_DECL.test(prefix)) {
          let end = i + 1;
          while (end < source.length && (source[end] === ' ' || source[end] === '\t' || source[end] === ';')) end++;
          push(end);
          i = end - 1;
        }
      }
    } else if (ch === ';' && brace === 0 && paren === 0 && bracket === 0) {
      push(i + 1);
    }
  }
  push(source.length);
  return statements;
}

/** Normalizes a single `.d.ts` declaration for stable comparison. */
function normalizeDeclaration(stmt: string): string {
  return stmt.replace(PRIVATE_MEMBER, '').replace(/\s+/gu, ' ').trim();
}

/** Splits a brace-delimited `a as b, c` specifier list into `[imported, local]` pairs. */
function parseSpecifiers(body: string): [imported: string, local: string][] {
  const pairs: [string, string][] = [];
  for (const raw of body.split(',')) {
    const item = raw.trim().replace(/^type\s+/u, '');
    if (item === '') continue;
    const match = /^([A-Za-z_$][A-Za-z0-9_$]*)(?:\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*))?$/u.exec(item);
    if (match !== null) pairs.push([match[1]!, match[2] ?? match[1]!]);
  }
  return pairs;
}

/** Extracts top-level variable names from `declare const a: T, b: U;`. */
function parseVarNames(rest: string): string[] {
  const names: string[] = [];
  let brace = 0;
  let paren = 0;
  let bracket = 0;
  let angle = 0;
  let quote: string | null = null;
  let expectingName = true;

  for (let i = 0; i < rest.length; i++) {
    const ch = rest[i]!;
    if (quote !== null) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (expectingName && brace === 0 && paren === 0 && bracket === 0 && angle === 0) {
      const match = /^\s*([A-Za-z_$][A-Za-z0-9_$]*)/u.exec(rest.slice(i));
      if (match !== null) {
        names.push(match[1]!);
        i += match[0].length - 1;
        expectingName = false;
        continue;
      }
    }
    if (ch === '{') brace++;
    else if (ch === '}') brace = Math.max(0, brace - 1);
    else if (ch === '(') paren++;
    else if (ch === ')') paren = Math.max(0, paren - 1);
    else if (ch === '[') bracket++;
    else if (ch === ']') bracket = Math.max(0, bracket - 1);
    else if (ch === '<') angle++;
    else if (ch === '>' && rest[i - 1] !== '=') angle = Math.max(0, angle - 1);
    else if (ch === ',' && brace === 0 && paren === 0 && bracket === 0 && angle === 0) {
      expectingName = true;
    }
  }
  return names;
}

/** Parses one `.d.ts` file into imports, re-exports, and top-level declarations. */
export function parseDts(source: string): ParsedDts {
  const imports = new Map<string, ImportBinding>();
  const reExports = new Map<string, ReExportBinding>();
  const starReExports: string[] = [];
  const localExports = new Map<string, string>();
  const exportedNames = new Set<string>();
  const declarations = new Map<string, string[]>();

  const addDeclaration = (name: string, text: string, exported: boolean): void => {
    const list = declarations.get(name) ?? [];
    list.push(text);
    declarations.set(name, list);
    if (exported) exportedNames.add(name);
  };

  for (const stmt of splitTopLevelStatements(stripComments(source))) {
    // Imports
    const importMatch = /^import\s+(?:type\s+)?([\s\S]+?)\s+from\s+['"]([^'"]+)['"]\s*;?$/u.exec(stmt);
    if (importMatch !== null) {
      const clause = importMatch[1]!.trim();
      const spec = importMatch[2]!;
      const nsMatch = /^\*\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$/u.exec(clause);
      if (nsMatch !== null) {
        imports.set(nsMatch[1]!, { spec, imported: '*' });
        continue;
      }
      const braceStart = clause.indexOf('{');
      const braceEnd = clause.lastIndexOf('}');
      if (braceStart !== -1 && braceEnd > braceStart) {
        const before = clause.slice(0, braceStart).replace(/,\s*$/u, '').trim();
        if (before !== '') imports.set(before, { spec, imported: 'default' });
        for (const [imported, local] of parseSpecifiers(clause.slice(braceStart + 1, braceEnd))) {
          imports.set(local, { spec, imported });
        }
      } else if (/^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(clause)) {
        imports.set(clause, { spec, imported: 'default' });
      }
      continue;
    }

    // Re-exports: `export * from '...'` / `export * as Ns from '...'`
    const starMatch = /^export\s+(?:type\s+)?\*(?:\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*))?\s+from\s+['"]([^'"]+)['"]\s*;?$/u.exec(stmt);
    if (starMatch !== null) {
      const alias = starMatch[1];
      const spec = starMatch[2]!;
      if (alias !== undefined) {
        reExports.set(alias, { spec, imported: '*', exported: alias });
        exportedNames.add(alias);
      } else {
        starReExports.push(spec);
      }
      continue;
    }

    // Re-exports: `export { ... } from '...'`
    const reExportMatch = /^export\s+(?:type\s+)?\{([\s\S]*?)\}\s+from\s+['"]([^'"]+)['"]\s*;?$/u.exec(stmt);
    if (reExportMatch !== null) {
      const spec = reExportMatch[2]!;
      for (const [imported, exported] of parseSpecifiers(reExportMatch[1]!)) {
        reExports.set(exported, { spec, imported, exported });
        exportedNames.add(exported);
      }
      continue;
    }

    // Local export list: `export { A, B as C };`
    const localExportMatch = /^export\s+(?:type\s+)?\{([\s\S]*?)\}\s*;?$/u.exec(stmt);
    if (localExportMatch !== null) {
      for (const [local, exported] of parseSpecifiers(localExportMatch[1]!)) {
        localExports.set(exported, local);
        exportedNames.add(exported);
      }
      continue;
    }

    // `export default Identifier;`
    const defaultAlias = /^export\s+default\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*;?$/u.exec(stmt);
    if (defaultAlias !== null) {
      localExports.set('default', defaultAlias[1]!);
      exportedNames.add('default');
      continue;
    }

    const normalized = normalizeDeclaration(stmt);

    // Variable declarations (possibly multi-declarator)
    const varMatch = /^(export\s+)?(?:declare\s+)?(?:const|let|var)\s+([\s\S]+?);?$/u.exec(stmt);
    if (varMatch !== null) {
      const exported = varMatch[1] !== undefined;
      for (const name of parseVarNames(varMatch[2]!)) {
        addDeclaration(name, normalized, exported);
      }
      continue;
    }

    // Named declarations (type, interface, class, function, enum, namespace)
    const declMatch = /^(export\s+)?(default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:type|interface|class|function|enum|namespace)\s+([A-Za-z_$][A-Za-z0-9_$]*)/u.exec(stmt);
    if (declMatch !== null) {
      const exported = declMatch[1] !== undefined;
      const isDefault = declMatch[2] !== undefined;
      const name = declMatch[3]!;
      addDeclaration(name, normalized, exported);
      if (exported && isDefault) {
        localExports.set('default', name);
        exportedNames.add('default');
      }
      continue;
    }

    // Anonymous `export default ...`
    if (/^export\s+default\b/u.test(stmt)) {
      addDeclaration('default', normalized, true);
    }
  }

  return { imports, reExports, starReExports, localExports, exportedNames, declarations };
}

/** Resolves a `.d.ts` import/export specifier within `rootDir`, or returns undefined for external packages. */
function resolveDtsSpecifier(rootDir: string, fromFile: string, spec: string): string | undefined {
  const toRel = (abs: string): string => relative(rootDir, abs).split('\\').join('/');
  const tryCandidates = (base: string): string | undefined => {
    const stripped = base.replace(/\.(?:[cm]?[jt]s)$/u, '');
    const candidates = [`${stripped}.d.ts`, join(base, 'index.d.ts')];
    for (const candidate of candidates) {
      if (existsSync(candidate)) return toRel(candidate);
    }
    return undefined;
  };

  if (spec.startsWith('.')) {
    return tryCandidates(normalize(join(dirname(join(rootDir, fromFile)), spec)));
  }
  if (spec.startsWith('@e2e-dev/core/lib/')) {
    const rest = spec.slice('@e2e-dev/core/lib/'.length);
    return tryCandidates(join(rootDir, 'packages', 'core', 'dist', rest));
  }
  return undefined;
}

interface PublicPackageInfo {
  readonly dir: string;
  readonly name: string;
  readonly manifest: Manifest;
}

/** Every publishable top-level package under `<rootDir>/packages/`. */
function publicWorkspacePackages(rootDir: string): PublicPackageInfo[] {
  const packagesDir = join(rootDir, 'packages');
  if (!existsSync(packagesDir)) return [];
  const result: PublicPackageInfo[] = [];
  for (const dir of readdirSync(packagesDir).toSorted()) {
    const manifestPath = join(packagesDir, dir, 'package.json');
    if (!existsSync(manifestPath)) continue;
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Manifest;
    if (manifest.private === true || manifest.name === undefined) continue;
    result.push({ dir, name: manifest.name, manifest });
  }
  return result;
}

/**
 * Extracts the deterministic public `.d.ts` surface across every publishable
 * package in `rootDir`. Keys are `<relPath>::<symbol>` and values are
 * normalized declaration strings.
 */
export function extractPublicSurface(rootDir: string): Map<string, string> {
  const surface = new Map<string, string>();
  const cache = new Map<string, ParsedDts>();
  const visited = new Set<string>();
  const queue: { file: string; symbol: string }[] = [];

  const getParsed = (relFile: string): ParsedDts | undefined => {
    const existing = cache.get(relFile);
    if (existing !== undefined) return existing;
    const full = join(rootDir, relFile);
    if (!existsSync(full)) return undefined;
    const parsed = parseDts(readFileSync(full, 'utf8'));
    cache.set(relFile, parsed);
    return parsed;
  };

  const enqueue = (file: string, symbol: string): void => {
    const key = `${file}::${symbol}`;
    if (visited.has(key)) return;
    visited.add(key);
    queue.push({ file, symbol });
  };

  for (const pkg of publicWorkspacePackages(rootDir)) {
    for (const [subpath, target] of Object.entries(pkg.manifest.exports ?? {})) {
      if (subpath.includes('*')) continue;
      const types = typeof target === 'string' ? target : target.types;
      if (types === undefined) continue;
      const rel = normalize(join('packages', pkg.dir, types)).split('\\').join('/');
      if (existsSync(join(rootDir, rel))) enqueue(rel, '*');
    }
  }

  while (queue.length > 0) {
    const { file, symbol } = queue.shift()!;
    const parsed = getParsed(file);
    if (parsed === undefined) continue;

    if (symbol === '*') {
      const summary = [
        ...[...parsed.exportedNames].toSorted(),
        ...parsed.starReExports.map((spec) => `*:${spec}`).toSorted(),
      ].join(',');
      surface.set(`${file}::__exports__`, summary);
      for (const name of parsed.exportedNames) enqueue(file, name);
      for (const spec of parsed.starReExports) {
        const target = resolveDtsSpecifier(rootDir, file, spec);
        if (target !== undefined) enqueue(target, '*');
      }
      continue;
    }

    const reExport = parsed.reExports.get(symbol);
    if (reExport !== undefined) {
      surface.set(`${file}::${symbol}`, `reexport ${reExport.imported} as ${reExport.exported} from ${reExport.spec}`);
      const target = resolveDtsSpecifier(rootDir, file, reExport.spec);
      if (target !== undefined) enqueue(target, reExport.imported);
      continue;
    }

    const localAlias = parsed.localExports.get(symbol);
    if (localAlias !== undefined && localAlias !== symbol) {
      surface.set(`${file}::${symbol}`, `alias ${localAlias} as ${symbol}`);
      enqueue(file, localAlias);
      continue;
    }

    const decls = parsed.declarations.get(symbol);
    if (decls !== undefined) {
      const combined = decls.join('\n');
      surface.set(`${file}::${symbol}`, combined);
      for (const match of combined.matchAll(IDENTIFIER)) {
        const id = match[0];
        if (id === symbol) continue;
        if (parsed.declarations.has(id)) {
          enqueue(file, id);
          continue;
        }
        const imp = parsed.imports.get(id);
        if (imp !== undefined) {
          const target = resolveDtsSpecifier(rootDir, file, imp.spec);
          if (target !== undefined) enqueue(target, imp.imported);
        }
      }
      for (const match of combined.matchAll(INLINE_IMPORT)) {
        const target = resolveDtsSpecifier(rootDir, file, match[1]!);
        if (target !== undefined) enqueue(target, match[2]!);
      }
      continue;
    }

    const imp = parsed.imports.get(symbol);
    if (imp !== undefined) {
      const target = resolveDtsSpecifier(rootDir, file, imp.spec);
      if (target !== undefined) enqueue(target, imp.imported);
      continue;
    }

    for (const spec of parsed.starReExports) {
      const target = resolveDtsSpecifier(rootDir, file, spec);
      if (target !== undefined) enqueue(target, symbol);
    }
  }

  return surface;
}

/** Package directory names whose public `.d.ts` surface differs between `base` and `head`. */
export function diffPublicSurfaces(base: ReadonlyMap<string, string>, head: ReadonlyMap<string, string>): string[] {
  const changedPackages = new Set<string>();
  const record = (key: string): void => {
    const file = key.split('::')[0] ?? '';
    const parts = file.split('/');
    if (parts[0] === 'packages' && parts[1] !== undefined) changedPackages.add(parts[1]);
  };
  for (const [key, value] of base) {
    if (head.get(key) !== value) record(key);
  }
  for (const [key, value] of head) {
    if (base.get(key) !== value) record(key);
  }
  return [...changedPackages].toSorted();
}
