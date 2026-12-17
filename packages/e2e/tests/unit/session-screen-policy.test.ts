/**
 * The session catalog under a handle's screen policy: `screenshot` with a
 * path saves no file for a handle that refuses automated pixels, and
 * `locate` returns no live nodes from a screen withheld from a model, while
 * both work for a handle that allows them.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { loadAiSdk } from '@e2e-dev/core/lib/agent/ai-sdk';
import type { ExecutorObservation } from '@e2e-dev/core/lib/agent/executor';
import { ScreenPresenter } from '@e2e-dev/core/lib/agent/screen-update';
import { ConfigurationError } from '@e2e-dev/core/lib/internal/errors';
import { createSessionCatalog } from '../../src/session-tools/catalog.ts';
import { captureFailureEvidence } from '../../src/run/failure-evidence.ts';
import { invokeTool } from '../../src/session-tools/tools.ts';
import { fakeExecutorContext } from '../helpers/fake-executor-context.ts';

const extra = { signal: new AbortController().signal };

const SCREEN: ExecutorObservation = { revision: 'r1', text: '#n1 button "Submit"', truncated: false, viewport: { width: 1280, height: 720 } };
const NODE = { ref: { id: 'n1', revision: 'r1' }, role: 'button', name: 'Submit', states: { hidden: false } };

beforeAll(async () => {
  await loadAiSdk();
});

/** A catalog over a session whose screenshots and observations are the test's to decide. */
function catalog(options: { readonly allowPixels: boolean; readonly withheld?: string }) {
  const { context } = fakeExecutorContext();
  const observe = vi.fn(async (): Promise<ExecutorObservation> => {
    if (options.withheld !== undefined) throw new ConfigurationError('POLICY_DENIED', options.withheld);
    return SCREEN;
  });
  const screenshot = vi.fn(async () => 'shot.png');
  const readAllNow = vi.fn(async () => [NODE]);
  const projectRoot = mkdtempSync(path.join(tmpdir(), 'e2e-screen-policy-'));
  const { tools } = createSessionCatalog({
    context: { ...context, observe },
    screen: new ScreenPresenter(),
    locator: { readAllNow, operation: () => ({ signal: extra.signal, timeoutMs: 1_000, origin: 'test' }) } as never,
    session: { artifacts: { screenshot }, allowPixels: options.allowPixels },
    tools: {},
    redaction: { redact: (text) => text, redactCut: (text) => text },
    projectRoot,
    attemptDir: path.join(projectRoot, '.e2e', 'results', 'attempt'),
    recorder: undefined,
    warn: () => undefined,
  });
  return { tools, screenshot, readAllNow, cleanup: () => rmSync(projectRoot, { recursive: true, force: true }) };
}

describe('screenshot with a path', () => {
  it('is refused, and nothing captured, when the handle refuses automated pixels', async () => {
    const { tools, screenshot, cleanup } = catalog({ allowPixels: false });
    try {
      const result = await invokeTool('screenshot', tools['screenshot']!, { path: 'shots/home.png' }, extra).catch((cause: unknown) => cause);
      expect(JSON.stringify(result)).toContain('POLICY_DENIED');
      expect(screenshot).not.toHaveBeenCalled();
    } finally {
      cleanup();
    }
  });

  it('reaches the engine when the handle allows pixels', async () => {
    const { tools, screenshot, cleanup } = catalog({ allowPixels: true });
    try {
      await invokeTool('screenshot', tools['screenshot']!, { path: 'shots/home.png' }, extra).catch(() => undefined);
      expect(screenshot).toHaveBeenCalledOnce();
    } finally {
      cleanup();
    }
  });
});

describe('locate', () => {
  it('is refused on a withheld screen without reading live nodes', async () => {
    const { tools, readAllNow, cleanup } = catalog({ allowPixels: true, withheld: 'the app hides this screen' });
    try {
      await expect(invokeTool('locate', tools['locate']!, { role: 'button', name: 'Submit' }, extra)).rejects.toMatchObject({
        code: 'POLICY_DENIED',
        message: expect.stringContaining('the app hides this screen'),
      });
      expect(readAllNow).not.toHaveBeenCalled();
    } finally {
      cleanup();
    }
  });

  it('returns the matching nodes on a screen the model may read', async () => {
    const { tools, readAllNow, cleanup } = catalog({ allowPixels: true });
    try {
      const result = await invokeTool('locate', tools['locate']!, { role: 'button', name: 'Submit' }, extra);
      expect(JSON.stringify(result)).toContain('Submit');
      expect(readAllNow).toHaveBeenCalledOnce();
    } finally {
      cleanup();
    }
  });

  it('refuses locate when the screen becomes withheld while reading live nodes', async () => {
    const { context } = fakeExecutorContext();
    let calls = 0;
    const observe = vi.fn(async (): Promise<ExecutorObservation> => {
      calls += 1;
      if (calls > 1) throw new ConfigurationError('POLICY_DENIED', 'navigated outside the app');
      return SCREEN;
    });
    const projectRoot = mkdtempSync(path.join(tmpdir(), 'e2e-screen-policy-'));
    try {
      const { tools } = createSessionCatalog({
        context: { ...context, observe },
        screen: new ScreenPresenter(),
        locator: { readAllNow: vi.fn(async () => [NODE]), operation: () => ({ signal: extra.signal, timeoutMs: 1_000, origin: 'test' }) } as never,
        session: { artifacts: { screenshot: vi.fn(async () => 'shot.png') }, allowPixels: true },
        tools: {},
        redaction: { redact: (text) => text, redactCut: (text) => text },
        projectRoot,
        attemptDir: path.join(projectRoot, '.e2e', 'results', 'attempt'),
        recorder: undefined,
        warn: () => undefined,
      });
      await expect(invokeTool('locate', tools['locate']!, { role: 'button', name: 'Submit' }, extra)).rejects.toMatchObject({
        code: 'POLICY_DENIED',
        message: expect.stringContaining('navigated outside the app'),
      });
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });
});

describe('captureFailureEvidence on withheld screen', () => {
  it('takes no screenshot when observe throws POLICY_DENIED (e.g. withheld treeUnavailable snapshot)', async () => {
    const screenshot = vi.fn(async () => 'failure.png');
    const dir = mkdtempSync(path.join(tmpdir(), 'e2e-fail-ev-'));
    try {
      const evidence = await captureFailureEvidence({
        session: {
          baseUrl: undefined,
          allowPixels: true,
          hasObserve: true,
          verbs: new Set(['observe']),
          observe: async () => {
            throw new ConfigurationError('POLICY_DENIED', 'outside the app');
          },
          artifacts: { screenshot },
        } as never,
        error: new ConfigurationError('ASSERTION_FAILED', 'failed'),
        ownStep: true,
        ledger: { redact: (text: string) => text, redactCut: (text: string) => text } as never,
        config: { limits: { maxObservationBytes: 10_000 } } as never,
        artifacts: { dir, register: (kind: string) => kind, link: (kind: string) => kind },
        operation: (signal, timeoutMs) => ({ signal, timeoutMs, origin: 'test' }),
        interrupt: new AbortController().signal,
      });
      expect(evidence).toBeUndefined();
      expect(screenshot).not.toHaveBeenCalled();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('takes no screenshot when an observable handle fails observe with a non-policy error', async () => {
    const screenshot = vi.fn(async () => 'failure.png');
    const dir = mkdtempSync(path.join(tmpdir(), 'e2e-fail-ev-'));
    try {
      const evidence = await captureFailureEvidence({
        session: {
          baseUrl: undefined,
          allowPixels: true,
          hasObserve: true,
          verbs: new Set(['observe']),
          observe: async () => {
            throw new Error('page crashed');
          },
          artifacts: { screenshot },
        } as never,
        error: new ConfigurationError('ASSERTION_FAILED', 'failed'),
        ownStep: true,
        ledger: { redact: (text: string) => text, redactCut: (text: string) => text } as never,
        config: { limits: { maxObservationBytes: 10_000 } } as never,
        artifacts: { dir, register: (kind: string) => kind, link: (kind: string) => kind },
        operation: (signal, timeoutMs) => ({ signal, timeoutMs, origin: 'test' }),
        interrupt: new AbortController().signal,
      });
      expect(evidence).toBeUndefined();
      expect(screenshot).not.toHaveBeenCalled();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('still takes a failure screenshot on a handle without observe capability', async () => {
    const screenshot = vi.fn(async () => 'screenshots/001-failure.png');
    const dir = mkdtempSync(path.join(tmpdir(), 'e2e-fail-ev-'));
    try {
      const evidence = await captureFailureEvidence({
        session: {
          baseUrl: undefined,
          allowPixels: true,
          observe: async () => {
            throw new ConfigurationError('UNSUPPORTED_CAPABILITY', 'target has no engine capability for observation');
          },
          artifacts: { screenshot },
        } as never,
        error: new ConfigurationError('ASSERTION_FAILED', 'failed'),
        ownStep: true,
        ledger: { redact: (text: string) => text, redactCut: (text: string) => text } as never,
        config: { limits: { maxObservationBytes: 10_000 } } as never,
        artifacts: { dir, register: (_kind: string, rel: string) => rel, link: (kind: string) => kind },
        operation: (signal, timeoutMs) => ({ signal, timeoutMs, origin: 'test' }),
        interrupt: new AbortController().signal,
      });
      expect(screenshot).toHaveBeenCalledOnce();
      expect(evidence).toEqual({ screenshot: 'screenshots/001-failure.png' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
