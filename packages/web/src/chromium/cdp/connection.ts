import type { Readable, Writable } from 'node:stream';
import { debuglog } from 'node:util';
import type { ProtocolMapping } from 'devtools-protocol/types/protocol-mapping.js';

const debugCdp = debuglog('e2e:cdp');

type Commands = ProtocolMapping.Commands;
type Events = ProtocolMapping.Events;

/** A protocol command's failure: the method that failed and the protocol's own error code. */
export class ProtocolError extends Error {
  readonly method: string;
  readonly code: number | undefined;

  constructor(method: string, message: string, code?: number) {
    super(`${method}: ${message}`);
    this.name = 'ProtocolError';
    this.method = method;
    this.code = code;
  }
}

/** Carries whole protocol messages in both directions. */
export interface Transport {
  send(message: string): void;
  onMessage(handler: (message: string) => void): void;
  onClose(handler: () => void): void;
  close(): void;
}

/** Chromium's debugging pipe carries NUL-terminated UTF-8 messages, independent of stream chunk boundaries. */
export function pipeTransport(input: Readable, output: Writable): Transport {
  const messages: ((message: string) => void)[] = [];
  const closes: (() => void)[] = [];
  let buffered = '';
  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    buffered = '';
    input.destroy();
    output.destroy();
    for (const handler of closes) handler();
  };
  input.setEncoding('utf8');
  input.on('data', (chunk: string) => {
    let start = 0;
    for (let end = chunk.indexOf('\0'); end !== -1; end = chunk.indexOf('\0', start)) {
      const message = buffered + chunk.slice(start, end);
      buffered = '';
      for (const handler of messages) handler(message);
      if (closed) return;
      start = end + 1;
    }
    buffered += chunk.slice(start);
  });
  input.on('end', close);
  input.on('close', close);
  input.on('error', close);
  output.on('close', close);
  output.on('error', close);
  return {
    send(message) {
      if (closed) throw new Error('connection closed');
      output.write(`${message}\0`);
    },
    onMessage: (handler) => void messages.push(handler),
    onClose: (handler) => void closes.push(handler),
    close,
  };
}

interface Message {
  readonly id?: number;
  readonly method?: string;
  readonly params?: unknown;
  readonly result?: unknown;
  readonly error?: { readonly code?: number; readonly message: string };
  readonly sessionId?: string;
}

interface Pending {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly method: string;
  readonly sessionId: string;
}

/** One message off the wire, or undefined for one that is not a protocol message. */
function readMessage(raw: string): Message | undefined {
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const { id, method, params, result, error, sessionId } = parsed as Record<string, unknown>;
  const failure = typeof error === 'object' && error !== null ? (error as Record<string, unknown>) : undefined;
  return {
    ...(typeof id === 'number' ? { id } : {}),
    ...(typeof method === 'string' ? { method } : {}),
    ...(typeof sessionId === 'string' ? { sessionId } : {}),
    params,
    result,
    ...(failure === undefined ? {} : { error: { message: String(failure['message']), ...(typeof failure['code'] === 'number' ? { code: failure['code'] } : {}) } }),
  };
}

/**
 * One connection. Sessions are flat (`Target.attachToTarget` with
 * `flatten: true`): every target's traffic shares the transport and is
 * routed by its session id.
 */
export class Connection {
  /** The session of the endpoint itself: the browser. */
  readonly root: Session;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly sessions = new Map<string, Session>();
  private closed = false;
  private readonly closeListeners = new Set<() => void>();

  constructor(private readonly transport: Transport) {
    this.root = new Session(this, '');
    transport.onMessage((raw) => {
      let message: Message | undefined;
      try {
        message = readMessage(raw);
      } catch {
        // A frame that is not JSON means the stream is out of step, and no later answer can be trusted.
        this.close();
        return;
      }
      if (message !== undefined) this.dispatch(message);
    });
    transport.onClose(() => this.handleClose());
  }

  /** The session of an attached target, by the id `Target.attachToTarget` answered with. */
  session(sessionId: string): Session {
    if (sessionId === '') return this.root;
    let session = this.sessions.get(sessionId);
    if (session === undefined) {
      session = new Session(this, sessionId);
      this.sessions.set(sessionId, session);
    }
    return session;
  }

  /** Whether the transport has gone away. */
  isClosed(): boolean {
    return this.closed;
  }

  /** Subscribes to disconnection, including one that already happened. */
  onClose(handler: () => void): () => void {
    if (this.closed) handler();
    else this.closeListeners.add(handler);
    return () => void this.closeListeners.delete(handler);
  }

  /** Assigns a connection-wide id before handing the command to the transport. */
  send(method: string, params: unknown, sessionId: string): Promise<unknown> {
    if (this.closed) return Promise.reject(new ProtocolError(method, 'connection closed'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method, sessionId });
      try {
        this.transport.send(JSON.stringify({ id, method, params: params ?? {}, ...(sessionId === '' ? {} : { sessionId }) }));
      } catch (cause) {
        this.pending.delete(id);
        reject(cause);
      }
    });
  }

  /** Closes the transport; every pending command fails. */
  close(): void {
    if (this.closed) return;
    try {
      this.transport.close();
    } finally {
      this.handleClose();
    }
  }

  /** Routes replies by command id and events by session. */
  private dispatch(message: Message): void {
    if (this.closed) return;
    if (message.id !== undefined) {
      const pending = this.pending.get(message.id);
      if (pending === undefined) return;
      this.pending.delete(message.id);
      if (message.error !== undefined) pending.reject(new ProtocolError(pending.method, message.error.message, message.error.code));
      else pending.resolve(message.result ?? {});
      return;
    }
    if (message.method === undefined) return;
    const session = message.sessionId === undefined ? this.root : this.sessions.get(message.sessionId);
    if (message.method === 'Target.detachedFromTarget') {
      const id = (message.params as { sessionId?: unknown } | undefined)?.sessionId;
      if (typeof id === 'string') this.detachSession(id);
    }
    session?.emit(message.method, message.params ?? {});
  }

  /** Drops a detached session. The browser never answers its pending commands, so they fail here rather than hang. */
  detachSession(sessionId: string): void {
    if (sessionId === '') return;
    const session = this.sessions.get(sessionId);
    this.sessions.delete(sessionId);
    for (const [id, pending] of this.pending) {
      if (pending.sessionId !== sessionId) continue;
      this.pending.delete(id);
      pending.reject(new ProtocolError(pending.method, 'session detached'));
    }
    session?.markDetached();
  }

  /** Rejects outstanding work before reporting the disconnect. */
  private handleClose(): void {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.pending.values()) pending.reject(new ProtocolError(pending.method, 'connection closed'));
    this.pending.clear();
    for (const session of this.sessions.values()) session.markDetached();
    this.sessions.clear();
    this.root.markDetached();
    for (const handler of this.closeListeners) handler();
    this.closeListeners.clear();
  }
}

/** One flat protocol session: the endpoint itself (an empty id) or an attached target. */
export class Session {
  private detached = false;
  private readonly waiters = new Set<(error: Error) => void>();
  private readonly detachHandlers = new Set<() => void>();
  private readonly listeners = new Map<string, Set<(params: never) => void>>();

  constructor(
    private readonly connection: Connection,
    readonly sessionId: string,
  ) {}

  /** Sends a command in this session. */
  send<M extends keyof Commands>(method: M, ...params: Commands[M]['paramsType']): Promise<Commands[M]['returnType']> {
    if (this.connection.isClosed()) return Promise.reject(new ProtocolError(method, 'connection closed'));
    if (this.detached) return Promise.reject(new ProtocolError(method, 'session detached'));
    return this.connection.send(method, params[0], this.sessionId) as Promise<Commands[M]['returnType']>;
  }

  /** Listens for a protocol event of this session; returns the unsubscribe. */
  on<E extends keyof Events>(event: E, handler: (params: Events[E][0]) => void): () => void {
    if (this.detached || this.connection.isClosed()) return () => undefined;
    let handlers = this.listeners.get(event);
    if (handlers === undefined) {
      handlers = new Set();
      this.listeners.set(event, handlers);
    }
    handlers.add(handler);
    return () => this.off(event, handler);
  }

  /** Unsubscribes a listener previously registered with on. */
  off<E extends keyof Events>(event: E, handler: (params: Events[E][0]) => void): void {
    this.listeners.get(event)?.delete(handler);
  }

  /** Waits for the first matching event, failing if the session goes away. */
  once<E extends keyof Events>(event: E, predicate?: (params: Events[E][0]) => boolean): Promise<Events[E][0]> {
    return new Promise((resolve, reject) => {
      if (this.detached || this.connection.isClosed()) {
        reject(new ProtocolError(event, this.connection.isClosed() ? 'connection closed' : 'session detached'));
        return;
      }
      this.waiters.add(reject);
      const off = this.on(event, (params) => {
        try {
          if (predicate !== undefined && !predicate(params)) return;
          resolve(params);
        } catch (cause) {
          reject(cause);
        }
        off();
        this.waiters.delete(reject);
      });
    });
  }

  /** Runs `handler` once the session detaches, at once when it already has; returns the unsubscribe. */
  onDetach(handler: () => void): () => void {
    if (this.detached || this.connection.isClosed()) {
      handler();
      return () => undefined;
    }
    this.detachHandlers.add(handler);
    return () => void this.detachHandlers.delete(handler);
  }

  /** Delivers an event to the subscribers present at dispatch. */
  emit(event: string, params: unknown): void {
    const listeners = [...(this.listeners.get(event) ?? [])];
    for (const handler of listeners) {
      try {
        (handler as (params: unknown) => void)(params);
      } catch (cause) {
        // A subscriber must not interrupt delivery to other listeners or the next protocol message.
        debugCdp('CDP event listener for %s threw: %O', event, cause);
      }
    }
  }

  /** Ends the session and releases listeners and pending event waits. */
  markDetached(): void {
    for (const reject of this.waiters) reject(new ProtocolError('event', this.connection.isClosed() ? 'connection closed' : 'session detached'));
    this.waiters.clear();
    this.detached = true;
    this.listeners.clear();
    const handlers = [...this.detachHandlers];
    this.detachHandlers.clear();
    for (const handler of handlers) {
      try {
        handler();
      } catch {
        // A listener that throws must not keep the others from learning the session went away.
      }
    }
  }
}
