# smith: a minimal agent harness

`smith` is a small terminal coding agent. It is meant to be read, not just
used. It follows the design in Udit Rajput's article
*[Building an Agent Harness from Scratch: The Loop and the Tools](https://medium.com/@uditrajput03/building-an-agent-harness-from-scratch-the-loop-and-the-tools-4e3aedb9e5e0)*,
written in JavaScript in a functional style: no classes, no mutable shared
state and no dependencies.

The whole harness is about 500 lines, roughly half of them comments. You can
read it in one sitting.

---

## The one idea to take away

An LLM on its own can only **produce text**. It cannot read your files or run
your tests. An **agent harness** is the program around the model that:

1. keeps the conversation (the model itself is stateless),
2. tells the model which tools exist,
3. runs the tools the model asks for, *after checking it is safe to*,
4. gives the results back to the model,
5. repeats until the model says it is done.

```
User asks → Model decides → Harness validates → Tool executes → Result returns → Model continues
```

The model never touches your computer. It only *asks*, by producing a piece
of JSON. **The model requests; the harness decides.**

---



## Running it

Requires Docker. Smith runs inside a container (see *The sandbox* below), so
there is nothing to install on your machine. (`npm test` needs Node.js 22.)

```bash
cp .env.example .env        # then put your API key in it
npm start                   # = ./sandbox.sh: runs the agent on this directory
```

The agent works on the **workspace** directory. To point it at another project:

```bash
./sandbox.sh ~/some/project
```

### The sandbox

The tool checks in `bash.js` and `paths.js` are not a sandbox: `node` or `npm`
can still run anything. So `sandbox.sh` runs smith in a Docker container:

- The only host directory it can change is the workspace, mounted at `/work`.
  The smith source is mounted read-only at `/smith`, and so is `.git/hooks`
  (hooks would run on your machine later).
- The root filesystem is read-only, you are not root, all capabilities are
  dropped, and your home directory does not exist inside it.
- `.env` is hidden from the container's disk; its settings arrive as
  environment variables instead.
- The network stays open, because the model API needs it. Code in the
  container could therefore send out anything it can read, including the API
  key. Use a key with a spend limit.

Starting `node src/index.js` directly is refused unless `SMITH_SANDBOX` is set
(the container sets it). `SMITH_ALLOW_UNSANDBOXED=1` overrides this.

Any provider with an OpenAI-compatible `/chat/completions` endpoint works
(OpenAI, OpenRouter, a local Ollama at `http://localhost:11434/v1`, ...). Set
`BASE_URL` and `MODEL` to choose one. The model needs to support tool calling.


| Variable        | Default                     | Meaning                                   |
| --------------- | --------------------------- | ----------------------------------------- |
| `API_KEY`       | none (required)             | Bearer token for the provider             |
| `BASE_URL`      | `https://api.openai.com/v1` | Provider endpoint                         |
| `MODEL`         | `gpt-5.4-mini`              | Model name                                |
| `APPROVAL_MODE` | `auto`                      | `auto`, `allow` or `block` (see Approval) |
| `MAX_STEPS`     | `25`                        | Max model calls per user message          |
| `CONTEXT_WINDOW`| `128000`                    | Model's context window in tokens          |


In the chat, `/compact [focus]` summarises the history now, `/clear` resets the
conversation and `/exit` quits.

`npm test` runs the tests. They use a fake, scripted model, so they need no
API key, and `test/harness.test.js` is a good place to watch the loop work.

---

## Project layout

```
src/
├── index.js          Entry point: reads config, wires everything up, runs the chat REPL
├── config.js         Reads environment variables into a frozen config object
├── SYSTEM.md         The system prompt: the agent's "operating manual"
├── SUBAGENT.md       The system prompt for read-only helper agents
├── model.js          The only code that talks to the LLM (one HTTP call)
├── agentLoop.js      THE LOOP: call model → run tools → repeat
├── approval.js       Asks the human before risky tool calls
├── context.js        Keeps the conversation inside the context window
├── agents.js         Helper agents: spawn, wait, and the registry that tracks them
└── tools/
    ├── schemas.js    JSON descriptions of the tools, sent to the model
    ├── dispatch.js   Turns a tool call into a real function call, safely
    ├── fileTools.js  read / write / edit
    ├── bash.js       Restricted command execution
    └── paths.js      Keeps file access inside the workspace
test/
├── harness.test.js
├── context.test.js
└── agents.test.js
```

How the parts depend on each other:

```
                 index.js  (composition root: the only file with I/O wiring)
                    │
       ┌────────────┼──────────────┬───────────────┐
       ▼            ▼              ▼               ▼
   config.js    model.js      agentLoop.js     approval.js
                    ▲              │
                    │ callModel    │ executeToolCall
                    │              ▼
                    │        tools/dispatch.js ──▶ fileTools.js ──▶ paths.js
                    │              │
                    └── schemas ◀──┘──────────────▶ bash.js
```

`agentLoop.js` does not import the model client or the tools. It is
*given* `callModel` and `executeToolCall` as arguments. That is why the tests
can hand it a fake model. It is also what makes the model pluggable.

---



## Part 1: The loop (`agentLoop.js`)

The conversation is just an array of messages:

```js
[
  { role: 'system',    content: '...rules from SYSTEM.md...' },
  { role: 'user',      content: 'What is in notes.txt?' },
  { role: 'assistant', content: null, tool_calls: [
      { id: 'c1', type: 'function',
        function: { name: 'read', arguments: '{"filePath":"notes.txt"}' } } ] },
  { role: 'tool',      tool_call_id: 'c1', content: 'hello from disk' },
  { role: 'assistant', content: 'The file says hello.' },
]
```

Every model call sends **the whole array**. That is the agent's memory: the
model remembers nothing between calls, and the harness supplies continuity by
replaying history.

One user message can lead to several model calls:

```
                ┌──────────────────────────────────────────────┐
                ▼                                              │
  messages ──▶ callModel ──▶ reply has tool_calls? ──yes──▶ run each tool,
                                    │                      append results
                                    no
                                    ▼
                         final answer, wait for user
```

In code (simplified from `runAgentTurn`):

```js
const step = async (conversation, stepsLeft) => {
  if (stepsLeft === 0) return conversation;                    // safety valve
  const reply = await callModel(conversation, toolSchemas);    // THINK
  const withReply = [...conversation, reply];
  if (!reply.tool_calls) return withReply;                     // done
  const results = await mapSequential(reply.tool_calls, executeToolCall); // ACT
  return step([...withReply, ...results], stepsLeft - 1);      // OBSERVE, repeat
};
```

Details worth noticing:

- **Two nested loops.** The outer one (`converse` in `index.js`) waits for
user input. The inner one (`step`) keeps calling the model until it stops
asking for tools. The article's simplified pseudocode merges them; the real
thing needs both.
- **Step limit.** Without `MAX_STEPS`, a confused model could call tools
forever.
- **Tools run one at a time**, because each one may stop to ask you for
approval.
- **No mutation.** Each step builds a new array. If a turn crashes (say, a
network error), `index.js` simply keeps the previous array. There is no
half-updated state to clean up.
- **The loop never prints.** It emits events (`assistant`, `tool_call`,
`tool_result`, `step_limit`) and `index.js` decides how to show them. The
same loop could drive a web UI.

---



## Part 2: The tools



### What the model sees: schemas (`tools/schemas.js`)

The model does not know your tools exist until you describe them. Each tool
is a JSON Schema sent with every request:

```js
{
  type: 'function',
  function: {
    name: 'read',
    description: 'Read the contents of a file.',
    strict: true,
    parameters: {
      type: 'object',
      properties: { filePath: { type: 'string', description: '...' } },
      required: ['filePath'],
      additionalProperties: false,
    },
  },
}
```

`strict: true` and `additionalProperties: false` push the model to produce
exactly `{"filePath": "..."}` and nothing else. The `description` matters a
lot: it is how the model decides *when* to use a tool.

### What actually runs: handlers (`tools/dispatch.js`)

A `Map` from tool name to function:


| Tool    | Arguments                              | What it does                            |
| ------- | -------------------------------------- | --------------------------------------- |
| `read`  | `filePath`                             | Returns the file's text                 |
| `write` | `filePath`, `content`                  | Creates or overwrites a file            |
| `edit`  | `filePath`, `oldContent`, `newContent` | Replaces one exact, unique snippet      |
| `bash`  | `command`                              | Runs one allowlisted program (no shell) |


`createToolExecutor` handles every tool call the same way:

1. Unknown tool? Reply with an error.
2. Arguments not valid JSON? Reply with an error.
3. Not approved? Reply "denied".
4. Run the handler. If it throws, reply with the error message.

Every path ends in exactly **one** `{ role: 'tool', tool_call_id, content }`
message. That is required, because the API rejects a conversation where a tool
call has no matching result. Errors are *returned to the model* instead of
crashing the harness, so the model can read "oldContent not found" and try
again. That self-correction is a big part of what makes agents work.

Results longer than 20,000 characters are cut short so one huge file cannot
flood the model's context window.

**Adding a tool** takes three steps: write the function, register it in
`dispatch.js`, and describe it in `schemas.js`.

### Why `edit` instead of always `write`?

`edit` makes the model quote the exact text it wants to replace. If the quote
is wrong, nothing changes. If it matches more than once, nothing changes. So
edits are small, precise, and impossible to make without having read the file.

---



## Part 3: Safety (the harness is the authority)

The system prompt *asks* the model to behave. **A prompt is not security.**
The real limits are in code:

1. **Workspace-scoped paths** (`paths.js`). Every file path is resolved
  against the workspace, and anything that lands outside it (`../x`,
   `/etc/passwd`) is rejected.
2. **Bash validation** (`bash.js`):
  - shell metacharacters `; & | ` $ < >` are rejected, so there is no
   chaining, piping, redirection or substitution;
  - known-destructive patterns (`rm -rf`, `sudo`, `git push`, ...) are blocked;
  - only allowlisted programs run (`ls`, `cat`, `grep`, `git`, `npm`, `node`, ...);
  - absolute paths, `~` and `..` in arguments are rejected;
  - the program runs through `execFile` with `shell: false`, so no shell ever
  interprets the string, and it has a 30 s timeout.
3. **Approval** (`approval.js`):
  - `auto`: `read` runs freely; `write`, `edit` and `bash` show you the exact
   arguments and wait for `y`;
  - `allow`: never asks (only in a throwaway sandbox);
  - `block`: denies everything, so the model can only talk.

Be honest about the limits: this is **not a sandbox**. `node` and `npm` can
run arbitrary code, and a symlink inside the workspace could point outside
it. Approval is the final safeguard. Read what you approve.

---



## Part 4: Context management (`context.js`)

Every model call sends the whole conversation, and every tool result makes it
longer. Eventually it no longer fits in the model's context window. Before
each model call the loop calls `fitContext`, which works in two layers,
cheapest first:

| Above (of `CONTEXT_WINDOW`) | What happens                                                    | Costs       |
| --------------------------- | --------------------------------------------------------------- | ----------- |
| 50%                         | **Prune**: all but the newest 10 tool results become a short note | nothing     |
| 85%                         | **Compact**: everything but the newest ~20k tokens becomes a summary | 1 model call |

```
[system, user, assistant, tool, ..., assistant, tool, user, assistant]
         └──────── summarised ────────┘ └──── kept verbatim ─────┘
[system, user(summary),                 assistant, tool, user, assistant]
```

Details worth noticing:

- **Measuring.** `model.js` stores the size the provider reports on each
reply (`contextTokens`). Messages after the newest measurement are estimated
at 4 characters per token. Rewriting history drops all measurements, because
they describe the old history. `toWireMessage` keeps this bookkeeping off the wire.
- **Never split a tool call from its result.** The API rejects a tool result
whose call is missing, so pruning keeps the message (and its `tool_call_id`)
and only replaces its content, and the summary never cuts just before a tool result.
- **The harness's own note.** Some facts the harness knows for certain, such
as the list of helper agents (Part 5). The context manager takes a `note`
function and, whenever it prunes or compacts, puts a fresh note right after
the system prompt (after the summary, if there is one). The old note is
replaced, never summarised, so it cannot pile up or be reworded by a model.
- **Summaries are updated, not stacked.** A second compaction passes the
first summary in as `<previous-summary>` and asks for an updated one. File
paths are listed from the tool calls themselves, because they are what the
model most needs afterwards.
- **A safety net.** Our count is partly an estimate. If the provider still
answers "context length exceeded", the loop compacts and retries once.
- **Nothing is lost by the caller.** Like everything else here, these are
pure functions: they return a new array and leave the old one untouched.

## Part 5: Helper agents (`agents.js`)

The main agent can hand a self-contained task, such as "find every caller of
`parse` and explain how it is used", to a **helper agent**. A helper is the
same loop (`runAgentTurn`) started with a fresh conversation: its own system
prompt (`SUBAGENT.md`), the task as its first message, its own context
manager, and a read-only tool menu (`read`, plus a `bash` that only accepts
commands that look at things). The main agent gets the helper's final answer,
not the dozens of tool results it took to get there. That is the point:
the main agent's context stays small.

| Tool | What it does |
| --- | --- |
| `spawn_agent({ task, inputs })` | Starts a helper and returns its id **at once** |
| `wait_agents({ ids, mode })` | Waits for `all` of them, or `any` one, and returns their results |
| `agent_result({ id, offset })` | Shows a finished helper's result again, a page at a time |

Details worth noticing:

- **Parallel, without a parallel loop.** The loop still runs tool calls one
by one (each one may need your approval). Because `spawn_agent` returns
immediately, three spawns take a moment, and then the three helpers work
at the same time until the main agent calls `wait_agents`.
- **One registry knows every agent.** Its state changes only through events
(`agent_spawned`, `agent_finished`) folded by a pure reducer, so a run's
whole history is a list of events.
- **Results move between helpers through the registry.** `inputs: ["1"]`
puts helper 1's result into the new helper's brief. The main agent does not
copy it through its own context.
- **Pruning and compaction cannot make the main agent forget its helpers.**
Whenever its history is pruned or compacted, an `## Agents` list built from
the registry, not written by the model, goes at the top (Part 4's note): all
running helpers and the 10 most recent finished ones, with their one-line
summaries. So when an old `wait_agents` result becomes "run the tool again",
the findings and the "do not start it again" warning are still in view.
`spawn_agent` replies are shorter than the pruning note, so they are never pruned.
- **Long results are paged, not cut.** The registry keeps a helper's whole
answer. At most 8,000 characters enter the main agent's context at once, and
a cut-off page ends with the exact `agent_result` call for the next one.
- **A helper that runs out of steps still reports.** Its last words are
usually a half-thought ("Now let me check parse.js"), so it gets one more
model call asking for what it found so far. The result is marked `step_limit`.
- **Approval follows the session's mode.** Starting a helper needs no
approval, because helpers cannot change anything. Their `bash` calls are
approved one by one, labelled with the asking agent, one question at a time.
- **Nothing is left running.** If the main agent answers without waiting for
a helper, the harness waits for it before showing the prompt again.

Not yet: helpers that write (in their own git worktrees), helpers that start
helpers, token budgets, cancellation and retries.

## Deliberately left out

Everything here is in service of the loop and the tools. Things from the
article (and from real harnesses) you could add as exercises:

- **Streaming**: print tokens as they arrive (`stream: true`, then parse the
server-sent events and stitch the tool call fragments back together).
- **Context tags**: expand `@./file.js` in the user's message into the
file's contents before sending it.
- **Sessions**: save and load the messages array as JSON. Because it is
plain data, this is a few lines.
- `.gitignore` **protection**: refuse or require approval to read ignored
files like `.env`.
- **Output review**: ask before sending a tool's output back to the model.
- **Validate before approving**: run `validateCommand` before asking the
user, so you are never asked about a command that will be rejected anyway.



## A suggested reading order

1. `src/agentLoop.js`: the loop
2. `src/tools/schemas.js`, then `src/tools/dispatch.js`: how tools are offered and run
3. `src/model.js`: what one model call looks like on the wire
4. `src/tools/bash.js`, `src/tools/paths.js` and `src/approval.js`: safety
5. `src/agents.js`: helper agents, built from the same loop
6. `src/index.js`: how it is all wired together
7. `test/harness.test.js`: the loop running against a fake model

