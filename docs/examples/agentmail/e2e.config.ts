import { defineConfig, server } from 'e2e';
import { registerProviderKey } from 'e2e/agent';
import { web } from '@e2e-dev/web';

registerProviderKey('agentmail', process.env.AGENTMAIL_API_KEY);

export default defineConfig({
  projectId: 'dev.example.signup',
  services: {
    app: server({
      executable: 'node',
      args: ['app/server.mjs'],
      env: ({ port }) => ({ PORT: String(port) }),
    }),
  },
  targets: [{ name: 'web', engine: web({ app: { service: 'app' } }) }],
});
