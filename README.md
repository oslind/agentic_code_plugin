# Agentic Code

A Cline-like VS Code extension where a coordinator splits your request into a plan of small tasks and hands each one to its own sub-agent. It is built for small local models (such as qwen3:8b with an 8k context) served by Ollama, LM Studio, vLLM or llama.cpp, or any other OpenAI-compatible server.

## How it works

- **Coordinator and sub-agents.** The coordinator has no tools of its own. It plans dependency-ordered tasks, each with its own files, runs independent ones in parallel, reviews each result and writes the final reply.
- **Verified, not trusted.** Your checks (tests, lint, type check) and checks written from your request run on a scratch copy with the pending changes. Failures go back for fix-up rounds, and a result is only called verified when a check that failed before the work passes after it.
- **Made for small models.** Every prompt is sized to the model's context window, which is read from the server. Structured output is validated and retried, and a whole-project survey can deal the code out to readers in parts that fit.
- **Recovery.** Stop, cancel, retry and resume after a restart, with no work lost.

### Principles

- **No git.** The extension never runs git, makes branches or commits. Any folder works.
- **Nothing is written until you accept it.** Changes are pending drafts shown as a new editor or a side-by-side diff, with Accept, Reject and Revert in the chat panel.
- **Confined to the open workspace.** Agents can only reach the folder open in VS Code. Symlinks out of it are refused, and secrets and `.git` are off limits.
- **Permission toggles.** Edit files, Sensitive files and Run commands are off by default. Off means the step waits for your approval, and on means it is auto-approved.

## Performance

Scores out of 100 on one task: analyse the [tomlkit](https://github.com/python-poetry/tomlkit) library and refactor it, judged against a checklist. Single attempts, run locally on an 8 GB RTX 2070 with qwen3:8b at an 8k context. Scores vary by about 10 points from run to run.

| Setup | Score |
| --- | --- |
| Claude Opus 5.5 (reference, not local) | 97 |
| qwen3:8b alone in one conversation | 20 (10 on a rerun) |
| Agentic Code 0.7.1 | 9.1 |
| Agentic Code 0.8.0 | 60.2 |
| Agentic Code <!-- release:version -->0.9.0<!-- /release:version --> | 70.7 as run (58.7 strict) |

## Install

1. Start a local model, for example `ollama run qwen3:8b`.
2. Download `agentic-code-plugin-<version>.vsix` and its `.sha256` file from [Releases](https://github.com/oslind/agentic_code_plugin/releases), check it with `sha256sum -c agentic-code-plugin-<version>.vsix.sha256`, and install it with `code --install-extension agentic-code-plugin-<version>.vsix --force`.
3. Set the server and model in settings (`agentic.model.baseUrl`, `agentic.model.name`) and run **Agentic: Test model connection** from the command palette.

To build from source, see [docs/development.md](docs/development.md).

## Usage

Open the **Agentic** sidebar and type a request.

- **Plan mode** only discusses and proposes a plan. **Act mode** (or **Run it** on a plan) starts the sub-agents.
- **Overview** shows the plan, progress and the final Result card. **Agents** shows each sub-agent live, and you can chat with any of them. **Changes** lists every draft to Accept, Reject or Revert.
- **Stop** (or Esc) halts everything. Drafts stay for you to review.

## Configuration

Settings are under `agentic.*`. The most useful ones:

| Setting | What it does |
| --- | --- |
| `agentic.model.baseUrl`, `agentic.model.name` | Model server and model |
| `agentic.model.contextWindow` | `0` (default) reads the window from the server; a number is your upper limit |
| `agentic.model.structuredOutput` | Set to `json_object` or `none` if your server rejects `json_schema` |
| `agentic.checks` | Your project's checks, for example `[{ "name": "test", "command": "npm test" }]` |
| `agentic.autoApprove.editFiles`, `.sensitiveFiles`, `.commands` | The permission toggles (also under the gear in the chat) |
| `agentic.delegation.oversight` | How closely the coordinator watches sub-agents: off, light, standard or thorough |
| `agentic.delegation.survey` | Read the whole code for project-wide questions (off by default, adds model calls) |
| `agentic.commands.isolation` | Wrap every command in a container or sandbox tool |

The chat can also propose checks for a project the first time you run it there.

## More

- [docs/features.md](docs/features.md): every feature in detail, including the context window and the whole-code survey
- [docs/security.md](docs/security.md): what is protected, what is not, and the settings that change it
- [docs/development.md](docs/development.md): building, tests, releases and where the code lives
- [docs/e2e.md](docs/e2e.md) and [docs/e2e-findings.md](docs/e2e-findings.md): real-model end-to-end runs
- [CHANGELOG.md](CHANGELOG.md)

MIT licensed.
