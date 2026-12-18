// Approval: the human stays in control.
//
// Validation in the tools catches the obviously bad cases. Approval covers the
// rest: before anything changes the disk or runs a program, the user sees the
// exact call and decides.
//
// Modes:
//   auto  - read-only tools run freely, everything else asks first (default)
//   allow - never ask (only sensible inside a disposable sandbox)
//   block - deny every tool call (the model can only talk)

//
// Helper agents (sub-agents) use the same mode as the main agent. Starting a
// helper needs no approval: helpers are read-only, and each of their bash
// calls is approved on its own.

const READ_ONLY_TOOLS = new Set(['read', 'spawn_agent', 'wait_agents', 'agent_result']);

// `label` names the agent asking, so you can tell parallel helpers apart.
export const createApprover = (mode, askUser, label) => async (toolName, args) => {
  if (mode === 'allow') return true;
  if (mode === 'block') return false;
  if (READ_ONLY_TOOLS.has(toolName)) return true;

  const who = label ? `[${label}] ` : '';
  const answer = await askUser(
    `\n${who}Allow ${toolName} with ${JSON.stringify(args, null, 2)}?\n(y/N) `,
  );
  return answer?.trim().toLowerCase() === 'y';
};

// Several agents can want an answer at the same moment, but there is only one
// terminal. This lets one question through at a time; the others wait in line.
export const oneAtATime = (fn) => {
  let queue = Promise.resolve();
  return (...args) => {
    const result = queue.then(() => fn(...args));
    queue = result.catch(() => {});
    return result;
  };
};
