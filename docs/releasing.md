# Cutting a release

A release is two GitHub Actions workflows and one pull request in between. Nothing is published to the VS Code Marketplace, and no secrets are needed: both workflows use the repository's own `GITHUB_TOKEN`.

| Step | Who | What happens |
|---|---|---|
| 1. **Prepare release** | you start it | checks, version bump, CHANGELOG.md section, docs patched, test VSIX, release pull request |
| 2. Review and merge | you | edit the notes, try the test VSIX, approve and merge |
| 3. **Release** | starts by itself on the merge | checks, VSIX and `.sha256`, tag `v<version>`, GitHub release |

The version in `package.json` still changes only at a release: the release pull request is the only change that bumps it.

## One-time setup

In **Settings → Actions → General → Workflow permissions**, tick **Allow GitHub Actions to create and approve pull requests**. Without it, step 1 pushes the `release/v<version>` branch and then fails to open the pull request; you can open it by hand from that branch.

## 1. Prepare the release

With everything for the release merged into `main`:

1. Open **Actions → Prepare release → Run workflow**.
2. Pick the bump: `patch` for fixes only, `minor` for new features, `major` for breaking changes. Or type an exact version (`X.Y.Z`), which must be higher than the current one.
3. Run it.

The workflow, on `main`:

- runs the same checks as CI (audit, typecheck, lint, tests);
- refuses a version whose tag `v<version>` or branch `release/v<version>` already exists;
- bumps `version` in `package.json` and `package-lock.json`;
- adds a `## <version> (<date>)` section at the top of `CHANGELOG.md`, filled with GitHub's list of the pull requests merged since the previous release tag;
- updates every version written in the docs between `<!-- release:version -->` and `<!-- /release:version -->` markers, in `README.md` and any `docs/**/*.md`. To keep another mention of the current version up to date, wrap it in those markers;
- builds a test VSIX of that exact commit with its SHA-256 checksum and attaches both to the workflow run (artifact `agentic-code-plugin-<version>-candidate`, kept 14 days);
- commits "Release `<version>`" on a new branch `release/v<version>` and opens a pull request into `main`.

The same steps run by hand with `node scripts/release.mjs prepare <patch|minor|major|X.Y.Z>` (see the top of that script).

## 2. Review and merge

- **Edit the new CHANGELOG.md section** in the pull request into notes a user can read (the 0.7.0 section shows the style). The section becomes the text of the GitHub release, so this is the place to write it.
- **Try the test VSIX** from the workflow run if you want: `code --install-extension agentic-code-plugin-<version>.vsix --force`, then **Developer: Reload Window**. The chat's model label shows the new version.
- **Approve and merge.** `main` needs a code-owner review. The pull request is opened by `github-actions[bot]`, not by you, so your approval counts. Pull requests opened by a workflow do not start the CI workflow; the same checks already ran in step 1, and run again in step 3 before anything is published.

To call a release off, close the pull request and delete the `release/v<version>` branch. Nothing has been tagged or published yet.

## 3. Release (automatic)

Merging the pull request changes the version in `package.json` on `main`, which starts **Release**. A push that touches `package.json` without changing the version releases nothing. The workflow:

- runs the checks again on the merged commit;
- builds `agentic-code-plugin-<version>.vsix` and `agentic-code-plugin-<version>.vsix.sha256`;
- takes the notes from that version's section in `CHANGELOG.md` and adds install steps and the checksum;
- creates the tag `v<version>` at the commit it built and publishes the GitHub release **Agentic Code `<version>`** with both files.

It never moves or replaces a tag: if `v<version>` already exists, it stops with an error.

The repository's code (npm install, tests, vsce) runs only in the build job, whose token can only read. The publish job, the only one allowed to write, runs none of it; it checks the checksum of the built files and creates the release.

### Installing a release

```sh
sha256sum -c agentic-code-plugin-<version>.vsix.sha256
code --install-extension agentic-code-plugin-<version>.vsix --force
```

Then run **Developer: Reload Window**.

## Releasing a version by hand

**Actions → Release → Run workflow** with a commit or branch (`ref`) releases the version in that commit's `package.json`, if it has no tag yet. The notes still come from `CHANGELOG.md` on `main`. This is how a version released before these workflows existed gets its tag and release, for example `0.7.0` at `7037ec4`, the commit that was merged as 0.7.0. Note that a release made that way contains only what that commit contains.

## Security notes

- Every action is pinned to a full commit SHA, like CI; Dependabot keeps the pins current.
- The default token permission is read-only. Only the step 1 job (`contents: write`, `pull-requests: write`) and the step 3 publish job (`contents: write`) can write.
- Checkouts keep no credentials (`persist-credentials: false`). Step 1 gives the token to its one `git push` only.
- Both workflows share one concurrency group, so two releases never run at once.
