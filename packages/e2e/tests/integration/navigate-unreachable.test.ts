/** `screen.navigate()` through the web engine's own navigate reports a stopped app as `app.open()` does. */
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { launch } from '@e2e-dev/core';
import { web } from '@e2e-dev/web';
import { resultByTitle, runProject } from '../helpers/run-project.ts';

/** A URL on a port nothing listens on: one a server held and let go. */
async function stoppedUrl(): Promise<string> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return `http://127.0.0.1:${String(port)}`;
}

describe('navigating to a stopped app', () => {
  it('fails screen.navigate() with the APP_UNREACHABLE app.open() fails with', async () => {
    const url = await stoppedUrl();
    const file = `import { test } from 'e2e';

test('navigates', async ({ screen }) => {
  await screen.navigate('/login');
});
test('opens', async ({ screen }) => {
  await screen.navigate('/login');
});
`;
    const { outcome, project } = await runProject({ 'tests/a.e2e.ts': file }, { config: { targets: [{ name: 'web', engine: web({ app: { url } }) }] } });
    const shown = `nothing answered at ${url}/login (ERR_CONNECTION_REFUSED)`;
    for (const title of ['navigates', 'opens']) {
      const result = resultByTitle(outcome, title);
      expect(result.status, title).toBe('failed');
      expect(result.attempts[0]!.error, title).toMatchObject({ category: 'infrastructure', code: 'APP_UNREACHABLE', message: expect.stringContaining(shown) });
    }
    project.cleanup();
  }, 60_000);

  it('drops credentials, query and fragment from non-connection errors and step logs', async () => {
    const file = `import { test } from 'e2e';
test('unsafe port', async ({ screen }) => {
  await screen.navigate('http://user:hunter2secret@127.0.0.1:1/x?token=abcdef123#private-frag');
});`;
    const { outcome, project } = await runProject({ 'tests/a.e2e.ts': file }, { config: { targets: [{ name: 'web', engine: web({ app: { url: 'http://localhost' } }) }] } });
    try {
      const attempt = resultByTitle(outcome, 'unsafe port').attempts[0]!;
      const step = attempt.steps.find((each) => each.api === 'screen.navigate');
      expect(step?.error?.message).toContain('http://127.0.0.1:1/x');
      expect(JSON.stringify(attempt)).not.toMatch(/hunter2secret|abcdef123|private-frag/);
    } finally {
      project.cleanup();
    }
  }, 60_000);

  it('records the APP_UNREACHABLE on the screen.navigate step, with a secret in the URL redacted from both', async () => {
    const url = await stoppedUrl();
    const token = 'sekret-token-4417';
    const file = `import { test } from 'e2e';

test('navigates', async ({ screen }) => {
  await screen.navigate('/login?token=${token}');
});
`;
    const { outcome, project } = await runProject({ 'tests/a.e2e.ts': file }, { config: { secrets: { token }, targets: [{ name: 'web', engine: web({ app: { url } }) }] } });
    try {
      const attempt = resultByTitle(outcome, 'navigates').attempts[0]!;
      expect(attempt.error).toMatchObject({ code: 'APP_UNREACHABLE' });
      expect(attempt.error?.message).not.toContain(token);
      const step = attempt.steps.find((each) => each.api === 'screen.navigate');
      expect(step?.error).toMatchObject({ code: 'APP_UNREACHABLE' });
      expect(step?.error?.message).not.toContain(token);
    } finally {
      project.cleanup();
    }
  }, 60_000);

  it('throws the APP_UNREACHABLE with a secret in the URL redacted from a context launch() returned', async () => {
    const url = await stoppedUrl();
    const token = 'sekret-token-9902';
    const context = await launch(web({ app: { url } }), { secrets: { token } });
    try {
      const failure = await context.screen.navigate(`/login?token=${token}`).then(() => undefined, (cause: unknown) => cause as Error);
      expect(failure).toMatchObject({ code: 'APP_UNREACHABLE' });
      expect(failure?.message).not.toContain(token);
      expect(failure?.message).toContain('nothing answered at');
    } finally {
      await context.dispose();
    }
  }, 60_000);

  it('fails app.open() at the app URL with the APP_UNREACHABLE, recorded on its step with a secret in the URL redacted', async () => {
    const url = await stoppedUrl();
    const token = 'sekret-token-5120';
    const file = `import { test } from 'e2e';

test('opens the app', async ({ app }) => {
  await app.open();
});
`;
    const { outcome, project } = await runProject({ 'tests/a.e2e.ts': file }, { config: { secrets: { token }, targets: [{ name: 'web', engine: web({ app: { url: `${url}/${token}` } }) }] } });
    try {
      const attempt = resultByTitle(outcome, 'opens the app').attempts[0]!;
      expect(attempt.error).toMatchObject({ code: 'APP_UNREACHABLE' });
      expect(attempt.error?.message).not.toContain(token);
      const step = attempt.steps.find((each) => each.api === 'app.open');
      expect(step?.error).toMatchObject({ code: 'APP_UNREACHABLE' });
      expect(step?.error?.message).not.toContain(token);
    } finally {
      project.cleanup();
    }
  }, 60_000);
});
