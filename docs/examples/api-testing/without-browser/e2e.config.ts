import type { E2EConfig } from 'e2e';
import { defineEngine } from 'e2e/engine';

const empty = defineEngine({
  name: 'empty',
  version: '1.0.0',
  platform: 'none',
  async start() {
    return {
      async launch() {
        return { baseUrl: 'http://localhost:3000', async dispose() {} };
      },
      async dispose() {},
    };
  },
});

export default {
  targets: [{ name: 'api', engine: empty }],
} satisfies E2EConfig;
