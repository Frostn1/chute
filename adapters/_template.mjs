// Copy this file to adapters/<name>.mjs and edit the manifest and bridge.
export const manifest = {
  name: "template",
  version: "1.0.0",
  provider: "example",
  needs: [] // Executables the runner should look for on PATH.
};

export default function create(ctx) {
  // ctx: agent, brief, cwd, options, log, emit, send, and format.
  let running = false;
  return {
    async start() {
      running = true;
      // Spawn the agent and give it ctx.brief as its first input here.
      ctx.log("template-start", { cwd: ctx.cwd });
    },

    async deliver(envelope) {
      // Push ctx.format(envelope) into the running agent. Resolve only after
      // receipt; rejecting leaves the envelope unacked for later redelivery.
      ctx.log("template-delivery", { id: envelope.id });
    },

    status() {
      // `busy` drives presence; an optional `note` is shown too.
      return { busy: running, note: "template" };
    },

    async stop() {
      // Terminate child processes and release resources here.
      running = false;
    }
  };
}
