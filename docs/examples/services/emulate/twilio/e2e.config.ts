import { defineConfig, server } from 'e2e';
import { web } from '@e2e-dev/web';
import { twilio } from './services/twilio.ts';

export default defineConfig({
  projectId: 'dev.example.phone',
  services: {
    twilio,
    // The app under test, started after twilio so its env can point at it.
    app: server({
      executable: 'node',
      args: ['app/server.mjs'],
      needs: { twilio },
      env: ({ port, services }) => ({
        PORT: String(port),
        TWILIO_ACCOUNT_SID: services.twilio.accountSid,
        TWILIO_AUTH_TOKEN: services.twilio.authToken,
        TWILIO_VERIFY_SERVICE_SID: services.twilio.verifyServiceSid,
        TWILIO_API_URL: services.twilio.url,
      }),
    }),
  },
  targets: [{ name: 'web', engine: web({ app: { service: 'app' } }) }],
});
