import { defineConfig, server } from 'e2e';
import { web } from '@e2e-dev/web';
import { stripe } from './services/stripe.ts';

export default defineConfig({
  projectId: 'dev.example.billing',
  services: {
    stripe,
    // The app under test, started after stripe so its env can point at it.
    app: server({
      executable: 'node',
      args: ['app/server.mjs'],
      needs: { stripe },
      env: ({ port, services }) => ({
        PORT: String(port),
        STRIPE_SECRET_KEY: 'sk_test_123',
        STRIPE_API_URL: services.stripe.url,
      }),
    }),
  },
  targets: [{ name: 'web', engine: web({ app: { service: 'app' } }) }],
});
