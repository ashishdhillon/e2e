/** The web engine's intake: Playwright carries the reader into Chromium. */

import { prefersBase64Transfer } from '@e2e-dev/dom';
import { chromium, type Frame } from 'playwright-core';
import { captureDocument } from '../../../packages/web/src/observation.ts';
import { installReaderScripts } from '../../../packages/web/src/document-scripts.ts';
import { interceptDocumentReads } from '../../../packages/web/tests/helpers/document-reads.ts';
import { call, openHandle, startWorker } from '../../../packages/web/tests/helpers/harness.ts';
import { Published } from '../../../packages/web/tests/helpers/published.ts';
import { NODE_BUDGET, READ_TIMEOUT_MS, TEST_ID_ATTRIBUTE, VIEWPORT, type Intake, type RawNode } from './intake.ts';

export const webIntake: Intake = {
  name: 'web',
  async open(site) {
    const browser = await chromium.launch();
    const page = await (async () => {
      // As the engine opens an attempt: the reader's scripts and nothing else, so timers run as they do on every other intake.
      const context = await browser.newContext({ viewport: VIEWPORT });
      await installReaderScripts(context);
      return context.newPage();
    })().catch(async (cause: unknown) => {
      await browser.close();
      throw cause;
    });
    // The capture hands each document's read straight to its projection and
    // reaches a child frame through the frame's element, so the one place
    // every document's raw answer passes is its compiled reader handle.
    const frames = Object.getPrototypeOf(page.mainFrame()) as Pick<Frame, 'evaluateHandle'>;
    let documents: RawNode[][] = [];
    const stopReading = interceptDocumentReads(frames, async (read) => {
      const handle = await read();
      documents.push(await handle.evaluate((observation) => observation.nodes) as unknown as RawNode[]);
      return handle;
    });
    // Run locate through the web engine handle so exact label queries use the reader's labels instead of raw Playwright.
    const { worker } = await startWorker({ app: { url: site } }).catch(async (cause: unknown) => {
      await browser.close();
      throw cause;
    });
    const located = await openHandle(worker).catch(async (cause: unknown) => {
      try {
        await worker.dispose({ signal: AbortSignal.timeout(10_000) });
      } finally {
        await browser.close();
      }

      throw cause;
    });
    let nextId = 1;
    return {
      async read(url) {
        await page.goto(url);
        documents = [];
        const published = new Published();
        try {
          const { tree } = await captureDocument(
            {
              testIdAttribute: TEST_ID_ATTRIBUTE,
              base64Transfer: prefersBase64Transfer('chromium'),
              site,
              reserveIds: (count) => {
                const first = nextId;
                nextId += count;
                return first;
              },
              commit: published.commit,
            },
            page.mainFrame(),
            { framePath: [], budget: NODE_BUDGET, deadline: Date.now() + READ_TIMEOUT_MS, signal: new AbortController().signal },
          );
          return { documents, tree };
        } finally {
          published.dispose();
        }
      },
      async locate(url, expressions) {
        await located.handle.navigate({ url }, call());
        const matches = [];
        for (const expression of expressions) matches.push(await located.handle.locate(expression, call()));
        return matches;
      },
      async close() {
        stopReading();

        try {
          await located.close();
        } finally {
          try {
            await worker.dispose({ signal: AbortSignal.timeout(10_000) });
          } finally {
            await browser.close();
          }
        }
      },
    };
  },
};
