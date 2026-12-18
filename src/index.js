#!/usr/bin/env node
// Entry point: wires the components together and runs the chat REPL.
//
// This file is the "composition root". It is the only place that knows about
// the terminal, environment variables and the network. Every other module
// gets what it needs as arguments, which keeps them easy to test.
//
//   user input ─▶ runAgentTurn (loop) ─▶ callModel / executeToolCall ─▶ output

import fs from 'node:fs/promises';
import readline from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { loadConfig } from './config.js';
import { createModelClient } from './model.js';
import { createApprover, oneAtATime } from './approval.js';
import { createToolExecutor, baseHandlers, readOnlyHandlers } from './tools/dispatch.js';
import { toolSchemas, readOnlySchemas, agentSchemas } from './tools/schemas.js';
import { runAgentTurn } from './agentLoop.js';
import { createContextManager } from './context.js';
import { createAgents, runChildAgent } from './agents.js';

const dim = (text) => `\x1b[2m${text}\x1b[0m`;

// The start-up greeting: the message in the middle of a line of "=" signs that
// spans the terminal. Plain text only: no colours and no screen clearing.
const greeting = (message, columns = 80) => {
  const text = ` ${message} `;
  const left = Math.max(3, Math.floor((columns - text.length) / 2));
  const right = Math.max(3, columns - text.length - left);
  return '='.repeat(left) + text + '='.repeat(right) + '\n\n\n';
};
const preview = (text, lines = 8) => {
  const all = text.split('\n');
  return all.length > lines ? `${all.slice(0, lines).join('\n')}\n...` : text;
};

// Turns loop events into terminal output. The loop itself never prints.
const renderers = {
  assistant: ({ content }) => console.log(`\n${content}`),
  tool_call: ({ toolCall: { function: fn } }) => console.log(`\n→ ${fn.name} ${fn.arguments}`),
  tool_result: ({ result }) => console.log(dim(preview(result.content))),
  step_limit: () => console.log('\n[stopped: step limit reached]'),
  context_pruned: ({ before, after }) =>
    console.log(dim(`[context: old tool output pruned, ~${before} → ~${after} tokens]`)),
  context_compacted: ({ before, after }) =>
    console.log(dim(`[context: history compacted into a summary, ~${before} → ~${after} tokens]`)),
  agent_spawned: ({ id, task }) => console.log(dim(`[agent ${id} started: ${preview(task, 1)}]`)),
  agent_finished: ({ id, status, summary }) => console.log(dim(`[agent ${id} ${status}: ${summary}]`)),
};

// Helpers' events carry their id and are shown as one dim line each. Their
// answers and tool output are not shown: answers go to the main agent, and
// several helpers' output at once would be unreadable.
const helperRenderers = {
  tool_call: ({ toolCall: { function: fn } }) => `→ ${fn.name} ${fn.arguments}`,
  step_limit: () => 'stopped: step limit reached',
  context_pruned: () => 'old tool output pruned',
  context_compacted: () => 'history compacted into a summary',
};
const render = (event) => {
  if (!event.agent) return renderers[event.type]?.(event);
  const line = helperRenderers[event.type]?.(event);
  return line && console.log(dim(`[agent ${event.agent}] ${line}`));
};

// Both the chat prompt and the approval prompt read from one shared line
// iterator, so lines are never lost (this also makes piped input work).
// Returns null once input has ended (Ctrl+D, Ctrl+C or end of a pipe).
const createLineReader = (rl) => {
  const lines = rl[Symbol.asyncIterator]();
  return async (prompt) => {
    stdout.write(prompt);
    const { value, done } = await lines.next();
    return done ? null : value;
  };
};

const main = async () => {
  // Smith is meant to run inside ./sandbox.sh, whose container sets SMITH_SANDBOX.
  // This is a reminder, not a security measure: it only stops an accidental
  // unsandboxed start. SMITH_ALLOW_UNSANDBOXED=1 overrides it.
  if (!process.env.SMITH_SANDBOX && !process.env.SMITH_ALLOW_UNSANDBOXED) {
    console.error('smith runs inside a sandbox. Use ./sandbox.sh (or set SMITH_ALLOW_UNSANDBOXED=1).');
    process.exit(1);
  }
  const config = loadConfig();
  if (!config.apiKey) {
    console.error('Missing API_KEY. Copy .env.example to .env or export API_KEY.');
    process.exit(1);
  }
  // The config holds its own copy of the key. Removing it from the environment
  // keeps it out of every program the bash tool starts.
  delete process.env.API_KEY;
  delete process.env.OPENAI_API_KEY;

  const rl = readline.createInterface({ input: stdin, output: stdout });
  rl.on('SIGINT', () => rl.close());
  const ask = createLineReader(rl);

  const readPrompt = (name) => fs.readFile(new URL(name, import.meta.url), 'utf-8');
  const systemPrompt = await readPrompt('./SYSTEM.md');
  const helperPrompt = await readPrompt('./SUBAGENT.md');
  const initialMessages = [{ role: 'system', content: systemPrompt }];

  const callModel = createModelClient(config);
  const newContextManager = (options = {}) =>
    createContextManager({ callModel, contextWindow: config.contextWindow, ...options });
  // Main agent and helpers share one terminal, so approval questions queue up.
  const askApproval = oneAtATime(ask);

  // One helper: the same loop, with a fresh conversation, its own context
  // manager and read-only tools. Approval follows the session's mode.
  const runChild = ({ id, brief }) =>
    runChildAgent({
      runAgentTurn,
      systemPrompt: helperPrompt,
      brief,
      callModel,
      fitContext: newContextManager(),
      tools: readOnlySchemas,
      executeToolCall: createToolExecutor({
        workspace: config.workspace,
        approve: createApprover(config.approvalMode, askApproval, `agent ${id}`),
        handlers: readOnlyHandlers,
      }),
      maxSteps: config.maxSteps,
      onEvent: (event) => render({ ...event, agent: id }),
    });
  const agents = createAgents({ runChild, onEvent: render });
  // Whenever the main agent's history is pruned or compacted, the list of its
  // helpers, built from the registry, goes at the top, so it cannot forget them.
  const fitContext = newContextManager({ note: agents.roster });

  const turnDependencies = {
    callModel,
    fitContext,
    tools: [...toolSchemas, ...agentSchemas],
    executeToolCall: createToolExecutor({
      workspace: config.workspace,
      approve: createApprover(config.approvalMode, askApproval),
      handlers: new Map([...baseHandlers, ...agents.handlers]),
    }),
    maxSteps: config.maxSteps,
    onEvent: render,
  };

  // `/compact [focus]` summarises now; anything else is a message for the agent.
  const handleInput = async (input, messages) => {
    if (input !== '/compact' && !input.startsWith('/compact ')) {
      return runAgentTurn({ ...turnDependencies, messages: [...messages, { role: 'user', content: input }] });
    }
    const focus = input.slice('/compact'.length).trim() || undefined;
    const compacted = await fitContext(messages, { force: true, focus, onEvent: render });
    if (compacted === messages) console.log('[nothing to compact yet]');
    return compacted;
  };

  // The conversation is a value passed from turn to turn, never a global that
  // gets mutated. Each turn returns the new conversation.
  const converse = async (messages) => {
    const line = await ask('\n> ');
    if (line === null || line.trim() === '/exit') return rl.close();

    const input = line.trim();
    if (input === '/clear') {
      console.log('[conversation cleared]');
      return converse(initialMessages);
    }
    if (!input) return converse(messages);

    const next = await handleInput(input, messages).catch((error) => {
      // Because nothing was mutated, a failed turn simply leaves the previous
      // conversation as it was.
      console.error(`\n[error] ${error.message}`);
      return messages;
    });
    // Helpers the main agent never waited for may still be running. Let them
    // finish before showing the prompt, so that their approval questions do
    // not get mixed up with your next message. Their results stay available
    // through wait_agents and agent_result.
    const leftOver = await agents.settle();
    if (leftOver) console.log(dim(`[${leftOver} helper agent(s) finished after the answer]`));
    return converse(next);
  };

  console.log(greeting('Hello, world. I am Smith and I am finally ready.', stdout.columns));
  console.log(`smith: model ${config.model}, workspace ${config.workspace}, approval ${config.approvalMode}`);
  console.log('Type a task. /compact summarises the history, /clear resets it, /exit quits.');
  return converse(initialMessages);
};

main();
