import { mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { uuidv7 } from '@e2e-dev/core/lib/internal/ids';
import { connectHeldTest } from '../../src/session/step-attachment.ts';
import { AttachHello, AttachRequest, type AttachReply } from '../../src/run/step-attachment-wire.ts';
import { parseLine, readSocketLines, stepAddress } from '../../src/run/step-socket.ts';

const OPENING: Extract<AttachReply, { type: 'opening' }>['opening'] = {
  target: 'fake',
  platform: 'fake',
  engine: { name: 'fake', version: '1.0.0' },
  headed: false,
  projectTools: [],
  summary: '',
  catalog: [],
  tools: [],
  observation: '',
};

describe('connectHeldTest', () => {
  const cleanups: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
  });

  it('gives up on a run that never acknowledges detach, fails the detach, and closes the socket', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'e2e-detach-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const peerClosed: Promise<unknown>[] = [];
    // Opens the attachment, then stays silent: a run stuck before it can reply to detach.
    const server = net.createServer((socket) => {
      peerClosed.push(once(socket, 'close'));
      readSocketLines(socket, (line) => {
        const hello = parseLine(line, AttachHello);
        if (hello !== undefined) {
          socket.write(`${JSON.stringify(hello)}\n`);
          return true;
        }
        if (parseLine(line, AttachRequest)?.type === 'attach') {
          socket.write(`${JSON.stringify({ type: 'opening', opening: OPENING } satisfies AttachReply)}\n`);
        }
        return true;
      });
    });
    server.listen(stepAddress(dir).socket);
    await once(server, 'listening');
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));

    const attachment = await connectHeldTest(dir, '0.0.0', 'mcp', 'held', uuidv7(), new AbortController().signal, () => undefined);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const detached = attachment.detach();
    const settled = detached.then(() => 'resolved', (error: unknown) => error);
    await vi.advanceTimersByTimeAsync(59_000);
    expect(attachment.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    // A close without the run's reply is no clean close: the session's close reports it.
    expect(await settled).toMatchObject({ code: 'NO_SESSION', message: expect.stringContaining('did not acknowledge detach within 60 s') });
    await expect(attachment.detach()).rejects.toMatchObject({ code: 'NO_SESSION' });
    expect(attachment.signal.reason).toMatchObject({ code: 'NO_SESSION', message: expect.stringContaining('did not acknowledge detach') });
    vi.useRealTimers();
    await Promise.all(peerClosed);
  });
});
