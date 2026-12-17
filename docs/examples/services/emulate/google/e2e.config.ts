import { defineConfig, server } from 'e2e';
import { web } from '@e2e-dev/web';
import { google } from './services/google.ts';

export default defineConfig({
  projectId: 'dev.example.accounts',
  services: {
    google,
    // The app under test, started after google so its env can point at it.
    app: server({
      executable: 'node',
      args: ['app/server.mjs'],
      needs: { google },
      env: ({ port, services }) => ({
        PORT: String(port),
        GOOGLE_CLIENT_ID: 'test-client-id',
        GOOGLE_CLIENT_SECRET: 'test-client-secret',
        GOOGLE_ISSUER: services.google.url,
      }),
    }),
  },
  targets: [{ name: 'web', engine: web({ app: { service: 'app' } }) }],
});
