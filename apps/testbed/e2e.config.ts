import { server, type E2EConfig } from 'e2e';
import { web } from '@e2e-dev/web';
import { decisionFilter } from '@e2e-dev/decision';
import { gateway } from 'ai';

/** The playground the local suite runs against, served by the app service; configs over other browsers drive the same app. */
export const TESTBED_APP = { service: 'app' } as const;

export default {
  projectId: 'dev.e2e.testbed',
  services: {
    app: server({ executable: 'node', args: ['app/server.mjs'], env: { PORT: '4271' }, port: 4271 }),
  },
  targets: [
    {
      name: 'web',
      engine: web({ app: TESTBED_APP }),
    },
  ],
  filters: [decisionFilter({ model: gateway.decisionModel('typesafe-ai/jev') })],
  credentials: {
    admin: {
      username: 'admin',
      password: 'admin-pass',
    },
  },
} satisfies E2EConfig;
