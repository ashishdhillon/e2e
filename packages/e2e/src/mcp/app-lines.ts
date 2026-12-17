/**
 * The app half of `open_session`'s summary: where the app is, and the
 * services the session started, so an agent doesn't need to read the config
 * to learn what's listening. Nothing that may carry a secret is printed:
 * `args` are left out, `env` and `inheritEnv` are named without values, and
 * URLs lose userinfo and query.
 */

import type { ResolvedTarget } from '../config/project.ts';
import type { ServerSpec } from '../config/server.ts';
import type { TargetSession } from '@e2e-dev/core/lib/engine/surface';
import { printableUrl } from '@e2e-dev/core/lib/internal/urls';

/** One service the session holds: its name, and for a `server()` its options and the URL it serves. */
export interface SessionService {
  readonly name: string;
  readonly server?: ServerSpec | undefined;
  readonly url?: string | undefined;
}

/**
 * Returns the `App:` and `Services:` lines for a session on `target`, over
 * the handle `session` opened. `ranTest` is true when the session ran a test
 * first and that test launched the pinned app. `services` lists the services
 * the session holds. `opened` holds what the engine logged while the session
 * opened the pinned app, which then says how it opened in place of
 * "launched fresh": an engine that attached to a copy the user runs says so.
 */
export function appLines(
  target: ResolvedTarget,
  session: Pick<TargetSession, 'app' | 'baseUrl'>,
  ranTest: boolean,
  services: readonly SessionService[],
  opened: readonly string[] = [],
  openedApp = false,
): string[] {
  const base = session.baseUrl;
  const lines: string[] = [];

  if (base !== undefined) {
    const served = target.engine.service === undefined ? '' : ` (served by service "${target.engine.service}")`;
    lines.push(`App: ${base.href}${served}.`);
  } else if (openedApp || (ranTest && session.app.hasOpen)) {
    const pinned = `the app engine ${target.engine.name} launches`;

    lines.push(ranTest ? `App: ${pinned}.` : `App: ${pinned}${howOpened(opened)}`);
  }

  if (services.length > 0) {
    lines.push(`Services: ${services.map(describeService).join('; ')}. Every session open on this config file that uses one of them shares it.`);
  } else if (base !== undefined) {
    lines.push('Services: none; the app and anything it calls run outside e2e.');
  }

  return lines;
}

/** How the pinned app opened: the engine's own lines, each a sentence, or "launched fresh" when it logged none. */
function howOpened(opened: readonly string[]): string {
  if (opened.length === 0) return ', launched fresh.';
  return `; ${opened.map(sentence).join(' ')}`;
}

/** A line that ends a sentence, with a period added when it ends without one. */
function sentence(line: string): string {
  return /[.!?]$/.test(line) ? line : `${line}.`;
}

/** One service as the session runs it: its name, and for a server its executable, URL, and what it was given. */
function describeService({ name, server, url }: SessionService): string {
  if (server === undefined) return name;
  const facts = url === undefined ? [] : [`at ${printableUrl(url)}`];
  if (server.reuseExisting === true) facts.push('reuseExisting: a server already answering there is used instead of starting one');
  const env = typeof server.env === 'function' ? undefined : Object.keys(server.env ?? {});
  if (env === undefined) facts.push('env from a function');
  else if (env.length > 0) facts.push(`env ${env.join(', ')}`);
  if (server.inheritEnv !== undefined && server.inheritEnv.length > 0) facts.push(`inherits ${server.inheritEnv.join(', ')}`);
  if (server.cwd !== undefined) facts.push(`cwd ${server.cwd}`);
  if (server.log !== undefined) facts.push(`log ${server.log}`);
  return `${name}, server ${JSON.stringify(server.executable)} (${facts.join('; ')})`;
}
