# Factory mode

`alpha-loop factory` runs Alpha Loop as a code factory. A long-running supervisor turns rough ideas
into issues, picks what to build next, builds several issues in parallel, and merges the green PRs. It
asks you something only when it is genuinely blocked, and it does that in exactly one place: a
questions file.

```
ideas inbox ──► PM ──► GitHub issues / epics ──► planner ──► N developers (parallel worktrees)
                                                                   │ plan → build → test → review → PR
you ◄── questions.md ◄── any role that is blocked                  ▼
                                                      shipper ──► CI-gated merge ──► base branch ──► QA ──► inbox
```

GitHub stays the database. Issues are the kanban, labels are the state machine, and PRs are the
reviews. Factory state on disk is only coordination: who holds which issue, and which questions are
open.

## Quick start

```bash
alpha-loop factory idea "Add a post-merge smoke test for session PRs"
alpha-loop factory --dry-run          # show what the next tick would ingest, dispatch, and ship
alpha-loop factory --developers 3     # run continuously
alpha-loop factory status             # in another terminal
alpha-loop factory status --watch     # refresh every 5 seconds; Ctrl-C exits the view
alpha-loop factory status --watch 2   # refresh every 2 seconds
alpha-loop factory questions          # what the factory needs from you
alpha-loop factory answer Q-20261104-001 "Yes — allow admin merge for session PRs"
```

To run one epic overnight against a feature branch, so that nothing touches `master`:

```bash
alpha-loop factory --epic 454 --base feat/factory-mode --developers 3 --until-idle --ship-merge
```

## Running it

```
alpha-loop factory [--developers n] [--epic <ids>] [--once] [--until-idle] [--max-ticks n]
                   [--max-runtime <min>] [--no-pm] [--no-ship] [--ship-merge] [--base <branch>]
                   [--dry-run] [--verbose]
alpha-loop factory status [--json | --watch [seconds]]
alpha-loop factory idea <text...>
alpha-loop factory questions [--all]
alpha-loop factory answer <id> <text...>
```

Flags override the `factory:` config block for one run. How the run ends:

| Flag | Behaviour |
|---|---|
| (none) | Runs until SIGINT/SIGTERM |
| `--once` | One tick of new work, then waits for the workers it started and exits |
| `--max-ticks n` / `--max-runtime m` | Stops starting new work after n ticks / m minutes, keeps reaping until the running workers finish (or hit their timeout), then exits |
| `--until-idle` | Exits when no worker is running, the last plan had free slots but nothing to dispatch, no idea is pending (or the PM is off), no answer is waiting to be applied, and no session PR is waiting on CI. The CI wait is capped at 30 minutes after the last worker finished |
| `--dry-run` | Computes one plan (ideas the PM would take, answers it would apply, issues it would dispatch with skip reasons, ship decisions) and prints it. No lease, no spawns, no file or GitHub writes |

Only one supervisor runs per state directory. A second one exits with `factory already running (pid N)`
and exit code 2.

The factory also refuses to start while a live daemon lock exists (`.alpha-loop/daemon.lock`
by default, or the configured `daemon.lock.path`). Conversely, the daemon refuses to start
while the factory supervisor lease at `<factory.state_dir>/factory.lock` is live. Both
errors include the owning PID and lock path; stop the running coordinator before starting
the other. Stale competing locks are left untouched and produce one warning at startup.
Permission or I/O errors reading the competing lock stop startup.
`factory --dry-run` remains available while the daemon runs. Keep daemon locking enabled:
`daemon --no-lock` checks an existing factory lease but leaves no lock for a later factory
start to detect.

### Watching status

`alpha-loop factory status` prints one snapshot. Add `--watch` to refresh immediately and every
5 seconds, or `--watch 2` for a custom interval in seconds (fractional values are supported, from
0.001 to 2147483.647). The view shows worker IDs, roles, issues or PM ideas, PIDs, elapsed times,
and each worker's last nonblank log line, followed by log paths. It also retains the supervisor,
base branch, last plan, counts, and ship decisions, and shows open question ages, answered questions
waiting to be applied, the pending idea count, and the last five recorded factory events.

Each refresh reads at most the final 4 KiB of each worker log. Missing or empty logs show `-`;
an overlong line cut off by that window starts with `…`. Long log lines are shortened for display.
Events come from `state.json`, not a scan of `events.jsonl`.

On a terminal, watch redraws the view. Redirected output appends complete plain-text snapshots:
`alpha-loop factory status --watch 2 > factory-status.log`. It keeps watching when the supervisor
is absent or stopped; any workers in a stopped snapshot are labeled as last recorded. Ctrl-C
(SIGINT) or SIGTERM exits only the status view, without stopping the supervisor or workers.
`--json` remains a one-shot snapshot without log tails and cannot be combined with `--watch`.

### Each tick

1. **Reap** finished workers and release their leases.
   - Developer `success`: counted, and a ship pass runs this tick.
   - Developer `waiting`: asks `Issue #N paused and needs your input` (key `dev:N:waiting`).
   - Developer `failure`, a missing or invalid `result.json`, a non-zero exit, or a timeout kill: asks
     key `dev:N:failed` with the failure messages and the worker log path. The issue is not dispatched
     again in this run until that question is answered.
   - PM results update the inbox (see below).
   - QA failures append a deduplicated pending bug idea before PM intake.
2. **Apply answers.** Issue questions: the answer is recorded on the issue through feedback ingest
   (falling back to a plain comment with a `<!-- factory:answer=Q-… -->` marker), the issue is
   relabeled `ready`, and `needs-human-input` and `failed` are removed. Idea questions: the idea goes
   back to pending and the PM re-runs it with every answer given for that idea. Ship questions are
   recorded only; you act on GitHub and the next ship pass re-evaluates the PR. Each answer is retried
   at most 3 times per run if applying it fails, and one bad answer never blocks the others.
3. **PM intake.** One PM worker at a time takes the first pending idea (`max_ideas_per_tick` is
   effectively 1).
4. **Dispatch.** The planner fills free developer slots. Each issue's lease is taken before its worker
   starts, and worker starts are spaced `spawn_stagger_seconds` apart.
5. **Ship** every `ship.interval_seconds`, and right after any developer success.
6. **QA** checks a fresh snapshot of the remote base when its merge or time threshold is reached.
7. Write `state.json`, append to `events.jsonl`, and deliver queued lifecycle notifications.

### PM outcomes

| PM result | Inbox | Question |
|---|---|---|
| issue / epic | `[x]` with the created issue numbers | — |
| question | `[?]` with the question id | `pm:<idea>` |
| duplicate / reject | `[-]` with the reason | — |
| failure (first) | back to `[ ]`, `attempts=1` | — |
| failure (second) | `[?]` | `pm:<idea>:failed` |
| failure after creating some issues | `[?]` noting the created issues; never re-run automatically | `pm:<idea>:partial` |

A PM worker running longer than twice `pm.timeout_seconds` plus 5 minutes is killed and counts as a
failed attempt.

## Roles

| Role | What it does | How it runs |
|---|---|---|
| **PM** | Takes one inbox idea and turns it into an issue, an epic with ordered children, a duplicate or reject note, or a question for you | Child process. The agent runs in a scratch directory, so it can never edit the repo |
| **Planner** | Picks which `ready` issues fill free developer slots | Deterministic, inside the supervisor |
| **Developer ×N** | Runs the normal plan → implement → test → review → PR pipeline for one issue | One child process per issue (`alpha-loop run --issue N --factory-worker …`) with its own session `session/issue-N-<slug>`, worktree, and session PR |
| **QA** | Builds and smoke-tests the remote base; sends failures to the ideas inbox for the PM | One child process, separate from developer slots, in a fresh detached worktree |
| **Shipper** | Merges the session PRs this factory's developers finished, once CI is green and they are mergeable. Raises a question for blockers only a human can clear | Inside the supervisor, every `ship.interval_seconds` |

### How the planner chooses

1. Only open issues labeled `ready`. With `--epic`, only children of those epics.
2. It skips epics, `blocked`, `needs-human-input` and `failed` issues, issues another worker holds
   (leases), and issues whose `Depends on #N` targets are still open.
3. It skips issues whose `## Touches` files overlap work already in flight (`avoid_overlap`). Two
   agents never edit the same files at once.
4. Order: priority label (`p0` … `p3`), then epic checklist order, then issue number.

### How the shipper decides (fail closed)

The shipper only considers PRs a developer worker of this factory reported as its finished session
PR (remembered in `state.json` across restarts). It never touches session PRs from ordinary
`alpha-loop run` / `--epic` sessions, or the PR of an issue a developer is still working on.

| PR state | Decision |
|---|---|
| Not produced by this factory, its issue is in flight, draft, or head branch not `session/issue-*` | skip |
| Any failing check | ask you (once) |
| No checks yet | wait. Ask once it is older than `ship.checks_timeout_minutes` |
| Checks pending | wait |
| Conflicting | ask you (once) |
| Changes requested | ask you — never admin-merged |
| Review required | ask you, or merge with `--admin` when `ship.admin_merge: true` **and** every required status check of the base branch has reported success on the head |
| Blocked by branch protection for another reason | wait; ask once older than `ship.checks_timeout_minutes` |
| Behind base, checks successful and mergeable, with review safeguards satisfied | update the PR branch by merging the base into it, then wait for fresh CI (only when `ship.merge: true` or `--ship-merge`) |
| Green and clean | merge (only when `ship.merge: true` or `--ship-merge`), then re-read and require `MERGED` |

A question you answer or dismiss is not asked again until the PR's state (head commit, checks,
mergeability, review) changes. After merging into a base branch that is not the repository's default
branch, the shipper closes the PR's issues itself (GitHub only honors `Closes #N` on the default
branch), so dependent issues can dispatch.

Behind PRs are updated with `gh pr update-branch` using its default merge strategy, regardless of
`ship.merge_method`; the shipper never rebases or force-pushes for a branch update. Each PR gets at
most one update attempt per `ship.interval_seconds`, including failed attempts and ship passes
triggered by developer completion. Update attempts and their outcomes are recorded in factory events.
A conflict raises the existing `ship:<n>:conflict` question for the owning issue; other update errors
are logged and retried after the interval. `--until-idle` keeps polling through these retries under
its existing 30-minute limit. If `gh` reports that the branch is already current, the shipper records
a skipped update and re-evaluates the next snapshot without requiring a head change.
An earlier update's fresh-CI requirement survives a failed or skipped retry. An error with an
uncertain outcome also retains that requirement, since GitHub may have accepted the update before
the connection failed. If the update intent cannot be saved to `state.json`, the shipper waits and
retries without updating the branch.

After an update, the shipper keeps ownership and waits until a later snapshot has a different head
commit and successful checks. Old green checks, missing checks and pending checks cannot authorize
a merge, even with `ship.require_checks: false`. CI may already have passed on the new head when it
is first observed. The attempt time and pre-update head are saved in `state.json` across restarts;
`--until-idle` keeps polling for fresh CI under its existing 30-minute limit.
Missing checks and branch-protection waits use the latest update attempt as their timeout origin,
so an old PR gets time for new CI to start. If no checks appear within `ship.checks_timeout_minutes`,
the shipper raises the existing no-checks question, including when `ship.require_checks: false`.
If a saved update attempt left the head unchanged and still green and BEHIND (for example, a crash
before calling `gh`), the shipper may retry the update after the interval. It still cannot merge
using the pre-update head's checks.

`ship.merge` defaults to `false`. Out of the box the shipper only reports what it would merge or
update; it makes neither mutation. Release PR creation is a separate opt-in (`release_every`).
`--dry-run` also makes no branch updates.

### Release cadence

Set `factory.ship.release_every: 5` to open a release PR once five releasable commits have landed
since the last reachable stable semver tag. The default is `0` (disabled). This explicit opt-in works
with `ship.merge: false`; that setting still controls only session branch updates and merges.
`ship.enabled: false` or `--no-ship` disables release inspection and creation too.

Each due ship pass checks releases after processing session PRs, even if there were no session PRs.
It fetches the configured base (`--base`, otherwise `base_branch`) from `origin` and tags under the
repository Git lock, then plans from a captured remote-base commit. It never uses the checkout's
`HEAD` as the release base. Commit messages count once, regardless of body length. Empty messages,
merge commits/wrappers and `chore(release): release vX.Y.Z` version stamps do not count; docs, chores
and release-maintenance commits do.
`BREAKING CHANGE` or `type(scope)!:` takes precedence (major), then `feat:` (minor), otherwise patch.
Tags may have an optional `v`; prerelease and non-semver tags are ignored. No tag starts at `0.0.0`.

A due release stamps only `package.json` in a dedicated temporary worktree, commits the version and
release notes, pushes `chore/release-vX.Y.Z`, and opens a PR against that factory base. The shared
checkout's branch, index and tracked files are untouched. The worktree is removed on success or
failure. Git/gh operations are sequential, with shared ref/worktree mutations using the Git lock.

Any open `chore/release-*` PR, including drafts and PRs targeting other bases, suppresses creation.
The query covers every page and fails closed. The shipper rechecks before opening the PR. If pushing
succeeded but PR creation failed, the next pass can reuse that exact release commit after verifying
its metadata, ancestry and package-only change; it never force-pushes an existing release branch.
A merged `chore(release): release vX.Y.Z` commit without its tag defers the next release while CI
publishes. Other `chore(release):` maintenance commits do not trigger this wait.
Outcomes and errors are recorded as `release.*` factory events; transient failures retry on later
ship passes (with the existing idle-wait cap when using `--until-idle`).

`--dry-run` reports a proposal from locally available `origin/<base>` and tags, which may be stale.
It makes no fetches, locks, worktrees, commits, pushes or PR writes; missing local refs are reported
as an inspection error. Release PRs never become factory-owned session PRs and are not auto-merged
by this path. Review and merge them normally. CI remains responsible for publishing when merged
to its configured release branch (`master` in this repository); using `--base feat/factory-mode`
does not change CI's release trigger. The factory never runs `npm publish` or `pnpm release`.

### Verifying shipper changes

From the Alpha Loop repository root, run:

```bash
pnpm run verify:factory-ship
```

This runs the shipper decision matrix and supervisor tests with mocked GitHub actions, then builds
TypeScript. The tests cover BEHIND branch updates, fresh-CI waits, throttling, restart recovery,
conflict questions, and report-only behavior. The script uses `pnpm exec jest` so Jest receives
`--runTestsByPath` directly; `pnpm test --runTestsByPath ...` is rejected by pnpm 9 before tests run.

### Independent PR review (library API)

`src/lib/factory-review.ts` exports `reviewPr(config, prNumber, { spawn?, cwd? })`. It reviews the
complete session PR diff from the merge base to the captured head, using the PR's actual base
branch. It clones through `gh repo clone`, honoring the configured Git protocol and authentication.
It runs in a temporary standalone clone with independent Git metadata, detached at that
head, with its remote removed before the agent starts. It does not install dependencies or link
environment files. The prompt requires inspection only: no fixes, commits, pushes, project scripts
or agent-side GitHub writes. The checkout is removed on success or failure.

The agent/model comes from `pipeline.review`, falling back to `reviewModel` and the top-level
agent/model. The timeout uses `agent_timeout`, capped at 30 minutes. Tests can inject `spawn`;
`cwd` defaults to the caller's working directory and is passed explicitly to GitHub operations.
`config.dryRun` returns without spawning, cloning, or changing GitHub.

The reviewer requests `AgentOptions.finalResponseOnly` from the shared runner. Claude uses its
terminal result, Codex/Ollama use stdout without progress from stderr, and OpenCode uses JSON events
from a completed final step. Missing or errored results cannot grant approval. Other runner callers
retain their existing output behavior unless they opt in.

The module owns the GitHub writes. It revokes any old `factory-reviewed` label before re-review,
requires successful agent output, and rejects a changed head or base before publishing. It creates
missing verdict labels and creates or updates one comment belonging to the authenticated user,
identified by `<!-- alpha-loop:factory-review -->`. The comment records the reviewed head SHA,
base SHA and findings. Only after the comment succeeds and the PR is checked again does it apply
`factory-reviewed` (pass) or `factory-changes-requested` (block), removing the opposite label and
preserving unrelated labels. Failures propagate to the caller without granting approval.

`buildFactoryReviewPrompt(pr, diff)` and `parseFactoryReviewVerdict(output)` are pure helpers.
The output must be strict JSON with exactly `verdict` (`pass` or `block`) and `findings` (an array).
Each finding has `severity` (`critical`, `warning`, `info`), a nonempty `description`, and optional
nonempty `file` and positive integer `line`. Critical and warning findings require `block`; only
info findings or no findings require `pass`. Markdown fences, extra fields and inconsistent
verdicts are rejected.

`decideShip` accepts the optional `ShipPolicy.requireFactoryReview` flag (default disabled).
When enabled, an otherwise eligible PR waits without `factory-reviewed`, or whenever
`factory-changes-requested` is present, including when both labels exist. This gates normal merges,
admin merges and branch updates; it does not bypass CI, conflicts or human review safeguards.

Supervisor scheduling and YAML `ship.require_factory_review` wiring are still pending. Callers
must serialize reviews of the same PR and invalidate approval/re-review when its head changes,
including after a shipper branch update. Labels themselves are not bound to a commit: the recorded
SHA and pre-publication checks do not make GitHub label updates atomic with head changes.

To verify the reviewer and its shipper integration:

```bash
pnpm exec jest --runInBand --runTestsByPath tests/lib/factory-review.test.ts tests/lib/factory-ship.test.ts tests/lib/factory.test.ts
pnpm build
```

These tests use a fake reviewer and mocked GitHub writes, plus a local Git fixture that checks the
captured checkout/diff, cleanup, and preservation of the developer's repository.

## Post-merge QA

QA runs an initial baseline, then after `factory.qa.after_merges` confirmed merges or
`factory.qa.interval_minutes`, whichever comes first. It runs even when the shipper is disabled,
so interval checks also cover changes merged elsewhere. Set `factory.qa.enabled: false` to disable
new checks. Only one QA worker runs at a time; it does not consume a developer slot.

The child fetches `origin/<base>` (including `--base` overrides), resolves the exact commit, and creates
a detached worktree under `<state_dir>/qa-worktrees/`. Fetch, creation and removal use the existing
Git lock. In that worktree it runs, in order:

1. `pnpm install --frozen-lockfile`
2. Top-level `setup_command`, when configured
3. `pnpm build`
4. Top-level `smoke_test`, or `test_command` when the smoke command is blank

Checks stop on the first failure. QA never invokes a coding agent, edits source, commits, or writes to
GitHub. The child saves the attempt time and last successful SHA in `<state_dir>/qa.json`; a failure
keeps the previous green SHA. Switching bases invalidates that file's baseline. Cleanup runs in
`finally`, with directory removal and Git prune as a fallback; cleanup errors are logged separately.

The supervisor adds failures as pending bug ideas with the failing command, exit code, tested and
last-green SHAs, the final 60 output lines, and first-parent commits since the last green run. This
history includes squash and rebase merges. When no usable baseline exists, evidence explicitly labels
recent history as a bounded fallback. The PM processes the idea through its normal issue-creation path.

QA captures stdout and stderr together so evidence retains the command's output order. Ideas carry
`source=qa` and a fingerprint of the normalized command plus the first diagnostic error line from the
full output (before truncation). ANSI and line-ending noise are removed; echoed pnpm scripts and
generic lifecycle summaries are ignored when diagnostics exist. If no error line is recognizable,
QA uses the first nonempty diagnostic line, or a fixed empty-output marker. Lookup and
append share the inbox lock; the same failure stays deduplicated across all inbox statuses and restarts,
even if its SHA or output tail changes. PM status updates retain this metadata and multiline evidence.

`state.json` remembers per-base merge counts and consumed QA results. Merges arriving during a check
remain pending for the next check. The supervisor recovers completed results before PM intake and
waits for surviving QA processes before starting another. A child lease also prevents overlapping
checks. If a crash leaves an unknown worker PID, or the worker belongs to another host, the supervisor
keeps QA pending until it can establish the process has exited; it never removes a possibly live worktree.
If filing a QA result fails, shutdown still stops the other workers and retains the unconsumed
result for recovery after the inbox is repaired and the factory restarts.

QA uses `worker_timeout_minutes` and the same process-group shutdown as developers. `--once` and
other drain modes wait for started checks, including another check when merges during draining reach
the threshold. After the initial tick, `--until-idle` skips interval-only checks when the rest of the
factory is idle, even if the previous check outlasted its interval. Merge thresholds still trigger QA.
Interval checks do not keep a drained factory running. `--dry-run` starts no QA child and does not
fetch, create worktrees, or modify QA state or the inbox. QA starts, outcomes,
bug dedupe decisions and worker failures are recorded in `events.jsonl`.
Periodic QA completion does not reset the shipper's 30-minute pending-CI idle limit.

## The two files you use

Both live under `.alpha-loop/factory/` by default (gitignored). You can point `inbox_path` and
`questions_path` somewhere central, such as a notes folder, so one inbox can feed one repo from anywhere.

### `inbox.md` — rough ideas in

```md
- [ ] Add a post-merge smoke test for session PRs
- [~] Being turned into issues right now          <!-- factory:id=I-3f2a1c -->
- [x] Done → #512, #513                           <!-- factory:id=I-9b1e22 -->
- [?] Needs your answer → Q-20261104-002           <!-- factory:id=I-77aa01 -->
- [-] Rejected → dup of #300                       <!-- factory:id=I-0c0c0c -->
```

Write anything as a `- [ ]` bullet, including several lines indented under it. The factory leaves
every other line alone.

### `questions.md` — the only way the factory interrupts you

```md
## Q-20261104-001 · open · shipper · PR #512
- key: ship:512:review-required
- pr: #512

**Question:** PR #512 is green but master requires an approving review the loop cannot give. …

**Answer:**
```

Type under `**Answer:**` and save, or run `alpha-loop factory answer <id> "<text>"`. The next tick
applies the answer:
- issue questions: posts the answer as an issue comment and moves the issue from `needs-human-input`
  to `ready`
- idea questions: re-queues the idea with your answer as context

A blocker is asked once per key and is not repeated while the question is still open.

## Notifications

Use `events.destinations` to receive a notification when the factory needs an answer:

```yaml
events:
  redact: [OPENAI_API_KEY, ANTHROPIC_API_KEY]
  destinations:
    factory_questions:
      type: webhook
      events: [factory.question.asked]
      url_env: FACTORY_WEBHOOK_URL
      format: slack
      timeout: 10
      retries: 1
```

Set `FACTORY_WEBHOOK_URL` in the supervisor's environment. Webhook, command, and log destinations
use the same exact event filters and `'*'` wildcard as session events.

| Event | When it is sent |
|---|---|
| `factory.question.asked` | A new question is written, from any role; suppressed duplicates do not notify |
| `factory.pr.shipped` | The shipper confirms a merge; report-only decisions do not notify |
| `factory.worker.failed` | A developer or PM attempt fails, including timeouts and partial PM failures; ordinary shutdown cancellations do not notify |
| `factory.stopped` | The supervisor finishes, including signal and error shutdowns |

Factory events use the canonical lifecycle payload without a session manifest. Questions include
`humanInput.question`, `humanInput.resumeInstructions`, and metadata containing `questionId`,
`questionKey`, `role`, `ideaId` when applicable, `questionsPath`, and the question's `context`.
Issue and PR references use `issue` and `pr`; shipped PRs include their URL. Worker failures include
`error` and metadata with `workerId`, `role`, and `logPath`. Stop events include the reason and final
counts. `branch.base` reflects the resolved factory base, including `--base`.

The supervisor delivers notifications sequentially at tick boundaries and drains the queue before
exiting. Delivery respects destination timeouts and retries. Failures are logged and subsequent
destinations still run, even when `required: true`; they never stop the factory. Session events keep
their existing required-destination failure behavior.

Canonical events and delivery attempts go to `<state_dir>/lifecycle-events.jsonl`, separate from the
existing supervisor audit stream at `<state_dir>/events.jsonl`. Configured redaction applies to
notification payloads and delivery diagnostics. `factory --dry-run` sends nothing and writes no
notification logs. See [hosted events](hosted-events.md) for all destination formats.

## Safety model

- **Child processes, not threads.** Every git and gh call in Alpha Loop is synchronous, so each worker
  is its own process started from the project root. Each worker writes to its own log at
  `.alpha-loop/factory/workers/<id>/worker.log`.
- **Leases.** One lease file per in-flight issue (`leases/issue-N.lock`) plus a singleton lease for
  the supervisor. A stale lease (owner and worker both dead, or past its TTL) is reclaimed with an
  atomic rename. Two reclaimers can never both win.
- **Shared `.git`.** Worktree creation, fetch and prune run under a repo-level file lock, so parallel
  workers do not fail on `.git` ref locks.
- **Lease-gated worktree setup.** Before each checkout setup, a factory worker checks the issue lease
  in the configured `state_dir`. Its issue number, worker ID (`ALPHA_LOOP_FACTORY_WORKER`), hostname
  and worker PID must match, and the lease must be valid and live. Ownership is rechecked after
  waiting for the Git lock and immediately before each destructive command, including resets of
  resumed session branches. Only an owner may force-remove a conflicting worktree,
  force-delete a local issue branch after failed reuse, or delete a disposable
  remote issue branch. Other workers reuse existing local or remote work, including branches backing
  open PRs. They create fresh work only after confirming the remote branch is absent; fetch, discovery
  or recovery failures stop setup. Refusal errors identify the issue, branch and path: restore the
  worker's valid lease ownership before retrying, or resolve the conflicting checkout with its owner.
  Programmatic callers can explicitly set `SetupWorktreeOptions.allowDestructive: true`; it defaults
  to `true` for backward compatibility outside factory mode. Saved and explicitly named branches
  retain their existing protections even with permission.
  Callers deriving permission from a lease also pass `checkDestructivePermission` to revalidate it
  during setup; a previously granted boolean alone cannot detect a lease lost while waiting.
- **Single writer.** Workers never write `inbox.md` or `questions.md`. They return results as JSON,
  and the supervisor writes both files atomically, re-reading them first so your edits are kept.
- **Workers skip shared setup.** Preflight runs once in the supervisor. Generated files (agent assets,
  project context) are never written by the factory: not to the shared checkout, and not by workers,
  because parallel session PRs would all conflict on them. If project context is stale the supervisor
  warns and continues; run `alpha-loop scan` and merge the result into the base branch to refresh it.
- **Issue PRs pass the merge gate.** Each issue PR merges into its session branch only after its GitHub
  checks pass (`merge_gate`), so CI must run on pull requests into `session/**` branches, or set
  `merge_gate.require_checks: false`.
- **Shutdown.** SIGINT/SIGTERM stops dispatch, sends SIGTERM to workers, waits 60 s, then sends SIGKILL
  to any still running, and releases their leases and the supervisor lease. A second SIGINT sends
  SIGKILL immediately. An interrupted PM idea goes back to pending. Interrupted developer workers are
  not counted as failures and raise no questions.
- **Timeouts.** A developer worker past `worker_timeout_minutes` gets SIGTERM, then SIGKILL 30 s later.
  Its lease is released and it is recorded as a failure with a `dev:N:failed` question.

### Verify lease-gated worktree setup

Run the build and the worktree suites, including the real Git fixtures for issue #452:

```bash
pnpm build && pnpm test -- --runTestsByPath tests/lib/worktree.test.ts tests/lib/worktree.integration.test.ts
```

The `--` forwards Jest options to the test script. Without it, pnpm 9 rejects
`--runTestsByPath` before any tests run. The integration suite uses disposable local
repositories to check branch tips, dirty-file preservation, remote recovery and permitted cleanup.

## Configuration

```yaml
factory:
  developers: 2                 # parallel developer workers (1-16)
  tick_seconds: 30
  spawn_stagger_seconds: 15     # space out worker starts
  max_runtime_minutes: 0        # 0 = until stopped
  state_dir: .alpha-loop/factory
  inbox_path: ""                # default <state_dir>/inbox.md
  questions_path: ""            # default <state_dir>/questions.md
  avoid_overlap: true
  epics: []                     # restrict dispatch to children of these epics
  worker_timeout_minutes: 120
  pm:
    enabled: true
    agent: ""                   # default: top-level agent
    model: ""
    auto_ready: true            # label PM-created issues `ready`
    max_ideas_per_tick: 1
    timeout_seconds: 600
  qa:
    enabled: true
    after_merges: 5            # positive integer; confirmed factory merges only
    interval_minutes: 30       # positive integer; either threshold triggers a check
  ship:
    enabled: true
    merge: false                # true = update behind branches and merge green PRs
    admin_merge: false          # true = bypass a required review with --admin (required checks must pass)
    require_checks: true
    checks_timeout_minutes: 60
    interval_seconds: 300
    release_every: 0             # N releasable commits per release PR; 0 = disabled
    merge_method: squash
    head_prefixes: [session/issue-]
```

## Known limits (tracked in epic #454)

- GitHub rate-limit accounting is still per process (#444).
- Issues stranded `in-progress` by a crashed worker are not reclaimed automatically yet (#446).
- The independent reviewer library and ship policy gate are available; supervisor review scheduling
  and YAML wiring are pending.
- Developer workers do not verify a finished epic, because each one's branch holds only its own issue.
  Once the epic's session PRs are merged, run `alpha-loop run --verify-only <epic>`.
- On repos where the protected branch requires an approving review and the loop opens PRs under your
  own account, the shipper cannot merge into that branch without `ship.admin_merge`. It asks instead.
