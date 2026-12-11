// Journals of a native Grok conversation (`updates.jsonl` and `events.jsonl`), written by hand: the records the readers
// of `grok/journal.ts` and `feed/grok-feed.ts` look at, in the order of a short session at round made-up times.

export type GrokJournalName = 'two-turns' | 'interactions' | 'paste-cancel' | 'mcp-permission';

export interface GrokJournalRows {
  updates: string[];
  events: string[];
}

/** The plan the `interactions` journal writes into `plan.md` of its conversation directory. */
export const PLAN_MD = '# Make b.txt\n\n1. Write b.txt.\n';

const COLORS = [{ label: 'Red', description: 'The red one.' }, { label: 'Blue', description: 'The blue one.' }];
const CURL = 'curl -sI https://example.com | head -1';
const DAY = '2030-01-01';

/** The `x.ai/tool` tag Grok puts on the calls of its tools: the name and the kind the readers sort by. */
const TOOLS: Record<string, { name: string; kind: string }> = {
  'call-1': { name: 'run_terminal_command', kind: 'execute' },
  'call-mcp-1': { name: 'use_tool', kind: 'use_tool' },
  'call-write-1': { name: 'write', kind: 'write' },
  'call-write-2': { name: 'write', kind: 'write' },
  'call-ask-1': { name: 'ask_user_question', kind: 'ask_user' },
  'call-plan-1': { name: 'search_replace', kind: 'edit' },
  'call-plan-2': { name: 'exit_plan_mode', kind: 'exit_plan' },
  'call-curl-1': { name: 'run_terminal_command', kind: 'execute' },
};

/** A record writer; times are `HH:MM:SS` of 2030-01-01. `up` appends to updates.jsonl with the next event id, `ev` to events.jsonl. */
function writer(id: string) {
  const updates: string[] = [];
  const events: string[] = [];
  let count = 0;
  const when = (time: string) => Date.parse(`${DAY}T${time}.000Z`);
  return {
    updates, events,
    up(time: string, sessionUpdate: string, extra: Record<string, unknown> = {}, meta: Record<string, unknown> = {}) {
      const tool = typeof extra.toolCallId === 'string' ? TOOLS[extra.toolCallId] : undefined;
      updates.push(JSON.stringify({ timestamp_us: when(time) * 1000,
        method: sessionUpdate === 'turn_completed' ? '_x.ai/session/update' : 'session/update',
        params: { sessionId: id, _meta: { eventId: `${id}-${++count}`, ...meta },
          update: { sessionUpdate, ...extra, ...(tool === undefined ? {} : { _meta: { 'x.ai/tool': tool } }) } } }));
    },
    ev(time: string, type: string, extra: Record<string, unknown> = {}) {
      events.push(JSON.stringify({ ts: `${DAY}T${time}.000Z`, type, ...extra }));
    },
  };
}
type Writer = ReturnType<typeof writer>;

const text = (value: string) => ({ content: { type: 'text', text: value } });

/** A turn of a prompt, its answer and its end. */
function turn(w: Writer, promptId: string, at: { prompt: string; answer: string; end: string }, prompt: string, answer: string,
  stop = 'end_turn', meta: Record<string, unknown> = {}) {
  w.up(at.prompt, 'user_message_chunk', text(prompt));
  w.up(at.answer, 'agent_message_chunk', text(answer), { promptId });
  w.up(at.end, 'turn_completed', { prompt_id: promptId, stop_reason: stop }, meta);
}

function twoTurns(id: string): GrokJournalRows {
  const w = writer(id);
  w.ev('00:00:01', 'turn_started', { turn_number: 0 });
  w.ev('00:00:01', 'mcp_server_connected', { server_name: 'server-1', transport: 'stdio', tool_count: 3 });
  turn(w, 'prompt-1', { prompt: '00:00:02', answer: '00:00:05', end: '00:00:06' }, 'Say alpha.', 'alpha');
  w.ev('00:00:06', 'turn_ended', { outcome: 'completed' });
  w.ev('00:00:10', 'turn_started', { turn_number: 1 });
  w.up('00:00:11', 'user_message_chunk', text('Run `echo beta` and show the output.'));
  w.up('00:00:12', 'agent_message_chunk', text("I'll run it."), { promptId: 'prompt-2' });
  w.ev('00:00:13', 'tool_started', { tool_name: 'run_terminal_command' });
  w.up('00:00:13', 'tool_call', { toolCallId: 'call-1', title: 'run_terminal_command', rawInput: { command: 'echo beta' } },
    { promptId: 'prompt-2' });
  w.ev('00:00:13', 'permission_requested', { tool_name: 'run_terminal_command' });
  w.ev('00:00:13', 'permission_resolved', { tool_name: 'run_terminal_command', decision: 'allow', wait_ms: 0 });
  w.up('00:00:14', 'tool_call_update', { toolCallId: 'call-1', kind: 'execute', title: 'Execute `echo beta`',
    rawInput: { variant: 'Bash', command: 'echo beta' } }, { promptId: 'prompt-2' });
  w.ev('00:00:15', 'tool_completed', { tool_name: 'run_terminal_command', outcome: 'success', tool_call_id: 'call-1' });
  w.up('00:00:15', 'tool_call_update', { toolCallId: 'call-1', status: 'completed',
    content: [{ type: 'content', content: { type: 'text', text: 'beta\n' } }] }, { promptId: 'prompt-2' });
  w.up('00:00:16', 'agent_message_chunk', text('It printed:\n\n```\nbeta\n```\n\nExit code: 0.'), { promptId: 'prompt-2' });
  w.ev('00:00:17', 'turn_ended', { outcome: 'completed' });
  w.up('00:00:17', 'turn_completed', { prompt_id: 'prompt-2', stop_reason: 'end_turn' });
  return { updates: w.updates, events: w.events };
}

function pasteCancel(id: string): GrokJournalRows {
  const w = writer(id);
  w.ev('00:00:01', 'turn_started', { turn_number: 0 });
  turn(w, 'prompt-1', { prompt: '00:00:02', answer: '00:00:05', end: '00:00:06' }, 'Say hi\nthen bye', 'hi\nbye');
  w.ev('00:00:06', 'turn_ended', { outcome: 'completed' });
  w.ev('00:00:10', 'turn_started', { turn_number: 1 });
  turn(w, 'prompt-2', { prompt: '00:00:11', answer: '00:00:13', end: '00:00:14' }, 'Count slowly.', '1\n2\n3', 'cancelled',
    { cancellationCategory: 'MidTurnAbort' });
  w.ev('00:00:14', 'turn_ended', { outcome: 'cancelled', cancellation_category: 'mid_turn_abort' });
  return { updates: w.updates, events: w.events };
}

function mcpPermission(id: string): GrokJournalRows {
  const w = writer(id);
  const call = 'call-mcp-1';
  w.ev('00:00:01', 'tool_started', { tool_name: 'use_tool' });
  w.ev('00:00:01', 'permission_requested', { tool_name: 'use_tool' });
  w.up('00:00:02', 'tool_call', { toolCallId: call, title: 'use_tool', rawInput: { tool_name: 'parley__get_map', tool_input: {} } },
    { promptId: 'prompt-1' });
  w.up('00:02:01', 'tool_call_update', { toolCallId: call, kind: 'other', title: 'parley__get_map', locations: [],
    rawInput: { variant: 'UseTool', tool_name: 'parley__get_map', tool_input: {} } }, { promptId: 'prompt-1' });
  w.ev('00:02:01', 'permission_resolved', { tool_name: 'use_tool', decision: 'allow', wait_ms: 120000 });
  w.ev('00:02:01', 'mcp_tool_call_started', { server_name: 'parley', tool_name: 'get_map', call_id: 'parley__get_map' });
  w.ev('00:02:01', 'mcp_tool_call_completed', { server_name: 'parley', tool_name: 'get_map', call_id: 'parley__get_map', success: true });
  w.up('00:02:02', 'tool_call_update', { toolCallId: call, status: 'completed',
    rawOutput: { type: 'MCP', tool_name: 'get_map', server_name: 'parley', output: { OkayOutput: 'map' } } }, { promptId: 'prompt-1' });
  w.ev('00:02:01', 'tool_completed', { tool_name: 'use_tool', outcome: 'success', tool_call_id: call });
  w.ev('00:02:01', 'loop_started', { loop_index: 2 });
  w.ev('00:02:02', 'first_token');
  return { updates: w.updates, events: w.events };
}

/**
 * Four turns of one conversation, at the times the activity and card tests step through (see `INTERACTION_TIMES`): an
 * auto-allowed write, a question (answered Blue), a plan review and an approved write, and a command that waits for a
 * real permission.
 */
function interactions(id: string): GrokJournalRows {
  const w = writer(id);
  const planFile = `/home/dev/.grok/sessions/%2Fwork%2Fproject/${id}/plan.md`;
  const edit = (name: string, content: string) => ({ kind: 'edit', title: `Write \`${name}\``,
    content: [{ type: 'diff', path: name, oldText: '', newText: content }], rawInput: { variant: 'Write', file_path: name, content } });

  // Turn 0: a write that the TUI allows by itself.
  w.ev('00:00:10', 'turn_started', { turn_number: 0 });
  w.ev('00:00:10', 'mcp_server_connected', { server_name: 'server-1', transport: 'stdio', tool_count: 3 });
  w.up('00:00:11', 'user_message_chunk', text('Create hello.txt with one line.'));
  w.up('00:00:12', 'agent_message_chunk', text("I'll create it."), { promptId: 'prompt-0' });
  w.ev('00:00:13', 'tool_started', { tool_name: 'write' });
  w.up('00:00:13', 'tool_call', { toolCallId: 'call-write-1', title: 'write',
    rawInput: { file_path: '/work/project/hello.txt', content: 'hello\n' } }, { promptId: 'prompt-0' });
  w.ev('00:00:13', 'permission_requested', { tool_name: 'write' });
  w.ev('00:00:13', 'permission_resolved', { tool_name: 'write', decision: 'allow', wait_ms: 0 });
  w.up('00:00:14', 'tool_call_update', { toolCallId: 'call-write-1', ...edit('/work/project/hello.txt', 'hello\n') }, { promptId: 'prompt-0' });
  w.ev('00:00:14', 'tool_completed', { tool_name: 'write', outcome: 'success', tool_call_id: 'call-write-1' });
  w.up('00:00:15', 'tool_call_update', { toolCallId: 'call-write-1', status: 'completed',
    content: edit('/work/project/hello.txt', 'hello\n').content }, { promptId: 'prompt-0' });
  w.up('00:00:16', 'agent_message_chunk', text('Created hello.txt.'), { promptId: 'prompt-0' });
  w.ev('00:00:17', 'turn_ended', { outcome: 'completed' });
  w.up('00:00:17', 'turn_completed', { prompt_id: 'prompt-0', stop_reason: 'end_turn' });

  // Turn 1: a question the human answers in the TUI.
  w.ev('00:00:30', 'turn_started', { turn_number: 1 });
  w.up('00:00:31', 'user_message_chunk', text('Ask me which color I prefer, Red or Blue.'));
  w.up('00:00:40', 'agent_message_chunk', text("I'll ask."), { promptId: 'prompt-1' });
  w.ev('00:00:41', 'tool_started', { tool_name: 'ask_user_question' });
  w.up('00:00:41', 'tool_call', { toolCallId: 'call-ask-1', title: 'ask_user_question',
    rawInput: { questions: [{ question: 'Which color?', options: COLORS }] } }, { promptId: 'prompt-1' });
  w.ev('00:00:41', 'permission_requested', { tool_name: 'ask_user_question' });
  w.ev('00:00:41', 'permission_resolved', { tool_name: 'ask_user_question', decision: 'allow', wait_ms: 0 });
  w.up('00:00:42', 'tool_call_update', { toolCallId: 'call-ask-1', kind: 'other', title: 'Ask: Which color?', locations: [],
    rawInput: { variant: 'AskUserQuestion', questions: [{ question: 'Which color?', options: COLORS, multiSelect: null }] } },
  { promptId: 'prompt-1' });
  w.ev('00:01:26', 'tool_completed', { tool_name: 'ask_user_question', outcome: 'success', tool_call_id: 'call-ask-1' });
  const answered = 'User has answered your questions: "Which color?"="Blue".';
  w.up('00:01:28', 'tool_call_update', { toolCallId: 'call-ask-1', status: 'completed',
    content: [{ type: 'content', content: { type: 'text', text: answered } }],
    rawOutput: { type: 'AskUserQuestion', UserAnswered: { message: answered, answers: [{ question: 'Which color?',
      options: ['Red', 'Blue'], descriptions: ['The red one.', 'The blue one.'], picked: ['Blue'] }] } } }, { promptId: 'prompt-1' });
  w.up('00:01:28', 'agent_message_chunk', text('Blue'), { promptId: 'prompt-1' });
  w.ev('00:01:29', 'turn_ended', { outcome: 'completed' });
  w.up('00:01:29', 'turn_completed', { prompt_id: 'prompt-1', stop_reason: 'end_turn' });

  // Turn 2: a plan the human approves, then the write it names.
  w.up('00:01:59', 'current_mode_update', { currentModeId: 'plan' });
  w.ev('00:02:00', 'turn_started', { turn_number: 2 });
  w.up('00:02:01', 'user_message_chunk', text('Plan a file b.txt in one step, then ask me to approve.'));
  w.up('00:02:02', 'agent_message_chunk', text("I'll write the plan."), { promptId: 'prompt-2' });
  w.ev('00:02:03', 'tool_started', { tool_name: 'search_replace' });
  w.up('00:02:03', 'tool_call', { toolCallId: 'call-plan-1', title: 'search_replace',
    rawInput: { file_path: planFile, new_string: PLAN_MD, old_string: '' } }, { promptId: 'prompt-2' });
  w.up('00:02:04', 'tool_call_update', { toolCallId: 'call-plan-1', ...edit(planFile, PLAN_MD), title: `Edit \`${planFile}\`` },
    { promptId: 'prompt-2' });
  w.ev('00:02:04', 'tool_completed', { tool_name: 'search_replace', outcome: 'success', tool_call_id: 'call-plan-1' });
  w.up('00:02:05', 'tool_call_update', { toolCallId: 'call-plan-1', status: 'completed' }, { promptId: 'prompt-2' });
  w.ev('00:02:06', 'tool_started', { tool_name: 'exit_plan_mode' });
  w.up('00:02:06', 'tool_call', { toolCallId: 'call-plan-2', title: 'exit_plan_mode', rawInput: {} }, { promptId: 'prompt-2' });
  w.ev('00:02:06', 'permission_requested', { tool_name: 'exit_plan_mode' });
  w.ev('00:02:06', 'permission_resolved', { tool_name: 'exit_plan_mode', decision: 'allow', wait_ms: 0 });
  w.up('00:02:07', 'tool_call_update', { toolCallId: 'call-plan-2', kind: 'other', title: 'Plan: Exit', locations: [],
    rawInput: { variant: 'ExitPlanMode' } }, { promptId: 'prompt-2' });
  w.up('00:02:20', 'current_mode_update', { currentModeId: 'default' });
  w.ev('00:02:21', 'tool_completed', { tool_name: 'exit_plan_mode', outcome: 'success', tool_call_id: 'call-plan-2' });
  w.up('00:02:22', 'tool_call_update', { toolCallId: 'call-plan-2', status: 'completed', title: 'Plan mode exited',
    content: [{ type: 'content', content: { type: 'text', text: `Plan file: ${planFile}` } }],
    rawOutput: { type: 'ExitPlanMode', PlanReady: { message: 'Your plan has been approved.', plan_content: PLAN_MD, plan_file_path: planFile } } },
  { promptId: 'prompt-2' });
  w.up('00:02:23', 'agent_message_chunk', text("Approved. I'll create b.txt."), { promptId: 'prompt-2' });
  w.ev('00:02:24', 'tool_started', { tool_name: 'write' });
  w.up('00:02:24', 'tool_call', { toolCallId: 'call-write-2', title: 'write', rawInput: { file_path: '/work/project/b.txt', content: 'b\n' } },
    { promptId: 'prompt-2' });
  w.ev('00:02:24', 'permission_requested', { tool_name: 'write' });
  w.ev('00:02:24', 'permission_resolved', { tool_name: 'write', decision: 'allow', wait_ms: 0 });
  w.up('00:02:25', 'tool_call_update', { toolCallId: 'call-write-2', ...edit('/work/project/b.txt', 'b\n') }, { promptId: 'prompt-2' });
  w.ev('00:02:25', 'tool_completed', { tool_name: 'write', outcome: 'success', tool_call_id: 'call-write-2' });
  w.up('00:02:26', 'tool_call_update', { toolCallId: 'call-write-2', status: 'completed', content: edit('/work/project/b.txt', 'b\n').content },
    { promptId: 'prompt-2' });
  w.up('00:02:27', 'agent_message_chunk', text('Created b.txt.'), { promptId: 'prompt-2' });
  w.ev('00:02:28', 'turn_ended', { outcome: 'completed' });
  w.up('00:02:28', 'turn_completed', { prompt_id: 'prompt-2', stop_reason: 'end_turn' });

  // Turn 3: a command that asks for a real permission for 18 seconds.
  w.up('00:02:59', 'current_mode_update', { currentModeId: 'default' });
  w.ev('00:03:00', 'turn_started', { turn_number: 3 });
  w.up('00:03:01', 'user_message_chunk', text(`Run \`${CURL}\` and show the first line.`));
  w.ev('00:03:02', 'tool_started', { tool_name: 'run_terminal_command' });
  w.up('00:03:02', 'tool_call', { toolCallId: 'call-curl-1', title: 'run_terminal_command',
    rawInput: { command: CURL, description: 'Check the status line' } }, { promptId: 'prompt-3' });
  w.ev('00:03:02', 'permission_requested', { tool_name: 'run_terminal_command' });
  w.up('00:03:03', 'tool_call_update', { toolCallId: 'call-curl-1', kind: 'execute', title: `Execute \`${CURL}\``,
    rawInput: { variant: 'Bash', command: CURL, description: 'Check the status line' } }, { promptId: 'prompt-3' });
  w.ev('00:03:20', 'permission_resolved', { tool_name: 'run_terminal_command', decision: 'allow', wait_ms: 18000 });
  w.ev('00:03:22', 'tool_completed', { tool_name: 'run_terminal_command', outcome: 'success', tool_call_id: 'call-curl-1' });
  w.up('00:03:23', 'tool_call_update', { toolCallId: 'call-curl-1', status: 'completed',
    content: [{ type: 'content', content: { type: 'text', text: 'HTTP/2 200 \r\n' } }] }, { promptId: 'prompt-3' });
  w.up('00:03:24', 'agent_message_chunk', text('HTTP/2 200'), { promptId: 'prompt-3' });
  w.ev('00:03:25', 'turn_ended', { outcome: 'completed' });
  w.up('00:03:25', 'turn_completed', { prompt_id: 'prompt-3', stop_reason: 'end_turn' });
  return { updates: w.updates, events: w.events };
}

/** The moments (`HH:MM:SS` of 2030-01-01) at which the `interactions` journal shows each state; the tests step to them. */
export const INTERACTION_TIMES = {
  started: '2030-01-01T00:00:00.000Z',
  first: '00:00:01', working: '00:00:14', ended: '00:00:20',
  question: '00:00:42', questionOpen: '00:01:27', answered: '00:01:28', questionEnded: '00:01:30',
  plan: '00:02:08', planApproved: '00:02:22', writing: '00:02:24', planEnded: '00:02:30',
  permission: '00:03:04', permissionAllowed: '00:03:21', permissionEnded: '00:03:30',
} as const;

const builders: Record<GrokJournalName, (id: string) => GrokJournalRows> = {
  'two-turns': twoTurns, interactions, 'paste-cancel': pasteCancel, 'mcp-permission': mcpPermission,
};

/** The lines of `updates.jsonl` and `events.jsonl` of the named conversation, for the session id. */
export const grokJournal = (name: GrokJournalName, id: string): GrokJournalRows => builders[name](id);
