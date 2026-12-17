/**
 * Pages whose edits a later run can fold into a checkpoint's digests
 * without the analysis. A page is a script only the routes of an app reach,
 * a stylesheet, or JSON data read only for its hash (`index.ts`),
 * which a digest holds by one hash alone, apart from the rest of the
 * digest, the recipe's base: its normalized hash when the closures read it
 * whole, else the hash of the statements each set of exports they read of
 * it needs. Its structure is what the module graph reads of it: what it
 * imports and requests, its exports, what every export reads of each
 * module it imports, and what each set of exports a recipe reads does. A
 * JSON file imports nothing, so its structure is the same for any content.
 * An edit that leaves the structure as it was leaves every other file
 * reached, and for the same exports, so the base still holds, and the
 * page's new hash gives the digest the analysis would.
 *
 * Each recipe reads a page in its own variant, so a lookup's digest does
 * not depend on which other lookups the analysis worked out before it.
 *
 * A script only the routes reach that no lookup served is in no recipe's
 * base, so an edit of it that keeps its structure changes no digest. Its
 * structure is worked out only once it is edited, from what Git held of
 * it at the checkpoint's commit, and kept for the next edit.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { compareCodePoints } from '@e2e-dev/core/lib/internal/globs';
import { sha256Hex } from '@e2e-dev/core/lib/internal/ids';
import { oxcParser } from '../../config/typescript.ts';
import { gitOutput } from '../../internal/git.ts';
import { type Demand, type ModuleExports, needed, readExports } from './exports.ts';
import type { ScriptImports } from './graph.ts';
import type { DependencyRecipe } from './index.ts';
import { type Checkpoint, contentOf, type EditedPath } from './snapshot.ts';

/** A script's structure, with its export names, sorted, which a variant's demands index. */
type Structure = {
  readonly structure: string;
  readonly hash: string;
  readonly exports: readonly string[];
};

type Page = Checkpoint['pages'][string];

type PageVariant = Page['variants'][number];

/** The structure of every variant of a JSON page, which the module graph reads nothing of. */
export const JSON_STRUCTURE = sha256Hex('json');

/** Past this many export indices across a variant's demands, it is no page, so a checkpoint stays small. */
const MAX_DEMAND_INDICES = 256;

/** Past this many edited scripts no lookup served, reading what each held from Git costs more than the analysis. */
const MAX_UNVISITED_EDITS = 64;

/** Past this a script's content at the checkpoint's commit is not read, and the edit is not folded. */
const MAX_BLOB_BYTES = 4 * 1024 * 1024;

const GIT_TIMEOUT_MS = 30_000;

/** A record of `git ls-tree -l -z`: a regular file's mode, blob id, size, and path. */
const TREE_ENTRY = /^(100644|100755) blob ([a-f0-9]{40}|[a-f0-9]{64}) +(\d+)\t(.+)$/su;

/** `imports` as JSON keeps it: each specifier with the exports read of it, sorted. */
function importsValue(imports: ReadonlyMap<string, Demand>): [string, 'all' | string[]][] {
  return [...imports]
    .map(([specifier, demand]): [string, 'all' | string[]] => [specifier, demand === 'all' ? 'all' : [...demand].toSorted(compareCodePoints)])
    .toSorted(([a], [b]) => compareCodePoints(a, b));
}

/**
 * The structure of a script as the module graph reads it whole, or
 * undefined for one whose exports it cannot read, or that loads a module
 * it names only at runtime or does not parse.
 */
export function pageStructure({ specifiers, unknown, requests, module }: ScriptImports & { readonly module: ModuleExports | undefined }): Structure | undefined {
  if (unknown || module === undefined) {
    return undefined;
  }

  const exports = [...module.exports.keys()].toSorted(compareCodePoints);

  const all = needed(module, 'all');
  const structure = sha256Hex(
    JSON.stringify([
      [...new Set(specifiers)].toSorted(compareCodePoints),
      requests.fetches.toSorted(compareCodePoints),
      requests.redirects.toSorted(compareCodePoints),
      module.stars,
      exports,
      importsValue(all.imports),
    ]),
  );

  return { structure, exports, hash: all.hash };
}

/**
 * The hash a closure merged from several gives a file each of them reaches
 * for some of its exports, from the hash each gives it, as `merge` joins them.
 */
function demandsHash(hashes: readonly string[]): string {
  const [first = '', ...others] = [...new Set(hashes)].toSorted();
  return others.length === 0 ? first : sha256Hex([first, ...others].join('\n'));
}

/**
 * `demands` as a variant keeps them: each as the sorted indices of its
 * names in `exports`, once each, sorted. Undefined when one reads every
 * export or a name no export holds, or when they hold too many indices.
 */
export function demandIndices(exports: readonly string[], demands: readonly Demand[]): number[][] | undefined {
  const positions = new Map(exports.map((name, index) => [name, index]));
  const keys = new Map<string, number[]>();
  let count = 0;

  for (const demand of demands) {
    if (demand === 'all') {
      return undefined;
    }

    const indices = [...demand].flatMap((name) => positions.get(name) ?? []).toSorted((a, b) => a - b);
    count += indices.length;

    if (indices.length !== demand.size || count > MAX_DEMAND_INDICES) {
      return undefined;
    }

    keys.set(indices.join(','), indices);
  }

  return [...keys].toSorted(([a], [b]) => compareCodePoints(a, b)).map(([, indices]) => indices);
}

/**
 * The structure and hash of a variant that reads each of `demands`, as
 * indices into the exports of `structure`, of `module`: the hash `merge`
 * gives the closures that read them. Undefined for an index of no export.
 */
export function demandsRead(module: ModuleExports, structure: Structure, demands: readonly (readonly number[])[]): { readonly structure: string; readonly hash: string } | undefined {
  const needs: ReturnType<typeof needed>[] = [];

  for (const indices of demands) {
    const names = indices.flatMap((index) => structure.exports[index] ?? []);

    if (names.length !== indices.length) {
      return undefined;
    }

    needs.push(needed(module, new Set(names)));
  }

  return needs.length === 0 ? undefined : { structure: sha256Hex(JSON.stringify([structure.structure, needs.map(({ imports }) => importsValue(imports))])), hash: demandsHash(needs.map(({ hash }) => hash)) };
}

/** The structure of a page read in variants of `structures`, in the order it keeps them. */
function pageOfVariants(structures: readonly string[]): string {
  return sha256Hex(JSON.stringify(structures));
}

/**
 * The pages and recipes a checkpoint keeps of `recipes`, by lookup, with
 * each page by `token` of its file: each variant of a page once, sorted, so
 * neither depends on the order of `recipes`.
 */
export function checkpointRecipes(recipes: Iterable<readonly [string, DependencyRecipe]>, token: (file: string) => string): { readonly recipes: Checkpoint['recipes']; readonly pages: Checkpoint['pages'] } {
  const entries = [...recipes];
  const found = new Map<string, Map<string, { readonly structure: string; readonly variant: PageVariant }>>();

  for (const [, recipe] of entries) {
    for (const { file, structure, hash, whole, demands } of recipe.pages) {
      const variants = found.get(token(file)) ?? new Map();
      variants.set(JSON.stringify([structure, hash, whole, demands]), { structure, variant: { hash, whole, demands } });
      found.set(token(file), variants);
    }
  }

  const pages: Record<string, Page> = {};
  const indices = new Map<string, number>();

  for (const [pageToken, variants] of found) {
    const sorted = [...variants].toSorted(([a], [b]) => compareCodePoints(a, b));
    sorted.forEach(([key], index) => indices.set(`${pageToken}\0${key}`, index));
    pages[pageToken] = { structure: pageOfVariants(sorted.map(([, { structure }]) => structure)), variants: sorted.map(([, { variant }]) => variant) };
  }

  const kept: Record<string, Checkpoint['recipes'][string]> = {};

  for (const [lookup, recipe] of entries) {
    kept[lookup] = {
      base: recipe.base,
      pages: recipe.pages.map(({ file }) => token(file)),
      variants: recipe.pages.map(({ file, structure, hash, whole, demands }) => indices.get(`${token(file)}\0${JSON.stringify([structure, hash, whole, demands])}`) ?? -1),
      exceptions: recipe.exceptions.map(token),
    };
  }

  return { recipes: kept, pages };
}

/** The script `file` with `content` as the analysis reads it, with its structure; undefined when it reads no structure of it. */
async function scriptOf(file: string, content: Buffer): Promise<{ readonly module: ModuleExports; readonly structure: Structure } | undefined> {
  const [{ decode, scriptImports }, { NEXTJS_REQUEST_EXPORTS }] = await Promise.all([import('./graph.ts'), import('./nextjs.ts')]);
  const source = decode(content);

  if (source === undefined) {
    return undefined;
  }

  const imports = scriptImports(file, source, NEXTJS_REQUEST_EXPORTS, oxcParser().rawTransferSupported());
  const module = imports.unknown ? undefined : readExports(imports.program, imports.comments);
  const structure = pageStructure({ ...imports, module });

  return module === undefined || structure === undefined ? undefined : { module, structure };
}

/**
 * The content of each of `files`, top-relative, at `commit`, as Git holds
 * it, read with two Git calls, each checked against its blob id: none for
 * a file that is no regular file there, or is too large.
 */
async function committedContents(top: string, commit: string, files: readonly string[]): Promise<Map<string, Buffer>> {
  const signal = AbortSignal.timeout(GIT_TIMEOUT_MS);
  const tree = await gitOutput(top, ['--literal-pathspecs', 'ls-tree', '-l', '-z', '--full-tree', commit, '--', ...files], signal);
  const blobs = new Map<string, string>();

  for (const record of tree.split('\0')) {
    const [, , id = '', size = '', file = ''] = TREE_ENTRY.exec(record) ?? [];

    if (id !== '' && Number(size) <= MAX_BLOB_BYTES && files.includes(file)) {
      blobs.set(file, id);
    }
  }

  const ids = [...new Set(blobs.values())];

  const output = ids.length === 0
    ? Buffer.alloc(0)
    : await new Promise<Buffer>((resolve, reject) => {
        const child = execFile('git', ['--literal-pathspecs', 'cat-file', '--batch'], { cwd: top, signal, encoding: 'buffer', maxBuffer: ids.length * (MAX_BLOB_BYTES + 128), windowsHide: true }, (error, stdout) => {
          if (error === null) {
            resolve(stdout);
          } else {
            reject(error);
          }
        });

        child.stdin?.on('error', reject);
        child.stdin?.end(ids.map((id) => `${id}\n`).join(''));
      });

  const byId = new Map<string, Buffer>();

  for (let at = 0; at < output.length; ) {
    const end = output.indexOf(10, at);
    const [id = '', type, size = ''] = output.subarray(at, end).toString('utf8').split(' ');
    const content = output.subarray(end + 1, end + 1 + Number(size));
    at = end + 1 + Number(size) + 1;

    if (end === -1 || type !== 'blob' || content.length !== Number(size) || createHash(id.length === 40 ? 'sha1' : 'sha256').update(`blob ${content.length}\0`).update(content).digest('hex') !== id) {
      return new Map();
    }

    byId.set(id, content);
  }

  const contents = new Map<string, Buffer>();

  for (const [file, id] of blobs) {
    const content = byId.get(id);

    if (content !== undefined) {
      contents.set(file, content);
    }
  }

  return contents;
}

/**
 * The variants of `page` with the hashes the page `file` with `content`
 * gives them, read as the analysis reads it, when it keeps the structure
 * of `page`, else undefined.
 */
async function editedVariants(file: string, content: Buffer, page: Page): Promise<PageVariant[] | undefined> {
  if (path.extname(file) === '.json') {
    const hash = sha256Hex(content);
    return page.variants.every(({ whole }) => whole) && page.structure === pageOfVariants(page.variants.map(() => JSON_STRUCTURE)) ? page.variants.map((variant) => ({ ...variant, hash })) : undefined;
  }

  if (path.extname(file) === '.css') {
    const { decode, styleReferences, stylesheetHash } = await import('./graph.ts');
    const source = decode(content);

    if (source === undefined || page.variants.length !== 1 || page.structure !== pageOfVariants([sha256Hex(JSON.stringify(styleReferences(source)))])) {
      return undefined;
    }

    const hash = stylesheetHash(source);
    return hash === undefined ? undefined : page.variants.map((variant) => ({ ...variant, hash }));
  }

  const { module, structure } = (await scriptOf(file, content)) ?? {};

  if (module === undefined || structure === undefined) {
    return undefined;
  }

  const hash = structure.hash;
  const variants: PageVariant[] = [];
  const structures: string[] = [];

  for (const variant of page.variants) {
    // A whole variant with demands is read whole by one closure and for
    // those exports by others: its hash is its content, and its structure
    // covers what those exports read.
    const read = variant.whole && variant.demands.length === 0 ? { structure: structure.structure, hash } : demandsRead(module, structure, variant.demands);

    if (read === undefined) {
      return undefined;
    }

    variants.push({ ...variant, hash: variant.whole ? hash : read.hash });
    structures.push(read.structure);
  }

  return pageOfVariants(structures) === page.structure ? variants : undefined;
}

/**
 * The fingerprint of a lookup with a recipe: its base, with the hash of
 * each of its pages, in the recipe's order.
 */
export function recipeDigest(base: string, hashes: readonly string[]): string {
  return sha256Hex([`base\0${base}`, ...hashes.map((hash, index) => `page\0${index}\0${hash}`)].join('\n'));
}

/**
 * `checkpoint` with the digests its recipes give once each file of
 * `edited`, by its token, holds the content Git gives it now under `top`:
 * undefined when one is neither a page of the checkpoint nor an unvisited
 * script, no regular file of that content, or its structure changed. The
 * structure of an unvisited script is compared with what it held at the
 * checkpoint's commit, read from Git, unless an earlier edit kept it, and
 * one that differed from the commit at the checkpoint is not folded. A
 * lookup without a recipe, or whose base holds an edited page as an
 * exception, may hold that page's earlier hash, so its digest is left out.
 */
export async function editedCheckpoint(top: string, checkpoint: Checkpoint, edited: ReadonlyMap<string, EditedPath>): Promise<Checkpoint | undefined> {
  const pages = { ...checkpoint.pages };
  const unvisited = { ...checkpoint.unvisited };
  const committed = new Map<string, readonly [string, string]>();

  for (const [token, edit] of edited) {
    const known = pages[token];
    const kept = unvisited[token];
    const content = known === undefined && kept === undefined ? undefined : contentOf(top, edit);

    if (content === undefined) {
      return undefined;
    }

    if (known !== undefined) {
      const variants = await editedVariants(path.join(top, edit.file), content, known);

      if (variants === undefined) {
        return undefined;
      }

      pages[token] = { ...known, variants };
      continue;
    }

    const structure = (await scriptOf(path.join(top, edit.file), content))?.structure.structure;

    if (structure === undefined || (kept !== '' && kept !== structure) || (kept === '' && Object.hasOwn(checkpoint.dirty, token))) {
      return undefined;
    }

    if (kept === '') {
      committed.set(token, [edit.file, structure]);
    }
  }

  if (committed.size > MAX_UNVISITED_EDITS) {
    return undefined;
  }

  try {
    const contents = committed.size === 0 ? new Map<string, Buffer>() : await committedContents(top, checkpoint.head, [...committed.values()].map(([file]) => file));

    for (const [token, [file, structure]] of committed) {
      const content = contents.get(file);

      if (content === undefined || (await scriptOf(path.join(top, file), content))?.structure.structure !== structure) {
        return undefined;
      }

      unvisited[token] = structure;
    }
  } catch {
    return undefined;
  }

  const digests: Record<string, string> = {};

  for (const [lookup, recipe] of Object.entries(checkpoint.recipes)) {
    const hashes = recipe.pages.map((token, index) => pages[token]?.variants[recipe.variants[index] ?? -1]?.hash);

    if (hashes.every((hash) => hash !== undefined) && recipe.variants.length === recipe.pages.length && !recipe.exceptions.some((token) => edited.has(token))) {
      digests[lookup] = recipeDigest(recipe.base, hashes);
    }
  }

  return { ...checkpoint, digests, pages, unvisited };
}
