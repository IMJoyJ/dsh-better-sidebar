/**
 * Unit tests for the `agentTeam` projection adapter: reading the Lead
 * Session's board off the client snapshot, and overlaying runtime activity
 * onto the durable roster across both DSH 0.1.7 (`{ members, tasks }`) and
 * DSH 0.2.2+ (`{ enabled, tasks }` + continuable subagents in `subagentCatalog`).
 */
import { describe, expect, it } from 'vitest'
import { teamMembersOf, teamProjectionOf } from '../src/client/team-projection.ts'
import type { SubagentCatalogView } from '../src/client/subagent-catalog.ts'
import type {
  SidebarChildLiveView,
  SidebarSessionList,
  SidebarSessionSummary,
  SidebarTeamMemberProjection,
  SidebarTeamProjection,
} from '../src/context-types.ts'

/** One durable roster row. */
function member(over: Partial<SidebarTeamMemberProjection> = {}): SidebarTeamMemberProjection {
  return { id: 'w', name: 'writer', role: 'teammate', phase: 'active', ...over }
}

/** One Lead Session projection (0.1.7 shape with `members`). */
function team(over: Partial<SidebarTeamProjection> = {}): SidebarTeamProjection {
  return { members: [member()], tasks: [], ...over }
}

/** The snapshot's projection map with one session's team installed. */
function projections(
  rootId: string,
  teamValue: SidebarTeamProjection,
): SidebarSessionList['projectionsBySession'] {
  return { [rootId]: { values: { agentTeam: teamValue }, state: 'ready', error: null } }
}

/** A summary row. */
function summary(id: string, over: Partial<SidebarSessionSummary> = {}): SidebarSessionSummary {
  return { id, displayTitle: id, ...over }
}

describe('teamProjectionOf', () => {
  it('reads the root session own projection', () => {
    const value = team()
    expect(teamProjectionOf(projections('root', value), 'root')).toBe(value)
  })

  it('answers undefined without a root, without a snapshot, or without a team', () => {
    expect(teamProjectionOf(projections('root', team()), undefined)).toBeUndefined()
    expect(teamProjectionOf(undefined, 'root')).toBeUndefined()
    // A session the projection store knows, but which leads no team (the
    // deployment without the experimental layer, or a plain subagent tree).
    const other: SidebarSessionList['projectionsBySession'] = {
      root: { values: {}, state: 'ready', error: null },
    }
    expect(teamProjectionOf(other, 'root')).toBeUndefined()
    expect(teamProjectionOf(projections('root', team()), 'someone-else')).toBeUndefined()
  })

  it('answers undefined when DSH 0.2.2+ initializes agentTeam with enabled: false on a non-team session', () => {
    const disabled: SidebarTeamProjection = { enabled: false, tasks: [] }
    expect(teamProjectionOf(projections('root', disabled), 'root')).toBeUndefined()
  })

  it('returns the projection when DSH 0.2.2+ enables Team mode (without a members array)', () => {
    const enabled: SidebarTeamProjection = { enabled: true, tasks: [] }
    expect(teamProjectionOf(projections('root', enabled), 'root')).toBe(enabled)
  })
})

describe('teamMembersOf', () => {
  const noLive: Record<string, SidebarChildLiveView | undefined> = {}

  it('answers an empty roster without a team', () => {
    expect(teamMembersOf(undefined, noLive, {})).toEqual([])
  })

  it('carries the durable phase and the member identity through', () => {
    const rows = teamMembersOf(
      team({ members: [member({ id: 'lead', name: 'lead', role: 'lead' }), member({ id: 'w' })] }),
      noLive,
      {},
    )
    expect(rows).toEqual([
      { id: 'lead', name: 'lead', role: 'lead', phase: 'active', status: 'idle', diagnostics: [] },
      { id: 'w', name: 'writer', role: 'teammate', phase: 'active', status: 'idle', diagnostics: [] },
    ])
  })

  it('reads an active member activity from the live channel', () => {
    const live: Record<string, SidebarChildLiveView | undefined> = { w: { running: true } }
    expect(teamMembersOf(team(), live, {})[0]?.status).toBe('running')
  })

  it('falls back to the session list running flag (the Lead is no live child)', () => {
    const byId = { lead: summary('lead', { running: true }) }
    const rows = teamMembersOf(
      team({ members: [member({ id: 'lead', name: 'lead', role: 'lead' })] }),
      noLive,
      byId,
    )
    expect(rows[0]?.status).toBe('running')
  })

  it('never claims a running turn while the durable phase disagrees', () => {
    const live: Record<string, SidebarChildLiveView | undefined> = { w: { running: true } }
    const provisioning = teamMembersOf(team({ members: [member({ phase: 'provisioning' })] }), live, {})
    expect(provisioning[0]?.status).toBe('provisioning')
    const failed = teamMembersOf(team({ members: [member({ phase: 'failed' })] }), live, {})
    expect(failed[0]?.status).toBe('failed')
  })

  it('ignores the live channel residency when the summary says the agent is not running (issue #800)', () => {
    // The live flag is the catalog's SESSION RESIDENCY: a retained session
    // whose agent died in a crash-restart reads `running` there while the
    // authoritative summary stays false. The summary wins.
    const live: Record<string, SidebarChildLiveView | undefined> = { w: { running: true } }
    const byId = { w: summary('w', { running: false }) }
    expect(teamMembersOf(team(), live, byId)[0]?.status).toBe('idle')
  })

  it('takes the Summary running bit even when the live channel says otherwise', () => {
    const live: Record<string, SidebarChildLiveView | undefined> = { w: { running: false } }
    const byId = { w: summary('w', { running: true }) }
    expect(teamMembersOf(team(), live, byId)[0]?.status).toBe('running')
  })

  it('exposes the durable member error as the diagnostics list', () => {
    const rows = teamMembersOf(
      team({ members: [member({ phase: 'failed', error: 'spawn rejected' })] }),
      noLive,
      {},
    )
    expect(rows[0]?.diagnostics).toEqual(['spawn rejected'])
  })

  it('treats a member the live channel has not mentioned as idle', () => {
    const live: Record<string, SidebarChildLiveView | undefined> = { other: { running: true } }
    expect(teamMembersOf(team(), live, {})[0]?.status).toBe('idle')
  })

  it('derives the Lead and continuable teammates from subagentCatalog when DSH 0.2.2+ omits team.members', () => {
    const team022: SidebarTeamProjection = { enabled: true, tasks: [] }
    const catalogs: Record<string, SubagentCatalogView | undefined> = {
      root: {
        state: 'ready',
        error: null,
        entries: [
          { id: 'c1', createdAt: 1, mode: 'continuable', label: 'Writer task', name: 'writer' },
          { id: 'c2', createdAt: 2, mode: 'one-shot', label: 'One-shot worker' },
          { id: 'side', createdAt: 3, mode: 'continuable', label: 'Side: question', name: 'agent-2' },
        ],
      },
      c1: {
        state: 'ready',
        error: null,
        entries: [
          { id: 'c1-sub', createdAt: 4, mode: 'continuable', label: 'Nested reviewer', name: 'reviewer' },
        ],
      },
    }
    const byId = {
      root: summary('root', { running: false }),
      c1: summary('c1', { running: true }),
      'c1-sub': summary('c1-sub', { running: false }),
    }
    const rows = teamMembersOf(team022, noLive, byId, catalogs, 'root')
    expect(rows).toEqual([
      { id: 'root', name: 'lead', role: 'lead', phase: 'active', status: 'idle', diagnostics: [] },
      { id: 'c1', name: 'writer', role: 'teammate', phase: 'active', status: 'running', diagnostics: [] },
      { id: 'c1-sub', name: 'writer/reviewer', role: 'teammate', phase: 'active', status: 'idle', diagnostics: [] },
    ])
  })

  it('does not throw when team.members is absent and catalogs are not supplied', () => {
    const team022: SidebarTeamProjection = { enabled: true, tasks: [] }
    expect(teamMembersOf(team022, noLive, {})).toEqual([])
  })
})
