/**
 * Reaching an app behind a gate: configured request headers ride requests
 * that start at the app's origin, on every context the handle opens, and
 * basic-auth credentials answer only its challenge. A request that starts at
 * another origin gets neither unless `credentialOrigins` lists it; a
 * redirect keeps the headers its request started with. Driven through the
 * engine hooks, as core drives them; a second fixture
 * instance stands in for another origin, on the same host under another
 * port, and as `localhost` rather than `127.0.0.1` for a third-party site.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { web, type WebEngine, type WebOptions } from '../../src/index.ts';
import { PROTECTED_CREDENTIAL, startFixtureApp, type FixtureApp } from '../helpers/fixture-app.ts';
import { driverOf, testPage, call, openHandle, startWorker, type AnySurface, type AnyWorker } from '../helpers/harness.ts';

const operation = () => call({ timeoutMs: 30_000 });

/** One open context, the worker that opened it, and the engine that drives it. */
interface Booted {
  readonly engine: WebEngine;
  readonly worker: AnyWorker;
  readonly handle: AnySurface;
}

type Credential = { readonly username: string; readonly password: string };

/** Runs one context with the app's configured credentials and headers. */
async function withContext(options: Omit<WebOptions, 'app'>, app: FixtureApp, body: (context: Booted) => Promise<void>, basicAuth?: Credential): Promise<void> {
  const engine = web({ ...options, app: { url: app.url, basicAuth } });
  const { worker } = await startWorker(engine);
  try {
    const { handle } = await openHandle(worker);
    await body({ engine, worker, handle });
  } finally {
    await worker.dispose({ signal: AbortSignal.timeout(30_000) });
  }
}

/** Navigates and reads the page's one heading. */
async function headingAt({ handle }: Booted, url: string): Promise<string> {
  await handle.navigate({ url }, operation());
  const nodes = await handle.locate({ kind: 'query', query: { kind: 'role', value: { kind: 'string', value: 'heading', exact: true } } },
    operation(),
  );
  return nodes[0]?.name ?? '';
}

describe('web({ headers }) and app.basicAuth', () => {
  let app: FixtureApp;
  let other: FixtureApp;
  /** The second server under the app's host name: the same site, another origin. */
  let otherPort: string;
  /** The second server under another host name: `localhost` is a site of its own, `127.0.0.1` another. */
  let otherSite: string;

  beforeAll(async () => {
    [app, other] = await Promise.all([startFixtureApp(), startFixtureApp()]);
    otherPort = other.url;
    otherSite = other.url.replace('127.0.0.1', 'localhost');
  });

  afterAll(async () => {
    await Promise.all([app.close(), other.close()]);
  });

  it('sends the headers to the app\'s origin only, on every context of the worker', async () => {
    await withContext({ headers: { 'X-Fixture-Header': 'let-me-in' } }, app, async (context) => {
      expect(await headingAt(context, `${app.url}/headers`)).toBe('let-me-in');
      // Another port on the same host, and a third-party site, get the request without them.
      expect(await headingAt(context, `${otherPort}/headers`)).toBe('none');
      expect(await headingAt(context, `${otherSite}/headers`)).toBe('none');
      // A state reset replaces the context; the headers come along.
      await context.handle.reset(operation());
      expect(await headingAt(context, `${app.url}/headers`)).toBe('let-me-in');
      // A second context the worker opens beside the first, as launch() does, gets them too, and only there.
      const { handle, close } = await openHandle(context.worker);
      try {
        const beside = { ...context, handle };
        expect(await headingAt(beside, `${app.url}/headers`)).toBe('let-me-in');
        expect(await headingAt(beside, `${otherSite}/headers`)).toBe('none');
      } finally {
        await close();
      }
    });
  });

  it('sends the headers to an origin credentialOrigins lists, and no other', async () => {
    await withContext({ headers: { 'x-fixture-header': 'listed' }, credentialOrigins: [`${otherPort}/`] }, app, async (context) => {
      expect(await headingAt(context, `${otherPort}/headers`)).toBe('listed');
      expect(await headingAt(context, `${otherSite}/headers`)).toBe('none');
    });
  });

  it('follows the origin a request starts on through its redirects', async () => {
    await withContext({ headers: { 'x-fixture-header': 'rides-redirects' } }, app, async (context) => {
      // Playwright reapplies a routed request's headers to its redirects without routing them:
      // they reach whatever origin a redirect names, and a redirect into the app's origin gets none.
      app.redirects.set('/to-other-headers', `${otherSite}/headers`);
      expect(await headingAt(context, `${app.url}/to-other-headers`)).toBe('rides-redirects');
      other.redirects.set('/to-app-headers', `${app.url}/headers`);
      expect(await headingAt(context, `${otherSite}/to-app-headers`)).toBe('none');
    });
  });

  it('keeps the headers on a request a test route lets through', async () => {
    await withContext({ headers: { 'x-fixture-header': 'through-the-route' } }, app, async (context) => {
      let routed = 0;
      // Registered after the header route, so it runs first, as a `context.route` handler does.
      await driverOf(context.handle).route('**/headers', async (route) => {
        routed += 1;
        await route.fallback();
      });
      expect(await headingAt(context, `${app.url}/headers`)).toBe('through-the-route');
      expect(routed).toBe(1);
    });
  });

  it('blocks service workers under headers, since routing never sees a worker\'s requests', async () => {
    // Registers the fixture's worker and counts what the browser now holds:
    // a blocked registration resolves like a real one but registers nothing.
    const registrations = async (): Promise<number> => {
      await navigator.serviceWorker.register('/sw.js').catch(() => undefined);
      return (await navigator.serviceWorker.getRegistrations()).length;
    };
    await withContext({}, app, async (plain) => {
      await headingAt(plain, `${app.url}/`);
      // The fixture itself can register one: 127.0.0.1 is a secure context.
      expect(await (await testPage(plain.handle)).evaluate(registrations)).toBe(1);
    });
    await withContext({ headers: { 'x-fixture-header': 'no-workers' } }, app, async (context) => {
      await headingAt(context, `${app.url}/`);
      expect(await (await testPage(context.handle)).evaluate(registrations)).toBe(0);
    });
  });

  it('answers a basic-auth challenge from the app\'s origin only', async () => {
    await withContext({}, app, async (unauthenticated) => {
      expect(await headingAt(unauthenticated, `${app.url}/protected`)).toBe('Unauthorized');
    });
    await withContext({}, app, async (context) => {
      expect(await headingAt(context, `${app.url}/protected`)).toBe('Protected');
      expect(await headingAt(context, `${otherPort}/protected`)).toBe('Unauthorized');
      expect(await headingAt(context, `${otherSite}/protected`)).toBe('Unauthorized');
      // The challenge comes from the origin a redirect lands on, so redirects do not carry the credential.
      app.redirects.set('/to-other-protected', `${otherPort}/protected`);
      expect(await headingAt(context, `${app.url}/to-other-protected`)).toBe('Unauthorized');
      // Every handle of this engine shares the same origin-scoped credential.
      const { handle, close } = await openHandle(context.worker);
      try {
        expect(await headingAt({ ...context, handle }, `${app.url}/protected`)).toBe('Protected');
        expect(await headingAt({ ...context, handle }, `${otherPort}/protected`)).toBe('Unauthorized');
      } finally {
        await close();
      }
    }, PROTECTED_CREDENTIAL);
  });

  it('uses the service URL for navigation and limits Basic credentials to that origin', async () => {
    const engine = web({ app: { service: 'frontend', basicAuth: PROTECTED_CREDENTIAL } });
    const services = { frontend: { url: app.url } };
    await engine.provision!({
      services, runId: 'run', targetName: 'web', demand: 1, projectRoot: process.cwd(),
      headed: false, signal: AbortSignal.timeout(30_000), onEvent: () => {},
    });
    const { worker } = await startWorker(engine, { services });
    try {
      const { handle } = await openHandle(worker);
      expect(handle.baseUrl).toBe(`${app.url}/`);
      expect(handle.allowPixels).toBe(true);
      expect(await headingAt({ engine, worker, handle }, '/protected')).toBe('Protected');
      expect(await headingAt({ engine, worker, handle }, `${otherPort}/protected`)).toBe('Unauthorized');
    } finally {
      await worker.dispose({ signal: AbortSignal.timeout(30_000) });
    }
  });

  it('answers a challenge from an origin credentialOrigins lists, and no other', async () => {
    await withContext({ credentialOrigins: [otherPort] }, app, async (context) => {
      expect(await headingAt(context, `${app.url}/protected`)).toBe('Protected');
      expect(await headingAt(context, `${otherPort}/protected`)).toBe('Protected');
      expect(await headingAt(context, `${otherSite}/protected`)).toBe('Unauthorized');
    }, PROTECTED_CREDENTIAL);
  });

  it('reports the configured user agent to the page, after a context reset too', async () => {
    await withContext({ userAgent: 'Mozilla/5.0 e2e-probe playwright' }, app, async (context) => {
      await context.handle.navigate({ url: app.url }, operation());
      const userAgent = async () => (await testPage(context.handle)).evaluate(() => navigator.userAgent);
      expect(await userAgent()).toBe('Mozilla/5.0 e2e-probe playwright');
      await context.handle.reset(operation());
      await context.handle.navigate({ url: app.url }, operation());
      expect(await userAgent()).toBe('Mozilla/5.0 e2e-probe playwright');
    });
  });

  it('runs the page in the configured locale and time zone, after a context reset too', async () => {
    await withContext({ locale: 'de-DE', timezoneId: 'Asia/Tokyo' }, app, async (context) => {
      const read = async () =>
        (await testPage(context.handle)).evaluate(() => ({
          language: navigator.language,
          timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          offset: new Date('2026-01-01T00:00:00Z').getTimezoneOffset(),
        }));
      const expected = { language: 'de-DE', timeZone: 'Asia/Tokyo', offset: -540 };
      await context.handle.navigate({ url: app.url }, operation());
      expect(await read()).toEqual(expected);
      await context.handle.reset(operation());
      await context.handle.navigate({ url: app.url }, operation());
      expect(await read()).toEqual(expected);
    });
  });
});
