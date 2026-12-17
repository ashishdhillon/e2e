import type { AgentLaunch } from './session.ts';
import { isNamedTool, mcpAddressOf, recordOf, type ToolIdentity } from './tool-identity.ts';
import type { NativeAcpOptions } from './types.ts';

export function devinLaunch(options: NativeAcpOptions): AgentLaunch {
  return {
    command: 'devin',
    args: [...(options.args ?? []), 'acp', ...(options.model === undefined ? [] : ['--model', options.model])],
    env: options.env,
    effort: options.effort,
    signIn: 'run `devin auth login` or set WINDSURF_API_KEY',
    isSignInError: (error) => /^(?:Authentication required|Please log in)\b/i.test(error.message),
    toolIdentity: devinToolIdentity,
  };
}

export function antigravityLaunch(options: NativeAcpOptions): AgentLaunch {
  return {
    command: 'agy',
    args: [...(options.args ?? []), 'acp'],
    env: options.env,
    model: options.model,
    effort: options.effort,
    signIn: 'run `agy acp --login`',
    toolIdentity: antigravityToolIdentity,
  };
}

/** Antigravity reports the tool name separately from its summary. */
const antigravityToolIdentity: ToolIdentity = (call, _requestMeta, server, tools) => {
  const name = call.name;
  if (name == null || !name.startsWith('mcp_')) return undefined;
  const prefix = `mcp_${server}_`;
  const address = mcpAddressOf(call.rawInput);
  return call.kind === 'other' && isNamedTool(name, prefix, tools)
    && (address === undefined || (address?.server === server && address.tool === name.slice(prefix.length)));
};

const COGNITION_TOOL_NAME = 'cognition.ai/toolName';
const COGNITION_INFERENCE_TOOL_NAME = 'cognition.ai/inferenceToolName';
const COGNITION_TOOL_ARGS = 'cognition.ai/toolArgs';

/** Reads the Cognition extension. An invalid claim denies the call without falling back to another format. */
const devinToolIdentity: ToolIdentity = (call, requestMeta, serverName, ours) => {
  const meta = call['_meta'];
  const names = [meta?.[COGNITION_TOOL_NAME], meta?.[COGNITION_INFERENCE_TOOL_NAME], requestMeta?.[COGNITION_TOOL_NAME], requestMeta?.[COGNITION_INFERENCE_TOOL_NAME]]
    .filter((name) => name !== undefined);
  const explicitArgs = [meta?.[COGNITION_TOOL_ARGS], requestMeta?.[COGNITION_TOOL_ARGS]].filter((input) => input != null);
  if (names.length === 0 && explicitArgs.length === 0) return undefined;
  const name = names[0];
  if (ours.size === 0 || names.some((reported) => reported !== name)) return false;
  if (isNamedTool(name, `mcp__${serverName}__`, ours)) return true;
  const inputs = [call.rawInput, ...explicitArgs].filter((input) => input != null);
  if (name === 'mcp_list_servers') return inputs.every((input) => recordOf(input) && Object.keys(input).length === 0);
  return inputs.length > 0 && inputs.every((input) => wrapperInputAllowed(name, input, serverName, ours));
};

/** The routing fields of the server-scoped MCP wrappers. */
function wrapperInputAllowed(name: unknown, input: unknown, serverName: string, ours: ReadonlySet<string>): boolean {
  if (!recordOf(input) || input['server_name'] !== serverName) return false;
  const keys = Object.keys(input);
  switch (name) {
    case 'mcp_list_tools':
      return keys.length === 1;
    case 'mcp_read_resource':
      return keys.length === 2 && typeof input['resource_uri'] === 'string';
    case 'mcp_call_tool':
      return typeof input['tool_name'] === 'string'
        && ours.has(input['tool_name'])
        && keys.every((key) => key === 'server_name' || key === 'tool_name' || key === 'arguments');
    default:
      return false;
  }
}

