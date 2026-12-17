import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launch } from '@e2e-dev/core';
import { afterEach, expect, it, vi } from 'vitest';
import { mobile } from '../../src/engine-entry.ts';
import { unstable_deviceSession } from '../../src/tools.ts';

afterEach(() => vi.unstubAllEnvs());

it.each([
  { command: 'install', options: {} },
  { command: 'reinstall', options: { reinstall: true } },
])('lets the leased daemon resolve an absolute build path for $command', async ({ command, options }) => {
  vi.stubEnv('AGENT_DEVICE_DAEMON_TRANSPORT', 'http');
  vi.stubEnv('AGENT_DEVICE_DAEMON_AUTH_TOKEN', undefined);

  const cwd = mkdtempSync(join(tmpdir(), 'e2e-mobile-install-'));
  const runnerBuild = join(cwd, 'runner.apk');
  const daemonBuild = join(cwd, 'daemon.apk');
  const app = 'com.example.app';
  const deviceId = 'emulator-5554';
  const uploads: Buffer[] = [];
  const installs: { command: string; positionals: string[]; meta: { uploadedArtifactId?: string } }[] = [];

  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks);
    response.setHeader('content-type', 'application/json');
    if (request.url === '/upload') {
      uploads.push(body);
      response.end(JSON.stringify({ ok: true, uploadId: 'runner-build' }));
      return;
    }
    if (request.url !== '/rpc') {
      response.end(JSON.stringify({ ok: true, capabilities: ['android-dp-coordinates'] }));
      return;
    }
    const { id, params }: { id: string; params: (typeof installs)[number] } = JSON.parse(body.toString());
    const installing = params.command === 'install' || params.command === 'reinstall';
    if (installing) installs.push(params);
    const data = installing
      ? { app, appPath: params.positionals.at(-1), platform: 'android', package: app, identifiers: { package: app } }
      : { device: { id: deviceId, serial: deviceId, platform: 'android', name: 'Scripted device', booted: true } };
    response.end(JSON.stringify({ jsonrpc: '2.0', id, result: { ok: true, data } }));
  });
  const device = {
    name: 'scripted daemon',
    async acquire() {
      const { port } = server.address() as AddressInfo;
      return { id: 'leased-device', deviceId, daemon: { baseUrl: `http://127.0.0.1:${port}` } };
    },
    async release() {},
  };

  const buildContents = 'runner build bytes';
  try {
    writeFileSync(runnerBuild, buildContents);
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject).listen(0, '127.0.0.1', resolve);
    });
    await using context = await launch(mobile({ platform: 'android', device }), {
      app: { bundleId: app, appPath: runnerBuild }, cwd, timeout: 5000,
    });

    await expect(context.app.install('')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(context.app.install('daemon.apk', options)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(installs).toEqual([]);
    expect(uploads).toEqual([]);

    const installed = { app, bundleId: app };
    await expect(context.app.install()).resolves.toEqual(installed);
    await expect(context.app.install('runner.apk', options)).resolves.toEqual(installed);
    expect(installs.map((request) => [request.command, request.positionals.at(-1), request.meta.uploadedArtifactId])).toEqual([
      ['install', runnerBuild, 'runner-build'],
      [command, runnerBuild, 'runner-build'],
    ]);
    expect(uploads.map(String)).toEqual([buildContents, buildContents]);

    await expect(context.app.install(daemonBuild, options)).resolves.toEqual(installed);
    expect(installs[2]).toMatchObject({
      command,
      positionals: command === 'reinstall' ? [app, daemonBuild] : [daemonBuild],
    });
    expect(installs[2]?.meta.uploadedArtifactId).toBeUndefined();
    expect(uploads).toHaveLength(2);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(cwd, { recursive: true, force: true });
  }
});

type DaemonRequest = { readonly command: string; readonly meta: { readonly coordinateUnit?: string } };

/** A daemon on 127.0.0.1 that reports `capabilities` in its health check, records every command, and answers each with a booted device of `platform`. */
async function scriptedDaemon(capabilities: readonly string[], platform: 'android' | 'ios' = 'android') {
  const deviceId = platform === 'android' ? 'emulator-5554' : 'scripted-udid';
  const requests: DaemonRequest[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    response.setHeader('content-type', 'application/json');
    if (request.url !== '/rpc') {
      response.end(JSON.stringify({ ok: true, capabilities }));
      return;
    }
    const { id, params }: { id: string; params: DaemonRequest } = JSON.parse(Buffer.concat(chunks).toString());
    requests.push(params);
    const data = { device: { id: deviceId, ...(platform === 'android' ? { serial: deviceId } : {}), platform, name: 'Scripted device', booted: true } };
    response.end(JSON.stringify({ jsonrpc: '2.0', id, result: { ok: true, data } }));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject).listen(0, '127.0.0.1', resolve);
  });
  const device = {
    name: 'scripted daemon',
    async acquire() {
      const { port } = server.address() as AddressInfo;
      return { id: 'leased-device', deviceId, daemon: { baseUrl: `http://127.0.0.1:${port}` } };
    },
    async release() {},
  };
  return {
    device,
    requests,
    async [Symbol.asyncDispose]() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

it('fails to start an Android target on a daemon older than agent-device 0.21.47 as a configuration error, naming the upgrade and coordinates: px', async () => {
  vi.stubEnv('AGENT_DEVICE_DAEMON_TRANSPORT', 'http');
  vi.stubEnv('AGENT_DEVICE_DAEMON_AUTH_TOKEN', undefined);
  await using daemon = await scriptedDaemon([]);

  await expect(launch(mobile({ platform: 'android', device: daemon.device }), { app: { bundleId: 'com.example.app' }, timeout: 5000 })).rejects.toMatchObject({
    category: 'configuration',
    code: 'UNSUPPORTED_CAPABILITY',
    message: expect.stringContaining(
      "the agent-device daemon doesn't convert Android coordinates to density-independent pixels (dp). Upgrade the daemon to agent-device 0.21.47 or newer, or use physical pixels with mobile({ platform: 'android', coordinates: 'px' })",
    ),
  });
  expect(daemon.requests).toEqual([]);
});

it.each([
  { coordinates: 'dp', sent: 'density-independent pixels', daemon: 'converts them to dp', capabilities: ['android-dp-coordinates'], unit: 'dp' },
  { coordinates: 'px', sent: 'physical pixels', daemon: 'converts them to dp', capabilities: ['android-dp-coordinates'], unit: undefined },
  { coordinates: 'px', sent: 'physical pixels', daemon: 'is older than agent-device 0.21.47', capabilities: [], unit: undefined },
] as const)(
  'sends every Android command in $sent with coordinates: $coordinates, through context.unstable_raw and unstable_deviceSession() too, on a daemon that $daemon',
  async ({ coordinates, capabilities, unit }) => {
    vi.stubEnv('AGENT_DEVICE_DAEMON_TRANSPORT', 'http');
    vi.stubEnv('AGENT_DEVICE_DAEMON_AUTH_TOKEN', undefined);
    await using daemon = await scriptedDaemon(capabilities);
    const engine = mobile({ platform: 'android', device: daemon.device, coordinates });
    await using context = await launch(engine, { app: { bundleId: 'com.example.app' }, timeout: 5000 });

    for (const raw of [context.unstable_raw, unstable_deviceSession(engine)]) {
      await raw.client.apps.list(raw.selection);
    }

    expect(daemon.requests.map((request) => request.command).slice(-2)).toEqual(['apps', 'apps']);
    expect(daemon.requests.map((request) => request.meta.coordinateUnit)).toEqual(daemon.requests.map(() => unit));
  },
);

it('sends every iOS command in points, with no coordinate unit, on a daemon that converts Android coordinates to dp', async () => {
  vi.stubEnv('AGENT_DEVICE_DAEMON_TRANSPORT', 'http');
  vi.stubEnv('AGENT_DEVICE_DAEMON_AUTH_TOKEN', undefined);
  await using daemon = await scriptedDaemon(['android-dp-coordinates'], 'ios');
  await using context = await launch(mobile({ platform: 'ios', device: daemon.device }), { app: { bundleId: 'com.example.app' }, timeout: 5000 });

  await context.unstable_raw.client.apps.list(context.unstable_raw.selection);

  expect(daemon.requests.map((request) => request.command)).toContain('boot');
  expect(daemon.requests.map((request) => request.meta.coordinateUnit)).toEqual(daemon.requests.map(() => undefined));
});
