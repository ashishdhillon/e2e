import { describe, expect, it } from 'vitest';
import { resolveConfig } from '../../src/config/resolve-run.ts';
import { server } from '../../src/config/server.ts';
import type { Target } from '../../src/types/project.ts';
import { stubEngine } from '../helpers/fake-engine.ts';

const ROOT = '/tmp/e2e-target-project';
const SERVE = { executable: 'pnpm', args: ['dev'] };

/** Resolves one `web` target declared with `fields`, beside `services`. */
function resolveTarget(fields: Record<string, unknown>, services?: Record<string, unknown>) {
  const target = { name: 'web', engine: stubEngine('web'), ...fields } as Target;
  return resolveConfig({ targets: [target], ...(services === undefined ? {} : { services }) } as never, { projectRoot: ROOT, env: {} });
}

/** The error resolving one `web` target with `fields`, beside `services`, throws. */
function refusal(fields: Record<string, unknown>, services?: Record<string, unknown>): unknown {
  try {
    resolveTarget(fields, services);
  } catch (cause) {
    return cause;
  }
  throw new Error('the target resolved');
}

describe('target app fields', () => {
  it('refuses the removed app key and points at the engine factory', () => {
    expect(refusal({ app: { url: 'http://localhost:3000' } })).toMatchObject({
      code: 'INVALID_CONFIG',
      message: expect.stringMatching(/^target "web" sets app, which targets no longer accept\. The engine factory takes the app under test: web\(\{ app: \{ url \} \}\).*Move app\.identity and app\.environment onto the target itself, and app\.command into services$/),
    });
  });

  it('names every key a target takes when one is unknown', () => {
    expect(refusal({ need: ['backend'] })).toMatchObject({
      code: 'INVALID_CONFIG',
      message: expect.stringContaining('a target is { name?, engine, identity?, environment?, needs?, trace?, video?, fullyParallel?, failOnAppError? }; did you mean "needs"?'),
    });
  });

  it('takes a non-empty identity, and leaves it unset by default', () => {
    expect(resolveTarget({ identity: 'shop' }).targets[0]!.identity).toBe('shop');
    expect(resolveTarget({}).targets[0]).not.toHaveProperty('identity');
    for (const identity of ['', '  ', 42]) {
      expect(refusal({ identity })).toMatchObject({ code: 'INVALID_CONFIG', message: 'target "web" identity must be a non-empty string' });
    }
  });

  it('defaults environment to test and refuses one outside the three', () => {
    expect(resolveTarget({}).targets[0]!.environment).toBe('test');
    expect(resolveTarget({ environment: 'staging' }).targets[0]!.environment).toBe('staging');
    expect(resolveTarget({ environment: 'production' }).targets[0]!.environment).toBe('production');
    expect(refusal({ environment: 'prod' })).toMatchObject({
      code: 'INVALID_CONFIG',
      message: 'target "web" environment must be one of test, staging, production, got "prod"',
    });
  });

  it('refuses the removed command and readyUrl keys and points at a server() service', () => {
    for (const key of ['command', 'readyUrl']) {
      expect(refusal({ [key]: key === 'command' ? SERVE : 'http://localhost:3000' })).toMatchObject({
        code: 'INVALID_CONFIG',
        message: expect.stringMatching(new RegExp(`^target "web" sets ${key}, which targets no longer accept\\. Declare the process in services with server\\(\\{ executable, args \\}\\)`)),
      });
    }
  });

  it('takes needs as an object of configured services', () => {
    const backend = server({ ...SERVE, port: 4000, autoStart: false });
    const services = { backend };
    expect(resolveTarget({ needs: { backend } }, services).targets[0]!.needs).toEqual(['backend']);
    expect(resolveTarget({}).targets[0]!.needs).toEqual([]);
    expect(refusal({ needs: { backnd: backend } }, services)).toMatchObject({
      code: 'INVALID_CONFIG',
      message: 'target "web" needs services.backend under the key "backnd". Use the name it has in services: needs: { backend }',
    });
    expect(refusal({ needs: { backend } })).toMatchObject({ code: 'INVALID_CONFIG', message: expect.stringContaining('which isn\'t a service in services') });
    for (const needs of ['backend', ['backend'], 42]) {
      expect(refusal({ needs }, services)).toMatchObject({ code: 'INVALID_CONFIG', message: expect.stringContaining('target "web" needs must be an object of services') });
    }
  });

  it("checks the service an engine's app names", () => {
    const engine = { ...stubEngine('web'), service: 'frontnd' };
    expect(refusal({ engine }, { frontend: server({ ...SERVE, port: 3000 }) })).toMatchObject({
      code: 'INVALID_CONFIG',
      message: 'target "web" engine app.service names service "frontnd", which isn\'t configured; services are frontend; did you mean "frontend"?',
    });
  });

  it('hints how to reach an unreachable app by what serves it', () => {
    expect(resolveTarget({}).targets[0]!.unreachableHint).toBe(
      "start the app there, point the engine's app at where it runs, or serve it from a server() service so the runner starts it",
    );
    const engine = { ...stubEngine('web'), service: 'frontend' };
    expect(resolveTarget({ engine }, { frontend: server({ ...SERVE, port: 3000 }) }).targets[0]!.unreachableHint).toBe(
      'check that service "frontend" still serves the app. Set log on its server() to keep its output; with reuseExisting the runner may use a process it did not start',
    );
  });
});

describe('target app fields in the config digest', () => {
  const digest = (fields: Record<string, unknown>, services?: Record<string, unknown>) => resolveTarget(fields, services).configDigest;

  it('changes with identity, environment, and how a server spawns', () => {
    const backend = server({ ...SERVE, port: 4000, env: { PORT: '4000' } });
    const services = { backend };
    const base = digest({ needs: { backend } }, services);
    expect(digest({ needs: { backend }, identity: 'shop' }, services)).not.toBe(base);
    expect(digest({ needs: { backend }, environment: 'staging' }, services)).not.toBe(base);
    expect(digest({}, { backend: server({ ...SERVE, args: ['start'], port: 4000, env: { PORT: '4000' } }) })).not.toBe(base);
    expect(digest({}, { backend: server({ ...SERVE, port: 4000, env: { PORT: '4000', HOST: '0' } }) })).not.toBe(base);
  });

  it('takes a server env by variable name, never by value', () => {
    const backend = server({ ...SERVE, port: 4000, env: { PORT: '4000' } });
    const other = server({ ...SERVE, port: 4000, env: { PORT: '5000' } });
    expect(digest({ needs: { backend: other } }, { backend: other })).toBe(digest({ needs: { backend } }, { backend }));
  });

  it('reads an explicit test environment as the default one', () => {
    expect(digest({ environment: 'test' })).toBe(digest({}));
  });
});
