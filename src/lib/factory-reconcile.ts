/** Recovery policy only: all process, filesystem, git and GitHub I/O is injected. */
import type { NewQuestion } from './factory-questions.js';

export type LeaseSnapshot = { issue: number; alive: boolean };

export function findStrandedIssues(input: {
  inProgress: readonly number[];
  leases: readonly LeaseSnapshot[];
  /** null means ownership could not be established; defer recovery. */
  sessionLockAlive: (issue: number) => boolean | null;
}): number[] {
  const live = new Set(input.leases.filter((lease) => lease.alive).map((lease) => lease.issue));
  return [...new Set(input.inProgress)]
    .filter((issue) => !live.has(issue) && input.sessionLockAlive(issue) === false)
    .sort((a, b) => a - b);
}

export type CommitInspection =
  | { status: 'safe' }
  | { status: 'unknown'; reason: string }
  | { status: 'has-commits'; worktrees: Array<{ branch: string; path: string }> };

export type ReconcileActions = {
  eligible(issue: number): boolean;
  /** Reclaim a stale lease atomically, or return null if another owner wins. */
  claim(issue: number): { owned(): boolean; release(): void } | null;
  sessionLockAlive(issue: number): boolean | null;
  inspectCommits(issue: number): CommitInspection;
  /** Must deduplicate by marker, including after a failed label update. */
  comment(issue: number, body: string, marker: string): boolean;
  /** Replace in-progress, preserving unrelated labels; return false on failure. */
  relabel(issue: number, target: 'ready' | 'needs-human-input'): boolean;
  ask(question: NewQuestion): boolean;
};

export type ReconcileResult = {
  recovered: number[];
  questioned: number[];
  skipped: Array<{ issue: number; reason: string; retry?: boolean }>;
  failed: Array<{ issue: number; error: string }>;
};

/** Apply sequentially, holding an issue claim across inspection and mutations. */
export function applyReconcile(issues: readonly number[], actions: ReconcileActions): ReconcileResult {
  const result: ReconcileResult = { recovered: [], questioned: [], skipped: [], failed: [] };
  for (const issue of new Set(issues)) {
    let claim: ReturnType<ReconcileActions['claim']> = null;
    const skip = (reason: string, retry = false): void => { result.skipped.push({ issue, reason, ...(retry ? { retry } : {}) }); };
    try {
      if (!actions.eligible(issue)) { skip('no longer eligible'); continue; }
      claim = actions.claim(issue);
      if (!claim) { skip('lease held by another owner'); continue; }
      const stillSafe = (): boolean => {
        if (!claim!.owned()) return false;
        const alive = actions.sessionLockAlive(issue);
        if (alive === null) throw new Error('cannot inspect session lock');
        return !alive && actions.eligible(issue);
      };
      if (!stillSafe()) { skip('ownership or eligibility changed'); continue; }
      const commits = actions.inspectCommits(issue);
      if (commits.status === 'unknown') { skip(commits.reason, true); continue; }
      if (!stillSafe()) { skip('ownership or eligibility changed'); continue; }
      if (commits.status === 'has-commits') {
        if (!actions.ask({
          role: 'developer', issue, key: `reconcile:${issue}:has-commits`,
          question: `Issue #${issue} has unpushed commits from an interrupted session. How should this work be recovered?`,
          context: [
            ...commits.worktrees.map((worktree) => `Branch: ${worktree.branch}\nWorktree: ${worktree.path}`),
            'Inspect and push or resume the preserved work before answering. Explain how to continue; answering requeues the issue.',
          ].join('\n\n'),
        })) throw new Error('could not write recovery question');
      } else {
        const marker = `factory:reconcile=${issue}`;
        if (!actions.comment(issue,
          `Factory recovered this issue after a crashed or interrupted worker left it in-progress with no live lease or session lock. Requeuing for another worker.\n\n<!-- ${marker} -->`,
          marker,
        )) throw new Error('could not post recovery comment');
      }
      // The comment/question may take time: check again before changing labels.
      if (!stillSafe()) { skip('ownership or eligibility changed'); continue; }
      const target = commits.status === 'has-commits' ? 'needs-human-input' : 'ready';
      if (!actions.relabel(issue, target)) throw new Error('could not update recovery labels');
      result[commits.status === 'has-commits' ? 'questioned' : 'recovered'].push(issue);
    } catch (err) {
      result.failed.push({ issue, error: err instanceof Error ? err.message : String(err) });
    } finally {
      try { claim?.release(); } catch (err) {
        result.failed.push({ issue, error: `could not release recovery claim: ${String(err)}` });
      }
    }
  }
  return result;
}
