import type { ApiKey, DocumentCategory, DocumentItem, LegalTransition, Project, Ticket, Transition, User, Workflow } from './api';

export const STATUS_LABELS: Record<string, string> = {
  requirement: 'Requirement',
  decomposing: 'Decomposing',
  needs_clarification: 'Needs clarification',
  pending_dev: 'Pending dev',
  in_dev: 'In dev',
  pending_review: 'Pending review',
  in_review: 'In review',
  pending_test: 'Pending test',
  in_test: 'In test',
  needs_acceptance_clarification: 'Needs acceptance clarification',
  pending_deploy: 'Pending deploy',
  deploying: 'Deploying',
  delivered: 'Delivered',
  cancelled: 'Cancelled',
};

export const ALL_STATUSES = Object.keys(STATUS_LABELS);

// The four fixed groups cover only the 14 built-in states. The
// 'Other' catch-all (ticket 9a0c1efe) holds every non-terminal
// ticket whose status is in none of the fixed groups — the
// Prototype flow states and every custom workflow state — so no
// ticket is invisible on the ALL tab with group-by on. Done is a
// bucket, not a status list (ticket 9d47da27): any ticket in a
// terminal state of its own pinned workflow definition (published,
// feedback, done, delivered, cancelled, ...) groups as Done, judged
// by the server-attached is_terminal flag (isTerminalTicket below);
// the statuses listed on the done group are only the built-in
// flow's own terminals, the fallback for unannotated rows. Badges
// keep the actual state label. The catchAll flag is the marker; do
// not special-case on the key string.
export const STATUS_GROUPS: { key: string; label: string; statuses: string[]; catchAll?: boolean }[] = [
  { key: 'working', label: 'Working', statuses: ['decomposing', 'in_dev', 'in_review', 'in_test', 'deploying'] },
  { key: 'waiting', label: 'Waiting', statuses: ['requirement', 'pending_dev', 'pending_review', 'pending_test', 'pending_deploy'] },
  { key: 'needs_attention', label: 'Needs attention', statuses: ['needs_clarification', 'needs_acceptance_clarification'] },
  { key: 'done', label: 'Done', statuses: ['delivered', 'cancelled'] },
  { key: 'other', label: 'Other', statuses: [], catchAll: true },
];

export const SHORT_STATUS_LABELS: Record<string, string> = {
  requirement: 'Requirement',
  decomposing: 'Decomposing',
  needs_clarification: 'Needs info',
  pending_dev: 'Pending dev',
  in_dev: 'In dev',
  pending_review: 'Pending review',
  in_review: 'In review',
  pending_test: 'Pending test',
  in_test: 'In test',
  needs_acceptance_clarification: 'Acceptance?',
  pending_deploy: 'Pending deploy',
  deploying: 'Deploying',
  delivered: 'Delivered',
  cancelled: 'Cancelled',
};

export function shortStatusLabel(code: string): string {
  return SHORT_STATUS_LABELS[code] || STATUS_LABELS[code] || code;
}

// The one grouping rule every list surface shares (ticket
// 9d47da27): terminal (per the ticket's pinned definition, carried
// as is_terminal) is Done whatever the status is called; otherwise
// the fixed group listing the status; otherwise the Other catch-all.
// A status named like a built-in terminal but non-terminal in its
// own workflow is not Done.
export function statusGroupKeyFor<T extends { status: string; is_terminal?: boolean }>(ticket: T): string {
  if (isTerminalTicket(ticket)) return 'done';
  const group = STATUS_GROUPS.find(
    (g) => !g.catchAll && g.key !== 'done' && g.statuses.includes(ticket.status)
  );
  return group ? group.key : 'other';
}

export function filterTicketsByStatusGroup<T extends { status: string; is_terminal?: boolean }>(tickets: T[], groupKey: string): T[] {
  if (!groupKey || groupKey === 'all') return tickets;
  const group = STATUS_GROUPS.find((g) => g.key === groupKey);
  if (!group) return tickets;
  return tickets.filter((t) => statusGroupKeyFor(t) === group.key);
}

export function countTicketsByStatusGroup<T extends { status: string; is_terminal?: boolean }>(tickets: T[]): Record<string, number> {
  const counts: Record<string, number> = { all: tickets.length };
  for (const g of STATUS_GROUPS) counts[g.key] = 0;
  // Same classification as the filter and the grouping, so a chip's
  // count is exactly the rows it shows and the counts sum to all.
  for (const t of tickets) counts[statusGroupKeyFor(t)]++;
  return counts;
}

// Admin Overview redesign (ticket 1b17c264): the Needs attention card
// names the single most urgent problem, in this priority order —
// database down, tickets waiting on clarification, a rejected
// transition in the recent audit. Returns null when nothing needs
// attention.
export function overviewAttention(
  dbOk: boolean,
  byStatus: Record<string, number>,
  recentResults: string[]
): string | null {
  if (!dbOk) return 'Database unreachable — nothing below can be trusted until it is back.';
  const clarification = CLARIFICATION_STATUSES.reduce(
    (total, status) => total + (byStatus[status] || 0),
    0
  );
  if (clarification > 0) {
    return `${clarification} ticket${clarification > 1 ? 's' : ''} waiting on clarification — the PM queue needs a look.`;
  }
  const rejected = recentResults.filter((result) => result === 'rejected').length;
  if (rejected > 0) {
    return `${rejected} transition${rejected > 1 ? 's' : ''} rejected in the recent audit — check what was sent back.`;
  }
  return null;
}

// Admin Overview redesign (ticket 1b17c264): the status rows grouped
// for the proportional bars — Active is every non-terminal status in
// workflow order (clarification states included), Done is the terminal
// statuses. Zero-count rows are included here; the component hides
// them behind the "Show empty states" toggle. Custom workflow
// statuses present in byStatus are included too (ticket 9d47da27 —
// a published ticket must not vanish from the bars); which of them
// are terminal is the caller's to say via terminalStatuses, because
// a bare status count carries no workflow. Without it only the
// built-in terminals (plus the universal cancelled) count as Done.
export function overviewStatusGroups(
  byStatus: Record<string, number>,
  terminalStatuses?: Iterable<string>
): {
  key: string;
  label: string;
  rows: { status: string; count: number; clarification: boolean }[];
}[] {
  const terminals = new Set(terminalStatuses || TERMINAL_STATUSES);
  terminals.add('cancelled');
  const extra = Object.keys(byStatus).filter((status) => !ALL_STATUSES.includes(status));
  const rows = [...ALL_STATUSES, ...extra].map((status) => ({
    status,
    count: byStatus[status] || 0,
    clarification: CLARIFICATION_STATUSES.includes(status),
  }));
  return [
    { key: 'active', label: 'Active', rows: rows.filter((row) => !terminals.has(row.status)) },
    { key: 'done', label: 'Done', rows: rows.filter((row) => terminals.has(row.status)) },
  ];
}

// Admin Overview redesign (ticket 1b17c264): the Tickets list has no
// tab for every status (only 7 of the 14 states have tab keys), so a
// status row opens the list on the 'all' tab with this client-side
// status filter instead. A null filter returns every ticket.
export function filterTicketsByStatus<T extends { status: string }>(
  tickets: T[],
  status: string | null
): T[] {
  if (!status) return [...tickets];
  return tickets.filter((ticket) => ticket.status === status);
}

// Workspace filter (ticket 119cbdf3, S4): the TicketList Workspace
// selector, client-side over the tickets already loaded (the list
// endpoint already returns only Workspaces the caller belongs to,
// plus legacy rows). Null or 'all' means no filter — the default
// experience; 'legacy' keeps only legacy-unscoped tickets
// (workspace_id NULL); anything else is one Workspace id. Composes
// with the status filter, search, chips and grouping because
// TicketList applies it before all of them.
export function filterTicketsByWorkspace<T extends { workspace_id?: string | null }>(
  tickets: T[],
  workspaceId: string | null
): T[] {
  if (!workspaceId || workspaceId === 'all') return [...tickets];
  if (workspaceId === 'legacy') return tickets.filter((ticket) => !ticket.workspace_id);
  return tickets.filter((ticket) => ticket.workspace_id === workspaceId);
}

// Admin Users redesign (ticket ea0c9a68): the toolbar search + role +
// project filters, client-side over the users already loaded. The
// search matches username or display name; 'all' means no filter on
// that axis. Returns a copy.
export function filterAdminUsers<
  T extends { username: string; display_name: string; roles: string[]; project_id: string | null }
>(users: T[], query: string, role: string, project: string): T[] {
  const q = query.trim().toLowerCase();
  return users.filter((u) => {
    if (q && !(u.username + ' ' + (u.display_name || '')).toLowerCase().includes(q)) return false;
    if (role !== 'all' && !u.roles.includes(role)) return false;
    if (project !== 'all' && u.project_id !== project) return false;
    return true;
  });
}

export function groupTicketsByStatus<T extends { status: string; is_terminal?: boolean }>(
  tickets: T[]
): { group: { key: string; label: string; statuses: string[] }; rows: T[] }[] {
  // Same classification as the filter and the counts
  // (statusGroupKeyFor): terminal tickets group as Done under their
  // own state label, the catch-all holds the rest, no ticket drops.
  return STATUS_GROUPS.map((g) => ({
    group: g,
    rows: tickets.filter((t) => statusGroupKeyFor(t) === g.key),
  }));
}

// Group-by-project (ticket 76c05e65): one group per project, headed
// by the project name, in alphabetical order with 'Uncategorized'
// last. Tickets with no project go in the 'Uncategorized' group —
// do NOT resolve the label through projectName(null), which returns
// '—' (src/App.tsx). Every ticket lands in exactly one group by
// construction (each ticket has exactly one project_id, or null), so
// no ticket is dropped — the 9a0c1efe lesson. The return shape
// matches groupTicketsByStatus so the grouped render in TicketList
// can use the same code path; the statuses field is unused in the
// group header. Only groups with at least one row are returned —
// the projects are dynamic, there is no fixed list to return.
export function groupTicketsByProject<T extends { project_id: string | null }>(
  tickets: T[],
  projectName: (id: string) => string
): { group: { key: string; label: string; statuses: string[] }; rows: T[] }[] {
  const byProject = new Map<string, T[]>();
  for (const t of tickets) {
    const key = t.project_id ?? 'uncategorized';
    const rows = byProject.get(key);
    if (rows) rows.push(t);
    else byProject.set(key, [t]);
  }
  const groups = [...byProject.entries()].map(([key, rows]) => ({
    group: {
      key,
      label: key === 'uncategorized' ? 'Uncategorized' : projectName(key),
      statuses: [] as string[],
    },
    rows,
  }));
  groups.sort((a, b) => {
    if (a.group.key === 'uncategorized') return 1;
    if (b.group.key === 'uncategorized') return -1;
    return a.group.label.localeCompare(b.group.label);
  });
  return groups;
}

export const ROLE_LABELS: Record<string, string> = {
  pm: 'PM',
  leader: 'Leader',
  engineer: 'Engineer',
  reviewer: 'Reviewer',
  tester: 'Tester',
  deployer: 'Deployer',
  ui_ux: 'UI&UX',
  video_producer: 'Video Producer',
  story_editor: 'Story Editor',
  planner: 'Planner',
  worker: 'Worker',
  reporter: 'Reporter',
  guest: 'Guest',
  admin: 'Admin',
};

export const ALL_ROLES = ['pm', 'leader', 'engineer', 'reviewer', 'tester', 'deployer', 'ui_ux', 'video_producer', 'story_editor', 'planner', 'worker', 'reporter', 'guest', 'admin'];

// The twelve workflow roles a workflow may assign to a ticket state
// (design doc ch. 14). 'admin' and 'guest' are account roles, never
// workflow roles, so neither is listed here: admin manages accounts,
// guest reads with PM's visibility but takes no transition.
export const WORKFLOW_ROLES = ['pm', 'leader', 'engineer', 'reviewer', 'tester', 'deployer', 'ui_ux', 'video_producer', 'story_editor', 'planner', 'worker', 'reporter'];

// The chat room for a role agent: "<Project> <Role>", e.g. "Acme
// Support Engineer" (ticket 0f26169c). A display label only — Relay
// has no chat system, so this string never creates or joins anything.
// An unassigned agent has no project to name, so the label says so.
export function chatRoomFor(projectName: string | null | undefined, role: string): string {
  const label = ROLE_LABELS[role] || role;
  return projectName ? `${projectName} ${label}` : `${label} (unassigned)`;
}

// Queue tabs: every "waiting" state is its own queue; Done is every
// ticket in a terminal state of its own pinned workflow (ticket
// 9d47da27), never a hard-coded delivered,cancelled list. `status`
// is the ?status= filter value (or null for all); Done's value is
// the server's reserved __terminal__ token, resolved per ticket
// against its pinned definition (server/tickets.js), and the
// client-side tab filter reads the same is_terminal flag the list
// rows carry, so tab counts and rows agree.
// The claimable tab is different: it calls /api/queue, which returns only
// the tickets the current user's roles can pick up — waiting-for-pickup
// states plus any unowned ticket in a state the caller owns (ticket
// c1ff08e3).
//
// Not redundant (2026-11-11, ticket 6cac9d1f): a status tab lists every
// ticket in that state within the caller's project scope, whatever the
// viewer's roles; the claimable tab answers "what is waiting for me" —
// every claimable state (any non-terminal state except the clarification
// states, while unowned), filtered by the caller's roles, merged into one
// list for multi-role users, and each row carries next_transition (shown as
// "Next step for you"). For a single-role engineer the ticket set is the
// Pending dev tab plus unassigned In dev tickets; the value is the role
// filter, the merge, and the
// next-step column. The /api/queue endpoint must stay: the PM's hourly
// check and the UI's Claimable tab use it.
export const QUEUE_TABS: { key: string; label: string; status: string | null }[] = [
  { key: 'all', label: 'All', status: null },
  { key: 'claimable', label: 'Claimable', status: '__claimable__' },
  { key: 'requirement', label: 'Requirement', status: 'requirement' },
  { key: 'needs_clarification', label: 'Needs clarification', status: 'needs_clarification' },
  { key: 'pending_dev', label: 'Pending dev', status: 'pending_dev' },
  { key: 'pending_review', label: 'Pending review', status: 'pending_review' },
  { key: 'pending_test', label: 'Pending test', status: 'pending_test' },
  { key: 'needs_acceptance_clarification', label: 'Needs acceptance clarification', status: 'needs_acceptance_clarification' },
  { key: 'pending_deploy', label: 'Pending deploy', status: 'pending_deploy' },
  { key: 'done', label: 'Done', status: '__terminal__' },
];

export function statusLabel(code: string): string {
  return STATUS_LABELS[code] || code;
}

// Workflow-aware label: the workflow's own label for the state wins
// (a custom state has no built-in label); otherwise the built-in
// label, otherwise the raw code.
export function stateLabelFor(workflow: Workflow | null | undefined, code: string): string {
  const state = workflow?.states?.find((s) => s.code === code);
  if (state && state.label) return state.label;
  return statusLabel(code);
}

// Workflow-aware terminal check: 'cancelled' is terminal in every
// workflow, even when unlisted; otherwise the workflow's own
// is_terminal flag wins; a state the workflow does not list falls
// back to the built-in terminal set (legacy tickets).
export function isTerminalFor(workflow: Workflow | null | undefined, code: string): boolean {
  if (code === 'cancelled') return true;
  const state = workflow?.states?.find((s) => s.code === code);
  if (state) return !!state.is_terminal;
  return TERMINAL_STATUSES.has(code);
}

// Terminal check for one ticket row (ticket 9d47da27): the server
// attaches is_terminal judged against the ticket's pinned workflow
// version definition, and that flag wins over everything — the live
// template may have moved since the ticket was created. Rows
// without the flag (older payloads, hand-built fixtures) fall back
// to the workflow definition when given, else the built-in set.
export function isTerminalTicket(
  ticket: { status: string; is_terminal?: boolean },
  workflow?: Workflow | null
): boolean {
  if (typeof ticket.is_terminal === 'boolean') return ticket.is_terminal;
  return isTerminalFor(workflow, ticket.status);
}

// The is_terminal flag off a Ticket row. The Ticket type does not
// declare it yet, so read it through a cast; undefined when absent.
function terminalFlagOf(ticket: Ticket): boolean | undefined {
  const flag = (ticket as { is_terminal?: unknown }).is_terminal;
  return typeof flag === 'boolean' ? flag : undefined;
}

export function formatTime(iso: string): string {
  return new Date(iso).toLocaleString();
}

// Gantt view (Dashboard with Gantt chart design): bars are derived from
// existing ticket data — no schema change, no new endpoint. A bar runs
// from created_at to updated_at (or now while the ticket is not
// terminal). Task relations are the ticket's own status journey, read
// from its transition history.
// The built-in flow's own terminal states — the fallback for rows
// and tickets with no workflow definition, never the definition of
// Done for a custom workflow (ticket 9d47da27).
export const TERMINAL_STATUSES = new Set(['delivered', 'cancelled']);

// The two states where a ticket is waiting on clarification from the
// PM (Admin Overview redesign, ticket 1b17c264): both are part of the
// Active group, but they render amber with a warning mark when they
// hold tickets, and they outrank a rejected transition in the
// Needs attention card.
export const CLARIFICATION_STATUSES = [
  'needs_clarification',
  'needs_acceptance_clarification',
];

// One Done colour (ticket e54fb591): every non-cancelled terminal
// state renders in the delivered green on colour-valued surfaces
// (status dots, Gantt bars, Admin Overview bars), and cancelled
// keeps its grey even though it is terminal. Badge surfaces use the
// .badge.done-terminal class, which shares .badge.delivered's tint
// styling in src/index.css. The badge label always keeps the actual
// status name — Done is a colour, not a rename.
export const DONE_COLOR = '#1d6b3c';
export const CANCELLED_COLOR = '#9aa7b1';

export const STATUS_COLORS: Record<string, string> = {
  requirement: '#5a6b7c',
  decomposing: '#7c5cd6',
  needs_clarification: '#b7791f',
  pending_dev: '#2b6cb0',
  in_dev: '#0e7c7b',
  pending_review: '#6b46c1',
  in_review: '#805ad5',
  pending_test: '#d69e2e',
  in_test: '#dd6b20',
  needs_acceptance_clarification: '#975a16',
  pending_deploy: '#3182ce',
  deploying: '#2b6cb0',
  delivered: DONE_COLOR,
  cancelled: CANCELLED_COLOR,
};

// Terminal-aware status colour (ticket e54fb591). Callers pass
// terminal-ness from the ticket's is_terminal flag / pinned workflow
// definition (isTerminalTicket / isTerminalFor) or an aggregate
// terminal set (Admin Overview terminalStatuses) — never guessed
// from the code name. Cancelled is always grey; a non-cancelled
// terminal state is always the Done green, beating any table or
// hash colour for a reused code; active states keep their table or
// deterministic hash colour unchanged.
export function statusColor(code: string, opts?: { isTerminal?: boolean }): string {
  if (code === 'cancelled') return CANCELLED_COLOR;
  if (opts?.isTerminal) return DONE_COLOR;
  // A state merely named delivered that is active in its pinned
  // definition must not wear the Done green (review return,
  // e54fb591): it takes a hash colour like any custom active state,
  // from a palette without the Done green or cancelled grey (the
  // plain hash of 'delivered' lands on the green).
  if (code === 'delivered' && opts?.isTerminal === false) {
    return hashStatusColor(
      code,
      Object.values(STATUS_COLORS).filter((c) => c !== DONE_COLOR && c !== CANCELLED_COLOR)
    );
  }
  if (STATUS_COLORS[code]) return STATUS_COLORS[code];
  // Custom states get a deterministic colour from the same palette, so
  // two custom states do not all collapse to one grey.
  return hashStatusColor(code, Object.values(STATUS_COLORS));
}

function hashStatusColor(code: string, palette: string[]): string {
  let hash = 0;
  for (let i = 0; i < code.length; i++) hash = (hash * 31 + code.charCodeAt(i)) >>> 0;
  return palette[hash % palette.length];
}

// Badge class for a status (ticket e54fb591): a non-cancelled
// terminal state adds done-terminal, whose CSS is identical to
// .badge.delivered; cancelled keeps only its grey class. The code
// class stays for any per-state selectors; the label is the caller's
// actual status name.
export function statusBadgeClass(code: string, isTerminal?: boolean): string {
  if (code !== 'cancelled' && isTerminal) return `badge ${code} done-terminal`;
  // Active state named delivered: drop the code class so the badge
  // does not pick up the .badge.delivered Done tint (e54fb591).
  if (code === 'delivered' && isTerminal === false) return 'badge';
  return `badge ${code}`;
}

// Time window covering every bar. The window mode (ticket 8f481f82)
// picks which span the Gantt shows: '48h' is the last 48 hours
// (the default — a median 2h ticket is ~4% of the track at 1×,
// instead of a 1.5% sliver over the full history), '14d' the last
// two weeks, 'all' the full history from the oldest ticket's
// created_at to now. A zero-length 'all' window (all tickets at one
// instant, or no tickets) is widened to one hour either side so bars
// stay visible. workflowById resolves each ticket's own workflow for
// the terminal check; without it the built-in set is used.
export type GanttWindowMode = '48h' | '14d' | 'all';

export function ganttRange(
  tickets: Ticket[],
  workflowById?: Map<string, Workflow>,
  mode: GanttWindowMode = '48h',
  now: number = Date.now()
): { min: number; max: number } {
  if (mode === '48h') return { min: now - 48 * 60 * 60 * 1000, max: now };
  if (mode === '14d') return { min: now - 14 * 24 * 60 * 60 * 1000, max: now };
  let min = Infinity;
  let max = -Infinity;
  for (const t of tickets) {
    const start = new Date(t.created_at).getTime();
    const workflow = workflowById && t.workflow_id ? workflowById.get(t.workflow_id) : undefined;
    const end = isTerminalTicket(t, workflow) ? new Date(t.updated_at).getTime() : now;
    if (start < min) min = start;
    if (end > max) max = end;
  }
  if (!Number.isFinite(min) || !Number.isFinite(max) || max <= min) {
    const base = Number.isFinite(min) ? min : now;
    return { min: base - 3600000, max: base + 3600000 };
  }
  return { min, max };
}

// Group Gantt rows by project, in project-list order, uncategorized last.
// A ticket whose project no longer exists falls back to uncategorized.
export function groupGanttTickets(
  rows: Ticket[],
  projects: Project[]
): { name: string; rows: Ticket[] }[] {
  const byId = new Map<string, { name: string; rows: Ticket[] }>();
  for (const p of projects) byId.set(p.id, { name: p.name, rows: [] });
  const uncategorized = { name: 'Uncategorized', rows: [] as Ticket[] };
  for (const t of rows) {
    const group = t.project_id ? byId.get(t.project_id) : uncategorized;
    if (group) group.rows.push(t);
    else uncategorized.rows.push(t);
  }
  return [...byId.values(), uncategorized].filter((g) => g.rows.length > 0);
}

// Gantt presentation improvements (ticket 78462e97): search, status
// chips, group-by, zoom, Today line, stalled highlighting, density.
// All pure, so server/gantt.test.js exercises the exact code the
// component runs.

// Search-as-you-type: title substring (case-insensitive) or ticket id
// (full UUID or its 8-character prefix). `status` is 'all' or one
// status code; both filters combine.
export function filterGanttTickets(tickets: Ticket[], query: string, status: string): Ticket[] {
  const q = query.trim().toLowerCase();
  return tickets.filter((t) => {
    if (status !== 'all' && t.status !== status) return false;
    if (!q) return true;
    return t.title.toLowerCase().includes(q) || t.id.toLowerCase().includes(q);
  });
}

// Per-status row counts for the filter chips, from the search-filtered
// set (before the status filter is applied), so a chip's count is
// exactly the rows it shows.
export function countGanttByStatus(tickets: Ticket[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const t of tickets) out[t.status] = (out[t.status] || 0) + 1;
  return out;
}

// Group Gantt rows by status, in built-in status order, unknown codes
// last in first-seen order. The group label comes from the first row's
// workflow, so a custom workflow's own label wins.
export function groupGanttTicketsByStatus(
  rows: Ticket[],
  workflowById?: Map<string, Workflow>
): { name: string; rows: Ticket[] }[] {
  const byCode = new Map<string, Ticket[]>();
  for (const t of rows) {
    const group = byCode.get(t.status);
    if (group) group.push(t);
    else byCode.set(t.status, [t]);
  }
  const order = (code: string) => {
    const i = ALL_STATUSES.indexOf(code);
    return i === -1 ? ALL_STATUSES.length : i;
  };
  return [...byCode.entries()]
    .sort((a, b) => order(a[0]) - order(b[0]))
    .map(([code, groupRows]) => {
      const first = groupRows[0];
      const workflow = workflowById && first.workflow_id ? workflowById.get(first.workflow_id) : undefined;
      return { name: stateLabelFor(workflow, code), rows: groupRows };
    });
}

// Stalled on the Gantt (display rule, ticket 78462e97; threshold
// retuned by 8f481f82): a ticket in a working state with no transition
// for 6 hours or more. The working set is the PM monitor's
// STALLED_STATES (server/monitor.js) minus needs_clarification: the
// monitor reminds the PM about a clarification it owes, but on the
// Gantt a ticket waiting on the PM is waiting, not stuck in someone's
// hands — so pending_dev and needs_clarification do not count here.
// The threshold is 6 hours, not the monitor's 30 minutes: the monitor
// is a nudge, the Gantt flag is a visual "this has been sitting with
// someone for a while". The 6h value is 3× the median ticket lifetime
// (2h, measured 2026-12-09): a ticket sitting well beyond a normal
// work session gets flagged, while ordinary work does not. It replaces
// the 36h ("a day and a half") threshold 78462e97 chose deliberately
// when agent work was assumed to run at day scale — the measured
// lifetimes show it runs at hour scale (only 3 of 182 tickets ever
// lived past 36h), so the 36h flag almost never fired.
// For a custom workflow the same rule as the monitor's generic rule
// applies (design doc ch. 15): a non-terminal state with no outgoing
// pickup transition — a ticket waiting to be claimed is waiting, not
// stalled.
// The clock is tickets.updated_at: every applied transition bumps it
// (server/tickets.js), and the Gantt's data carries no transition
// timestamps. A project move also bumps updated_at, so it resets the
// display clock the same way it does not reset the monitor's
// applied-transition clock — a display approximation, documented here.
export const GANTT_STALLED_AFTER_MS = 6 * 60 * 60 * 1000;

export const GANTT_STALLED_STATES = new Set([
  'decomposing',
  'in_dev',
  'in_review',
  'in_test',
  'pending_deploy',
]);

export function isStalledTicket(
  ticket: Ticket,
  workflow: Workflow | null | undefined,
  now: number = Date.now()
): boolean {
  if (isTerminalTicket(ticket, workflow)) return false;
  if (workflow) {
    const hasPickup = (workflow.transitions || []).some(
      (t) => t.from === ticket.status && t.kind === 'pickup'
    );
    if (hasPickup) return false;
  } else if (!GANTT_STALLED_STATES.has(ticket.status)) {
    return false;
  }
  return now - new Date(ticket.updated_at).getTime() >= GANTT_STALLED_AFTER_MS;
}

// Timeline zoom (ticket 78462e97; anchor retuned by 8f481f82): 1×
// shows the full range; z× shows 1/z of it, anchored to now — the
// window's max is always the range max, so zooming in magnifies
// today's work instead of the range midpoint (the old midpoint
// formula put today's tickets outside the window at every zoom
// level, with no pan control to reach them). The axis ticks and the
// Today line are computed from the returned window, so they always
// follow what is visible. Zoom is clamped to 1×–8×.
export function zoomWindow(range: { min: number; max: number }, zoom: number): { min: number; max: number } {
  const z = Math.min(8, Math.max(1, zoom || 1));
  if (z === 1) return { min: range.min, max: range.max };
  const span = range.max - range.min;
  return { min: range.max - span / z, max: range.max };
}

// Bar position against the visible window, in percent of the track
// width. Null when the bar does not intersect the window at all —
// the row keeps its label, only the bar is omitted.
export function barPositionInWindow(
  startMs: number,
  endMs: number,
  win: { min: number; max: number }
): { left: number; width: number } | null {
  const span = win.max - win.min;
  if (span <= 0) return null;
  if (endMs < win.min || startMs > win.max) return null;
  const left = Math.max(0, ((startMs - win.min) / span) * 100);
  const right = Math.min(100, ((endMs - win.min) / span) * 100);
  return { left, width: Math.max(0, right - left) };
}

// Gantt redesign (ticket 2b62f706, UI&UX prototype "Gantt redesign —
// recommendations"): bars show where the time went, the toolbar fits
// in two rows, and a summary line answers "what needs attention?".
// All pure, so server/gantt.test.js exercises the exact code the
// component runs.

// One stay in one status: the bar is a row of these slices, coloured
// per status. A segment runs from the transition that entered the
// status to the one that left it.
export interface GanttSegment {
  status: string;
  startMs: number;
  endMs: number;
}

// Segments from transition history: the first segment starts at
// created_at (the ticket starts in the first transition's from_status,
// or its to_status when from_status is null on creation); each later
// segment starts at the transition that entered it; the last ends at
// updated_at for a terminal ticket, or now while it is still open.
// Consecutive repeats collapse (a no-op transition into the status
// the ticket already holds opens no segment). A history that does not
// end at the ticket's current status — stale or partial — cannot be
// trusted, and no history at all (the per-ticket fetch failed) leaves
// nothing to segment: both fall back to one segment for the current
// status, so the bar renders single-colour, the documented fallback.
// Zero-length segments carry no time and are dropped, except that a
// ticket with a single zero-length segment keeps it so the bar still
// renders as the minimum-width sliver.
export function segmentsFromTransitions(
  transitions: Transition[],
  ticket: Ticket,
  workflow?: Workflow | null,
  now: number = Date.now()
): GanttSegment[] {
  const start = new Date(ticket.created_at).getTime();
  const end = isTerminalTicket(ticket, workflow)
    ? new Date(ticket.updated_at).getTime()
    : now;
  const fallback = (): GanttSegment[] => [
    { status: ticket.status, startMs: start, endMs: Math.max(end, start) },
  ];
  if (!transitions || transitions.length === 0) return fallback();
  const sorted = [...transitions].sort(
    (a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime()
  );
  const first = sorted[0];
  const initial = first.from_status || first.to_status;
  const segments: GanttSegment[] = [];
  let current = initial;
  let segStart = start;
  for (const tr of sorted) {
    if (tr.to_status === current) continue;
    const at = new Date(tr.created_at).getTime();
    segments.push({ status: current, startMs: segStart, endMs: Math.max(at, segStart) });
    current = tr.to_status;
    segStart = at;
  }
  if (current !== ticket.status) return fallback();
  segments.push({ status: current, startMs: segStart, endMs: Math.max(end, segStart) });
  const nonEmpty = segments.filter((s) => s.endMs > s.startMs);
  return nonEmpty.length > 0 ? nonEmpty : segments;
}

// Adaptive axis ticks (ticket 8f481f82): the tick unit follows the
// visible window's span, so the axis always has something to say
// about the scale the tickets live at. Window ≤ 2 days → hour ticks
// every 6h (the midnight tick also carries the date); ≤ 2 weeks →
// day ticks at local-midnight boundaries, as before;
// longer → week ticks every 7 days from the first boundary. All
// three units thin to at most maxTicks by stepping whole units, so
// a months-wide window stays readable. A window inside a single
// hour holds no 6h boundary: the tick is the window start, labelled
// with its time. DST-safe — boundaries advance with setHours /
// setDate, not fixed 24h steps. (This replaces the old day-only tick
// function: one tick function for every unit, not two doing the
// same job.)
export type GanttTickKind = 'hour' | 'day' | 'week';

export function timeTicks(
  window: { min: number; max: number },
  maxTicks: number = 8
): { kind: GanttTickKind; ticks: number[] } {
  if (window.max <= window.min) return { kind: 'hour', ticks: [window.min] };
  const span = window.max - window.min;
  const kind: GanttTickKind =
    span <= 2 * 24 * 60 * 60 * 1000 ? 'hour' : span <= 14 * 24 * 60 * 60 * 1000 ? 'day' : 'week';
  const out: number[] = [];
  if (kind === 'hour') {
    const first = new Date(window.min);
    first.setMinutes(0, 0, 0);
    first.setHours(Math.floor(first.getHours() / 6) * 6);
    let cur = first.getTime();
    if (cur < window.min) cur += 6 * 60 * 60 * 1000;
    while (cur <= window.max) {
      out.push(cur);
      cur += 6 * 60 * 60 * 1000;
    }
  } else {
    const stepDays = kind === 'day' ? 1 : 7;
    const first = new Date(window.min);
    first.setHours(0, 0, 0, 0);
    let cur = first.getTime();
    // The first tick is the first midnight boundary inside the
    // window; later ticks step by the unit (1 day, or 7 for weeks).
    if (cur < window.min) {
      const d = new Date(cur);
      d.setDate(d.getDate() + 1);
      cur = d.getTime();
    }
    while (cur <= window.max) {
      out.push(cur);
      const d = new Date(cur);
      d.setDate(d.getDate() + stepDays);
      cur = d.getTime();
    }
  }
  if (out.length === 0) return { kind, ticks: [window.min] };
  if (out.length <= maxTicks) return { kind, ticks: out };
  const step = Math.ceil(out.length / maxTicks);
  return { kind, ticks: out.filter((_, i) => i % step === 0) };
}

// Day label for the axis: "Nov 8" style (month short + day, no year,
// no time — the axis is about which day, not which hour).
export function formatDayLabel(ms: number): string {
  return new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

// Hour label for the axis: "06:00" style (24-hour clock, zero
// padded). The midnight tick also carries the date — "Dec 9 · 00:00"
// — so a multi-day hour-scale window still shows which day each
// night belongs to.
export function formatHourLabel(ms: number): string {
  const d = new Date(ms);
  const time = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  if (d.getHours() === 0 && d.getMinutes() === 0) return `${formatDayLabel(ms)} · ${time}`;
  return time;
}

// Summary line: how many of the shown tickets are stalled, and the
// oldest stalled one — the ticket that has sat in its current status
// longest (updated_at is the display clock, same approximation as
// isStalledTicket). Computed from the visible (filtered) set, so the
// line always describes the chart on screen.
export interface GanttSummary {
  stalledCount: number;
  oldest: { ticket: Ticket; ageMs: number } | null;
}

export function ganttSummary(
  tickets: Ticket[],
  workflowById?: Map<string, Workflow>,
  now: number = Date.now()
): GanttSummary {
  let oldest: { ticket: Ticket; ageMs: number } | null = null;
  let stalledCount = 0;
  for (const t of tickets) {
    const workflow = workflowById && t.workflow_id ? workflowById.get(t.workflow_id) : undefined;
    if (!isStalledTicket(t, workflow, now)) continue;
    stalledCount += 1;
    const updated = new Date(t.updated_at).getTime();
    if (!oldest || updated < new Date(oldest.ticket.updated_at).getTime()) {
      oldest = { ticket: t, ageMs: now - updated };
    }
  }
  return { stalledCount, oldest };
}

// Age of a stalled ticket in its current status: whole days once it
// passes a day, hours before that.
export function formatStalledAge(ageMs: number): string {
  const days = Math.floor(ageMs / (24 * 60 * 60 * 1000));
  if (days >= 1) return `${days} day${days === 1 ? '' : 's'}`;
  const hours = Math.floor(ageMs / (60 * 60 * 1000));
  if (hours >= 1) return `${hours} hour${hours === 1 ? '' : 's'}`;
  const minutes = Math.max(1, Math.floor(ageMs / (60 * 1000)));
  return `${minutes} minute${minutes === 1 ? '' : 's'}`;
}

// Dashboard (default page): ticket counts per project, grouped into
// three buckets — in progress, waiting, done — computed from
// GET /api/tickets. Terminal states are done; the active (in-*) states
// are in progress; everything else (requirement, pending_*, needs_*) is
// waiting on someone. For a custom workflow the same rule applies to
// its own states: terminal by its is_terminal flag, in progress for
// states named in_* (the working convention), the rest waiting.
export type TicketBucket = 'active' | 'pending' | 'done';

export function statusBucketFor(
  workflow: Workflow | null | undefined,
  status: string,
  isTerminal?: boolean
): TicketBucket {
  // The server-attached pinned-definition flag wins when present
  // (ticket 9d47da27); the workflow argument is the fallback.
  const terminal = typeof isTerminal === 'boolean'
    ? isTerminal
    : isTerminalFor(workflow, status);
  if (terminal) return 'done';
  if (status.startsWith('in_') || status === 'decomposing' || status === 'deploying') {
    return 'active';
  }
  return 'pending';
}

export function statusBucket(status: string): TicketBucket {
  return statusBucketFor(undefined, status);
}

export interface ProjectTicketCounts {
  active: number;
  pending: number;
  done: number;
  total: number;
}

const EMPTY_COUNTS: ProjectTicketCounts = { active: 0, pending: 0, done: 0, total: 0 };

// Counts per project, keyed by project id; tickets with no project land
// under 'none'. workflowById resolves each ticket's own workflow for
// the bucket; without it the built-in rule is used.
export function countTicketsByProject(
  tickets: Ticket[],
  workflowById?: Map<string, Workflow>
): Record<string, ProjectTicketCounts> {
  const out: Record<string, ProjectTicketCounts> = {};
  for (const t of tickets) {
    const key = t.project_id || 'none';
    const counts = out[key] || (out[key] = { ...EMPTY_COUNTS });
    const workflow = workflowById && t.workflow_id ? workflowById.get(t.workflow_id) : undefined;
    counts[statusBucketFor(workflow, t.status, terminalFlagOf(t))] += 1;
    counts.total += 1;
  }
  return out;
}

// Tickets list (ticket 7da410a5, UI&UX prototype "Tickets list redesign —
// recommendations"): tabs with counts, search, and the next step on
// every tab. These pure helpers are the single source for that layout;
// TicketList renders from them and the server tests exercise them
// directly.

// Rows for one tab. The Claimable tab is the role-filtered queue
// (/api/queue), not a status filter — it comes from the queue rows.
// Every other tab filters the loaded tickets by its QUEUE_TABS status
// (null = all; a comma list matches any of its states). Done's
// __terminal__ token matches the server-attached is_terminal flag
// (ticket 9d47da27) — the same rule the API applies to
// ?status=__terminal__, so the tab, its count and the API agree.
export function ticketsForTab(
  tickets: Ticket[],
  tabKey: string,
  queueTickets: Ticket[] = []
): Ticket[] {
  if (tabKey === 'claimable') return [...queueTickets];
  const found = QUEUE_TABS.find((t) => t.key === tabKey);
  if (!found) return [...tickets];
  if (!found.status) return [...tickets];
  const statuses = found.status.split(',');
  return tickets.filter(
    (t) => statuses.includes(t.status)
      || (statuses.includes('__terminal__') && isTerminalTicket(t))
  );
}

// Client-side title search: substring, case-insensitive; an empty
// query keeps every row.
export function filterTicketsByTitle(tickets: Ticket[], query: string): Ticket[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...tickets];
  return tickets.filter((t) => t.title.toLowerCase().includes(q));
}

// Per-tab counts from the loaded tickets (and the queue for
// Claimable), after the title search — so a tab's count is exactly the
// rows it shows. Unknown tabs are not counted.
export function countTicketsByTab(
  tickets: Ticket[],
  queueTickets: Ticket[],
  query: string
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const tab of QUEUE_TABS) {
    const rows = tab.key === 'claimable' ? queueTickets : ticketsForTab(tickets, tab.key);
    out[tab.key] = filterTicketsByTitle(rows, query).length;
  }
  return out;
}

// Admin - Workflows redesign (ticket b56b1145, UI&UX prototype "Admin -
// Workflows redesign — recommendations"): the list shows each workflow
// as a flow, not a count; the editor gets a section map and reports
// every validation problem grouped by section. These pure helpers are
// the single source for that layout; WorkflowsPanel renders from them
// and the server tests exercise them directly.

export type WorkflowFormSection = 'basics' | 'start' | 'states' | 'transitions' | 'roles';
export const WORKFLOW_FORM_SECTIONS: { key: WorkflowFormSection; label: string }[] = [
  { key: 'basics', label: 'Basics' },
  { key: 'start', label: 'Start from' },
  { key: 'states', label: 'States' },
  { key: 'transitions', label: 'Transitions' },
  { key: 'roles', label: 'Roles' },
];

export interface WorkflowFormProblem {
  section: WorkflowFormSection;
  message: string;
}

// A workflow's flow as a chip strip: the state labels in flow order,
// terminal states flagged, truncated past maxShown with the remainder
// counted ("+N more"). The editor preview uses the full length.
export function workflowFlowStrip(
  states: Workflow['states'],
  maxShown = 5
): { chips: { label: string; terminal: boolean }[]; more: number } {
  const ordered = [...(states || [])].sort((a, b) => a.sort_order - b.sort_order);
  const chips = ordered.slice(0, maxShown).map((s) => ({
    label: s.label || s.code || '(unnamed)',
    terminal: !!s.is_terminal,
  }));
  return { chips, more: Math.max(0, ordered.length - chips.length) };
}

// Ticket-usage count for one workflow, from the already-loaded ticket
// list (no API change): how many tickets follow this workflow.
export function countTicketsByWorkflow(tickets: Ticket[], workflowId: string | null): number {
  return tickets.filter((t) => t.workflow_id === workflowId).length;
}

// The projects a workflow is active for, from the per-project active
// map (project id -> its active workflow or null), in project order.
export function activeProjectsForWorkflow(
  activeByProject: Record<string, Workflow | null>,
  workflowId: string | null,
  projects: Pick<Project, 'id' | 'name'>[]
): string[] {
  if (!workflowId) return [];
  return projects
    .filter((p) => activeByProject[p.id]?.id === workflowId)
    .map((p) => p.name);
}

// Client-side validation mirroring the server rules (design doc ch. 15);
// the server re-validates and its message wins on save. Unlike the old
// first-problem-only check, this collects EVERY problem, grouped by the
// editor section where it is fixed, so the form can report them all at
// once. The Start from section has no validation rules of its own.
const WORKFLOW_STATE_CODE_RE = /^[a-z][a-z0-9_]*$/;
export function validateWorkflowForm(form: {
  name: string;
  states: Workflow['states'];
  transitions: Workflow['transitions'];
  roles: Workflow['roles'];
}): WorkflowFormProblem[] {
  const problems: WorkflowFormProblem[] = [];
  if (!form.name.trim()) problems.push({ section: 'basics', message: 'Name is required.' });
  const states = form.states || [];
  if (states.length === 0) {
    problems.push({ section: 'states', message: 'Add at least one state.' });
    return problems;
  }
  const codes = new Set<string>();
  for (const s of states) {
    if (!s.label.trim()) {
      problems.push({ section: 'states', message: 'Every state needs a label.' });
    }
    if (!s.code || !WORKFLOW_STATE_CODE_RE.test(s.code)) {
      problems.push({
        section: 'states',
        message: `State "${s.label || '(unnamed)'}" needs a code: lowercase snake_case, e.g. user_requirement.`,
      });
    } else if (codes.has(s.code)) {
      problems.push({ section: 'states', message: `Duplicate state code: ${s.code}.` });
    } else {
      codes.add(s.code);
    }
  }
  if (states.filter((s) => s.is_start).length !== 1) {
    problems.push({ section: 'states', message: 'Exactly one state must be the start state.' });
  }
  if (!states.some((s) => s.is_terminal)) {
    problems.push({ section: 'states', message: 'At least one state must be terminal.' });
  }
  for (const s of states) {
    const entry = form.roles[s.code];
    if (!entry) {
      problems.push({ section: 'roles', message: `State ${s.code} has no role entry.` });
    } else {
      if (s.is_terminal) {
        if (entry.role !== null) {
          problems.push({ section: 'roles', message: `Terminal state ${s.code} must have no role.` });
        }
      } else if (!WORKFLOW_ROLES.includes(entry.role || '')) {
        problems.push({ section: 'roles', message: `State ${s.code} needs a role.` });
      }
      if (!entry.responsibilities || !entry.responsibilities.trim()) {
        problems.push({ section: 'roles', message: `State ${s.code} needs a responsibilities note.` });
      }
    }
  }
  const seen = new Set<string>();
  for (const t of form.transitions || []) {
    if (!codes.has(t.from) || !codes.has(t.to)) {
      problems.push({ section: 'transitions', message: 'Every transition must use states from the list above.' });
    }
    if (t.from === t.to) {
      problems.push({ section: 'transitions', message: 'A transition must not loop back to the same state.' });
    }
    if (!WORKFLOW_KINDS.includes(t.kind)) {
      problems.push({ section: 'transitions', message: `Unknown transition kind: ${t.kind}.` });
    }
    if ((t.kind === 'backward' || t.kind === 'return') && !t.requiresReason) {
      problems.push({
        section: 'transitions',
        message: `A ${t.kind} transition (${t.from} → ${t.to}) must require a reason.`,
      });
    }
    const key = `${t.from}->${t.to}`;
    if (seen.has(key)) {
      problems.push({ section: 'transitions', message: `Duplicate transition: ${t.from} → ${t.to}.` });
    }
    seen.add(key);
    // Gate history (ticket 443c1ca1) mirrors the server rules: pairs
    // name defined states, never loop, at most 10 after dedupe.
    const gates = t.requiresHistory || [];
    const gateKeys = new Set<string>();
    for (const g of gates) {
      if (!codes.has(g.from) || !codes.has(g.to)) {
        problems.push({
          section: 'transitions',
          message: `A gate on ${t.from} → ${t.to} must use states from the list above.`,
        });
      } else if (g.from === g.to) {
        problems.push({
          section: 'transitions',
          message: `A gate on ${t.from} → ${t.to} must not loop back to the same state.`,
        });
      }
      gateKeys.add(`${g.from}->${g.to}`);
    }
    if (gateKeys.size > 10) {
      problems.push({
        section: 'transitions',
        message: `Transition ${t.from} → ${t.to} lists more than 10 gates.`,
      });
    }
  }
  for (const s of states) {
    if (s.is_terminal) continue;
    if (!(form.transitions || []).some((t) => t.from === s.code)) {
      problems.push({
        section: 'transitions',
        message: `State ${s.code} is not terminal but has no outgoing transition.`,
      });
    }
  }
  return problems;
}

// Duplicate a workflow into an unsaved draft (ticket c7c3bba5): the
// pre-fill for the editor when an admin copies an existing workflow.
// The draft is a deep copy — states in flow order, transitions, and
// the roles map — so editing it never mutates the source workflow's
// in-memory data. The name defaults to "<source name> (copy)" and the
// project binding is carried over (a Global workflow copies to Global).
// The draft opens in create mode (editingId null), so Save creates a
// new workflow through the existing create path and Cancel discards it
// with no API call; nothing is created here.
export interface WorkflowDuplicateDraft {
  name: string;
  projectId: string | null;
  states: Workflow['states'];
  transitions: Workflow['transitions'];
  roles: Workflow['roles'];
}

export function buildDuplicateDraft(source: Workflow): WorkflowDuplicateDraft {
  const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));
  return {
    name: `${source.name} (copy)`,
    projectId: source.project_id ?? null,
    states: clone(source.states || []).sort((a, b) => a.sort_order - b.sort_order),
    transitions: clone(source.transitions || []),
    roles: clone(source.roles || {}),
  };
}

// Move one state to a new position in the States table (0-based target):
// the reorder control the redesign replaces the one-click-at-a-time
// up/down buttons with.
export function moveStateToPosition<T>(states: T[], fromIndex: number, toIndex: number): T[] {
  const next = [...states];
  if (fromIndex < 0 || fromIndex >= next.length) return next;
  const clamped = Math.max(0, Math.min(next.length - 1, toIndex));
  const [moved] = next.splice(fromIndex, 1);
  next.splice(clamped, 0, moved);
  return next;
}

// Dashboard (ticket 4c7601fb, UI&UX prototype "Dashboard redesign —
// recommendations"): the landing page answers "what needs attention?"
// first with a system-wide summary, then shows one card per project.
// These pure helpers are the single source for that layout; Dashboard
// renders from them and the server tests exercise them directly.

export type DashboardSort = 'waiting' | 'active' | 'done' | 'az';

export interface DashboardCardEntry {
  id: string;
  name: string;
  // 'internal' | 'external' for a real project; null for Uncategorized.
  type: string | null;
  description: string;
  counts: ProjectTicketCounts;
  uncategorized: boolean;
}

// System-wide totals: the summary strip sums every per-project bucket,
// including Uncategorized.
export function sumProjectCounts(
  counts: Record<string, ProjectTicketCounts>
): ProjectTicketCounts {
  const total = { ...EMPTY_COUNTS };
  for (const c of Object.values(counts)) {
    total.active += c.active;
    total.pending += c.pending;
    total.done += c.done;
    total.total += c.total;
  }
  return total;
}

// One card entry per project, in the given order, plus the
// Uncategorized entry when there are tickets with no project. A project
// with no counts yet starts at zero.
export function buildDashboardEntries(
  projects: Project[],
  counts: Record<string, ProjectTicketCounts>
): DashboardCardEntry[] {
  const entries: DashboardCardEntry[] = projects.map((p) => ({
    id: p.id,
    name: p.name,
    type: p.type,
    description: p.description || '',
    counts: counts[p.id] || { ...EMPTY_COUNTS },
    uncategorized: false,
  }));
  const uncategorized = counts['none'];
  if (uncategorized) {
    entries.push({
      id: 'none',
      name: 'Uncategorized',
      type: null,
      description: 'Tickets with no project yet.',
      counts: uncategorized,
      uncategorized: true,
    });
  }
  return entries;
}

// Name-substring filter, case-insensitive; an empty query keeps all.
export function filterDashboardEntries(
  entries: DashboardCardEntry[],
  query: string
): DashboardCardEntry[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...entries];
  return entries.filter((e) => e.name.toLowerCase().includes(q));
}

// Most waiting / in progress / done first (highest first), or A–Z by
// name. Sorts a copy; the input order is untouched.
export function sortDashboardEntries(
  entries: DashboardCardEntry[],
  sort: DashboardSort
): DashboardCardEntry[] {
  const out = [...entries];
  if (sort === 'az') {
    out.sort((a, b) => a.name.localeCompare(b.name));
    return out;
  }
  const key = sort === 'waiting' ? 'pending' : sort;
  out.sort((a, b) => b.counts[key] - a.counts[key]);
  return out;
}

// Actor ids are user UUIDs now; show a short prefix, full value on hover.
export function shortId(id: string | null): string {
  if (!id) return '—';
  return id.length > 8 ? id.slice(0, 8) : id;
}

// Ticket detail (ticket 978e4721, UI&UX prototype "Ticket detail
// redesign — recommendations"): two-column layout, description first,
// the move as visible target buttons, names not ids. These pure
// helpers are the single source for that layout; TicketDetail renders
// from them and the server tests exercise them directly.

export interface JourneyTarget {
  label: string;
  role: string;
}

// One-line "what happens next" under the title bar: the current status
// plus every legal target with its role. With no legal target the line
// is just the status — the "no legal transition" note below explains.
export function buildJourneyLine(statusLabel: string, targets: JourneyTarget[]): string {
  if (targets.length === 0) return statusLabel;
  const parts = targets.map((t) => `${t.label} (${t.role})`);
  const joined =
    parts.length === 1
      ? parts[0]
      : parts.length === 2
        ? `${parts[0]} or ${parts[1]}`
        : `${parts.slice(0, -1).join(', ')}, or ${parts[parts.length - 1]}`;
  return `${statusLabel} · you can move it to ${joined}.`;
}

// Resolve a user id to a display name from the public directory;
// falls back to the username, then to the short id as today.
export function resolveUserName(
  users: { id: string; username: string; display_name: string }[],
  id: string | null | undefined
): string {
  if (!id) return '—';
  const found = users.find((u) => u.id === id);
  if (!found) return shortId(id);
  return found.display_name || found.username || shortId(id);
}

// Which required field is still empty for the selected move, if any.
// The server checks reason before handoff (stateMachine.js), so this
// mirrors that order: a missing reason is reported first.
export function missingTransitionField(
  target: { requiresReason: boolean; requiresHandoff: boolean } | undefined,
  reason: string,
  handoff: string
): 'reason' | 'handoff' | null {
  if (!target) return null;
  if (target.requiresReason && !reason.trim()) return 'reason';
  if (target.requiresHandoff && !handoff.trim()) return 'handoff';
  return null;
}

// The client-side empty-required message mirrors the server message
// (stateMachine.js validateTransitionFor), with status labels in place
// of status codes: the same message, earlier.
export function missingFieldMessage(
  fromLabel: string,
  toLabel: string,
  field: 'reason' | 'handoff'
): string {
  if (field === 'reason') return `Moving from ${fromLabel} to ${toLabel} requires a reason.`;
  return `Moving from ${fromLabel} to ${toLabel} requires a handoff note describing what was produced for the next role.`;
}

// Legal targets for one role, from the server's transition table.
// The server re-validates every attempt; this only shapes the dropdown.
// isTerminal decides whether Cancel is offered: the PM may cancel from
// any non-terminal state, under the ticket's own workflow.
export function transitionTargets(
  meta: LegalTransition[],
  status: string,
  role: string,
  isTerminal?: (status: string) => boolean
): LegalTransition[] {
  const terminal = isTerminal ? isTerminal(status) : TERMINAL_STATUSES.has(status);
  const out = meta.filter((t) => t.from === status && t.role === role);
  if (role === 'pm' && !terminal) {
    const cancel = meta.find((t) => t.kind === 'cancel' && t.role === 'pm');
    if (cancel) out.push(cancel);
  }
  return out;
}

// Role responsible for a state, from the workflow's transition
// table: the role of the first outgoing transition, the same
// derivation the server uses for the roles map
// (stateMachine.builtinRolesFor). The detail view uses it for the
// Claim button, which the transition table itself cannot offer — a
// claim is an assignment, not a transition (ticket c1ff08e3).
export function roleForState(meta: LegalTransition[], status: string): string | null {
  const rule = meta.find((t) => t.from === status);
  return rule ? rule.role : null;
}

// Whether a state waits on an answer rather than on someone picking
// work up: it is a target of clarify transitions and of no other
// kind. The server computes the same rule from the definition
// (ticket c1ff08e3); clarification tickets are never claimable.
export function isClarificationState(meta: LegalTransition[], status: string): boolean {
  let clarifiesIn = false;
  let otherIn = false;
  for (const t of meta) {
    if (t.to !== status) continue;
    if (t.kind === 'clarify') clarifiesIn = true;
    else otherIn = true;
  }
  return clarifiesIn && !otherIn;
}

// Union of legal targets across all roles the user holds.
export function targetsForUser(
  meta: LegalTransition[],
  status: string,
  user: User,
  isTerminal?: (status: string) => boolean
): LegalTransition[] {
  const byTo = new Map<string, LegalTransition>();
  for (const role of user.roles) {
    for (const t of transitionTargets(meta, status, role, isTerminal)) {
      if (!byTo.has(t.to)) byTo.set(t.to, t);
    }
  }
  return [...byTo.values()];
}

// Transition kinds the state machine editor offers (server
// EDITABLE_KINDS, design doc ch. 15). 'return' sends a ticket back
// for rework with a reason; 'clarify' asks a question with a reason.
export const WORKFLOW_KINDS = ['forward', 'backward', 'pickup', 'clarify', 'return'];

export const KIND_LABELS: Record<string, string> = {
  forward: 'Forward',
  backward: 'Backward',
  pickup: 'Pickup',
  clarify: 'Clarify',
  return: 'Return',
};

// Derive a state code from a label: lowercase snake_case, the
// convention the server enforces. The editor offers it as a one-click
// fill; the code field stays editable.
export function slugStateCode(label: string): string {
  return label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

// Projects (ticket a4fdfbd1, UI&UX prototype "Projects redesign —
// recommendations"): the list is the page — project cards with
// labelled counts and an amber waiting/stalled signal; creation behind
// a "+ New project" action; the one-time keys in their own success
// panel. These pure helpers are the single source for that layout;
// ProjectsPanel renders from them and the server tests exercise them
// directly.

export interface ProjectAttention {
  waiting: number;
  stalled: number;
}

// Per-project attention rollup, keyed by project id: waiting is the
// pending bucket (requirement, pending_*, needs_* — tickets waiting on
// someone), stalled is the Gantt stall rule (isStalledTicket, 6h in a
// working state). Computed client-side from GET /api/tickets, the same
// unfiltered load the Dashboard uses — no new endpoint. Tickets with
// no project have no card, so they are skipped.
export function countProjectAttention(
  tickets: Ticket[],
  workflowById?: Map<string, Workflow>,
  now: number = Date.now()
): Record<string, ProjectAttention> {
  const out: Record<string, ProjectAttention> = {};
  for (const t of tickets) {
    if (!t.project_id) continue;
    const entry = out[t.project_id] || (out[t.project_id] = { waiting: 0, stalled: 0 });
    const workflow = workflowById && t.workflow_id ? workflowById.get(t.workflow_id) : undefined;
    if (statusBucketFor(workflow, t.status, terminalFlagOf(t)) === 'pending') entry.waiting += 1;
    if (isStalledTicket(t, workflow, now)) entry.stalled += 1;
  }
  return out;
}

// Name-substring filter, case-insensitive; an empty query keeps all.
export function filterProjectsByName(projects: Project[], query: string): Project[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...projects];
  return projects.filter((p) => p.name.toLowerCase().includes(q));
}

// Project slug preview: the same rule the server uses for role agent
// usernames (<project-slug>-<role>).
export function slugifyProjectName(name: string): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return slug || 'project';
}

// Role-agent preview usernames for an external project, in flow order:
// "<slug>-<role>" per role. Rendering (chips) is the panel's job.
export function previewAgentUsernames(projectName: string, roles: string[]): string[] {
  const slug = slugifyProjectName(projectName.trim() || 'project');
  return roles.map((r) => `${slug}-${r}`);
}

// Admin API keys (ticket 76dd7642, UI&UX prototype "Admin - API keys
// redesign — interactive prototype"): an overview strip across all
// users before the picker, agents first in the picker with search,
// filter chips, status pills, a prefilled key name, inline revoke
// confirmation, and a one-time key panel that only closes once the
// admin confirms the key is saved. These pure helpers are the single
// source for that layout; AdminApiKeys renders from them and the
// server tests exercise them directly.

export interface ApiKeyOverview {
  total: number;
  active: number;
  revoked: number;
  neverUsed: number;
}

// Overview counts across all keys: active is any key not revoked,
// never-used is an active key with no last use (a revoked key that
// was never used is counted as revoked, not as never-used).
export function countApiKeyOverview(keys: ApiKey[]): ApiKeyOverview {
  let active = 0;
  let revoked = 0;
  let neverUsed = 0;
  for (const k of keys) {
    if (k.revoked_at) {
      revoked += 1;
    } else {
      active += 1;
      if (!k.last_used_at) neverUsed += 1;
    }
  }
  return { total: keys.length, active, revoked, neverUsed };
}

export type ApiKeyFilter = 'all' | 'active' | 'never' | 'revoked';

// The filter chips above the table, for the selected user's keys.
// 'never' follows the prototype: any key with no last use, revoked
// or not. The "Never used" pill is stricter (see AdminApiKeys): it
// only renders for active keys with no last use.
export function filterApiKeys(keys: ApiKey[], filter: ApiKeyFilter): ApiKey[] {
  if (filter === 'active') return keys.filter((k) => !k.revoked_at);
  if (filter === 'revoked') return keys.filter((k) => !!k.revoked_at);
  if (filter === 'never') return keys.filter((k) => !k.last_used_at);
  return [...keys];
}

// Agents first in the user picker, humans after (rows written before
// migration 019 carry no kind; they count as human, as in
// AdminUsers). Stable within each group: no reordering beyond the
// agent/human split.
export function sortUsersAgentsFirst(users: User[]): User[] {
  const agents = users.filter((u) => u.kind === 'agent');
  const humans = users.filter((u) => u.kind !== 'agent');
  return [...agents, ...humans];
}

// User search: display name or username, case-insensitive substring;
// an empty query keeps all.
export function filterUsersByName(users: User[], query: string): User[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...users];
  return users.filter((u) =>
    (u.display_name || '').toLowerCase().includes(q) ||
    u.username.toLowerCase().includes(q)
  );
}

// The new-key name prefill: "<username> duty check — <MM-DD>", e.g.
// "leader duty check — 11-14". The caller passes the date so tests
// can pin it; the component passes today.
export function apiKeyNamePrefill(username: string, now: Date = new Date()): string {
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${username} duty check — ${month}-${day}`;
}

// Documents redesign (ticket b2d67623, design doc ch. 30): the filing
// cabinet is grouped by category, not a flat table with a category
// column. The chips, the grouping and the search are all client-side
// over the documents the panel already loaded — switching a chip or
// typing a query costs no request.

export interface DocumentGroup {
  categoryId: string;
  name: string;
  docs: DocumentItem[];
}

// Title pairing for one delivery, one row (ticket 6df4ba74,
// design doc ch. 34): UI&UX files a delivery as two documents —
// "<X> — interactive prototype" and a build plan. The plan was
// filed as "<X> — recommendations" at first and as "<X> — plan"
// before that; both suffixes are build plans. The plan title
// suffixes and the prototype title suffix are the pairing key: a
// plan pairs to the prototype with the same stem, in the same
// project. The same suffixes drive the migration 023 backfill
// (in SQL there) and the unpaired-plan marker below.
export const PLAN_TITLE_SUFFIXES = [' — recommendations', ' — plan'];
export const PROTOTYPE_TITLE_SUFFIX = ' — interactive prototype';

// A build-plan title is one ending in a plan suffix. Anything else
// — including a prototype title — is not a plan.
export function isPlanTitle(title: string): boolean {
  return PLAN_TITLE_SUFFIXES.some((suffix) => title.endsWith(suffix));
}

// The prototype title a plan pairs to, or null when the title is not
// a plan title.
export function expectedPrototypeTitle(planTitle: string): string | null {
  const suffix = PLAN_TITLE_SUFFIXES.find((s) => planTitle.endsWith(s));
  if (!suffix) return null;
  return planTitle.slice(0, planTitle.length - suffix.length) + PROTOTYPE_TITLE_SUFFIX;
}

// The plans in a loaded list that have no prototype: a plan title
// with no parent (attached plans never reach the list, so they never
// need a marker) and no document in the same project carrying the
// expected prototype title. They stay visible with a "Plan — no
// prototype" marker until an admin pairs or deletes them.
export function unpairedPlanIds(documents: DocumentItem[]): Set<string> {
  const unpaired = new Set<string>();
  for (const doc of documents) {
    if (!isPlanTitle(doc.title) || doc.parent_document_id) continue;
    const expected = expectedPrototypeTitle(doc.title);
    const paired = documents.some(
      (d) =>
        d.id !== doc.id &&
        d.title === expected &&
        (d.project_id || null) === (doc.project_id || null) &&
        !d.parent_document_id,
    );
    if (!paired) unpaired.add(doc.id);
  }
  return unpaired;
}

// How many loaded documents sit in each category (by category_id).
// Categories with no documents are absent; the chip row reads them
// with `?? 0`.
export function countDocumentsByCategory(documents: DocumentItem[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const doc of documents) {
    counts[doc.category_id] = (counts[doc.category_id] || 0) + 1;
  }
  return counts;
}

// Group the visible documents under their categories, in the order
// the categories arrive (the server sorts them by name, so Prototype
// leads). Only categories with at least one visible document get a
// group; documents whose category_id is not in the list fall into a
// trailing '—' group so they are never silently dropped.
export function groupDocumentsByCategory(
  documents: DocumentItem[],
  categories: DocumentCategory[],
): DocumentGroup[] {
  const groups: DocumentGroup[] = [];
  for (const category of categories) {
    const docs = documents.filter((d) => d.category_id === category.id);
    if (docs.length > 0) {
      groups.push({ categoryId: category.id, name: category.name, docs });
    }
  }
  const known = new Set(categories.map((c) => c.id));
  const unknown = documents.filter((d) => !known.has(d.category_id));
  if (unknown.length > 0) {
    groups.push({ categoryId: '__unknown', name: '—', docs: unknown });
  }
  return groups;
}

// Title substring, case-insensitive, client-side; an empty query
// matches everything.
export function filterDocumentsByTitle(documents: DocumentItem[], query: string): DocumentItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return documents;
  return documents.filter((d) => d.title.toLowerCase().includes(q));
}

// The list the page shows: category filter first ('all' keeps every
// category), then the title search.
export function visibleDocuments(
  documents: DocumentItem[],
  categoryId: string,
  query: string,
): DocumentItem[] {
  const byCategory = categoryId === 'all'
    ? documents
    : documents.filter((d) => d.category_id === categoryId);
  return filterDocumentsByTitle(byCategory, query);
}

// New ticket form (ticket 31fccba3): the description is three guided
// fields, composed into one description on submit; the form validates
// inline before posting.

// Compose the description from the guided fields: only the filled
// parts, in Goal / Scope / Done-when order, blank line between parts.
export function composeTicketDescription(goal: string, scope: string, done: string): string {
  const parts: string[] = [];
  if (goal.trim()) parts.push('Goal: ' + goal.trim());
  if (scope.trim()) parts.push('Scope: ' + scope.trim());
  if (done.trim()) parts.push('Done when: ' + done.trim());
  return parts.join('\n\n');
}

// Inline validation for the New ticket form: title and goal are
// required. Returns one message per missing field, keyed by field.
export function validateNewTicket(title: string, goal: string): { title?: string; goal?: string } {
  const errors: { title?: string; goal?: string } = {};
  if (!title.trim()) errors.title = 'Give the ticket a title — it is what every role sees first.';
  if (!goal.trim()) errors.goal = 'Say what the goal is — the Leader decomposes from this.';
  return errors;
}

// The workflow a ticket lands on when the workflow select is left
// empty: the project's chosen workflow by name, or the built-in flow
// when the ticket is uncategorized or the project chose none.
export function chosenWorkflowLabel(projectId: string, projects: Project[], workflows: Workflow[]): string {
  if (!projectId) return 'the built-in flow (14 states)';
  const project = projects.find((p) => p.id === projectId);
  const chosen = project?.workflow_id ? workflows.find((w) => w.id === project.workflow_id) : undefined;
  return chosen ? chosen.name : 'the built-in flow (14 states)';
}

// The workflows a Project includes (ticket 0dec4b81, S3): the ones
// it owns plus its chosen workflow — the same definition the server
// provisions and pins. Uncategorized has none.
export function includedWorkflows(projectId: string, projects: Project[], workflows: Workflow[]): Workflow[] {
  if (!projectId) return [];
  const project = projects.find((p) => p.id === projectId);
  if (!project) return [];
  return workflows.filter((w) => w.project_id === projectId || (project.workflow_id && w.id === project.workflow_id));
}

// A multi-workflow Project requires explicit workflow selection at
// ticket creation (ticket 0dec4b81, S3): the server rejects an
// ambiguous creation, so the form must ask instead of defaulting.
export function workflowSelectionRequired(projectId: string, projects: Project[], workflows: Workflow[]): boolean {
  return includedWorkflows(projectId, projects, workflows).length > 1;
}
