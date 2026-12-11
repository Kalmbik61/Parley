// Journals of a native Grok conversation (`updates.jsonl` and `events.jsonl`), written by hand: the records the readers
// of `grok/journal.ts` and `feed/grok-feed.ts` look at, in the order and with the times of a short session.

export type GrokJournalName = 'two-turns' | 'interactions' | 'paste-cancel' | 'mcp-permission';

export interface GrokJournalRows {
  updates: string[];
  events: string[];
}

/** The plan the `interactions` journal writes into `plan.md` of its conversation directory. */
export const PLAN_MD = '# Create b.txt\n\n## Step\n\n1. Write `b.txt` in the current directory.\n';

const COLORS = [{ label: 'Red', description: 'Prefer red.' }, { label: 'Blue', description: 'Prefer blue.' }];
const CURL = 'curl -sI https://example.com | head -1';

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

/** A record writer: `up` appends to updates.jsonl with the next event id, `ev` to events.jsonl. */
function writer(id: string, day: string) {
  const updates: string[] = [];
  const events: string[] = [];
  let count = 0;
  const when = (time: string) => Date.parse(`${day}T${time}Z`);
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
      events.push(JSON.stringify({ ts: `${day}T${time}Z`, type, ...extra }));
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
  const w = writer(id, '2026-12-05');
  w.ev('19:35:56.237', 'turn_started', { turn_number: 0 });
  w.ev('19:35:56.317', 'mcp_server_connected', { server_name: 'server-1', transport: 'stdio', tool_count: 3 });
  turn(w, 'prompt-1', { prompt: '19:35:56.493', answer: '19:36:05.907', end: '19:36:06.215' },
    'Reply with exactly the text PROBE-ONE and nothing else.', 'PROBE-ONE');
  w.ev('19:36:06.196', 'turn_ended', { outcome: 'completed' });
  w.ev('19:36:08.485', 'turn_started', { turn_number: 1 });
  w.up('19:36:08.653', 'user_message_chunk', text('Run the shell command `echo probe-two` and report its output.'));
  w.up('19:36:12.475', 'agent_message_chunk', text("I'll run that command and report the output."), { promptId: 'prompt-2' });
  w.up('19:36:12.483', 'tool_call', { toolCallId: 'call-1', title: 'run_terminal_command', rawInput: { command: 'echo probe-two' } },
    { promptId: 'prompt-2' });
  w.ev('19:36:12.457', 'tool_started', { tool_name: 'run_terminal_command' });
  w.ev('19:36:12.559', 'permission_requested', { tool_name: 'run_terminal_command' });
  w.ev('19:36:12.563', 'permission_resolved', { tool_name: 'run_terminal_command', decision: 'allow', wait_ms: 3 });
  w.up('19:36:12.836', 'tool_call_update', { toolCallId: 'call-1', kind: 'execute', title: 'Execute `echo probe-two`',
    rawInput: { variant: 'Bash', command: 'echo probe-two' } }, { promptId: 'prompt-2' });
  w.up('19:36:14.306', 'tool_call_update', { toolCallId: 'call-1', status: 'completed',
    content: [{ type: 'content', content: { type: 'text', text: 'probe-two\n' } }] }, { promptId: 'prompt-2' });
  w.ev('19:36:12.980', 'tool_completed', { tool_name: 'run_terminal_command', outcome: 'success', tool_call_id: 'call-1' });
  w.up('19:36:14.441', 'agent_message_chunk', text('The command printed:\n\n```\nprobe-two\n```\n\nExit code: 0.'), { promptId: 'prompt-2' });
  w.up('19:36:14.713', 'turn_completed', { prompt_id: 'prompt-2', stop_reason: 'end_turn' });
  w.ev('19:36:14.693', 'turn_ended', { outcome: 'completed' });
  return { updates: w.updates, events: w.events };
}

function pasteCancel(id: string): GrokJournalRows {
  const w = writer(id, '2026-12-05');
  w.ev('19:43:49.194', 'mcp_server_connected', { server_name: 'server-1', transport: 'stdio', tool_count: 3 });
  w.ev('19:44:29.370', 'turn_started', { turn_number: 0 });
  turn(w, 'prompt-1', { prompt: '19:44:29.552', answer: '19:44:36.433', end: '19:44:36.743' },
    'Reply with exactly: LINE-A\nthen on a second line: LINE-B', 'LINE-A\nLINE-B');
  w.ev('19:44:36.723', 'turn_ended', { outcome: 'completed' });
  w.ev('19:44:38.287', 'turn_started', { turn_number: 1 });
  turn(w, 'prompt-2', { prompt: '19:44:38.445', answer: '19:44:43.148', end: '19:44:43.172' },
    'Write the numbers from 1 to 400, one per line.', '1\n2\n3\n4\n5', 'cancelled', { cancellationCategory: 'MidTurnAbort' });
  w.ev('19:44:43.148', 'turn_ended', { outcome: 'cancelled', cancellation_category: 'mid_turn_abort' });
  return { updates: w.updates, events: w.events };
}

function mcpPermission(id: string): GrokJournalRows {
  const w = writer(id, '2026-12-06');
  const call = 'call-mcp-1';
  w.ev('10:49:07.680', 'tool_started', { tool_name: 'use_tool' });
  w.ev('10:49:07.681', 'permission_requested', { tool_name: 'use_tool' });
  w.up('10:49:07.718', 'tool_call', { toolCallId: call, title: 'use_tool', rawInput: { tool_name: 'parley__get_map', tool_input: {} } },
    { promptId: 'prompt-1' });
  w.up('10:51:52.214', 'tool_call_update', { toolCallId: call, kind: 'other', title: 'parley__get_map', locations: [],
    rawInput: { variant: 'UseTool', tool_name: 'parley__get_map', tool_input: {} } }, { promptId: 'prompt-1' });
  w.ev('10:51:52.205', 'permission_resolved', { tool_name: 'use_tool', decision: 'allow', wait_ms: 164524 });
  w.ev('10:51:52.206', 'mcp_tool_call_started', { server_name: 'parley', tool_name: 'get_map', call_id: 'parley__get_map' });
  w.ev('10:51:52.212', 'mcp_tool_call_completed', { server_name: 'parley', tool_name: 'get_map', call_id: 'parley__get_map', success: true });
  w.up('10:51:54.516', 'tool_call_update', { toolCallId: call, status: 'completed',
    rawOutput: { type: 'MCP', tool_name: 'get_map', server_name: 'parley', output: { OkayOutput: 'map' } } }, { promptId: 'prompt-1' });
  w.ev('10:51:52.214', 'tool_completed', { tool_name: 'use_tool', outcome: 'success', tool_call_id: call });
  w.ev('10:51:52.214', 'loop_started', { loop_index: 2 });
  w.ev('10:51:54.516', 'first_token');
  return { updates: w.updates, events: w.events };
}

/**
 * Four turns of one conversation, at the times the activity and card tests step through: an auto-allowed write, a
 * question (answered Blue), a plan review and an approved write, and a command that waits for a real permission.
 */
function interactions(id: string): GrokJournalRows {
  const w = writer(id, '2026-12-05');
  const planFile = `/home/dev/.grok/sessions/%2Fwork%2Fproject/${id}/plan.md`;
  const edit = (name: string, content: string) => ({ kind: 'edit', title: `Write \`${name}\``,
    content: [{ type: 'diff', path: name, oldText: '', newText: content }], rawInput: { variant: 'Write', file_path: name, content } });

  // Turn 0: a write that the TUI allows by itself.
  w.ev('19:37:09.546', 'turn_started', { turn_number: 0 });
  w.ev('19:37:09.633', 'mcp_server_connected', { server_name: 'server-1', transport: 'stdio', tool_count: 3 });
  w.up('19:37:09.769', 'user_message_chunk', text('Create a file named probe.txt in the current directory containing the single line hello. Use your file writing tool, not the shell.'));
  w.up('19:37:15.314', 'agent_message_chunk', text("I'll create `probe.txt` with the single line `hello`."), { promptId: 'prompt-0' });
  w.ev('19:37:15.298', 'tool_started', { tool_name: 'write' });
  w.up('19:37:15.322', 'tool_call', { toolCallId: 'call-write-1', title: 'write',
    rawInput: { file_path: '/work/project/probe.txt', content: 'hello\n' } }, { promptId: 'prompt-0' });
  w.ev('19:37:15.394', 'permission_requested', { tool_name: 'write' });
  w.ev('19:37:15.394', 'permission_resolved', { tool_name: 'write', decision: 'allow', wait_ms: 0 });
  w.up('19:37:15.411', 'tool_call_update', { toolCallId: 'call-write-1', ...edit('/work/project/probe.txt', 'hello\n') }, { promptId: 'prompt-0' });
  w.ev('19:37:15.611', 'tool_completed', { tool_name: 'write', outcome: 'success', tool_call_id: 'call-write-1' });
  w.up('19:37:16.833', 'tool_call_update', { toolCallId: 'call-write-1', status: 'completed',
    content: edit('/work/project/probe.txt', 'hello\n').content }, { promptId: 'prompt-0' });
  w.up('19:37:16.894', 'agent_message_chunk', text('Created `probe.txt`.'), { promptId: 'prompt-0' });
  w.ev('19:37:17.147', 'turn_ended', { outcome: 'completed' });
  w.up('19:37:17.165', 'turn_completed', { prompt_id: 'prompt-0', stop_reason: 'end_turn' });

  // Turn 1: a question the human answers in the TUI.
  w.ev('19:37:33.031', 'turn_started', { turn_number: 1 });
  w.up('19:37:33.186', 'user_message_chunk', text('Use your ask-user-question tool to ask me one multiple-choice question: which color do I prefer, with options Red and Blue.'));
  w.up('19:37:41.343', 'agent_message_chunk', text("I'll ask which color you prefer."), { promptId: 'prompt-1' });
  w.ev('19:37:41.327', 'tool_started', { tool_name: 'ask_user_question' });
  w.up('19:37:41.351', 'tool_call', { toolCallId: 'call-ask-1', title: 'ask_user_question',
    rawInput: { questions: [{ question: 'Which color do you prefer?', options: COLORS }] } }, { promptId: 'prompt-1' });
  w.ev('19:37:41.432', 'permission_requested', { tool_name: 'ask_user_question' });
  w.ev('19:37:41.432', 'permission_resolved', { tool_name: 'ask_user_question', decision: 'allow', wait_ms: 0 });
  w.up('19:37:41.440', 'tool_call_update', { toolCallId: 'call-ask-1', kind: 'other', title: 'Ask: Which color do you prefer?', locations: [],
    rawInput: { variant: 'AskUserQuestion', questions: [{ question: 'Which color do you prefer?', options: COLORS, multiSelect: null }] } },
  { promptId: 'prompt-1' });
  w.ev('19:38:26.933', 'tool_completed', { tool_name: 'ask_user_question', outcome: 'success', tool_call_id: 'call-ask-1' });
  const answered = 'User has answered your questions: "Which color do you prefer?"="Blue". You can now continue with the user\'s answers in mind.';
  w.up('19:38:28.174', 'tool_call_update', { toolCallId: 'call-ask-1', status: 'completed',
    content: [{ type: 'content', content: { type: 'text', text: answered } }],
    rawOutput: { type: 'AskUserQuestion', UserAnswered: { message: answered, answers: [{ question: 'Which color do you prefer?',
      options: ['Red', 'Blue'], descriptions: ['Prefer red.', 'Prefer blue.'], picked: ['Blue'] }] } } }, { promptId: 'prompt-1' });
  w.up('19:38:28.240', 'agent_message_chunk', text('Blue'), { promptId: 'prompt-1' });
  w.ev('19:38:28.493', 'turn_ended', { outcome: 'completed' });
  w.up('19:38:28.512', 'turn_completed', { prompt_id: 'prompt-1', stop_reason: 'end_turn' });

  // Turn 2: a plan the human approves, then the write it names.
  w.up('19:38:58.321', 'current_mode_update', { currentModeId: 'plan' });
  w.ev('19:38:58.333', 'turn_started', { turn_number: 2 });
  w.up('19:38:58.523', 'user_message_chunk', text('Plan how to create a file named b.txt. One step only. Then present the plan for my approval.'));
  w.up('19:39:02.774', 'agent_message_chunk', text("I'll write a one-step plan and present it."), { promptId: 'prompt-2' });
  w.ev('19:39:02.754', 'tool_started', { tool_name: 'search_replace' });
  w.up('19:39:02.782', 'tool_call', { toolCallId: 'call-plan-1', title: 'search_replace',
    rawInput: { file_path: planFile, new_string: PLAN_MD, old_string: '' } }, { promptId: 'prompt-2' });
  w.up('19:39:02.987', 'tool_call_update', { toolCallId: 'call-plan-1', ...edit(planFile, PLAN_MD), title: `Edit \`${planFile}\`` },
    { promptId: 'prompt-2' });
  w.ev('19:39:03.213', 'tool_completed', { tool_name: 'search_replace', outcome: 'success', tool_call_id: 'call-plan-1' });
  w.up('19:39:04.875', 'tool_call_update', { toolCallId: 'call-plan-1', status: 'completed' }, { promptId: 'prompt-2' });
  w.ev('19:39:04.854', 'tool_started', { tool_name: 'exit_plan_mode' });
  w.up('19:39:04.883', 'tool_call', { toolCallId: 'call-plan-2', title: 'exit_plan_mode', rawInput: {} }, { promptId: 'prompt-2' });
  w.ev('19:39:04.960', 'permission_requested', { tool_name: 'exit_plan_mode' });
  w.ev('19:39:04.960', 'permission_resolved', { tool_name: 'exit_plan_mode', decision: 'allow', wait_ms: 0 });
  w.up('19:39:04.970', 'tool_call_update', { toolCallId: 'call-plan-2', kind: 'other', title: 'Plan: Exit', locations: [],
    rawInput: { variant: 'ExitPlanMode' } }, { promptId: 'prompt-2' });
  w.up('19:39:18.477', 'current_mode_update', { currentModeId: 'default' });
  w.ev('19:39:18.614', 'tool_completed', { tool_name: 'exit_plan_mode', outcome: 'success', tool_call_id: 'call-plan-2' });
  w.up('19:39:21.068', 'tool_call_update', { toolCallId: 'call-plan-2', status: 'completed', title: 'Plan mode exited',
    content: [{ type: 'content', content: { type: 'text', text: `Plan file: ${planFile}` } }],
    rawOutput: { type: 'ExitPlanMode', PlanReady: { message: 'Your plan has been approved.', plan_content: PLAN_MD, plan_file_path: planFile } } },
  { promptId: 'prompt-2' });
  w.up('19:39:22.151', 'agent_message_chunk', text("The plan is approved. I'll create `b.txt`."), { promptId: 'prompt-2' });
  w.ev('19:39:22.131', 'tool_started', { tool_name: 'write' });
  w.up('19:39:22.163', 'tool_call', { toolCallId: 'call-write-2', title: 'write', rawInput: { file_path: '/work/project/b.txt', content: 'b\n' } },
    { promptId: 'prompt-2' });
  w.ev('19:39:22.249', 'permission_requested', { tool_name: 'write' });
  w.ev('19:39:22.250', 'permission_resolved', { tool_name: 'write', decision: 'allow', wait_ms: 0 });
  w.up('19:39:22.268', 'tool_call_update', { toolCallId: 'call-write-2', ...edit('/work/project/b.txt', 'b\n') }, { promptId: 'prompt-2' });
  w.ev('19:39:22.542', 'tool_completed', { tool_name: 'write', outcome: 'success', tool_call_id: 'call-write-2' });
  w.up('19:39:24.284', 'tool_call_update', { toolCallId: 'call-write-2', status: 'completed', content: edit('/work/project/b.txt', 'b\n').content },
    { promptId: 'prompt-2' });
  w.up('19:39:24.427', 'agent_message_chunk', text('Created `b.txt`.'), { promptId: 'prompt-2' });
  w.ev('19:39:24.692', 'turn_ended', { outcome: 'completed' });
  w.up('19:39:24.718', 'turn_completed', { prompt_id: 'prompt-2', stop_reason: 'end_turn' });

  // Turn 3: a command that asks for a real permission for 16 seconds.
  w.up('19:40:13.117', 'current_mode_update', { currentModeId: 'default' });
  w.ev('19:40:13.140', 'turn_started', { turn_number: 3 });
  w.up('19:40:13.293', 'user_message_chunk', text(`Run the shell command \`${CURL}\` and report the first line.`));
  w.ev('19:40:16.315', 'tool_started', { tool_name: 'run_terminal_command' });
  w.up('19:40:16.355', 'tool_call', { toolCallId: 'call-curl-1', title: 'run_terminal_command',
    rawInput: { command: CURL, description: 'Fetch example.com status line' } }, { promptId: 'prompt-3' });
  w.ev('19:40:16.444', 'permission_requested', { tool_name: 'run_terminal_command' });
  w.up('19:40:16.461', 'tool_call_update', { toolCallId: 'call-curl-1', kind: 'execute', title: `Execute \`${CURL}\``,
    rawInput: { variant: 'Bash', command: CURL, description: 'Fetch example.com status line' } }, { promptId: 'prompt-3' });
  w.ev('19:40:32.643', 'permission_resolved', { tool_name: 'run_terminal_command', decision: 'allow', wait_ms: 16199 });
  w.ev('19:40:33.352', 'tool_completed', { tool_name: 'run_terminal_command', outcome: 'success', tool_call_id: 'call-curl-1' });
  w.up('19:40:35.062', 'tool_call_update', { toolCallId: 'call-curl-1', status: 'completed',
    content: [{ type: 'content', content: { type: 'text', text: 'HTTP/2 200 \r\n' } }] }, { promptId: 'prompt-3' });
  w.up('19:40:35.224', 'agent_message_chunk', text('HTTP/2 200'), { promptId: 'prompt-3' });
  w.ev('19:40:35.495', 'turn_ended', { outcome: 'completed' });
  w.up('19:40:35.513', 'turn_completed', { prompt_id: 'prompt-3', stop_reason: 'end_turn' });
  return { updates: w.updates, events: w.events };
}

const builders: Record<GrokJournalName, (id: string) => GrokJournalRows> = {
  'two-turns': twoTurns, interactions, 'paste-cancel': pasteCancel, 'mcp-permission': mcpPermission,
};

/** The lines of `updates.jsonl` and `events.jsonl` of the named conversation, for the session id. */
export const grokJournal = (name: GrokJournalName, id: string): GrokJournalRows => builders[name](id);
