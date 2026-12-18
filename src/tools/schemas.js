// Tool schemas: the "menu" of actions the model is told it can request.
//
// The model never sees our JavaScript. It only sees these JSON Schema
// descriptions, and it answers with a tool name and JSON arguments that match
// them. `strict: true` plus `additionalProperties: false` push the model to
// produce exactly these argument shapes and nothing else.
//
// A schema is a promise, not a guarantee: the harness still validates every
// call before running it (see dispatch.js, paths.js and bash.js).

const defineTool = (name, description, properties) => ({
  type: 'function',
  function: {
    name,
    description,
    strict: true,
    parameters: {
      type: 'object',
      properties,
      required: Object.keys(properties),
      additionalProperties: false,
    },
  },
});

const filePath = {
  type: 'string',
  description: 'Path to the file, relative to the workspace root.',
};

const readTool = defineTool('read', 'Read the contents of a file.', { filePath });

export const toolSchemas = [
  readTool,

  defineTool('write', 'Create a file, or overwrite it completely, with the given content.', {
    filePath,
    content: { type: 'string', description: 'The full new content of the file.' },
  }),

  defineTool(
    'edit',
    'Replace one exact piece of text in a file. oldContent must appear exactly once in the file.',
    {
      filePath,
      oldContent: { type: 'string', description: 'The exact text to replace.' },
      newContent: { type: 'string', description: 'The text to put in its place.' },
    },
  ),

  defineTool(
    'bash',
    'Run one allowlisted command (ls, cat, grep, git, npm, node, ...) in the workspace. ' +
      'No pipes, redirects, chaining, absolute paths or "..".',
    { command: { type: 'string', description: 'The command line to run, e.g. "npm test".' } },
  ),
];

// The menu for read-only helpers (sub-agents): look, never touch.
export const readOnlySchemas = [
  readTool,
  defineTool(
    'bash',
    'Run one read-only command in the workspace: ls, cat, head, tail, find, grep, wc, ' +
      'or git status/log/diff/show/grep/ls-files/blame. No pipes, redirects, chaining, absolute paths or "..".',
    { command: { type: 'string', description: 'The command line to run, e.g. "grep -rn parse src".' } },
  ),
];

const agentId = { type: 'string', description: 'An agent id returned by spawn_agent, e.g. "1".' };

// The main agent's extra tools for working with helpers (see agents.js).
export const agentSchemas = [
  defineTool(
    'spawn_agent',
    'Start a read-only helper agent with a fresh context on one self-contained task, such as ' +
      'investigating a question or searching the code. It cannot change files. Returns its id ' +
      'immediately and keeps working in the background: start several to work in parallel, ' +
      'then collect their results with wait_agents.',
    {
      task: {
        type: 'string',
        description: 'A complete brief. The helper sees nothing of this conversation except this text.',
      },
      inputs: {
        type: 'array',
        items: agentId,
        description: 'Ids of finished helpers whose results the new helper should build on. Can be empty.',
      },
    },
  ),
  defineTool(
    'wait_agents',
    'Wait for helpers to finish and get their results. mode "all" waits for every id; ' +
      'mode "any" returns as soon as one of them has finished.',
    {
      ids: { type: 'array', items: agentId, description: 'The helpers to wait for.' },
      mode: { type: 'string', enum: ['all', 'any'], description: 'Wait for all of them, or any one.' },
    },
  ),
  defineTool(
    'agent_result',
    "Show a finished helper's result again. Long results come in pages; a page that is cut off " +
      'ends with the exact call for the next one.',
    {
      id: agentId,
      offset: { type: 'integer', description: 'Character to start from: 0 for the beginning.' },
    },
  ),
];
