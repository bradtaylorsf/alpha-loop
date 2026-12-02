# CLAUDE.md

## Project: Alpha Loop

Agent-agnostic automated development loop that implements The Loop methodology:
**Plan (GitHub Issues) -> Build (AI Agent) -> Test -> Review -> Ship (PR)**

## Tech Stack

| Layer | Technology |
|-------|------------|
| **Runtime** | Node.js, TypeScript, ESM |
| **CLI Framework** | Commander.js |
| **AI Agents** | Any CLI agent (Claude, Codex, OpenCode) |
| **Source of Truth** | GitHub (Issues = kanban, PRs = reviews, Actions = CI) |
| **Package Manager** | pnpm |

## Commands

```bash
alpha-loop init          # Full onboarding: config, templates, vision, scan, sync
alpha-loop run           # Run the loop continuously
alpha-loop run --once    # Process one issue and exit
alpha-loop run --dry-run # Dry run (preview, no changes)
alpha-loop run --issue <N>       # Process exactly one ready issue
alpha-loop run --epic <N>        # Process an epic (sub-issues in checklist order, auto-verify on completion)
alpha-loop run --epics <ids>     # Process multiple epics in order, one session PR per epic
alpha-loop run --epics <ids> --queue-branch-mode independent --parallel <n> # Run dependency-ready epics concurrently
alpha-loop run --verify-only <N> # Verify a pinned base-branch snapshot; persist verdict, audit artifact, and stage telemetry
alpha-loop factory       # PM → parallel developers → shipper → post-merge QA; see docs/factory-mode.md
alpha-loop daemon        # Run hosted daemon mode continuously
alpha-loop daemon --mode feedback-only # Poll feedback and resume without selecting new work
alpha-loop factory status             # Worker roles/issues/elapsed/log tails, question ages, pending idea count, last 5 events
alpha-loop factory status --watch     # Refresh every 5 seconds; Ctrl-C exits only the view
alpha-loop factory status --watch 2   # Custom interval; redraw a terminal, append frames when redirected
alpha-loop factory status --json      # One-shot snapshot without tails; incompatible with --watch
alpha-loop scan          # Generate/refresh project context
alpha-loop plan          # Generate project scope (milestones + issues) from seed inputs
alpha-loop add           # Create a new issue from a free-form description using AI
alpha-loop triage        # Analyze and improve existing issues
alpha-loop triage --dry-run      # Preview and save .alpha-loop/triage-<timestamp>.json
alpha-loop triage --apply <file> # Replay a saved plan without another AI analysis
alpha-loop roadmap       # Organize open issues into milestones
alpha-loop roadmap --queue       # Recommend the next ordered epic run queue
alpha-loop vision        # (deprecated) Use "alpha-loop plan" instead
alpha-loop auth          # Save authenticated browser state
alpha-loop resume        # Resume stranded work from crashed sessions
alpha-loop resume --issue 34     # Resume a specific issue
alpha-loop review        # Analyze learnings, propose agent/skill improvements
alpha-loop review --apply        # Apply improvements and create draft PR
alpha-loop history       # View session and queue history
alpha-loop history queue-<timestamp> # Inspect a multi-epic queue manifest
alpha-loop history <name> --qa    # Show QA checklist for session
alpha-loop history --clean        # Remove old session data
pnpm test               # Run all tests
pnpm build              # Build TypeScript to dist/
```

Every non-dry `alpha-loop run` checks the selected agent CLI with a short, text-only liveness prompt before session creation. Agent authentication failure exits before session/git/GitHub mutation; authentication loss during processing requeues affected work and stops the remaining queue without an empty session PR.

## Directory Structure

```
alpha-loop/
├── src/
│   ├── cli.ts                  # CLI entry point (Commander setup)
│   ├── commands/               # Subcommand handlers
│   │   ├── auth.ts             # Browser auth state management
│   │   ├── daemon.ts           # Hosted daemon command
│   │   ├── factory.ts           # Factory supervisor commands and hidden PM/QA workers
│   │   ├── history.ts          # Session history viewer
│   │   ├── init.ts             # Config template creation
│   │   ├── resume.ts           # Resume stranded work from crashed sessions
│   │   ├── review.ts           # Self-improvement loop (learnings → proposals)
│   │   ├── run.ts              # Main loop execution
│   │   ├── scan.ts             # Project context generation
│   │   └── vision.ts           # Vision document setup
│   ├── engine/                 # Multi-agent engine
│   │   ├── agents.ts           # Agent CLI map and arg builder (claude, codex, opencode)
│   │   └── prerequisites.ts    # System requirement checks
│   └── lib/                    # Shared libraries
│       ├── agent.ts            # Agent runner abstraction
│       ├── config.ts           # YAML config loading
│       ├── daemon.ts           # Hosted daemon scheduler, lock, and manifest recovery
│       ├── context.ts          # Project context management
│       ├── factory-qa.ts        # Remote-base build/smoke checks, cadence and bug evidence
│       ├── github.ts           # GitHub API (issues, PRs, labels)
│       ├── learning.ts         # Learning extraction/application
│       ├── logger.ts           # Structured logging
│       ├── pipeline.ts         # Issue processing pipeline
│       ├── preflight.ts        # Pre-run test validation
│       ├── prerequisites.ts    # Tool availability checks
│       ├── prompts.ts          # Agent prompt generation
│       ├── session.ts          # Session management
│       ├── shell.ts            # Shell execution helpers
│       ├── testing.ts          # Test runner integration
│       ├── vision.ts           # Vision document helpers
│       └── worktree.ts         # Git worktree management
├── tests/                      # Test suite (mirrors src/ structure)
├── templates/                  # DISTRIBUTION: starter files shipped with npm package
│   ├── skills/                 # Default skills installed by `alpha-loop init`
│   └── agents/                 # Default agent prompts installed by `alpha-loop init`
├── .alpha-loop.yaml            # Loop configuration (agent, model, harnesses, etc.)
├── .alpha-loop/
│   ├── templates/              # THIS REPO'S OWN skills and sub-agent definitions
│   │   ├── skills/             # Skill definitions (synced to harness-specific paths)
│   │   └── agents/             # Sub-agent prompts (implementer.md, reviewer.md)
│   ├── learnings/              # Tracked in git — team-shared knowledge
│   │   └── proposed-updates/   # Proposed improvements from `alpha-loop review`
│   └── sessions/               # Gitignored — local logs, screenshots
├── .claude/                    # Auto-synced from .alpha-loop/templates/ (Claude Code)
├── .agents/                    # Auto-synced from .alpha-loop/templates/ (Codex, Cursor, etc.)
└── .codex/                     # Auto-synced from .alpha-loop/templates/ (Codex agents)
```

## Two templates/ directories — don't confuse them

This repo has TWO `templates/` directories with different purposes:

- **`templates/`** (root) — **Distribution templates** shipped with the npm package. When a user runs `alpha-loop init` in their project, these files are copied to their `.alpha-loop/templates/`. This is product code — changes here affect all new alpha-loop users.
- **`.alpha-loop/templates/`** — **This repo's own** dev config for running alpha-loop against itself. Same as any other project using alpha-loop. Changes here only affect this repo's development workflow.

When editing skills or agent prompts, make sure you're editing the right one:
- Improving the **default starter skills** for new users → edit `templates/`
- Improving **this repo's own** loop behavior → edit `.alpha-loop/templates/`

Factory QA runs in its own child process, outside developer slots. `factory.qa` defaults to enabled,
5 confirmed merges or 30 minutes, with an initial baseline. It runs `pnpm build` then top-level
`smoke_test` (or `test_command`) in a fresh detached remote-base worktree. The child owns `qa.json`;
the supervisor alone appends deduplicated bugs to the inbox. QA never invokes a coding agent.

## Architecture Principles

1. **GitHub is the database** -- Issues are the kanban, labels are the state machine, PRs are reviews
2. **Agent-agnostic** -- Support 40+ coding harnesses via configurable sync
3. **The Loop is the product** -- Plan -> Build -> Test -> Review -> Ship
4. **Self-improving** -- Extract learnings, update agent prompts automatically
5. **Simple enough to understand** -- A course graduate should be able to read this codebase

## Protected Files -- DO NOT MODIFY OR DELETE

- `CLAUDE.md` -- This file. Do not modify unless explicitly asked.
- `.alpha-loop/templates/` -- Source of truth for skills, agents, and instructions. Modify via `alpha-loop review --apply`, not directly.
- `.claude/`, `.agents/`, `.codex/` -- Auto-synced from templates. Do not edit directly.

## Code Style

- TypeScript strict mode, ESM with .js extensions in imports
- Functional style, no classes (except where wrapping external APIs)
- pnpm only (not npm or yarn)
- Use `node:` prefix for built-in modules (e.g., `node:path`, `node:child_process`)
- Jest for tests, `.test.ts` suffix, co-located in `tests/` directory

## Release Process -- DO NOT manually publish or bump versions

Releases use a **bump-in-PR** model: the version that ships is whatever is in
`package.json` when a commit lands on `master`. CI (`.github/workflows/release.yml`)
publishes it only if that version differs from the latest git tag.

- **Cut a release**: Run `pnpm release` locally (`scripts/deploy.mjs`). It computes
  the next semver from Conventional Commits since the last tag (`feat:` → minor,
  `fix:`/`chore:`/`docs:`/other → patch, `BREAKING CHANGE` or `!` → major), stamps
  `package.json`, and opens a `chore/release-vX.Y.Z` PR. Flags: `--patch` /
  `--minor` / `--major` to force a bump, `--dry-run` to preview.
- **Factory cadence**: Set `factory.ship.release_every: N` (default `0`, disabled)
  to open a release PR after N releasable commits on the factory base. The shipper
  uses a temporary worktree, suppresses duplicates, and leaves the main checkout
  untouched. This is independent of `ship.merge`; `--no-ship` disables it. Release
  PRs are not auto-merged. See [factory release cadence](docs/factory-mode.md#release-cadence).
- **Publish**: Merging that release PR to `master` triggers the release workflow,
  which gates on `package.json` version ≠ latest tag, then publishes to npm (with
  provenance), creates the `vX.Y.Z` tag, and a GitHub Release.
- **Merging a normal feature PR does NOT release** — `package.json` is unchanged,
  so the gate skips publishing. Use `pnpm release` or opt into factory cadence.
  Factory PRs targeting other bases do not change CI's `master` release trigger.
- **After merge**: `pnpm release:watch` tails CI and verifies local == npm == tag.
- **DO NOT** run `pnpm publish` / `npm publish` or hand-edit the `package.json`
  version — use `pnpm release` or the factory release PR path.

## Testing Rules

- Jest with `forceExit: true` and `testTimeout: 30000` (see jest.config.cjs)
- Tests MUST close all HTTP connections and servers in afterEach/afterAll
- Tests MUST NOT leave open connections that prevent Jest from exiting
- Use `jest.useFakeTimers()` for any timer-based testing (SSE heartbeats, polling)
- Do NOT use real `setTimeout`/`setInterval` in tests
