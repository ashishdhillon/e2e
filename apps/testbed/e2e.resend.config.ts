import { defineConfig, server } from 'e2e';
import { registerProviderKey } from 'e2e/agent';
import { web } from '@e2e-dev/web';

registerProviderKey('resend', process.env.RESEND_API_KEY);

export default defineConfig({
  projectId: 'e2e.resend.live',
  services: {
    app: server({
      executable: 'node',
      args: ['app/resend-signup.mjs'],
      inheritEnv: ['RESEND_API_KEY'],
      env: { PORT: '4277', EMAIL_FROM: process.env.RESEND_FROM ?? 'Acme <onboarding@resend.dev>' },
      port: 4277,
    }),
  },
  targets: [
    {
      name: 'web',
      engine: web({ app: { service: 'app' } }),
    },
  ],
  tests: ['tests-resend/signup.e2e.ts'],
  workers: 2,
  retries: 0,
  timeout: 120_000,
});
