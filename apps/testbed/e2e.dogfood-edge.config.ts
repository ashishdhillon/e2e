/**
 * Dogfood edge cases: steps expected to conclude blocked or failed. Run
 * manually and inspect the verdicts — the interesting output is the report,
 * not the exit code:
 *
 *   AI_GATEWAY_API_KEY=... node node_modules/e2e/dist/cli/bin.js run --config e2e.dogfood-edge.config.ts
 */

import { server, type E2EConfig } from 'e2e';
import { web } from '@e2e-dev/web';
import { gateway } from 'ai';

export default {
  projectId: 'dev.e2e.testbed-dogfood-edge',
  tests: 'tests-dogfood-edge/**/*.e2e.ts',
  services: {
    app: server({ executable: 'node', args: ['dogfood/server.mjs'], env: { PORT: '4311' }, port: 4311 }),
  },
  targets: [
    {
      name: 'web',
      engine: web({ app: { service: 'app' } }),
    },
  ],
  timeout: 300_000,
  agents: {
    default: {
      model: gateway(process.env.E2E_MODEL ?? 'openai/gpt-6-luna-fast'),
      judgmentTimeout: 90_000,
    },
  },
} satisfies E2EConfig;
