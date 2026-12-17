/**
 * Compiles the result cache's record checks to standalone Ajv code, so a run
 * that reads a `result-cache.json` loads them instead of compiling the
 * schemas, which costs over 100ms on every CLI start. The Ajv setup matches
 * `recordValidators` in `src/run/result-cache.ts`, which compiles the same
 * checks itself when this file is absent, as it is when running sources.
 *
 * Ajv's standalone output still calls `require` for its format and runtime
 * helpers in ESM mode, so the file is CommonJS.
 *
 * Usage: `node scripts/build-validators.ts`, from the package directory,
 * after `tsc` emitted `dist`.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import standaloneCode from 'ajv/dist/standalone/index.js';
import addFormats from 'ajv-formats';

const ajv = new Ajv2020({ strict: false, code: { source: true } });
addFormats.default(ajv);

for (const name of ['report-v1', 'result-cache-v1']) {
  ajv.addSchema(JSON.parse(readFileSync(`schema/${name}.schema.json`, 'utf8')));
}

ajv.addSchema({ $id: 'attempt', $ref: 'https://e2e.dev/schema/report-v1.schema.json#/$defs/attempt' });

writeFileSync(
  'dist/run/result-cache-validators.cjs',
  standaloneCode.default(ajv, { document: 'https://e2e.dev/schema/result-cache-v1.schema.json', attempt: 'attempt' }),
);
