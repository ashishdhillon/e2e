import { defineConfig, server } from 'e2e';
import { web } from '@e2e-dev/web';
import { github } from './services/github.ts';

export default defineConfig({
  projectId: 'dev.example.bugs',
  services: {
    github,
    // The app under test, started after github so its env can point at it.
    app: server({
      executable: 'node',
      args: ['app/server.mjs'],
      needs: { github },
      env: ({ port, services }) => ({
        PORT: String(port),
        GITHUB_TOKEN: services.github.token,
        GITHUB_API_URL: services.github.url,
      }),
    }),
  },
  targets: [{ name: 'web', engine: web({ app: { service: 'app' } }) }],
});
