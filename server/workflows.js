// Relay workflow service: named workflows that map each ticket state to
// the agent role responsible for it (design doc ch. 14, ticket 3269ec1c),
// and — since ticket baebf8b7 (design doc ch. 15) — the full state
// machine of a workflow: its states and its transitions. A workflow
// row stores three JSONB columns: roles (state -> {role,
// responsibilities}), states (the state list) and transitions (the
// from -> to table). The built-in 14-state development flow is the
// definition in server/stateMachine.js (BUILTIN_DEFINITION); a ticket
// with no workflow follows it, so existing behaviour is unchanged.
//
// A workflow belongs to one project (project_id) or to no project:
// a Global workflow (project_id NULL) is visible to every project
// and may be chosen by any of them. There is no default workflow
// (design doc ch. 19, ticket 7c2fefc5): migration 020 dropped the
// is_default and is_active flags, and a project chooses its workflow
// instead of falling back to one — projects.workflow_id names the
// project's chosen workflow, and the active-workflow endpoints read
// and write that column. A project with no chosen workflow has none:
// new tickets on it need an explicit workflow (400 no_workflow).
// Since S3 (ticket 0dec4b81, design doc ch. 47) the chosen workflow
// is the template default only, a Project may include several
// workflows (owned plus chosen), and definitions are versioned:
// creation publishes version 1, a definition edit publishes the next
// version, Workspaces pin a version per included workflow, and
// tickets snapshot the version they were created under.
//
// Takes a `db` object with the same interface as server/database.js:
//   db.query(text, params) and db.withTransaction(fn).
// Tests inject an in-memory fake with that interface, so no live database
// is needed to test the service logic.
//
// Mutation is Admin only (ticket 9637f2e9): workflows live under
// Admin, and PM may read but not mutate.
//
// A transition's role is derived from its from-state's role in the
// roles map (ch. 15): the editor edits roles per state, and the server
// re-derives each transition's role from the roles map on save, so the
// two can never drift apart — except a backward transition (kind
// 'return' or 'backward'), whose role is set by the workflow designer
// and kept as passed in (ticket a0767724). A transition may also carry
// an explicit actorRole (ticket e9b1d134, ch. 57): the only role that
// may perform that one transition, ahead of the derived role — a skip
// transition out of an engineer-owned state can be PM-only. Absent or
// null actorRole keeps the derived-role behavior exactly. A transition
// may also carry requiresHistory (ticket 443c1ca1, ch. 58): gate
// {from, to} pairs that must appear in the ticket's applied history
// (after the most recent return) before the move may execute. A backward transition
// (kind 'backward' or 'return') must require a reason. 'cancelled' is
// the universal cancel target: it is terminal in every workflow even
// when it is not listed among the workflow's states, and a listed
// 'cancelled' state must be terminal.
const sm = require('./stateMachine');
const examples = require('./workflowExamples');
const workspaces = require('./workspaces');

// Built-in example workflows for the editor's one-click templates
// (design doc ch. 15): the single source of truth for the three
// example flows. Returned as a deep clone so callers cannot mutate
// the module's fixtures. The editor fetches them through
// GET /api/workflow-examples; the service tests use the same module.
function listWorkflowExamples() {
  return JSON.parse(JSON.stringify(examples.EXAMPLE_WORKFLOWS));
}

const WORKFLOW_ROLES = [...sm.ROLES];
const TERMINAL_STATUSES = [...sm.TERMINAL_STATUSES];

// State codes are lowercase snake_case identifiers, used as ticket
// statuses in the database (migration 012 removed the status CHECK, so
// the application is the only validator — keep the format strict).
const STATE_CODE_RE = /^[a-z][a-z0-9_]{0,63}$/;

// Transition kinds a workflow row may list. 'create' and 'cancel' are
// implicit rules (ch. 15) and are never stored in a workflow's
// transitions. 'return' is the built-in flow's backward kind; the
// editor offers forward / backward / pickup / clarify.
const EDITABLE_KINDS = ['forward', 'backward', 'pickup', 'clarify', 'return'];

// Cap on requiresHistory gate pairs per transition (ticket
// 443c1ca1): enough for every review gate in a flow, small enough
// that a definition cannot demand an unbounded history scan.
const MAX_REQUIRES_HISTORY = 10;

// Responsibilities text for the built-in flow. These sentences were
// written for ticket 3269ec1c (2026-11-12): no existing document or
// program states them; the design doc (ch. 14) records that they are new.
const BUILTIN_RESPONSIBILITIES = {
  requirement: 'Pick up the ticket and decompose it into a buildable plan, or return it for clarification.',
  decomposing: 'Break the requirement into sub-tasks and hand the plan to development. Set depends_on and files on each sub-task: sub-tasks whose file lists do not overlap may run in parallel; sub-tasks that overlap must be sequential — the later one depends_on the earlier one.',
  needs_clarification: 'Answer the open question and send the ticket back for decomposition.',
  pending_dev: 'Pick up the ticket and start development.',
  in_dev: 'Implement the plan, then hand it over for review with a handoff note.',
  pending_review: 'Pick up the ticket and review the implementation. For an interactive/UI ticket, check it carries a real-path evidence plan or results (browser click-through on the served origin, including in-app/SPA navigation) — static grep, build success, and HTML existence are not functional evidence.',
  in_review: 'Review the work; forward it to testing or return it to development. For an interactive/UI ticket, do not forward it without a real-path evidence plan or results; return it when they are absent.',
  pending_test: 'Pick up the ticket and start testing. For an interactive/UI ticket, plan the real-path click-through (served origin, in-app/SPA navigation to the feature, target device/browser, clipboard/permission paths where used).',
  in_test: 'Test the delivered work; forward it to deployment, return it to development, or raise an acceptance question. For an interactive/UI ticket, perform the real-path click-through and attach the filled tester acceptance checklist as evidence; return the ticket when real-path evidence is absent, and never present a known-unverified item to Dylan for first test — verify it first or escalate the blocker with an alternative verification proposal.',
  needs_acceptance_clarification: 'Answer the acceptance question and return the ticket to testing.',
  pending_deploy: 'Pick up the ticket and start deployment.',
  deploying: 'Deploy the work, or return it to testing on failure.',
  delivered: 'Terminal state. The work is delivered; no further action.',
  cancelled: 'Terminal state. The ticket was cancelled; no further action.',
};

// The built-in role map, derived from the state machine: for each state,
// the role of the first transition out of that state. Terminal states
// have no outgoing transition, so their role is null.
const BUILTIN_WORKFLOW_ROLES = {};
for (const status of sm.STATUSES) {
  const rule = sm.TRANSITIONS.find((t) => t.from === status);
  BUILTIN_WORKFLOW_ROLES[status] = {
    role: rule ? rule.role : null,
    responsibilities: BUILTIN_RESPONSIBILITIES[status],
  };
}

function asJson(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') {
    try {
      return JSON.parse(value);
    } catch {
      return null;
    }
  }
  return value;
}

function asRolesMap(value) {
  return asJson(value);
}

function asStates(value) {
  const parsed = asJson(value);
  return Array.isArray(parsed) ? parsed : null;
}

function asTransitions(value) {
  const parsed = asJson(value);
  return Array.isArray(parsed) ? parsed : null;
}

function normalizeWorkflow(row) {
  if (!row) return null;
  return {
    ...row,
    roles: asRolesMap(row.roles),
    states: asStates(row.states),
    transitions: asTransitions(row.transitions),
  };
}

// The roles a workflow needs one agent each for: the distinct
// non-null roles in its roles map, in the workflow's state order
// (terminal states have role null and contribute nothing), plus any
// per-transition actorRole (ticket e9b1d134) no state owner already
// covers — that role must hold a slot assignment or the scoped gate
// would refuse every actor for its transition. Used by
// external project creation (one role agent per flow role, ticket
// 0f26169c) and by the onboarding package. For the built-in flow that
// is pm, leader, engineer, reviewer, tester, deployer — six roles; a
// custom flow's roles are whatever its map assigns.
function flowRolesFromDefinition(definition) {
  if (!definition || typeof definition !== 'object') return [];
  const roles = definition.roles || {};
  const codes = Array.isArray(definition.states)
    ? definition.states.map((s) => s.code)
    : Object.keys(roles);
  const seen = [];
  for (const code of codes) {
    const entry = roles[code];
    const role = entry && typeof entry === 'object' ? entry.role : entry;
    if (typeof role === 'string' && role && !seen.includes(role)) seen.push(role);
  }
  for (const t of definition.transitions || []) {
    const role = t && t.actorRole;
    if (typeof role === 'string' && role && !seen.includes(role)) seen.push(role);
  }
  return seen;
}

// A workflow definition as the state machine consumes it: the states,
// the transitions and the roles map, all parsed. The roles in the
// returned definition are the roles map's roles (state -> role).
function definitionFromRow(row) {
  const w = normalizeWorkflow(row);
  if (!w) return null;
  return {
    states: w.states || [],
    transitions: w.transitions || [],
    roles: w.roles || {},
  };
}

// The definition a published version snapshot carries (ticket
// 0dec4b81, S3): workflow_versions.definition is the full
// {states, transitions, roles} snapshot, parsed the same way.
function definitionFromVersionRow(row) {
  if (!row) return null;
  const definition = asJson(row.definition);
  if (!definition || typeof definition !== 'object') return null;
  return {
    states: Array.isArray(definition.states) ? definition.states : [],
    transitions: Array.isArray(definition.transitions) ? definition.transitions : [],
    roles: definition.roles && typeof definition.roles === 'object' ? definition.roles : {},
  };
}

// The definition in force for one workflow in one Workspace: the
// Workspace pin's snapshot when a pin exists, else the workflow
// row's live definition (no pin yet, or the migration window).
// Returns { definition, version } with version the pinned version
// number or null.
async function pinnedDefinition(db, workspaceId, workflowRow) {
  if (workspaceId) {
    const pin = await workspaces.getWorkspacePin(db, workspaceId, workflowRow.id);
    if (pin) {
      const versionRow = await workspaces.getWorkflowVersion(db, pin.workflow_version_id);
      const definition = definitionFromVersionRow(versionRow);
      if (definition) return { definition, version: Number(versionRow.version) };
    }
  }
  return { definition: definitionFromRow(workflowRow), version: null };
}

// Every workflow included in a Project with the definition in
// force in one Workspace (the given one, else the Project's
// default): owned workflows plus the chosen one, pinned snapshots
// where pins exist. The shared load behind multi-workflow
// provisioning and onboarding (ticket 0dec4b81, S3) — provisioning
// covers EVERY included workflow, not only the chosen/active one.
async function includedDefinitions(db, projectId, workspaceId) {
  const rows = await workspaces.includedWorkflows(db, projectId);
  let workspace = null;
  try {
    if (workspaceId) {
      workspace = await workspaces.getWorkspace(db, workspaceId);
    } else {
      workspace = await workspaces.defaultWorkspaceForProject(db, projectId);
    }
  } catch (err) {
    // Migration window: no Workspace table, no pins — live
    // definitions decide, exactly the pre-S3 behavior.
    if (!workspaces.isMissingTableError(err)) throw err;
    workspace = null;
  }
  const entries = [];
  for (const row of rows) {
    const { definition, version } = await pinnedDefinition(db, workspace ? workspace.id : null, row);
    entries.push({ workflow: normalizeWorkflow(row), definition, version });
  }
  return entries;
}

// A roles map must cover exactly the given states, no more and no
// less. A non-terminal state needs one of the ten workflow roles and
// a non-empty responsibilities string; a terminal state needs role
// null and a responsibilities string. `states` defaults to the
// built-in 14 states, which is the shape the pre-editor callers (and
// the old tests) validate against.
function validateRolesMap(roles, states) {
  const stateList = states || sm.BUILTIN_STATES;
  const codes = stateList.map((s) => s.code);
  const terminals = new Set(stateList.filter((s) => s.is_terminal).map((s) => s.code));
  if (!roles || typeof roles !== 'object' || Array.isArray(roles)) {
    return { ok: false, error: 'invalid_roles', message: 'roles must map every ticket state to a role and responsibilities.' };
  }
  const keys = Object.keys(roles);
  const missing = codes.filter((s) => !keys.includes(s));
  if (missing.length > 0) {
    return { ok: false, error: 'invalid_roles', message: `roles is missing states: ${missing.join(', ')}.` };
  }
  const extra = keys.filter((k) => !codes.includes(k));
  if (extra.length > 0) {
    return { ok: false, error: 'invalid_roles', message: `roles has unknown states: ${extra.join(', ')}.` };
  }
  for (const code of codes) {
    const entry = roles[code];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return { ok: false, error: 'invalid_roles', message: `roles.${code} must have a role and responsibilities.` };
    }
    if (terminals.has(code)) {
      if (entry.role !== null) {
        return { ok: false, error: 'invalid_roles', message: `roles.${code} is terminal, so its role must be null.` };
      }
      if (typeof entry.responsibilities !== 'string') {
        return { ok: false, error: 'invalid_roles', message: `roles.${code}.responsibilities must be a string.` };
      }
    } else {
      if (!WORKFLOW_ROLES.includes(entry.role)) {
        return { ok: false, error: 'invalid_roles', message: `roles.${code}.role must be one of ${WORKFLOW_ROLES.join(', ')}.` };
      }
      if (typeof entry.responsibilities !== 'string' || !entry.responsibilities.trim()) {
        return { ok: false, error: 'invalid_roles', message: `roles.${code}.responsibilities must be a non-empty string.` };
      }
    }
  }
  return { ok: true };
}

// Validate a full workflow definition: states, transitions and the
// roles map together (design doc ch. 15). Returns { ok: true } or
// { ok: false, error, message } with error 'invalid_workflow'.
// Rules:
//   - states is a non-empty array; codes are unique snake_case
//     identifiers; labels are non-empty; exactly one start state;
//     at least one terminal state; 'cancelled', when listed, must be
//     terminal (it is the universal cancel target).
//   - roles covers exactly the states (see validateRolesMap).
//   - transitions is a non-empty array; from/to are existing states;
//     from != to; kind is one of the editable kinds; requiresReason
//     and requiresHandoff are booleans; actorRole, when present and
//     non-null, is a valid workflow role (ticket e9b1d134);
//     requiresHistory, when present, is a capped list of {from, to}
//     gate pairs naming defined states (ticket 443c1ca1); a backward/return transition
//     must require a reason; the role is a valid workflow role and
//     equals the from-state's role in the roles map; no duplicate
//     (from, to) pair.
//   - every non-terminal state has at least one outgoing transition.
//   - every state is reachable from the start state (the implicit
//     cancel rule makes 'cancelled' reachable from any non-terminal
//     state, so a listed 'cancelled' state is always reachable).
function validateWorkflowDefinition({ states, transitions, roles }) {
  const fail = (message) => ({ ok: false, error: 'invalid_workflow', message });
  if (!Array.isArray(states) || states.length === 0) {
    return fail('states must be a non-empty array.');
  }
  const codes = [];
  for (const [i, s] of states.entries()) {
    if (!s || typeof s !== 'object' || Array.isArray(s)) return fail(`states[${i}] must be an object.`);
    if (typeof s.code !== 'string' || !STATE_CODE_RE.test(s.code)) {
      return fail(`states[${i}].code must be a lowercase snake_case identifier.`);
    }
    if (codes.includes(s.code)) return fail(`Duplicate state code: ${s.code}.`);
    codes.push(s.code);
    if (typeof s.label !== 'string' || !s.label.trim()) {
      return fail(`states[${i}].label must be a non-empty string.`);
    }
    if (typeof s.is_start !== 'boolean' || typeof s.is_terminal !== 'boolean') {
      return fail(`states[${i}].is_start and is_terminal must be booleans.`);
    }
    if (s.code === 'cancelled' && !s.is_terminal) {
      return fail('State cancelled must be terminal.');
    }
  }
  const starts = states.filter((s) => s.is_start);
  if (starts.length !== 1) return fail('Exactly one state must be the start state.');
  if (!states.some((s) => s.is_terminal)) return fail('At least one state must be terminal.');
  if (!Array.isArray(transitions) || transitions.length === 0) {
    return fail('transitions must be a non-empty array.');
  }
  const seen = new Set();
  const outgoing = new Map(codes.map((c) => [c, 0]));
  for (const [i, t] of transitions.entries()) {
    if (!t || typeof t !== 'object' || Array.isArray(t)) return fail(`transitions[${i}] must be an object.`);
    if (!codes.includes(t.from)) return fail(`transitions[${i}].from is not a state: ${t.from}.`);
    if (!codes.includes(t.to)) return fail(`transitions[${i}].to is not a state: ${t.to}.`);
    if (t.from === t.to) return fail(`transitions[${i}] must not loop back to the same state.`);
    if (!EDITABLE_KINDS.includes(t.kind)) {
      return fail(`transitions[${i}].kind must be one of ${EDITABLE_KINDS.join(', ')}.`);
    }
    if (typeof t.requiresReason !== 'boolean' || typeof t.requiresHandoff !== 'boolean') {
      return fail(`transitions[${i}].requiresReason and requiresHandoff must be booleans.`);
    }
    // requiresWaiting (ticket 2678b0e6) is optional for backward
    // compatibility with definitions stored before it existed, but
    // when present it must be a boolean.
    if (t.requiresWaiting !== undefined && typeof t.requiresWaiting !== 'boolean') {
      return fail(`transitions[${i}].requiresWaiting must be a boolean.`);
    }
    if ((t.kind === 'backward' || t.kind === 'return') && !t.requiresReason) {
      return fail(`transitions[${i}] is a ${t.kind} transition, so it must require a reason.`);
    }
    if (!WORKFLOW_ROLES.includes(t.role)) {
      return fail(`transitions[${i}].role must be one of ${WORKFLOW_ROLES.join(', ')}.`);
    }
    // Per-transition actor role (ticket e9b1d134): optional, and null
    // clears it back to the derived source-state role. When present
    // it must name a workflow role — an invalid value fails here,
    // never silently dropped by normalize, or the designer would
    // believe a transition is restricted when it is not.
    if (t.actorRole !== undefined && t.actorRole !== null && !WORKFLOW_ROLES.includes(t.actorRole)) {
      return fail(`transitions[${i}].actorRole must be one of ${WORKFLOW_ROLES.join(', ')}.`);
    }
    // Required prior gate history (ticket 443c1ca1): optional, and
    // null/empty clears it. When present it must be a list of
    // {from, to} pairs naming states this workflow defines, with
    // from != to; duplicates are deduplicated by normalize, and
    // the deduplicated list is capped. An invalid entry fails
    // here, never silently dropped, or the designer would believe
    // a publish is gated when it is not.
    if (t.requiresHistory !== undefined && t.requiresHistory !== null) {
      if (!Array.isArray(t.requiresHistory)) {
        return fail(`transitions[${i}].requiresHistory must be a list of {from, to} gate pairs.`);
      }
      const gateKeys = new Set();
      for (const [j, gate] of t.requiresHistory.entries()) {
        if (!gate || typeof gate !== 'object' || Array.isArray(gate)
          || !codes.includes(gate.from) || !codes.includes(gate.to)) {
          return fail(`transitions[${i}].requiresHistory[${j}] must name states in this workflow: ${gate && gate.from} -> ${gate && gate.to}.`);
        }
        if (gate.from === gate.to) {
          return fail(`transitions[${i}].requiresHistory[${j}] must not loop back to the same state.`);
        }
        gateKeys.add(`${gate.from}->${gate.to}`);
      }
      if (gateKeys.size > MAX_REQUIRES_HISTORY) {
        return fail(`transitions[${i}].requiresHistory lists ${gateKeys.size} gates; at most ${MAX_REQUIRES_HISTORY} are allowed.`);
      }
    }
    // The transition's role is the role the flow was designed with.
    // It need not equal the roles map's role for the from-state: the
    // roles map is the per-workflow assignment and overrides the
    // transition's role at validation time (ch. 14 mechanism, applied
    // to custom workflows too). Reassigning a state's role must not
    // force the transition table to change — that is the whole point
    // of the roles map. On save the server re-derives the stored
    // transition roles from the roles map, so the stored rows stay in
    // step (see normalizeDefinition) — except a backward transition
    // (kind 'return' or 'backward'), whose role is set by the workflow
    // designer and kept as passed in (ticket a0767724).
    const key = `${t.from}->${t.to}`;
    if (seen.has(key)) return fail(`Duplicate transition: ${key}.`);
    seen.add(key);
    outgoing.set(t.from, outgoing.get(t.from) + 1);
  }
  for (const s of states) {
    if (!s.is_terminal && outgoing.get(s.code) === 0) {
      return fail(`State ${s.code} is not terminal but has no outgoing transition.`);
    }
  }
  // Reachability from the start state. The implicit cancel rule makes
  // a listed 'cancelled' state reachable from any non-terminal state.
  const start = starts[0].code;
  const reached = new Set([start]);
  if (codes.includes('cancelled')) reached.add('cancelled');
  const queue = [start];
  while (queue.length > 0) {
    const cur = queue.shift();
    for (const t of transitions) {
      if (t.from === cur && !reached.has(t.to)) {
        reached.add(t.to);
        queue.push(t.to);
      }
    }
  }
  const unreachable = codes.filter((c) => !reached.has(c));
  if (unreachable.length > 0) {
    return fail(`States unreachable from the start state: ${unreachable.join(', ')}.`);
  }
  // Roles are checked last, so a definition with a broken state or
  // transition shape is reported as such, not as a roles problem.
  const rolesCheck = validateRolesMap(roles, states);
  // A roles failure keeps its own error code ('invalid_roles'), so
  // the pre-editor API contract is unchanged; structural failures
  // are 'invalid_workflow'.
  if (!rolesCheck.ok) return rolesCheck;
  return { ok: true };
}

// Normalize a definition for storage: states in array order get
// sequential sort_order values (the editor orders states by position),
// and every transition's role is re-derived from its from-state's
// role in the roles map, so the two can never drift apart — except a
// backward transition (kind 'return' or 'backward'), whose role is set
// by the workflow designer and kept as passed in. A backward transition
// is performed by the role that sends the work back, which need not be
// the from-state's owner (ticket a0767724: pending_dev is picked up by
// an engineer but sent back to decomposing by the Leader); re-deriving
// it from the roles map would silently change who may send work back on
// every save. Tradeoff: reassigning a state's owner no longer changes
// who may return work from that state.
// Clean a requiresHistory list for storage (ticket 443c1ca1):
// {from, to} pairs only, duplicates removed, authoring order kept.
// Absent, null or empty cleans to null, which normalize omits from
// storage entirely — legacy definitions stay byte-identical.
function cleanRequiresHistory(value) {
  if (!Array.isArray(value) || value.length === 0) return null;
  const seen = new Set();
  const gates = [];
  for (const gate of value) {
    const key = `${gate.from}->${gate.to}`;
    if (seen.has(key)) continue;
    seen.add(key);
    gates.push({ from: gate.from, to: gate.to });
  }
  return gates.length > 0 ? gates : null;
}

function normalizeDefinition({ states, transitions, roles }) {
  const cleanStates = states.map((s, i) => ({
    code: s.code,
    label: String(s.label).trim(),
    sort_order: i,
    is_start: !!s.is_start,
    is_terminal: !!s.is_terminal,
  }));
  const cleanTransitions = transitions.map((t) => ({
    from: t.from,
    to: t.to,
    role: (t.kind === 'return' || t.kind === 'backward') ? t.role : roles[t.from].role,
    requiresReason: !!t.requiresReason,
    requiresHandoff: !!t.requiresHandoff,
    // Ticket 2678b0e6: preserve the waiting requirement (ticket
    // 8e8d615a enforcement reads it from the stored definition);
    // absent on legacy definitions reads as false.
    requiresWaiting: !!t.requiresWaiting,
    kind: t.kind,
    selfCheck: false,
    // Ticket e9b1d134: preserve the explicit actor role. Absent or
    // null stays absent in storage, so legacy definitions normalize
    // byte-identically and clearing the selector restores the
    // derived source-state role with no residue.
    ...(t.actorRole ? { actorRole: t.actorRole } : {}),
    // Ticket 443c1ca1: preserve the gate history requirement,
    // deduplicated; absent/null/empty stays absent in storage so
    // legacy definitions normalize byte-identically and clearing
    // every gate in the editor restores the ungated move.
    ...(cleanRequiresHistory(t.requiresHistory)
      ? { requiresHistory: cleanRequiresHistory(t.requiresHistory) }
      : {}),
  }));
  return { states: cleanStates, transitions: cleanTransitions };
}

function requireAdmin(actorRoles) {
  return Array.isArray(actorRoles) && actorRoles.includes('admin');
}

function cleanProjectId(projectId) {
  return projectId === undefined || projectId === null || !String(projectId).trim()
    ? null
    : String(projectId).trim();
}

async function projectExists(db, projectId) {
  const { rows } = await db.query('SELECT * FROM projects WHERE id = $1', [projectId]);
  return !!rows[0];
}

async function getWorkflowRow(db, id) {
  const { rows } = await db.query('SELECT * FROM workflows WHERE id = $1', [id]);
  return rows[0] || null;
}

// The workflow definition in force for one workflow id: the row's
// states/transitions/roles. Returns null when the workflow does not
// exist; callers fall back to the built-in definition.
async function getWorkflowDefinition(db, workflowId) {
  if (!workflowId) return null;
  const row = await getWorkflowRow(db, String(workflowId).trim());
  if (!row) return null;
  return definitionFromRow(row);
}

// The definition a ticket follows: the version snapshot it was
// created under when it carries one (ticket 0dec4b81, S3 —
// publishing a new version never moves an in-flight ticket), else
// its workflow row's live definition, else the built-in 14-state
// definition for a workflow-less ticket. `missing` is set when the
// ticket names a workflow that no longer exists (the delete guard
// and the foreign key make this unreachable in practice); callers
// treat it as an internal error rather than silently falling back,
// because falling back would strand the ticket in unknown states.
// A snapshot row that is gone (version deleted with its workflow,
// or the migration window) falls back to the live row the same way
// a NULL snapshot does.
async function definitionForTicket(db, ticket) {
  if (!ticket.workflow_id) {
    return { definition: sm.BUILTIN_DEFINITION, workflow: null, missing: false, version: null };
  }
  const row = await getWorkflowRow(db, ticket.workflow_id);
  if (!row) {
    return { definition: null, workflow: null, missing: true, version: null };
  }
  if (ticket.workflow_version_id) {
    const versionRow = await workspaces.getWorkflowVersion(db, ticket.workflow_version_id);
    const definition = definitionFromVersionRow(versionRow);
    if (definition) {
      return {
        definition,
        workflow: normalizeWorkflow(row),
        missing: false,
        version: Number(versionRow.version),
      };
    }
  }
  return { definition: definitionFromRow(row), workflow: normalizeWorkflow(row), missing: false, version: null };
}

async function createWorkflow(db, { actorId, actorRoles, name, projectId, roles, states, transitions, actor }) {
  if (!requireAdmin(actorRoles)) {
    return { ok: false, status: 403, error: 'wrong_role', message: 'Only an Admin may create a workflow.' };
  }
  if (!actorId || !String(actorId).trim()) {
    return { ok: false, status: 400, error: 'bad_request', message: 'actor_id is required.' };
  }
  if (!name || !String(name).trim()) {
    return { ok: false, status: 400, error: 'bad_request', message: 'name is required.' };
  }
  // States/transitions default to the built-in definition, so a
  // roles-only create (the pre-editor shape) still builds a workflow
  // that behaves exactly like the built-in flow.
  const nextStates = states === undefined || states === null ? sm.BUILTIN_STATES : states;
  const nextTransitions = transitions === undefined || transitions === null
    ? sm.BUILTIN_DEFINITION.transitions
    : transitions;
  const nextRoles = roles === undefined || roles === null ? BUILTIN_WORKFLOW_ROLES : roles;
  const check = validateWorkflowDefinition({ states: nextStates, transitions: nextTransitions, roles: nextRoles });
  if (!check.ok) {
    return { ok: false, status: 400, error: check.error, message: check.message };
  }
  const clean = normalizeDefinition({ states: nextStates, transitions: nextTransitions, roles: nextRoles });
  const target = cleanProjectId(projectId);
  if (target && !(await projectExists(db, target))) {
    return { ok: false, status: 400, error: 'unknown_project', message: `Unknown project: ${target}.` };
  }
  // Workspace enforcement (ticket fdc8d948, S2): creating a
  // workflow inside a Project requires membership in one of its
  // Workspaces — no admin break-glass (locked decision 3;
  // read-only oversight, ticket 26fed9ef, does not apply). Global
  // workflows stay creatable by any admin; human admins are
  // members of every default Workspace.
  if (target && actor && !workspaces.memberActorProjectIds(actor).has(target)) {
    return { ok: false, status: 404, error: 'project_not_found', message: 'Project not found.' };
  }
  try {
    return await db.withTransaction(async (client) => {
      const { rows } = await client.query(
        'INSERT INTO workflows (name, project_id, roles, states, transitions, created_by) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *',
        [String(name).trim(), target, JSON.stringify(nextRoles), JSON.stringify(clean.states), JSON.stringify(clean.transitions), String(actorId).trim()]
      );
      const row = rows[0];
      // S3 (ticket 0dec4b81): creation publishes version 1, and a
      // workflow created into a Project is provisioned into every
      // Workspace of that Project — pin at version 1 plus human
      // members' role assignments — so the Project's Workspaces
      // include it from the start, not only at the next startup
      // backfill. External role-agent provisioning is orchestrated
      // by the route (projects.provisionWorkflowAgents), because
      // minting keys needs the onboarding builders.
      const version = await workspaces.publishWorkflowVersion(client, {
        workflowId: row.id,
        definition: { states: clean.states, transitions: clean.transitions, roles: nextRoles },
        publishedBy: String(actorId).trim(),
      });
      if (target) {
        const { rows: workspaceRows } = await client.query(
          'SELECT * FROM workspaces WHERE project_id = $1 ORDER BY created_at ASC, id ASC',
          [target]
        );
        for (const workspace of workspaceRows) {
          await workspaces.provisionWorkspaceWorkflow(client, {
            workspace, workflow: row, publishedBy: String(actorId).trim(),
          });
        }
      }
      return {
        ok: true,
        status: 201,
        workflow: { ...normalizeWorkflow(row), version: version ? Number(version.version) : null },
      };
    });
  } catch (err) {
    if (err.code === '23505') {
      return { ok: false, status: 409, error: 'workflow_name_taken', message: `Workflow name ${String(name).trim()} is already taken${target ? ' in this project' : ''}.` };
    }
    throw err;
  }
}

// List workflows visible to the caller. A project filter returns that
// project's workflows plus the global workflows (project_id NULL),
// which are visible to everyone. An account assigned to one project
// only ever sees that project's workflows plus the global workflows.
// Workspace enforcement (ticket fdc8d948, S2) narrows further: a
// project workflow is listed only when the actor belongs to a
// Workspace of that Project (global workflows stay visible to
// everyone — they are shared templates).
async function listWorkflows(db, { projectId, assignedProjectId, actor } = {}) {
  const effectiveProject = assignedProjectId || cleanProjectId(projectId);
  if (assignedProjectId && projectId && cleanProjectId(projectId) !== assignedProjectId) {
    return [];
  }
  let rows;
  if (effectiveProject) {
    ({ rows } = await db.query(
      'SELECT * FROM workflows WHERE project_id = $1 OR project_id IS NULL ORDER BY created_at ASC, id ASC',
      [effectiveProject]
    ));
  } else {
    ({ rows } = await db.query(
      'SELECT * FROM workflows ORDER BY created_at ASC, id ASC'
    ));
  }
  return rows.filter((row) => workflowVisibleToActor(row, actor)).map(normalizeWorkflow);
}

// A global workflow (project_id NULL) is visible to everyone; a
// project workflow is visible only to unassigned callers and to
// accounts assigned to that project.
function workflowVisibleTo(workflow, assignedProjectId) {
  return !assignedProjectId || !workflow.project_id || workflow.project_id === assignedProjectId;
}

// Workspace visibility for a workflow (ticket fdc8d948, S2): global
// workflows are shared templates, visible to every authenticated
// actor; a project workflow is visible only to actors who belong
// to a Workspace of that Project (a scoped key reaches only its
// own Workspace's Project). No actor means no enforcement. The
// read variant (list/get/versions, ticket 26fed9ef) widens for a
// human admin session's read-only oversight; the member variant
// gates update/delete, so oversight never becomes edit rights
// over a partner Project's workflow.
function workflowVisibleToActor(workflow, actor) {
  if (!actor || !workflow.project_id) return true;
  return workspaces.actorProjectIds(actor).has(workflow.project_id);
}

function workflowMemberVisibleToActor(workflow, actor) {
  if (!actor || !workflow.project_id) return true;
  return workspaces.memberActorProjectIds(actor).has(workflow.project_id);
}

async function getWorkflow(db, id, { assignedProjectId, actor } = {}) {
  if (!id || !String(id).trim()) {
    return { ok: false, status: 400, error: 'bad_request', message: 'workflow id is required.' };
  }
  const row = await getWorkflowRow(db, String(id).trim());
  // Workspace visibility first (ticket fdc8d948, S2): a workflow
  // of a Project whose Workspaces the actor does not belong to
  // answers exactly like a nonexistent workflow — 404, never 403.
  if (!row || !workflowVisibleToActor(row, actor)) {
    return { ok: false, status: 404, error: 'workflow_not_found', message: 'Workflow not found.' };
  }
  if (!workflowVisibleTo(row, assignedProjectId)) {
    return { ok: false, status: 403, error: 'out_of_scope', message: 'This workflow belongs to a different project than the one you are assigned to.' };
  }
  return { ok: true, status: 200, workflow: normalizeWorkflow(row) };
}

// Update a workflow's name, definition, or project. Passing a
// projectId that differs from the workflow's current project moves
// it to another project (or to Global with null); omitting it — or
// passing the current value (null and '' are equivalent) — leaves
// the project unchanged and is not a move (ticket 89ca5517: the
// editor always sent project_id, so a chosen workflow could never
// be edited in place). A workflow that is a project's chosen
// workflow cannot actually be moved: change that project's
// workflow first, or the project would be left pointing at a
// workflow that belongs to another project.
async function updateWorkflow(db, id, { actorId, actorRoles, name, projectId, roles, states, transitions, assignedProjectId, actor } = {}) {
  if (!requireAdmin(actorRoles)) {
    return { ok: false, status: 403, error: 'wrong_role', message: 'Only an Admin may update a workflow.' };
  }
  if (!actorId || !String(actorId).trim()) {
    return { ok: false, status: 400, error: 'bad_request', message: 'actor_id is required.' };
  }
  const row = await getWorkflowRow(db, id);
  // Workspace visibility (ticket fdc8d948, S2): mutating a
  // workflow of a Project whose Workspaces the actor does not
  // belong to answers exactly like a nonexistent workflow.
  if (!row || !workflowMemberVisibleToActor(row, actor)) {
    return { ok: false, status: 404, error: 'workflow_not_found', message: 'Workflow not found.' };
  }
  if (!workflowVisibleTo(row, assignedProjectId)) {
    return { ok: false, status: 403, error: 'out_of_scope', message: 'This workflow belongs to a different project than the one you are assigned to.' };
  }
  const moveTo = projectId === undefined ? undefined : cleanProjectId(projectId);
  // Only an actual change of project is a move (ticket 89ca5517):
  // a same-value project_id is a no-op field, so definition edits
  // to a project's chosen workflow proceed and publish as usual.
  const isMove = moveTo !== undefined && moveTo !== cleanProjectId(row.project_id);
  if (isMove) {
    // Workspace enforcement (ticket fdc8d948, S2; move path closed
    // in the S3 fix, ticket 0dec4b81): moving a workflow into a
    // Project requires membership in one of its Workspaces, like
    // creating one there or setting its chosen workflow — no admin
    // break-glass (locked decision 3; read-only oversight,
    // ticket 26fed9ef, does not apply). Without this, a non-member
    // admin could move a Global workflow into a foreign external
    // Project and collect the freshly provisioned role-agent keys.
    // A foreign target answers exactly like a nonexistent Project,
    // before any pin, assignment or key is provisioned. Moving to
    // Global (null) stays open to any admin.
    if (moveTo && actor && !workspaces.memberActorProjectIds(actor).has(moveTo)) {
      return { ok: false, status: 404, error: 'project_not_found', message: 'Project not found.' };
    }
    const { rows: chosenBy } = await db.query(
      'SELECT id, name FROM projects WHERE workflow_id = $1 LIMIT 1',
      [row.id]
    );
    if (chosenBy.length > 0) {
      return { ok: false, status: 400, error: 'workflow_in_use', message: `This workflow is the chosen workflow of project ${chosenBy[0].name} — change that project's workflow first.` };
    }
    if (moveTo && !(await projectExists(db, moveTo))) {
      return { ok: false, status: 400, error: 'unknown_project', message: `Unknown project: ${moveTo}.` };
    }
  }
  const cleanName = name === undefined || name === null ? null : String(name).trim();
  if (name !== undefined && name !== null && !cleanName) {
    return { ok: false, status: 400, error: 'bad_request', message: 'name is required.' };
  }
  const current = normalizeWorkflow(row);
  const nextRoles = roles === undefined || roles === null ? current.roles : roles;
  const nextStates = states === undefined || states === null ? current.states : states;
  const nextTransitions = transitions === undefined || transitions === null ? current.transitions : transitions;
  const check = validateWorkflowDefinition({ states: nextStates, transitions: nextTransitions, roles: nextRoles });
  if (!check.ok) {
    return { ok: false, status: 400, error: check.error, message: check.message };
  }
  // A state that still holds tickets cannot be removed when those
  // tickets resolve the live definition: they would be stranded in
  // a state their workflow no longer knows. Tickets carrying a
  // version snapshot (ticket 0dec4b81, S3) keep running their
  // snapshot, so removing the state in a new version does not
  // strand them and is allowed; only snapshot-less tickets block.
  const removed = (current.states || []).map((s) => s.code)
    .filter((code) => !(nextStates || []).some((s) => s.code === code));
  if (removed.length > 0) {
    const { rows: inUse } = await db.query(
      'SELECT DISTINCT status FROM tickets WHERE workflow_id = $1 AND workflow_version_id IS NULL AND status = ANY($2)',
      [row.id, removed]
    );
    if (inUse.length > 0) {
      return { ok: false, status: 400, error: 'state_in_use', message: `States in use by tickets cannot be removed: ${inUse.map((r) => r.status).join(', ')}.` };
    }
  }
  const clean = normalizeDefinition({ states: nextStates, transitions: nextTransitions, roles: nextRoles });
  const nextName = cleanName || row.name;
  const nextProjectId = moveTo === undefined ? row.project_id : moveTo;
  // S3 (ticket 0dec4b81): a definition change publishes a new
  // version; the workflow row carries the latest definition (the
  // template), while Workspace pins and in-flight ticket snapshots
  // keep the version they run until an explicit upgrade. A
  // name-only or move-only edit publishes nothing.
  const definitionChanged = JSON.stringify(canonicalize({
    states: clean.states, transitions: clean.transitions, roles: nextRoles,
  })) !== JSON.stringify(canonicalize({
    states: current.states || [], transitions: current.transitions || [], roles: current.roles || {},
  }));
  try {
    return await db.withTransaction(async (client) => {
      const { rows } = await client.query(
        'UPDATE workflows SET name = $1, project_id = $2, roles = $3, states = $4, transitions = $5, updated_at = CURRENT_TIMESTAMP WHERE id = $6 RETURNING *',
        [nextName, nextProjectId, JSON.stringify(nextRoles), JSON.stringify(clean.states), JSON.stringify(clean.transitions), row.id]
      );
      const updated = rows[0];
      let version = null;
      if (definitionChanged) {
        version = await workspaces.publishWorkflowVersion(client, {
          workflowId: row.id,
          definition: { states: clean.states, transitions: clean.transitions, roles: nextRoles },
          publishedBy: String(actorId).trim(),
        });
      } else {
        version = await workspaces.latestWorkflowVersion(client, row.id);
      }
      // Moving a workflow into a Project provisions it into that
      // Project's Workspaces, like creating it there. Pins left in
      // the old Project's Workspaces are inert (the workflow is no
      // longer included there) and ticket snapshots are untouched.
      if (moveTo !== undefined && nextProjectId && nextProjectId !== row.project_id) {
        const { rows: workspaceRows } = await client.query(
          'SELECT * FROM workspaces WHERE project_id = $1 ORDER BY created_at ASC, id ASC',
          [nextProjectId]
        );
        for (const workspace of workspaceRows) {
          await workspaces.provisionWorkspaceWorkflow(client, {
            workspace, workflow: updated, publishedBy: String(actorId).trim(),
          });
        }
      }
      return {
        ok: true,
        status: 200,
        workflow: { ...normalizeWorkflow(updated), version: version ? Number(version.version) : null },
      };
    });
  } catch (err) {
    if (err.code === '23505') {
      return { ok: false, status: 409, error: 'workflow_name_taken', message: `Workflow name ${nextName} is already taken${nextProjectId ? ' in this project' : ''}.` };
    }
    throw err;
  }
}

// The published versions of one workflow, oldest first, under the
// same visibility rule as reading the workflow itself (ticket
// 0dec4b81, S3): a Project workflow's versions are template data
// for members of that Project's Workspaces; a Global workflow's
// versions are visible to everyone. Definitions ride along — the
// upgrade caller picks a version id from this list.
async function listWorkflowVersions(db, id, { assignedProjectId, actor } = {}) {
  const found = await getWorkflow(db, id, { assignedProjectId, actor });
  if (!found.ok) return found;
  const rows = await workspaces.listWorkflowVersionRows(db, found.workflow.id);
  return {
    ok: true,
    status: 200,
    versions: rows.map((row) => ({
      id: row.id,
      workflow_id: row.workflow_id,
      version: Number(row.version),
      definition: definitionFromVersionRow(row),
      published_at: row.published_at,
      published_by: row.published_by,
    })),
  };
}

// Delete rules (design doc ch. 19): a workflow with tickets on it
// cannot be deleted at all — its tickets would lose the workflow
// they follow. A workflow that is a project's chosen workflow cannot
// be deleted directly either: change the project's workflow first,
// then delete. Anything else deletes freely; there is no default
// workflow to protect and no fallback to arrange.
async function deleteWorkflow(db, id, { actorId, actorRoles, assignedProjectId, actor } = {}) {
  if (!requireAdmin(actorRoles)) {
    return { ok: false, status: 403, error: 'wrong_role', message: 'Only an Admin may delete a workflow.' };
  }
  if (!actorId || !String(actorId).trim()) {
    return { ok: false, status: 400, error: 'bad_request', message: 'actor_id is required.' };
  }
  const row = await getWorkflowRow(db, id);
  // Workspace visibility (ticket fdc8d948, S2): mutating a
  // workflow of a Project whose Workspaces the actor does not
  // belong to answers exactly like a nonexistent workflow.
  if (!row || !workflowMemberVisibleToActor(row, actor)) {
    return { ok: false, status: 404, error: 'workflow_not_found', message: 'Workflow not found.' };
  }
  if (!workflowVisibleTo(row, assignedProjectId)) {
    return { ok: false, status: 403, error: 'out_of_scope', message: 'This workflow belongs to a different project than the one you are assigned to.' };
  }
  const { rows: usedBy } = await db.query(
    'SELECT id FROM tickets WHERE workflow_id = $1 LIMIT 1',
    [row.id]
  );
  if (usedBy.length > 0) {
    return { ok: false, status: 400, error: 'workflow_in_use', message: 'This workflow has tickets on it and cannot be deleted.' };
  }
  const { rows: chosenBy } = await db.query(
    'SELECT id, name FROM projects WHERE workflow_id = $1 LIMIT 1',
    [row.id]
  );
  if (chosenBy.length > 0) {
    return { ok: false, status: 400, error: 'workflow_used_by_project', message: `This workflow is the chosen workflow of project ${chosenBy[0].name} — change that project's workflow first.` };
  }
  await db.query('DELETE FROM workflows WHERE id = $1 RETURNING *', [row.id]);
  return { ok: true, status: 200, workflow: normalizeWorkflow(row) };
}

// The built-in 14-state definition in the shape a workflow row
// carries: states, transitions, and the roles map (state ->
// {role, responsibilities}). Used where no workflow row exists —
// onboarding for a project with no chosen workflow, and external
// project creation without a chosen workflow. (stateMachine's
// BUILTIN_DEFINITION carries roles as plain role strings instead;
// this is the map form, matching what definitionFromRow returns for
// a stored workflow.)
function builtinDefinition() {
  return {
    states: sm.BUILTIN_STATES,
    transitions: sm.BUILTIN_DEFINITION.transitions,
    roles: BUILTIN_WORKFLOW_ROLES,
  };
}

// Compare JSON values ignoring object key order. JSON.stringify
// keeps insertion order, so a stored definition whose keys were
// serialized in a different order compares unequal even when it
// holds the same content (the Default workflow row in the database
// is one such case). Canonicalize by sorting object keys
// recursively; array order is kept — the order of states and
// transitions is meaningful.
function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = canonicalize(value[key]);
    return out;
  }
  return value;
}

// Whether a definition is the built-in 14-state definition: the
// same states and transitions, ignoring JSON key order. Roles may
// differ (a project workflow may override who owns a state) — roles
// do not change the shape of the flow, and the roles map stays the
// authority for who may act.
function isBuiltinDefinition(definition) {
  if (!definition) return false;
  return (
    JSON.stringify(canonicalize(definition.states || [])) === JSON.stringify(canonicalize(sm.BUILTIN_STATES)) &&
    JSON.stringify(canonicalize(definition.transitions || [])) === JSON.stringify(canonicalize(sm.BUILTIN_DEFINITION.transitions))
  );
}

// The workflow in force for a project: its chosen workflow
// (projects.workflow_id), or null when the project has chosen none.
// "Active" here means chosen — the endpoints keep their names, but
// there is no default to fall back to anymore (ch. 19).
async function getActiveWorkflow(db, projectId, { assignedProjectId, actor } = {}) {
  const target = cleanProjectId(projectId);
  if (!target) {
    return { ok: false, status: 400, error: 'bad_request', message: 'project_id is required.' };
  }
  if (assignedProjectId && target !== assignedProjectId) {
    return { ok: false, status: 403, error: 'out_of_scope', message: 'This project is not the one you are assigned to.' };
  }
  // Workspace enforcement (ticket fdc8d948, S2): the chosen
  // workflow of a Project whose Workspaces the actor does not
  // belong to is not theirs to read (assigned accounts keep their
  // legacy reach into their own Project).
  if (actor && target !== assignedProjectId && !workspaces.actorProjectIds(actor).has(target)) {
    return { ok: false, status: 404, error: 'project_not_found', message: 'Project not found.' };
  }
  const { rows: projectRows } = await db.query('SELECT * FROM projects WHERE id = $1', [target]);
  if (!projectRows[0]) {
    return { ok: false, status: 400, error: 'unknown_project', message: `Unknown project: ${target}.` };
  }
  const chosenId = projectRows[0].workflow_id;
  if (!chosenId) {
    return { ok: true, status: 200, workflow: null };
  }
  const row = await getWorkflowRow(db, chosenId);
  if (!row) {
    // Unreachable in practice: the foreign key plus the delete guard
    // keep a project's chosen workflow in place. Treat it as no
    // workflow rather than inventing one.
    return { ok: true, status: 200, workflow: null };
  }
  return { ok: true, status: 200, workflow: normalizeWorkflow(row) };
}

// Set a project's chosen workflow, or pass workflowId null to clear
// it (the project then has no workflow; new tickets need an explicit
// one). A Global workflow or one of the project's own may be chosen;
// a workflow of another project is refused. Since S3 (ticket
// 0dec4b81) the chosen workflow is the template default: it names
// the workflow single-workflow creation defaults to and the one new
// Workspaces pin first — it never re-points existing Workspaces.
// Changing it provisions the newly chosen workflow into the
// Project's default Workspace (pin at its latest version when
// unpinned, human members' assignments) so the default is usable;
// existing pins, in-flight tickets and other included workflows are
// untouched, and a multi-workflow Project still requires explicit
// workflow selection at ticket creation.
async function setActiveWorkflow(db, { actorId, actorRoles, projectId, workflowId, assignedProjectId, actor } = {}) {
  if (!requireAdmin(actorRoles)) {
    return { ok: false, status: 403, error: 'wrong_role', message: 'Only an Admin may change the active workflow.' };
  }
  if (!actorId || !String(actorId).trim()) {
    return { ok: false, status: 400, error: 'bad_request', message: 'actor_id is required.' };
  }
  const target = cleanProjectId(projectId);
  if (!target) {
    return { ok: false, status: 400, error: 'bad_request', message: 'project_id is required.' };
  }
  if (assignedProjectId && target !== assignedProjectId) {
    return { ok: false, status: 403, error: 'out_of_scope', message: 'This project is not the one you are assigned to.' };
  }
  // Workspace enforcement (ticket fdc8d948, S2): changing the
  // chosen workflow requires membership in a Workspace of the
  // Project — no admin break-glass (locked decision 3;
  // read-only oversight, ticket 26fed9ef, does not apply).
  if (actor && !workspaces.memberActorProjectIds(actor).has(target)) {
    return { ok: false, status: 404, error: 'project_not_found', message: 'Project not found.' };
  }
  if (!(await projectExists(db, target))) {
    return { ok: false, status: 400, error: 'unknown_project', message: `Unknown project: ${target}.` };
  }
  const cleanWorkflowId = workflowId === undefined || workflowId === null || !String(workflowId).trim()
    ? null
    : String(workflowId).trim();
  let chosen = null;
  if (cleanWorkflowId) {
    const row = await getWorkflowRow(db, cleanWorkflowId);
    if (!row) {
      return { ok: false, status: 404, error: 'workflow_not_found', message: 'Workflow not found.' };
    }
    if (row.project_id && row.project_id !== target) {
      return { ok: false, status: 400, error: 'workflow_project_mismatch', message: 'This workflow belongs to a different project.' };
    }
    chosen = row;
  }
  const { rows } = await db.query(
    'UPDATE projects SET workflow_id = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 RETURNING *',
    [cleanWorkflowId, target]
  );
  if (!rows[0]) {
    return { ok: false, status: 400, error: 'unknown_project', message: `Unknown project: ${target}.` };
  }
  if (chosen) {
    const workspace = await workspaces.defaultWorkspaceForProject(db, target);
    if (workspace) {
      await workspaces.provisionWorkspaceWorkflow(db, {
        workspace, workflow: chosen, publishedBy: String(actorId).trim(),
      });
    }
  }
  return { ok: true, status: 200, workflow: chosen ? normalizeWorkflow(chosen) : null };
}

// The roles map in force for a project, through the two-layer
// resolution (ch. 19): the project's chosen workflow, else the
// built-in map. There is no default layer anymore. A null project id
// (uncategorized tickets) goes straight to the built-in map. When a
// Workspace is named (ticket 0dec4b81, S3), the map comes from the
// version that Workspace pins for the chosen workflow, so a
// published-but-not-upgraded edit does not reassign roles under
// in-flight work; without a Workspace (or a pin) the live row
// decides, as before.
// NOTE (ch. 15): this map only ever overrides roles for tickets on the
// built-in flow. A ticket on a custom workflow follows that workflow's
// own transitions and roles; this map is never applied to it.
async function getRoleMap(db, projectId, workspaceId) {
  const target = cleanProjectId(projectId);
  if (target) {
    const { rows: projectRows } = await db.query('SELECT * FROM projects WHERE id = $1', [target]);
    const chosenId = projectRows[0] && projectRows[0].workflow_id;
    if (chosenId) {
      const row = await getWorkflowRow(db, chosenId);
      if (row) {
        if (workspaceId) {
          const { definition, version } = await pinnedDefinition(db, workspaceId, row);
          if (version !== null && definition.roles) return definition.roles;
        }
        const roles = asRolesMap(row.roles);
        if (roles) return roles;
      }
    }
  }
  return BUILTIN_WORKFLOW_ROLES;
}

module.exports = {
  WORKFLOW_ROLES,
  BUILTIN_RESPONSIBILITIES,
  BUILTIN_WORKFLOW_ROLES,
  builtinDefinition,
  isBuiltinDefinition,
  listWorkflowExamples,
  validateRolesMap,
  validateWorkflowDefinition,
  normalizeDefinition,
  flowRolesFromDefinition,
  definitionFromRow,
  definitionFromVersionRow,
  pinnedDefinition,
  includedDefinitions,
  getWorkflowDefinition,
  definitionForTicket,
  listWorkflowVersions,
  createWorkflow,
  listWorkflows,
  getWorkflow,
  updateWorkflow,
  deleteWorkflow,
  getActiveWorkflow,
  setActiveWorkflow,
  getRoleMap,
};
