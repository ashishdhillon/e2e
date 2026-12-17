/**
 * `context.cookies(urls)` against a real browser context: only the cookies a
 * request to the URL would carry come back, by domain, path, and `Secure`,
 * and no URL still returns every cookie. Firefox and WebKit run where
 * Playwright's builds are installed.
 */

import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { firefox, webkit } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { BrowserName } from '../../src/index.ts';
import { testPage, driverOf, openHandle, startWorker, type OpenedHandle, type Driver, type AnyWorker } from '../helpers/harness.ts';

const BASE = 'https://app.example/';

const browsers: readonly { name: BrowserName; installed: boolean }[] = [
  { name: 'chromium', installed: true },
  { name: 'firefox', installed: existsSync(firefox.executablePath()) },
  { name: 'webkit', installed: existsSync(webkit.executablePath()) },
];

describe.each(browsers)('context.cookies(urls) in $name', ({ name, installed }) => {
  const projectRoot = mkdtempSync(path.join(tmpdir(), 'e2e-cookies-url-'));
  let worker: AnyWorker;
  let opened: OpenedHandle;
  let browser: Driver;

  beforeAll(async () => {
    if (!installed) return;
    ({ worker } = await startWorker({ app: { url: BASE }, browser: name }, { projectRoot }));
    opened = await openHandle(worker);
    await testPage(opened.handle);
    browser = driverOf(opened.handle);
    await browser.setCookies([
      { name: 'host', value: '1', domain: 'app.example', path: '/' },
      { name: 'site', value: '1', domain: '.app.example', path: '/' },
      { name: 'admin', value: '1', domain: 'app.example', path: '/admin' },
      { name: 'secure', value: '1', domain: 'app.example', path: '/', secure: true },
      { name: 'api', value: '1', domain: 'api.app.example', path: '/' },
      { name: 'other', value: '1', domain: 'other.example', path: '/' },
      { name: 'local', value: '1', domain: 'localhost', path: '/', secure: true },
    ]);
  });

  afterAll(async () => {
    if (installed) {
      await opened.close();
      await worker.dispose({ signal: AbortSignal.timeout(5_000) });
    }
    rmSync(projectRoot, { recursive: true, force: true });
  });

  it.skipIf(!installed).each<[string, string | readonly string[] | undefined, string[]]>([
    ['every cookie without a URL', undefined, ['admin', 'api', 'host', 'local', 'other', 'secure', 'site']],
    ['a relative URL resolves against the base URL', '/', ['host', 'secure', 'site']],
    ['a path cookie under its path', '/admin/users?page=2', ['admin', 'host', 'secure', 'site']],
    ['no path cookie for a path that only shares its prefix', '/administrator', ['host', 'secure', 'site']],
    ['no Secure cookie over http', 'http://app.example/', ['host', 'site']],
    ['a Secure cookie over http on localhost', 'http://localhost:3000/', ['local']],
    ['a subdomain gets the domain cookie, not the host-only one', 'http://api.app.example/', ['api', 'site']],
    ['another domain gets only its own', 'http://other.example/', ['other']],
    ['a parent domain gets none of its subdomain\'s', 'http://example/', []],
    ['several URLs union', ['http://other.example/', '/admin'], ['admin', 'host', 'other', 'secure', 'site']],
    ['an empty list matches nothing', [], []],
  ])('%s', async (_title, urls, expected) => {
    expect((await browser.cookies(urls)).map((cookie) => cookie.name).toSorted()).toEqual(expected);
  });

  it.skipIf(!installed)('refuses a value that is not a URL and a URL that holds no cookies', async () => {
    const invalid = expect.objectContaining({ code: 'INVALID_ARGUMENT' });
    await expect(browser.cookies(1 as unknown as string)).rejects.toEqual(invalid);
    await expect(browser.cookies(['/', null] as unknown as string[])).rejects.toEqual(invalid);
    await expect(browser.cookies('about:blank')).rejects.toEqual(expect.objectContaining({ code: 'POLICY_DENIED' }));
  });
});
