import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { manifestContract, needsDeclarationDiff } from './detect.ts';
import { diffPublicSurfaces, extractPublicSurface, parseDts, stripComments } from './dts.ts';

function writeWorkspace(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'e2e-dts-test-'));
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return root;
}

test('stripComments removes line and block comments while keeping string literals intact', () => {
  const input = [
    '/** JSDoc comment */',
    "export type Url = 'https://example.com/*not-a-comment*/'; // trailing",
    'export type Note = "keep // inside";',
  ].join('\n');
  const stripped = stripComments(input);
  assert.ok(!stripped.includes('JSDoc'));
  assert.ok(!stripped.includes('trailing'));
  assert.ok(stripped.includes("'https://example.com/*not-a-comment*/'"));
  assert.ok(stripped.includes('"keep // inside"'));
});

test('parseDts handles overloads, multi-declarator consts, and strips private class members', () => {
  const parsed = parseDts(`
    export declare function run(a: string): void;
    export declare function run(a: number): void;
    export declare const describe: (name: string) => void, beforeEach: (fn: () => void) => void;
    export declare class Runner {
      private secretState;
      private readonly queue;
      start(): Promise<void>;
    }
  `);
  assert.equal(parsed.declarations.get('run')?.length, 2);
  assert.ok(parsed.declarations.has('describe'));
  assert.ok(parsed.declarations.has('beforeEach'));
  const runner = parsed.declarations.get('Runner')?.[0] ?? '';
  assert.ok(runner.includes('start(): Promise<void>;'));
  assert.ok(!runner.includes('secretState'));
  assert.ok(!runner.includes('queue'));
});

test('extractPublicSurface ignores comments, private members, and unexported internal symbols in shared files', () => {
  const baseFiles: Record<string, string> = {
    'packages/mobile/package.json': JSON.stringify({
      name: '@e2e-dev/mobile',
      exports: { '.': { types: './dist/index.d.ts' } },
    }),
    'packages/mobile/dist/index.d.ts': `
      export { mobile } from './engine.ts';
      export type { FoldPose } from './surface.ts';
    `,
    'packages/mobile/dist/engine.d.ts': `
      import type { MobileOptions } from './options.ts';
      export declare function mobile(options: MobileOptions): void;
      export declare function internalBuildEngine(x: string): void;
    `,
    'packages/mobile/dist/options.d.ts': `
      export interface MobileOptions { readonly platform: 'ios' | 'android'; }
    `,
    'packages/mobile/dist/surface.d.ts': `
      export type FoldPose = 'closed' | 'open';
      export declare class AgentDeviceSurface {
        private helper;
        internalStep(): void;
      }
    `,
  };

  const headFiles = {
    ...baseFiles,
    'packages/mobile/dist/engine.d.ts': `
      /** Updated JSDoc only */
      import type { MobileOptions } from './options.ts';
      export declare function mobile(options: MobileOptions): void;
      export declare function internalBuildEngine(x: number, y: boolean): Promise<void>;
    `,
    'packages/mobile/dist/surface.d.ts': `
      /** Updated comment */
      export type FoldPose = 'closed' | 'open';
      export declare class AgentDeviceSurface {
        private helper;
        private newPrivateField;
        internalStep(extra: number): void;
        brandNewInternalMethod(): void;
      }
    `,
  };

  const baseRoot = writeWorkspace(baseFiles);
  const headRoot = writeWorkspace(headFiles);
  try {
    const baseSurface = extractPublicSurface(baseRoot);
    const headSurface = extractPublicSurface(headRoot);
    assert.deepEqual(diffPublicSurfaces(baseSurface, headSurface), []);
  } finally {
    rmSync(baseRoot, { recursive: true, force: true });
    rmSync(headRoot, { recursive: true, force: true });
  }
});

test('extractPublicSurface detects transitive public type changes and ignores wildcard internal subpaths', () => {
  const baseFiles: Record<string, string> = {
    'packages/core/package.json': JSON.stringify({
      name: '@e2e-dev/core',
      exports: {
        '.': { types: './dist/index.d.ts' },
        './lib/*': { types: './dist/*.d.ts' },
      },
    }),
    'packages/core/dist/index.d.ts': `
      export { launch } from './launch.ts';
    `,
    'packages/core/dist/launch.d.ts': `
      import type { LaunchOptions } from './options.ts';
      export declare function launch(options?: LaunchOptions): Promise<void>;
    `,
    'packages/core/dist/options.d.ts': `
      export interface LaunchOptions { readonly timeout?: number; }
    `,
    'packages/core/dist/internal-only.d.ts': `
      export declare function internalHelper(): string;
    `,
  };

  const internalOnlyHead = {
    ...baseFiles,
    'packages/core/dist/internal-only.d.ts': `
      export declare function internalHelper(changed: number): boolean;
    `,
  };

  const publicChangeHead = {
    ...baseFiles,
    'packages/core/dist/options.d.ts': `
      export interface LaunchOptions { readonly timeout?: number; readonly retries?: number; }
    `,
  };

  const baseRoot = writeWorkspace(baseFiles);
  const internalRoot = writeWorkspace(internalOnlyHead);
  const publicRoot = writeWorkspace(publicChangeHead);
  try {
    const baseSurface = extractPublicSurface(baseRoot);
    assert.deepEqual(diffPublicSurfaces(baseSurface, extractPublicSurface(internalRoot)), []);
    assert.deepEqual(diffPublicSurfaces(baseSurface, extractPublicSurface(publicRoot)), ['core']);
  } finally {
    rmSync(baseRoot, { recursive: true, force: true });
    rmSync(internalRoot, { recursive: true, force: true });
    rmSync(publicRoot, { recursive: true, force: true });
  }
});

test('manifestContract and needsDeclarationDiff classify manifests and build inputs', () => {
  assert.equal(manifestContract(undefined), undefined);
  assert.equal(manifestContract({ name: 'priv', private: true, exports: { '.': './dist/index.js' } }), undefined);
  assert.notEqual(
    manifestContract({ name: 'e2e', exports: { '.': './dist/index.js' } }),
    manifestContract({ name: 'e2e', exports: { '.': './dist/index.js', './video': './dist/video.js' } }),
  );
  assert.equal(
    manifestContract({ name: 'e2e', version: '0.1.0', exports: { '.': './dist/index.js' } }),
    manifestContract({ name: 'e2e', version: '0.2.0', exports: { '.': './dist/index.js' } }),
  );

  assert.equal(needsDeclarationDiff(['docs/guide.mdx', 'packages/web/tests/unit/a.test.ts']), false);
  assert.equal(needsDeclarationDiff(['packages/web/src/options.ts']), true);
  assert.equal(needsDeclarationDiff(['packages/web/src/locator.test.ts']), false);
  assert.equal(needsDeclarationDiff(['tsconfig.base.json']), true);
});
