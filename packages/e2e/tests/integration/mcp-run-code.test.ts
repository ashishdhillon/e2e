/**
 * `run_code` end to end: the built CLI serving a fixture project over stdio
 * to a real MCP client, on the web engine and the fixture app. The code is
 * ordinary JavaScript in the server's Node process, on the objects a test
 * body gets, so each call waits, matches, and fails as it does in a test. An
 * uncaught failure stops the code within the call's timeout, and one nothing
 * awaited fails the call. A configured secret's value is redacted from what
 * comes back. The lines that pass join `test_lines`.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { startFixtureApp, type FixtureApp } from '../helpers/fixture-app.ts';
import { startServer } from '../helpers/recording-server.ts';
import { createProject, type FixtureProject } from '../helpers/run-project.ts';

const PACKAGE_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const CLI = path.join(PACKAGE_ROOT, 'dist', 'cli', 'bin.js');

const PASSWORD = 'admin-pass-7Qz';
const API_KEY = 'sk-live-RUNCODE-0000';
/** A secret over several lines, as a PEM key is: indenting a line of output must not take it out of the ledger's reach. */
const DEPLOY_KEY_LINES = ['-----BEGIN DEPLOY KEY-----', 'MIIBOgIBAAJBAKj34GkxFhD9', '-----END DEPLOY KEY-----'];

const CONFIG = `import type { E2EConfig } from 'e2e';
import { web } from '@e2e-dev/web';

export default {
  targets: [{ name: 'web', engine: web(), app: { url: process.env.APP_URL! } }],
  credentials: { admin: { username: 'admin', password: ${JSON.stringify(PASSWORD)} } },
  secrets: { apiKey: ${JSON.stringify(API_KEY)}, deployKey: ${JSON.stringify(DEPLOY_KEY_LINES.join('\n'))} },
} satisfies E2EConfig;
`;

interface ToolText {
  readonly text: string;
  readonly isError: boolean;
  readonly images: number;
}

describe('e2e mcp run_code', { timeout: 120_000 }, () => {
  let app: FixtureApp;
  let project: FixtureProject;
  let client: Client;
  let sessionId: string | undefined;
  /** Every text a tool returned, to check no secret value ever left the server. */
  const returned: string[] = [];

  const invoke = async (name: string, args: Record<string, unknown> = {}): Promise<ToolText> => {
    const result = (await client.callTool({ name, arguments: args }, { timeout: 110_000 })) as {
      content: { type: string; text?: string }[];
      isError?: boolean;
    };
    const text = result.content.filter((part) => part.type === 'text').map((part) => part.text ?? '').join('\n');
    returned.push(text);
    return { text, isError: result.isError === true, images: result.content.filter((part) => part.type === 'image').length };
  };

  const call = (tool: string, args: Record<string, unknown> = {}): Promise<ToolText> => invoke('call', { tool, args });
  const runCode = (code: string, timeout?: number): Promise<ToolText> => call('run_code', { code, ...(timeout === undefined ? {} : { timeout }) });
  const nodeId = (text: string, pattern: RegExp): string => {
    const match = /#(n\d+)/.exec(text.split('\n').find((line) => pattern.test(line)) ?? '');
    if (match === null) throw new Error(`no node matches ${pattern} in:\n${text}`);
    return match[1]!;
  };

  beforeAll(async () => {
    app = await startFixtureApp();
    project = createProject({ 'e2e.config.ts': CONFIG });
    client = new Client({ name: 'e2e-mcp-run-code-test', version: '0.0.0' });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [CLI, 'mcp'],
        cwd: project.dir,
        env: { ...(process.env as Record<string, string>), APP_URL: app.url, CI: '' },
        stderr: 'ignore',
      }),
    );
    const opened = await invoke('open_session');
    expect(opened.isError, opened.text).toBe(false);
    sessionId = /Session (\S+) open/.exec(opened.text)?.[1];
    expect(opened.text).toMatch(/^- run_code \{code, timeout\?\}: JavaScript with loops, variables, and return values\. /m);
    expect(opened.text.match(/^- run_code /gm)).toHaveLength(1);
    expect(opened.text).toContain("fill(credentials.user('name').password)");
  }, 60_000);

  afterAll(async () => {
    await invoke('close_session').catch(() => undefined);
    await client?.close().catch(() => undefined);
    project?.cleanup();
    await app?.close();
  });

  it('shares the session screen and app with context', async () => {
    const result = await runCode('return screen === context.screen && app === context.app;');
    expect(result.text).toContain('true');
  });

  it("runs lines on the session's fixtures with the test API's semantics, shows reads, and reports what changed", async () => {
    const result = await runCode(`await screen.navigate('/');
await screen.getByRole('button', 'Increment').tap();
await expect(screen.getByRole('status', 'Counter')).toHaveText('1');
await screen.getByRole('status', 'Counter').textContent();
await screen.getByLabel('Plan').selectOption('Pro');
await expect(screen.getByLabel('Plan')).toHaveValue('pro');
await expect(screen.getByText('Late arrival')).toBeVisible();
await screen.getByTestId('item').allTextContents();`);
    expect(result.isError, result.text).toBe(false);
    expect(result.text).toMatch(/^Ran; the code returned nothing\.\nTest lines: 8\.\n1\. await screen\.navigate\('\/'\);\n/);
    expect(result.text).toContain("4. await screen.getByRole('status', 'Counter').textContent(); -> \"1\"\n");
    expect(result.text).toContain('-> ["Item Alpha","Item Beta","Item Gamma"]\n');
    expect(result.text).toMatch(/\n\n(?:Screen changes since revision|The screen changed substantially)/);
    expect(result.text).toContain('status "Counter" text="1"');

    const observed = await call('observe');
    expect(observed.text).toMatch(/combobox "Plan" value="pro"/);
  });

  it('stops at the first uncaught failure within the timeout, gives its code and message, and leaves the rest unrun', async () => {
    const started = Date.now();
    const missing = await runCode(
      `await screen.getByLabel('Emial').fill('ada@example.test');
await screen.getByRole('button', 'Increment').tap();`,
      500,
    );
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(missing.isError).toBe(true);
    expect(missing.text).toMatch(
      /^Failed: LOCATOR_NOT_FOUND: locator matched no nodes within getByLabel\("Emial"\)\nThe app is where the lines that ran left it; a line listed as failed may have acted before it failed\.\nTest lines: 1, 1 failed\.\n1\. failed: await screen\.getByLabel\('Emial'\)\.fill\('ada@example\.test'\);\n {3}LOCATOR_NOT_FOUND: locator matched no nodes within getByLabel\("Emial"\)\n\nScreen unchanged since revision/,
    );
    expect(missing.text).not.toContain('Increment');

    const ambiguous = await runCode("await screen.getByRole('button', 'Increment').tap();\nawait screen.getByText('Duplicated').tap();\nawait screen.back();");
    expect(ambiguous.isError).toBe(true);
    expect(ambiguous.text).toContain("Test lines: 2, 1 failed.\n1. await screen.getByRole('button', 'Increment').tap();\n2. failed: await screen.getByText('Duplicated').tap();\n");
    expect(ambiguous.text).toContain('LOCATOR_AMBIGUOUS: locator matched 2 nodes, expected exactly one: getByText("Duplicated")');
    expect(ambiguous.text).not.toContain('screen.back');

    const assertion = await runCode("await expect(screen.getByRole('status', 'Counter')).toHaveText('99');", 300);
    expect(assertion.isError).toBe(true);
    expect(assertion.text).toContain('ASSERTION_FAILED: expect.toHaveText failed\n   locator: getByRole("status", name: "Counter")\n   expected: text "99"\n   observed: text "2"');
  });

  it('runs the code as ordinary JavaScript in Node, on the real objects', async () => {
    const host = await runCode("const { basename } = await import('node:path');\nreturn [typeof process, typeof fetch, basename('/tmp/file.txt')];");
    expect(host.text).toMatch(/^Returned: \["object","function","file\.txt"\]\n/);
    const page = await runCode("await page.goto('/')");
    expect(page.isError).toBe(true);
    expect(page.text).toMatch(/^Failed: ReferenceError: page is not defined \(line 1:\d+\); the code has screen, app, request, expect, credentials, secrets, services, context, console, /);
    const member = await runCode("const title = 1;\nawait screen.waitForTimeout(100)");
    expect(member.isError).toBe(true);
    expect(member.text).toMatch(/^Failed: TypeError: screen\.waitForTimeout is not a function \(line 2:\d+\)\n/);
    const syntax = await runCode('const first = 1;\nconst second = ;');
    expect(syntax.isError).toBe(true);
    expect(syntax.text).toMatch(/^Failed: INVALID_ARGUMENT: run_code: the code does not parse at line 2: /);
    // Strict, so the code leaves no name behind on the server's globals.
    const leaked = await runCode('leaked = 1;');
    expect(leaked.text).toMatch(/^Failed: ReferenceError: leaked is not defined/);
    const unchanged = await runCode("await expect(screen.getByRole('status', 'Counter')).toHaveText('2')", 300);
    expect(unchanged.isError, unchanged.text).toBe(false);
  });

  it('adds the lines that passed to test_lines, reads and failures aside, and keeps the ids its screen listed', async () => {
    const drafted = await call('test_lines');
    expect(drafted.text.split('\n').filter((line) => line.startsWith('await '))).toEqual([
      'await screen.navigate("/");',
      "await screen.navigate('/');",
      "await screen.getByRole('button', 'Increment').tap();",
      "await expect(screen.getByRole('status', 'Counter')).toHaveText('1');",
      "await screen.getByLabel('Plan').selectOption('Pro');",
      "await expect(screen.getByLabel('Plan')).toHaveValue('pro');",
      "await expect(screen.getByText('Late arrival')).toBeVisible();",
      "await screen.getByRole('button', 'Increment').tap();",
      "await expect(screen.getByRole('status', 'Counter')).toHaveText('2');",
    ]);
    // The next action's test line is read from the screen run_code returned.
    const echo = await runCode("await screen.navigate('/echo');");
    const typed = await call('type', { target: nodeId(echo.text, /textbox "Token"/), value: 'typed by id' });
    expect(typed.text.split('\n')[1]).toBe('Test line: await screen.getByRole("textbox", "Token").fill("typed by id");');
    const home = await runCode("await screen.navigate('/');");
    expect(home.isError, home.text).toBe(false);
  });

  it("calls any member of the engine's fixture, and hands it the code's own functions", async () => {
    const result = await runCode(`const before = await screen.url();
await screen.navigate(before + 'echo');
const inputs = await screen.evaluate((selector) => document.querySelectorAll(selector).length, 'input');
await screen.locator('input').first().fill('by selector');
const value = await screen.evaluate(() => document.querySelector('input').value);
const tabs = await context.screens();
await screen.keyboard.press('Tab');
await screen.navigate(before);
return { path: before.replace(/^https?:\\/\\/[^/]+/, ''), inputs: inputs > 0, value, tabs: tabs.length };`);
    expect(result.isError, result.text).toBe(false);
    expect(result.text).toMatch(/^Returned: \{"path":"\/","inputs":true,"value":"by selector","tabs":1\}\n/);
    expect(result.text).toContain("await screen.locator('input').first().fill('by selector');\n");
    // A page script may change the page, so its line is kept, value or not.
    expect(result.text).toContain("await screen.evaluate(() => document.querySelector('input').value); -> \"by selector\"\n");
    expect(result.text).not.toMatch(/^\d+\. await screen\.locator\('input'\);$/m);

    // A long value is returned whole once; its line shows the start.
    const long = await runCode("return await screen.evaluate(() => 'x'.repeat(5000));");
    expect(long.text).toContain(`Returned: "${'x'.repeat(5000)}"\n`);
    expect(long.text).toContain(`-> "${'x'.repeat(199)}... (4802 more characters)\n`);

    // A handler is the code's own function, called in the server as a test's is.
    const routed = await runCode(`let requests = 0;
await context.route('**/*', (route) => { requests++; return route.continue(); });
await screen.reload();
return requests > 0;`);
    expect(routed.text, routed.text).toMatch(/^Returned: true\n/);
    // What a call resolves with can be a function of the fixture's, called like any other.
    const handler = await runCode("const off = await context.onDialog(() => {});\nawait off();\nreturn 'kept';");
    expect(handler.text, handler.text).toMatch(/^Returned: "kept"\n/);
    const missing = await runCode('await context.teleport();');
    expect(missing.text).toMatch(/^Failed: TypeError: context\.teleport is not a function/);
    const drafted = await call('test_lines');
    expect(drafted.text).toContain("\nawait screen.locator('input').first().fill('by selector');\n");
  });

  it("keeps screen on the first window, as a test's is, after a popup takes focus", async () => {
    const result = await runCode(`await screen.navigate('/');
await screen.evaluate(() => {
  const marker = document.createElement('p');
  marker.id = 'opener-marker';
  marker.textContent = 'opener marker';
  document.body.append(marker);
});
const popup = await context.waitForScreen(() => screen.evaluate(() => void window.open(location.href + 'echo', '_blank')));
await popup.activate();
try {
  await expect(screen.getByText('opener marker')).toBeVisible();
  await expect(screen.locator('#opener-marker')).toHaveText('opener marker');
  return await popup.isActive();
} finally {
  await popup.close();
}`);
    expect(result.isError, result.text).toBe(false);
    // The popup held focus the whole time, and both reads still reached the opener.
    expect(result.text).toMatch(/^Returned: true\n/);
  });

  it('drafts a line a test can run for an object a fixture call awaited for', async () => {
    const result = await runCode(`const tab = await context.newScreen();
await tab.activate();
await tab.close();
return (await screen.reload()) === undefined;`);
    expect(result.isError, result.text).toBe(false);
    expect(result.text).toMatch(/^Returned: true\n/);
    const drafted = await call('test_lines');
    expect(drafted.text).toMatch(/\nconst (newScreen\d+) = await context\.newScreen\(\);\nawait \1\.activate\(\);\nawait \1\.close\(\);\nawait screen\.reload\(\);\n/);
    expect(drafted.text).toContain('async ({ screen, context }) => { ... }');
  });

  it('exposes only the context and screen names for platform methods', async () => {
    const result = await runCode("await screen.reload();\nawait context.cookies();\nreturn [typeof browser, typeof device, context.platform, typeof context.metadata.browser].join(' ');");
    expect(result.isError, result.text).toBe(false);
    expect(result.text).toMatch(/^Returned: "undefined undefined web string"\n/);
    expect(result.text).toContain('await screen.reload();\n');
    expect(result.text).toContain('await context.cookies(); -> ');
  });

  it("gives the code's screen the window members a test's screen has, on the first tab", async () => {
    const result = await runCode("await screen.navigate('/');\nawait screen.evaluate(() => { document.title = 'Run code title'; });\nreturn [await screen.title(), await screen.isActive(), await screen.isClosed(), typeof screen.locator].join(' ');");
    expect(result.isError, result.text).toBe(false);
    expect(result.text).toMatch(/^Returned: "Run code title true false function"\n/);
  });

  it('keeps screen bound to the first tab across calls', async () => {
    const opened = await runCode("await screen.navigate('/');\nconst tab = await context.newScreen();\nawait tab.activate();");
    expect(opened.isError, opened.text).toBe(false);
    const result = await runCode('await screen.reload();');
    expect(result.isError, result.text).toBe(false);
    expect(result.text).toContain('await screen.reload();\n');
    const closed = await runCode('const [, tab] = await context.screens();\nawait tab.close();');
    expect(closed.isError, closed.text).toBe(false);
  });

  it('keeps screen bound to the first tab after activating another tab', async () => {
    const result = await runCode("await screen.navigate('/');\nconst tab = await context.newScreen();\nawait tab.activate();\nawait screen.reload();\nawait tab.close();");
    expect(result.isError, result.text).toBe(false);
    expect(result.text).toContain('await screen.reload();\n');
  });

  it("bounds screen.navigate() by the call's timeout, and a line's own timeout over it", async () => {
    // Timed inside the code, which then reopens the app, so the call's own read of the screen does not wait on the hung page.
    const timed = (navigate: string): string => `const started = Date.now();
let code;
try {
  ${navigate};
} catch (error) {
  code = error.code;
}
const elapsed = Date.now() - started;
await screen.navigate('/');
return [code, elapsed];`;
    const hung = await runCode(timed("await screen.navigate('/hang')"), 1_000);
    expect(hung.isError, hung.text).toBe(false);
    const [code, elapsed] = JSON.parse(/^Returned: (.*)$/m.exec(hung.text)![1]!) as [string, number];
    expect(code).toBe('ACTION_FAILED');
    expect(elapsed).toBeLessThan(4_000);
    const own = await runCode(timed("await screen.navigate('/hang', { timeout: 1500 })"), 200);
    expect(own.isError, own.text).toBe(false);
    const [, ownElapsed] = JSON.parse(/^Returned: (.*)$/m.exec(own.text)![1]!) as [string, number];
    expect(ownElapsed).toBeGreaterThanOrEqual(1_000);
    expect(ownElapsed).toBeLessThan(4_500);
  });

  it('records a tab through the context that created it', async () => {
    const result = await runCode('const tab = await context.newScreen();\nawait tab.close();\nreturn typeof context.newTab;');
    expect(result.isError, result.text).toBe(false);
    expect(result.text).toMatch(/^Returned: "undefined"\n/);
    expect(result.text).toMatch(/const (newScreen\d+) = await context\.newScreen\(\);\n(?:\d+\. )?await \1\.close\(\);\n/);
    expect(result.text).not.toContain('context.newTab');
  });

  it('drafts a page script that may change the page', async () => {
    const titled = await runCode("return await screen.evaluate(() => { document.title = 'Changed'; return document.title; });");
    expect(titled.text).toMatch(/^Returned: "Changed"\n/);
    expect((await call('test_lines')).text).toContain("\nawait screen.evaluate(() => { document.title = 'Changed'; return document.title; });\n");
  });

  it('runs a locator built with or, as a test would', async () => {
    const either = await runCode("await expect(screen.getByRole('button', 'Increment').or(screen.getByRole('button', 'Nowhere'))).toBeVisible();");
    expect(either.isError, either.text).toBe(false);
    expect(either.text).toContain('Test lines: 1.\n');
  });

  it("mixes a screen query and a CSS locator in one locator, as a test would", async () => {
    const mixed = await runCode(`await expect(screen.locator('*', { within: screen.getByTestId('items') })).toHaveCount(3);
await expect(screen.getByTestId('items').or(screen.locator('#nowhere'))).toBeVisible();`);
    expect(mixed.isError, mixed.text).toBe(false);
    expect(mixed.text).toContain('Test lines: 2.\n');
  });

  it('measures a node against the viewport with toBeInViewport', async () => {
    const inside = await runCode("await expect(screen.getByRole('button', 'Increment')).toBeInViewport({ ratio: 1 });");
    expect(inside.isError, inside.text).toBe(false);
    const absent = await runCode("await expect(screen.getByRole('button', 'Nowhere')).not.toBeInViewport();");
    expect(absent.isError, absent.text).toBe(false);
  });

  it('computes on what it reads: variables, loops, value assertions, a caught failure, a return value, and the console', async () => {
    const result = await runCode(
      `const counter = screen.getByRole('status', 'Counter');
const before = Number(await counter.textContent());
for (let i = 0; i < 3; i++) await screen.getByRole('button', 'Increment').tap();
const after = Number(await counter.textContent());
console.log('added', after - before);
expect(after - before).toBe(3);
let code;
try {
  await screen.getByRole('button', 'Nowhere').tap();
} catch (error) {
  code = error.code;
}
const items = (await screen.getByTestId('item').allTextContents()).map((text) => text.toUpperCase());
return { added: after - before, code, items };`,
      500,
    );
    expect(result.isError, result.text).toBe(false);
    expect(result.text).toMatch(/^Returned: \{"added":3,"code":"LOCATOR_NOT_FOUND","items":\["ITEM ALPHA","ITEM BETA","ITEM GAMMA"\]\}\nconsole:\n {3}added 3\nTest lines: 7, 1 failed, 3 reads not listed\.\n1\. await screen\.getByRole\('button', 'Increment'\)\.tap\(\);\n/);
    expect(result.text).not.toContain('textContent(); -> ');

    const wrong = await runCode('expect([1, 2]).toHaveLength(3);');
    expect(wrong.isError).toBe(true);
    expect(wrong.text).toMatch(/^Failed: ASSERTION_FAILED: expected \[1,2\] to have length 3/);
  });

  it('lets a line the code did not await finish, says so apart from the console, and still shows a read', async () => {
    const result = await runCode("screen.getByRole('button', 'Increment').tap();\nreturn 'early';");
    expect(result.isError, result.text).toBe(false);
    expect(result.text).toMatch(/^Returned: "early"\nNote: 1 call\(s\) on the app were not awaited when the code ended\. .*\nTest lines: 1\.\n1\. await screen\.getByRole\('button', 'Increment'\)\.tap\(\);\n/);
    // A script of lines with no await: the note is not the code speaking, so the read still shows its value.
    const flat = await runCode("screen.navigate('/');\nscreen.getByRole('button', 'Increment').tap();\nscreen.getByRole('status', 'Counter').textContent();");
    expect(flat.text, flat.text).toMatch(/^Ran; the code returned nothing\.\nNote: 3 call\(s\) /);
    expect(flat.text).toMatch(/textContent\(\); -> "\d+"\n/);
    expect(flat.text).not.toContain('console:');
  });

  it('keeps a soft failure for the end of the call, counts a rejection with no reason, and says why a scope name cannot be declared again', async () => {
    const soft = await runCode("expect.soft(1).toBe(2);\nawait expect.soft(screen.getByRole('button', 'Nowhere')).toBeVisible();\nreturn 'went on';", 100);
    expect(soft.isError, soft.text).toBe(true);
    expect(soft.text).toMatch(/^Failed: ASSERTION_FAILED: 2 soft assertions failed/);
    expect((await runCode('Promise.reject();\nreturn 1;')).isError).toBe(true);
    const again = await runCode('const screen = 1;');
    expect(again.text).toContain("Identifier 'screen' has already been declared; screen is in scope already, so pick another name");
  });

  it('drafts what a function of the code did once, a soft failure as a failure, and a fixture call whatever it returns', async () => {
    const before = (await call('test_lines')).text.split('\n').length;
    const result = await runCode(`await expect(async () => { await screen.getByRole('button', 'Increment').tap(); }).toPass({ timeout: 5000 });
await expect.soft(screen.getByRole('button', 'Nowhere')).toBeVisible();
expect('ok').toEqual(expect.any(String));
try { await screen.getByLabel('Nope').tap(); } catch (error) { console.log(error); }
return await screen.evaluate('document.title');`, 1000);
    expect(result.text, result.text).toMatch(/^Failed: ASSERTION_FAILED: 1 soft assertion failed/);
    expect(result.text).toContain('LOCATOR_NOT_FOUND: locator matched no nodes');
    expect(result.text).toMatch(/failed: await expect\.soft\(screen\.getByRole\('button', 'Nowhere'\)\)\.toBeVisible\(\);/);
    const added = (await call('test_lines')).text.split('\n').slice(before - 2).filter((line) => line.startsWith('await '));
    expect(added).toEqual([
      "await expect(async () => { await screen.getByRole('button', 'Increment').tap(); }).toPass({ timeout: 5000 }); // the function brings none of the variables run_code declared: declare the ones it uses",
      "await screen.evaluate('document.title');",
    ]);
  });

  it('gives an error to the session whose call made it, with another session running a call', async () => {
    const second = /Session (\S+) open/.exec((await invoke('open_session')).text)?.[1];
    expect(second).toBeDefined();
    try {
      const run = (session: string | undefined, code: string): Promise<ToolText> => invoke('call', { tool: 'run_code', session, args: { code } });
      // The failing call starts first, so the calm one is the newest call when the error comes.
      const failed = run(second, "setTimeout(() => { throw new Error('mine alone'); }, 150);\nawait new Promise((resolve) => setTimeout(resolve, 400));\nreturn 'never';");
      await new Promise((resolve) => setTimeout(resolve, 50));
      const [calm, failing] = await Promise.all([run(sessionId, "await new Promise((resolve) => setTimeout(resolve, 400));\nreturn 'calm';"), failed]);
      expect(calm.text, calm.text).toMatch(/^Returned: "calm"\n/);
      expect(failing.text).toMatch(/^Failed: Error: mine alone/);
    } finally {
      await invoke('close_session', { session: second });
    }
  });

  it('fails on a failure the code did not await, on a promise it left, and on what a timer callback throws', async () => {
    // Settled while the code was busy elsewhere, and never waited on.
    const early = await runCode("screen.getByRole('button', 'Nowhere').tap();\nawait new Promise((resolve) => setTimeout(resolve, 700));\nreturn 'done';", 250);
    expect(early.isError).toBe(true);
    expect(early.text).toMatch(/^Failed: LOCATOR_NOT_FOUND: /);
    // Still running when the code ended.
    const late = await runCode("screen.getByRole('button', 'Nowhere').tap();\nreturn 'done';", 250);
    expect(late.isError).toBe(true);
    expect(late.text).toMatch(/^Failed: LOCATOR_NOT_FOUND: /);
    // Waited on and caught: the code handled it.
    const caught = await runCode("const tap = screen.getByRole('button', 'Nowhere').tap();\ntry { await tap; } catch { return 'caught'; }", 250);
    expect(caught.text, caught.text).toMatch(/^Returned: "caught"\n/);

    // With time to spare, and in the code's very last turn.
    for (const rest of ["await new Promise((resolve) => setTimeout(resolve, 60));\n", '']) {
      const left = await runCode(`Promise.reject(new Error('left behind'));\n${rest}return 'after';`);
      expect(left.isError, rest).toBe(true);
      expect(left.text).toMatch(/^Failed: Error: left behind \(line 1:\d+\)\n/);
    }
    const timer = await runCode("setTimeout(() => { expect(1).toBe(2); }, 10);\nawait new Promise((resolve) => setTimeout(resolve, 60));\nreturn 'after';");
    expect(timer.isError).toBe(true);
    expect(timer.text).toMatch(/^Failed: ASSERTION_FAILED: expected 1 to be 2/);
    // The server is still serving: none of those reached the process.
    const still = await runCode("return 'alive';");
    expect(still.text).toMatch(/^Returned: "alive"\n/);
  });

  it('gives the call an error its handler left in the engine, ends at an error nothing caught, and stays up', async () => {
    // The engine calls a route handler from its own connection, outside the code's turn.
    const handled = await runCode(`await context.route('**/*', (route) => { setTimeout(() => { throw new Error('in a handler'); }, 0); return route.continue(); });
await screen.reload();
await new Promise((resolve) => setTimeout(resolve, 200));
return 'done';`);
    expect(handled.isError, handled.text).toBe(true);
    expect(handled.text).toMatch(/^Failed: Error: in a handler/);
    expect((await runCode("await context.unrouteAll();\nreturn 'alive';")).text).toMatch(/^Returned: "alive"\n/);

    // The code never settles after the error, and the call does not wait out its five minutes for it.
    const started = Date.now();
    const stuck = await runCode('await new Promise((resolve) => setTimeout(() => { nowhere.call(); resolve(); }, 50));');
    expect(stuck.text).toMatch(/^Failed: ReferenceError: nowhere is not defined/);
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it('returns what a race of two lines gave, and names a locator the code returned', async () => {
    const raced = await runCode(
      "return await Promise.race([screen.getByRole('button', 'Increment').waitFor().then(() => 'found'), screen.getByRole('button', 'Nowhere').waitFor().then(() => 'never')]);",
      300,
    );
    expect(raced.isError, raced.text).toBe(false);
    expect(raced.text).toMatch(/^Returned: "found"\n/);
    expect(raced.text).not.toContain('not awaited');
    const named = await runCode("return { button: screen.getByRole('button', 'Increment') };");
    expect(named.text).toMatch(/^Returned: \{"button":"screen\.getByRole\('button', 'Increment'\)"\}\n/);
    const missing = await runCode("const { readFileSync } = await import('node:fs');\nreadFileSync('/nowhere/at/all');");
    expect(missing.text).toMatch(/^Failed: Error: ENOENT: .* \(line 2:\d+\)\n/);
  });

  it('stops a cancelled call, whether it swallows every failure or waits on the app, and keeps a list a real array', async () => {
    // Left alone each of these holds the call for minutes, and the session takes one call at a time.
    for (const code of ["for (;;) { try { await screen.getByRole('button', 'Nowhere').tap(); } catch {} }", 'await screen.evaluate(() => new Promise(() => {}));']) {
      const stop = new AbortController();
      const cancelled = client
        .callTool({ name: 'call', arguments: { tool: 'run_code', args: { code, timeout: 100 } } }, { signal: stop.signal, timeout: 110_000 })
        .catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 600));
      stop.abort();
      await cancelled;
      const started = Date.now();
      const next = await runCode("return 'next';");
      expect(Date.now() - started, code).toBeLessThan(10_000);
      expect(next.text, code).toMatch(/^Returned: "next"\n/);
    }
    const listed = await runCode(`const items = await screen.getByTestId('item').all();
return { array: Array.isArray(items), texts: await Promise.all(items.map((item) => item.textContent())) };`);
    expect(listed.text, listed.text).toMatch(/^Returned: \{"array":true,"texts":\["Item Alpha","Item Beta","Item Gamma"\]\}\n/);
  });

  it('runs a handler one call left behind when a later call fires it', async () => {
    // The handler closes over the first call's browser, and every request of the second waits on it.
    const routed = await runCode("await context.route('**/*', async (route) => { await screen.title(); return route.continue(); });");
    expect(routed.isError, routed.text).toBe(false);
    const started = Date.now();
    const reloaded = await runCode("await screen.reload();\nawait context.unrouteAll();\nreturn 'reloaded';");
    expect(reloaded.text, reloaded.text).toMatch(/^Returned: "reloaded"\n/);
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it('numbers the names it declares by the session, so two calls draft one runnable body', async () => {
    for (let round = 0; round < 2; round++) expect((await runCode('const tab = await context.newScreen();\nawait tab.close();')).isError).toBe(false);
    const declared = [...(await call('test_lines')).text.matchAll(/^const (\w+) = await context\.newScreen\(\);$/gm)].map((match) => match[1]);
    expect(new Set(declared).size).toBe(declared.length);
    expect(declared.length).toBeGreaterThanOrEqual(2);
  });

  it('lets code name a local request without hiding the fixture from later calls', async () => {
    for (const keyword of ['const', 'var']) {
      const local = await runCode(`${keyword} request = 'local'; return request;`);
      expect(local.text).toContain('Returned: "local"');
    }
    const hoisted = await runCode('var request; return typeof request;');
    expect(hoisted.text).toContain('Returned: "undefined"');
    // The code declared request twice itself, so the hint that the fixture already has the name would mislead.
    const twice = await runCode('const request = 1; const request = 2;');
    expect(twice.text).toContain("Identifier 'request' has already been declared");
    expect(twice.text).not.toContain('in scope already');
    const fixture = await runCode("return (await request.get('/api/flags')).status;");
    expect(fixture.text).toContain('Returned: 200');
  });

  it('sends HTTP calls with request, drafts each as a line that names its response, and counts the response reads as reads', async () => {
    const result = await runCode(`const created = await request.post('/api/todos', { body: 'from run_code' });
expect(created).toBeOK();
const flags = await request.get('/api/flags', { params: new URLSearchParams({ q: 'a b' }), headers: new Headers({ accept: 'application/json' }) });
return { status: created.status, ok: created.ok, statusText: created.statusText, todos: await created.json(), flags: await flags.json(), query: new URL(flags.url).search };`);
    expect(result.isError, result.text).toBe(false);
    expect(result.text).toMatch(/^Returned: \{"status":200,"ok":true,"statusText":"OK","todos":\["from run_code"\],"flags":\{"betaBoard":false\},"query":"\?q=a\+b"\}\n/);
    // The two reads of the bodies are counted, not listed: the code returned what it wanted.
    expect(result.text).toContain('Test lines: 4, 2 reads not listed.\n');
    const names = /1\. const (post\d+) = await request\.post\('\/api\/todos', \{ body: 'from run_code' \}\);\n2\. const (get\d+) = await request\.get\('\/api\/flags', \{ params: new URLSearchParams\(\[\['q', 'a b'\]\]\), headers: new Headers\(\[\['accept', 'application\/json'\]\]\) \}\);\n/.exec(result.text);
    expect(names, result.text).not.toBeNull();

    // A name that happens to be a credential's username stays a name; only a value is written by the credential.
    const named = await runCode("await request.get('/api/flags', { params: new URLSearchParams({ admin: 'admin' }), headers: new Headers({ admin: 'admin' }) });");
    expect(named.text).toMatch(/\{ params: new URLSearchParams\(\[\['admin', credentials\.user\('admin'\)\.username\]\]\), headers: new Headers\(\[\['admin', credentials\.user\('admin'\)\.username\]\]\) \}\);\n/);

    const entries = await runCode("await request.post('/api/flags', { headers: [['admin', 'admin']], json: { headers: [['admin', 'admin']] } });");
    expect(entries.isError, entries.text).toBe(false);
    const username = "credentials.user('admin').username";
    expect(entries.text).toContain(`headers: [['admin', ${username}]], json: { headers: [[${username}, ${username}]] }`);

    // A read of the response by itself shows its value, and stays out of the draft.
    const read = await runCode("const found = await request.get('/api/flags');\nawait found.json();");
    expect(read.text).toMatch(/2\. await get\d+\.json\(\); -> \{"betaBoard":false\}\n/);

    const drafted = (await call('test_lines')).text;
    expect(drafted).toContain(`const ${names![1]!} = await request.post('/api/todos', { body: 'from run_code' });`);
    expect(drafted).not.toMatch(/\.json\(\)/);
    // The draft's test body asks for the fixture its lines start from.
    expect(drafted).toMatch(/Each test body is async \(\{ screen, [^}]*\brequest\b[^}]* \}\) =>/);
  });

  it('exposes native response readers and clones in run_code', async () => {
    const result = await runCode(`const response = await request.get('/api/flags');
const copy = response.clone();
await response.text();
return [response.bodyUsed, copy.bodyUsed, await copy.json()];`);
    expect(result.isError, result.text).toBe(false);
    expect(result.text).toContain('Returned: [true,false,{"betaBoard":false}]');
    const clone = /const clone\d+ = get\d+\.clone\(\);/.exec(result.text);
    expect(clone, result.text).not.toBeNull();
    expect((await call('test_lines')).text).toContain(clone![0]);
  });

  it('keeps undefined header values and refuses to replay an opaque iterable as empty headers', async () => {
    const result = await runCode(`let reads = 0;
const headers = { *[Symbol.iterator]() { reads++; yield ['x-n', 1]; } };
await request.get('/api/flags', { headers });
const pair = Object.defineProperty(['x-n', 0], '1', { get() { return ++reads; } });
await request.get('/api/flags', { headers: [pair] });
await request.get('/api/flags', { get headers() { return { 'x-n': ++reads }; } });
const built = new Headers();
built[Symbol.iterator] = function* () { reads++; yield ['x-n', 'a']; };
await request.get('/api/flags', { headers: built });
await request.get('/api/flags', { headers: { 'x-n': undefined } });
return reads;`);
    expect(result.isError, result.text).toBe(false);
    expect(result.text).toContain('Returned: 4');
    const draft = (await call('test_lines')).text;
    expect(draft).toContain("throw new Error('run_code passed custom headers here: build them in the test')");
    expect(draft).toContain('headers: { "x-n": undefined }');
  });

  it('forwards a response stream in the saved test and clones it before either upload', async () => {
    const result = await runCode(`const source = await request.get('/api/flags');
const copy = source.clone();
const first = await request.post('/api/todos', { body: source.body, duplex: 'half' });
const second = await request.post('/api/todos', { body: copy.body, duplex: 'half' });
return (await first.text()).includes('betaBoard') && (await second.text()).includes('betaBoard');`);
    expect(result.isError, result.text).toBe(false);
    expect(result.text).toContain('Returned: true');
    const clone = /const (clone\d+) = (get\d+)\.clone\(\);/.exec(result.text);
    expect(clone, result.text).not.toBeNull();
    const drafted = (await call('test_lines')).text;
    const first = `body: ${clone![2]}.body!, duplex: 'half'`;
    expect(drafted).toContain(clone![0]);
    expect(drafted.indexOf(clone![0])).toBeLessThan(drafted.indexOf(first));
    expect(drafted).toContain(`body: ${clone![1]}.body!, duplex: 'half'`);
  });

  it('sends a streamed upload once and asks for the stream in the saved test', async () => {
    const result = await runCode(`const body = {
  label: 'not the upload',
  async *[Symbol.asyncIterator]() { yield 'one'; yield 'two'; }
};
const response = await request.post('/api/todos', { body, duplex: 'half' });
return (await response.text()).includes('onetwo');`);
    expect(result.isError, result.text).toBe(false);
    expect(result.text).toContain('Returned: true');
    expect(result.text).toContain("throw new Error('run_code passed a custom body here: build it in the test')");
    expect(result.text).not.toContain('not the upload');
  });

  it('fails a refused request with the code a test gets, and drafts an argument it cannot write as one that throws', async () => {
    const refused = await runCode("await request.post('/api/todos', { body: new FormData(), headers: { 'content-type': 'multipart/form-data' } });");
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('INVALID_ARGUMENT: request: header "content-type" cannot be set with a FormData body');
    const secret = await runCode("await request.get('/api/flags', { params: { key: secrets.get('apiKey') } });");
    expect(secret.text).toContain('POLICY_DENIED: request: params must not contain a Secret');

    const bytes8 = await runCode("return (await request.post('/api/todos', { body: new Uint8Array([65]) })).status;");
    // The call itself succeeds: only the line drafted for it throws.
    expect(bytes8.isError, bytes8.text).toBe(false);
    expect(bytes8.text).toMatch(/^Returned: 200\n/);
    expect(bytes8.text).toContain("{ body: (() => { throw new Error('run_code passed a Uint8Array here: build it in the test'); })() })");
    const multipart = await runCode(`const form = new FormData();
form.append('todo', 'multipart');
const sent = await request.post('/api/todos', { body: form });
return sent.status;`);
    expect(multipart.isError, multipart.text).toBe(false);
    expect(multipart.text).toMatch(/^Returned: 200\n/);
    // Written as undefined, the line would post no body from a test and pass.
    expect(multipart.text).toContain("{ body: (() => { throw new Error('run_code passed a FormData here: build it in the test'); })() });\n");
    const bytes = await runCode("return (await request.post('/api/todos', { body: Buffer.from('bytes'), signal: new AbortController().signal })).status;");
    expect(bytes.isError, bytes.text).toBe(false);
    expect(bytes.text).toMatch(/^Returned: 200\n/);
    expect(bytes.text).toContain("{ body: (() => { throw new Error('run_code passed a Buffer here: build it in the test'); })(), signal: (() => { throw new Error('run_code passed an AbortSignal here: build it in the test'); })() });\n");
  });

  it('says a failed line may have acted, after a write the server saved before the call timed out', async () => {
    const failed = await runCode("await request.post('/api/todos', { params: { delay: 2000 }, body: 'saved, then timed out', timeout: 200 });");
    expect(failed.isError).toBe(true);
    expect(failed.text).toMatch(
      /^Failed: ACTION_FAILED: POST \/api\/todos exceeded its timeout of 200ms\nThe app is where the lines that ran left it; a line listed as failed may have acted before it failed\.\nTest lines: 1, 1 failed\.\n1\. failed: await request\.post\('\/api\/todos', /,
    );
    // The server holds the todo of the line that failed: asked from here, outside the session, with a body that adds none.
    const saved = (await (await fetch(`${app.url}/api/todos`, { method: 'POST' })).json()) as string[];
    expect(saved).toContain('saved, then timed out');
    // A failed line stays out of the draft: the result is where it shows.
    expect((await call('test_lines')).text).not.toContain('saved, then timed out');
  });

  it("bounds a request by the config's action timeout and not the call's timeout, and ends one a cancel cut", async () => {
    // The call's timeout is how long a line on screen waits; a request has its own option.
    const slow = await runCode("return (await request.get('/api/slow')).status;", 50);
    expect(slow.text, slow.text).toMatch(/^Returned: 200\n/);
    const own = await runCode("await request.get('/hang', { timeout: 200 });");
    expect(own.isError).toBe(true);
    expect(own.text).toContain('ACTION_FAILED: GET /hang exceeded its timeout of 200ms');

    // The request is the code's first statement, made before any await: the cancel has to reach it all the same.
    const stop = new AbortController();
    const cancelled = client
      .callTool(
        { name: 'call', arguments: { tool: 'run_code', args: { code: "globalThis.__cancelled = request.get('/hang', { timeout: 0 }).then(() => 'sent', (error) => error.code);\nawait globalThis.__cancelled;" } } },
        { signal: stop.signal, timeout: 110_000 },
      )
      .catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 600));
    stop.abort();
    await cancelled;
    const started = Date.now();
    // Left running, the request would still be waiting on the server, which never answers.
    const next = await runCode("return await Promise.race([globalThis.__cancelled, new Promise((resolve) => setTimeout(() => resolve('still waiting'), 3000))]);");
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(next.text).toMatch(/^Returned: "CANCELLED"\n/);
    await runCode('delete globalThis.__cancelled;');
  });

  it('closes an unfinished response when run_code is cancelled after headers arrive', async () => {
    let closed = false;
    const server = await startServer((incoming, response) => {
      if (incoming.url === '/ack') {
        response.end();
        return;
      }
      response.on('close', () => { closed = true; });
      response.write('first');
    });
    const stop = new AbortController();
    try {
      const code = `const stream = await request.get('${server.url}/stream');
await request.get('${server.url}/ack');
return await stream.text();`;
      const pending = client.callTool(
        { name: 'call', arguments: { tool: 'run_code', args: { code } } },
        { signal: stop.signal, timeout: 15_000 },
      ).catch(() => undefined);
      await vi.waitFor(() => expect(server.requests.map(entry => entry.url)).toEqual(['/stream', '/ack']), { timeout: 5_000 });
      expect(closed).toBe(false);
      stop.abort();
      await pending;
      await vi.waitFor(() => expect(closed).toBe(true), { timeout: 5_000 });
    } finally {
      stop.abort();
      await server.close();
    }
  });

  it('ends a request the code started after it returned when the call is cancelled', async () => {
    // The request starts in the turn after the code's last line, while the call waits for what the code left running.
    const stop = new AbortController();
    const cancelled = client
      .callTool(
        { name: 'call', arguments: { tool: 'run_code', args: { code: "setImmediate(() => { globalThis.__late = request.get('/hang', { timeout: 0 }).then(() => 'sent', (error) => error.code); });\nreturn 'returned';" } } },
        { signal: stop.signal, timeout: 110_000 },
      )
      .catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 600));
    stop.abort();
    await cancelled;
    const next = await runCode("return await Promise.race([globalThis.__late, new Promise((resolve) => setTimeout(() => resolve('still waiting'), 3000))]);");
    expect(next.text).toMatch(/^Returned: "CANCELLED"\n/);
    await runCode('delete globalThis.__late;');
  });

  describe('secrets', () => {
    it('keeps a secret a request sent or received out of the result and the draft', async () => {
      const echoed = await runCode(`const exported = await request.get('/echo.csv', { params: { value: ${JSON.stringify(API_KEY)} } });
return { url: exported.url, text: await exported.text() };`);
      expect(echoed.isError, echoed.text).toBe(false);
      expect(echoed.text).toContain('"text":"id,key\\n1,<secret:apiKey>\\n"');
      expect(echoed.text).toContain("{ params: { value: '<secret:apiKey>' } }");
      expect(echoed.text).toContain('/echo.csv?value=<secret:apiKey>');
    });

    it('fills a secret as a test does, keeps a secure field unreadable, and keeps the screenshot after the fill', async () => {
      const before = await call('screenshot');
      expect(before.images).toBe(1);

      const unconfigured = await runCode("await screen.getByLabel('Password').fill(credentials.user('ghost').password);");
      expect(unconfigured.text).toContain('AUTH_CREDENTIAL_UNAVAILABLE: credential "ghost" is not configured');
      const unknown = await runCode("await screen.getByLabel('Email').fill(secrets.get('stripeKey'));");
      expect(unknown.text).toContain('SECRET_UNAVAILABLE: secret "stripeKey" is not configured');
      const coerced = await runCode("return `Bearer ${secrets.get('apiKey')}`;");
      expect(coerced.isError).toBe(true);
      expect(coerced.text).toContain('INVALID_CONFIG: secrets.get("apiKey") is a reference to a secret, not its value');
      const signedIn = await runCode(`await screen.getByLabel('Email').fill(credentials.user('admin').username);
await screen.getByLabel('Password').fill(credentials.user('admin').password);`);
      expect(signedIn.isError, signedIn.text).toBe(false);
      expect(signedIn.text).toContain('Test lines: 2.\n');
      const read = await runCode("await screen.getByLabel('Password').inputValue();");
      expect(read.isError).toBe(true);
      expect(read.text).toContain('POLICY_DENIED: reading values from a secure field is denied: getByLabel("Password")');

      const after = await call('screenshot');
      expect(after.images).toBe(1);
    });

    it('redacts a secret from every read, failure, and value that comes back', async () => {
      const filled = await runCode(`await screen.navigate('/echo');
await screen.getByLabel('Token').fill(secrets.get('apiKey'));`);
      expect(filled.isError, filled.text).toBe(false);
      // The short timeout is for the assertion meant to fail; the open and the fill above need the default one under load.
      const echoed = await runCode(`await screen.getByLabel('Token').inputValue();
await screen.getByTestId('plain').textContent();
await expect(screen.getByTestId('plain')).toHaveText('nothing yet');`, 300);
      expect(echoed.isError).toBe(true);
      expect(echoed.text).toContain("1. await screen.getByLabel('Token').inputValue(); -> \"<secret:apiKey>\"\n");
      expect(echoed.text).toContain("2. await screen.getByTestId('plain').textContent(); -> \"<secret:apiKey>\"\n");
      expect(echoed.text).toContain('3. failed:');
      const message = await runCode("try { await expect(screen.getByTestId('plain')).toHaveText('nothing yet'); } catch (error) { return { code: error.code, message: error.message }; }", 300);
      expect(message.text).toMatch(/^Returned: \{"code":"ASSERTION_FAILED",/);
      const page = await runCode("return await screen.evaluate(() => Array.from(document.querySelectorAll('input')).map((input) => input.value));");
      expect(page.isError, page.text).toBe(false);
      expect(page.text).toMatch(/^Returned: \[.*"<secret:apiKey>".*\]\n/);
    });

    it('redacts a secret that spans lines from what the code logs, a failed line, and a soft failure, all of which the result indents', async () => {
      // The code builds the value itself, so no line of it is in the source the result quotes.
      const key = `const key = ${JSON.stringify(DEPLOY_KEY_LINES.map((line) => [...line]))}.map((characters) => characters.join('')).join('\\n');`;
      const logged = await runCode(`${key}
console.log(key);
console.log('key:', key);
for (const line of key.split('\\n')) console.log(line);
await screen.evaluate((text) => { throw new Error(text); }, key);`);
      expect(logged.isError).toBe(true);
      expect(logged.text).toContain('console:\n   <secret:deployKey>\n   key: <secret:deployKey>\n   <secret:deployKey>\n');
      expect(logged.text).toMatch(/\n1\. failed: .*\n   [A-Z_]+: <secret:deployKey>\n/);
      for (const line of DEPLOY_KEY_LINES) expect(logged.text).not.toContain(line);
      const soft = await runCode(`${key}
expect.soft(1, key).toBe(2);`);
      expect(soft.isError).toBe(true);
      expect(soft.text).toMatch(/^Failed: ASSERTION_FAILED: 1 soft assertion failed\n1\. .*<secret:deployKey>/);
      for (const line of DEPLOY_KEY_LINES) expect(soft.text).not.toContain(line);
    });

    it('compares and finds by the real text, as a test does, so a line that passes here passes there', async () => {
      // The secret from the test before is still in the Token field and its echo.
      const real = await runCode(`await expect(screen.getByLabel('Token')).toHaveValue(/^sk-l/);
return await screen.getByDisplayValue(/^sk-l/).count();`);
      expect(real.isError, real.text).toBe(false);
      expect(real.text).toMatch(/^Returned: 1\n/);
      // The marker is what the result shows, not what the field holds.
      const marker = await runCode("await expect(screen.getByTestId('plain')).toHaveText('<secret:apiKey>');", 300);
      expect(marker.isError).toBe(true);
      expect(marker.text).toContain('ASSERTION_FAILED');
    });

    it('drafts the secret fills it ran in test_lines by name', async () => {
      const drafted = await call('test_lines');
      expect(drafted.text).toContain("\nawait screen.getByLabel('Password').fill(credentials.user('admin').password);\n");
      expect(drafted.text).toContain("\nawait screen.getByLabel('Token').fill(secrets.get('apiKey'));\n");
      expect(drafted.text).toContain("Import credentials and secrets from 'e2e'.");
    });

    it('never returns a secret value', () => {
      for (const text of returned) {
        expect(text).not.toContain(PASSWORD);
        expect(text).not.toContain(API_KEY);
        expect(text.toLowerCase()).not.toContain(API_KEY.toLowerCase());
        for (const line of DEPLOY_KEY_LINES) expect(text).not.toContain(line);
      }
    });
  });
});
