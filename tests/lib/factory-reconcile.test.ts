import { applyReconcile, findStrandedIssues, type ReconcileActions } from '../../src/lib/factory-reconcile.js';

describe('findStrandedIssues', () => {
  it('selects stale and missing leases, excluding live leases and every live or uncertain session', () => {
    expect(findStrandedIssues({
      inProgress: [5, 2, 1, 3, 4, 2],
      leases: [{ issue: 1, alive: true }, { issue: 2, alive: false }],
      sessionLockAlive: (n) => n === 4 ? null : n === 3,
    })).toEqual([2, 5]);
  });

  it('never lets a stale duplicate override a live lease', () => {
    expect(findStrandedIssues({
      inProgress: [1], leases: [{ issue: 1, alive: true }, { issue: 1, alive: false }],
      sessionLockAlive: () => false,
    })).toEqual([]);
  });
});

function actions() {
  const release = jest.fn();
  const owned = jest.fn(() => true);
  const deps = {
    eligible: jest.fn(() => true),
    claim: jest.fn(() => ({ owned, release })),
    sessionLockAlive: jest.fn((): boolean | null => false),
    inspectCommits: jest.fn<ReturnType<ReconcileActions['inspectCommits']>, [number]>(() => ({ status: 'safe' })),
    comment: jest.fn(() => true),
    relabel: jest.fn(() => true),
    ask: jest.fn(() => true),
  };
  return { deps, release, owned };
}

describe('applyReconcile', () => {
  it('comments and requeues stranded issues under a temporary claim', () => {
    const { deps, release } = actions();
    expect(applyReconcile([2, 2], deps)).toEqual({ recovered: [2], questioned: [], skipped: [], failed: [] });
    expect(deps.comment).toHaveBeenCalledWith(2, expect.stringContaining('crashed'), 'factory:reconcile=2');
    expect(deps.relabel).toHaveBeenCalledWith(2, 'ready');
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('preserves unpushed commits and asks the human with recovery details', () => {
    const { deps, release } = actions();
    deps.inspectCommits.mockReturnValue({ status: 'has-commits', worktrees: [{ branch: 'session/issue-2-x', path: '/repo/.worktrees/session-issue-2-x' }] });
    expect(applyReconcile([2], deps).questioned).toEqual([2]);
    expect(deps.ask).toHaveBeenCalledWith(expect.objectContaining({
      key: 'reconcile:2:has-commits', issue: 2,
      context: expect.stringContaining('/repo/.worktrees/session-issue-2-x'),
    }));
    expect(deps.relabel).toHaveBeenCalledWith(2, 'needs-human-input');
    expect(deps.comment).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalled();
  });

  it.each(['ineligible', 'live-session', 'unknown-commits', 'lost-claim'])(
    'defers %s after selection', (reason) => {
      const { deps, owned, release } = actions();
      if (reason === 'ineligible') deps.eligible.mockReturnValue(false);
      if (reason === 'live-session') deps.sessionLockAlive.mockReturnValue(true);
      if (reason === 'unknown-commits') deps.inspectCommits.mockReturnValue({ status: 'unknown', reason: 'git failed' });
      if (reason === 'lost-claim') owned.mockReturnValue(false);
      const result = applyReconcile([2], deps);
      expect(result.skipped).toHaveLength(1);
      if (reason === 'unknown-commits') expect(result.skipped[0].retry).toBe(true);
      expect(deps.relabel).not.toHaveBeenCalled();
      expect(deps.comment).not.toHaveBeenCalled();
      expect(release).toHaveBeenCalledTimes(reason === 'ineligible' ? 0 : 1);
    },
  );

  it('reports unreadable session ownership after claiming so recovery can retry', () => {
    const { deps, release } = actions();
    deps.sessionLockAlive.mockReturnValue(null);
    expect(applyReconcile([2], deps).failed).toEqual([{ issue: 2, error: 'cannot inspect session lock' }]);
    expect(deps.relabel).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalled();
  });

  it('does not recover when a new owner wins the claim', () => {
    const { deps } = actions();
    const result = applyReconcile([2], { ...deps, claim: () => null });
    expect(result.skipped).toHaveLength(1);
    expect(deps.inspectCommits).not.toHaveBeenCalled();
  });

  it('isolates failures and releases claims so later issues can recover', () => {
    const { deps, release } = actions();
    deps.comment.mockReturnValueOnce(false);
    const result = applyReconcile([2, 3], deps);
    expect(result.failed).toEqual([{ issue: 2, error: expect.stringContaining('comment') }]);
    expect(result.recovered).toEqual([3]);
    expect(release).toHaveBeenCalledTimes(2);
    expect(deps.relabel).toHaveBeenCalledTimes(1);
  });

  it('reports a failed relabel without claiming recovery succeeded', () => {
    const { deps, release } = actions();
    deps.relabel.mockReturnValue(false);
    expect(applyReconcile([2], deps)).toEqual({ recovered: [], questioned: [], skipped: [], failed: [{ issue: 2, error: expect.stringContaining('labels') }] });
    expect(release).toHaveBeenCalled();
  });

  it('leaves labels alone if the recovery question cannot be saved', () => {
    const { deps, release } = actions();
    deps.inspectCommits.mockReturnValue({ status: 'has-commits', worktrees: [{ branch: 'session/issue-2-x', path: '/work/2' }] });
    deps.ask.mockReturnValue(false);
    expect(applyReconcile([2], deps).failed).toEqual([{ issue: 2, error: expect.stringContaining('question') }]);
    expect(deps.relabel).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalled();
  });

  it('rechecks ownership after commit inspection and before labels', () => {
    const { deps } = actions();
    deps.comment.mockImplementation(() => { deps.sessionLockAlive.mockReturnValue(true); return true; });
    expect(applyReconcile([2], deps).skipped).toHaveLength(1);
    expect(deps.relabel).not.toHaveBeenCalled();
  });
});
