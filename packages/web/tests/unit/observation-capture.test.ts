import { EventEmitter } from 'node:events';
import type { Browser, Page } from 'playwright-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EngineCall } from '@e2e-dev/core/engine';
import type { RawObservedNode } from '@e2e-dev/dom';
import { BrowserConnection } from '../../src/browser-connection.ts';
import { captureObservation } from '../../src/observation-capture.ts';
import { RefRegistry } from '../../src/refs.ts';
import { call, openHandle, startWorker, type AnyWorker, playwrightOf } from '../helpers/harness.ts';

type ReadStage = 'evaluation' | 'metadata' | 'elements' | 'element' | 'frame';
const workers = new Set<AnyWorker>();

/** One externally completed protocol reply. */
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

/** A document with real capture shapes and one optional stalled protocol boundary. */
function document(stalled?: ReadStage) {
  const gate = deferred();
  const checkpoint = async (stage: ReadStage) => { if (stalled === stage) await gate.promise; };
  const raw: RawObservedNode = {
    role: 'button', name: 'Button', labels: null, text: null, value: null, selection: null,
    inputPurpose: 'none', attributes: {}, testId: 'button', parent: -1, level: null,
    states: { checked: null, disabled: false, selected: null, expanded: null, pressed: null, focused: false, hidden: false, secure: false, readonly: null, empty: null },
    rect: { x: 0, y: 0, width: 100, height: 80 },
    origin: null,
  };
  const element = {
    dispose: vi.fn(async () => undefined),
    asElement: () => element,
    contentFrame: vi.fn(async () => { await checkpoint('frame'); return null; }),
  };
  const elements = {
    dispose: vi.fn(async () => undefined),
    evaluateHandle: vi.fn(async () => {
      await checkpoint('element');
      return element;
    }),
  };
  const captured = {
    dispose: vi.fn(async () => undefined),
    // Runs the engine's page function on the read's result, as the page would.
    evaluate: vi.fn(async (read: (observation: unknown) => unknown) => {
      await checkpoint('metadata');
      return read({ nodes: [{ ...raw, ...(stalled === 'frame' || stalled === 'element' ? { frameSelector: '#child', frameInset: { x: 0, y: 0, width: 100, height: 80 } } : {}) }], ids: ['n1'], truncated: false, href: 'https://app.test' });
    }),
    getProperty: vi.fn(async () => { await checkpoint('elements'); return elements; }),
  };
  const evaluateHandle = vi.fn(async () => { await checkpoint('evaluation'); return captured; });
  const reader = { evaluateHandle, dispose: vi.fn(async () => undefined) };
  return { gate, captured, elements, element, evaluateHandle, reader };
}

/** Opens an actual handle through a scripted browser, retaining its real ref ownership. */
async function setup(stalled?: ReadStage) {
  const doc = document(stalled);
  const screenshot = vi.fn(async () => Buffer.from([1, 2, 3]));
  const count = vi.fn(async () => 0);
  const frame = {
    url: () => 'https://app.test',
    parentFrame: () => null,
    isDetached: () => false,
    locator: () => ({ count }),
    evaluateHandle: () => ({ evaluate: async () => undefined, dispose: async () => undefined }),
  };
  const makePage = () => Object.assign(new EventEmitter(), {
    isClosed: vi.fn(() => false),
    waitForLoadState: async () => undefined,
    viewportSize: () => ({ width: 100, height: 80 }),
    url: () => 'https://app.test',
    mainFrame: () => frame,
    frames: () => [frame],
    evaluateHandle: vi.fn(async () => doc.reader),
    screenshot,
  });
  const page = makePage();
  const context = {
    newPage: vi.fn(async (): Promise<Page> => page as unknown as Page),
    addInitScript: async () => undefined,
    pages: () => [],
    setDefaultTimeout: () => undefined,
    on: () => undefined,
    close: async () => undefined,
  };
  const connected = vi.fn(() => true);
  const browser = {
    isConnected: connected,
    newContext: async () => context,
  } as unknown as Browser;
  vi.spyOn(BrowserConnection.prototype, 'acquire').mockResolvedValue(browser);
  const controller = new AbortController();
  const operation: EngineCall = call({ signal: controller.signal, timeoutMs: 80, origin: 'agent' });
  const { worker } = await startWorker({ browser: 'firefox' });
  workers.add(worker);
  const { handle: surface } = await openHandle(worker);
  await playwrightOf(surface).ensurePage();
  return { ...doc, surface, page, makePage, context, connected, screenshot, count, operation, controller };
}

beforeEach(() => vi.useFakeTimers());
afterEach(async () => {
  await Promise.all([...workers].map((worker) => worker.dispose({ signal: new AbortController().signal })));
  workers.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('whole observation capture ownership', () => {
  it('disposes a reader compiled after timeout and lets the next capture compile its own', async () => {
    const fixture = await setup();
    const late = document().reader;
    const gate = deferred();
    fixture.page.evaluateHandle.mockImplementationOnce(async () => { await gate.promise; return late; });
    const first = fixture.surface.observe({ pixelFallback: true }, fixture.operation);
    await vi.advanceTimersByTimeAsync(80);
    expect((await first).treeUnavailable).toBe(true);
    await expect(fixture.surface.observe({}, fixture.operation)).resolves.toMatchObject({ location: 'https://app.test' });
    gate.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(late.evaluateHandle).not.toHaveBeenCalled();
    expect(late.dispose).toHaveBeenCalledOnce();
    expect(fixture.reader.dispose).not.toHaveBeenCalled();
  });

  it('replaces a dead reader within the same observation', async () => {
    const fixture = await setup();
    const replacement = document().reader;
    await fixture.surface.observe({}, fixture.operation);
    fixture.evaluateHandle.mockRejectedValueOnce(new Error('Execution context was destroyed, most likely because of a navigation.'));
    fixture.page.evaluateHandle.mockResolvedValueOnce(replacement);
    await expect(fixture.surface.observe({}, fixture.operation)).resolves.toMatchObject({ location: 'https://app.test' });
    expect(fixture.reader.dispose).toHaveBeenCalledOnce();
    expect(fixture.page.evaluateHandle).toHaveBeenCalledTimes(2);
    expect(replacement.evaluateHandle).toHaveBeenCalledOnce();
  });

  it('leaves a second lost context to the observation retry', async () => {
    const fixture = await setup();
    const loss = new Error('Execution context was destroyed, most likely because of a navigation.');
    const replacement = document().reader;
    await fixture.surface.observe({}, fixture.operation);
    fixture.evaluateHandle.mockRejectedValueOnce(loss);
    replacement.evaluateHandle.mockRejectedValueOnce(loss);
    fixture.page.evaluateHandle.mockResolvedValueOnce(replacement);
    await expect(fixture.surface.observe({}, fixture.operation)).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });
    expect(fixture.page.evaluateHandle).toHaveBeenCalledTimes(2);
    expect(replacement.dispose).toHaveBeenCalledOnce();
  });

  it.each(['crash', 'browser disconnect', 'tab close'] as const)('preserves the error classification on %s during a cached read', async (event) => {
    const fixture = await setup();
    await fixture.surface.observe({}, fixture.operation);
    fixture.evaluateHandle.mockImplementationOnce(async () => {
      if (event !== 'crash') fixture.page.isClosed.mockReturnValue(true);
      if (event === 'browser disconnect') fixture.connected.mockReturnValue(false);
      fixture.page.emit(event === 'crash' ? 'crash' : 'close');
      expect(fixture.reader.dispose).toHaveBeenCalledOnce();
      throw new Error('JSHandle is disposed!');
    });
    const retryable = event === 'tab close';
    await expect(fixture.surface.observe({}, fixture.operation)).rejects.toMatchObject({
      code: retryable ? 'NODE_STALE' : 'ENGINE_FAILURE', retryable,
    });
    expect(fixture.page.evaluateHandle).toHaveBeenCalledOnce();
  });

  it('keeps the first cached reader when another compile finishes later', async () => {
    const fixture = await setup();
    const late = document().reader;
    const gate = deferred();
    fixture.page.evaluateHandle.mockImplementationOnce(async () => { await gate.promise; return late; });
    const capture = async () => {
      const result = await captureObservation(fixture.page as unknown as Page, new RefRegistry(), {
        testIdAttribute: 'data-testid', base64Transfer: true, site: undefined,
      }, fixture.operation, undefined);
      RefRegistry.dispose(result.generation);
    };
    const first = capture();
    await vi.advanceTimersByTimeAsync(0);
    expect(fixture.page.evaluateHandle).toHaveBeenCalledOnce();
    await capture();
    gate.resolve();
    await first;
    expect(late.evaluateHandle).not.toHaveBeenCalled();
    expect(late.dispose).toHaveBeenCalledOnce();
    expect(fixture.reader.evaluateHandle).toHaveBeenCalledTimes(2);
    expect(fixture.reader.dispose).not.toHaveBeenCalled();
  });

  it.each<ReadStage>(['evaluation', 'metadata', 'elements', 'element', 'frame'])('recovers a stalled %s and disposes late handles', async (stage) => {
    const fixture = await setup(stage);
    const result = fixture.surface.observe({ pixelFallback: true }, fixture.operation);
    await vi.advanceTimersByTimeAsync(60);
    expect((await result).treeUnavailable).toBe(true);
    expect(fixture.screenshot).toHaveBeenCalledOnce();
    fixture.gate.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(fixture.captured.dispose).toHaveBeenCalledOnce();
    if (stage === 'evaluation') expect(fixture.captured.evaluate).not.toHaveBeenCalled();
    if (stage === 'metadata') expect(fixture.captured.getProperty).not.toHaveBeenCalled();
    if (stage === 'elements') expect(fixture.elements.evaluateHandle).not.toHaveBeenCalled();
    if (stage === 'elements' || stage === 'element' || stage === 'frame') expect(fixture.elements.dispose).toHaveBeenCalledOnce();
    if (stage === 'element' || stage === 'frame') expect(fixture.element.dispose).toHaveBeenCalledOnce();
  });

  it('times out stalled metadata within the operation budget when fallback is disabled', async () => {
    const fixture = await setup('metadata');
    const failure = expect(fixture.surface.observe({}, fixture.operation)).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    await vi.advanceTimersByTimeAsync(80);
    await failure;
    expect(fixture.screenshot).not.toHaveBeenCalled();
    expect(fixture.captured.dispose).toHaveBeenCalledOnce();
    fixture.gate.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(fixture.captured.getProperty).not.toHaveBeenCalled();
  });

  it('does not spend the capture budget waiting for metadata disposal', async () => {
    const fixture = await setup();
    fixture.captured.dispose.mockImplementation(() => new Promise(() => undefined));
    fixture.elements.dispose.mockImplementation(() => new Promise(() => undefined));
    expect((await fixture.surface.observe({}, fixture.operation)).treeUnavailable).toBeUndefined();
    expect(fixture.captured.dispose).toHaveBeenCalledOnce();
    expect(fixture.elements.evaluateHandle).not.toHaveBeenCalled();
  });

  it.each(['mask', 'screenshot'])('keeps a complete tree when optional %s capture exhausts its deadline', async (stage) => {
    const fixture = await setup();
    const gate = deferred();
    if (stage === 'mask') fixture.count.mockImplementation(async () => { await gate.promise; return 0; });
    else fixture.screenshot.mockImplementation(async () => { await gate.promise; return Buffer.from([1]); });
    const result = fixture.surface.observe({ pixels: true }, fixture.operation);
    await vi.advanceTimersByTimeAsync(80);
    const snapshot = await result;
    expect(snapshot.treeUnavailable).toBeUndefined();
    expect(snapshot.pixels).toBeUndefined();
    expect(fixture.elements.dispose).not.toHaveBeenCalled();
    gate.resolve();
    await vi.advanceTimersByTimeAsync(0);
    if (stage === 'mask') expect(fixture.screenshot).not.toHaveBeenCalled();
  });

  it('does not start a screenshot when cancelled mask probes eventually finish', async () => {
    const fixture = await setup();
    const gate = deferred();
    fixture.count.mockImplementation(async () => { await gate.promise; return 0; });
    const failure = expect(fixture.surface.observe({ pixels: true }, fixture.operation)).rejects.toMatchObject({ code: 'CANCELLED' });
    await vi.advanceTimersByTimeAsync(0);
    fixture.controller.abort();
    await failure;
    gate.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(fixture.screenshot).not.toHaveBeenCalled();
    expect(fixture.elements.dispose).toHaveBeenCalledOnce();
  });

  it('runs a concurrent observation after the one in flight, and publishes both in call order', async () => {
    const fixture = await setup('metadata');
    const current = document();
    fixture.evaluateHandle.mockImplementationOnce(fixture.evaluateHandle.getMockImplementation()!)
      .mockImplementationOnce(current.evaluateHandle);
    const older = fixture.surface.observe({}, fixture.operation);
    await vi.advanceTimersByTimeAsync(0);
    const newer = fixture.surface.observe({}, fixture.operation);
    await vi.advanceTimersByTimeAsync(0);
    expect(current.evaluateHandle).not.toHaveBeenCalled();
    fixture.gate.resolve();
    await expect(older).resolves.toMatchObject({ location: 'https://app.test' });
    await expect(newer).resolves.toMatchObject({ location: 'https://app.test' });
    expect(fixture.elements.dispose).toHaveBeenCalledOnce();
    expect(current.elements.dispose).not.toHaveBeenCalled();
  });

  it('cannot publish a capture after its page was replaced', async () => {
    const fixture = await setup('metadata');
    const failure = expect(fixture.surface.observe({}, fixture.operation)).rejects.toMatchObject({ code: 'NODE_STALE' });
    await vi.advanceTimersByTimeAsync(0);
    fixture.page.isClosed.mockReturnValue(true);
    fixture.context.newPage.mockResolvedValue(fixture.makePage() as unknown as Page);
    await playwrightOf(fixture.surface).ensurePage();
    fixture.gate.resolve();
    await failure;
    expect(fixture.elements.dispose).toHaveBeenCalledOnce();
  });
});
