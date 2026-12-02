/**
 * Roadmap command — analyze open GitHub issues and organize them into
 * milestones using an AI agent, then create milestones and assign issues.
 */

import { writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { checkbox, confirm } from '@inquirer/prompts';
import { loadConfig, assertSafeShellArg } from '../lib/config.js';
import { buildOneShotCommand } from '../lib/agent.js';
import { buildRoadmapPrompt } from '../lib/prompts.js';
import { exec } from '../lib/shell.js';
import { log } from '../lib/logger.js';
import {
  extractJsonFromResponse,
  formatEpicQueuePlan,
  formatRoadmapTable,
  normalizeRoadmapPlan,
  planEpicQueue,
  buildPlanningContext,
  type RoadmapPlan,
} from '../lib/planning.js';
import {
  listOpenIssues,
  listRoadmapEpics,
  listMilestones,
  createMilestone,
  setIssueMilestone,
  addIssueToProject,
} from '../lib/github.js';

export type RoadmapOptions = {
  dryRun?: boolean;
  yes?: boolean;
  queue?: boolean;
  milestone?: string;
};

/** Truncate issue bodies to stay within agent context limits. */
const MAX_BODY_CHARS = 500;

export async function roadmapCommand(options: RoadmapOptions): Promise<void> {
  const configOverrides: NonNullable<Parameters<typeof loadConfig>[0]> = {};
  if (options.queue) {
    configOverrides.dryRun = true;
    if (options.milestone) configOverrides.milestone = options.milestone;
  } else if (options.dryRun !== undefined) {
    configOverrides.dryRun = options.dryRun;
  }
  const config = loadConfig(configOverrides);

  // ── Fetch open issues ──────────────────────────────────────────────────────
  log.step('Fetching open issues...');
  const issues = options.queue ? listOpenIssues(config.repo, 1000) : listOpenIssues(config.repo);

  if (issues.length === 0 && !options.queue) {
    log.info('No open issues found. Nothing to organize.');
    return;
  }

  log.info(`Found ${issues.length} open issue(s)`);

  log.step('Fetching open epics...');
  const epics = listRoadmapEpics(config.repo, issues);
  log.info(`Found ${epics.length} open epic(s)`);

  // ── Fetch existing milestones ─────────────────────────────────────────────
  log.step('Fetching existing milestones...');
  const existingMilestones = listMilestones(config.repo);
  log.info(`Found ${existingMilestones.length} existing milestone(s)`);

  if (options.queue) {
    const plan = planEpicQueue(epics, {
      labelReady: config.labelReady,
      milestone: options.milestone ?? null,
      openIssues: issues,
      milestones: existingMilestones,
    });
    console.log('');
    console.log(formatEpicQueuePlan(plan));
    console.log('');
    log.dry('Queue planning only — no changes will be made.');
    return;
  }

  const epicIssueNums = new Set(epics.map((epic) => epic.issueNum));
  const epicChildIssueNums = new Set(epics.flatMap((epic) => epic.children.map((child) => child.issueNum)));
  const standaloneIssues = issues.filter((issue) => (
    !epicIssueNums.has(issue.number) &&
    !epicChildIssueNums.has(issue.number)
  ));

  // Truncate standalone issue bodies
  const truncatedIssues = standaloneIssues.map((issue) => ({
    number: issue.number,
    title: issue.title,
    body: issue.body.length > MAX_BODY_CHARS
      ? issue.body.slice(0, MAX_BODY_CHARS) + '...'
      : issue.body,
    milestone: issue.milestone ?? null,
  }));

  // ── Build context ──────────────────────────────────────────────────────────
  const ctx = buildPlanningContext(config);

  // ── AI analysis ────────────────────────────────────────────────────────────
  log.step('Analyzing issues via AI agent...');
  const roadmapPrompt = buildRoadmapPrompt({
    issues: truncatedIssues,
    epics,
    milestones: existingMilestones.map((m) => ({
      title: m.title,
      description: m.description,
      dueOn: m.dueOn,
    })),
    projectContext: ctx.projectContext,
    visionContext: ctx.visionContext,
  });

  const safeModel = assertSafeShellArg(config.model, 'model');
  const agentCmd = buildOneShotCommand(config.agent, safeModel);
  const promptFile = join(tmpdir(), `alpha-loop-prompt-${randomUUID()}`);
  writeFileSync(promptFile, roadmapPrompt, 'utf-8');
  let result;
  try {
    result = exec(
      `${agentCmd} < "${promptFile}" 2>/dev/null`,
      { cwd: process.cwd(), timeout: 10 * 60 * 1000 },
    );
  } finally {
    try { unlinkSync(promptFile); } catch { /* cleanup best-effort */ }
  }

  if (result.exitCode !== 0 || !result.stdout.trim()) {
    log.error('Agent failed to analyze issues. Check agent configuration and try again.');
    if (result.stderr) log.error(result.stderr.slice(0, 500));
    return;
  }

  let parsed: RoadmapPlan;
  try {
    parsed = normalizeRoadmapPlan(extractJsonFromResponse<unknown>(result.stdout));
  } catch (err) {
    log.error(`Failed to parse roadmap JSON: ${(err as Error).message}`);
    log.error(`Agent response (first 500 chars): ${result.stdout.slice(0, 500)}`);
    return;
  }

  const assignments = [...parsed.epicAssignments, ...parsed.standaloneAssignments];
  if (!parsed.milestones || assignments.length === 0) {
    log.info('Agent returned no roadmap assignments.');
    return;
  }

  // ── Display roadmap ────────────────────────────────────────────────────────
  const existingTitles = existingMilestones.map((m) => m.title);
  console.log('');
  console.log(formatRoadmapTable(parsed.milestones, {
    epicAssignments: parsed.epicAssignments,
    standaloneAssignments: parsed.standaloneAssignments,
  }, existingTitles));
  console.log('');

  const newMilestones = parsed.milestones.filter((m) => !existingTitles.includes(m.title));
  log.info(`${newMilestones.length} new milestone(s), ${assignments.length} assignment(s)`);

  // ── Dry run exit ───────────────────────────────────────────────────────────
  if (options.dryRun) {
    log.dry('Dry run — no changes will be made.');
    return;
  }

  // ── Interactive review ─────────────────────────────────────────────────────
  let selectedNums: number[];

  if (options.yes) {
    selectedNums = assignments.filter((a) => a.selected).map((a) => a.issueNum);
    log.info(`--yes: applying all ${selectedNums.length} milestone assignment(s)`);
  } else {
    const choices = assignments.map((a) => {
      const current = a.currentMilestone || 'unassigned';
      const kind = parsed.epicAssignments.some((epicAssignment) => epicAssignment.issueNum === a.issueNum)
        ? 'Epic'
        : 'Issue';
      return {
        name: `${kind} #${a.issueNum} ${a.title} → ${a.milestone} [currently: ${current}]`,
        value: a.issueNum,
        checked: a.selected,
      };
    });

    selectedNums = await checkbox({
      message: 'Select assignments to apply:',
      choices,
    });

    if (selectedNums.length === 0) {
      log.info('No assignments selected.');
      return;
    }

    const proceed = await confirm({
      message: `Create ${newMilestones.length} milestone(s) and assign ${selectedNums.length} issue(s)?`,
    });

    if (!proceed) {
      log.info('Cancelled.');
      return;
    }
  }

  // ── Execute ────────────────────────────────────────────────────────────────
  const failures: string[] = [];

  // Create new milestones and build title → number map
  const milestoneNumMap = new Map<string, number>();

  // Seed map with existing milestones
  for (const m of existingMilestones) {
    milestoneNumMap.set(m.title, m.number);
  }

  // Create new milestones
  let milestonesCreated = 0;
  for (const ms of newMilestones) {
    try {
      const num = createMilestone(config.repo, ms.title, ms.description, ms.dueOn ?? undefined);
      if (num > 0) {
        milestoneNumMap.set(ms.title, num);
        milestonesCreated++;
        log.success(`Created milestone: ${ms.title}`);
      } else {
        failures.push(`Milestone "${ms.title}": creation returned 0`);
      }
    } catch (err) {
      failures.push(`Milestone "${ms.title}": ${(err as Error).message}`);
    }
  }

  // Assign issues to milestones
  let assigned = 0;
  for (const assignment of assignments) {
    if (!selectedNums.includes(assignment.issueNum)) continue;

    if (!milestoneNumMap.has(assignment.milestone)) {
      failures.push(`#${assignment.issueNum}: milestone "${assignment.milestone}" not found`);
      continue;
    }

    try {
      if (setIssueMilestone(config.repo, assignment.issueNum, assignment.milestone)) {
        assigned++;
      } else {
        failures.push(`#${assignment.issueNum}: failed to set milestone "${assignment.milestone}"`);
      }
    } catch (err) {
      failures.push(`#${assignment.issueNum}: ${(err as Error).message}`);
    }
  }

  // Add untracked issues to project board if configured
  if (config.project > 0) {
    for (const assignment of assignments) {
      if (!selectedNums.includes(assignment.issueNum)) continue;
      try {
        if (!addIssueToProject(config.repoOwner, config.project, config.repo, assignment.issueNum)) {
          failures.push(`#${assignment.issueNum}: failed to add issue to project board`);
        }
      } catch (err) {
        failures.push(`#${assignment.issueNum}: failed to add issue to project board: ${(err as Error).message}`);
      }
    }
  }

  // ── Summary ────────────────────────────────────────────────────────────────
  console.log('');
  const summary = `Created ${milestonesCreated} milestone(s), assigned ${assigned} issue(s)`;
  if (failures.length === 0) {
    log.success(summary);
  } else {
    log.warn(summary);
  }

  if (failures.length > 0) {
    console.log('');
    log.warn(`${failures.length} operation(s) failed:`);
    for (const f of failures) {
      console.log(`  - ${f}`);
    }
  }
}
