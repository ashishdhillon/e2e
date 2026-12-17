import { packageVersion } from '@e2e-dev/core/lib/internal/package-version';
import type { PackageManager } from '../../internal/package-manager.ts';
import { getEnginePreset, type EngineId, type EnginePreset } from './engines.ts';
import type { FrameworkApp } from './frameworks.ts';
import { dependencyRange, siblingDependency } from './versions.ts';
import { AI_DEPENDENCIES, renderExpression, type GatewayPreset } from './gateways.ts';

/** The model choice `init` writes: which provider, the model id when one was picked, and the base URL when the provider takes one. */
export interface ScaffoldModel {
  readonly gateway: GatewayPreset;
  readonly endpoint?: string;
  readonly model?: string;
}

/**
 * The agents block. The model is a constructed AI SDK instance from the chosen
 * gateway's own package, written out in full, so a reader sees where every
 * model call goes and which variable holds the key without knowing any e2e
 * default; there is none. A coding agent is an executor in its place.
 */
function agentConfig(model: ScaffoldModel): string {
  const preset = model.gateway;
  // `system` is the built-in agent's prompt, and the config refuses it beside an executor, which brings its own.
  const system = preset.field === 'model' ? "\n      system: 'You are a thorough QA agent. Verify every outcome.'," : '';
  return `  // ${preset.comment}
  agents: {
    default: {
      ${preset.field}: ${renderExpression(preset, model).replaceAll('\n', '\n      ')},${system}
    },
  },`;
}

/** A list with at least one item. */
export type NonEmpty<Item> = readonly [Item, ...Item[]];

/** One test file the scaffold writes, as `tests/<name>.e2e.ts`. */
interface ScaffoldTest {
  readonly name: string;
  readonly content: string;
}

/** A detected app the web target starts with the project's package manager. */
export interface ScaffoldApp {
  readonly app: FrameworkApp;
  readonly manager: PackageManager;
}

/** The line that tells a config whether it runs in CI, the way the runner reads `CI`. */
const CI_CONSTANT = `// e2e reads CI the same way: unset, '', '0', and 'false' mean a local run.
const ci = !['', '0', 'false'].includes(process.env.CI?.trim().toLowerCase() ?? '');`;

/** The name of the service that serves a detected app. */
const APP_SERVICE = 'app';

/** `server()` options that run a package.json script with the project's package manager on the app's port. */
function scriptServer(manager: PackageManager, script: string, url: URL, reuse: boolean): string {
  const host = url.hostname === '127.0.0.1' ? '' : `, host: '${url.hostname}'`;
  const readyPath = url.pathname === '/' ? '' : `, readyPath: '${url.pathname}'`;
  return `{ executable: '${manager}', args: ['run', '${script}'], port: ${url.port || '80'}${host}${readyPath}${reuse ? ', reuseExisting: true' : ''}, autoStart: false }`;
}

/**
 * The `services` field for a detected app: the server that starts it.
 * Locally the runner starts the dev server or reuses one already on the
 * port; in CI, when the project has a production build, it serves the build
 * the pipeline made.
 */
function appServices({ app, manager }: ScaffoldApp): string {
  const url = new URL(app.url);
  const dev = scriptServer(manager, app.dev, url, true);
  const service = app.production === undefined
    ? [
      `    // The runner starts the ${app.framework} dev server, or uses one you already started on that port.`,
      `    ${APP_SERVICE}: server(${dev}),`,
    ]
    : [
      `    // ${app.framework}: the dev server here, or one you already started on that port.`,
      `    // CI serves the production build: run \`${manager} run ${app.production.build}\` before \`e2e run\`.`,
      `    ${APP_SERVICE}: server(ci`,
      `      ? ${scriptServer(manager, app.production.start, url, false)}`,
      `      : ${dev}),`,
    ];
  return ['  services: {', ...service, '  },'].join('\n');
}

/** The web target for a detected app, which opens the app its service serves. */
function appTarget(): string {
  return ['{', `  engine: web({ app: { service: '${APP_SERVICE}' } }),`, '}'].join('\n');
}

/** Every line of `text` after the first indented by `prefix`, for a block nested one level deeper. */
function indentTail(text: string, prefix: string): string {
  return text.replaceAll('\n', `\n${prefix}`);
}

/**
 * The `targets` field and the settings the engines add. One engine keeps its
 * target inline; several get one entry each, and a setting two engines share
 * is written once.
 */
function targetsConfig(engines: NonEmpty<EnginePreset>, app: ScaffoldApp | undefined): string {
  const target = (preset: EnginePreset): string => (preset.id === 'web' && app !== undefined ? appTarget() : preset.target);
  const [engine, ...others] = engines;
  const settings = [...new Set(engines.flatMap((preset) => preset.settings))];
  if (others.length === 0) {
    return [
      ...(engine.targetComment === undefined ? [] : [`  // ${engine.targetComment}`]),
      `  targets: [${indentTail(target(engine), '  ')}],`,
      ...settings,
    ].join('\n');
  }
  return [
    '  targets: [',
    ...engines.flatMap((preset) => [
      ...(preset.targetComment === undefined ? [] : [`    // ${preset.targetComment}`]),
      `    ${indentTail(target(preset), '    ')},`,
    ]),
    '  ],',
    ...settings,
  ].join('\n');
}

/** A local e2e.ts would shadow the e2e package under a wildcard tsconfig path mapping. */
export const TEST_FIXTURE_NAME = 'e2e-fixtures';

/**
 * The example tests. One engine writes `tests/example.e2e.ts`; several write
 * one file per engine, each test scoped to its engine's platform so the other
 * engines' targets skip it.
 */
function exampleTests(engines: NonEmpty<EnginePreset>, provider: string | undefined): ScaffoldTest[] {
  const imports = `import { expect } from 'e2e';
import { test } from './${TEST_FIXTURE_NAME}.js';

`;
  return engines.map((preset) => {
    const options = engines.length === 1 ? '' : `{ platforms: ['${preset.platform}'] }, `;
    const agentExample = provider === undefined ? '' : `\n// Adapt and uncomment this example to use ${provider}.${preset.aiExample(options)}`;
    return {
      name: engines.length === 1 ? 'example' : preset.file,
      content: imports + preset.example(options) + agentExample,
    };
  });
}

/** The local typed `test` module written to `tests/e2e-fixtures.ts`. */
const TEST_FIXTURE = `import { createTest } from 'e2e';
import config from '../e2e.config.js';

export const test = createTest(config);
export const { describe, beforeEach, afterEach, beforeAll, afterAll } = test;
`;

/** The runner, the dev dependency every project gets, whether init writes its config or the project keeps its own. */
export function runnerDependency(): Readonly<Record<string, string>> {
  return { e2e: dependencyRange(packageVersion(import.meta.url, '../../../package.json', '0.0.0')) };
}

/**
 * Composes common setup, the selected engines, at least one, and optional
 * AI support. With `app`, the web target starts the
 * detected app instead of reading `APP_URL`.
 */
export function createScaffold(engineIds: NonEmpty<EngineId>, model: ScaffoldModel | undefined, app?: ScaffoldApp) {
  const [first, ...rest] = engineIds;
  const engines: NonEmpty<EnginePreset> = [getEnginePreset(first), ...rest.map(getEnginePreset)];
  const gateway = model?.gateway;
  // Only the web target reads the detected app, and only one with a production build switches on CI.
  const webApp = engines.some((engine) => engine.id === 'web') ? app : undefined;
  const imports = [
    webApp === undefined ? "import { defineConfig } from 'e2e';" : "import { defineConfig, server } from 'e2e';",
    ...engines.flatMap((engine) => engine.imports),
    ...(gateway === undefined ? [] : [gateway.import]),
  ];
  const configFields = [
    ...(model === undefined ? [] : [agentConfig(model)]),
    ...(webApp === undefined ? [] : [appServices(webApp)]),
    targetsConfig(engines, webApp),
  ];
  const preamble = webApp?.app.production === undefined ? '' : `${CI_CONSTANT}\n\n`;

  return {
    dependencies: {
      ...runnerDependency(),
      ...Object.fromEntries(engines.flatMap((engine) => Object.entries(engine.dependencies))),
      // Every engine peers on `@e2e-dev/core`; npm and pnpm install peers, Yarn does not, and Plug'n'Play then cannot load the engine.
      ...siblingDependency('@e2e-dev/core'),
      // An executor brings its own agent; only a model is called through `ai`.
      ...(gateway === undefined ? {} : { ...(gateway.field === 'model' ? AI_DEPENDENCIES : {}), ...gateway.dependencies }),
    },
    config: `${imports.join('\n')}

${preamble}export default defineConfig({
${configFields.join('\n')}
});
`,
    fixture: TEST_FIXTURE,
    tests: exampleTests(engines, gateway?.label),
    // A detected app's target has its own URL.
    needsAppUrl: engines.some((engine) => engine.needsAppUrl && !(engine.id === 'web' && webApp !== undefined)),
    /** Whether the config starts the app, which a fresh CI machine needs. */
    startsApp: webApp !== undefined,
  };
}
