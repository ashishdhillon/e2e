/**
 * The identity replay cache and session entries key on, pinned byte for byte.
 * The digests below were computed when the app was the target's `app`, so a
 * target that moved its app into the engine keeps every recording it made:
 * a URL keys by the handle's base URL, and an app without one by an
 * explicit `identity`, as its bundle id or build path did before.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveConfig } from '../../src/config/resolve-run.ts';
import { defineEngine } from '@e2e-dev/core/lib/engine/index';
import { normalizeBaseUrl } from '@e2e-dev/core/lib/internal/urls';
import { targetIdentity } from '@e2e-dev/core/lib/run/sessions';
import type { Target } from '../../src/types/project.ts';

const ROOT = '/tmp/e2e-target-identity';

/** An engine standing in for web() or mobile(): its name, version, and platform reach the identity. */
function engine(name: string, platform: string) {
  return defineEngine({
    name, version: '1.2.3', platform,
    start: async () => ({ launch: async () => ({ dispose: async () => undefined }), dispose: async () => undefined }),
  });
}

/** The project id `resolveConfig` gives a project at `projectRoot` declaring `projectId`. */
function projectIdOf(projectRoot: string, projectId?: string): string {
  const raw = { targets: [{ name: 'web', engine: engine('web', 'web') }], ...(projectId === undefined ? {} : { projectId }) };
  return resolveConfig(raw, { projectRoot, env: {} }).projectId;
}

/** The identity of the one target, resolved, over a handle whose base URL is `baseUrl`. */
function identityOf(target: Target, baseUrl?: string) {
  const config = resolveConfig({ projectId: 'p', targets: [target] }, { projectRoot: ROOT, env: {} });
  return targetIdentity(config.targets[0]!, baseUrl === undefined ? undefined : normalizeBaseUrl(baseUrl));
}

describe('target identity', () => {
  it.each([
    ['a staging web app', { name: 'staging', engine: engine('web', 'web'), environment: 'staging' as const }, 'https://staging.shop.dev', '899e517e7f0e747facda088c5a45964dc5548314f50680d4095e6f74eb299157'],
    [
      'a production preview with an explicit identity',
      { name: 'preview', engine: engine('web', 'web'), identity: 'shop', environment: 'production' as const },
      'https://pr-1.preview.dev',
      '564358d83d8dcd7955d6793d5872f8c2f0830ef5ca03ebf343970456e2d59e54',
    ],
    ['a device app by its bundle id', { name: 'ios', engine: engine('mobile', 'ios'), identity: 'dev.shop.app' }, undefined, 'b5bc6a10395c7172343172f0b5ed1fab7dcb73c839c7a7756d339d02f7dafcb0'],
    ['a device app by its build', { name: 'android', engine: engine('mobile', 'android'), identity: './build/shop.apk' }, undefined, 'a7df5f55b4b581f3f8c97ff111f527376a6093f8e24f98badfa8f23faf5d03d8'],
    [
      'a device app with an explicit identity and environment',
      { name: 'ios2', engine: engine('mobile', 'ios'), identity: 'shop-ios', environment: 'staging' as const },
      undefined,
      '3e1a4768138dcfb789a335b5cd12e679c7c0818d71dea9d2a85c996e63b95616',
    ],
  ])('keys %s as it did before the move', (_label, target, baseUrl, appIdentity) => {
    expect(identityOf(target, baseUrl)).toEqual({
      targetId: target.name,
      engineName: target.engine.name,
      engineVersion: '1.2.3',
      platform: target.engine.platform,
      appIdentity,
    });
  });

  it('keys an explicit identity alike on every base URL, and a URL by its origin and base path', () => {
    const preview = { name: 'preview', engine: engine('web', 'web'), identity: 'shop' };
    expect(identityOf(preview, 'https://pr-1.preview.dev')).toEqual(identityOf(preview, 'https://pr-2.preview.dev'));
    const shop = { name: 'web', engine: engine('web', 'web') };
    expect(identityOf(shop, 'https://shop.dev/a/')).not.toEqual(identityOf(shop, 'https://shop.dev/b/'));
    expect(identityOf(shop, 'https://shop.dev/a/')).not.toEqual(identityOf({ ...shop, environment: 'staging' }, 'https://shop.dev/a/'));
  });
});

describe('project id', () => {
  it('is the explicit projectId, else the package name, else a hash of the root: the replay cache keys on it', () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-project-id-'));
    try {
      fs.writeFileSync(path.join(project, 'package.json'), JSON.stringify({ name: 'shop' }));
      expect(projectIdOf(project)).toBe('shop');
      expect(projectIdOf(project, 'storefront')).toBe('storefront');
      fs.writeFileSync(path.join(project, 'package.json'), '{}');
      expect(projectIdOf(project)).toMatch(/^unportable-[0-9a-f]{32}$/);
    } finally {
      fs.rmSync(project, { recursive: true, force: true });
    }
    expect(projectIdOf(ROOT)).toBe('unportable-66fbb7139eea721c50ae7e4574c29c33');
    expect(() => projectIdOf(ROOT, '')).toThrow(expect.objectContaining({ code: 'INVALID_CONFIG' }));
  });
});
