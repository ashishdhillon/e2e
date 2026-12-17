import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FinishedRun, Report, Reporter, ReportFile } from 'e2e';
import { embedPayload, type ReportMedia } from './payload.ts';
import { formatSize } from './format.ts';

export interface HtmlReporterOptions {
  /**
   * Where the page goes, from the project root. Defaults to `report.html` in
   * the run's output directory (`.e2e/report.html`), beside the `results/`
   * directory its screenshots and videos link into.
   */
  outputFile?: string;
  /**
   * What the page does with screenshots, videos, and other files:
   * - `'link'` (default): links them from the results directory, so keep the
   *   output directory together when you move or upload it.
   * - `'screenshots'`: embeds screenshot files only, skipping video, download,
   *   and log artifact files so the single file stays compact (redacted
   *   `appLog` entries in the report document remain visible).
   * - `'embed'`: copies every eligible file into the page, so the one file is
   *   the whole report. Device videos make it large: tens of megabytes per minute.
   * - `'none'`: leaves them out; the page shows text only.
   */
  media?: 'link' | 'screenshots' | 'embed' | 'none';
}

export interface HtmlReportOptions {
  /**
   * What the rendered HTML holds for screenshots, videos, and other files:
   * - `'screenshots'` (default): embeds screenshot files only, skipping video,
   *   download, and log artifact files so the single file stays compact
   *   (redacted `appLog` entries in the report document remain visible).
   * - `'embed'`: embeds every eligible file, including videos.
   * - `'none'`: leaves media out for a text-only page.
   */
  media?: 'screenshots' | 'embed' | 'none';
  /** Optional artifact name (for example on a GitHub pull request's Artifacts tab). */
  name?: string;
}

/** One self-contained HTML report rendered in memory, structurally compatible with `@e2e-dev/github`'s `GitHubArtifact`. */
export interface HtmlReportDocument {
  readonly format: 'html';
  readonly body: string;
  readonly name?: string;
}

/** Renders a finished run as a self-contained HTML document; resolves to `undefined` when the run wrote no report. */
export type HtmlReportRenderer = (run: FinishedRun, signal?: AbortSignal) => Promise<HtmlReportDocument | undefined>;

/** The built page, filled per run; `vite build` writes it beside this module. */
const TEMPLATE_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'app', 'index.html');

/**
 * The HTML reporter. Add it to `reporters` beside the built-in ids:
 *
 * ```ts
 * import { htmlReporter } from '@e2e-dev/html-reporter';
 * export default { targets, reporters: ['list', htmlReporter()] } satisfies E2EConfig;
 * ```
 *
 * Once the run is over it writes one page with the run's report-1 document
 * in it, which opens straight from disk. `media` decides whether
 * screenshots and videos are linked from the results directory (the
 * default), embedded as screenshots only, embedded in full, or left out.
 */
export function htmlReporter(options: HtmlReporterOptions = {}): Reporter {
  return {
    name: 'html',
    // A run that wrote no report writes no page, so the previous page stays
    // beside the previous report, as `junit.xml` and `summary.md` do.
    reportFiles: async (run, signal) =>
      run.reportPath === undefined ? [] : [await renderReport(run, options, await readFile(TEMPLATE_PATH, 'utf8'), signal)],
  };
}

/**
 * Renders the HTML report in memory for consumers such as `@e2e-dev/github`'s
 * pull request artifact option:
 *
 * ```ts
 * import { github } from '@e2e-dev/github';
 * import { htmlReport } from '@e2e-dev/html-reporter';
 *
 * export default {
 *   targets,
 *   reporters: ['list', github({ artifact: htmlReport() })],
 * } satisfies E2EConfig;
 * ```
 *
 * Defaults to `media: 'screenshots'` so the single HTML document carries
 * failure screenshots without inlining video, download, or log artifact files
 * (redacted `appLog` entries in the report document remain visible).
 */
export function htmlReport(options: HtmlReportOptions = {}): HtmlReportRenderer {
  const mode = options.media ?? 'screenshots';
  return async (run, signal) => {
    if (run.reportPath === undefined) return undefined;
    const template = await readFile(TEMPLATE_PATH, 'utf8');
    const body = await renderHtml(run, mode, undefined, template, signal);
    return { format: 'html', body, ...(options.name === undefined ? {} : { name: options.name }) };
  };
}

/**
 * Renders one finished run into the HTML template with the chosen media mode.
 * `outputFile` is only used when `mode === 'link'` to compute relative paths.
 */
async function renderHtml(
  run: FinishedRun,
  mode: NonNullable<HtmlReporterOptions['media']>,
  outputFile: string | undefined,
  template: string,
  signal?: AbortSignal,
): Promise<string> {
  const media = await pageMedia(mode, run, outputFile, signal);
  const resultsDir = toPosix(path.relative(run.projectRoot, run.artifactsRoot)) || '.';
  const traces = Object.fromEntries([...run.traces].map(([id, trace]) => [id, toPosix(trace)]));
  const sources = await sourceFrames(run.report, run.projectRoot, run.redact);
  return embedPayload(template, { report: run.report, media, resultsDir, traces, sources });
}

/**
 * Fills the page template with one finished run: the file the runner writes,
 * with the row naming where it went. Once `signal` aborts (the runner gave up
 * on it), it stops reading files.
 */
export async function renderReport(run: FinishedRun, options: HtmlReporterOptions, template: string, signal?: AbortSignal): Promise<ReportFile> {
  const outputFile = path.resolve(run.projectRoot, options.outputFile ?? path.join(run.outputDir, 'report.html'));
  const mode = options.media ?? 'link';
  const page = await renderHtml(run, mode, outputFile, template, signal);
  let note: string | undefined;
  if (mode === 'embed' || mode === 'screenshots') note = `(one file, ${formatSize(Buffer.byteLength(page))})`;
  if (mode === 'none') note = '(text only)';
  return { path: outputFile, content: page, label: 'HTML report', ...(note === undefined ? {} : { note }) };
}

/** What the page holds for screenshots and videos in each `media` mode. */
async function pageMedia(
  mode: NonNullable<HtmlReporterOptions['media']>,
  run: FinishedRun,
  outputFile: string | undefined,
  signal: AbortSignal | undefined,
): Promise<ReportMedia> {
  switch (mode) {
    case 'link':
      return { mode, base: toPosix(path.relative(path.dirname(outputFile ?? path.join(run.outputDir, 'report.html')), run.artifactsRoot)) };
    case 'screenshots':
      return { mode: 'embed', files: await embedArtifacts(run.report, run.artifactsRoot, signal, true) };
    case 'embed':
      return { mode, files: await embedArtifacts(run.report, run.artifactsRoot, signal, false) };
    case 'none':
      return { mode };
  }
}

/**
 * Media types an embedded file keeps. An embedded file opens as a blob URL
 * in the page's own origin, so a type a browser would run (HTML, SVG, a
 * download from the app under test) is stored as `application/octet-stream`,
 * which the browser saves instead of rendering.
 */
const INERT_TYPE = /^(?:image\/(?:png|jpeg|webp|gif)|video\/(?:mp4|webm|quicktime)|text\/plain|application\/json|application\/x-ndjson)$/u;
const INERT_IMAGE_TYPE = /^image\/(?:png|jpeg|webp|gif)$/u;

/**
 * Every eligible artifact file the report names, read into a `data:` URL keyed
 * by its report path. When `screenshotsOnly` is true, only screenshot images
 * are embedded so video, download, and log artifact files stay out. A path
 * that leaves the results directory is never read, and a file that is gone
 * (deleted by `video: 'retain-on-failure'`, say) is left out, so the page
 * shows it as missing. So is a download the runner could not scan for secrets
 * (`redaction: 'incomplete'`): the page is a file to send.
 */
async function embedArtifacts(
  report: Report,
  artifactsRoot: string,
  signal: AbortSignal | undefined,
  screenshotsOnly: boolean,
): Promise<Record<string, string>> {
  const { run } = report;
  const attempts = [...run.results.flatMap((result) => result.attempts), ...run.serialGroups.flatMap((group) => group.attempts)];
  // One entry per file: a serial group's attempt and its members name the same artifacts.
  const types = new Map(
    attempts.flatMap((attempt) =>
      attempt.artifacts.flatMap((artifact) => {
        if (artifact.path === undefined) return [];
        if (screenshotsOnly) {
          return artifact.kind === 'screenshot' && INERT_IMAGE_TYPE.test(artifact.mediaType) ? [[artifact.path, artifact.mediaType] as const] : [];
        }
        if (artifact.kind === 'download' && artifact.redaction === 'incomplete') return [];
        return [[artifact.path, artifact.mediaType] as const];
      }),
    ),
  );
  const files: Record<string, string> = {};
  for (const [artifactPath, mediaType] of types) {
    const file = path.resolve(artifactsRoot, artifactPath);
    const inside = path.relative(artifactsRoot, file);
    if (inside === '' || inside.startsWith('..') || path.isAbsolute(inside)) continue;
    signal?.throwIfAborted();
    const bytes = await readFile(file).catch((error: unknown) => {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (bytes === undefined) continue;
    const type = INERT_TYPE.test(mediaType) ? mediaType : 'application/octet-stream';
    files[artifactPath] = `data:${type};base64,${bytes.toString('base64')}`;
  }
  return files;
}

/** Lines a code frame shows before and after the line it points at. */
const FRAME_BEFORE = 2;
const FRAME_AFTER = 2;
/** A longer line is cut: a frame shows code, not a minified bundle. */
const MAX_LINE_CHARS = 400;

/**
 * The lines around every source location in the report (each step's, each
 * error's, each test's), read from the project's files and redacted, since
 * a test file can hold a secret's value. A file outside the project root, or
 * one that is gone, is left out, and so is its frame.
 */
async function sourceFrames(report: Report, projectRoot: string, redact: (text: string) => string): Promise<Record<string, Record<string, string>>> {
  const wanted = new Map<string, Set<number>>();
  collectSources(report.run, (file, line) => {
    const lines = wanted.get(file) ?? new Set<number>();
    for (let at = Math.max(1, line - FRAME_BEFORE); at <= line + FRAME_AFTER; at++) lines.add(at);
    wanted.set(file, lines);
  });
  const frames: Record<string, Record<string, string>> = {};
  for (const [file, lines] of wanted) {
    const absolute = path.resolve(projectRoot, file);
    const inside = path.relative(projectRoot, absolute);
    if (inside === '' || inside.startsWith('..') || path.isAbsolute(inside)) continue;
    const text = await readFile(absolute, 'utf8').catch(() => undefined);
    if (text === undefined) continue;
    const all = text.split(/\r?\n/u);
    frames[file] = Object.fromEntries(
      [...lines].flatMap((line) => {
        const content = all[line - 1];
        return content === undefined ? [] : [[String(line), redact(content).slice(0, MAX_LINE_CHARS)]];
      }),
    );
  }
  return frames;
}

/** Calls `found` for every `{ file, line, column }` source object anywhere under `value`. */
function collectSources(value: unknown, found: (file: string, line: number) => void): void {
  if (Array.isArray(value)) {
    for (const item of value) collectSources(item, found);
    return;
  }
  if (typeof value !== 'object' || value === null) return;
  for (const [key, child] of Object.entries(value)) {
    if (key === 'source' && typeof child === 'object' && child !== null && 'file' in child && 'line' in child && typeof child.file === 'string' && typeof child.line === 'number') {
      found(child.file, child.line);
    } else {
      collectSources(child, found);
    }
  }
}

function toPosix(relative: string): string {
  return relative.split(path.sep).join('/');
}

