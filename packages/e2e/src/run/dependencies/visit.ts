/**
 * Walks a parsed program with handlers for the node types they name, as
 * oxc's `Visitor` does, through one `Visitor` per set of handler names.
 */

import type { Program, VisitorObject } from 'oxc-parser';
import { oxcParser } from '../../config/typescript.ts';

/** The `Visitor` for one set of handler names, with the handlers of the walk in progress, if any. */
type SharedVisitor = {
  readonly visitor: InstanceType<ReturnType<typeof oxcParser>['Visitor']>;
  current: VisitorObject | undefined;
};

// FIXME: oxc-parser 0.163.0 caches the handlers of every `Visitor` it
// constructs in a module-level cache it never clears, so a `Visitor` per
// walk keeps each walk's closures, and all they capture, for the life of
// the process. Each set of handler names gets one `Visitor` instead, whose
// handlers forward to those of the walk in progress, and the walk's own
// handlers are let go when it ends. The call sites have a fixed set of
// handler names, so this holds a fixed number of visitors.
const visitors = new Map<string, SharedVisitor>();

/** Walks `program`, calling each handler of `handlers` for the nodes its name matches, as `new Visitor(handlers).visit(program)` does. */
export function visit(program: Program, handlers: VisitorObject): void {
  const names = Object.keys(handlers).toSorted();
  const key = names.join('\0');
  let shared = visitors.get(key);

  if (shared === undefined) {
    const created: { current: VisitorObject | undefined } = { current: undefined };

    const forward = (name: string) => (node: unknown): void => {
      const handler: unknown = created.current === undefined ? undefined : Reflect.get(created.current, name);

      if (typeof handler === 'function') {
        Reflect.apply(handler, undefined, [node]);
      }
    };

    const forwarding: VisitorObject = Object.fromEntries(names.map((name) => [name, forward(name)]));
    shared = Object.assign(created, { visitor: new (oxcParser().Visitor)(forwarding) });
    visitors.set(key, shared);
  }

  // A handler may walk another program with the same names, so the
  // handlers of the outer walk come back when the inner one ends.
  const previous = shared.current;
  shared.current = handlers;

  try {
    shared.visitor.visit(program);
  } finally {
    shared.current = previous;
  }
}
