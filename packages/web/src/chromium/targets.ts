/**
 * Which handle each page of a browser belongs to. The browser session
 * auto-attaches to every page target and holds each new one before it runs
 * (`waitForDebuggerOnStart`), so the handle whose browser context it is sets
 * the page up (its init scripts, emulation, routes, app log) before the
 * page's first document runs: a tab the engine opens, and one the app opens.
 * A page no handle owns runs at once and is let go.
 */

import type { Protocol } from 'devtools-protocol';
import type { Connection } from './cdp/connection.ts';

/** What a handle does with each page of its browser context as it attaches. */
type AttachHandler = (event: Protocol.Target.AttachedToTargetEvent) => void;

const routers = new WeakMap<Connection, TargetRouter>();

/** Lets a held target run and detaches from it; never throws. */
export function releaseTarget(connection: Connection, sessionId: string): void {
  void connection.session(sessionId).send('Runtime.runIfWaitingForDebugger').catch(() => undefined);
  void connection.root.send('Target.detachFromTarget', { sessionId }).catch(() => undefined);
}

export class TargetRouter {
  private readonly owners = new Map<string, AttachHandler>();
  private readonly background = new Map<Promise<Protocol.Target.CreateTargetResponse>, { contextId: string | undefined; accept: AttachHandler }>();
  private enabled: Promise<void> | undefined;

  private constructor(private readonly connection: Connection) {
    connection.root.on('Target.attachedToTarget', (event) => void this.route(event));
  }

  /** The one router of a connection. */
  static of(connection: Connection): TargetRouter {
    let router = routers.get(connection);
    if (router === undefined) {
      router = new TargetRouter(connection);
      routers.set(connection, router);
    }
    return router;
  }

  /** Hands every page of `browserContextId` that attaches from now on to `handler`; returns the release. */
  own(browserContextId: string, handler: AttachHandler): () => void {
    const owner = this.owners.get(browserContextId);
    if (owner !== undefined && owner !== handler) throw new Error('browser context already has an owner');
    this.owners.set(browserContextId, handler);
    return () => {
      if (this.owners.get(browserContextId) === handler) this.owners.delete(browserContextId);
    };
  }

  /** Turns auto-attach on, once per connection: every page already open attaches now, each new one as it opens. */
  enable(): Promise<void> {
    this.enabled ??= this.connection.root.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }).catch((cause: unknown) => {
      this.enabled = undefined;
      throw cause;
    });
    return this.enabled;
  }

  /** Match even when the attachment arrives before the createTarget reply. */
  claimBackground(contextId: string | undefined, created: Promise<Protocol.Target.CreateTargetResponse>, accept: AttachHandler): () => void {
    this.background.set(created, { contextId, accept });
    return () => void this.background.delete(created);
  }

  private async route(event: Protocol.Target.AttachedToTargetEvent): Promise<void> {
    const { targetInfo, sessionId } = event;
    // The session exists before anything else of it arrives, so none of its events is dropped.
    this.connection.session(sessionId);
    if (targetInfo.type === 'page') {
      for (const [created, { contextId, accept }] of this.background) {
        if (contextId !== undefined && contextId !== targetInfo.browserContextId) continue;
        if ((await created.catch(() => undefined))?.targetId !== targetInfo.targetId) continue;
        if (this.background.has(created)) accept(event);
        else releaseTarget(this.connection, sessionId);
        return;
      }
    }
    const owner = (targetInfo.type === 'page' || targetInfo.type === 'service_worker') && targetInfo.browserContextId !== undefined ? this.owners.get(targetInfo.browserContextId) : undefined;
    if (owner === undefined) {
      releaseTarget(this.connection, sessionId);
      return;
    }
    try {
      owner(event);
    } catch {
      releaseTarget(this.connection, sessionId);
    }
  }
}
