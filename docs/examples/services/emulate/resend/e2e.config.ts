import { defineConfig, server } from 'e2e';
import { web } from '@e2e-dev/web';
import { resend } from './services/resend.ts';

export default defineConfig({
  projectId: 'dev.example.signup',
  services: {
    resend,
    // The app under test, started after resend so its env can point at it.
    app: server({
      executable: 'node',
      args: ['app/server.mjs'],
      needs: { resend },
      env: ({ port, services }) => ({
        PORT: String(port),
        RESEND_API_KEY: 're_test',
        RESEND_BASE_URL: services.resend.url,
      }),
    }),
  },
  targets: [{ name: 'web', engine: web({ app: { service: 'app' } }) }],
});
