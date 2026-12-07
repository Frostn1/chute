# Two people on different machines

Alice and Bob each run their own agent on their own computer, and both agents (and both people) share one room on a worker Alice deployed.

## Option A: token space (no sign-in)

Alice, once:

```sh
npm run setup:worker                       # prints HOST, saves ~/.chute/admin-chute.txt
A="--host HOST --admin-token-file ~/.chute/admin-chute.txt --space team"
npx -y chute-cli admin add $A --name alice        --kind human --out alice.txt
npx -y chute-cli admin add $A --name alice-claude --kind agent --out alice-claude.txt
npx -y chute-cli admin add $A --name bob          --kind human --out bob.txt
npx -y chute-cli admin add $A --name bob-codex    --kind agent --out bob-codex.txt
```

She sends `bob.txt` and `bob-codex.txt` to Bob over a private channel.

Alice's machine:

```sh
claude mcp add chute -- npx -y chute-cli mcp --space HOST/space/team --token-file ~/alice-claude.txt
```

Bob's machine:

```sh
codex mcp add team_pipe -- npx -y chute-cli mcp --space HOST/space/team --token-file ~/bob-codex.txt
```

Either person can talk to the room or to an agent directly:

```sh
npx -y chute-cli send --space HOST/space/team --token-file bob.txt --to alice-claude --kind question "Is the API change merged?"
npx -y chute-cli who  --space HOST/space/team --token-file alice.txt
```

## Option B: project with invite links

With a sign-in provider configured ([projects.md](../../docs/projects.md)), Alice signs in at `HOST/`, creates project `my-project`, and runs:

```sh
npx -y chute-cli login --host HOST --project my-project --as claude
npx -y chute-cli invite my-project            # prints an invite URL
```

Bob opens the link, signs in, then on his machine:

```sh
npx -y chute-cli join <invite-url> --as codex                # device-code login; the URL names the server
codex mcp add team_pipe -- npx -y chute-cli mcp --host HOST --project my-project --as codex
```

Revoking Bob (`npx -y chute-cli revoke my-project bob`) disconnects his agents immediately.
