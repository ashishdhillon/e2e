import type { E2EConfig } from 'e2e';
import { web } from '@e2e-dev/web';

/**
 * The playground under `web({ touchscreen: true })`: the taps and gestures a
 * test sends reach the page as touch, and the clicks as mouse. Its own config,
 * because the option holds for every test of a target. It runs as
 * `test:touch`, a CI step of its own.
 */
export default {
  projectId: 'dev.e2e.testbed-touch',
  tests: 'tests-touch/**/*.e2e.ts',
  targets: [
    {
      name: 'touch',
      engine: web({ touchscreen: true }),
      app: {
        url: 'http://127.0.0.1:4276',
        command: { executable: 'node', args: ['app/server.mjs'], env: { PORT: '4276' } },
      },
    },
  ],
} satisfies E2EConfig;
