/**
 * Structured session snapshots, catalog projections, and call-result metadata
 * shared by `SessionHost`, the CLI daemon, and the IPC wire protocol.
 */

import type { ErrorCategory } from '@e2e-dev/core/lib/internal/errors';
import type { HeldTestAttachment } from '../run/step-attachment-wire.ts';
import type { SessionCatalog } from '../session-tools/catalog.ts';
import type { ToolContract } from '../session-tools/tool-contract.ts';
import { catalogLine, catalogTool, describeToolDetail, toolContract, unavailableSessionTool, type McpToolResult } from '../session-tools/tools.ts';
import type { SessionHints } from '../session-tools/surface.ts';

/** Summary of one live session, for `e2e session list`. */
export interface SessionInfo {
  readonly id: string;
  readonly kind: 'standalone' | 'attached';
  readonly target: string;
  readonly platform?: string | undefined;
  readonly engine?: { readonly name: string; readonly version: string } | undefined;
  readonly headed: boolean;
  readonly actions: number;
  readonly openedAt: string;
  readonly lastActivityAt: string;
  readonly outputDir?: string | undefined;
}

/** A session's opening text and metadata. */
export interface OpenSessionResult {
  readonly id: string;
  readonly target: string;
  readonly platform?: string | undefined;
  readonly engine?: { readonly name: string; readonly version: string } | undefined;
  readonly headed: boolean;
  readonly outputDir?: string | undefined;
  readonly text: string;
}

/** A session's catalog or one tool's contract, with the text that renders it. */
export type CatalogInfo =
  | {
      readonly kind: 'list';
      readonly sessionId: string;
      readonly target: string;
      readonly text: string;
      readonly tools: readonly ToolContract[];
    }
  | {
      readonly kind: 'detail';
      readonly sessionId: string;
      readonly target: string;
      readonly text: string;
      readonly tool: ToolContract;
    };

/** What a close reports: whether a session was open to close, and what happened. */
export interface SessionClose {
  readonly closed: boolean;
  readonly text: string;
}

/** Tool call result plus session metadata and classified error details. */
export interface CallResultWithMeta {
  /** An attached worker redacts the name with the held test's secrets. */
  readonly tool?: string;
  readonly sessionId: string;
  readonly outputDir?: string | undefined;
  readonly result: McpToolResult;
  readonly errorCode?: string | undefined;
  readonly errorCategory?: ErrorCategory | undefined;
}

/** Builds the catalog or single-tool contract for a standalone session. */
export function standaloneCatalogInfo(
  session: {
    readonly id: string;
    readonly targetName: string;
    readonly catalog: SessionCatalog;
    readonly redact: (text: string) => string;
  },
  hints: SessionHints,
  tool: string | undefined,
): CatalogInfo {
  if (tool === undefined) {
    const lines = Object.entries(session.catalog.tools).map(([name, spec]) =>
      catalogLine(name, spec, session.catalog.readOnly.has(name), session.redact),
    );
    const text = [
      `Session ${session.id} on target "${session.targetName}": ${Object.keys(session.catalog.tools).length} tools. Run one with ${hints.callSyntax}; ${hints.toolDetailExample()} shows a tool's arguments.`,
      ...lines,
    ].join('\n');
    return {
      kind: 'list',
      sessionId: session.id,
      target: session.targetName,
      text,
      tools: Object.entries(session.catalog.tools).map(([name, spec]) =>
        toolContract(name, spec, session.catalog.readOnly.has(name), session.catalog.project.has(name), session.redact),
      ),
    };
  }
  const found = catalogTool(session.catalog, tool);
  if (found === undefined) throw unavailableSessionTool(session.targetName, session.catalog, tool, hints.gateway);
  return {
    kind: 'detail',
    sessionId: session.id,
    target: session.targetName,
    text: describeToolDetail(tool, found, session.catalog.readOnly.has(tool)),
    tool: toolContract(tool, found, session.catalog.readOnly.has(tool), session.catalog.project.has(tool), session.redact),
  };
}

/** Builds the catalog or single-tool contract for an attached held-test session. */
export async function attachedCatalogInfo(
  session: {
    readonly id: string;
    readonly targetName: string;
    readonly attachment: Pick<HeldTestAttachment, 'opening' | 'detail'>;
  },
  hints: SessionHints,
  tool: string | undefined,
): Promise<CatalogInfo> {
  if (tool !== undefined) {
    const detail = await session.attachment.detail(tool);
    return { kind: 'detail', sessionId: session.id, target: session.targetName, text: detail.text, tool: detail.tool };
  }
  const { catalog, tools } = session.attachment.opening;
  const text = [
    `Session ${session.id} on target "${session.targetName}": ${catalog.length} tools. ` +
      `Run one with ${hints.callSyntax}. Use ${hints.toolDetailExample()} to see a tool's arguments.`,
    ...catalog,
  ].join('\n');
  return { kind: 'list', sessionId: session.id, target: session.targetName, text, tools };
}
