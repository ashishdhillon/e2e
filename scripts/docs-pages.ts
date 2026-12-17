/**
 * The docs page walker and file helpers every `check-docs-*` script shares,
 * so the checks cannot drift apart on what a page is or how one reads.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const DOCS = fileURLToPath(new URL('../docs', import.meta.url));

/**
 * Every `.mdx` page under `dir`, nested folders included, `node_modules`
 * skipped: the file set the docs checks read. The order is the directory
 * order.
 */
export function pages(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : pages(path);
    return entry.name.endsWith('.mdx') ? [path] : [];
  });
}

/** A docs path relative to `docs/`, with `/` separators on every OS. */
export function docsPath(path: string): string {
  return relative(DOCS, path).split(sep).join('/');
}

/** A docs file's source with LF line endings, so the patterns match a CRLF checkout too. */
export function read(path: string): string {
  return readFileSync(path, 'utf8').replaceAll('\r\n', '\n');
}
