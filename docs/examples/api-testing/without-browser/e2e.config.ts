import type { E2EConfig } from 'e2e';
import { defineEngine } from 'e2e/engine';

const empty = defineEngine({ name: 'empty', version: '1.0.0', platform: 'none' });

export default {
  targets: [{ name: 'api', engine: empty, app: { url: 'http://localhost:3000' } }],
} satisfies E2EConfig;
