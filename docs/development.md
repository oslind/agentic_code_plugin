# Development

Building, testing and releasing the extension. The [README](../README.md) has the short overview.

## Build and run from source

Run `npm install` and `npm run compile`, then press F5 in VS Code to open an Extension Development Host.

To install your own build as a regular extension, build a `.vsix` and install that file:

```sh
npm install
npm run package
code --install-extension agentic-code-plugin.vsix --force
```

`npm run package` compiles first and always writes `agentic-code-plugin.vsix` in the repo root. In WSL, run these in the WSL terminal and the extension installs into the WSL side of VS Code. After installing, run **Developer: Reload Window**, or the old build keeps running.

## Tests

```
npm run check   # typecheck, lint and tests
```

End-to-end runs against a real local model (opt-in, not part of CI), see [docs/e2e.md](e2e.md):

```
AGENTIC_E2E_MODEL=qwen3:8b npm run e2e   # live, against Ollama at localhost:11434
npm run e2e:replay                       # replay saved recordings, no model needed
```

## Versions and releases

The version in `package.json` changes only when a release is made, never in an ordinary change or pull request. Bumping it in every change made parallel pull requests conflict with each other.

- **During development:** leave `version` alone. `npm run package` stamps each VSIX with the time it was built (`out/build.json`), and the chat's model label shows it next to the version, for example `v0.6.0 · built 11-05 13:02`. That tells you which build is installed.
- **At a release:** with every change for the release merged into `main`, run the **Prepare release** workflow in GitHub Actions (`minor` for new features, `patch` for fixes only). It runs the checks, bumps the version, adds a CHANGELOG.md section, updates the version written in the docs and opens a release pull request with a test VSIX attached to the run. When that pull request is merged, the **Release** workflow builds the VSIX, tags the commit `v<version>` and publishes a GitHub release with the VSIX and its SHA-256 checksum. The steps are in [docs/releasing.md](releasing.md).

## Where the chat's code lives

`src/chat/chatController.ts` is the chat's public face for the webview and VS Code. Its parts share one `ChatSession` (`session.ts`: the stores, the host, what the chat is doing, the cards waiting for you):

- `runLoop.ts`: the coordinator's turn, research rounds, running or resuming a plan, the final reply.
- `coordinatorChat.ts`: the coordinator's prompt and `routeTurn`, which turns the model's structured choice (`action`, `goal`, `complete`) into what runs. There are no keyword rules on your words: when the model says a question needs reading, it becomes research; when it says work is left but picked no action, it gets the action it promised.
- `oversight.ts`: watching sub-agents, check-ins, answers to their questions, result reviews.
- `verifier.ts`: the checks written from the request before a run ("Done when"), verification before a request counts as done, and the fix-up rounds.
- `approvals.ts`: the cards for commands, writes and checks, and a run's hooks.
- `followUps.ts`: direct messages and reopened sub-agent conversations.
- `drafts.ts`: Accept, Reject and Revert. `restarts.ts`: what a VS Code restart left behind.
- `viewState.ts`: what the webview shows. `host.ts`, `scope.ts`, `helpers.ts`: the host interface and shared helpers.
