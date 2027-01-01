// Why a ticket cannot be claimed yet (ticket d9f355b4): null when
// sequencing and files do not block it. The message is human-readable
// and names the blockers; blocking carries the ticket ids (and the
// overlapping files, for a file conflict) for API callers.
export interface ClaimBlocked {
  error: 'dependency_unmet' | 'file_conflict';
  message: string;
  blocking: Array<{ id: string; status: string; files?: string[] }>;
}

export interface Ticket {
  id: string;
  title: string;
  source: string;
  status: string;
  creator_id: string;
  assignee_id: string | null;
  developer_id: string | null;
  description: string;
  project_id: string | null;
  // The Workspace the ticket belongs to (ticket f9f34724, S1);
  // null means legacy-unscoped. Optional so older payloads
  // type-check. The TicketList Workspace filter (ticket 119cbdf3,
  // S4) reads it client-side.
  workspace_id?: string | null;
  // The workflow the ticket follows (design doc ch. 15); null means
  // the built-in 14-state development flow.
  workflow_id: string | null;
  // The published workflow version the ticket was created under
  // (ticket 0dec4b81, S3); null for built-in-flow tickets and rows
  // written before versioning. Optional so older payloads type-check.
  workflow_version_id?: string | null;
  created_at: string;
  updated_at: string;
  // Task progress (ticket 0ae37c3b, design doc ch. 38): completed /
  // total Tasks on the ticket, computed server-side; 0/0 when the
  // ticket has no Tasks. Optional so older payloads still type-check.
  task_completed?: number;
  task_total?: number;
  // The plan (ticket d9f355b4): which tickets this one depends on
  // and which files it will touch, declared by the Leader at
  // decomposition. Optional so older payloads still type-check.
  depends_on?: string[];
  files?: string[];
  // Why this ticket cannot be claimed yet (ticket d9f355b4): null
  // when sequencing and files do not block it. Attached by the list,
  // queue and detail endpoints.
  claim_blocked?: ClaimBlocked | null;
  // Waiting condition (ticket 8e8d615a): who or what the ticket
  // waits for, orthogonal to status. null/absent means not waiting
  // on anything in particular. waiting_reason is required whenever
  // waiting_on is set; waiting_since stamps the set/change.
  waiting_on?: WaitingOn | null;
  waiting_reason?: string | null;
  waiting_since?: string | null;
}

// Who or what a ticket waits for (ticket 8e8d615a): another agent,
// the human owner, or something outside Relay entirely.
export type WaitingOn = 'agent' | 'dylan' | 'external';

export const WAITING_LABELS: Record<WaitingOn, string> = {
  agent: 'Agent',
  dylan: 'Dylan',
  external: 'External',
};

// "Waiting: Dylan" badge text, or null when not waiting.
export function waitingBadgeText(ticket: Ticket): string | null {
  return ticket.waiting_on ? `Waiting: ${WAITING_LABELS[ticket.waiting_on]}` : null;
}

// How long the ticket has waited, compact ("5m", "2h 15m", "3d 4h"),
// or null when there is no waiting_since to measure from.
export function waitingDurationText(ticket: Ticket, now: Date = new Date()): string | null {
  if (!ticket.waiting_on || !ticket.waiting_since) return null;
  const minutes = Math.max(0, Math.floor((now.getTime() - new Date(ticket.waiting_since).getTime()) / 60000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 ? `${hours}h ${minutes % 60}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  return hours % 24 ? `${days}d ${hours % 24}h` : `${days}d`;
}

// A Task under a ticket (ticket 0ae37c3b, design doc ch. 38): a
// leader's decomposition of a ticket into smaller pieces engineers
// and agents complete independently. Statuses are Pending /
// In Progress / Completed; sort_order is server-assigned.
export interface Task {
  id: string;
  ticket_id: string;
  title: string;
  status: string;
  sort_order: number;
  created_by: string;
  created_at: string;
  updated_at: string;
}

// A project (Project view): a formal list every ticket belongs to, or
// null on a ticket means uncategorized. ticket_count and agent_count
// are present on the list response only. type is 'internal' or
// 'external' (ticket 0f26169c): external projects are created together
// with one role agent per role in the configured flow. workflow_id is
// the project's chosen workflow (design doc ch. 19); null means the
// project has chosen none. onboarding_mode is 'platform' or
// 'one-agent' (ticket 20559c3f): 'platform' is the original shown-once
// key flow, 'one-agent' is the split-chatroom flow, where the
// onboarding document carries the chatroom-handoff section instead.
export interface Project {
  id: string;
  name: string;
  description: string;
  type: string;
  onboarding_mode: string;
  workflow_id: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
  ticket_count?: number;
  agent_count?: number;
}

// A workflow (design doc ch. 14/15, ch. 19): a named mapping of every
// ticket state to the role responsible for it, plus a responsibilities
// sentence per state — and, since the state machine editor (ch. 15),
// the states and transitions themselves. project_id null means a
// Global workflow, visible to every project and usable by any of
// them. There is no default workflow: a project chooses its workflow
// (Project.workflow_id), and a workflow with no project is simply Global.
export interface WorkflowState {
  code: string;
  label: string;
  sort_order: number;
  is_start: boolean;
  is_terminal: boolean;
}

export interface WorkflowTransition {
  from: string;
  to: string;
  role: string;
  requiresReason: boolean;
  requiresHandoff: boolean;
  // Ticket 2678b0e6: optional — definitions stored before the flag
  // existed omit it and read as false.
  requiresWaiting?: boolean;
  kind: string;
  selfCheck: boolean;
  // Ticket e9b1d134: optional per-transition actor role — the only
  // role that may perform this transition. Absent or null means the
  // derived source-state role decides, as before.
  actorRole?: string | null;
  // Ticket 443c1ca1: optional gate history — {from, to} pairs that
  // must appear in the ticket's applied history (after the most
  // recent return) before this transition may execute. Absent or
  // empty means ungated, as before.
  requiresHistory?: { from: string; to: string }[];
}

export interface Workflow {
  id: string | null;
  project_id: string | null;
  name: string;
  // The latest published version number (ticket 0dec4b81, S3),
  // present on create/update responses.
  version?: number | null;
  roles: Record<string, { role: string | null; responsibilities: string }>;
  states: WorkflowState[];
  transitions: WorkflowTransition[];
  created_by: string | null;
  created_at: string | null;
  updated_at: string | null;
}

// One published workflow version (ticket 0dec4b81, S3): the full
// definition snapshot a Workspace pin or a ticket snapshot names.
export interface WorkflowVersion {
  id: string;
  workflow_id: string;
  version: number;
  definition: {
    states: WorkflowState[];
    transitions: WorkflowTransition[];
    roles: Workflow['roles'];
  };
  published_at: string;
  published_by: string | null;
}

// A Workspace's pin for one included workflow (ticket 0dec4b81, S3).
export interface WorkspaceWorkflowPin {
  workspace_id: string;
  workflow_id: string;
  workflow_version_id: string;
  version: number | null;
}

// A Workspace the caller belongs to (ticket 119cbdf3, S4): the
// management list and the TicketList filter source. The API only
// ever returns the caller's own Workspaces — a Workspace they do
// not belong to is indistinguishable from nonexistent. can_manage
// is the server-computed management gate (Admin member, or member
// holding a PM assignment in the Workspace); the UI renders
// controls from it but the server re-checks every mutation.
export interface WorkspaceSummary {
  id: string;
  project_id: string;
  project_name?: string | null;
  name: string;
  is_default: boolean;
  created_by?: string | null;
  created_at?: string;
  updated_at?: string;
  can_manage: boolean;
  // False only for a Workspace an admin session lists under
  // read-only oversight without belonging to it (ticket
  // 26fed9ef); absent on older payloads, treat as member.
  is_member?: boolean;
}

export interface WorkspaceMember {
  user_id: string;
  username: string;
  display_name: string | null;
  kind: string;
  roles: string[];
  is_active: boolean;
  joined_at: string | null;
}

export interface WorkspaceAssignment {
  workflow_id: string;
  user_id: string;
  role: string;
}

// One included workflow of a Workspace with the slot roles of the
// definition it pins (ticket 119cbdf3, S4).
export interface WorkspaceWorkflowSlots {
  workflow_id: string;
  name: string;
  pinned_version: number | null;
  roles: string[];
}

export interface WorkspaceDetail {
  workspace: WorkspaceSummary;
  members: WorkspaceMember[];
  assignments: WorkspaceAssignment[];
  workflows: WorkspaceWorkflowSlots[];
  pins: WorkspaceWorkflowPin[];
  keys: ApiKey[];
}

// One-click slot provisioning (ticket 9f8086c9): the shown-once
// package a session manager receives after provisioning every
// unfilled role slot of a Workspace. Full keys exist only in this
// response; list/detail keep serving prefixes only. onboarding is
// null for internal Projects (onboarding documents are an
// external-Project surface).
export interface ProvisionedSlot {
  user_id: string;
  username: string;
  display_name: string | null;
  workflow_id: string;
  workflow_name: string;
  role: string;
  key: string;
  onboarding: {
    markdown: string;
    generated_at: string;
    chat_room: string;
    prompt_bundle: { markdown: string; generated_at: string; base_url: string };
  } | null;
}

export interface SkippedSlot {
  workflow_id: string;
  workflow_name: string;
  role: string;
  held_by: string;
}

export interface ProvisionSlotsResult {
  workspace: WorkspaceSummary;
  provisioned: ProvisionedSlot[];
  skipped: SkippedSlot[];
  package_markdown: string;
  generated_at: string;
}

// A built-in example workflow for the editor's one-click templates
// (design doc ch. 15): the same shape as a Workflow, but without the
// stored row fields. The single source is server/workflowExamples.js,
// served by GET /api/workflow-examples.
export interface WorkflowTemplate {
  name: string;
  states: WorkflowState[];
  transitions: WorkflowTransition[];
  roles: Workflow['roles'];
}

export interface Transition {
  id: string;
  ticket_id: string;
  actor_id: string;
  actor_role: string;
  from_status: string | null;
  to_status: string;
  reason: string;
  handoff: string;
  // Artifacts attached to the transition: plain strings (the web UI
  // sends one per line) or artifact objects (agents attach objects);
  // the server stores both in the JSONB array (ticket 390f717f).
  artifacts: Array<string | Record<string, unknown>>;
  result: string;
  created_at: string;
}

export interface TicketWithHistory extends Ticket {
  transitions: Transition[];
}

// A ticket waiting to be claimed, with the transition the caller would
// take next (Phase 2 claim queue). Plain ticket lists do not carry the
// field, so it is optional.
export interface QueueEntry extends Ticket {
  next_transition?: {
    to: string;
    role: string;
    kind: string;
    requires_reason: boolean;
    requires_handoff: boolean;
  } | null;
}

export interface LegalTransition {
  from: string | null;
  to: string;
  role: string;
  requiresReason: boolean;
  requiresHandoff: boolean;
  selfCheck: boolean;
  kind: string;
  // Ticket e9b1d134: present only when the transition restricts its
  // actor to one role ahead of the derived source-state role.
  actorRole?: string | null;
  // Ticket 443c1ca1: present only when the transition is gated on
  // prior history pairs.
  requiresHistory?: { from: string; to: string }[];
}

// A document filed in the platform (design doc ch. 17): title,
// category and markdown content, stored in the database. `source`
// records where it came from ('manual' in v1 — there is no
// auto-generation to collect from yet). Download renders the stored
// content as a .md file; the list carries the content too, so the
// panel can show it without a second request.
export interface DocumentCategory {
  id: string;
  name: string;
  created_by: string | null;
  created_at: string;
}

export interface DocumentItem {
  id: string;
  project_id: string | null;
  category_id: string;
  title: string;
  content: string;
  source: string;
  created_by: string;
  created_at: string;
  updated_at: string;
  // Implementation link (ticket b14207c5): the ticket implementing
  // this prototype, and its derived status — 'implemented' when the
  // ticket is delivered, 'in_progress' while it is open, null when
  // there is no (live) link. The server attaches both on every read.
  implementation_ticket_id: string | null;
  implementation_status: 'implemented' | 'in_progress' | null;
  // Build-plan pairing (ticket 6df4ba74): a plan document points at
  // its prototype through parent_document_id (null for a prototype
  // and for every other document); the server attaches the plan's id
  // and title to the prototype row as attached_plan — title only, the
  // plan's content is never sent in the list — null when the
  // prototype has no plan. The server attaches both on every read.
  parent_document_id: string | null;
  attached_plan: { id: string; title: string } | null;
}

// Public directory entry (ticket 978e4721): the ticket detail page
// resolves user ids to display names. Only the three display fields —
// no roles, no key status.
export interface PublicUser {
  id: string;
  username: string;
  display_name: string;
}

export interface User {
  id: string;
  username: string;
  display_name: string;
  roles: string[];
  // 'human' or 'agent' (ticket 0f26169c): humans sign in with a
  // password and never have an API key; agents sign in with an API
  // key only and have no password.
  kind: string;
  // The project the account is assigned to (Agent assignment): null
  // means unassigned, i.e. the account sees all projects.
  project_id: string | null;
  // API key status, for agent accounts only (null for humans):
  // whether an active key exists, and when a key was last used.
  key_status?: { has_active_key: boolean; last_used_at: string | null } | null;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

// One role agent created with an external project: the account, its
// API key (full key, shown exactly once, here) and its onboarding
// package (live document plus chat-room recommendation, and the
// project prompt bundle — ticket 883eee58 — shared by every role
// agent of the project).
export interface RoleAgent {
  user: User;
  key: string;
  onboarding: {
    markdown: string;
    generated_at: string;
    chat_room: string;
    prompt_bundle: { markdown: string; generated_at: string; base_url: string };
  };
}

export interface ProjectCreation {
  project: Project;
  agents: RoleAgent[];
}

// The onboarding package for one role agent of an external project
// (ticket 0f26169c): the agent, its active API key masked (the full
// key was shown exactly once at creation and is never stored), the
// live onboarding document, the project prompt bundle (ticket
// 883eee58 — the whole project context in one shareable document,
// same bundle for every role agent), and the chat-room recommendation.
export interface OnboardingPackage {
  project: { id: string; name: string; type: string };
  role: string;
  role_label: string;
  workflow_name: string;
  // The addressed workflow and its pinned version (ticket 0dec4b81, S3).
  workflow_id?: string | null;
  workflow_version?: number | null;
  agent: User;
  key: {
    id: string;
    user_id: string;
    name: string;
    key_prefix: string;
    masked: string;
    created_at: string;
    last_used_at: string | null;
    revoked_at: string | null;
  } | null;
  document: { markdown: string; generated_at: string };
  prompt_bundle: { markdown: string; generated_at: string; base_url: string };
  chat_room: string;
  states: { code: string; label: string; responsibilities: string }[];
}

export interface AuthStatus {
  setup_required: boolean;
}

export interface LoginResponse {
  token: string;
  user: User;
  expires_at: string;
}

export interface AdminOverview {
  users: { count: number; list: User[] };
  // terminalStatuses: the status codes that are terminal in the
  // visible tickets' pinned workflow definitions (plus the built-in
  // terminals and the universal cancelled), so the status bars group
  // published/feedback as Done, not Active (ticket 9d47da27).
  tickets: { total: number; byStatus: Record<string, number>; terminalStatuses: string[] };
  transitions: { total: number; recent: Transition[] };
  onboarding_sync: {
    projects: {
      project: { id: string; name: string };
      version: string | null;
      stale: {
        user_id: string;
        username: string | null;
        role: string;
        synced_version: string | null;
        synced_at: string | null;
        stale: boolean;
      }[];
      counts: { total: number; stale: number; current: number; never_recorded: number };
    }[];
  };
  db: { ok: boolean };
}

// An API key as the API ever shows it: no hash, and no full key except in
// the single create response (where `key` is present, exactly once).
// created_by is the acting admin who issued or rotated the key (ticket
// 46af7899); created_by_name is that admin's display name, resolved by
// the per-user key list — null on old rows or when the issuer is gone,
// which the key pages render as "unknown".
export interface ApiKey {
  id: string;
  user_id: string;
  name: string;
  key_prefix: string;
  // The Workspace the key is scoped to (ticket f9f34724, S1);
  // null means legacy-unscoped.
  workspace_id?: string | null;
  created_by: string | null;
  created_by_name: string | null;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
  key?: string;
}

const TOKEN_KEY = 'relay_token';

let unauthorizedHandler: (() => void) | null = null;

// Called when the server answers 401 (expired or revoked session): the
// app switches back to the login screen.
export function onUnauthorized(fn: () => void) {
  unauthorizedHandler = fn;
}

export function getToken(): string | null {
  return localStorage.getItem(TOKEN_KEY);
}

export function setToken(token: string | null) {
  if (token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
}

export class ApiError extends Error {
  status: number;
  // The structured block (ticket 09495bf3): a 403 dependency_unmet /
  // file_conflict carries which tickets and files stand in the way,
  // so the UI can show the same blocked reason the claim path shows
  // instead of only the message text. Undefined for other errors.
  blocking?: ClaimBlocked['blocking'];
  constructor(status: number, message: string, blocking?: ClaimBlocked['blocking']) {
    super(message);
    this.status = status;
    this.blocking = blocking;
  }
}

async function request<T>(path: string, options?: RequestInit): Promise<T> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const token = getToken();
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const res = await fetch(path, { ...options, headers });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) {
    setToken(null);
    if (unauthorizedHandler) unauthorizedHandler();
    throw new ApiError(401, (data as { message?: string }).message || 'Session expired. Please log in again.');
  }
  if (!res.ok) {
    throw new ApiError(
      res.status,
      (data as { message?: string }).message || `Request failed: ${res.status}`,
      (data as { blocking?: ClaimBlocked['blocking'] }).blocking
    );
  }
  return data as T;
}

export const api = {
  health: () => request<{ status: string; service: string }>('/api/health'),
  authStatus: () => request<AuthStatus>('/api/auth/status'),
  setup: (payload: { username: string; password: string; display_name: string }) =>
    request<User>('/api/auth/setup', { method: 'POST', body: JSON.stringify(payload) }),
  login: (payload: { username: string; password: string }) =>
    request<LoginResponse>('/api/auth/login', { method: 'POST', body: JSON.stringify(payload) }),
  logout: () => request<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }),
  me: () => request<User>('/api/auth/me'),
  metaTransitions: (workflowId?: string | null, workflowVersionId?: string | null) => {
    const params = new URLSearchParams();
    if (workflowId) params.set('workflow_id', workflowId);
    if (workflowVersionId) params.set('workflow_version_id', workflowVersionId);
    const qs = params.toString();
    return request<LegalTransition[]>(qs ? `/api/meta/transitions?${qs}` : '/api/meta/transitions');
  },
  listTickets: (status?: string, projectId?: string, waitingOn?: string) => {
    const params = new URLSearchParams();
    if (status) params.set('status', status);
    if (projectId) params.set('project_id', projectId);
    if (waitingOn) params.set('waiting_on', waitingOn);
    const qs = params.toString();
    return request<Ticket[]>(qs ? `/api/tickets?${qs}` : '/api/tickets');
  },
  getTicket: (id: string) => request<TicketWithHistory>(`/api/tickets/${encodeURIComponent(id)}`),
  // Creation requires a resolvable project (ticket c9765876): the
  // client refuses to post a project-less create at all — the
  // server answers the same shape 400 naming project_id, and an
  // uncategorized ticket could be unreadable to its creator.
  createTicket: (payload: { title: string; description: string; source: string; project_id?: string | null; workflow_id?: string | null; workspace_id?: string | null; reason?: string; document_id?: string | null }) => {
    if (!payload.project_id && !payload.workspace_id) {
      return Promise.reject(new Error('Select a project before creating the ticket: project_id is required.'));
    }
    return request<Ticket>('/api/tickets', { method: 'POST', body: JSON.stringify(payload) });
  },
  transitionTicket: (
    id: string,
    payload: { to_status: string; reason: string; handoff: string; artifacts: string[]; waiting_on?: WaitingOn | null; waiting_reason?: string }
  ) =>
    request<{ ticket: Ticket; transition: Transition }>(
      `/api/tickets/${encodeURIComponent(id)}/transitions`,
      { method: 'POST', body: JSON.stringify(payload) }
    ),
  // Claim an unassigned ticket in place (ticket c1ff08e3): the caller
  // becomes the owner without the ticket moving state.
  claimTicket: (id: string) =>
    request<{ ticket: Ticket; transition: Transition }>(
      `/api/tickets/${encodeURIComponent(id)}/claim`,
      { method: 'POST' }
    ),
  // Set or clear the waiting condition (ticket 8e8d615a): a reason
  // is required when setting; waiting_on null clears. The server
  // enforces who may (assignee, state-owner role, PM, Leader).
  setTicketWaiting: (id: string, waitingOn: WaitingOn | null, reason?: string) =>
    request<Ticket>(`/api/tickets/${encodeURIComponent(id)}/waiting`, {
      method: 'PATCH',
      body: JSON.stringify({ waiting_on: waitingOn, reason }),
    }),
  assignTicketProject: (id: string, projectId: string | null) =>
    request<Ticket>(`/api/tickets/${encodeURIComponent(id)}/project`, {
      method: 'PATCH',
      body: JSON.stringify({ project_id: projectId }),
    }),
  // Tasks (ticket 0ae37c3b, design doc ch. 38): create / edit /
  // delete are leader-only, status updates are leader or engineer —
  // the server enforces it and answers 403 otherwise.
  listTasks: (ticketId: string) =>
    request<Task[]>(`/api/tickets/${encodeURIComponent(ticketId)}/tasks`),
  createTask: (ticketId: string, title: string) =>
    request<Task>(`/api/tickets/${encodeURIComponent(ticketId)}/tasks`, {
      method: 'POST',
      body: JSON.stringify({ title }),
    }),
  updateTask: (taskId: string, payload: { title?: string; status?: string }) =>
    request<Task>(`/api/tasks/${encodeURIComponent(taskId)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),
  deleteTask: (taskId: string) =>
    request<void>(`/api/tasks/${encodeURIComponent(taskId)}`, { method: 'DELETE' }),
  getQueue: (projectId?: string) =>
    request<QueueEntry[]>(projectId ? `/api/queue?project_id=${encodeURIComponent(projectId)}` : '/api/queue'),
  listProjects: () => request<Project[]>('/api/projects'),
  createProject: (payload: { name: string; description: string; type?: string; workflow_id?: string | null }) =>
    request<ProjectCreation>('/api/projects', { method: 'POST', body: JSON.stringify(payload) }),
  // Change a project's type (ticket e21dda61, admin-only): flipping to
  // external provisions the missing role agents, each with its API key
  // shown exactly once; flipping to internal keeps the agents and
  // their keys and stops external onboarding. Same-type flips are a
  // no-op returning the unchanged project with an empty agents list.
  updateProjectType: (id: string, type: string) =>
    request<ProjectCreation>(`/api/projects/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ type }),
    }),
  // Change a project's onboarding mode (ticket 20559c3f, admin-only):
  // 'platform' keeps the shown-once key flow, 'one-agent' switches
  // the onboarding document to the split-chatroom handoff section.
  // No agents are created or removed and no key is issued.
  updateProjectOnboardingMode: (id: string, mode: string) =>
    request<ProjectCreation>(`/api/projects/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ onboarding_mode: mode }),
    }),
  listDocumentCategories: () => request<DocumentCategory[]>('/api/document-categories'),
  createDocumentCategory: (name: string) =>
    request<DocumentCategory>('/api/document-categories', {
      method: 'POST',
      body: JSON.stringify({ name }),
    }),
  listDocuments: (projectId?: string, categoryId?: string) => {
    const params = new URLSearchParams();
    if (projectId) params.set('project_id', projectId);
    if (categoryId) params.set('category_id', categoryId);
    const qs = params.toString();
    return request<DocumentItem[]>(qs ? `/api/documents?${qs}` : '/api/documents');
  },
  getDocument: (id: string) => request<DocumentItem>(`/api/documents/${encodeURIComponent(id)}`),
  createDocument: (payload: { title: string; category_id: string; project_id?: string | null; content?: string; parent_document_id?: string | null }) =>
    request<DocumentItem>('/api/documents', { method: 'POST', body: JSON.stringify(payload) }),
  deleteDocument: (id: string) =>
    request<DocumentItem>(`/api/documents/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  // Download is a blob, not JSON, so it does not go through the JSON
  // request helper: the bearer token is sent the same way, and the
  // filename comes from the Content-Disposition header the server sets
  // (falling back to the document title).
  downloadDocument: async (doc: DocumentItem): Promise<{ blob: Blob; filename: string }> => {
    const headers: Record<string, string> = {};
    const token = getToken();
    if (token) headers['Authorization'] = `Bearer ${token}`;
    const res = await fetch(`/api/documents/${encodeURIComponent(doc.id)}/download`, { headers });
    if (res.status === 401) {
      setToken(null);
      if (unauthorizedHandler) unauthorizedHandler();
      throw new ApiError(401, 'Session expired. Please log in again.');
    }
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new ApiError(res.status, (data as { message?: string }).message || `Request failed: ${res.status}`);
    }
    const disposition = res.headers.get('Content-Disposition') || '';
    const m = disposition.match(/filename\*=UTF-8''([^;]+)/) || disposition.match(/filename="([^"]+)"/);
    const filename = m ? decodeURIComponent(m[1]) : `${doc.title}.md`;
    return { blob: await res.blob(), filename };
  },
  getProject: (id: string) => request<Project>(`/api/projects/${encodeURIComponent(id)}`),
  listWorkflows: (projectId?: string) => {
    const qs = projectId ? `?project_id=${encodeURIComponent(projectId)}` : '';
    return request<Workflow[]>(`/api/workflows${qs}`);
  },
  getWorkflow: (id: string) => request<Workflow>(`/api/workflows/${encodeURIComponent(id)}`),
  listWorkflowExamples: () => request<WorkflowTemplate[]>('/api/workflow-examples'),
  createWorkflow: (payload: { name: string; project_id?: string | null; roles: Workflow['roles']; states?: WorkflowState[]; transitions?: WorkflowTransition[] }) =>
    request<Workflow>('/api/workflows', { method: 'POST', body: JSON.stringify(payload) }),
  updateWorkflow: (id: string, payload: { name?: string; project_id?: string | null; roles?: Workflow['roles']; states?: WorkflowState[]; transitions?: WorkflowTransition[] }) =>
    request<Workflow>(`/api/workflows/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),
  deleteWorkflow: (id: string) =>
    request<Workflow>(`/api/workflows/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  getActiveWorkflow: (projectId: string) =>
    request<{ workflow: Workflow | null }>(
      `/api/projects/${encodeURIComponent(projectId)}/active-workflow`
    ),
  setActiveWorkflow: (projectId: string, workflowId: string | null) =>
    request<{ workflow: Workflow | null }>(
      `/api/projects/${encodeURIComponent(projectId)}/active-workflow`,
      { method: 'POST', body: JSON.stringify({ workflow_id: workflowId }) }
    ),
  adminOverview: () => request<AdminOverview>('/api/admin/overview'),
  // Public directory: any authenticated account may read it (ticket
  // 978e4721 — ticket detail name resolution).
  listUsers: () => request<PublicUser[]>('/api/users'),
  adminListUsers: () => request<User[]>('/api/admin/users'),
  adminCreateUser: (payload: { username: string; password?: string; display_name: string; roles: string[]; kind?: string }) =>
    request<User>('/api/admin/users', { method: 'POST', body: JSON.stringify(payload) }),
  // Create an agent account with its first API key. The response
  // carries the full key exactly once — copy it now.
  adminCreateAgent: (payload: { username: string; display_name: string; roles: string[]; project_id?: string | null }) =>
    request<{ user: User; key: string }>('/api/admin/users/agents', { method: 'POST', body: JSON.stringify(payload) }),
  adminUpdateUser: (id: string, payload: { display_name?: string; roles?: string[]; is_active?: boolean; kind?: string }) =>
    request<User>(`/api/admin/users/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),
  // Remove an account entirely (ticket c1ff08e3): the account row is
  // deleted, its API keys are revoked, its sessions are ended, and
  // its in-progress tickets return to the claimable queue.
  adminDeleteUser: (id: string) =>
    request<{ ok: boolean }>(`/api/admin/users/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  adminResetPassword: (id: string, password: string) =>
    request<{ ok: boolean }>(`/api/admin/users/${encodeURIComponent(id)}/reset-password`, {
      method: 'POST',
      body: JSON.stringify({ password }),
    }),
  // Assign an account to one project, or clear the assignment (null) so
  // the account sees all projects again.
  adminAssignUserProject: (id: string, projectId: string | null) =>
    request<User>(`/api/admin/users/${encodeURIComponent(id)}/project`, {
      method: 'PATCH',
      body: JSON.stringify({ project_id: projectId }),
    }),
  adminListApiKeys: (userId: string) =>
    request<ApiKey[]>(`/api/admin/users/${encodeURIComponent(userId)}/api-keys`),
  // Every key of every account (ticket 76dd7642): the Admin API keys
  // overview strip. Prefixes only, never full keys.
  adminListAllApiKeys: () => request<ApiKey[]>('/api/admin/api-keys'),
  adminCreateApiKey: (userId: string, name: string) =>
    request<ApiKey>(`/api/admin/users/${encodeURIComponent(userId)}/api-keys`, {
      method: 'POST',
      body: JSON.stringify({ name }),
    }),
  adminRevokeApiKey: (keyId: string) =>
    request<ApiKey>(`/api/admin/api-keys/${encodeURIComponent(keyId)}/revoke`, {
      method: 'POST',
    }),
  // workflowId addresses one included workflow's slot agent exactly
  // (ticket 876916d0): a role shared by several workflows has a
  // different agent per workflow, so key handling always passes it
  // when a workflow is chosen. Omitted keeps the legacy resolution
  // (unique carrier, else the server's default/404 posture).
  getOnboardingPackage: (projectId: string, role: string, workflowId?: string) =>
    request<OnboardingPackage>(
      `/api/admin/projects/${encodeURIComponent(projectId)}/onboarding/${encodeURIComponent(role)}${workflowId ? `?workflow_id=${encodeURIComponent(workflowId)}` : ''}`
    ),
  // Published versions of one workflow, oldest first (ticket
  // 0dec4b81, S3) — the pin-upgrade picker reads this.
  listWorkflowVersions: (workflowId: string) =>
    request<{ versions: WorkflowVersion[] }>(`/api/workflows/${encodeURIComponent(workflowId)}/versions`),
  // A Workspace's workflow pins, and the explicit upgrade that moves
  // one (ticket 0dec4b81, S3; Admin + membership server-side).
  listWorkspacePins: (projectId: string, workspaceId: string) =>
    request<{ pins: WorkspaceWorkflowPin[] }>(
      `/api/projects/${encodeURIComponent(projectId)}/workspaces/${encodeURIComponent(workspaceId)}/workflow-pins`
    ),
  upgradeWorkspacePin: (projectId: string, workspaceId: string, workflowId: string, workflowVersionId?: string) =>
    request<{ pin: WorkspaceWorkflowPin }>(
      `/api/projects/${encodeURIComponent(projectId)}/workspaces/${encodeURIComponent(workspaceId)}/workflow-pins`,
      {
        method: 'POST',
        body: JSON.stringify({ workflow_id: workflowId, workflow_version_id: workflowVersionId }),
      }
    ),
  // Workspace management (ticket 119cbdf3, S4): the caller's own
  // Workspaces, creation under a Project template, member and
  // role-slot management, and scoped keys shown exactly once.
  // Mutations are session-manager only server-side.
  listMyWorkspaces: () =>
    request<{ workspaces: WorkspaceSummary[] }>('/api/workspaces'),
  listProjectWorkspaces: (projectId: string) =>
    request<{ workspaces: WorkspaceSummary[] }>(
      `/api/projects/${encodeURIComponent(projectId)}/workspaces`
    ),
  createWorkspace: (projectId: string, name: string) =>
    request<{ workspace: WorkspaceSummary }>(
      `/api/projects/${encodeURIComponent(projectId)}/workspaces`,
      { method: 'POST', body: JSON.stringify({ name }) }
    ),
  getWorkspaceDetail: (projectId: string, workspaceId: string) =>
    request<WorkspaceDetail>(
      `/api/projects/${encodeURIComponent(projectId)}/workspaces/${encodeURIComponent(workspaceId)}`
    ),
  addWorkspaceMember: (projectId: string, workspaceId: string, userId: string) =>
    request<{ member: { user_id: string; username: string } }>(
      `/api/projects/${encodeURIComponent(projectId)}/workspaces/${encodeURIComponent(workspaceId)}/members`,
      { method: 'POST', body: JSON.stringify({ user_id: userId }) }
    ),
  removeWorkspaceMember: (projectId: string, workspaceId: string, userId: string) =>
    request<{ removed: boolean; revoked_keys: number }>(
      `/api/projects/${encodeURIComponent(projectId)}/workspaces/${encodeURIComponent(workspaceId)}/members/${encodeURIComponent(userId)}`,
      { method: 'DELETE' }
    ),
  assignWorkspaceRole: (projectId: string, workspaceId: string, userId: string, workflowId: string, role: string) =>
    request<{ assignment: WorkspaceAssignment & { workspace_id: string } }>(
      `/api/projects/${encodeURIComponent(projectId)}/workspaces/${encodeURIComponent(workspaceId)}/assignments`,
      { method: 'POST', body: JSON.stringify({ user_id: userId, workflow_id: workflowId, role }) }
    ),
  unassignWorkspaceRole: (projectId: string, workspaceId: string, userId: string, workflowId: string, role: string) =>
    request<{ removed: boolean }>(
      `/api/projects/${encodeURIComponent(projectId)}/workspaces/${encodeURIComponent(workspaceId)}/assignments`,
      { method: 'DELETE', body: JSON.stringify({ user_id: userId, workflow_id: workflowId, role }) }
    ),
  // Issue a Workspace-scoped key: the response carries the full
  // key exactly once — copy it now.
  issueWorkspaceKey: (projectId: string, workspaceId: string, userId: string, name?: string) =>
    request<{ key: ApiKey }>(
      `/api/projects/${encodeURIComponent(projectId)}/workspaces/${encodeURIComponent(workspaceId)}/keys`,
      { method: 'POST', body: JSON.stringify({ user_id: userId, name }) }
    ),
  revokeWorkspaceKey: (projectId: string, workspaceId: string, keyId: string) =>
    request<{ key: ApiKey }>(
      `/api/projects/${encodeURIComponent(projectId)}/workspaces/${encodeURIComponent(workspaceId)}/keys/${encodeURIComponent(keyId)}/revoke`,
      { method: 'POST' }
    ),
  // One-click slot provisioning (ticket 9f8086c9): provision every
  // unfilled role slot of the Workspace and return the shown-once
  // package (full keys + onboarding documents). Session-manager
  // only server-side; idempotent — staffed slots are skipped.
  provisionWorkspaceSlots: (projectId: string, workspaceId: string) =>
    request<ProvisionSlotsResult>(
      `/api/projects/${encodeURIComponent(projectId)}/workspaces/${encodeURIComponent(workspaceId)}/provision-slots`,
      { method: 'POST' }
    ),
  // Rotate a role agent's API key (ticket 3c34953d; workflowId is
  // the exact-slot addressing of ticket 876916d0, same value the
  // package load used): revokes the
  // agent's active key(s) and returns the fresh full key exactly
  // once — the panel shows it once with its own copy button, then
  // it is gone; rotating again is the only way to see a key.
  rotateOnboardingKey: (projectId: string, role: string, workflowId?: string) =>
    request<ApiKey>(
      `/api/admin/projects/${encodeURIComponent(projectId)}/onboarding/${encodeURIComponent(role)}/rotate-key${workflowId ? `?workflow_id=${encodeURIComponent(workflowId)}` : ''}`,
      { method: 'POST' }
    ),
};
