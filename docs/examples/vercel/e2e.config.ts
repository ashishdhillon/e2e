import { server, type E2EConfig } from 'e2e';
import { web } from '@e2e-dev/web';
import { gateway } from 'ai';

const appUrl = process.env.APP_URL;
const bypassSecret = process.env.VERCEL_AUTOMATION_BYPASS_SECRET;

export default {
  agents: { default: { model: gateway('openai/gpt-6-luna-fast') } },
  // Without a preview URL, the runner starts the dev server.
  services: {
    app: server({ executable: 'npm', args: ['run', 'dev'], port: 3000, host: 'localhost', reuseExisting: true, autoStart: false }),
  },
  targets: [
    {
      engine: web({
        app: appUrl ? { url: appUrl } : { service: 'app' },
        ...(bypassSecret ? { headers: { 'x-vercel-protection-bypass': bypassSecret } } : {}),
      }),
      identity: 'my-app',
      environment: process.env.DEPLOYMENT_ENVIRONMENT === 'production' ? 'production' : 'test',
    },
  ],
} satisfies E2EConfig;
