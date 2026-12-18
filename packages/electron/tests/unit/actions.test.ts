import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { performOnNode, type ActionContext } from '../../src/actions.ts';
import { Budget } from '../../src/budget.ts';
import { DevTools } from '../../src/devtools.ts';
import type { NodeOps } from '../../src/in-page/node-ops.ts';
import { PageTarget } from '../../src/page.ts';
import { Windows, type AppWindow } from '../../src/windows.ts';
import { answeringSession } from './helpers/session.ts';

const made: string[] = [];

afterEach(() => {
  for (const directory of made.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/** setInputFiles on a node, with no window: the paths are checked before the page is touched. */
function upload(paths: readonly string[]): Promise<void> {
  const projectRoot = mkdtempSync(path.join(tmpdir(), 'e2e-electron-actions-'));
  made.push(projectRoot);
  const budget = { operation: {}, waits: {} } as unknown as Budget;
  return performOnNode({ projectRoot } as ActionContext, {} as AppWindow, 1, { kind: 'setInputFiles', paths }, budget);
}

describe('setInputFiles', () => {
  it('refuses a path the file system cannot read as the test\'s argument, as a missing file', async () => {
    await expect(upload(['missing.txt'])).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringMatching(/no file at/) });
    // ENAMETOOLONG on macOS and Linux; Windows reads a long name as missing.
    await expect(upload(['x'.repeat(300)])).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });
});

/**
 * The page-side calls setInputFilePayloads makes on node 1, a file input
 * that takes every check, with the arguments of each `setFiles` or
 * `clearFiles` call.
 */
async function attachCalls(files: number): Promise<unknown[][]> {
  const calls: unknown[][] = [];
  const answers: Record<string, unknown> = { isFileInput: true, checkFileInput: { ok: true }, takesFiles: { ok: true } };
  const devtools = { callOn: async (_page: unknown, _id: number, op: string, ...args: unknown[]) => {
    if (op === 'setFiles' || op === 'clearFiles') calls.push([op, ...args.slice(op === 'setFiles' ? 1 : 0)]);
    return answers[op];
  } } as unknown as DevTools;
  const window = { page: { session: { send: async () => ({ nodes: [] }) } } } as unknown as AppWindow;
  const budget = new Budget({ timeoutMs: 1000, signal: new AbortController().signal } as unknown as ConstructorParameters<typeof Budget>[0], 'setInputFiles');
  const payloads = Array.from({ length: files }, (_, at) => ({ name: `f${at}.txt`, mimeType: 'text/plain', buffer: Buffer.from('x') }));
  await performOnNode({ devtools, projectRoot: '/' } as unknown as ActionContext, window, 1, { kind: 'setInputFilePayloads', files: payloads }, budget);
  return calls;
}

describe('setInputFilePayloads', () => {
  it('asks the input the test named to still be in the document when it sets or clears its files', async () => {
    expect(await attachCalls(1)).toEqual([['setFiles', true]]);
    expect(await attachCalls(0)).toEqual([['clearFiles', true]]);
  });
});

describe('fill', () => {
  it('checks and writes only the control that a label names when fill starts, not a control that the label later names', async () => {
    const calls: [number, keyof NodeOps][] = [];
    const answers: { readonly [K in keyof NodeOps]?: ReturnType<NodeOps[K]> } = { checkEditable: { ok: true }, setValue: null, selectContents: 'selected' };
    // The label text, node 1, names control 5 when the fill starts. By any later read, the label names its replacement, node 9.
    let named = 5;
    const devtools = new (class extends DevTools {
      override async followLabel(): Promise<number> {
        const answer = named;
        named = 9;

        return answer;
      }

      override async callOn<K extends keyof NodeOps>(_page: PageTarget, backendNodeId: number, name: K, ..._args: Parameters<NodeOps[K]>): Promise<ReturnType<NodeOps[K]>> {
        calls.push([backendNodeId, name]);
        const answer = answers[name];

        if (answer === undefined) {
          throw new Error(`the test has no answer for ${name}`);
        }

        return answer;
      }
    })();

    // The window's protocol session answers every command at once, with no accessibility nodes.
    const sent: string[] = [];
    const session = answeringSession((method) => {
      sent.push(method);

      return { nodes: [] };
    });
    const window = { page: new PageTarget('1', session, 'file:///1.html'), serial: 1 };
    const budget = new Budget({ timeoutMs: 1000, signal: new AbortController().signal, origin: 'test' }, 'fill');

    await performOnNode({ devtools, windows: new Windows(), projectRoot: '/', screen: undefined }, window, 1, { kind: 'fill', value: 'Ada', sensitive: false }, budget);

    expect(calls).toEqual([[5, 'checkEditable'], [5, 'setValue'], [5, 'selectContents']]);
    expect(sent).toContain('Input.insertText');
  });
});

/**
 * Checks node 1, then unchecks it, the way the engine does, on a window whose
 * box flips on each click and takes every action: the bindings added to the
 * page, the watch calls, and the tear-down evaluations sent on stop.
 */
async function checkAndUncheck(): Promise<{
  readonly added: readonly string[];
  readonly watched: readonly { readonly binding: string; readonly id: string }[];
  readonly evaluations: readonly string[];
}> {
  const added: string[] = [];
  const watched: { readonly binding: string; readonly id: string }[] = [];
  const evaluations: string[] = [];
  let checked = false;
  const session = answeringSession((method, params = {}) => {
    if (method === 'Runtime.addBinding') added.push(String(params.name ?? ''));
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } };
    if (method === 'Page.createIsolatedWorld') return { executionContextId: 42 };
    if (method === 'DOM.getContentQuads') return { quads: [[0, 0, 10, 0, 10, 10, 0, 10]] };
    if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 100, clientHeight: 100 } };
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') checked = !checked;
    if (method === 'Runtime.evaluate') {
      const expression = String(params.expression ?? '');
      evaluations.push(expression);
      return { result: { objectId: 'fn-1' } };
    }
    return { result: { value: undefined } };
  });
  const devtools = new (class extends DevTools {
    override async followLabel(_page: PageTarget, id: number): Promise<number> {
      return id;
    }

    override async callOn<K extends keyof NodeOps>(page: PageTarget, _id: number, op: K, ...args: Parameters<NodeOps[K]>): Promise<ReturnType<NodeOps[K]>> {
      if (op === 'readChecked') return checked as ReturnType<NodeOps[K]>;
      if (op === 'watchChecked') {
        await page.world();
        watched.push({ binding: String(args[0]), id: String(args[1]) });
      }
      if (op === 'checkEnabled' || op === 'hitTest') return { ok: true } as ReturnType<NodeOps[K]>;
      return undefined as ReturnType<NodeOps[K]>;
    }
  })();
  const window = { page: new PageTarget('1', session, 'file:///1.html'), serial: 1 };
  for (const kind of ['check', 'uncheck'] as const) {
    const budget = new Budget({ timeoutMs: 1000, signal: new AbortController().signal, origin: 'test' }, kind);
    await performOnNode({ devtools, windows: new Windows(), projectRoot: '/', screen: undefined }, window, 1, { kind }, budget);
  }
  // Flush the microtask queued by `unwatchChecked` after `page.currentWorld()`.
  await Promise.resolve();
  return { added, watched, evaluations };
}

describe('check and uncheck', () => {
  it('register one page binding per session and tear down each in-page watch on stop', async () => {
    const { added, watched, evaluations } = await checkAndUncheck();
    expect(watched).toHaveLength(2);
    expect(added).toHaveLength(1);
    expect(new Set([...added, ...watched.map((entry) => entry.binding)]).size).toBe(1);
    for (const { id } of watched) {
      expect(evaluations.some((expression) => expression.includes('e2e.checkedWatches') && expression.includes(JSON.stringify(id)))).toBe(true);
    }
  });
});
