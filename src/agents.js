// Sub-agents: the main agent can hand a task to a helper with a fresh context.
//
// A sub-agent is just another run of the same loop (runAgentTurn) with its own
// conversation, its own context manager and its own, read-only, tools. The
// main agent works with three tools:
//
//   spawn_agent({ task, inputs })  start a helper; returns its id immediately
//   wait_agents({ ids, mode })     block until all (or any) of them finish
//   agent_result({ id, offset })   show a finished helper's result again, a page at a time
//
// Spawning does not wait. That is what lets several helpers work at the same
// time even though the loop runs tool calls one by one: each spawn_agent call
// returns in a moment, and the helpers keep working in the background until
// the main agent calls wait_agents.
//
//   main:   [spawn 1][spawn 2][spawn 3][wait_agents ............][continues]
//   agent 1          ██████████████
//   agent 2                   ████████████████████
//   agent 3                            ███████████
//
// What every agent is doing is tracked in one registry. Its state changes
// only through events folded by a pure reducer (`reduce` below), so the whole
// history of a run is a list of events, and the state at any moment is
// `events.reduce(reduce, {})`.

export const MAX_RUNNING = 4;
// A result is the helper's final answer, not its whole conversation. The
// registry keeps all of it, but at most this much enters the main agent's
// context at once, so one talkative helper cannot fill it. The rest is a page
// away with agent_result.
export const MAX_RESULT_CHARS = 8_000;
// A helper that builds on earlier results gets them in its brief. Its own
// context is fresh, so it can take more, but not without limit.
const MAX_INPUT_CHARS = 20_000;
const MAX_SUMMARY_CHARS = 300;
// After compaction the main agent is reminded of its helpers (see buildRoster).
// All running ones are listed, and this many of the most recent finished ones.
const ROSTER_FINISHED = 10;

// ---------------------------------------------------------------------------
// State: a pure reducer over events
// ---------------------------------------------------------------------------

// Agent record: { id, task, inputs, status, result?, summary? }
// status: running -> done | step_limit | failed
export const reduce = (state, event) => {
  switch (event.type) {
    case 'agent_spawned':
      return {
        ...state,
        [event.id]: { id: event.id, task: event.task, inputs: event.inputs, status: 'running' },
      };
    case 'agent_finished':
      return {
        ...state,
        [event.id]: {
          ...state[event.id],
          status: event.status,
          result: event.result,
          summary: event.summary,
        },
      };
    default:
      return state;
  }
};

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

const clip = (text, max) =>
  text.length <= max ? text : `${text.slice(0, max)}\n...[${text.length - max} more characters]`;

// Helpers are asked to end with "SUMMARY: <one sentence>". That sentence is
// what the roster shows once the full result is pruned or summarised.
export const extractSummary = (text) => {
  const lines = [...text.matchAll(/^SUMMARY:\s*(.+)$/gm)];
  const summary = lines.length
    ? lines.at(-1)[1]
    : text.trim().split('\n')[0] || '(no answer)';
  return clip(summary.trim(), MAX_SUMMARY_CHARS);
};

// The first message a helper sees. It never sees the main conversation, only
// the task and the results of earlier helpers it was told to build on. Those
// come straight from the registry, so the main agent does not have to copy
// them into its own messages (and pay for them twice).
export const buildBrief = (task, inputAgents) =>
  [
    `Task from the main agent:\n${task}`,
    inputAgents.length > 0 &&
      'Results from earlier helpers, to build on:\n\n' +
        inputAgents
          .map((agent) =>
            `<agent-result id="${agent.id}" task="${agent.task}">\n${clip(agent.result, MAX_INPUT_CHARS)}\n</agent-result>`)
          .join('\n\n'),
  ]
    .filter(Boolean)
    .join('\n\n');

// One page of a result. When there is more, the page ends with the exact call
// that shows the next one.
export const pageOf = (agent, offset = 0) => {
  if (offset > 0 && offset >= agent.result.length) {
    return `[Nothing after character ${offset}: the result is ${agent.result.length} characters long.]`;
  }
  const end = offset + MAX_RESULT_CHARS;
  const rest = agent.result.length - end;
  const more = rest > 0
    ? `\n...[${rest} more characters: agent_result({ id: "${agent.id}", offset: ${end} })]`
    : '';
  return agent.result.slice(offset, end) + more;
};

const reportFor = (agent, offset = 0) =>
  [
    `## Agent ${agent.id} (${agent.status})`,
    `Task: ${agent.task}`,
    offset > 0 && `(continuing from character ${offset})`,
    '',
    pageOf(agent, offset),
  ]
    .filter((line) => line !== false)
    .join('\n');

// A reminder of every helper, built from the registry rather than written by a
// model. The main agent's context manager puts it at the top of the
// conversation whenever it prunes or compacts. A pruned wait_agents result or a
// summary that forgets a helper therefore cannot make the main agent start the
// same work again, or lose track of one that is still running.
export const buildRoster = (state, finishedToShow = ROSTER_FINISHED) => {
  const agents = Object.values(state);
  if (agents.length === 0) return null;

  const running = agents.filter((a) => a.status === 'running');
  const finished = agents.filter((a) => a.status !== 'running');
  const shown = finished.slice(-finishedToShow);
  const hidden = finished.length - shown.length;

  const line = (agent) =>
    agent.status === 'running'
      ? `- ${agent.id} (running) "${clip(agent.task, 80)}": collect it with wait_agents.`
      : `- ${agent.id} (${agent.status}) "${clip(agent.task, 80)}": ${agent.summary}`;

  return [
    '## Agents',
    'Helpers started earlier in this session. Their work is done or under way: do not start it again. ' +
      'agent_result shows a finished result.',
    ...[...running, ...shown].sort((a, b) => Number(a.id) - Number(b.id)).map(line),
    hidden > 0 && `- ...and ${hidden} older finished helper(s); their ids start at 1.`,
  ]
    .filter(Boolean)
    .join('\n');
};

// ---------------------------------------------------------------------------
// Running one helper
// ---------------------------------------------------------------------------

const lastAssistantText = (messages) =>
  messages.findLast((m) => m.role === 'assistant' && m.content)?.content ?? '';

export const WRAP_UP =
  'You have used all your steps, so this is your last reply. Do not call any more tools. ' +
  'Report what you found so far, say what you could not finish, and end with the SUMMARY line.';

// A helper that runs out of steps usually stops mid-investigation, and its
// last words are a half-thought like "Now let me check parse.js". So it gets
// one more model call to report what it has. The tool menu is still sent,
// because some providers reject a history with tool calls but no tools; the
// prompt tells it not to use them. If that last call fails or still asks for
// a tool, the result falls back to its last words.
const wrapUp = async (messages, { callModel, tools, fitContext = async (c) => c }) => {
  try {
    const conversation = await fitContext([...messages, { role: 'user', content: WRAP_UP }]);
    const reply = await callModel(conversation, tools);
    return reply.content?.trim() || lastAssistantText(messages);
  } catch {
    return lastAssistantText(messages);
  }
};

// Runs a helper to completion and turns its conversation into a result. The
// loop and its dependencies are passed in, so tests can use fakes.
export const runChildAgent = async ({ runAgentTurn, systemPrompt, brief, ...dependencies }) => {
  const messages = await runAgentTurn({
    ...dependencies,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: brief },
    ],
  });
  const last = messages.at(-1);
  const finished = last?.role === 'assistant' && !last.tool_calls;
  return finished
    ? { status: 'done', text: lastAssistantText(messages) }
    : { status: 'step_limit', text: await wrapUp(messages, dependencies) };
};

// ---------------------------------------------------------------------------
// The registry and the three tools
// ---------------------------------------------------------------------------

// `runChild({ id, brief })` runs one helper and resolves to { status, text }.
// The composition root (index.js) builds it, because it knows about the model,
// the workspace and approval.
export const createAgents = ({ runChild, maxRunning = MAX_RUNNING, onEvent = () => {} }) => {
  // The only mutable state of the whole system lives in this closure.
  let state = {};
  const events = [];
  const promises = new Map(); // id -> promise that settles when the agent finishes
  let nextId = 1;

  const dispatch = (event) => {
    events.push(event);
    state = reduce(state, event);
    onEvent(event);
  };

  const runningIds = () => Object.values(state).filter((a) => a.status === 'running').map((a) => a.id);
  const unknown = (ids) => ids.filter((id) => !state[id]);

  const start = (id, brief) =>
    runChild({ id, brief })
      // The whole answer is kept; pageOf decides how much the main agent sees.
      .then(({ status, text }) => ({ status, result: text || '(no answer)' }))
      .catch((error) => ({ status: 'failed', result: `Error: ${error.message}` }))
      .then(({ status, result }) =>
        dispatch({ type: 'agent_finished', id, status, result, summary: extractSummary(result) }));

  const spawn = async (_workspace, { task, inputs = [] }) => {
    if (!task?.trim()) return 'Error: task must not be empty.';
    if (runningIds().length >= maxRunning) {
      return `Error: ${maxRunning} agents are already running. Wait for some of them first.`;
    }
    const missing = unknown(inputs);
    if (missing.length) return `Error: unknown agent id(s): ${missing.join(', ')}.`;
    const unfinished = inputs.filter((id) => state[id].status === 'running');
    if (unfinished.length) {
      return `Error: agent(s) ${unfinished.join(', ')} have not finished. Wait for them before using their results.`;
    }

    const id = String(nextId++);
    dispatch({ type: 'agent_spawned', id, task, inputs });
    promises.set(id, start(id, buildBrief(task, inputs.map((i) => state[i]))));

    // Shorter than the pruning note, so it is never pruned. Replaced by "run
    // the tool again", it could make the model start the same work twice.
    return `Started agent ${id}. Collect its result with wait_agents.`;
  };

  const wait = async (_workspace, { ids, mode = 'all' }) => {
    if (!ids?.length) return 'Error: give at least one agent id.';
    const missing = unknown(ids);
    if (missing.length) return `Error: unknown agent id(s): ${missing.join(', ')}.`;

    const pending = ids.map((id) => promises.get(id));
    await (mode === 'any' ? Promise.race(pending) : Promise.all(pending));

    const agents = ids.map((id) => state[id]);
    const finished = agents.filter((a) => a.status !== 'running');
    const stillRunning = agents.filter((a) => a.status === 'running').map((a) => a.id);
    const running = stillRunning.length ? `Still running: ${stillRunning.join(', ')}.` : null;

    // When this is pruned, the roster still lists every helper with its summary.
    return [...finished.map((agent) => reportFor(agent)), running].filter(Boolean).join('\n\n');
  };

  // Cheap and safe to repeat: if this output is pruned, "run the tool again"
  // is exactly the right advice.
  const result = async (_workspace, { id, offset = 0 }) => {
    const agent = state[id];
    if (!agent) return `Error: unknown agent id "${id}".`;
    if (agent.status === 'running') return `Agent ${id} is still running. Use wait_agents.`;
    if (!Number.isInteger(offset) || offset < 0) return 'Error: offset must be a whole number, 0 or more.';
    return reportFor(agent, offset);
  };

  return {
    handlers: new Map([
      ['spawn_agent', spawn],
      ['wait_agents', wait],
      ['agent_result', result],
    ]),
    getState: () => state,
    // The reminder the main agent's context manager puts at the top.
    roster: () => buildRoster(state),
    getEvents: () => [...events],
    // Waits for every running agent, so none is still asking for approval
    // when the chat prompt comes back. Returns how many there were.
    settle: async () => {
      const ids = runningIds();
      await Promise.all(ids.map((id) => promises.get(id)));
      return ids.length;
    },
  };
};
