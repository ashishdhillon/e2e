/**
 * Test lines end to end: the built `e2e mcp` server on a fixture page, driven
 * by a real MCP client. Every action answers with the line that repeats it,
 * a password by its credential and never its value, a button repeated per
 * row scoped under its row, twins in plain divs by their order, a shadow
 * root's twin by the box it never left, an icon button by its test id, and a
 * bare tap at a point as screen.tapAt;
 * `test_lines` returns them in order. Pasted into a test file, that draft passes a run.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startFixtureApp, type FixtureApp } from '../helpers/fixture-app.ts';
import { createProject, resultByTitle, runProject, type FixtureProject } from '../helpers/run-project.ts';

const PACKAGE_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const CLI = path.join(PACKAGE_ROOT, 'dist', 'cli', 'bin.js');

const USERNAME = 'ada@example.test';
const PASSWORD = 'lines-Pa55-9Kq';

const CONFIG = `import type { E2EConfig } from 'e2e';
import { web } from '@e2e-dev/web';

export default {
  targets: [{ name: 'web', engine: web({ app: { url: process.env.APP_URL! } }) }],
  credentials: { admin: { username: ${JSON.stringify(USERNAME)}, password: ${JSON.stringify(PASSWORD)} } },
} satisfies E2EConfig;
`;

describe('e2e mcp test lines', { timeout: 120_000 }, () => {
  let app: FixtureApp;
  let project: FixtureProject;
  let replay: FixtureProject | undefined;
  let client: Client;

  const call = async (tool: string, args: Record<string, unknown> = {}): Promise<{ text: string; isError: boolean }> => {
    const result = (await client.callTool({ name: 'call', arguments: { tool, args } }, { timeout: 110_000 })) as {
      content: { type: string; text?: string }[];
      isError?: boolean;
    };
    return { text: result.content.map((part) => part.text ?? '').join('\n'), isError: result.isError === true };
  };

  const nodeId = (text: string, pattern: RegExp): string => {
    const match = /#(n\d+)/.exec(text.split('\n').find((line) => pattern.test(line)) ?? '');
    if (match === null) throw new Error(`no node matches ${pattern} in:\n${text}`);
    return match[1]!;
  };

  /**
   * Taps a checkbox at its point in the screenshot with `tap_at`, as the bare
   * point it is on the web, and returns the lines that printed: a probe at the
   * screenshot's corner first, whose landing point gives the image's scale.
   */
  const tapAtPoint = async (name: string): Promise<string[]> => {
    const box = JSON.parse(/Returned: (.*)/.exec((await call('run_code', { code: `return await screen.getByRole('checkbox', ${JSON.stringify(name)}).boundingBox();` })).text)![1]!) as {
      x: number; y: number; width: number; height: number;
    };
    const shot = (await client.callTool({ name: 'call', arguments: { tool: 'screenshot', args: {} } })) as { content: { type: string; data?: string }[] };
    const png = Buffer.from(shot.content.find((part) => part.type === 'image')!.data!, 'base64');
    const [width, height] = [png.readUInt32BE(16), png.readUInt32BE(20)];
    const probe = await call('tap_at', { x: width - 1, y: height - 1 });
    const landed = /the point \(([\d.]+), [\d.]+\)/.exec(probe.text);
    expect(landed, probe.text).not.toBeNull();
    const scale = (width - 1) / Number(landed![1]);
    const tapped = await call('tap_at', { x: (box.x + box.width / 2) * scale, y: (box.y + box.height / 2) * scale });
    return [probe, tapped].map((result) => {
      expect(result.isError, result.text).toBe(false);
      const line = result.text.split('\n')[1]!;
      expect(line).toMatch(/^Test line: await screen\.tapAt\(\{ x: [\d.]+, y: [\d.]+ \}\); \/\/ a bare point holds only while the layout does/);
      return line.replace(/^Test line: /, '');
    });
  };

  beforeAll(async () => {
    app = await startFixtureApp();
    project = createProject({
      'e2e.config.ts': CONFIG,
      'fixtures/report.txt': 'A test attachment',
      'file.config.ts': "import { web } from '@e2e-dev/web';\n\nexport default { targets: [{ name: 'web', engine: web({ app: { url: new URL('./site/index.html', import.meta.url).href } }) }] };\n",
      'site/index.html': '<!doctype html><title>Report</title><h1>Report</h1>',
    });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [CLI, 'mcp'],
      cwd: project.dir,
      env: { ...(process.env as Record<string, string>), APP_URL: app.url, CI: '' },
      stderr: 'pipe',
    });
    client = new Client({ name: 'e2e-mcp-test-lines', version: '0.0.0' });
    await client.connect(transport);
  }, 60_000);

  afterAll(async () => {
    await client?.close().catch(() => undefined);
    project?.cleanup();
    replay?.cleanup();
    await app?.close();
  });

  it('answers each action with its test line, and the drafted lines pass a run', async () => {
    const opened = await client.callTool({ name: 'open_session', arguments: {} });
    expect(opened.isError).not.toBe(true);

    const navigated = await call('navigate', { url: `${app.url}/test-lines` });
    expect(navigated.text.split('\n').slice(0, 2)).toEqual([`Navigated to ${app.url}/test-lines.`, 'Test line: await screen.navigate("/test-lines");']);
    const screen = (await call('observe')).text;

    const steps: [string, Record<string, unknown>, string][] = [
      ['type', { target: nodeId(screen, /textbox "Username"/), value: USERNAME }, 'await screen.getByRole("textbox", "Username").fill(credentials.user("admin").username);'],
      ['type_secret', { target: nodeId(screen, /textbox "Password"/), name: 'admin.password' }, 'await screen.getByRole("textbox", "Password").fill(credentials.user("admin").password);'],
      ['select', { target: nodeId(screen, /combobox "Plan"/), value: 'Pro' }, 'await screen.getByRole("combobox", "Plan").selectOption("Pro");'],
      ['check', { target: nodeId(screen, /checkbox "Accept terms"/) }, 'await screen.getByRole("checkbox", "Accept terms").check();'],
      // Tapped twice more at its point with tap_at, a bare point on the web, which prints screen.tapAt: off, then on.
      ['tap_at', { name: 'Accept terms' }, ''],
      ['tap_at', { name: 'Accept terms' }, ''],
      [
        'tap',
        { target: nodeId(screen.slice(screen.indexOf('Offer B')), /button "Reserve"/) },
        'await screen.getByRole("listitem").filter({ hasText: "Offer B" }).getByRole("button", "Reserve").tap();',
      ],
      [
        'tap',
        { target: nodeId(screen, /button "Keep"/) },
        'await screen.getByRole("button", "Keep").nth(1).tap(); // 2 of 2 matches, by position; a unique name or test id holds up better',
      ],
      [
        'tap',
        { target: nodeId(screen.slice(screen.indexOf('Row two')), /button "Pick"/) },
        'await screen.getByRole("button", "Pick").nth(1).tap(); // 2 of 2 matches, by position; a unique name or test id holds up better',
      ],
      ['tap', { target: nodeId(screen, /button testid="star"/) }, 'await screen.getByTestId("star").tap();'],
      ['tap', { target: nodeId(screen, /button "Sign in"/) }, 'await screen.getByRole("button", "Sign in").tap();'],
    ];
    const lines = ['await screen.navigate("/");', 'await screen.navigate("/test-lines");'];
    for (const [tool, args, line] of steps) {
      if (tool === 'tap_at') {
        lines.push(...(await tapAtPoint(String(args['name']))));
        continue;
      }
      const result = await call(tool, args);
      expect(result.isError, result.text).toBe(false);
      expect(result.text.split('\n')[1], tool).toBe(`Test line: ${line}`);
      expect(result.text).not.toContain(PASSWORD);
      lines.push(line);
    }
    expect((await call('observe')).text).toContain('status "Summary" text="user=ada@example.test password=set plan=Pro terms=true offer=B kept=shadow picked=2 starred=true"');

    const drafted = await call('test_lines');
    expect(drafted.isError).toBe(false);
    expect(drafted.text).not.toContain(PASSWORD);
    expect(drafted.text).toContain("Import credentials from 'e2e'.");
    const body = drafted.text.split('\n').filter((line) => line.startsWith('await ') || line.startsWith('// '));
    expect(body).toEqual(lines);
    await client.callTool({ name: 'close_session', arguments: {} });

    // The real proof: the draft, pasted as is, replays the flow in a run.
    const run = await runProject(
      {
        'tests/draft.e2e.ts': [
          "import { test, expect, credentials } from 'e2e';",
          '',
          "test('replays the drafted lines', async ({ screen }) => {",
          ...body.map((line) => `  ${line}`),
          "  await expect(screen.getByRole('status', 'Summary')).toHaveText('user=ada@example.test password=set plan=Pro terms=true offer=B kept=shadow picked=2 starred=true');",
          '});',
          '',
        ].join('\n'),
      },
      { appUrl: app.url, config: { credentials: { admin: { username: USERNAME, password: PASSWORD } } } },
    );
    replay = run.project;
    const result = resultByTitle(run.outcome, 'replays the drafted lines');
    expect(result.status, JSON.stringify(result.attempts.at(-1)?.error)).toBe('passed');
  });

  it('attaches a project file in a named iframe without drafting a future upload', async () => {
    await client.callTool({ name: 'open_session', arguments: {} });
    try {
      await call('navigate', { url: '/frame-upload' });
      const target = nodeId((await call('observe')).text, /button "Attach"/);
      const uploaded = await call('upload', { target, files: ['fixtures/report.txt'] });
      expect(uploaded.isError, uploaded.text).toBe(false);
      expect((await call('observe')).text).toContain('status "report.txt"');
      expect(uploaded.text).toContain('No test line: replay cannot verify the destination of an upload inside a frame');
      const draft = (await call('test_lines')).text;
      expect(draft).toContain('// upload: no test line');
      expect(draft).not.toContain('setInputFiles');
      expect(draft).not.toContain('report.txt');
    } finally {
      await client.callTool({ name: 'close_session', arguments: {} });
    }
  });

  it('fills an iframe login without drafting credentials for a future document', async () => {
    await client.callTool({ name: 'open_session', arguments: {} });
    try {
      await call('navigate', { url: '/frame-login' });
      const user = nodeId((await call('observe')).text, /textbox "Username"/);
      const typed = await call('type', { target: user, value: USERNAME });
      expect(typed.isError, typed.text).toBe(false);
      expect((await call('observe')).text).toContain('Username entered');
      expect(typed.text).toContain('No test line: replay cannot verify the destination of a credential username inside a frame');
      const target = nodeId((await call('observe')).text, /textbox "Password"/);
      const filled = await call('type_secret', { target, name: 'admin.password' });
      expect(filled.isError, filled.text).toBe(false);
      expect((await call('observe')).text).toContain('Password entered');
      expect(filled.text).toContain('No test line: replay cannot verify the destination of a secret inside a frame');
      const draft = (await call('test_lines')).text;
      expect(draft).toContain('// type: no test line');
      expect(draft).toContain('// type_secret: no test line');
      expect(draft).not.toContain('credentials.user');
      expect(draft).not.toContain(USERNAME);
      expect(draft).not.toContain(PASSWORD);
    } finally {
      await client.callTool({ name: 'close_session', arguments: {} });
    }
  });

  it('replays the recorded tap through two same-origin frames', async () => {
    await client.callTool({ name: 'open_session', arguments: {} });
    try {
      await call('navigate', { url: '/frame-nested' });
      expect((await call('locate', { role: 'button', name: 'Frame button' })).text).toContain('0 nodes match');
      const target = nodeId((await call('observe')).text, /button "Frame button"/);
      const tapped = await call('tap', { target });
      expect(tapped.text).toContain('Frame clicked');
      const draft = (await call('test_lines')).text;
      const line = draft.split('\n').find((entry) => entry.startsWith('await screen.frameLocator('));
      expect(line, draft).toMatch(/^await screen\.frameLocator\(.+checkout.+\)\.frameLocator\(.+nth-child.+\)\.getByRole\("button", "Frame button"\)\.tap\(\); \/\/ frame selected by position$/);
      expect(tapped.text).toContain(`Test line: ${line}`);
      await call('navigate', { url: '/frame-nested' });
      expect((await call('observe')).text).toContain('button "Frame button"');
      const replayed = await call('run_code', { code: line });
      expect(replayed.isError, replayed.text).toBe(false);
      expect((await call('observe')).text).toContain('button "Frame clicked"');
    } finally {
      await client.callTool({ name: 'close_session', arguments: {} });
    }
  });

  it('opens a file app at a path relative to its file, so the draft names no directory of this machine', async () => {
    const opened = (await client.callTool({ name: 'open_session', arguments: { config: 'file.config.ts' } })) as { content: { text?: string }[]; isError?: boolean };
    expect(opened.isError, JSON.stringify(opened.content)).not.toBe(true);
    const session = /^Session (\S+) open/.exec(opened.content[0]?.text ?? '')?.[1];
    expect(session).toBeDefined();
    try {
      const drafted = (await client.callTool({ name: 'call', arguments: { tool: 'test_lines', args: {}, session } })) as { content: { text?: string }[] };
      const text = drafted.content.map((part) => part.text ?? '').join('\n');
      expect(text).toContain('\nawait screen.navigate("./index.html");');
      expect(text).not.toContain(project.dir);
    } finally {
      await client.callTool({ name: 'close_session', arguments: { session } });
    }
  });
});
