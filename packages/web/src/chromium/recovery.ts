import { callAborted, EngineError } from '@e2e-dev/core/engine';
import { CLOSED_SHADOW_ROOTS_KEY, REGISTRY_KEY } from '@e2e-dev/dom';
import type { Protocol } from 'devtools-protocol';
import type { CdpTarget } from '../browser-connection.ts';
import { withConnectionBudget, type ConnectionBudget } from '../operation-budget.ts';
import type { Connection, Session } from './cdp/connection.ts';
import { connectChromium, type LaunchedChromium } from './launch.ts';

export type CdpEndpointResolver = (signal: AbortSignal) => string | CdpTarget | Promise<string | CdpTarget>;

export interface CdpTargetIdentity {
  readonly targetId: string;
  readonly browserContextId?: string;
  readonly openerId?: string;
}

export interface CdpPersistentIdentity {
  readonly contextId: string;
  readonly target?: CdpTargetIdentity;
  readonly otherTargetIds?: readonly string[];
}

export interface CdpSessionBinding {
  readonly browser: LaunchedChromium;
  readonly contextId: string;
  readonly targetId?: string;
  readonly identity: CdpPersistentIdentity;
}

/** Never substitute a new context or document when recovery cannot prove its identity. */
function recoveryFailed(detail: string): EngineError {
  return new EngineError('ENGINE_FAILURE', `CDP recovery failed: ${detail}`, { retryable: false });
}

/** A surviving document would otherwise hand out the previous connection's node ids on its next read. */
function recoverDocument(shadowKey: string, registryKey: string): boolean {
  if (!(Symbol.for(shadowKey) in globalThis)) return false;
  const refs = Reflect.get(globalThis, Symbol.for(registryKey)) as Map<string, WeakRef<Element>> | undefined;
  if (refs === undefined) return true;
  const stamp = Symbol.for('e2e.observation.ref');
  for (const [id, ref] of refs) {
    const element = ref.deref();
    if (element && Reflect.get(element, stamp) === id && !Reflect.deleteProperty(element, stamp)) throw new Error('node id is locked');
  }
  refs.clear();
  return true;
}

/** Checks each document's main world, including frames running in other renderer processes. */
async function verifyFrames(connection: Connection, session: Session): Promise<void> {
  const worlds = new Map<string, string>();
  const children: Session[] = [];
  session.on('Target.attachedToTarget', ({ sessionId, targetInfo }) => {
    if (targetInfo.type === 'iframe') children.push(connection.session(sessionId));
  });
  session.on('Runtime.executionContextCreated', ({ context }) => {
    const data = context.auxData as { isDefault?: boolean; frameId?: string } | undefined;
    if (data?.isDefault && data.frameId !== undefined) worlds.set(data.frameId, context.uniqueId);
  });
  await Promise.all([
    session.send('Runtime.enable'),
    session.send('Target.setAutoAttach', {
      autoAttach: true, flatten: true, waitForDebuggerOnStart: false, filter: [{ type: 'iframe' }],
    }),
  ]);
  const { frameTree } = await session.send('Page.getFrameTree');
  const check = async ({ frame, childFrames }: Protocol.Page.FrameTree): Promise<void> => {
    const uniqueContextId = worlds.get(frame.id);
    const tracked = uniqueContextId !== undefined && await session.send('Runtime.evaluate', {
      uniqueContextId, expression: `(${recoverDocument.toString()})(${JSON.stringify(CLOSED_SHADOW_ROOTS_KEY)}, ${JSON.stringify(REGISTRY_KEY)})`,
    });
    if (tracked && tracked.exceptionDetails) throw recoveryFailed('the document could not clear stale node references');
    if (!tracked || tracked.result.value !== true) {
      throw recoveryFailed('closed shadow root tracking is unavailable after a document changed while disconnected; locators and secure-field masks need it');
    }
    await Promise.all((childFrames ?? []).map(check));
  };
  await Promise.all([check(frameTree), ...children.map((child) => verifyFrames(connection, child))]);
}

/** Resolves and verifies the dedicated browser before transferring ownership of the socket. */
export function attachPersistentChromium(
  resolve: CdpEndpointResolver,
  budget: ConnectionBudget,
  previous?: CdpPersistentIdentity,
): Promise<CdpSessionBinding> {
  return withConnectionBudget(budget, 'CDP connection', async (remaining) => {
    const { signal } = remaining();
    const resolved = await resolve(signal);
    const endpoint = typeof resolved === 'string' ? { endpoint: resolved } : resolved;
    if (typeof endpoint?.endpoint !== 'string' || endpoint.endpoint.trim() === '') throw recoveryFailed('the endpoint is empty');
    const browser = await connectChromium(endpoint, remaining());
    const { connection } = browser;
    const { root } = connection;
    const detach = () => connection.close();
    signal.addEventListener('abort', detach, { once: true });
    try {
      if (signal.aborted) throw callAborted(signal, 'CDP connection');
      const { browserContextIds, defaultBrowserContextId: contextId } = await root.send('Target.getBrowserContexts');
      if (browserContextIds.length > 0) throw recoveryFailed('the remote browser must contain only its dedicated default context');
      if (!contextId) throw recoveryFailed('the default context identity is unavailable');
      if (previous !== undefined && contextId !== previous.contextId) throw recoveryFailed('reconnectEndpoint returned a different browser');
      if (previous?.target === undefined) return { browser, contextId, identity: { contextId } };
      const { targetInfos } = await root.send('Target.getTargets');
      const found = targetInfos.find((info) => info.type === 'page' && info.targetId === previous.target?.targetId);
      if (found === undefined) throw recoveryFailed('the original page no longer exists');
      const { targetId, browserContextId, openerId } = found;
      if (browserContextId !== previous.target.browserContextId || (browserContextId !== undefined && browserContextId !== contextId)) {
        throw recoveryFailed('the original page belongs to a different context');
      }
      // A background tab may have closed. Never inspect a page another client opened in its place.
      const owned = new Set([targetId, ...previous.otherTargetIds ?? []]);
      const pages = targetInfos.filter((info) => info.type === 'page' && owned.has(info.targetId));
      await Promise.all(pages.map(async (page) => {
        if (page.browserContextId !== browserContextId) throw recoveryFailed('a page belongs to a different context');
        const { sessionId } = await root.send('Target.attachToTarget', { targetId: page.targetId, flatten: true });
        try {
          await verifyFrames(connection, connection.session(sessionId));
        } finally {
          await root.send('Target.detachFromTarget', { sessionId }).catch(() => undefined);
        }
      }));
      remaining();
      const target = {
        targetId, ...(browserContextId === undefined ? {} : { browserContextId }), ...(openerId === undefined ? {} : { openerId }),
      };
      return { browser, contextId, targetId, identity: { contextId, target } };
    } catch (cause) {
      await browser.close().catch(() => undefined);
      throw cause;
    } finally {
      signal.removeEventListener('abort', detach);
    }
  });
}
