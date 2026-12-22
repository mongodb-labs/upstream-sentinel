# upstream-sentinel

Watches public GitHub repositories once a day and reports, in a commit comment and on Slack:

- **Mentions:** issues, pull requests, comments, inline review comments and discussions that contain your keywords.
- **Breaking releases:** whether the latest npm release of a package is likely to break a repository that depends on it.

It never opens issues or pull requests, and never changes the repositories it reads.

## Setup

1. Edit `watcher.config.yml`.
2. Create a Slack [incoming webhook](https://api.slack.com/messaging/webhooks) and store it:

   ```sh
   gh secret set SLACK_WEBHOOK_URL
   ```

   Without it, reports appear only in the commit comment and the run summary.

3. Set `NOTIFY_USER` in `.github/workflows/watch.yml` to the GitHub user to tag.
4. Start a first run with `gh workflow run watch.yml`.

No other credentials are needed. The built-in `GITHUB_TOKEN` can read public repositories and call Copilot. For the AI summary, the organization must allow "Copilot CLI billed to the organization"; without it, reports go out with no summary.

## Targets

| Field | Required | Meaning |
|---|---|---|
| `upstream` | yes | Repository to watch, `owner/name` |
| `keywords` | this or `package` | Words to look for |
| `package` | this or `keywords` | npm package that `upstream` publishes |
| `dependent` | no | Public repository that uses `package`. Without it, the latest release is compared with the previous one and nothing is run |
| `branch` | no | Branch of `dependent`; the default branch if omitted |
| `checks` | no | npm scripts to run in `dependent`. Default: those of `typecheck`, `build`, and `test:unit` (or `test`) that exist |
| `lookback_days` | no | How far back the first run looks; 7 by default |

Keywords ignore case and match whole words, including parts of identifiers: `mongodb` matches `MongoDBSession`, and `atlas` doesn't match `atlassian`.

## Verdicts

The version in the dependent's `package-lock.json` is compared with the `latest` version on npm. The first rule that applies wins.

| Verdict | Meaning |
|---|---|
| 🔴 breaking | A check passes on the current version and fails on the new one, or an export the dependent imports was removed |
| 🟡 suspect | Something changed that could matter: other API changes, a breaking semver bump, a version outside the peer range, or flagged release notes |
| ⚪ unknown | No warning signs, but part of the analysis couldn't run |
| 🟢 clean | Everything ran and found nothing |

Behaviour changes that types and unit tests don't cover can be missed.

## AI summary

When there is a new verdict or mention, Copilot explains the evidence in a short, labelled paragraph. It never decides the verdict.

- It reads text that anyone can write upstream, so it runs with no tools, in a job with no secrets or repository write access. Its reply is escaped before it is published.
- It can be wrong. Check the evidence in the full report before acting on it.
- Usage is billed to the organization, capped at 30 AI credits per call, with at most two calls per target.
- If it fails, the report goes out without it.

## Running it from another system

Start a run with inputs to check one target without touching the config or saved state:

```sh
gh api repos/mongodb-labs/upstream-sentinel/actions/workflows/watch.yml/dispatches \
  -f ref=main \
  -f 'inputs[upstream]=openai/openai-agents-js' \
  -f 'inputs[package]=@openai/agents-core' \
  -f 'inputs[dependent]=mongodb/openai-agents-js' \
  -f 'inputs[keywords]=mongodb,atlas' \
  -f 'inputs[request_id]=abc123'
```

`request_id` appears in the run name. The `report` artifact contains `report.json` and `report.md`. The caller needs a token with `actions: write` on this repository, so keep it on a server and out of browser code.

## How it works

| Job | Does | Access |
|---|---|---|
| `scan` | Reads mentions, release notes and package types. Runs no third-party code | read |
| `verify` | Installs the new version in a temporary clone of the dependent and runs its checks | read, no secrets |
| `summarize` | Asks Copilot to explain the evidence | read, Copilot requests, no secrets |
| `report` | Decides the verdict, posts to Slack, comments on the commit, then saves state | Slack secret, write |

State is one file, `state.json`, on the `state` branch: the last scan time, items already reported, and past verdicts. It is saved only after the Slack message and the comment are accepted, so a failure can repeat a message but not lose one. Delete the branch to start over. Reports are kept as artifacts for 14 days.

Every run, including manual and failed ones, tags `NOTIFY_USER` in a comment on the commit it ran from. The comment says whether the release looks breaking and lists new mentions. All comments are listed at `https://github.com/<owner>/<repo>/comments`.

On Slack, scheduled runs post only when there is something new, plus every Monday to show the watcher is alive.

## Limits

- Dependents must be public and have a `package-lock.json` at the root.
- Pull request review summaries aren't searched, only inline review comments.
- In each discussion, the latest 50 comments and the latest 20 replies to each are searched.
- This repository is public, so run reports, artifacts and saved state are too. Don't use confidential keywords.
- In a public repository, GitHub disables schedules after 60 days without activity.

## Development

Needs Node.js 24 or later.

```sh
npm ci
npm run typecheck
npm test
INPUT_UPSTREAM=owner/name INPUT_KEYWORDS=word GITHUB_TOKEN=$(gh auth token) npm run scan
```
