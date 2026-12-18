import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { tool, type ToolSet } from 'ai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { classifyError, ConfigurationError } from '@e2e-dev/core/lib/internal/errors';
import {
  formatSavedImageLine,
  formatSessionTable,
  parseAppOptions,
  parseCallArgs,
  parseEngineOption,
  saveImagePart,
} from '../../src/cli/session-args.ts';
import { openOnDaemon, sendDaemonRequest } from '../../src/session/daemon/client.ts';
import { serveSessionDaemon } from '../../src/session/daemon/daemon.ts';
import { SessionHost } from '../../src/session/host.ts';
import { SessionOutput } from '../../src/session/output.ts';
import { SessionRegistry } from '../../src/session/registry.ts';
import { Telemetry } from '../../src/telemetry/telemetry.ts';
import { liveSessionEvent } from '../../src/telemetry/events.ts';
import { sessionHints } from '../../src/session-tools/surface.ts';
import { redactJsonValue, redactResult, toolContract, unavailableSessionTool } from '../../src/session-tools/tools.ts';
import { SecretLedger } from '@e2e-dev/core/lib/internal/redact';
import { processSecrets } from '@e2e-dev/core/lib/run/secrecy';
import {
  daemonSocketPath,
  ensureSessionDir,
  findDaemonBySession,
  isPidAlive,
  pruneStaleMeta,
  readDaemonMeta,
  resolveSessionScope,
  sessionAddress,
  writeDaemonMeta,
  type DaemonMeta,
} from '../../src/session/daemon/socket.ts';
import { ClientHello, DaemonReply, DaemonRequest, SESSION_PROTOCOL } from '../../src/session/daemon/wire.ts';
import { gate } from '../helpers/gate.ts';

const temps: string[] = [];

/** The pid of a process that has exited. */
function deadPid(): number {
  const { pid } = spawnSync(process.execPath, ['-e', '']);
  if (pid === undefined) throw new Error('could not start a process');
  return pid;
}

function makeTemp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

/** Exercises the authenticated socket and waits for the daemon to finish shutdown. */
async function withDaemon(request: (meta: DaemonMeta) => Promise<void>, telemetry?: Telemetry, config?: string): Promise<void> {
  const cwd = makeTemp('e2e-ipc-');
  if (config !== undefined) fs.writeFileSync(path.join(cwd, 'e2e.config.mjs'), config);
  const env = { E2E_SESSION_DIR: path.join(cwd, 'ipc') };
  const stop = new AbortController();
  let onReady!: (meta: DaemonMeta) => void;
  const ready = new Promise<DaemonMeta>((resolve) => { onReady = resolve; });
  const serving = serveSessionDaemon({ cwd, scope: cwd, env, version: 'test', signal: stop.signal, onReady, telemetry });
  try {
    await request(await ready);
  } finally {
    stop.abort();
    await serving;
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('parseEngineOption', () => {
  it('accepts a plain package name or a JSON FactoryRef', () => {
    expect(parseEngineOption('@e2e-dev/web')).toBe('@e2e-dev/web');
    expect(parseEngineOption('  @e2e-dev/mobile  ')).toBe('@e2e-dev/mobile');
    expect(
      parseEngineOption('{"package":"@e2e-dev/mobile","options":{"platform":"ios","device":{"package":"@e2e-dev/limrun"}}}'),
    ).toEqual({
      package: '@e2e-dev/mobile',
      options: { platform: 'ios', device: { package: '@e2e-dev/limrun' } },
    });
  });

  it('rejects blank strings, malformed JSON, and invalid FactoryRef objects', () => {
    expect(() => parseEngineOption('   ')).toThrow(/must name a package/);
    expect(() => parseEngineOption('{bad')).toThrow(/valid JSON object/);
    expect(() => parseEngineOption('{}')).toThrow(/factory object is invalid/);
    expect(() => parseEngineOption('{"package":"@e2e-dev/web","extra":1}')).toThrow(/factory object is invalid/);
  });
});

describe('parseAppOptions', () => {
  it('returns undefined when no app flags are given, merges sugar flags, and resolves relative appPath against client cwd', () => {
    expect(parseAppOptions({})).toBeUndefined();
    expect(parseAppOptions({ url: 'http://localhost:3000' })).toEqual({ url: 'http://localhost:3000' });
    expect(
      parseAppOptions({ app: '{"launchArguments":["--fast"]}', bundleId: 'com.example.app' }),
    ).toEqual({ launchArguments: ['--fast'], bundleId: 'com.example.app' });
    expect(parseAppOptions({ appPath: 'build/App.app' }, '/repo/sub')).toEqual({
      appPath: path.resolve('/repo/sub', 'build/App.app'),
    });
  });

  it('rejects duplicate keys between --app and sugar flags, and non-object JSON without echoing secrets', () => {
    expect(() => parseAppOptions({ app: '{"url":"http://a"}', url: 'http://b' })).toThrow(/both --app and --url/);
    expect(() => parseAppOptions({ app: '{"bundleId":"a"}', bundleId: 'b' })).toThrow(/both --app and --bundle-id/);
    expect(() => parseAppOptions({ app: '["not-an-object"]' })).toThrow(/must be a JSON object/);
    expect(() => parseAppOptions({ app: '{sk-secret-raw-input' })).toThrow(/valid JSON object/);
    try {
      parseAppOptions({ app: '{sk-secret-raw-input' });
    } catch (cause) {
      expect((cause as Error).message).not.toContain('sk-secret-raw-input');
    }
  });
});

describe('parseCallArgs', () => {
  const noopIo = {
    readFile: (p: string) => `contents:${p}`,
    readStdin: async () => '{"target":"n1"}',
  };

  it('parses omitted args, positional JSON, stdin JSON, and --file entries', async () => {
    expect(await parseCallArgs(undefined, [], noopIo)).toEqual({});
    expect(await parseCallArgs('{"target":"n42"}', [], noopIo)).toEqual({ target: 'n42' });
    expect(await parseCallArgs('-', [], noopIo)).toEqual({ target: 'n1' });
    expect(
      await parseCallArgs('{"timeout":5000}', ['code=script.js'], noopIo),
    ).toEqual({ timeout: 5000, code: 'contents:script.js' });
    expect(
      await parseCallArgs(undefined, ['code=-'], { readFile: noopIo.readFile, readStdin: async () => 'return 1;' }),
    ).toEqual({ code: 'return 1;' });
  });

  it('rejects invalid JSON, non-objects, malformed --file, duplicate keys, and double stdin', async () => {
    await expect(parseCallArgs('[1,2]', [], noopIo)).rejects.toThrow(/must be a JSON object/);
    await expect(parseCallArgs('{bad', [], noopIo)).rejects.toThrow(/valid JSON object/);
    await expect(parseCallArgs(undefined, ['noequals'], noopIo)).rejects.toThrow(/<field>=<path>/);
    await expect(parseCallArgs('{"code":"x"}', ['code=a.js'], noopIo)).rejects.toThrow(/both JSON args and --file/);
    await expect(parseCallArgs('-', ['code=-'], noopIo)).rejects.toThrow(/only be read once/);
  });

  it('refuses a second stdin read before reading stdin, and names a field --file gave twice', async () => {
    let reads = 0;
    const counting = {
      readFile: noopIo.readFile,
      readStdin: async () => {
        reads += 1;
        return 'not json';
      },
    };
    await expect(parseCallArgs('-', ['code=-'], counting)).rejects.toThrow('stdin ("-") can only be read once per call');
    expect(reads).toBe(0);
    await expect(parseCallArgs(undefined, ['code=a.js', 'code=b.js'], noopIo)).rejects.toThrow('argument "code" was provided more than once via --file');
  });

  it('keeps a --file __proto__ field as an own property, as JSON args do', async () => {
    const fromFile = await parseCallArgs(undefined, ['__proto__=a.js'], noopIo);
    expect(Object.hasOwn(fromFile, '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(fromFile)).toBe(Object.prototype);
    expect(JSON.stringify(fromFile)).toBe('{"__proto__":"contents:a.js"}');
    const fromJson = await parseCallArgs('{"__proto__":"x"}', [], noopIo);
    expect(Object.hasOwn(fromJson, '__proto__')).toBe(true);
  });
});

describe('saveImagePart & formatSessionTable', () => {
  it('saves PNG bytes with 0o600 permissions and suffixes multiple images', () => {
    const dir = makeTemp('e2e-cli-img-');
    const data = Buffer.from('fake-png-bytes').toString('base64');
    const single = saveImagePart(
      { data, mimeType: 'image/png' },
      { out: 'out/shot.png', index: 0, total: 1, sessionId: 's1', fallbackDir: dir, cwd: dir },
    );
    expect(single.path).toBe(path.join(dir, 'out', 'shot.png'));
    expect(single.bytes).toBe(Buffer.byteLength('fake-png-bytes'));
    expect(fs.readFileSync(single.path, 'utf8')).toBe('fake-png-bytes');
    if (process.platform !== 'win32') {
      expect(fs.statSync(single.path).mode & 0o777).toBe(0o600);
    }
    expect(formatSavedImageLine(single)).toContain('Saved screenshot:');

    const second = saveImagePart(
      { data, mimeType: 'image/jpeg' },
      { out: 'multi.jpg', index: 1, total: 2, sessionId: 's1', fallbackDir: dir, cwd: dir },
    );
    expect(second.path).toBe(path.join(dir, 'multi-2.jpg'));
  });

  it.skipIf(process.platform === 'win32')('atomically replaces an existing 0o644 file or symlink without following the symlink target', () => {
    const dir = makeTemp('e2e-cli-img-');
    const existing = path.join(dir, 'shot.png');
    fs.writeFileSync(existing, 'old', { mode: 0o644 });
    fs.chmodSync(existing, 0o644);
    const saved = saveImagePart(
      { data: Buffer.from('new').toString('base64'), mimeType: 'image/png' },
      { out: existing, index: 0, total: 1, sessionId: 's1', fallbackDir: dir, cwd: dir },
    );
    expect(fs.readFileSync(saved.path, 'utf8')).toBe('new');
    expect(fs.statSync(saved.path).mode & 0o777).toBe(0o600);

    // Symlink target must never be overwritten or chmodded.
    const victim = path.join(dir, 'victim.txt');
    fs.writeFileSync(victim, 'keep-me', { mode: 0o644 });
    const link = path.join(dir, 'link.png');
    fs.symlinkSync(victim, link);
    saveImagePart(
      { data: Buffer.from('pixels').toString('base64'), mimeType: 'image/png' },
      { out: link, index: 0, total: 1, sessionId: 's1', fallbackDir: dir, cwd: dir },
    );
    expect(fs.readFileSync(victim, 'utf8')).toBe('keep-me');
    expect(fs.lstatSync(link).isFile()).toBe(true);
    expect(fs.readFileSync(link, 'utf8')).toBe('pixels');
  });

  it('throws an infrastructure ARTIFACT_WRITE_FAILED error when the destination cannot be written', () => {
    const dir = makeTemp('e2e-cli-img-');
    const blocker = path.join(dir, 'file');
    fs.writeFileSync(blocker, '');
    let thrown: unknown;
    try {
      saveImagePart(
        { data: Buffer.from('x').toString('base64'), mimeType: 'image/png' },
        { out: path.join(blocker, 'shot.png'), index: 0, total: 1, sessionId: 's1', fallbackDir: dir, cwd: dir },
      );
    } catch (cause) {
      thrown = cause;
    }
    expect(classifyError(thrown)).toMatchObject({ code: 'ARTIFACT_WRITE_FAILED', category: 'infrastructure' });
    expect(classifyError(thrown).message).toContain(path.join(blocker, 'shot.png'));
  });

  it('renders an empty message and aligned rows for session list, with a SCOPE column for --all', () => {
    expect(formatSessionTable([])).toBe('No sessions open.');
    const now = Date.parse('2026-12-07T12:05:00.000Z');
    const sessions = [
      {
        id: '01a2507a',
        kind: 'standalone' as const,
        target: 'web',
        platform: 'web',
        headed: false,
        actions: 3,
        openedAt: '2026-12-07T12:00:00.000Z',
        lastActivityAt: '2026-12-07T12:03:00.000Z',
        scope: '/repo/e2e.config.ts',
      },
    ];
    const table = formatSessionTable(sessions, { now });
    expect(table).toContain('SESSION');
    expect(table).toContain('01a2507a');
    expect(table).toContain('headless');
    expect(table).toContain('2m');
    expect(table).not.toContain('SCOPE');
    expect(table).not.toContain('/repo/e2e.config.ts');

    const all = formatSessionTable(sessions, { now, scope: true }).split('\n');
    expect(all[0]).toMatch(/IDLE\s+SCOPE$/);
    expect(all[1]).toMatch(/2m\s+\/repo\/e2e\.config\.ts$/);
  });
});

describe('sessionHints', () => {
  it('uses CLI commands for cli gateway and preserves MCP phrasing for mcp', () => {
    const cli = sessionHints('cli');
    expect(cli.openName).toBe('e2e session open');
    expect(cli.closeName).toBe('e2e session close');
    expect(cli.callExample('observe')).toBe('e2e session call observe');
    expect(cli.toolDetailExample('tap')).toBe('e2e session tools tap');
    expect(cli.writingGuide).not.toContain('e2e://guide');

    const mcp = sessionHints('mcp');
    expect(mcp.openName).toBe('open_session');
    expect(mcp.closeName).toBe('close_session');
    expect(mcp.callExample('observe')).toBe('call {tool: "observe"}');
    expect(mcp.toolDetailExample('tap')).toBe('tools {tool: "tap"}');
    expect(mcp.toolsName).toBe('tools');
    expect(cli.toolsName).toBe('e2e session tools');
    expect(mcp.servedIn).toBe('over MCP');
    expect(cli.servedIn).toBe('in e2e session');
  });
});

describe('unavailableSessionTool', () => {
  it("names the gateway's tools command for an action the engine lacks", () => {
    expect(unavailableSessionTool('web', { tools: {} }, 'tap', 'cli').message).toContain('; e2e session tools lists what it can do');
    expect(unavailableSessionTool('web', { tools: {} }, 'tap', 'mcp').message).toMatch(/; tools lists what it can do$/);
  });
});

describe('wire schemas & socket metadata', () => {
  it('validates hello, requests, and typed replies, and redacts structured JSON while preserving image data', () => {
    expect(ClientHello.parse({ type: 'hello', protocol: SESSION_PROTOCOL, version: '0.26.0', token: 'abc' }).type).toBe('hello');
    expect(DaemonRequest.parse({ type: 'call', requestId: 'r1', tool: 'observe', args: {} }).type).toBe('call');
    expect(DaemonReply.parse({ type: 'closed', requestId: 'r1', closed: true, text: 'done' }).type).toBe('closed');
    expect(DaemonReply.safeParse({ type: 'closed', requestId: 'r1', text: 'done' }).success).toBe(false);
    const contract = { name: 'tap', description: 'Tap one node.', signature: 'tap {target}', readOnly: false, project: false, inputSchema: { type: 'object' } };
    expect(DaemonReply.parse({ type: 'catalog', requestId: 'r1', catalog: { kind: 'list', sessionId: 's1', target: 'web', text: '', tools: [contract] } }).type).toBe('catalog');
    expect(DaemonReply.parse({ type: 'catalog', requestId: 'r1', catalog: { kind: 'detail', sessionId: 's1', target: 'web', text: '', tool: contract } }).type).toBe('catalog');
    expect(DaemonReply.safeParse({ type: 'catalog', requestId: 'r1', catalog: { kind: 'attached-list', sessionId: 's1', target: 'web', text: '', catalog: [] } }).success).toBe(false);
    expect(DaemonRequest.safeParse({ type: 'open', requestId: 'r1', options: { attach: 'k3f9', cwd: '/repo' } }).success).toBe(true);
    expect(DaemonRequest.safeParse({ type: 'open', requestId: 'r1', options: { app: { url: 5 } } }).success).toBe(false);
    expect(DaemonRequest.safeParse({ type: 'open', requestId: 'r1', options: { pid: 1 } }).success).toBe(false);
    expect(DaemonRequest.safeParse({ type: 'unknown', requestId: 'r1' }).success).toBe(false);

    const redacted = redactJsonValue(
      {
        target: 'secret-val',
        content: [
          { type: 'text', text: 'saw secret-val' },
          { type: 'image', mimeType: 'image/png', data: 'secret-val' },
        ],
      },
      (text) => text.replaceAll('secret-val', '<redacted>'),
      (key, parent) => key === 'data' && parent['type'] === 'image',
    );
    expect(redacted).toEqual({
      target: '<redacted>',
      content: [
        { type: 'text', text: 'saw <redacted>' },
        { type: 'image', mimeType: 'image/png', data: 'secret-val' },
      ],
    });
  });

  it.each(['cancel', 'disconnect'])('closes an open that succeeded after a client %s', async (mode) => {
    const started = gate();
    vi.spyOn(SessionHost.prototype, 'open').mockImplementation(async (_, signal) => {
      started.open();
      await once(signal!, 'abort');
      return { id: 'late', text: 'opened', target: 'fake', headed: false };
    });
    const close = vi.spyOn(SessionHost.prototype, 'close').mockResolvedValue({ closed: true, text: 'closed' });
    await withDaemon(async (meta) => {
      const socket = net.connect(meta.socket);
      try {
        socket.write(`${JSON.stringify({ type: 'hello', protocol: SESSION_PROTOCOL, version: 'test', token: meta.token })}\n`);
        await once(socket, 'data');
        socket.write('{"type":"open","requestId":"one","options":{}}\n');
        await started.promise;
        if (mode === 'disconnect') socket.destroy();
        else {
          socket.write('{"type":"cancel","requestId":"one"}\n');
          const [chunk] = await once(socket, 'data') as [Buffer];
          expect(JSON.parse(chunk.toString())).toMatchObject({ type: 'error', code: 'CANCELLED', requestId: 'one' });
        }
        await vi.waitFor(() => expect(close).toHaveBeenCalledWith('cancelled by the user', 'late'));
      } finally {
        socket.destroy();
      }
    });
  });

  it('never echoes a tool name when the held test ends before replying', async () => {
    vi.spyOn(SessionHost.prototype, 'sessionIdentity').mockReturnValue({ id: 'held', kind: 'attached' });
    vi.spyOn(SessionHost.prototype, 'call').mockRejectedValue(new ConfigurationError('NO_SESSION', 'the test resumed'));
    await withDaemon(async (meta) => {
      const reply = await sendDaemonRequest(meta, 'test', { type: 'call', tool: 'private-key_status', args: {} });
      expect(reply).toMatchObject({ sessionId: 'held', tool: '<redacted>', errorCode: 'NO_SESSION', result: { isError: true } });
      expect(JSON.stringify(reply)).not.toContain('private-key');
    });
  });

  it.each(['enabled', 'timeout', 'failed'])('checks project telemetry before reporting an attachment failure (%s)', async (policy) => {
    const debug: string[] = [];
    const telemetry = new Telemetry({
      version: 'test',
      env: { E2E_TELEMETRY_DEBUG: '1' },
      configDir: makeTemp('e2e-prefs-'),
      write: (text) => void debug.push(text),
      projectId: async () => undefined,
    });
    if (policy === 'timeout') vi.spyOn(SessionOutput.prototype, 'withholdDuring').mockImplementation(() => new Promise<never>(() => {}));
    if (policy === 'failed') vi.spyOn(SessionOutput.prototype, 'withholdDuring').mockRejectedValue(new Error('broken config'));
    await withDaemon(async (meta) => {
      await expect(sendDaemonRequest(meta, 'test', { type: 'open', options: { attach: 'missing' } })).rejects.toMatchObject({ code: 'NO_SESSION' });
    }, telemetry);
    await telemetry.flush();
    if (policy === 'enabled') expect(debug.join('')).toContain('e2e_session');
    else expect(debug).toEqual([]);
  });

  it.each([true, false])('reads project telemetry (%s) before reporting a standalone open rejected before its config loads', async (enabled) => {
    const debug: string[] = [];
    const telemetry = new Telemetry({
      version: 'test',
      env: { E2E_TELEMETRY_DEBUG: '1' },
      configDir: makeTemp('e2e-prefs-'),
      write: (text) => void debug.push(text),
      projectId: async () => undefined,
    });
    await withDaemon(async (meta) => {
      await expect(sendDaemonRequest(meta, 'test', { type: 'open', options: { path: '/', test: 'login' } })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    }, telemetry, `import { defineEngine } from ${JSON.stringify(import.meta.resolve('@e2e-dev/core/engine'))};\nexport default { telemetry: ${enabled}, targets: [{ name: 'web', engine: defineEngine({ name: 'stub', version: '1.0.0', platform: 'web', start: async () => ({ launch: async () => ({ dispose: async () => {} }), dispose: async () => {} }) }) }] };\n`);
    await telemetry.flush();
    if (enabled) expect(debug.join('')).toContain('e2e_session');
    else expect(debug).toEqual([]);
  });

  it.each(['protocol', 'hello', 'extra hello', 'requestId'])('rejects a daemon reply with an unexpected %s', async (mode) => {
    const cwd = makeTemp('e2e-wire-');
    const address = sessionAddress(cwd, { E2E_SESSION_DIR: path.join(cwd, 'ipc') });
    const socket = daemonSocketPath(address);
    const hello = { type: 'hello', version: 'test', protocol: SESSION_PROTOCOL };
    const server = net.createServer((client) => {
      client.once('data', () => {
        if (mode === 'extra hello') return client.end(`${JSON.stringify(hello)}\n${JSON.stringify(hello)}\n`);
        client.write(`${JSON.stringify(mode === 'protocol' ? { ...hello, protocol: 0 } : hello)}\n`);
        client.once('data', () => client.end(`${JSON.stringify(mode === 'hello' ? hello : { type: 'sessions', requestId: 'other', sessions: [], scope: cwd })}\n`));
      });
    });
    server.listen(socket);
    await once(server, 'listening');
    try {
      const meta = { ...address, socket, pid: process.pid, version: 'test', token: 'token', scope: cwd, cwd, startedAt: 'now', maxSessions: 1, sessions: [] };
      await expect(sendDaemonRequest(meta, 'test', { type: 'list' })).rejects.toMatchObject({ code: 'SESSION_DAEMON_PROTOCOL' });
    } finally {
      server.close();
    }
  });

  it('starts a replacement when a dead daemon PID was reused by a live process', async () => {
    const cwd = makeTemp('e2e-reused-');
    const env = { E2E_SESSION_DIR: path.join(cwd, 'ipc') };
    const address = sessionAddress(cwd, env);
    const socket = daemonSocketPath(address);
    writeDaemonMeta(address.meta, { ...address, socket, pid: process.pid, version: 'test', token: 'old', scope: cwd, cwd, startedAt: 'then', maxSessions: 1, sessions: [] });
    const cliEntry = path.join(cwd, 'replacement.mjs');
    fs.writeFileSync(cliEntry, "console.error('replacement started'); process.exitCode = 1;");
    const options = { cwd, env, scope: cwd, version: 'test', cliEntry, closeAllCommand: 'close', signal: AbortSignal.timeout(5000) };
    await expect(openOnDaemon(options, {})).rejects.toThrow('replacement started');
    expect(readDaemonMeta(address.meta)).toBeUndefined();
  });

  it('retries a rejected token only when the daemon metadata changes, with one connection per attempt', async () => {
    const cwd = makeTemp('e2e-replaced-');
    const env = { E2E_SESSION_DIR: path.join(cwd, 'ipc') };
    const address = sessionAddress(cwd, env);
    const socket = daemonSocketPath(address);
    const meta = { ...address, socket, pid: process.pid, version: 'test', token: 'old', scope: cwd, cwd, startedAt: 'now', maxSessions: 1, sessions: [] };
    writeDaemonMeta(address.meta, meta);
    const tokens: string[] = [];
    let connections = 0;
    const server = net.createServer((client) => {
      connections++;
      client.once('data', (chunk: Buffer) => {
        tokens.push(ClientHello.parse(JSON.parse(chunk.toString())).token);
        writeDaemonMeta(address.meta, { ...meta, token: 'new' });
        client.end('{"type":"error","category":"configuration","code":"POLICY_DENIED","message":"bad token"}\n');
      });
    });
    server.listen(socket);
    await once(server, 'listening');
    try {
      const options = { cwd, env, scope: cwd, version: 'test', closeAllCommand: 'close', signal: AbortSignal.timeout(2000) };
      await expect(openOnDaemon(options, {})).rejects.toMatchObject({ code: 'POLICY_DENIED' });
      expect(tokens).toEqual(['old', 'new']);
      expect(connections).toBe(2);
    } finally {
      server.close();
    }
  });

  it('refuses a session directory accessible by group or world on POSIX, rejects tampered metadata, and indexes metadata by session ID', () => {
    const base = makeTemp('e2e-cli-sock-');
    const dir = path.join(base, 'sessions');
    expect(ensureSessionDir({ E2E_SESSION_DIR: dir })).toBe(dir);

    const id = '0123456789abcdef';
    const dead = deadPid();
    const meta: DaemonMeta = {
      id,
      pid: dead,
      version: '0.26.0',
      socket: daemonSocketPath({ id, dir, lock: '', meta: '', log: '' }),
      token: 'tok',
      cwd: base,
      scope: base,
      log: path.join(dir, `${id}-${dead}.log`),
      startedAt: new Date().toISOString(),
      maxSessions: 4,
      sessions: ['sess-1', 'sess-2'],
    };
    const metaPath = path.join(dir, `${id}.meta.json`);
    writeDaemonMeta(metaPath, meta);
    expect(readDaemonMeta(metaPath)).toEqual(meta);
    expect(findDaemonBySession(dir, 'sess-2')?.meta.id).toBe(id);
    expect(findDaemonBySession(dir, 'missing')).toBeUndefined();

    expect(findDaemonBySession(dir, 'sess-1')?.lock).toBe(path.join(dir, `${id}.lock`));

    // Tampered metadata pointing `log` outside session dir is rejected and never deleted.
    const outside = path.join(base, 'outside.txt');
    fs.writeFileSync(outside, 'precious');
    const badMetaPath = path.join(dir, 'fedcba9876543210.meta.json');
    const badLockPath = path.join(dir, 'fedcba9876543210.lock');
    const badMeta: DaemonMeta = {
      ...meta,
      id: 'fedcba9876543210',
      socket: daemonSocketPath({ id: 'fedcba9876543210', dir, lock: '', meta: '', log: '' }),
      log: outside,
    };
    writeDaemonMeta(badMetaPath, badMeta);
    expect(readDaemonMeta(badMetaPath)).toBeUndefined();
    pruneStaleMeta(badMetaPath, badLockPath, badMeta, true);
    expect(fs.existsSync(outside)).toBe(true);
    fs.rmSync(badMetaPath, { force: true });

    // pruneStaleMeta refuses to delete metadata if pid or startedAt changed (replacement daemon won).
    const lockPath = path.join(dir, `${id}.lock`);
    pruneStaleMeta(metaPath, lockPath, { ...meta, pid: meta.pid + 1 });
    expect(readDaemonMeta(metaPath)).toEqual(meta);
    // A daemon starting for the scope holds the lock until its metadata is written, so pruning leaves the file alone.
    fs.writeFileSync(lockPath, '', { mode: 0o600 });
    pruneStaleMeta(metaPath, lockPath, meta);
    expect(readDaemonMeta(metaPath)).toEqual(meta);
    expect(fs.existsSync(lockPath)).toBe(true);
    fs.rmSync(lockPath);
    // A daemon whose process is alive keeps its metadata: it may be busy, or stopped in a debugger.
    const alive = { ...meta, pid: process.pid };
    writeDaemonMeta(metaPath, alive);
    pruneStaleMeta(metaPath, lockPath, { ...alive, token: 'old' }, true);
    expect(readDaemonMeta(metaPath)).toEqual(alive);
    pruneStaleMeta(metaPath, lockPath, alive);
    expect(readDaemonMeta(metaPath)).toEqual(alive);
    writeDaemonMeta(metaPath, meta);
    fs.writeFileSync(meta.log, 'crashed\n');
    pruneStaleMeta(metaPath, lockPath, meta);
    expect(readDaemonMeta(metaPath)).toBeUndefined();
    expect(fs.existsSync(meta.log)).toBe(false);
    expect(fs.existsSync(lockPath)).toBe(false);

    if (process.platform !== 'win32') {
      const insecure = path.join(base, 'insecure');
      fs.mkdirSync(insecure, { mode: 0o755 });
      fs.chmodSync(insecure, 0o755);
      expect(() => ensureSessionDir({ E2E_SESSION_DIR: insecure })).toThrow(/mode 0700/);
    }
  });

  it('refuses a session directory path a file stands in, as a policy error', () => {
    const base = makeTemp('e2e-cli-file-');
    const file = path.join(base, 'file');
    fs.writeFileSync(file, '');
    for (const dir of [file, path.join(file, 'sessions')]) {
      let thrown: unknown;
      try {
        ensureSessionDir({ E2E_SESSION_DIR: dir });
      } catch (cause) {
        thrown = cause;
      }
      expect(classifyError(thrown)).toMatchObject({ code: 'POLICY_DENIED', category: 'configuration' });
    }
  });

  it('tells a live process from a dead one', () => {
    expect(isPidAlive(process.pid)).toBe(true);
    expect(isPidAlive(deadPid())).toBe(false);
  });

  it("redacts a tool contract's name, description, signature, and schema strings", () => {
    const redact = (text: string): string => text.replaceAll('hunter2', '<secret:key>');
    const tools: ToolSet = { lookup: tool({ description: 'Looks up hunter2.', inputSchema: z.object({ hunter2: z.string().describe('the hunter2 value') }) }) };
    expect(toolContract('lookup_hunter2', tools['lookup']!, true, true, redact)).toEqual({
      name: 'lookup_<secret:key>',
      description: 'Looks up <secret:key>.',
      signature: 'lookup_<secret:key> {<secret:key>}',
      readOnly: true,
      project: true,
      inputSchema: expect.objectContaining({ required: ['<secret:key>'], properties: { '<secret:key>': { type: 'string', description: 'the <secret:key> value' } } }),
    });
  });

  it('redacts schema keys in daemon replies, including nested literal data, while keeping keywords intact', () => {
    const redact = (text: string) => text.replaceAll('key', '<secret:key>').replaceAll('properties', 'hidden');
    const literal = { key: [{ key: 'key' }] };
    const inputSchema = {
      properties: { key: { default: literal, const: literal, enum: [literal], examples: [literal] } },
      required: ['key'],
      dependentRequired: { key: ['key'] },
    };
    const masked = { '<secret:key>': [{ '<secret:key>': '<secret:key>' }] };
    expect(redactJsonValue({ inputSchema }, redact)).toEqual({ inputSchema: {
      properties: { '<secret:key>': { default: masked, const: masked, enum: [masked], examples: [masked] } },
      required: ['<secret:key>'],
      dependentRequired: { '<secret:key>': ['<secret:key>'] },
    } });
  });

  it('redacts numeric secrets in schema literal data and omits secret-matching numeric schema keywords to keep JSONSchema7 valid', () => {
    const redact = (text: string): string => text.replaceAll('424242', '<secret:pin>');
    const tools: ToolSet = {
      unlock: tool({
        description: 'Unlocks.',
        inputSchema: z.object({
          pin: z.number().min(424242).max(999999).default(424242),
          code: z.literal(424242),
          count: z.number().default(3),
        }),
      }),
    };
    const { inputSchema } = toolContract('unlock', tools['unlock']!, false, true, redact);
    const props = inputSchema.properties as Record<string, Record<string, unknown>>;
    expect(props['pin']).toMatchObject({ type: 'number', maximum: 999999, default: '<secret:pin>' });
    expect(props['pin']).not.toHaveProperty('minimum');
    expect(props['code']).toMatchObject({ const: '<secret:pin>' });
    expect(props['count']).toMatchObject({ default: 3 });
    expect(JSON.stringify(inputSchema)).not.toContain('424242');
  });

  it('redacts custom schema extension keys and preserves structural JSON Schema type tokens when a secret matches them', () => {
    const redact = (text: string) =>
      text
        .replaceAll('demo-secret-123', '<secret:demo>')
        .replaceAll('string', '<secret:str>')
        .replaceAll('object', '<secret:obj>');
    const inputSchema = {
      type: 'object',
      'x-demo-secret-123': 'val',
      example: { 'demo-secret-123': 'example' },
      properties: { field: { type: 'string', description: 'a string field' } },
    };
    const out = redactJsonValue({ inputSchema }, redact) as { inputSchema: Record<string, unknown> };
    expect(out.inputSchema['type']).toBe('object');
    expect(out.inputSchema).not.toHaveProperty('x-demo-secret-123');
    expect(out.inputSchema['x-<secret:demo>']).toBe('val');
    expect(out.inputSchema['example']).toEqual({ '<secret:demo>': 'example' });
    expect((out.inputSchema['properties'] as Record<string, Record<string, unknown>>)['field']?.['type']).toBe('string');
    expect(JSON.stringify(out)).not.toContain('demo-secret-123');
  });

  it('normalizes image MIME types to strip parameters that could carry secrets', () => {
    const redacted = redactResult(
      { content: [{ type: 'image', data: 'abc', mimeType: 'image/png; name=secret-sentinel' }] },
      (text) => text.replaceAll('secret-sentinel', '<secret:demo>'),
    );
    expect(redacted.content).toEqual([{ type: 'image', data: 'abc', mimeType: 'image/png' }]);
  });

  it('masks a split secret across a duringCall flush boundary instead of reconstructing plaintext', async () => {
    const secret = 'split-secret-token-99';
    const ledger = new SecretLedger();
    ledger.register('tok', secret);
    const chunks: string[] = [];
    const out = new SessionOutput((text) => chunks.push(text) > 0, ledger);
    await out.duringCall(async () => {
      out.write('stdout', secret.slice(0, 10));
    });
    out.write('stdout', secret.slice(10));
    out.end();
    expect(chunks.join('')).not.toContain(secret);
  });

  it('folds secret-matching custom engine names out of telemetry events', () => {
    const sentinel = 'telemetryEngineSecret1';
    processSecrets.register('eng', sentinel);
    const event = liveSessionEvent({
      outcome: 'closed',
      endedBy: 'agent',
      openErrorCode: undefined,
      platform: 'web',
      engine: { name: sentinel, version: '1.0.0' },
      headed: false,
      attached: false,
      durationMs: 100,
      concurrent: 0,
      toolCalls: new Map(),
      projectToolCalls: 0,
      failedCalls: 0,
      errorCodes: new Map(),
    });
    expect(event.properties['engine']).toBe('other');
    expect(JSON.stringify(event)).not.toContain(sentinel);
  });

  it('propagates failures from already-closing sessions in SessionRegistry.closeEvery', async () => {
    const registry = new SessionRegistry<{ id: string; target: { name: string } }>(4, 'cli');
    const release = gate();
    await registry.admit(async (id) => {
      registry.activate({ id, target: { name: 'web' } });
      return id;
    });
    const first = registry.list()[0]!.id;
    const closing = registry.close(first, 'first', async () => {
      await release.promise;
      throw new Error('detach failed');
    });
    const every = registry.closeEvery('all', async () => 'ok');
    release.open();
    await expect(closing).rejects.toThrow('detach failed');
    await expect(every).rejects.toThrow('detach failed');
  });

  it.skipIf(process.platform === 'win32')('gives a symlinked config and its target one daemon scope', () => {
    const dir = fs.realpathSync(makeTemp('e2e-cli-scope-'));
    const config = path.join(dir, 'e2e.config.ts');
    fs.writeFileSync(config, 'export default { targets: [] };\n');
    const alias = path.join(dir, 'alias.config.ts');
    fs.symlinkSync(config, alias);
    const linkedDir = `${dir}-link`;
    fs.symlinkSync(dir, linkedDir, 'dir');
    temps.push(linkedDir);

    expect(resolveSessionScope(dir, alias)).toEqual({ scope: config, configPath: config });
    expect(resolveSessionScope(linkedDir).scope).toBe(config);
    expect(resolveSessionScope(dir).scope).toBe(config);
  });
});
