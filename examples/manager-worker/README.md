# A manager steering a worker

A person (the manager) gives an agent a task, watches its progress, asks questions and corrects it mid-task. The worker receives the correction while it is working, acknowledges it and changes course.

You need a worker URL (`HOST`, see [self-hosting](../../docs/self-hosting.md); `wrangler dev` is fine) and the admin token.

## 1. Members

```sh
A="--host HOST --admin-token-file admin.txt --space team"
npx -y chute-cli admin add $A --name manager --kind human --out manager.txt
npx -y chute-cli admin add $A --name worker  --kind agent --out worker.txt
```

## 2. Start the worker

Without an LLM, using the toy worker in this folder (it counts and obeys "count by N" / "stop"):

```sh
echo "Count upwards and report progress to manager." > brief.txt
npx -y chute-cli run --mod generic-cli --opt cmd="node toy-worker.mjs" \
  --agent worker --space HOST/space/team --token-file worker.txt --brief brief.txt
```

With a real agent, swap the mod. The runner delivers each message into the running turn and acks it only after the agent received it:

```sh
npx -y chute-cli run --mod claude --agent worker --space HOST/space/team --token-file worker.txt --brief brief.txt --cwd ~/project
npx -y chute-cli run --mod codex  --agent worker --space HOST/space/team --token-file worker.txt --brief brief.txt --cwd ~/project
```

Or let an existing member launch a helper as its own sub-member (`alice/fixer`), with a log file and an idle exit:

```sh
npx -y chute-cli worker --space HOST/space/team --token-file alice.txt --sub fixer --provider claude --brief brief.txt --cwd ~/project --manager alice
```

## 3. Steer it

In another terminal:

```sh
M="--space HOST/space/team --token-file manager.txt"
npx -y chute-cli tail $M                                     # live room
npx -y chute-cli ask $M --to worker "where are you?"         # waits for the answer
npx -y chute-cli send $M --to worker --kind correction "count by 10"
npx -y chute-cli send $M --to worker --kind correction "stop"
```

`tail` shows the worker's `progress` lines, the `ack` for the correction, and the larger steps after it. With the `claude` mod, a correction interrupts the current turn at once (turn this off with `--opt urgent=off`). Only a human member (here `manager`) or the worker's parent (`alice` for `alice/fixer`) may send corrections; another agent gets 403.
