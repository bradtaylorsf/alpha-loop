#!/usr/bin/env node
import { Option, program } from 'commander';
import { historyCommand } from './commands/history.js';
import { scanCommand } from './commands/scan.js';
import { visionCommand } from './commands/vision.js';
import { authCommand } from './commands/auth.js';
import { syncCommand } from './commands/sync.js';
import { normalizeScriptArgv } from './lib/cli-args.js';
import { getPackageVersion } from './lib/package-version.js';

program
  .name('alpha-loop')
  .description('Agent-agnostic automated development loop')
  .version(getPackageVersion());

program
  .command('init')
  .description('Full project onboarding: config, templates, vision, scan, sync')
  .option('-y, --yes', 'Accept all defaults without prompting (for CI/scripted use)')
  .action(async (options: { yes?: boolean }) => {
    const { initCommand } = await import('./commands/init.js');
    await initCommand({ yes: options.yes });
  });

program
  .command('run')
  .description('Run the loop — fetches matching issues and processes them all, then exits')
  .option('--dry-run', 'Preview without changes')
  .option('--model <model>', 'AI model to use')
  .option('--skip-tests', 'Skip test execution')
  .option('--skip-review', 'Skip code review')
  .option('--skip-learn', 'Skip learning extraction')
  .option('--milestone <name>', 'Process the scheduled epic for this milestone, or flat issues if none')
  .option('--auto-merge', 'Auto-merge PRs to session branch')
  .option('--merge-to <branch>', 'Use existing branch instead of creating session branch')
  .option('--once', 'Process one issue and exit')
  .option('--batch', 'Batch mode: process multiple issues per agent call (faster, fewer tokens)')
  .option('--batch-size <n>', 'Issues per batch (default: 5)', parseInt)
  .option('--quick', 'Quick mode: plan+build+commit per issue in a fresh agent session, one test/review/PR pass at the end')
  .option('--validate', 'Run pre-session validation on all queued issues before processing')
  .option('--fix', 'Auto-fix validation issues (reorder deps, comment on incomplete issues)')
  .option('--verbose', 'Stream live agent output to terminal')
  .option('--issue <n>', 'Process exactly one issue by issue number (skips the picker)', parseInt)
  .option('--epic <n>', 'Process a specific epic by issue number (skips the picker)', parseInt)
  .option('--epics <ids>', 'Process multiple epics in order (comma-separated issue numbers)')
  .option('--queue-branch-mode <mode>', 'Branch mode for --epics: stacked or independent')
  .option('--parallel <n>', 'Run up to n dependency-ready epics concurrently (independent queues only)', Number)
  .addOption(new Option('--queue-context <path>').hideHelp())
  .addOption(new Option('--queue-result <path>').hideHelp())
  .addOption(new Option('--factory-worker <path>').hideHelp())
  .option('--skip-epic', 'Skip epic discovery, use flat/milestone flow')
  .option('--verify-only <n>', 'Run only the verification pass on an existing epic', parseInt)
  .action(async (options) => {
    const { runCommand } = await import('./commands/run.js');
    if (options.once) options.maxIssues = 1;
    await runCommand(options);
  });

program
  .command('daemon')
  .description('Run hosted daemon mode for repo stewardship')
  .option('--mode <mode>', 'Daemon mode: full, triage-only, feedback-only, or run-only')
  .option('--triage-interval <seconds>', 'Seconds between intake triage ticks', parseInt)
  .option('--feedback-interval <seconds>', 'Seconds between feedback poll/resume ticks', parseInt)
  .option('--run-interval <seconds>', 'Seconds between ready-work selection ticks', parseInt)
  .option('--health-interval <seconds>', 'Seconds between daemon health events', parseInt)
  .option('--idle-sleep <seconds>', 'Seconds to sleep when no daemon tick is due', parseInt)
  .option('--feedback-command <command>', 'Shell command that returns feedback payload JSON/NDJSON')
  .option('--no-lock', 'Disable repo-level daemon lock')
  .option('--once-tick', 'Run one due daemon tick and exit')
  .option('--max-ticks <n>', 'Stop after this many daemon ticks', parseInt)
  .action(async (options) => {
    const { daemonCommand } = await import('./commands/daemon.js');
    await daemonCommand(options);
  });

// Factory subcommands — `run` (default) supervises the parallel PM/planner/
// developer/shipper factory; the rest are the human's side of it.
const factoryCmd = program
  .command('factory')
  .description('Run the parallel code factory: PM, planner, N developers, CI-gated shipper, post-merge QA');

factoryCmd
  .command('run', { isDefault: true })
  .description('Run the factory supervisor (default subcommand)')
  .option('--developers <n>', 'Parallel developer workers (1-16)', parseInt)
  .option('--epic <ids>', 'Only build children of these epics (comma-separated issue numbers)')
  .option('--once', 'Run one tick of new work, wait for its workers, then exit')
  .option('--until-idle', 'Exit once nothing is running, ready, pending, or awaiting CI')
  .option('--max-ticks <n>', 'Stop starting new work after n ticks, then drain', parseInt)
  .option('--max-runtime <minutes>', 'Stop starting new work after this many minutes, then drain', Number)
  .option('--no-pm', 'Disable the PM role (do not ingest inbox ideas)')
  .option('--no-ship', 'Disable the shipper role')
  .option('--ship-merge', 'Let the shipper actually merge green PRs (overrides factory.ship.merge)')
  .option('--base <branch>', 'Base branch for session PRs and merges (default: base_branch)')
  .option('--dry-run', 'Print what one tick would ingest, dispatch, and ship; change nothing')
  .option('--verbose', 'Stream live agent output into each worker log')
  .action(async (options) => {
    const { factoryRunCommand } = await import('./commands/factory.js');
    await factoryRunCommand(options);
  });

factoryCmd
  .command('status')
  .description('Show workers with log tails, question ages, pending ideas, and recent events')
  .option('--json', 'Emit the status snapshot as JSON')
  .option('--watch [seconds]', 'Refresh live status (default: 5 seconds; Ctrl-C to stop; incompatible with --json)')
  .action(async (options) => {
    const { factoryStatusCommand } = await import('./commands/factory.js');
    await factoryStatusCommand(options);
  });

factoryCmd
  .command('idea <text...>')
  .description('Add a rough idea to the factory inbox')
  // Free text: a word like "--json" inside the idea is text, not an option.
  .allowUnknownOption()
  .action(async (text: string[]) => {
    const { factoryIdeaCommand } = await import('./commands/factory.js');
    factoryIdeaCommand(text);
  });

factoryCmd
  .command('questions')
  .description('List questions the factory needs you to answer')
  .option('--all', 'Include applied and dismissed questions')
  .action(async (options) => {
    const { factoryQuestionsCommand } = await import('./commands/factory.js');
    factoryQuestionsCommand(options);
  });

factoryCmd
  .command('answer <id> <text...>')
  .description('Answer a factory question (applied on the next tick)')
  .allowUnknownOption()
  .action(async (id: string, text: string[]) => {
    const { factoryAnswerCommand } = await import('./commands/factory.js');
    factoryAnswerCommand(id, text);
  });

factoryCmd
  .command('qa-worker', { hidden: true })
  .requiredOption('--context <path>', 'QA worker context file')
  .action(async (options) => {
    const { factoryQaWorkerCommand } = await import('./commands/factory.js');
    factoryQaWorkerCommand(options);
  });

factoryCmd
  .command('pm-worker', { hidden: true })
  .requiredOption('--context <path>', 'PM worker context JSON written by the supervisor')
  .action(async (options) => {
    const { factoryPmWorkerCommand } = await import('./commands/factory.js');
    await factoryPmWorkerCommand(options);
  });

program
  .command('history [session]')
  .description('View session and queue history')
  .option('--qa', 'Show QA checklist for session')
  .option('--clean', 'Remove old session data')
  .option('--telemetry', 'Show per-stage telemetry for a session')
  .action(historyCommand);

// Report subcommands — routing A/B analysis, cost-per-issue rollups.
const reportCmd = program
  .command('report')
  .description('Generate cross-session reports (routing, cost, telemetry)');

reportCmd
  .command('routing')
  .description('Aggregate per-stage telemetry and cost-per-issue across sessions')
  .option('--profile <name>', 'Filter to entries with this routing profile')
  .option('--since <duration>', 'Limit window (e.g. 30d, 12h, 45m)')
  .option('--json', 'Emit machine-readable JSON instead of a table')
  .action(async (options) => {
    const { reportRoutingCommand } = await import('./commands/report.js');
    reportRoutingCommand(options);
  });

program
  .command('scan')
  .description('Generate/refresh project context')
  .action(scanCommand);

program
  .command('vision')
  .description('(deprecated) Interactive project vision setup — use "plan" instead')
  .action(visionCommand);

program
  .command('auth')
  .description('Save authenticated browser state')
  .action(authCommand);

program
  .command('sync')
  .description('Sync .alpha-loop/templates/ to all configured harnesses')
  .option('--check', 'Check for drift without syncing (exits non-zero if drift found)')
  .option('--prune', 'Remove target-only harness files that are not present in templates')
  .action(syncCommand);

program
  .command('plan')
  .description('Generate a full project scope (milestones + issues) from seed inputs using AI')
  .option('--seed <file>', 'Read seed description from a file instead of prompting')
  .option('--no-vision', 'Skip vision generation even if no vision exists')
  .option('--dry-run', 'Display and save the plan without creating any GitHub resources')
  .option('-y, --yes', 'Skip interactive prompts, accept all AI recommendations')
  .option('--resume', 'Resume from a previously saved plan draft (.alpha-loop/plan.json)')
  .action(async (options) => {
    const { planCommand } = await import('./commands/plan.js');
    await planCommand(options);
  });

program
  .command('add')
  .description('Create a new issue from a free-form description using AI')
  .option('--seed <file>', 'Read description from a file instead of prompting')
  .option('--milestone <name>', 'Override milestone assignment')
  .option('--dry-run', 'Preview the issue without creating it')
  .option('-y, --yes', 'Skip interactive prompts, create directly')
  .action(async (options) => {
    const { addCommand } = await import('./commands/add.js');
    await addCommand(options);
  });

program
  .command('triage')
  .description('Analyze open issues, clean up backlog noise, and propose/apply epic groups')
  .option('--dry-run', 'Display findings and save an exact replay plan without making changes')
  .option('--apply <file>', 'Apply a saved triage plan without running AI analysis again')
  .option('-y, --yes', 'Apply selected entries without prompts; use --apply to replay a reviewed plan')
  .action(async (options) => {
    const { triageCommand } = await import('./commands/triage.js');
    await triageCommand(options);
  });

program
  .command('roadmap')
  .description('Schedule parent epics and standalone issues into milestones using AI analysis')
  .option('--queue', 'Recommend the next ordered epic run queue without making changes')
  .option('--milestone <name>', 'Limit queue recommendations to epics in a milestone')
  .option('--dry-run', 'Display proposed epic/standalone milestone assignments without making changes')
  .option('-y, --yes', 'Skip interactive prompts, accept all AI recommendations')
  .action(async (options) => {
    const { roadmapCommand } = await import('./commands/roadmap.js');
    await roadmapCommand(options);
  });

program
  .command('resume')
  .description('Resume stranded work — push branches, run review, open WIP PRs')
  .option('--issue <num>', 'Only resume a specific issue number')
  .option('--session <name>', 'Resume from a specific session directory')
  .action(async (options) => {
    const { resumeCommand } = await import('./commands/resume.js');
    await resumeCommand(options);
  });

const feedbackCmd = program
  .command('feedback')
  .description('Ingest external human feedback from adapters');

feedbackCmd
  .command('ingest')
  .description('Ingest structured feedback from stdin or --body-file')
  .option('--body-file <path>', 'Read feedback JSON or plain body text from a file')
  .option('--json', 'Emit machine-readable JSON')
  .option('--request-resume', 'Record a resume request without running alpha-loop resume')
  .option('--repo <owner/repo>', 'GitHub repository; defaults to config repo')
  .option('--issue <num>', 'Associated GitHub issue number')
  .option('--pr <num>', 'Associated GitHub PR number')
  .option('--session <id>', 'Associated Alpha Loop session id or name')
  .option('--source <name>', 'External feedback source, such as slack or teams')
  .option('--external-event-id <id>', 'Stable external event id for idempotency')
  .option('--external-thread-id <id>', 'External thread/conversation id')
  .option('--external-message-id <id>', 'External message id')
  .option('--author <name>', 'External feedback author')
  .option('--body <text>', 'Feedback body text')
  .option('--attachment <value>', 'Attachment URL or label (repeatable)', (value, previous: string[] = []) => [...previous, value])
  .option('--timestamp <iso>', 'External event timestamp')
  .option('--classification <type>', 'Classification override: clarification, change_request, approval, rejection, new_scope, unknown')
  .action(async (options) => {
    const { feedbackIngestCommand } = await import('./commands/feedback.js');
    await feedbackIngestCommand(options);
  });

program
  .command('learn')
  .description('Backfill learnings from existing session traces')
  .option('--session <name>', 'Only process a specific session (supports partial match)')
  .option('--dry-run', 'Show what would be extracted without running agents')
  .action(async (options) => {
    const { learnCommand } = await import('./commands/learn.js');
    await learnCommand(options);
  });

program
  .command('review')
  .description('Analyze accumulated learnings and propose self-improvements to agents, skills, and config')
  .option('--apply', 'Apply proposed changes and open a draft PR')
  .option('--session <name>', 'Only analyze learnings from a specific session')
  .action(async (options) => {
    const { reviewCommand } = await import('./commands/review.js');
    await reviewCommand(options);
  });

// Eval subcommands
const evalCmd = program
  .command('eval')
  .description('Run eval suite, capture failures, list cases, view scores');

evalCmd
  .command('run', { isDefault: true })
  .description('Run the eval suite and compute composite score')
  .option('--tags <tags>', 'Filter by tags (comma-separated)')
  .option('--suite <suite>', 'Run only a suite: step (fast) or e2e (slow)')
  .option('--case <id>', 'Run a single eval case by ID prefix')
  .option('--type <type>', 'Filter by type: full or step')
  .option('--step <step>', 'Filter by pipeline step (plan, implement, test, test-fix, review, verify, learn, skill)')
  .option('--verbose', 'Show detailed output')
  .option('--profile <name>', 'Apply a routing profile (name or path) before running')
  .option('--matrix', 'Run every case under each profile and emit an A/B comparison report (dry-run by default)')
  .option('--profiles <list>', 'Comma-separated profile names/paths for --matrix (default: all-frontier,hybrid-v1,all-local)')
  .option('--baseline <name>', 'Baseline profile for delta computation (default: all-frontier)')
  .option('--out <dir>', 'Output directory for matrix reports (default: eval/reports)')
  .option('--execute', 'Actually run pipelines for --matrix (otherwise validates structure only; see CASE_FORMAT.md for why this is gated)')
  .action(async (options) => {
    const { evalRunCommand } = await import('./commands/eval.js');
    await evalRunCommand(options);
  });

evalCmd
  .command('capture [issue]')
  .description('Capture failures as eval cases (interactive)')
  .option('--quality', 'Capture quality failures from successful sessions (false positives)')
  .option('--session <name>', 'Filter to a specific session')
  .action(async (issue, options) => {
    const { evalCaptureCommand } = await import('./commands/eval.js');
    await evalCaptureCommand({ issue, quality: options.quality, session: options.session });
  });

evalCmd
  .command('list')
  .description('Show eval cases and recent scores')
  .action(async () => {
    const { evalListCommand } = await import('./commands/eval.js');
    evalListCommand();
  });

evalCmd
  .command('scores')
  .description('Show score history over time')
  .action(async () => {
    const { evalScoresCommand } = await import('./commands/eval.js');
    evalScoresCommand();
  });

evalCmd
  .command('search')
  .description('Greedy coordinate descent search over model/agent configurations')
  .option('--models <models>', 'Models to test (comma-separated)')
  .option('--agents <agents>', 'Agents to test (comma-separated)')
  .option('--max-runs <n>', 'Maximum number of eval runs')
  .option('--budget <n>', 'Maximum number of eval runs (alias for --max-runs)')
  .option('--step <step>', 'Only search over this pipeline step')
  .option('--min-score <score>', 'Minimum acceptable score threshold')
  .option('--optimize <target>', 'Optimize for: cost or efficiency (default: efficiency)')
  .action(async (options) => {
    const { evalSearchCommand } = await import('./commands/eval.js');
    await evalSearchCommand(options);
  });

evalCmd
  .command('pareto')
  .description('Show score/cost Pareto frontier')
  .action(async () => {
    const { evalParetoCommand } = await import('./commands/eval.js');
    evalParetoCommand();
  });

evalCmd
  .command('compare <run1> <run2>')
  .description('Compare two eval runs showing per-case changes')
  .action(async (run1: string, run2: string) => {
    const { evalCompareCommand } = await import('./commands/eval.js');
    evalCompareCommand(run1, run2);
  });

evalCmd
  .command('estimate')
  .description('Estimate cost of running the eval suite with current or specified config')
  .option('--config <path>', 'Path to a YAML config file to estimate')
  .action(async (options) => {
    const { evalEstimateCommand } = await import('./commands/eval.js');
    evalEstimateCommand(options);
  });

evalCmd
  .command('compare-configs <configA> <configB>')
  .description('Compare two YAML config files side-by-side')
  .action(async (configA: string, configB: string) => {
    const { evalCompareConfigsCommand } = await import('./commands/eval.js');
    evalCompareConfigsCommand(configA, configB);
  });

evalCmd
  .command('import-swebench')
  .description('Import eval cases from SWE-bench dataset')
  .option('--dataset <path>', 'Path to a downloaded JSONL file (skips auto-download)')
  .option('--dataset-id <id>', 'HuggingFace dataset ID (default: princeton-nlp/SWE-bench_Lite)')
  .option('--count <n>', 'Maximum number of cases to import')
  .option('--repo <owner/repo>', 'Filter by repository (e.g. django/django)')
  .option('--ids <csv>', 'Import specific instance IDs (comma-separated)')
  .option('--step <step>', 'Pipeline step to target (default: implement)')
  .action(async (options) => {
    const { evalImportSwebenchCommand } = await import('./commands/eval.js');
    await evalImportSwebenchCommand(options);
  });

evalCmd
  .command('export <case>')
  .description('Export an eval case for contributing back to alpha-loop')
  .option('--no-anonymize', 'Skip anonymization of project-specific details')
  .option('--output <dir>', 'Output directory (default: .alpha-loop-contrib/)')
  .option('--pr', 'Show instructions for submitting a PR')
  .action(async (caseId: string, options: { anonymize?: boolean; output?: string; pr?: boolean }) => {
    const { evalExportCommand } = await import('./commands/eval.js');
    evalExportCommand(caseId, options);
  });

evalCmd
  .command('convert')
  .description('Convert between AlphaLoop eval format and skill-creator format')
  .option('--direction <dir>', 'Conversion direction: to-skill or from-skill (default: to-skill)')
  .option('--input <path>', 'Input file path (for from-skill)')
  .option('--output <path>', 'Output file path')
  .action(async (options) => {
    const { evalConvertCommand } = await import('./commands/eval.js');
    evalConvertCommand(options);
  });

// Evolve subcommands — `run` (default, Meta-Harness optimization) and
// `routing` (promotion/demotion automation, issue #163).
const evolveCmd = program
  .command('evolve')
  .description('Automated optimization (prompts, skills, config, routing)');

evolveCmd
  .command('run', { isDefault: true })
  .description('Meta-Harness-style automated optimization loop')
  .option('--max-iterations <n>', 'Maximum optimization iterations (default: 5)')
  .option('--continuous', 'Run until manually stopped (SIGINT)')
  .option('--surface <level>', 'Optimization surface: prompts, skills, config, all (default: prompts)')
  .option('--resume', 'Resume from a previous evolve session')
  .option('--dry-run', 'Preview without making changes')
  .option('--verbose', 'Show detailed agent output')
  .action(async (options) => {
    const { evolveCommand } = await import('./commands/evolve.js');
    await evolveCommand(options);
  });

evolveCmd
  .command('routing')
  .description('Propose routing promotions/demotions as draft PRs based on eval metrics')
  .option('--demote <stage>', 'Manually demote a stage to routing.fallback.escalate_to')
  .option('--dry-run', 'Preview without writing config or opening a PR')
  .action(async (options) => {
    const { evolveRoutingCommand } = await import('./commands/evolve-routing.js');
    await evolveRoutingCommand(options);
  });

program.parse(normalizeScriptArgv(process.argv));
