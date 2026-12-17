import { defineConfig, server } from 'e2e';
import { web } from '@e2e-dev/web';
import { ai } from './services/ai.ts';

export default defineConfig({
  projectId: 'dev.example.summaries',
  services: {
    ai,
    // The app under test, started after ai so its env can point at it.
    app: server({
      executable: 'node',
      args: ['app/server.mjs'],
      needs: { ai },
      env: ({ port, services }) => ({
        PORT: String(port),
        OPENAI_API_KEY: 'test',
        OPENAI_BASE_URL: `${services.ai.url}/v1`,
      }),
    }),
  },
  targets: [{ name: 'web', engine: web({ app: { service: 'app' } }) }],
});
