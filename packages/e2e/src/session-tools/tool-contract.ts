/**
 * The machine-readable contract of one catalog tool and its schema, kept out
 * of `tools.ts` so the runner and workers that load that module never load zod.
 */

import type { JSONSchema7 } from 'ai';
import { z } from 'zod';

/** Machine-readable contract of one catalog tool, for `--json` output. */
export interface ToolContract {
  readonly name: string;
  readonly description: string;
  readonly signature: string;
  readonly readOnly: boolean;
  readonly project: boolean;
  readonly inputSchema: JSONSchema7;
}

/** A `ToolContract` as the step-attachment and session daemon wires carry it. */
export const ToolContractSchema = z.object({
  name: z.string(),
  description: z.string(),
  signature: z.string(),
  readOnly: z.boolean(),
  project: z.boolean(),
  inputSchema: z.custom<JSONSchema7>((value) => typeof value === 'object' && value !== null && !Array.isArray(value)),
});
