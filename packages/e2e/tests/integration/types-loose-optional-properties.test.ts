/**
 * A config keeps its inferred type in a project without
 * `exactOptionalPropertyTypes`, the compiler default and what `e2e init`
 * leaves a project with. There TypeScript types `ci ? { token } : {}` as
 * `{ token: string } | { token?: undefined }`, so `secrets`, `credentials`,
 * `services`, `agents`, an agent's `tools` and `providerOptions`, and
 * `web()`'s `app.permissions` accept an `undefined` value. Otherwise
 * `defineConfig` falls back to `E2EConfig` and `test.extend` rejects
 * `typeof config`. The repository's own tsconfig turns the option on, so
 * `tests/types/sdk-types.ts` can't see this: the probe is compiled as a
 * separate project.
 */

import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const PACKAGE_ROOT = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
const TSC = path.join(PACKAGE_ROOT, 'node_modules', 'typescript', 'bin', 'tsc');

const PROBE = `import { defineConfig, defineService, test, type E2EConfig } from 'e2e';
import { defineTool } from 'e2e/agent';
import { run } from 'e2e/runner';
import { web } from '@e2e-dev/web';

declare const ci: boolean;
declare const lookup: ReturnType<typeof defineTool>;

const email = defineService({
  async *start() {
    yield { url: 'http://localhost:4000' };
  },
});

const config = defineConfig({
  secrets: ci ? { token: 'secret-token' } : {},
  credentials: ci ? { admin: { username: 'admin', password: 'password1' } } : {},
  services: ci ? { email } : {},
  agents: { default: { tools: ci ? { lookup } : {}, providerOptions: ci ? { openai: { reasoningEffort: 'low' } } : {} } },
  targets: [
    {
      engine: web({ app: { url: 'http://localhost:3000', permissions: ci ? { geolocation: 'grant' } : {} } }),
    },
  ],
});

config satisfies E2EConfig;
void run({ config });

const extended = test.extend<{}, {}, typeof config>();
extended('types the fixtures', async ({ context, services }) => {
  const url: string | undefined = services.email?.url;
  void url;
  const base: string = context.app.baseUrl;
  void base;
});

const agentsConfig = defineConfig({
  agents: ci ? { buyer: { system: 'buy' } } : {},
  targets: [{ engine: web({ app: { url: 'http://localhost:3000' } }) }],
});
void run({ config: agentsConfig });
test.extend<{}, {}, typeof agentsConfig>()('types the fixtures', async ({ context }) => void context.app.baseUrl);

defineConfig({
  // @ts-expect-error a secret is a string or a provider
  secrets: ci ? { token: 1 } : {},
  targets: [{ engine: web({ app: { url: 'http://localhost:3000' } }) }],
});

defineConfig({
  // @ts-expect-error a service comes from defineService
  services: { email, db: 42 },
  targets: [{ engine: web({ app: { url: 'http://localhost:3000' } }) }],
});

const payments = defineService({
  autoStart: false,
  async *start() {
    yield { url: 'http://localhost:4010' };
  },
});

const neededConfig = defineConfig({
  services: { email, payments },
  targets: [
    {
      name: 'shop',
      engine: web({ app: { url: 'http://localhost:3000' } }),
      needs: { payments },
    },
    { name: 'blog', engine: web({ app: { url: 'http://localhost:3001' } }) },
  ],
});
void run({ config: neededConfig });

const neededTest = test.extend<{}, {}, typeof neededConfig>();
neededTest('reads a service only one target needs', async ({ services }) => {
  const url: string | undefined = services.payments?.url;
  void url;
});
neededTest('reads a service its target needs', { targets: ['shop'] }, async ({ services }) => {
  const url: string = services.payments.url;
  void url;
});

defineConfig({
  services: { email, payments },
  // @ts-expect-error the config defines no sms service
  targets: [{ engine: web({ app: { url: 'http://localhost:3000' } }), needs: { sms: email } }],
});

// autoStart: undefined starts the service on its own, like leaving it out.
const unsetConfig = defineConfig({
  services: {
    unset: defineService({
      autoStart: undefined,
      async *start() {
        yield { url: 'http://localhost:4020' };
      },
    }),
  },
  targets: [{ engine: web({ app: { url: 'http://localhost:3000' } }) }],
});
test.extend<{}, {}, typeof unsetConfig>()('reads a service with autoStart: undefined', async ({ services }) => {
  const url: string = services.unset.url;
  void url;
});

// A service reads the services in its needs, and a target sees the ones it lists.
const seed = defineService({
  needs: { payments },
  async *start({ services }) {
    yield { paymentsUrl: services.payments.url };
  },
});
const seededConfig = defineConfig({
  services: { email, payments, seed },
  targets: [{ engine: web({ app: { url: 'http://localhost:3000' } }), needs: { seed } }],
});
test.extend<{}, {}, typeof seededConfig>()('reads a service that needs another', async ({ services }) => {
  const url: string = services.seed.paymentsUrl;
  void url;
  // @ts-expect-error the target needs seed, not payments
  void services.payments.url;
});

// needs: undefined needs no service, like leaving it out.
defineService({
  needs: undefined,
  async *start({ services }) {
    // @ts-expect-error a service without needs receives no services
    void services.payments;
    yield {};
  },
});

// A needs object that depends on a condition may be empty.
const maybeNeedsConfig = defineConfig({
  services: { payments },
  targets: [{
    engine: web({ app: { url: 'http://localhost:3000' } }),
    needs: ci ? { payments } : {},
  }],
});
test.extend<{}, {}, typeof maybeNeedsConfig>()('reads a service the target may not need', async ({ services }) => {
  // @ts-expect-error the target may not need payments
  void services.payments.url;
});

// A service whose needs depend on a condition may not receive a service it
// needs, which TypeScript types the {} branch of as { backend?: undefined }.
const backend = defineService({
  autoStart: false,
  async *start() {
    yield { url: 'http://localhost:4030' };
  },
});
const maybeSeed = defineService({
  needs: ci ? { backend } : {},
  async *start({ services }) {
    // @ts-expect-error backend is missing when ci is false
    void services.backend.url;
    yield { url: services.backend?.url ?? '' };
  },
});
const maybeSeedConfig = defineConfig({ services: { backend, maybeSeed }, targets: [{ engine: web({ app: { url: 'http://localhost:3000' } }) }] });
void run({ config: maybeSeedConfig });
const unlisted = defineService({ needs: ci ? { payments } : {}, async *start() { yield {}; } });
defineConfig({
  // @ts-expect-error the config defines no payments service
  services: { backend, unlisted },
  targets: [{ engine: web({ app: { url: 'http://localhost:3000' } }) }],
});
const listedNeeds = ci ? { payments } : {};
const listedConfig = defineConfig({ services: { payments }, targets: [{ engine: web({ app: { url: 'http://localhost:3000' } }), needs: listedNeeds }] });
test.extend<{}, {}, typeof listedConfig>()('reads a service from needs in a variable', async ({ services }) => {
  // @ts-expect-error the target may not need payments
  void services.payments.url;
});
// @ts-expect-error needs lists a service that starts nothing
defineService({ needs: { backend: undefined }, async *start() { yield {}; } });

// needs is required when a type argument names services start reads, and an
// entry written in services is checked against its needs.
const reader = defineService({
  needs: { backend },
  async *start({ services }) {
    yield { url: services.backend.url };
  },
});
// @ts-expect-error needs is missing
defineService<{ url: string }, true, { backend: typeof backend }>({ start: reader.start });
defineConfig({
  // @ts-expect-error the entry doesn't need backend, which its start reads
  services: { backend, copied: { start: reader.start } },
  targets: [{ engine: web({ app: { url: 'http://localhost:3000' } }) }],
});

// A copy of a service keeps its needs, the start of an entry written in
// services gets its context, and a target in a list a condition picks is
// checked against the services the config always defines.
defineService({ ...reader });
defineService({ ...reader, shutdownTimeout: 1000 });
defineConfig({
  services: {
    backend,
    written: {
      needs: { backend },
      async *start({ services, signal }) {
        yield { aborted: signal.aborted, ready: services.backend !== undefined };
      },
    },
  },
  targets: [{ engine: web({ app: { url: 'http://localhost:3000' } }) }],
});
defineConfig({
  services: { backend },
  // @ts-expect-error the config defines no payments service
  targets: ci ? [{ name: 'shop', engine: web({ app: { url: 'http://localhost:3000' } }), needs: { payments } }] : [{ name: 'blog', engine: web({ app: { url: 'http://localhost:3001' } }) }],
});
defineConfig({
  // @ts-expect-error needs holds services
  targets: ci ? [{ name: 'shop', engine: web({ app: { url: 'http://localhost:3000' } }), needs: { payments: 5 } }] : [{ name: 'blog', engine: web({ app: { url: 'http://localhost:3001' } }) }],
});
// The same config with a valid needs compiles, so the error above is about needs.
const conditionalConfig = defineConfig({
  services: ci ? { backend, payments } : {},
  targets: ci ? [{ name: 'shop', engine: web({ app: { url: 'http://localhost:3000' } }), needs: { backend } }] : [{ name: 'blog', engine: web({ app: { url: 'http://localhost:3001' } }) }],
});
void run({ config: conditionalConfig });
defineConfig({
  services: ci ? { backend, payments } : {},
  // @ts-expect-error needs is an object of services
  targets: ci ? [{ name: 'shop', engine: web({ app: { url: 'http://localhost:3000' } }), needs: 'payments' }] : [{ name: 'blog', engine: web({ app: { url: 'http://localhost:3001' } }) }],
});
defineConfig({
  services: ci ? {} : { backend },
  targets: ci ? [{ name: 'shop', engine: web({ app: { url: 'http://localhost:3000' } }), needs: { backend } }] : [{ name: 'blog', engine: web({ app: { url: 'http://localhost:3001' } }) }],
});

// A copy of a service whose needs depend on a condition keeps every branch.
const eitherSeed = defineService({ needs: ci ? { backend } : { payments }, async *start() { yield {}; } });
const bothSeed = defineService({ needs: ci ? { backend, payments } : { backend }, async *start() { yield {}; } });
defineService({ ...eitherSeed });
defineService({ ...bothSeed });

defineConfig({
  // @ts-expect-error a permission state is grant, deny, or reset
  targets: [{ engine: web({ app: { url: 'http://localhost:3000', permissions: ci ? { geolocation: 'granted' } : {} } }) }],
});
`;

/** A strict NodeNext project with the compiler's default `exactOptionalPropertyTypes: false`. */
const TSCONFIG = {
  compilerOptions: {
    target: 'ES2023',
    lib: ['ES2023', 'DOM'],
    module: 'NodeNext',
    moduleResolution: 'NodeNext',
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    types: ['node'],
  },
  files: ['probe.ts'],
};

describe('a config in a project without exactOptionalPropertyTypes', () => {
  let dir: string;
  let diagnostics: string[];

  beforeAll(async () => {
    dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'e2e-types-loose-optional-')));
    mkdirSync(path.join(dir, 'node_modules', '@types'), { recursive: true });
    mkdirSync(path.join(dir, 'node_modules', '@e2e-dev'), { recursive: true });
    symlinkSync(PACKAGE_ROOT, path.join(dir, 'node_modules', 'e2e'), 'junction');
    symlinkSync(realpathSync(path.join(PACKAGE_ROOT, 'node_modules', '@e2e-dev', 'web')), path.join(dir, 'node_modules', '@e2e-dev', 'web'), 'junction');
    symlinkSync(path.join(PACKAGE_ROOT, 'node_modules', '@types', 'node'), path.join(dir, 'node_modules', '@types', 'node'), 'junction');
    writeFileSync(path.join(dir, 'probe.ts'), PROBE);
    writeFileSync(path.join(dir, 'tsconfig.json'), `${JSON.stringify(TSCONFIG, null, 2)}\n`);

    const output = await execFileAsync(process.execPath, [TSC, '--project', dir], { cwd: dir, maxBuffer: 64 * 1024 * 1024 })
      .then(
        (result) => `${result.stdout}${result.stderr}`,
        (error: Error & { stdout?: string; stderr?: string }) => `${error.stdout ?? ''}${error.stderr ?? ''}` || error.message,
      );

    diagnostics = output.split('\n').filter((line) => line.trim() !== '');
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('keeps its inferred type when a record in it is written as ci ? { ... } : {}', () => {
    expect(diagnostics).toEqual([]);
  });
});
