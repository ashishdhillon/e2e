/** Compile-time assertions for `app` on a web target: `web()` resolves a URL, so `baseUrl` is a string. */
import { test as core } from 'e2e';
import { test, type WebApp } from '../../src/index.ts';

test('reads the base URL without a cast', async ({ app }) => {
  void (app satisfies WebApp);
  void (`${app.baseUrl}/api/users` satisfies string);
  void new URL(app.baseUrl);
});

test.extend<{ api: (path: string) => Promise<Response> }>({
  api: async ({ app }, use) => {
    await use((path) => fetch(`${app.baseUrl}${path}`));
  },
});

core('the generic app has no base URL', async ({ app }) => {
  // @ts-expect-error only the web app type declares baseUrl.
  void new URL(app.baseUrl);
});
