/** Compile-time assertions for `screen.webMcp` and the `webMcp` option. */
import type { WebContext, WebMcp, WebMcpTool, WebOptions, WebScreen } from '../../src/index.ts';
import type { JsonValue } from '@e2e-dev/core';

/** True only when A and B are the same type: `any`, `unknown`, and a dropped `readonly` all fail it. */
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
/** Compiles only when given `true`. */
function assertTrue<T extends true>(): T | undefined {
  return undefined;
}

assertTrue<Equal<WebScreen['webMcp'], WebMcp>>();

assertTrue<Equal<WebMcpTool, {
  readonly name: string;
  readonly description: string;
  readonly inputSchema?: JsonValue;
  readonly annotations?: {
    readonly readOnly?: boolean;
    readonly untrustedContent?: boolean;
    readonly consequential?: boolean;
  };
}>>();
assertTrue<Equal<Parameters<WebMcp['listTools']>, []>>();
assertTrue<Equal<ReturnType<WebMcp['listTools']>, Promise<readonly WebMcpTool[]>>>();
assertTrue<Equal<Parameters<WebMcp['callTool']>, [name: string, input?: { readonly [key: string]: JsonValue } | null | undefined]>>();
assertTrue<Equal<ReturnType<WebMcp['callTool']>, Promise<JsonValue>>>();

declare const context: WebContext;
declare const screen: WebScreen;
declare const tools: Awaited<ReturnType<WebMcp['listTools']>>;
declare const tool: WebMcpTool;

screen.webMcp.callTool('add', { a: 2, b: 40 });
screen.webMcp.callTool('refresh');
screen.webMcp.callTool('refresh', null);
// @ts-expect-error webMcp moved from context to screen
void context.webmcp;
// @ts-expect-error webMcp moved from context to screen
void context.webMcp;
// @ts-expect-error a tool name is a string
screen.webMcp.callTool(42);
// @ts-expect-error input is an object
screen.webMcp.callTool('add', 42);
// @ts-expect-error input is an object, not a list
screen.webMcp.callTool('add', [2, 40]);
// @ts-expect-error input is JSON, so it holds no function
screen.webMcp.callTool('add', { a: () => 2 });
// @ts-expect-error input is JSON, so it holds no Date
screen.webMcp.callTool('add', { at: new Date() });
// @ts-expect-error the list is read-only
tools.push(tool);
// @ts-expect-error a tool is read-only
tool.name = 'renamed';
// @ts-expect-error the hint is `readOnly`, not the spec's `readOnlyHint`
void tool.annotations?.readOnlyHint;
declare const other: WebScreen;
// @ts-expect-error the member cannot be replaced
screen.webMcp = other.webMcp;

assertTrue<Equal<WebOptions['webMcp'], boolean | undefined>>();
void ({ app: { url: 'https://app.example' }, webMcp: true } satisfies WebOptions);
// @ts-expect-error webMcp was renamed from webmcp
void ({ app: { url: 'https://app.example' }, webmcp: true } satisfies WebOptions);
// @ts-expect-error webMcp is a boolean
void ({ app: { url: 'https://app.example' }, webMcp: 'on' } satisfies WebOptions);
