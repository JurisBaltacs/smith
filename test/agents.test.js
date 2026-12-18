// Tests for sub-agents. No real LLM and no real helpers: `runChild` is a fake
// whose finishing time the test controls.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  reduce,
  extractSummary,
  buildBrief,
  createAgents,
  runChildAgent,
  buildRoster,
  MAX_RESULT_CHARS,
  WRAP_UP,
} from '../src/agents.js';
import { runAgentTurn } from '../src/agentLoop.js';
import { createToolExecutor, readOnlyHandlers } from '../src/tools/dispatch.js';
import { validateReadOnlyCommand } from '../src/tools/bash.js';
import { oneAtATime } from '../src/approval.js';
import {
  compactConversation,
  createContextManager,
  PRUNED_NOTE,
  SUMMARY_PREFIX,
  NOTE_HEADER,
} from '../src/context.js';

const toolCall = (id, name, args) => ({
  id,
  type: 'function',
  function: { name, arguments: JSON.stringify(args) },
});

// A fake helper that finishes only when the test says so.
const controllableChildren = () => {
  const finish = {};
  const briefs = {};
  const runChild = ({ id, brief }) => {
    briefs[id] = brief;
    return new Promise((resolve, reject) => {
      finish[id] = (text, status = 'done') => resolve({ status, text });
      finish[`fail${id}`] = (message) => reject(new Error(message));
    });
  };
  return { runChild, finish, briefs };
};

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('reduce: is pure and folds events into agent records', () => {
  const events = [
    { type: 'agent_spawned', id: '1', task: 't', inputs: [] },
    { type: 'agent_finished', id: '1', status: 'done', result: 'r', summary: 's' },
  ];
  const before = {};
  const state = events.reduce(reduce, before);
  assert.deepEqual(state, { 1: { id: '1', task: 't', inputs: [], status: 'done', result: 'r', summary: 's' } });
  assert.deepEqual(before, {}, 'the old state is not changed');
  assert.equal(reduce(state, { type: 'something_else' }), state);
});

test('summary: uses the last SUMMARY line, or the first line as a fallback', () => {
  assert.equal(extractSummary('long text\nSUMMARY: early\nmore\nSUMMARY: the real one'), 'the real one');
  assert.equal(extractSummary('First line.\nSecond line.'), 'First line.');
  assert.equal(extractSummary(''), '(no answer)');
});

test('spawn: returns at once, and helpers run in parallel until waited for', async () => {
  const { runChild, finish } = controllableChildren();
  const agents = createAgents({ runChild });
  const spawn = agents.handlers.get('spawn_agent');
  const wait = agents.handlers.get('wait_agents');

  const first = await spawn('/ws', { task: 'look at A', inputs: [] });
  await spawn('/ws', { task: 'look at B', inputs: [] });
  assert.match(first, /Started agent 1/);
  assert.deepEqual(
    Object.values(agents.getState()).map((a) => a.status),
    ['running', 'running'],
    'both are running at the same time',
  );

  // "any" returns as soon as one finishes; the other is reported as running.
  const waiting = wait('/ws', { ids: ['1', '2'], mode: 'any' });
  finish[2]('B is fine.\nSUMMARY: B checked, no issues.');
  const any = await waiting;
  assert.match(any, /## Agent 2 \(done\)/);
  assert.match(any, /Still running: 1\./);
  assert.doesNotMatch(any, /## Agent 1/);

  finish[1]('A has a bug.\nSUMMARY: A breaks on empty input.');
  const all = await wait('/ws', { ids: ['1', '2'], mode: 'all' });
  assert.match(all, /## Agent 1 \(done\)[\s\S]*## Agent 2 \(done\)/);
  assert.deepEqual(agents.getEvents().map((e) => e.type),
    ['agent_spawned', 'agent_spawned', 'agent_finished', 'agent_finished']);
});

test('spawn: refuses empty tasks, unknown or unfinished inputs, and too many at once', async () => {
  const { runChild, finish } = controllableChildren();
  const agents = createAgents({ runChild, maxRunning: 2 });
  const spawn = agents.handlers.get('spawn_agent');

  assert.match(await spawn('/ws', { task: ' ', inputs: [] }), /must not be empty/);
  assert.match(await spawn('/ws', { task: 't', inputs: ['9'] }), /unknown agent/);
  await spawn('/ws', { task: 'a', inputs: [] });
  assert.match(await spawn('/ws', { task: 'b', inputs: ['1'] }), /have not finished/);
  await spawn('/ws', { task: 'c', inputs: [] });
  assert.match(await spawn('/ws', { task: 'd', inputs: [] }), /2 agents are already running/);

  finish[1]('done');
  await tick();
  assert.match((await spawn('/ws', { task: 'e', inputs: [] })), /Started agent 3/);
});

test('inputs: a finished result goes into the new helper\'s brief, not through the parent', async () => {
  const { runChild, finish, briefs } = controllableChildren();
  const agents = createAgents({ runChild });
  const spawn = agents.handlers.get('spawn_agent');

  await spawn('/ws', { task: 'find the parser', inputs: [] });
  finish[1]('The parser is in src/parse.js.\nSUMMARY: parser found.');
  await agents.handlers.get('wait_agents')('/ws', { ids: ['1'], mode: 'all' });
  await spawn('/ws', { task: 'explain the parser', inputs: ['1'] });

  assert.equal(briefs[2], buildBrief('explain the parser', [agents.getState()[1]]));
  assert.match(briefs[2], /<agent-result id="1" task="find the parser">\nThe parser is in src\/parse\.js\./);
  assert.doesNotMatch(briefs[1], /agent-result/, 'no inputs: just the task');
});

test('failures and step limits are results, not crashes', async () => {
  const { runChild, finish } = controllableChildren();
  const agents = createAgents({ runChild });
  const spawn = agents.handlers.get('spawn_agent');
  await spawn('/ws', { task: 'a', inputs: [] });
  await spawn('/ws', { task: 'b', inputs: [] });
  finish.fail1('Model API error 500');
  finish[2]('got halfway', 'step_limit');

  const content = await agents.handlers.get('wait_agents')('/ws', { ids: ['1', '2'], mode: 'all' });
  assert.match(content, /## Agent 1 \(failed\)[\s\S]*Error: Model API error 500/);
  assert.match(content, /## Agent 2 \(step_limit\)[\s\S]*got halfway/);
});

test('settle: waits for helpers nobody waited for', async () => {
  const { runChild, finish } = controllableChildren();
  const agents = createAgents({ runChild });
  await agents.handlers.get('spawn_agent')('/ws', { task: 'a', inputs: [] });

  let settled = false;
  const settling = agents.settle().then((count) => { settled = count; });
  await tick();
  assert.equal(settled, false);
  finish[1]('done');
  await settling;
  assert.equal(settled, 1);
  assert.equal(await agents.settle(), 0, 'nothing left');
});

test('runChildAgent: a fresh conversation with the brief; the last answer is the result', async () => {
  const seen = [];
  const replies = [
    { role: 'assistant', content: null, tool_calls: [toolCall('c1', 'read', { filePath: 'x' })] },
    { role: 'assistant', content: 'Found it.\nSUMMARY: found.' },
  ];
  const result = await runChildAgent({
    runAgentTurn,
    systemPrompt: 'helper rules',
    brief: 'Task from the main agent:\nfind x',
    callModel: async (messages, tools) => {
      seen.push({ messages, tools });
      return replies[seen.length - 1];
    },
    tools: ['read-only menu'],
    executeToolCall: async ({ id }) => ({ role: 'tool', tool_call_id: id, content: 'x' }),
    maxSteps: 5,
  });

  assert.deepEqual(result, { status: 'done', text: 'Found it.\nSUMMARY: found.' });
  assert.deepEqual(seen[0].messages.map((m) => m.content), ['helper rules', 'Task from the main agent:\nfind x']);
  assert.deepEqual(seen[0].tools, ['read-only menu'], 'the helper gets its own tool menu');

  const stuck = await runChildAgent({
    runAgentTurn,
    systemPrompt: 's',
    brief: 'b',
    callModel: async () => replies[0],
    executeToolCall: async ({ id }) => ({ role: 'tool', tool_call_id: id, content: 'x' }),
    maxSteps: 2,
  });
  assert.equal(stuck.status, 'step_limit');
});

test('read-only helpers: no writing tools, and bash only looks', async () => {
  const execute = createToolExecutor({ workspace: '/ws', approve: async () => true, handlers: readOnlyHandlers });
  assert.match((await execute(toolCall('1', 'write', { filePath: 'a', content: 'b' }))).content, /unknown tool "write"/);
  assert.match((await execute(toolCall('2', 'spawn_agent', { task: 't' }))).content, /unknown tool/,
    'helpers cannot spawn helpers (one level deep)');

  for (const ok of ['ls src', 'grep -rn parse src', 'git log --oneline', 'git diff HEAD', 'find src -name x.js']) {
    assert.equal(validateReadOnlyCommand(ok).ok, true, ok);
  }
  for (const bad of ['npm test', 'node x.js', 'git commit -m x', 'git -c a=b status', 'git branch new',
    'git diff --output=x', 'git grep -Ovim x', 'find . -delete', 'find . -fprint x', 'cat ../x']) {
    assert.equal(validateReadOnlyCommand(bad).ok, false, bad);
  }
});

test('oneAtATime: questions from several agents never overlap', async () => {
  const log = [];
  const ask = oneAtATime(async (question) => {
    log.push(`start ${question}`);
    await tick();
    log.push(`end ${question}`);
    return question;
  });
  const answers = await Promise.all([ask('a'), ask('b'), ask('c')]);
  assert.deepEqual(answers, ['a', 'b', 'c']);
  assert.deepEqual(log, ['start a', 'end a', 'start b', 'end b', 'start c', 'end c']);
});

test('roster: lists running helpers and recent finished ones, from the registry', () => {
  assert.equal(buildRoster({}), null, 'no helpers, no roster');

  const events = [
    ...['1', '2', '3', '4'].map((id) => ({ type: 'agent_spawned', id, task: `task ${id}`, inputs: [] })),
    ...['1', '2', '4'].map((id) => ({
      type: 'agent_finished', id, status: 'done', result: 'r', summary: `summary ${id}`,
    })),
  ];
  const roster = buildRoster(events.reduce(reduce, {}), 2);

  assert.match(roster, /^## Agents\n/);
  assert.match(roster, /do not start it again/);
  assert.match(roster, /- 2 \(done\) "task 2": summary 2/);
  assert.match(roster, /- 3 \(running\) "task 3": collect it with wait_agents\./);
  assert.match(roster, /- 4 \(done\) "task 4": summary 4/);
  assert.doesNotMatch(roster, /- 1 /, 'only the 2 most recent finished ones are listed');
  assert.match(roster, /and 1 older finished helper/);
  assert.deepEqual([...roster.matchAll(/^- (\d)/gm)].map((m) => m[1]), ['2', '3', '4'], 'in id order');
});

test('roster: follows every compaction summary, never summarised or stacked', async () => {
  const filler = (n) => Array.from({ length: n }, (_, i) => [
    { role: 'user', content: `step ${i} ${'x'.repeat(400)}` },
    { role: 'assistant', content: `ok ${i}` },
  ]).flat();
  const prompts = [];
  const summarize = async (prompt) => {
    prompts.push(prompt);
    return `summary ${prompts.length}`;
  };

  const once = await compactConversation([{ role: 'system', content: 's' }, ...filler(10)], {
    summarize, keepTokens: 300, note: '## Agents\n- 1 (done) "a": found it',
  });
  assert.equal(once[1].content, `${SUMMARY_PREFIX}summary 1\n\n${NOTE_HEADER}## Agents\n- 1 (done) "a": found it`);

  const twice = await compactConversation([...once, ...filler(10)], {
    summarize, keepTokens: 300, note: '## Agents\n- 1 (done) "a": found it\n- 2 (running) "b"',
  });
  assert.match(prompts[1], /<previous-summary>\nsummary 1\n<\/previous-summary>/);
  assert.doesNotMatch(prompts[1], /## Agents/, 'the summariser never sees the roster');
  assert.equal(twice[1].content.split(NOTE_HEADER).length, 2, 'exactly one roster');
  assert.match(twice[1].content, /- 2 \(running\) "b"$/, 'and it is the fresh one');
});

test('roster: the context manager asks the registry at compaction time', async () => {
  const { runChild } = controllableChildren();
  const agents = createAgents({ runChild });
  await agents.handlers.get('spawn_agent')('/ws', { task: 'audit the parser', inputs: [] });

  const fit = createContextManager({
    callModel: async () => ({ role: 'assistant', content: 'the summary' }),
    contextWindow: 4_000,
    note: agents.roster,
  });
  const long = [
    { role: 'system', content: 's' },
    ...Array.from({ length: 6 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: 'y'.repeat(2_000) })),
  ];
  const compacted = await fit(long, { force: true });
  assert.match(compacted[1].content, /the summary\n\n\[Kept by the harness, not summarised\]\n## Agents/);
  assert.match(compacted[1].content, /- 1 \(running\) "audit the parser"/);
});

test('roster: pruning a helper\'s result puts the roster at the top instead', async () => {
  const { runChild, finish } = controllableChildren();
  const agents = createAgents({ runChild });
  const execute = createToolExecutor({ workspace: '/ws', approve: async () => true, handlers: agents.handlers });

  const spawned = await execute(toolCall('s1', 'spawn_agent', { task: 'audit the parser', inputs: [] }));
  finish[1](`${'detail '.repeat(500)}\nSUMMARY: tokenize() drops the last token.`);
  const waited = await execute(toolCall('w1', 'wait_agents', { ids: ['1'], mode: 'all' }));

  const fit = createContextManager({
    callModel: async () => { throw new Error('pruning must not call the model'); },
    contextWindow: 1_000, // the 3,500-character result alone is over half of it
    keepToolResults: 0,
    note: agents.roster,
  });
  const conversation = [
    { role: 'system', content: 's' },
    { role: 'user', content: 'check the parser' },
    { role: 'assistant', content: null, tool_calls: [toolCall('s1', 'spawn_agent', {})] },
    spawned,
    { role: 'assistant', content: null, tool_calls: [toolCall('w1', 'wait_agents', {})] },
    waited,
  ];
  const pruned = await fit(conversation);

  assert.ok(pruned[1].content.startsWith(NOTE_HEADER), 'the roster comes right after the system prompt');
  assert.match(pruned[1].content, /- 1 \(done\) "audit the parser": tokenize\(\) drops the last token\./);
  assert.equal(pruned[2].content, 'check the parser');
  assert.equal(pruned[4].content, spawned.content, 'the spawn reply is shorter than the note, so it stays');
  assert.equal(pruned[6].content, PRUNED_NOTE);

  // Pruning again replaces the roster rather than adding a second one.
  const later = [
    ...pruned,
    { role: 'assistant', content: null, tool_calls: [toolCall('w2', 'wait_agents', {})] },
    { ...waited, tool_call_id: 'w2' },
    { role: 'assistant', content: 'ok' },
  ];
  const again = await fit(later);
  assert.notEqual(again, later, 'it did prune');
  assert.equal(again.filter((m) => m.content?.startsWith(NOTE_HEADER)).length, 1);
});

test('step limit: the helper gets one last call to report what it found', async () => {
  const seen = [];
  const lookAgain = { role: 'assistant', content: 'Now let me check parse.js', tool_calls: [toolCall('c', 'read', { filePath: 'x' })] };
  const result = await runChildAgent({
    runAgentTurn,
    systemPrompt: 's',
    brief: 'b',
    callModel: async (messages, tools) => {
      seen.push({ messages, tools });
      return messages.at(-1).content === WRAP_UP
        ? { role: 'assistant', content: 'Half done: parse.js is fine, lexer unchecked.\nSUMMARY: partly checked.' }
        : lookAgain;
    },
    tools: ['menu'],
    executeToolCall: async ({ id }) => ({ role: 'tool', tool_call_id: id, content: 'x' }),
    maxSteps: 2,
  });

  assert.deepEqual(result, {
    status: 'step_limit',
    text: 'Half done: parse.js is fine, lexer unchecked.\nSUMMARY: partly checked.',
  });
  assert.equal(seen.length, 3, 'two steps, then the wrap-up call');
  assert.deepEqual(seen[2].tools, ['menu'], 'tools are still described, for strict providers');

  // If the wrap-up call fails, its last words are still better than nothing.
  const failing = await runChildAgent({
    runAgentTurn,
    systemPrompt: 's',
    brief: 'b',
    callModel: async (messages) => {
      if (messages.at(-1).content === WRAP_UP) throw new Error('Model API error 500');
      return lookAgain;
    },
    executeToolCall: async ({ id }) => ({ role: 'tool', tool_call_id: id, content: 'x' }),
    maxSteps: 1,
  });
  assert.deepEqual(failing, { status: 'step_limit', text: 'Now let me check parse.js' });
});

test('paging: the whole result is kept, the main agent sees it a page at a time', async () => {
  const { runChild, finish } = controllableChildren();
  const agents = createAgents({ runChild });
  const resultOf = agents.handlers.get('agent_result');
  await agents.handlers.get('spawn_agent')('/ws', { task: 'long report', inputs: [] });

  const full = `${'a'.repeat(MAX_RESULT_CHARS)}${'b'.repeat(500)}\nSUMMARY: two pages.`;
  finish[1](full);
  const content = await agents.handlers.get('wait_agents')('/ws', { ids: ['1'], mode: 'all' });

  assert.equal(agents.getState()[1].result, full, 'nothing is thrown away');
  assert.doesNotMatch(content, /b/, 'the first page holds only the first 8,000 characters');
  assert.match(content, /\[\d+ more characters: agent_result\(\{ id: "1", offset: 8000 \}\)\]$/);

  const second = await resultOf('/ws', { id: '1', offset: MAX_RESULT_CHARS });
  assert.match(second, /\(continuing from character 8000\)\n\nb{500}\nSUMMARY: two pages\.$/);
  assert.match(await resultOf('/ws', { id: '1', offset: 99_999 }), /Nothing after character 99999/);
  assert.match(await resultOf('/ws', { id: '1', offset: -1 }), /offset must be/);
});
