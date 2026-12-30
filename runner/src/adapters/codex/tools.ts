// The threadbear tools for Codex threads. Codex can't take the in-process
// SDK MCP server Claude threads get, so the same tools go in as dynamic
// tools (experimental): a `threadbear` namespace given at thread/start, and
// item/tool/call requests answered by running the same handlers.
//
// Spike 1 (27 Oct): tools given at thread/start survive thread/resume in a
// new process (they're stored in the rollout's session_meta), although
// thread/resume takes no dynamicTools. So:
//  - the handlers are built for the session's own thread on every start and
//    resume, and looked up by namespace and tool name;
//  - a thread's tool list is frozen at thread/start, so a call for a tool
//    this runner doesn't have (renamed or removed since) gets success: false
//    and a sentence, never a JSON-RPC error, and a tool whose arguments have
//    changed takes the old ones too (formFor).
import { z } from 'zod';
import { FILING_PROJECTS, guideLine, SERVER_NAME, SHOWING_THE_USER } from '../../threadbear-mcp.ts';
import { gateThreadbearTool, type ToolGateDeps } from '../tool-gate.ts';
import { userLine } from '../../user-name.ts';
import { CODEX_ONE_REPLY_DESCRIPTION, END_TURN_TOOL } from '../../needs.ts';
import { settleToolArgs } from '../../tool-args.ts';
import type { DynamicToolCallParams, DynamicToolCallResponse, DynamicToolSpec } from './types.ts';

// What the SDK's tool() makes (buildThreadbearTools' array), loosely typed
// so tools with different argument shapes fit in one list.
export type ToolDefinition = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>; // a zod raw shape
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  handler: (args: any, extra: unknown) => Promise<{ content?: unknown[]; isError?: boolean }>;
  annotations?: { readOnlyHint?: boolean };
  // A tool whose arguments have changed shape: the version of it this call
  // was written for, as the thread's list may be older than this runner.
  formFor?: (args: unknown) => ToolDefinition;
};

export const NAMESPACE = SERVER_NAME;

// Codex rejects a namespace description over 1,024 characters (and with it
// the whole thread/start), so this stays a short summary. The longer
// guidance on when to use each tool goes in as developer instructions.
export const NAMESPACE_DESCRIPTION =
  "Tools that manage Threadbear, the app the user runs agent threads in, which this thread runs in: threads, schedules, projects, show_options, pin and show_panel for showing the user things, and end_turn to finish every turn.";
export const NAMESPACE_DESCRIPTION_MAX = 1024;

// Codex lists these to the model only when it looks them up, so a thread
// starts lighter: each with what the thread is told it's for. A tool not
// named here is always listed.
const RARE_TOOLS: Record<string, string> = {
  show_panel: 'open a panel or Usage',
  list_schedules: "what's set for later",
  update_schedule: 'change one',
  delete_schedule: 'cancel one',
  create_project: 'set one up',
  leave_project: 'take a thread out',
  list_accounts: 'logins, room left',
  update_thread: 'rename, archive, snooze',
  move_thread: 'work in another folder from now on',
  interrupt_thread: 'stop one',
  delete_thread: 'for good',
};
// why: in the namespace's description, as a resume doesn't send the developer
// instructions' guidance again. By name, as a search by topic also finds the
// connectors' tools, and Codex cuts the middle out of a long answer.
const rareToolsLine = (names: string[]) =>
  ` These are yours too, only not listed up front: ${names.map((n) => `${n} (${RARE_TOOLS[n]})`).join(', ')}. When a request fits one, look up that one name among all your tools (not its topic) and call it, before you answer or do it another way; never say one is missing, or that it is done, without that.`;

// Said as developer instructions at thread/start, next to the thread's
// projects brief: the same guidance Claude threads get in the MCP server's
// instructions.
const GUIDE = guideLine();
const GUIDANCE_HEAD =
  userLine() +
  (GUIDE ? `${GUIDE} ` : '') +
  "This thread's threadbear tools manage Threadbear itself: list and read threads, start new ones, message them, rename, snooze, archive, move and delete them, and schedule messages for later. " +
  'Use move_thread when the work belongs in another folder (for example a repo), so this thread runs there from the next turn. ' +
  `${SHOWING_THE_USER} ` +
  `${FILING_PROJECTS} `;
export const TOOL_GUIDANCE =
  GUIDANCE_HEAD +
  // Before, not after: Codex's final answer ends its turn (needs.ts).
  'End every turn by calling end_turn as your last tool call, just before your final answer, with a short summary of what you did (the user reads it first) and anything they have to do.';
// With one reply (needs.ts), the final answer after end_turn is the reply.
const ONE_REPLY_TOOL_GUIDANCE =
  GUIDANCE_HEAD +
  'End every turn by calling end_turn as your last tool call, then writing your reply as your final answer: it is the only text the user sees from the turn.';

// Which guidance a thread's tools call for: one reply's end_turn has its
// own description.
export function toolGuidance(tools: ToolDefinition[]): string {
  return tools.some((t) => t.name === END_TURN_TOOL && t.description === CODEX_ONE_REPLY_DESCRIPTION) ? ONE_REPLY_TOOL_GUIDANCE : TOOL_GUIDANCE;
}

// The tools as one dynamic-tool namespace, with JSON Schema from zod.
// why: Luna has every tool loaded, as with some to look up it now and then
// skips one it has; so does a thread whose model isn't known.
export function dynamicToolSpecs(tools: ToolDefinition[], model?: string): DynamicToolSpec[] {
  if (!tools.length) return [];
  const rare = !model || /luna/i.test(model) ? [] : tools.filter((t) => Object.hasOwn(RARE_TOOLS, t.name)).map((t) => t.name);
  return [
    {
      type: 'namespace',
      name: NAMESPACE,
      description: NAMESPACE_DESCRIPTION + (rare.length ? rareToolsLine(rare) : ''),
      tools: tools.map((t) => ({
        type: 'function',
        name: t.name,
        description: t.description,
        inputSchema: jsonSchema(t),
        ...(rare.includes(t.name) ? { deferLoading: true } : {}),
      })),
    },
  ];
}

export function jsonSchema(t: ToolDefinition): unknown {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const schema = z.toJSONSchema(z.object(t.inputSchema as any)) as Record<string, unknown>;
  delete schema.$schema;
  return schema;
}

function text(t: string, success: boolean): DynamicToolCallResponse {
  return { contentItems: [{ type: 'inputText', text: t }], success };
}

// Codex never asks before a client-side tool, so the runner does (tool-gate.ts).
export type CodexToolsDeps = ToolGateDeps;

// Answers item/tool/call for one session's thread. A call from a subagent
// acts for the parent thread, like everything else the subagent does.
export class CodexTools {
  private byName = new Map<string, ToolDefinition>();
  private deps: CodexToolsDeps;

  constructor(tools: ToolDefinition[], deps: CodexToolsDeps) {
    for (const t of tools) this.byName.set(t.name, t);
    this.deps = deps;
  }

  async call(params: DynamicToolCallParams, o: { fromChild: boolean; signal: AbortSignal }): Promise<DynamicToolCallResponse> {
    const ns = params?.namespace ?? null;
    const name = typeof params?.tool === 'string' ? params.tool : '';
    const known = ns === NAMESPACE ? this.byName.get(name) : undefined;
    if (!known) {
      const shown = ns ? `${ns}.${name}` : name;
      return text(
        `Threadbear has no tool called ${shown || '(unnamed)'} any more. This thread's tool list was fixed when it started; the threadbear tools it has now are: ${[...this.byName.keys()].join(', ') || 'none'}.`,
        false,
      );
    }
    const sent = params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments) ? (params.arguments as Record<string, unknown>) : {};
    // end_turn checks its own (formFor).
    const settled = name === END_TURN_TOOL ? { args: sent } : settleToolArgs(name, Object.keys(known.inputSchema), sent);
    if ('problem' in settled) return text(settled.problem, false);
    const raw = settled.args;
    const tool = known.formFor?.(raw) ?? known;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const parsed = z.object(tool.inputSchema as any).safeParse(raw);
    if (!parsed.success) return text(`Those arguments don't fit ${name}: ${z.prettifyError(parsed.error)}`, false);
    const args = parsed.data as Record<string, unknown>;
    const gate = await gateThreadbearTool(this.deps, {
      fullName: `mcp__${NAMESPACE}__${name}`,
      readOnlyHint: tool.annotations?.readOnlyHint,
      args,
      toolUseId: o.fromChild ? undefined : params.callId,
      signal: o.signal,
    });
    if (!gate.allowed) return text(gate.message, false);
    try {
      const result = await tool.handler(args, { signal: o.signal });
      const out = (result.content ?? [])
        .map((c) => (c && typeof c === 'object' && (c as { type?: string }).type === 'text' ? String((c as { text?: unknown }).text ?? '') : ''))
        .filter(Boolean)
        .join('\n');
      return text(out, !result.isError);
    } catch (e) {
      return text((e as Error)?.message ?? String(e), false);
    }
  }
}
