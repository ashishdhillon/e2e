import { randomUUID } from 'node:crypto';
import { redactSecrets } from 'e2e/agent';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { antigravityLaunch, devinLaunch } from '../src/native-presets.ts';
import type { ServedTool } from '../src/mcp.ts';
import { agentEnvironment, registerAgentProviderKeys, startSession, type AgentLaunch } from '../src/session.ts';
import { AGENT, cleanups, scriptedAgent } from './scripted.ts';

const scope = { server_name: '{server}' };
const observation = { ...scope, tool_name: 'observe', arguments: {} };
const tools: readonly ServedTool[] = [{
  name: 'observe',
  description: 'Read the current screen.',
  inputSchema: z.object({}),
  readOnly: true,
  openWorld: false,
  run: async () => ({ text: 'Current screen' }),
}];

/** Devin's identifiers for a call and its input. */
function meta(name: string, args?: unknown): Record<string, unknown> {
  return { 'cognition.ai/toolName': name, ...(args === undefined ? {} : { 'cognition.ai/toolArgs': args }) };
}

/** One turn of structured ACP updates through the same session the executor uses. */
async function turn(moves: unknown[], served = tools, launch?: AgentLaunch) {
  const { env, log } = scriptedAgent([moves]);
  const ownTool = vi.fn();
  const session = await startSession({ ...launch, command: process.execPath, args: [AGENT], env }, served, new AbortController().signal, ownTool);
  cleanups.push(() => session.close());
  return { report: await session.prompt('Read the screen.'), log: log(), ownTool, server: session.serverName };
}

describe('ACP session errors', () => {
  it.each([
    ['Please log in to use Devin. Use `/login` to authenticate again.', 'the agent is not signed in: sign in with the agent CLI or configure its credentials. See https://e2e.com/docs/subscriptions#use-your-coding-agent'],
    ['The model is temporarily unavailable.', 'The model is temporarily unavailable.'],
  ])('classifies startup error %s without inspecting the command', async (startupError, message) => {
    const launch = { command: process.execPath, args: [AGENT], env: { ACP_SESSION_ERROR: startupError } };
    await expect(startSession(launch, tools, new AbortController().signal, vi.fn())).rejects.toMatchObject({ message });
  });

  it.each(['Please log in to use Devin.', 'The model is temporarily unavailable.'])('preserves the agent error at prompt time: %s', async (message) => {
    const launch = { command: process.execPath, args: [AGENT], env: { ACP_PROMPT_ERROR: message } };
    const session = await startSession(launch, tools, new AbortController().signal, vi.fn());
    cleanups.push(() => session.close());
    await expect(session.prompt('Read the screen.')).rejects.toMatchObject({ message });
  });

  it('treats an empty session model as unset', async () => {
    const launch = { command: process.execPath, args: [AGENT], env: { ACP_CURRENT_MODEL: '' } };
    const session = await startSession(launch, tools, new AbortController().signal, vi.fn());
    cleanups.push(() => session.close());
    expect(session.modelId).toBeUndefined();
  });

  it('sets thought_level after model and selects mode from updated configOptions', async () => {
    const { env, log } = scriptedAgent([]);
    const launch: AgentLaunch = {
      command: process.execPath,
      args: [AGENT],
      model: 'slow',
      effort: 'xhigh',
      mode: 'effort-mode',
      env: { ...env, ACP_SLOW_EFFORTS: '1', ACP_EFFORT_MODE: '1' },
    };
    const session = await startSession(launch, tools, new AbortController().signal, vi.fn());
    cleanups.push(() => session.close());
    const configs = log().flatMap((entry) => ('config' in entry ? [entry['config']] : []));
    expect(configs).toEqual([{ model: 'slow' }, { reasoning_effort: 'xhigh' }, { mode: 'effort-mode' }]);
  });

  it('rejects an unknown reasoning effort with offered values', async () => {
    const launch = { command: process.execPath, args: [AGENT], effort: 'ultra' };
    await expect(startSession(launch, tools, new AbortController().signal, vi.fn())).rejects.toMatchObject({
      code: 'INVALID_CONFIG',
      message: 'the agent does not offer reasoning effort ultra; it offers low, medium, high',
    });
  });

  it.each([
    { name: 'initially', launch: { effort: 'high', env: { ACP_NO_EFFORT: '1' } } },
    { name: 'after model selection returns empty configOptions', launch: { model: 'slow', effort: 'high', env: { ACP_SLOW_EFFORTS: 'none' } } },
  ])('rejects reasoning effort when no thought_level option is offered $name', async ({ launch }) => {
    await expect(
      startSession({ command: process.execPath, args: [AGENT], ...launch }, tools, new AbortController().signal, vi.fn()),
    ).rejects.toMatchObject({
      code: 'INVALID_CONFIG',
      message: 'the agent does not offer reasoning effort high',
    });
  });
});

it.each(['GEMINI_API_KEY', 'WINDSURF_API_KEY'])('redacts the effective Windows value of %s', (name) => {
  const key = `provider-key-${randomUUID()}`;
  const env = { [name.toLowerCase()]: key };
  registerAgentProviderKeys(env, 'linux');
  expect(redactSecrets(key)).toBe(key);
  registerAgentProviderKeys({ ...env, [name]: '' }, 'win32');
  expect(redactSecrets(key)).toBe(key);
  const effective = agentEnvironment({ [name]: 'inherited' }, env, 'win32');
  expect(effective).toEqual(env);
  registerAgentProviderKeys(effective, 'win32');
  expect(redactSecrets(key)).toBe(`<secret:${name}>`);
});

describe('Devin preset MCP wrapper metadata', () => {
  it('accepts discovery and tool calls on the step server', async () => {
    const { report, log, ownTool } = await turn([
      { ran: 'list servers', meta: meta('mcp_list_servers', {}) },
      { ran: 'list tools', rawInput: scope, meta: { 'cognition.ai/inferenceToolName': 'mcp_list_tools' }, updateMeta: { 'cognition.ai/mcpResultMeta': {} } },
      { ran: 'read resource', meta: meta('mcp_read_resource', { ...scope, resource_uri: 'mcp://status' }) },
      { own: 'approve observation', kind: 'execute', requestMeta: meta('mcp_call_tool', observation), status: 'completed' },
      { own: 'approve a direct MCP tool', meta: { ...meta('mcp__{server}__observe'), 'cognition.ai/inferenceToolName': 'mcp__{server}__observe' }, rawInput: {}, status: 'completed' },
      { ran: 'observe', kind: 'execute', rawInput: observation, meta: meta('mcp_call_tool') },
      { call: 'observe' },
    ], tools, devinLaunch({}));
    expect(log).toContainEqual({ permission: 'approve observation', outcome: { outcome: 'selected', optionId: 'yes' } });
    expect(log).toContainEqual({ permission: 'approve a direct MCP tool', outcome: { outcome: 'selected', optionId: 'yes' } });
    expect(log).toContainEqual(expect.objectContaining({ call: 'observe', result: expect.objectContaining({ content: [{ type: 'text', text: 'Current screen' }] }) }));
    expect(report.ran).toEqual([]);
    expect(report.rejected).toEqual([]);
    expect(ownTool).not.toHaveBeenCalled();
  });

  it('flags unapproved built-ins, text claims, and discovery or calls with the wrong scope', async () => {
    const moves = [
      { ran: 'another server', meta: meta('mcp_call_tool', { ...observation, server_name: 'other' }) },
      { ran: 'unknown tool', meta: meta('mcp_call_tool', { ...observation, tool_name: 'unknown' }) },
      { ran: 'list with an argument', meta: meta('mcp_list_servers', { server_name: 'other' }) },
      { ran: 'list without a server', meta: meta('mcp_list_tools') },
      { ran: 'list another server', meta: meta('mcp_list_tools', { server_name: 'other' }) },
      { ran: 'read another server', meta: meta('mcp_read_resource', { server_name: 'other', resource_uri: 'mcp://status' }) },
      { ran: 'conflicting metadata', rawInput: observation, meta: meta('mcp_call_tool', { ...observation, server_name: 'other' }) },
      { ran: 'conflicting names', rawInput: observation, meta: { ...meta('mcp_call_tool'), 'cognition.ai/inferenceToolName': 'exec' } },
      { ran: 'read', kind: 'read', rawInput: observation, meta: meta('read') },
      { ran: 'grep', kind: 'search', meta: meta('grep') },
      { ran: 'exec', kind: 'execute', meta: meta('exec'), status: 'failed' },
      { ran: 'edit', kind: 'edit', meta: meta('edit') },
      { ran: 'unmarked call with the step server in raw input', rawInput: observation },
      { ran: 'text input', rawInput: JSON.stringify(observation), meta: meta('mcp_call_tool') },
    ];
    const { report, ownTool } = await turn(moves, tools, devinLaunch({}));
    const rejected = moves.map((move) => move.ran);
    expect(report.ran).toEqual(rejected);
    expect(ownTool.mock.calls).toEqual(rejected.map((name) => [name]));
  });

  it('rejects permission for another server and accepts the following failed update', async () => {
    const { report, log, ownTool } = await turn([
      {
        own: 'list another server',
        kind: 'read',
        meta: meta('mcp_list_tools'),
        requestMeta: meta('mcp_list_tools', { server_name: 'other' }),
        status: 'failed',
      },
    ], tools, devinLaunch({}));
    expect(log).toContainEqual({ permission: 'list another server', outcome: { outcome: 'selected', optionId: 'no' } });
    expect(report.rejected).toEqual(['list another server']);
    expect(report.ran).toEqual([]);
    expect(ownTool).not.toHaveBeenCalled();
  });

  it('rejects conflicting or unrecognized MCP wrapper markers', async () => {
    const moves = [
      { ran: 'wrong wrapper', kind: 'other', rawInput: observation, meta: meta('exec') },
      { ran: 'missing name', kind: 'other', rawInput: observation, meta: { 'cognition.ai/toolArgs': observation } },
      { ran: 'different namespace', meta: { 'foreign.ai/toolName': 'mcp_list_tools', 'foreign.ai/toolArgs': scope } },
    ];
    const { report } = await turn(moves, tools, devinLaunch({}));
    expect(report.ran).toEqual(moves.map((move) => move.ran));
  });

  it('keeps judgment sessions tool-less', async () => {
    const { report } = await turn([{ ran: 'list servers', meta: meta('mcp_list_servers', {}) }], [], devinLaunch({}));
    expect(report.ran).toEqual(['list servers']);
  });
});

describe('ACP session tools with structured addresses', () => {
  it('allows an offered MCP tool that is reported in progress before its permission request', async () => {
    const { report, log, ownTool, server } = await turn([
      { own: 'Observe the screen', kind: 'other', rawInput: { server: '{server}', tool: 'observe' }, startsBeforePermission: true, status: 'completed' },
      { call: 'observe' },
    ]);
    expect(server).toMatch(/^[a-zA-Z0-9-]+$/);
    expect(log).toContainEqual({ permission: 'Observe the screen', outcome: { outcome: 'selected', optionId: 'yes' } });
    expect(log).toContainEqual(expect.objectContaining({ call: 'observe', result: expect.objectContaining({ content: [{ type: 'text', text: 'Current screen' }] }) }));
    expect(report.ran).toEqual([]);
    expect(report.rejected).toEqual([]);
    expect(ownTool).not.toHaveBeenCalled();
  });

  it('denies unknown, foreign, conflicting, title-only, and built-in tools', async () => {
    const { report, log, ownTool, server } = await turn([
      { own: 'Unknown tool', kind: 'other', rawInput: { server: '{server}', tool: 'unknown' }, status: 'failed' },
      { own: 'Foreign server', kind: 'other', rawInput: { server: 'foreign', tool: 'observe' }, status: 'failed' },
      { own: 'Name without address', name: 'mcp_{server}_observe', kind: 'other', rawInput: { toolSummary: 'Read' }, status: 'failed' },
      { own: 'Conflicting server aliases', kind: 'execute', rawInput: { server: '{server}', serverName: 'foreign', tool: 'observe' }, meta: { is_mcp_tool_call: true }, status: 'failed' },
      { own: 'Conflicting tool aliases', kind: 'other', rawInput: { server: '{server}', tool: 'observe', toolName: 'unknown' }, status: 'failed' },
      { own: 'Mixed foreign input', name: 'mcp_{server}_observe', kind: 'other', rawInput: { server: 'foreign', tool: 'observe', toolSummary: 'Read' }, status: 'failed' },
      { own: 'Run mcp_{server}_observe', kind: 'other', status: 'failed' },
      { own: 'Built-in read', kind: 'read', rawInput: { server: '{server}', tool: 'observe' }, status: 'failed' },
    ]);
    const rejected = ['Unknown tool', 'Foreign server', 'Name without address', 'Conflicting server aliases', 'Conflicting tool aliases', 'Mixed foreign input', `Run mcp_${server}_observe`, 'Built-in read'];
    expect(log.filter((entry) => 'permission' in entry)).toEqual(rejected.map((permission) => ({ permission, outcome: { outcome: 'selected', optionId: 'no' } })));
    expect(report.rejected).toEqual(rejected);
    expect(report.ran).toEqual([]);
    expect(ownTool).not.toHaveBeenCalled();
  });
});

describe('Antigravity preset tool names', () => {
  it('accepts only exact names for this session and rejects conflicting routing fields', async () => {
    const { report, log, ownTool } = await turn([
      { own: 'Observe', kind: 'other', name: 'mcp_{server}_observe', rawInput: { toolSummary: 'Read the screen' }, startsBeforePermission: true, status: 'completed' },
      { own: 'Different server', kind: 'other', name: 'mcp_foreign_observe', status: 'failed' },
      { own: 'Unknown tool', kind: 'other', name: 'mcp_{server}_unknown', status: 'failed' },
      { own: 'Contradicting address', kind: 'other', name: 'mcp_{server}_observe', rawInput: { server: 'foreign', tool: 'observe', toolSummary: 'Read' }, status: 'failed' },
      { own: 'Conflicting aliases', kind: 'other', name: 'mcp_{server}_observe', rawInput: { server: '{server}', serverName: 'foreign', tool: 'observe' }, status: 'failed' },
      { own: 'Built-in read', kind: 'read', name: 'mcp_{server}_observe', status: 'failed' },
    ], tools, antigravityLaunch({}));
    expect(log).toContainEqual({ permission: 'Observe', outcome: { outcome: 'selected', optionId: 'yes' } });
    expect(report.rejected).toEqual(['Different server', 'Unknown tool', 'Contradicting address', 'Conflicting aliases', 'Built-in read']);
    expect(ownTool).not.toHaveBeenCalled();
  });
});

it('requires the Devin preset to accept its discovery metadata', async () => {
  const { report } = await turn([{ ran: 'list tools', meta: meta('mcp_list_tools', scope) }]);
  expect(report.ran).toEqual(['list tools']);
});
