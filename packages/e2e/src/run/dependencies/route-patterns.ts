/**
 * URL patterns as Next.js writes them: a route's segments (`blog`, `[slug]`,
 * `[...rest]`, `[[...rest]]`), and the path-to-regexp sources of rewrites
 * and middleware matchers (`/blog/:slug`, `/:path*`, `/((?!api/).*)`).
 */

import { isLoopbackHost } from '@e2e-dev/core/lib/internal/urls';

/** A part of a URL path known only at runtime: any number of segments, none included, of any text. */
export const ANY = Symbol('any segments');

/** The suffixes of an App Router RSC request (`/blog.rsc`, `/blog.segments/_tree.segment.rsc`) on its page path. */
export const RSC_SUFFIX = /(?:\.segments\/.+\.segment\.rsc|\.rsc)$/u;

/** A URL path segment, or `ANY`. */
export type PathPart = string | typeof ANY;

/** A compiled path-to-regexp source: its regular expression, and the name of each parameter by capture group (`p0`, `p1`, ...). */
export type CompiledSource = {
  readonly regex: RegExp;
  readonly names: readonly string[];
  /** Its segments as a route pattern, text in lower case, for `sourceMayMatch`: each parameter at least as wide as the source's. */
  readonly pattern: readonly string[];
};

/**
 * A metadata route segment (`meta:icon`), which serves `icon`, `icon.png`,
 * a generated `icon-abc123`, and the segments below one, as
 * `generateSitemaps` and `generateImageMetadata` serve (`sitemap/0.xml`).
 */
const METADATA_SEGMENT = 'meta:';

const NAMED_PARAMETER = /^:(\w+)(?:\((.+)\))?([*+?])?$/su;

const UNNAMED_PARAMETER = /^\((.+)\)([*+?])?$/su;

const SOURCE_SYNTAX = /[:()*+?]/u;

/** A parameter pattern that matches one segment of text: words joined by `|`, as `(en|fr)`. */
const ONE_SEGMENT = /^[\w|-]+$/u;

/** path-to-regexp syntax this does not compile: a group of segments (`{-page}`). */
const UNSUPPORTED_SYNTAX = /[{}]/u;

/** `pattern` for the metadata route `name`, as `routeMatches` reads it. */
export function metadataSegment(name: string): string {
  return `${METADATA_SEGMENT}${name}`;
}

/** Whether the route segment `segment` serves the path segment `part`. */
function segmentServes(segment: string, part: string): boolean {
  if (segment.startsWith(METADATA_SEGMENT)) {
    const name = segment.slice(METADATA_SEGMENT.length);
    return part === name || part.startsWith(`${name}.`) || part.startsWith(`${name}-`);
  }

  return segment.startsWith('[') || segment === part;
}

/**
 * Whether the route `pattern` can serve a path whose segments are `parts`,
 * where `ANY` stands for any number of segments of any text, none included.
 */
export function routeMatches(pattern: readonly string[], parts: readonly PathPart[]): boolean {
  // Each `ANY` may take any number of segments, so the same position is
  // reached in many ways: each is worked out once.
  const known = new Map<number, boolean>();

  const fits = (index: number, at: number): boolean => {
    const key = index * (parts.length + 1) + at;
    let result = known.get(key);

    if (result === undefined) {
      result = fitsAt(index, at);
      known.set(key, result);
    }

    return result;
  };

  const fitsAt = (index: number, at: number): boolean => {
    const segment = pattern[index];

    if (segment === undefined) {
      return parts.slice(at).every((part) => part === ANY);
    }

    if (segment.startsWith('[[...')) {
      return true;
    }

    if (segment.startsWith('[...')) {
      return at < parts.length;
    }

    const part = parts[at];

    if (part === undefined) {
      return false;
    }

    if (part === ANY) {
      return fits(index, at + 1) || fits(index + 1, at + 1) || fits(index + 1, at);
    }

    if (segment.startsWith(METADATA_SEGMENT) && index === pattern.length - 1) {
      return segmentServes(segment, part);
    }

    return segmentServes(segment, part) && fits(index + 1, at + 1);
  };

  return fits(0, 0);
}

/** Whether the parentheses in `pattern` pair up, so it is one group's content, not `x)(y` from two. */
function isBalanced(pattern: string): boolean {
  let depth = 0;

  for (const char of pattern) {
    depth += char === '(' ? 1 : char === ')' ? -1 : 0;

    if (depth < 0) {
      return false;
    }
  }

  return depth === 0;
}

/** The segments of a path-to-regexp source or destination, split at `/` outside parentheses. */
function sourceSegments(source: string): string[] {
  const segments: string[] = [];
  let depth = 0;
  let current = '';

  for (const char of source) {
    if (char === '/' && depth === 0) {
      segments.push(current);
      current = '';
      continue;
    }

    if (char === '(') {
      depth += 1;
    } else if (char === ')') {
      depth -= 1;
    }

    current += char;
  }

  return [...segments, current].filter((segment) => segment !== '');
}

/**
 * The regular expression of the path-to-regexp `source`, case-insensitive
 * as Next.js matches rewrites, or undefined for syntax this does not read:
 * a segment that mixes text and a parameter (`/:name.json`), one with
 * two groups (`/(foo)(bar)`), a group of segments (`/old{-page}`), or a
 * malformed pattern. Each segment is text, a named parameter with an
 * optional pattern and modifier (`:slug`, `:path*`, `:id(\\d+)`), or an
 * unnamed group (`(.*)`).
 */
export function compileSource(source: string): CompiledSource | undefined {
  if (!source.startsWith('/') || UNSUPPORTED_SYNTAX.test(source)) {
    return undefined;
  }

  const names: string[] = [];
  const routePattern: string[] = [];
  let body = '';

  for (const segment of sourceSegments(source)) {
    if (!SOURCE_SYNTAX.test(segment)) {
      body += `/${segment.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}`;
      routePattern.push(segment.toLowerCase());
      continue;
    }

    const named = NAMED_PARAMETER.exec(segment);
    const unnamed = named === null ? UNNAMED_PARAMETER.exec(segment) : null;

    if (named === null && unnamed === null) {
      return undefined;
    }

    const name = named?.[1] ?? String(names.filter((known) => /^\d+$/u.test(known)).length);
    const custom = named === null ? unnamed?.[1] : named[2];
    const pattern = custom === undefined ? '[^/]+?' : `(?:${custom})`;
    const modifier = named === null ? unnamed?.[2] : named[3];

    if (custom !== undefined && !isBalanced(custom)) {
      return undefined;
    }

    const group = `p${names.length}`;
    const repeats = modifier === '*' || modifier === '+';
    const capture = repeats ? `(?<${group}>${pattern}(?:/${pattern})*)` : `(?<${group}>${pattern})`;
    names.push(name);
    body += modifier === '*' || modifier === '?' ? `(?:/${capture})?` : `/${capture}`;
    routePattern.push(modifier === undefined && (custom === undefined || ONE_SEGMENT.test(custom)) ? `[${group}]` : modifier === '+' ? `[...${group}]` : `[[...${group}]]`);
  }

  try {
    return { regex: new RegExp(`^${body}/?$`, 'i'), names, pattern: routePattern };
  } catch {
    return undefined;
  }
}

/** The parameters `compiled` captures from `pathname`, by name, or undefined when it does not match. */
export function matchSource(compiled: CompiledSource, pathname: string): ReadonlyMap<string, string> | undefined {
  const groups = compiled.regex.exec(pathname)?.groups;

  if (groups === undefined) {
    return compiled.regex.test(pathname) ? new Map() : undefined;
  }

  return new Map(compiled.names.map((name, index) => [name, groups[`p${index}`] ?? '']));
}

/** Whether `compiled` may match a path whose segments are `parts`, `ANY` among them. */
export function sourceMayMatch(compiled: CompiledSource, parts: readonly PathPart[]): boolean {
  return routeMatches(
    compiled.pattern,
    parts.map((part) => (part === ANY ? part : part.toLowerCase())),
  );
}

/** Where a URL leads: a path of the same origin, or of this computer at another origin, which may be another app's. */
export type Destination<Part> = {
  readonly origin: 'same' | 'loopback';
  readonly parts: readonly Part[];
};

/** The most segments a rewrite or redirect destination may have before it counts as unknown, as a destination that repeats a source's `:path*` twice doubles a path at each step. */
const MAX_DESTINATION_SEGMENTS = 256;

/** A URL whose scheme and host end in its text, so that text after it cannot change them. */
const HOST_ENDS = /^[a-z][\w+.-]*:\/\/[^/?#\\]*[/?#\\]/iu;

/** A dot segment, which `new URL()` resolves against the segments before it, percent-encoded or not. */
const DOT_SEGMENT = /(?:^|[/\\])(?:\.|%2e){1,2}(?:[/\\?#]|$)/iu;

/**
 * The decoded segments of the path of `url`, from `text`, which ends at `?`
 * or `#`, resolved as `new URL()` resolves dot segments and backslashes. When `open`, text
 * known only at runtime follows `url`: unless `url` ends the path, that
 * text may hold any segments, `../` among them, so the path may be any,
 * which `[ANY]` stands for. So is a path whose dot segments resolve
 * against a parameter, which may stand for any number of segments.
 */
function pathParts(url: URL, text: string, open: boolean): PathPart[] {
  const ended = /[?#]/u.test(text);

  if ((open && !ended) || (DOT_SEGMENT.test(text.replace(/[?#].*$/su, '')) && text.includes(':'))) {
    return [ANY];
  }

  return url.pathname
    .split('/')
    .filter((part) => part !== '')
    .map((part) => {
      try {
        return decodeURIComponent(part);
      } catch {
        return part;
      }
    });
}

/**
 * Where `url` leads, without query and hash: `external` for a URL on
 * another host, and `unknown` for one this cannot tell, such as a relative
 * URL or a host from a parameter (`http://:host/`). With `open`, `url` is
 * only the start of the URL, and text known only at runtime follows it:
 * the start must settle the origin, as `/docs/` or `http://localhost/` do,
 * and not `/`, which `//host` may continue. Its path is known only when
 * the start ends it, as `/docs?page=` does.
 */
export function urlDestination(url: string, open = false): Destination<PathPart> | 'external' | 'unknown' {
  const second = url[1];

  if (url.startsWith('/')) {
    const parsed = second === '/' || second === '\\' || (open && second === undefined) ? null : URL.parse(url, 'http://localhost');
    return parsed === null ? 'unknown' : { origin: 'same', parts: pathParts(parsed, url, open) };
  }

  const parsed = open && !HOST_ENDS.test(url) ? null : URL.parse(url);

  if (parsed === null) {
    return 'unknown';
  }

  const loopback = (parsed.protocol === 'http:' || parsed.protocol === 'https:') && (isLoopbackHost(parsed.hostname) || parsed.hostname === '0.0.0.0');
  return loopback ? { origin: 'loopback', parts: pathParts(parsed, url.replace(/^[^:]*:\/\/[^/?#\\]*/u, ''), open) } : 'external';
}

/**
 * Where a rewrite's or redirect's `destination` leads with `parameters`,
 * as `urlDestination` reads it, `open` as there. A parameter the source
 * does not capture, such as one from a `has` condition, and a segment that
 * mixes text and a parameter are `ANY`.
 */
export function destinationParts(destination: string, parameters: ReadonlyMap<string, string>, open = false): Destination<PathPart> | 'external' | 'unknown' {
  const found = urlDestination(destination, open);

  if (typeof found === 'string') {
    return found;
  }

  const parts = found.parts.flatMap((segment): PathPart[] => {
    if (segment === ANY) {
      return [ANY];
    }

    const named = NAMED_PARAMETER.exec(segment);

    if (named !== null) {
      const value = parameters.get(named[1] ?? '');
      return value === undefined ? [ANY] : value.split('/').filter((part) => part !== '');
    }

    return segment.includes(':') ? [ANY] : [segment];
  });

  return parts.length > MAX_DESTINATION_SEGMENTS ? 'unknown' : { origin: found.origin, parts };
}
