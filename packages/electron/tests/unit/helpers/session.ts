/** A protocol session whose other end the test plays. */

import { Connection, type Session } from '../../../src/cdp/connection.ts';

/** A session that answers each command at once with what `answer` returns for its method and params, an empty result by default. */
export function answeringSession(answer: (method: string, params: Record<string, unknown>) => object = () => ({})): Session {
  let receive: (message: string) => void = () => undefined;
  const connection = new Connection({
    send: (message) => {
      const { id, method, params = {} }: { readonly id: number; readonly method: string; readonly params?: Record<string, unknown> } = JSON.parse(message);
      const result = answer(method, params);

      queueMicrotask(() => receive(JSON.stringify({ id, result })));
    },
    onMessage: (handler) => {
      receive = handler;
    },
    onClose: () => undefined,
    close: () => undefined,
  });

  return connection.session('S1');
}
