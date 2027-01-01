// Relay onboarding packages for external projects (ticket 0f26169c).
// The package handed to an external role agent has four parts: its
// API key, a live onboarding document, the project prompt bundle
// (ticket 883eee58 — the whole project context in one shareable
// document), and the chat-room recommendation. The document and the
// bundle are generated here, on demand, from the workflow versions
// the addressed Workspace pins (ticket 0dec4b81, S3) — every
// included workflow of the Project, not only the chosen one — so a
// workflow edit reaches agents through an explicit pin upgrade, and
// the Regenerate action just calls again. Neither the document nor the
// bundle ever contains a token. In platform mode, for external
// packages the token is part of the handoff (the project-creation
// response carries each new role agent's full key exactly once); in
// one-agent mode the project-creation response carries no key — the
// role accounts are pre-provisioned without keys and the key is
// issued at binding (the create-key endpoint) and handed over by
// Dylan in the chatroom. For internal agents the token is shown once
// at creation and never put in any document. The chat room is a
// display label only — Relay has no chat system, so nothing here
// creates or joins one.
//
// Takes a `db` object with the same interface as server/database.js
// (db.query / db.withTransaction); tests inject an in-memory fake,
// so no live database is needed to test the service logic. Admin-only
// is enforced by the routes (all onboarding endpoints live under
// /api/admin); the service itself checks the project and the role.
const crypto = require('node:crypto');
const auth = require('./auth');
const { WORK_MODE_RULES, STANDING_RULES, COMMUNICATION_RULES, TESTER_ACCEPTANCE_CHECKLIST } = require('./operatingRules');
const { resolvePublicUrl } = require('./publicUrl');
const workflows = require('./workflows');
const workspaces = require('./workspaces');

const ROLE_LABELS = {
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
};

function roleLabel(role) {
  return ROLE_LABELS[role] || role;
}

// Onboarding modes (ticket 20559c3f): 'platform' is the original
// flow (project creation auto-creates the role agents and each key
// is shown once); 'one-agent' is the split-chatroom flow (Dylan
// announces in the main chat, each agent switches to its own
// chatroom, Dylan hands the key over in that chatroom). The mode is
// per-project (projects.onboarding_mode, migration 030, default
// 'platform'). A missing or unknown value is 'platform', so existing
// projects — and rows written before the migration — behave exactly
// as before. The mode is NOT part of the version fingerprint
// (computePackageVersion): the fingerprint is mode-agnostic, the
// same inputs in both modes.
const ONBOARDING_MODES = ['platform', 'one-agent'];

function projectOnboardingMode(project) {
  return project && project.onboarding_mode === 'one-agent' ? 'one-agent' : 'platform';
}

// The chat room for a role agent: "<Project> <Role>", e.g. "Acme
// Support Engineer". A display label only — it names the duty-chat
// room the agent works in; Relay has no chat system and this string
// is never used to create or join anything. An unassigned agent has
// no project to name, so the label says so.
function chatRoomLabel(projectName, role, workflowName) {
  const label = roleLabel(role);
  if (!projectName) return `${label} (unassigned)`;
  // Multi-workflow Projects (ticket 0dec4b81, S3) name the workflow
  // too — "YouTube Topic Selection PM" and "YouTube Video
  // Production PM" are different rooms held by different agents.
  return workflowName ? `${projectName} ${workflowName} ${label}` : `${projectName} ${label}`;
}

// Canonical JSON: object keys sorted recursively, array order kept
// (the same rule as workflows.canonicalize — reimplemented here so
// the fingerprint does not depend on workflows.js internals). A
// stored definition whose keys were serialized in a different order
// must hash the same as the live one.
function canonicalJson(value) {
  if (Array.isArray(value)) return value.map(canonicalJson);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = canonicalJson(value[key]);
    return out;
  }
  return value;
}

// The onboarding version (ticket 474f772a, D1): a content
// fingerprint of the package inputs — the workflow definition, the
// operating rules, and the project identity — not a counter. Any edit
// to the workflow, the roles/responsibilities, or the rules changes
// the hash automatically, so no bump hook is needed (and none exists:
// a rules change ships as a code change, with no API operation to
// bump a counter in). The version is the first 12 hex chars of the
// SHA-256, like a git short SHA. Ordering is by equality, not
// magnitude: equal = current, different = stale. `rules` is an
// override for tests; callers pass nothing and get the live module
// rules. The communication rules are part of the fingerprint
// (ticket 38a0ed30): they render into the document and the bundle,
// so a change to them must change the version, or agents would hold
// a stale copy without knowing.
function computePackageVersion({ definition, definitions, project, rules }) {
  // Multi-workflow Projects (ticket 0dec4b81, S3): when several
  // included workflows feed the package, the fingerprint covers
  // every one of them (id + pinned definition), so adding a
  // workflow or upgrading a pin marks agents stale. A single entry
  // hashes exactly as before S3, so existing single-workflow
  // projects keep their version across the deploy.
  const shape = (d) => ({
    states: (d && d.states) || [],
    transitions: (d && d.transitions) || [],
    roles: (d && d.roles) || {},
  });
  const input = Array.isArray(definitions) && definitions.length > 1
    ? {
        workflows: definitions.map((d) => ({ id: d.id || null, ...shape(d) })),
        rules: rules || { work_mode: WORK_MODE_RULES, standing: STANDING_RULES, communication: COMMUNICATION_RULES },
        project: { id: project.id, name: project.name, type: project.type },
      }
    : {
        workflow: shape(definition || (Array.isArray(definitions) ? definitions[0] : null)),
        rules: rules || { work_mode: WORK_MODE_RULES, standing: STANDING_RULES, communication: COMMUNICATION_RULES },
        project: { id: project.id, name: project.name, type: project.type },
      };
  return crypto.createHash('sha256').update(JSON.stringify(canonicalJson(input))).digest('hex').slice(0, 12);
}

// Load the inputs the package is generated from (ticket 0dec4b81,
// S3): the project row and EVERY workflow included in the Project
// (owned plus chosen), each at the version the addressed Workspace
// pins — the Project's default Workspace when none is named.
// Publishing a new version therefore does not silently rewrite what
// agents were onboarded with; an explicit pin upgrade does, and the
// fingerprint moves with it. A Project that includes no workflow
// generates from the built-in definition, exactly as before. Each
// entry is { workflow, definition, version } with workflow null for
// the built-in entry.
async function loadPackageDefinitions(db, projectId, workspaceId) {
  const { rows: projectRows } = await db.query('SELECT * FROM projects WHERE id = $1', [projectId]);
  const project = projectRows[0];
  if (!project) {
    return { ok: false, status: 400, error: 'unknown_project', message: `Unknown project: ${projectId}.` };
  }
  let workspace = null;
  try {
    if (workspaceId) {
      workspace = await workspaces.getWorkspace(db, workspaceId);
    } else {
      workspace = await workspaces.defaultWorkspaceForProject(db, projectId);
    }
  } catch (err) {
    // Migration window (Workspace tables missing): generate from
    // the live definitions; the membership gate still fails closed
    // for a degraded actor, and the version fingerprint converges
    // once the tables land. Never a 500 from the document load.
    if (!workspaces.isMissingTableError(err)) throw err;
    workspace = null;
  }
  const entries = await workflows.includedDefinitions(db, projectId, workspace ? workspace.id : null);
  if (entries.length === 0) {
    entries.push({ workflow: null, definition: workflows.builtinDefinition(), version: null });
  }
  return { ok: true, project, entries, workspace };
}

// The entry a document is addressed to: an explicit workflow must
// be included in the Project (else null — the caller answers the
// same 404 as an unknown agent, no existence leak); without one,
// the Project's chosen workflow, else the built-in entry, else the
// first included workflow — the pre-S3 default.
function addressedEntry(loaded, workflowId) {
  if (workflowId) {
    return loaded.entries.find((e) => e.workflow && e.workflow.id === workflowId) || null;
  }
  const chosenId = loaded.project.workflow_id;
  return loaded.entries.find((e) => e.workflow && e.workflow.id === chosenId)
    || loaded.entries.find((e) => !e.workflow)
    || loaded.entries[0];
}

// The fingerprint inputs for a loaded package: every included
// workflow's pinned definition (id attached for the multi-entry
// hash).
function fingerprintDefinitions(loaded) {
  return loaded.entries.map((e) => ({
    id: e.workflow ? e.workflow.id : null,
    states: e.definition.states || [],
    transitions: e.definition.transitions || [],
    roles: e.definition.roles || {},
  }));
}

// The addressed entry's definition alone — the load the version
// computation used before S3, kept for callers that only need the
// default definition.
async function loadPackageDefinition(db, projectId) {
  const loaded = await loadPackageDefinitions(db, projectId);
  if (!loaded.ok) return loaded;
  const entry = addressedEntry(loaded, null);
  return { ok: true, project: loaded.project, definition: entry.definition, entries: loaded.entries };
}

// The current onboarding version for a project: the fingerprint of
// its live package inputs. Any project has one — the fingerprint is
// a property of the workflow, the rules and the project, not of
// external-ness (serving the package is external-only; the version
// itself is computable for any project).
async function computeOnboardingVersion(db, projectId) {
  const loaded = await loadPackageDefinitions(db, projectId);
  if (!loaded.ok) return loaded;
  return {
    ok: true,
    version: computePackageVersion({ definitions: fingerprintDefinitions(loaded), project: loaded.project }),
  };
}

// Onboarding sync state (ticket 474f772a, D2/D3): one row per
// (project, agent, role) recording the fingerprint the agent last
// reported. Staleness is derived at read time, never marked: stale =
// synced_version is set and differs from the current fingerprint.
// NULL means never recorded — treated as current (grandfathered):
// existing agents are unaffected until a workflow / rules change
// happens, and the agent-side cycle re-fetch records a version
// within one cycle.
async function getSyncRow(db, { projectId, userId, role }) {
  const { rows } = await db.query(
    'SELECT * FROM agent_onboarding_sync WHERE project_id = $1 AND user_id = $2 AND role = $3',
    [projectId, userId, role]
  );
  return rows[0] || null;
}

async function recordSyncVersion(db, { projectId, userId, role, version }) {
  const { rows } = await db.query(
    `INSERT INTO agent_onboarding_sync (project_id, user_id, role, synced_version, synced_at)
     VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP)
     ON CONFLICT (project_id, user_id, role) DO UPDATE SET synced_version = EXCLUDED.synced_version, synced_at = CURRENT_TIMESTAMP
     RETURNING *`,
    [projectId, userId, role, version]
  );
  return rows[0] || null;
}

function isSyncStale(syncedVersion, currentVersion) {
  return syncedVersion !== null && syncedVersion !== undefined && syncedVersion !== currentVersion;
}

// The claim-time version check (ticket 474f772a, D3): the agent's
// version is the reported version when given, else the stored sync
// row's version. A non-NULL version that differs from the current
// fingerprint is 403 onboarding_stale, carrying the current version
// so the agent knows what to fetch. A matching reported version
// records the sync row and proceeds. No version and a NULL row is
// grandfathered: proceed without writing anything (the agent has not
// read a version). A computation failure (unknown project) skips the
// check rather than stranding the claim.
async function checkOnboardingVersion(db, { projectId, userId, role, reportedVersion }) {
  const current = await computeOnboardingVersion(db, projectId);
  if (!current.ok) return { ok: true, skipped: true };
  const reported = reportedVersion === undefined || reportedVersion === null || String(reportedVersion).trim() === ''
    ? null
    : String(reportedVersion).trim();
  const stored = await getSyncRow(db, { projectId, userId, role });
  const agentVersion = reported !== null ? reported : (stored ? stored.synced_version : null);
  if (isSyncStale(agentVersion, current.version)) {
    return {
      ok: false,
      status: 403,
      error: 'onboarding_stale',
      current_version: current.version,
      message: `Your onboarding package is stale (version ${agentVersion}); re-fetch it — the current version is ${current.version} — and claim again.`,
    };
  }
  if (reported !== null) {
    await recordSyncVersion(db, { projectId, userId, role, version: current.version });
  }
  return { ok: true, version: current.version };
}

// Record a version carried by a transition (ticket 474f772a, D3):
// update the sync row when the reported version matches the current
// fingerprint, otherwise ignore it. Never blocks, never throws — a
// stale or missing version on a transition is not an error.
async function recordTransitionVersion(db, { projectId, userId, role, reportedVersion }) {
  if (!projectId || reportedVersion === undefined || reportedVersion === null || String(reportedVersion).trim() === '') return;
  const current = await computeOnboardingVersion(db, projectId);
  if (!current.ok) return;
  if (String(reportedVersion).trim() === current.version) {
    await recordSyncVersion(db, { projectId, userId, role, version: current.version });
  }
}

// The next step for a role, computed from the LIVE workflow
// definition (ticket 38a0ed30): for every state the role owns, the
// outgoing transitions — where the work goes next, who owns the
// destination state, and whether the move needs a handoff note or a
// reason. Terminal destinations have no next owner: the work ends
// there. Computed on every call, never stored, so a workflow edit
// changes the next step the next time the document is generated —
// a workflow with different roles renders the right next steps for
// its own roles. The implicit cancel rule is not listed: like the
// bundle's transition list, this covers the definition's transitions.
function nextSteps(definition, role) {
  const states = (definition && definition.states) || [];
  const transitions = (definition && definition.transitions) || [];
  const roles = (definition && definition.roles) || {};
  const label = (code) => {
    const found = states.find((s) => s.code === code);
    return found ? (found.label || found.code) : code;
  };
  const steps = [];
  for (const s of ownedStates(definition, role)) {
    for (const t of transitions.filter((x) => x.from === s.code)) {
      const toState = states.find((x) => x.code === t.to);
      const toEntry = roles[t.to];
      const toRole = toEntry && typeof toEntry === 'object' ? toEntry.role : null;
      steps.push({
        from: s.label || s.code,
        to: label(t.to),
        toRole,
        isTerminal: !!(toState && toState.is_terminal),
        kind: t.kind || 'forward',
        requiresHandoff: !!t.requiresHandoff,
        requiresReason: !!t.requiresReason,
      });
    }
  }
  return steps;
}

function nextStepLine(step) {
  const flags = [];
  if (step.requiresHandoff) flags.push('requires a handoff note');
  if (step.requiresReason) flags.push('requires a reason');
  const suffix = flags.length > 0 ? `; ${flags.join('; ')}` : '';
  if (step.isTerminal || !step.toRole) {
    return `- **${step.from}** → **${step.to}** — terminal, no further action${suffix}.`;
  }
  return `- **${step.from}** → **${step.to}** — ${roleLabel(step.toRole)} (${step.kind})${suffix}`;
}

// The "How agents communicate" section (ticket 38a0ed30): the
// dynamic next step first, then the static mechanism text from
// COMMUNICATION_RULES (the single source). The bundle gets the
// static part only — it is the same for every role agent, so it
// carries no per-role next step.
function communicationSectionLines(definition, role) {
  const lines = [
    '## How agents communicate',
    '',
    'Your next step, from the states you own in this flow:',
    '',
  ];
  const steps = nextSteps(definition, role);
  if (steps.length === 0) {
    lines.push(`- ${roleLabel(role)} owns no outgoing step in this flow.`);
  } else {
    for (const step of steps) lines.push(nextStepLine(step));
  }
  lines.push('', ...COMMUNICATION_RULES.map((r) => `- ${r.text}`), '');
  return lines;
}

function communicationSectionStaticLines() {
  return [
    '## How agents communicate',
    '',
    ...COMMUNICATION_RULES.map((r) => `- ${r.text}`),
    '',
  ];
}

// The zero-basis partner guide (ticket 96e7d046): the operating
// instructions a Muse partner with NO prior Relay knowledge needs
// to work end to end from the package alone — connecting, claiming,
// transitioning, creating and handing off tickets, the PM duty
// loop, and the safety boundaries. One builder feeds both the
// project prompt bundle (project-level) and the one-click
// provisioning package (which adds the setup steps and the helper
// scripts around it), so the two surfaces cannot drift. The text
// names only endpoints that exist (server/index.js) and rules that
// are enforced server-side; the acceptance test in
// onboarding.test.js pins both.
function partnerOperatingLines(base) {
  return [
    '## Connecting to the platform',
    '',
    `Relay is the ticket system your team works in. It lives at **${base}** — every request below is against that base URL, over HTTPS. Authenticate with your API key: send it in the \`X-API-Key\` header on every request. Your key is scoped to your Workspace only: it can see and act on that Workspace's tickets and nothing else.`,
    '',
    `- \`GET ${base}/api/auth/me\` — who your key authenticates as (username, roles, project). Run this first to verify a newly installed key.`,
    `- \`GET ${base}/api/queue\` — tickets you can claim right now, each with the transition you would take next.`,
    `- \`GET ${base}/api/tickets?status=<status>\` — tickets in one state (for example \`pending_dev\` or \`in_dev\`). You only ever see your own Workspace's tickets.`,
    `- \`GET ${base}/api/tickets/:id\` — one ticket with its full history. Always read the ticket before claiming or transitioning it.`,
    `- \`POST ${base}/api/tickets/:id/claim\` — claim an unassigned ticket in place: \`{"onboarding_version": "<version from your package>"}\`. Claiming never moves the ticket; it only makes you its owner.`,
    `- \`POST ${base}/api/tickets/:id/transitions\` — move a ticket you own: \`{"to_status": "...", "reason": "...", "handoff": "...", "onboarding_version": "..."}\`. A reason is required when sending a ticket back; a handoff note is required when handing work over.`,
    `- \`POST ${base}/api/tickets\` — create a ticket (PM slot only, see below): \`{"title": "...", "description": "...", "project_id": "...", "workflow_id": "...", "depends_on": ["<ticket id>"], "files": ["path"]}\`.`,
    `- \`GET ${base}/api/meta/transitions?workflow_id=<id>\` — the legal transitions of a workflow: which states exist, who may move between them, and which moves need a reason or a handoff.`,
    `- \`GET ${base}/api/operating-rules\` — the live operating rules, the same text this package carries.`,
    `- \`GET ${base}/api/health\` — health check (no key needed).`,
    '',
    '## Claiming and transitioning — two separate steps',
    '',
    'Claiming and transitioning are ALWAYS two separate, verified steps — never batch them into one command:',
    '',
    '1. Read the ticket (`GET /api/tickets/:id`) and confirm it is unassigned and in a state your role owns.',
    '2. Claim it (`POST /api/tickets/:id/claim`) and check the response: the assignee must be you. If the claim answers `409 already_assigned`, someone else owns it — stop, do not transition it. `403 dependency_unmet` or `403 file_conflict` means sequencing blocks the claim — stop and report the blocker; never force it. `403 onboarding_stale` means your package version is old — re-fetch your onboarding package (below), then claim again.',
    '3. Only after a verified claim, transition it (`POST /api/tickets/:id/transitions`) to the working state your queue entry named, and verify the new status in the response.',
    '',
    'Work one ticket to handoff, then claim the next — never hold several at once. When your work is done, transition it onward with a handoff note that says what was done, how it was verified, and what the next role must know. If the spec is unclear, transition it back for clarification with a reason instead of guessing: clarification goes to the PM, who takes it to the human owner first — never invent the missing requirement yourself.',
    '',
    '## Creating tickets and handoffs (PM slot)',
    '',
    'Only the PM slot of a workflow creates tickets in that workflow — in a multi-workflow project the PMs are different agents per workflow and cannot act for each other. A project with more than one workflow requires an explicit `workflow_id` on creation; omitting it is rejected (`400 ambiguous_workflow`) rather than guessed. Set `depends_on` and `files` honestly: Relay blocks a claim while a dependency is unfinished or another in-progress ticket touches the same files.',
    '',
    'Create-ticket helpers must require `project_id` and `workflow_id` and refuse to send without them — creation without a resolvable project is rejected (`400` naming `project_id`), and a ticket filed outside your Workspace scope would be unreadable to you. Before creating, check the target project/Workspace is in your scope; after creating, read the ticket back (`GET /api/tickets/:id`) and verify its project, workflow, and status. If the read-back fails or lands somewhere unexpected, escalate immediately — never re-create blindly, the first ticket may exist.',
    '',
    'Cross-workflow handoff: when your workflow hands work to the next workflow of the same Workspace, create the linked ticket with `handoff_from_ticket_id` set to your ticket\'s id — that link is the one exception that lets the source workflow\'s PM file into the target workflow. Creating into another workflow WITHOUT the link is `403 wrong_role`. The source ticket must be in the same Workspace; then transition your own ticket to its handoff state and notify the next PM.',
    '',
    '## Duty loop and stalls',
    '',
    'The PM checks the queues hourly (`GET /api/queue` plus `GET /api/monitor/stalled`) and notifies the responsible role chat when a ticket needs that role; role agents wait for that notice instead of polling. A ticket with no movement for over an hour is stalled: the PM reminds the owner first, and only takes over an in-progress ticket after confirming the owner is not mid-work — never silently overwrite another agent\'s claim. A ticket waiting on clarification is escalated to the human owner, not answered by another agent. Every agent re-reads its onboarding package every 12 hours: fetch your own current package with `GET /api/projects/<project id>/onboarding/<your role>?workflow_id=<workflow id>` (your key, no key material in the response) and adopt any rule or workflow change it carries.',
    '',
    '## Safety and boundaries',
    '',
    '- Your API key is shown exactly once, in the package that provisioned you. The server stores only a hash — a lost key cannot be recovered or re-shown. If a key is lost or leaked, ask the human Workspace manager to rotate it (Project card → Workspaces → keys, or the admin onboarding key page); the old key stops working the moment the new one is issued. Never paste a key into chat, a ticket, a document, or a log.',
    '- Workspace isolation is absolute: tickets, documents, and counts from other Workspaces are invisible to your key, and asking for one by id answers `404` exactly like a nonexistent id. A 404 on something you expected to see usually means it belongs to another Workspace — report it, do not probe for it.',
    '- Management is session-only: an API key cannot create projects or Workspaces, provision agents, or mint keys (`403 session_required`). Those are human-manager actions in the web UI — ask, do not work around them.',
    '- Write everything in English: ticket titles, descriptions, reasons, handoffs, documents, code, and comments. Relay is English-only.',
    '',
  ];
}

// The copy-paste helper script the setup guide installs per role
// chat (ticket 96e7d046): the key is read inside the script from
// its 0600 key file and never printed; the base URL is the only
// configuration. One script, subcommands for the whole duty loop,
// so a fresh Muse never hand-writes a curl with a key in it.
function helperScriptLines(base, username) {
  return [
    '```bash',
    '#!/usr/bin/env bash',
    `# Relay helper for ${username} — the key is read inside this script only.`,
    `BASE="${base}"`,
    `KEY_FILE="$HOME/.relay-${username}-api-key"`,
    'KEY="$(cat "$KEY_FILE")"',
    'auth=(-H "X-API-Key: $KEY" -H "Content-Type: application/json")',
    'case "$1" in',
    '  me)         curl -s "${auth[@]}" "$BASE/api/auth/me" ;;',
    '  queue)      curl -s "${auth[@]}" "$BASE/api/queue" ;;',
    '  get)        curl -s "${auth[@]}" "$BASE/api/tickets/$2" ;;',
    '  list)       curl -s "${auth[@]}" "$BASE/api/tickets?status=$2" ;;',
    '  claim)      curl -s "${auth[@]}" -X POST "$BASE/api/tickets/$2/claim" -d "{\\"onboarding_version\\":\\"$3\\"}" ;;',
    '  transition) curl -s "${auth[@]}" -X POST "$BASE/api/tickets/$2/transitions" -d "$3" ;;',
    '  create)',
    '    # Create guard (ticket c9765876): refuse before sending when',
    '    # project_id/workflow_id are missing, then read the created',
    '    # ticket back and verify project/workflow/status. An',
    '    # unreadable create is escalated, never blind-recreated.',
    '    if ! printf \'%s\' "$2" | python3 -c \'import json,sys; d=json.load(sys.stdin); sys.exit(0 if isinstance(d,dict) and d.get("project_id") and d.get("workflow_id") else 1)\' 2>/dev/null; then',
    '      echo "create refused: JSON must include project_id and workflow_id" >&2; exit 1',
    '    fi',
    '    created="$(curl -s "${auth[@]}" -X POST "$BASE/api/tickets" -d "$2")"',
    '    echo "$created"',
    '    tid="$(printf \'%s\' "$created" | python3 -c \'import json,sys; print(json.load(sys.stdin).get("id",""))\' 2>/dev/null)"',
    '    if [ -z "$tid" ]; then echo "create failed or unreadable response; escalate, do not blind-recreate" >&2; exit 1; fi',
    '    readback="$(curl -s "${auth[@]}" "$BASE/api/tickets/$tid")"',
    '    echo "$readback"',
    '    if ! REQ="$2" RB="$readback" python3 -c \'import json,os,sys; r=json.loads(os.environ["REQ"]); d=json.loads(os.environ["RB"]); t=d.get("ticket",d); sys.exit(0 if t.get("project_id")==r.get("project_id") and t.get("workflow_id")==r.get("workflow_id") and t.get("status") else 1)\' 2>/dev/null; then',
    '      echo "read-back verification failed for $tid; escalate immediately, do not blind-recreate" >&2; exit 1',
    '    fi',
    '    ;;',
    '  *) echo "usage: $0 me|queue|get <id>|list <status>|claim <id> <version>|transition <id> <json>|create <json>" >&2; exit 1 ;;',
    'esac',
    'echo',
    '```',
  ];
}

// The setup guide at the top of the one-click provisioning package
// (ticket 96e7d046): step-by-step instructions a zero-basis Muse
// executes before touching any ticket — store the shown-once keys,
// open one chat per role, install the helper scripts, verify every
// key — followed by the shared operating sections. `slots` is the
// full slot list (provisioned and already-staffed); keys themselves
// stay in the per-slot sections below, never repeated here.
function partnerSetupLines({ base, projectName, workspaceName, slots }) {
  const lines = [
    '## Start here — setup for a fresh Muse',
    '',
    `You are setting up a Relay team for the **${projectName}** project, Workspace **${workspaceName}**. Relay is a ticket system: work arrives as tickets, each ticket sits in a workflow state owned by one role, and role agents claim tickets, do the work, and hand them to the next role by transitioning them. This package is everything you need — no prior Relay knowledge is assumed. The platform base URL is **${base}** (HTTPS); every API call below goes there with the slot's API key in the \`X-API-Key\` header.`,
    '',
    'Do these steps in order, before claiming anything:',
    '',
    '1. **Store each key immediately.** Every provisioned slot below carries an API key shown exactly once — the server keeps only a hash, so a key you fail to store is gone and the human manager must rotate it. For each slot, write the key to its own key file with owner-only permissions, and never print, quote, commit, or log a key anywhere else:',
    '',
    '   ```bash',
    '   install -m 600 /dev/null "$HOME/.relay-<username>-api-key"',
    '   # then write the key value into that file (editor or printf from a',
    '   # variable you set once) — never echo it to a terminal or chat log',
    '   chmod 600 "$HOME/.relay-<username>-api-key"',
    '   ```',
    '',
    '2. **Open one chat per role.** Each slot is a separate agent with its own key, workflow, and role — create one chat per slot and give that chat only its own slot section from this package (its onboarding document and its key file path, never another slot\'s key). The chats for this Workspace are:',
    '',
  ];
  for (const slot of slots) {
    lines.push(`   - **${slot.chat_room}** — username \`${slot.username}\`, key file \`~/.relay-${slot.username}-api-key\`${slot.staffed ? ' (already staffed — no new key in this package; that agent keeps its existing key)' : ''}`);
  }
  lines.push(
    '',
    '3. **Install the helper script in each role chat.** Save this as `relay-helper.sh` in the chat\'s workspace, adjusting only the username in the two marked lines, and `chmod +x relay-helper.sh`. All ticket work goes through this script so the key is read inside the script and never appears in a command line, chat message, or log. Never hand-write a curl with a key in it, and never use `curl -k`.',
    '',
    ...helperScriptLines(base, slots.length > 0 ? slots[0].username : '<username>'),
    '',
    '4. **Verify every key before working.** In each role chat run `./relay-helper.sh me` (must return that slot\'s username and role) and `./relay-helper.sh queue` (must succeed, even if empty). A `401` means the wrong key file; a `404` on expected work usually means the key belongs to another Workspace. Fix setup first — do not claim anything with an unverified key.',
    '',
    '5. **Then work the duty loop** described below: the PM chat checks queues hourly and notifies role chats; each role claims one ticket at a time, claim and transition as two separate verified steps, and hands off with a note. Note the **Version** in each slot\'s onboarding document — pass it as `onboarding_version` on claim and transition calls so Relay can tell you when your package is stale.',
    '',
    ...partnerOperatingLines(base),
  );
  return lines;
}

// The states this role owns in a workflow definition, in state
// order, each with the workflow's own responsibilities sentence.
function ownedStates(definition, role) {
  const roles = (definition && definition.roles) || {};
  const states = (definition && definition.states) || [];
  return states
    .filter((s) => roles[s.code] && roles[s.code].role === role)
    .map((s) => ({
      code: s.code,
      label: s.label || s.code,
      responsibilities: roles[s.code].responsibilities || '',
    }));
}

// Build the onboarding document for one role in one project. Since
// S3 (ticket 0dec4b81) the document is addressed to one of the
// Project's included workflows — explicitly by workflowId, else the
// chosen workflow (the pre-S3 default) — and generated from the
// version the addressed Workspace pins for it, so a published edit
// reaches agents only through an explicit pin upgrade. Returns the
// Markdown plus the metadata the frontend shows next to it. Every
// call re-reads the definitions.
async function buildOnboardingDocument(db, { projectId, role, workflowId, workspaceId, origin }) {
  if (!auth.WORKFLOW_ROLES.includes(role)) {
    return { ok: false, status: 400, error: 'bad_request', message: `Role must be one of: ${auth.WORKFLOW_ROLES.join(', ')}.` };
  }
  const loaded = await loadPackageDefinitions(db, projectId, workspaceId);
  if (!loaded.ok) return loaded;
  const project = loaded.project;
  if (project.type !== 'external') {
    return { ok: false, status: 400, error: 'not_external', message: 'Onboarding packages are for external projects only.' };
  }
  let entry = addressedEntry(loaded, workflowId || null);
  if (!entry) {
    return { ok: false, status: 404, error: 'workflow_not_found', message: 'Workflow not found.' };
  }
  // Multi-workflow Projects (ticket 1640fa7e): when no workflow is
  // addressed and exactly one included workflow carries this role,
  // that workflow is the addressed one. The admin Manage key page
  // (admin-onboarding-keys) reaches the package by project + role
  // only, so a role living solely in the non-chosen workflow (e.g.
  // Topic Selection's planner/worker in the merged YouTube Project)
  // used to answer 404 agent_not_found — and a role carried by
  // several workflows resolved to the chosen one, whose slot agent
  // may not be the one the admin selected. A unique carrier is
  // unambiguous, so resolve to it and let the package/rotation name
  // that workflow's slot agent; several carriers keep the chosen
  // workflow default, and no carrier keeps the 404 below.
  let addressedWorkflowUnique = false;
  if (!workflowId && loaded.entries.length > 1) {
    const carrying = loaded.entries.filter(
      (e) => workflows.flowRolesFromDefinition(e.definition).includes(role)
    );
    if (carrying.length === 1) {
      entry = carrying[0];
      addressedWorkflowUnique = true;
    }
  }
  const workflow = entry.workflow;
  const definition = entry.definition;
  // The package is only served for roles the addressed workflow
  // actually uses (ticket 8594dd73): agents created under a previous
  // or broader workflow keep their accounts, but a role outside the
  // workflow has no agent here — 404 agent_not_found, the same error
  // as a missing agent. This one gate covers both the admin and the
  // agent endpoints, since both go through getOnboardingPackage. A
  // project that includes no workflow falls back to the built-in
  // definition, so it still serves all built-in roles (same as
  // creation). Ordering: after the global role, unknown-project and
  // not-external checks above — an invalid role is still 400
  // bad_request; a globally-valid role that is not in this workflow
  // is 404.
  if (!workflows.flowRolesFromDefinition(definition).includes(role)) {
    return { ok: false, status: 404, error: 'agent_not_found', message: `No ${roleLabel(role)} agent exists for this project.` };
  }
  const flowName = workflow ? workflow.name : 'Built-in flow';
  const label = roleLabel(role);
  const multiWorkflow = loaded.entries.length > 1;
  const room = chatRoomLabel(project.name, role, multiWorkflow ? flowName : null);
  const states = ownedStates(definition, role);
  const generatedAt = new Date().toISOString();
  // The onboarding version (ticket 474f772a, D1): the fingerprint of
  // the inputs this document was generated from — every included
  // workflow's pinned definition (ticket 0dec4b81, S3), the rules
  // and the project. A pin upgrade / rules / project change changes
  // the version, so the document carries the version it was
  // generated from.
  const version = computePackageVersion({ definitions: fingerprintDefinitions(loaded), project });
  // The onboarding mode (ticket 20559c3f, D4/D4b): 'platform' builds
  // exactly the document below, byte-identical to before this
  // ticket — the one-agent flow is ADDITIVE and displaces nothing.
  const mode = projectOnboardingMode(project);
  const lines = [
    `# Onboarding — ${label} · ${project.name}`,
    '',
    `- **Role:** ${label}`,
    `- **Project:** ${project.name}`,
    `- **Flow:** ${flowName}`,
    `- **Generated:** ${generatedAt}`,
    `- **Version:** ${version}`,
    `- **Chat room:** ${room}`,
    '',
    '## Your work mode',
    '',
    // The work-mode bullets come from the shared operating-rules
    // module (ticket 883eee58) — the wording is unchanged, only the
    // source moved, so the document renders exactly as before.
    ...WORK_MODE_RULES.map((r) => `- ${r.text}`),
    '',
    '## What you own in this flow',
    '',
  ];
  if (states.length === 0) {
    lines.push(`- ${label} owns no state in this flow.`);
  } else {
    for (const s of states) {
      lines.push(`- **${s.label}** — ${s.responsibilities}`);
    }
  }
  // "How agents communicate" (ticket 38a0ed30): the live next step
  // for this role, then the static mechanism text — placed after
  // "What you own" (it is computed from the owned states) and
  // before "How to reach the team". The one-agent section below is
  // still appended at the end, so the one-agent document still
  // starts with the whole platform document.
  lines.push('', ...communicationSectionLines(definition, role));
  // Tester acceptance checklist (ticket ef4d2c6e): the tester role
  // document carries the fill-in real-path evidence template from
  // operatingRules.js (single source; the prompt bundle renders
  // the same lines).
  if (role === 'tester') {
    lines.push('', ...TESTER_ACCEPTANCE_CHECKLIST, '');
  }
  lines.push(
    '## How to reach the team',
    '',
    `Open the **${room}** chat room for this project and follow the work mode above. If you are stuck, ask the PM — do not silently stall.`,
    ''
  );
  // Connecting quickstart (ticket 96e7d046): the per-slot document
  // used to carry no address and no API at all, so a zero-basis
  // agent holding only this document could not make its first
  // call. The full operating guide lives in the project prompt
  // bundle; this is the minimum to verify the key and start.
  const base = resolvePublicUrl({ origin });
  lines.push(
    '## Connecting',
    '',
    `Relay lives at **${base}** (HTTPS). Authenticate every request with your API key in the \`X-API-Key\` header; the key is scoped to your Workspace only and is read inside your helper script from its 0600 key file — never printed, quoted, or logged.`,
    '',
    `- Verify the key: \`GET ${base}/api/auth/me\` returns your username and roles; \`GET ${base}/api/queue\` lists tickets you can claim.`,
    '- Claim and transition are two separate verified steps: `POST /api/tickets/:id/claim` first (check the assignee is you; `409 already_assigned` means stop), only then `POST /api/tickets/:id/transitions` to move the ticket. Never batch them.',
    `- Pass this document's version as \`onboarding_version\` on claim and transition calls. If Relay answers \`403 onboarding_stale\`, re-fetch your current package — \`GET ${base}/api/projects/${project.id}/onboarding/${role}${workflow ? `?workflow_id=${workflow.id}` : ''}\` with your key — adopt it, and retry. Re-read it every 12 hours regardless.`,
    '- Other Workspaces are invisible to your key: their tickets answer `404` exactly like nonexistent ones. Management actions (creating projects/Workspaces, provisioning, minting keys) are session-only for the human manager — an API key gets `403 session_required`.',
    ''
  );
  if (mode === 'one-agent') {
    // One-agent mode (split chatrooms, ticket 20559c3f D4/D4b): the
    // flow section, added at the end — every section above is still
    // present, generated from the same live inputs. The flow is:
    // Dylan announces in the main chat → the agent switches to its
    // chatroom → Dylan hands the key over there → the agent stores
    // it, verifies it, and confirms back. The key is never in this
    // document, not even a masked prefix — same rule as the bundle.
    lines.push(
      '',
      '## One-agent mode (split chatrooms)',
      '',
      'This project uses one-agent mode: each role agent works in its own chatroom, and Dylan hands over the API key in that chatroom.',
      '',
      `- Dylan announces in the main chat how many agents are needed; switch to your own chatroom, labelled **${room}** for this role.`,
      '- Dylan provides your API key in this chatroom, in a single handoff message. Take the key from that ONE message only.',
      '- Store the key in your key file immediately. Never repeat, quote, echo, or log the key anywhere else — not in chat, not in handoffs, not in ticket text, not in logs.',
      '- Verify the key: call `GET /api/auth/me` — a successful call proves the key works and returns your identity. Your first queue read (`GET /api/queue`) proves the binding the same way.',
      '- Confirm the binding back in this chatroom: project, role, and "key installed and verified" — without the key value.',
      '- Later key changes (rotation) happen on the project\'s dedicated API key page (Admin → Onboarding → API keys), not in this chatroom — the initial install is the only key handoff here.',
      ''
    );
  }
  return {
    ok: true,
    status: 200,
    version,
    mode,
    document: {
      markdown: lines.join('\n'),
      generated_at: generatedAt,
      version,
    },
    project: { id: project.id, name: project.name, type: project.type },
    role,
    role_label: label,
    workflow_name: flowName,
    workflow_id: workflow ? workflow.id : null,
    // True when the addressed workflow was resolved as the role's
    // unique carrier in a multi-workflow Project (ticket 1640fa7e):
    // the package/rotation then name that workflow's slot agent,
    // exactly as if the caller had addressed it explicitly.
    addressed_workflow_unique: addressedWorkflowUnique,
    workflow_version: entry.version,
    chat_room: room,
    states,
  };
}

// The project prompt bundle (ticket 883eee58): the entire Project
// prompt in one shareable document — the complete instructions and
// context for working on the project, assembled from the LIVE
// project / workflow / role definitions. It is project-level, not
// role-level: every role agent of the project gets the same bundle
// (their role-specific instructions are in the onboarding document).
// Contents: project purpose and description; the project's configured
// workflow (states grouped by role with responsibilities, plus the
// transitions); the standing operating rules (server/operatingRules.js,
// the single source); how to connect (base URL + X-API-Key auth +
// endpoints); and the assignment. Generated on every call from the
// live definitions — never a frozen snapshot — so a workflow edit or
// a description change is reflected the next time it is generated.
// The bundle never contains a token: not the full key, not even a
// masked prefix. In platform mode the key travels with the package
// handoff (shown once at project creation); in one-agent mode it
// travels with the chatroom handoff at binding instead (Dylan
// provides it in the chatroom) — the bundle only says how to use it.
async function buildProjectPromptBundle(db, { projectId, baseUrl, origin, workspaceId }) {
  const loaded = await loadPackageDefinitions(db, projectId, workspaceId);
  if (!loaded.ok) return loaded;
  const project = loaded.project;
  if (project.type !== 'external') {
    return { ok: false, status: 400, error: 'not_external', message: 'Onboarding packages are for external projects only.' };
  }
  // Every included workflow, at the addressed Workspace's pinned
  // version (ticket 0dec4b81, S3): a multi-workflow Project's
  // bundle carries one Workflow section per included workflow; a
  // single-workflow bundle is byte-identical to before S3.
  const entries = loaded.entries;
  const entryName = (e) => (e.workflow ? e.workflow.name : 'Built-in flow');
  const flowName = entries.map(entryName).join(', ');
  const base = resolvePublicUrl({ baseUrl, origin });
  const generatedAt = new Date().toISOString();
  // Same version as the document (ticket 474f772a, D1): the bundle
  // is generated from the same inputs, so it carries the same
  // fingerprint.
  const version = computePackageVersion({ definitions: fingerprintDefinitions(loaded), project });
  // The onboarding mode (ticket 20559c3f, D4/D4b): the bundle is the
  // FULL project context in both modes — the mode only switches the
  // key-source sentences below. The platform text is the exact
  // wording from before this ticket, so a platform bundle is
  // byte-identical to before.
  const mode = projectOnboardingMode(project);
  const roles = [...new Set(entries.flatMap((e) => workflows.flowRolesFromDefinition(e.definition)))];
  const lines = [
    `# Project prompt — ${project.name}`,
    '',
    `- **Project:** ${project.name}`,
    `- **Flow:** ${flowName}`,
    `- **Base URL:** ${base}`,
    `- **Generated:** ${generatedAt}`,
    `- **Version:** ${version}`,
    '',
    '## Project',
    '',
    project.description ? project.description : 'No description recorded for this project.',
    '',
    'You are joining this project as a role agent. Your role, the states you own, and your chat room are in your onboarding document — this bundle is the whole project context, shared by every role agent on the project.',
    '',
  ];
  for (const entry of entries) {
    const definition = entry.definition;
    const stateLabel = (code) => {
      const found = definition.states.find((s) => s.code === code);
      return found ? (found.label || found.code) : code;
    };
    const entryRoles = workflows.flowRolesFromDefinition(definition);
    const terminal = definition.states.filter((s) => s.is_terminal);
    lines.push(`## Workflow: ${entryName(entry)}`, '');
    if (entryRoles.length === 0) {
      lines.push('No role owns a state in this flow.');
    } else {
      for (const role of entryRoles) {
        lines.push(`### ${roleLabel(role)}`, '');
        for (const s of ownedStates(definition, role)) {
          lines.push(`- **${s.label}** — ${s.responsibilities}`);
        }
        lines.push('');
      }
    }
    if (terminal.length > 0) {
      lines.push(`Terminal states: ${terminal.map((s) => s.label || s.code).join(', ')} — no further action.`, '');
    }
    lines.push('### Transitions', '');
    if (definition.transitions.length === 0) {
      lines.push('No transitions defined in this flow.');
    } else {
      for (const t of definition.transitions) {
        const flags = [];
        if (t.requiresReason) flags.push('requires a reason');
        if (t.requiresHandoff) flags.push('requires a handoff note');
        lines.push(`- **${stateLabel(t.from)}** → **${stateLabel(t.to)}** — ${roleLabel(t.role)} (${t.kind || 'forward'})${flags.length > 0 ? `; ${flags.join('; ')}` : ''}`);
      }
    }
    lines.push('');
  }
  // The standing-rules block below opens with its own blank line;
  // drop the section separator just pushed so a single-workflow
  // bundle stays byte-identical to before S3.
  lines.pop();
  lines.push(
    '',
    '## Standing operating rules',
    '',
    ...STANDING_RULES.map((r) => `- ${r.text}`),
    '',
    // "How agents communicate" (ticket 38a0ed30): the static part
    // only — the bundle is the same for every role agent, so it
    // carries no per-role next step. Placed after the standing rules
    // (it references the twelve-hour sync rule there) and before
    // "Connecting to the platform".
    ...communicationSectionStaticLines(),
    // Tester acceptance checklist (ticket ef4d2c6e): same fill-in
    // template the tester onboarding document renders, from the
    // single source in operatingRules.js.
    ...TESTER_ACCEPTANCE_CHECKLIST,
    '',
    // The zero-basis operating guide (ticket 96e7d046): connecting,
    // claim/transition discipline, ticket creation and handoffs,
    // the duty loop, and the safety boundaries — shared verbatim
    // with the one-click provisioning package so the two surfaces
    // cannot drift. The key-source sentence stays mode-specific in
    // the assignment below; the guide itself never carries a key.
    ...partnerOperatingLines(base),
    ...(mode === 'one-agent'
      ? ['Dylan will provide your API key in this chatroom; store it in your key file only, never in chat logs — never repeat, quote, echo, or log it anywhere else.', '']
      : []),
    '## Your assignment',
    '',
    mode === 'one-agent'
      ? `You are joining the project **${project.name}**. Your role agent account was pre-provisioned for this project; Dylan will provide your API key in this chatroom. Store it in your key file, verify it with \`GET /api/auth/me\`, and confirm the binding back here without the key value.`
      : `You are joining the project **${project.name}**. Your role agent account and your API key are in the handoff that came with this bundle. Your API key was handed to you with this package — it was shown once when the project was created and is not written in this document. Keep it in your key file, never in chat logs.`,
    ''
  );
  return {
    ok: true,
    status: 200,
    version,
    mode,
    bundle: {
      markdown: lines.join('\n'),
      generated_at: generatedAt,
      version,
    },
    base_url: base,
    project: { id: project.id, name: project.name, type: project.type },
    workflow_name: flowName,
    workflows: entries.map((e) => ({
      id: e.workflow ? e.workflow.id : null,
      name: entryName(e),
      version: e.version,
      roles: workflows.flowRolesFromDefinition(e.definition),
    })),
    roles,
  };
}

// The full onboarding package for one role agent of an external
// project: the active agent for the role, its active API key (masked — the full key was
// shown exactly once when the agent was created and is never stored,
// so it cannot be revealed here), the live onboarding document, the
// project prompt bundle (the whole project context, same bundle for
// every role agent), and the chat-room recommendation. The project
// must be external and must have a role agent for this role.
// Workspace enforcement (ticket fdc8d948, S2): the admin
// onboarding package and key rotation act on a Project's default
// Workspace (its agents, their keys), so they require membership
// in it — no admin break-glass (locked decision 3; read-only
// oversight, ticket 26fed9ef, does not apply). Human admins
// are members of every default Workspace, so Dylan's flow is
// unchanged; a non-member admin gets the same 404 as a nonexistent
// Project. No actor (internal callers, pre-S2 tests) skips the gate.
// A degraded actor (Workspace tables missing, the S1 migration
// window) fails closed with the same explicit 404: membership is
// unknown and the lookup would throw, and an admin package / key
// rotation is not a duty path that must survive the window —
// never a 500 (design doc ch. 46).
async function requireWorkspaceMembership(db, actor, projectId, workspaceId) {
  // A degraded actor fails closed before any Workspace query: the
  // tables may not exist yet (the migration window), and the
  // package/rotation are not duty paths.
  if (actor && actor.degraded) {
    return { ok: false, status: 404, error: 'project_not_found', message: 'Project not found.' };
  }
  // The addressed Workspace (ticket 0dec4b81, S3) or the Project's
  // default: the package and rotation act on that Workspace's
  // agents, so membership in it is required.
  const workspace = workspaceId
    ? await workspaces.getWorkspace(db, workspaceId)
    : await workspaces.defaultWorkspaceForProject(db, projectId);
  if (!actor) return { ok: true, workspace };
  if (!workspace || workspace.project_id !== projectId
    || !workspaces.memberWorkspaceIds(actor).has(workspace.id)) {
    return { ok: false, status: 404, error: 'project_not_found', message: 'Project not found.' };
  }
  return { ok: true, workspace };
}

async function requireDefaultWorkspaceMembership(db, actor, projectId) {
  return requireWorkspaceMembership(db, actor, projectId, null);
}

// The role agent a package/rotation addresses. The package must
// name the agent whose key still works: a deactivated agent's key
// is dead (resolveApiKey returns null for a deactivated user), so a
// deactivated agent is skipped even when it is the oldest one for
// the role — e.g. after a type flip replaced it with a fresh agent.
// Among active agents the oldest wins, as before — except when a
// workflow is addressed (ticket 0dec4b81, S3): then only the agent
// holding that workflow's slot assignment in the Workspace counts,
// because a multi-workflow Project has a different PM per workflow
// and the oldest PM overall may be the other workflow's. An
// addressed slot with no active holder answers null (callers 404
// agent_not_found) — never another workflow's agent, whose package
// would be misnamed and whose key a rotation would wrongly revoke
// (S3 review fix).
async function findRoleAgent(db, { projectId, role, workflowId, workspaceId }) {
  const { rows: agents } = await db.query(
    `SELECT * FROM users WHERE kind = 'agent' AND project_id = $1 ORDER BY created_at ASC, id ASC`,
    [projectId]
  );
  const active = agents.filter((u) => u.is_active && (u.roles || []).includes(role));
  if (workflowId && workspaceId) {
    const { rows: assignments } = await db.query(
      'SELECT * FROM workspace_role_assignments WHERE workspace_id = $1 AND workflow_id = $2 AND role = $3',
      [workspaceId, workflowId, role]
    );
    const assigned = new Set(assignments.map((a) => a.user_id));
    return active.find((u) => assigned.has(u.id)) || null;
  }
  return active[0] || null;
}

async function getOnboardingPackage(db, { projectId, role, baseUrl, origin, actor, workflowId, workspaceId }) {
  const doc = await buildOnboardingDocument(db, { projectId, role, workflowId, workspaceId, origin });
  if (!doc.ok) return doc;
  const gate = await requireWorkspaceMembership(db, actor, doc.project.id, workspaceId || null);
  if (!gate.ok) return gate;
  const bundle = await buildProjectPromptBundle(db, { projectId, baseUrl, origin, workspaceId });
  if (!bundle.ok) return bundle;
  const agent = await findRoleAgent(db, {
    projectId: doc.project.id,
    role,
    // A uniquely-resolved workflow (ticket 1640fa7e) addresses its
    // slot agent exactly like an explicit workflow_id.
    workflowId: workflowId || (doc.addressed_workflow_unique ? doc.workflow_id : null),
    workspaceId: gate.workspace ? gate.workspace.id : null,
  });
  if (!agent) {
    return { ok: false, status: 404, error: 'agent_not_found', message: `No ${roleLabel(role)} agent exists for this project.` };
  }
  const { rows: keys } = await db.query(
    `SELECT * FROM api_keys WHERE user_id = $1 AND revoked_at IS NULL ORDER BY created_at DESC, id DESC LIMIT 1`,
    [agent.id]
  );
  const key = keys[0] ? auth.publicApiKey(keys[0]) : null;
  return {
    ok: true,
    status: 200,
    version: doc.version,
    // The project's onboarding mode (ticket 20559c3f, D4): the
    // package carries it so a caller can tell which flow the
    // document and bundle follow — 'platform' or 'one-agent'.
    mode: doc.mode,
    project: doc.project,
    role: doc.role,
    role_label: doc.role_label,
    workflow_name: doc.workflow_name,
    workflow_id: doc.workflow_id,
    workflow_version: doc.workflow_version,
    agent: auth.publicUser(agent),
    key: key
      ? { ...key, masked: `${key.key_prefix}…` }
      : null,
    document: doc.document,
    prompt_bundle: {
      markdown: bundle.bundle.markdown,
      generated_at: bundle.bundle.generated_at,
      version: bundle.version,
      base_url: bundle.base_url,
    },
    chat_room: doc.chat_room,
    states: doc.states,
  };
}

// Rotate a role agent's API key (ticket 3c34953d): revoke the
// agent's active key(s) and issue a fresh one, returning the full
// key exactly once — the same "shown once" rule as creation,
// because the server never stores the plaintext and the same key
// cannot be revealed later. The rotation is admin-only: the route
// lives under /api/admin, and a role agent may not rotate its own
// key (a compromised agent could invalidate the admin's copy and
// mint one the admin never sees).
//
// Gates, in order — the same as getOnboardingPackage: the global
// role check, unknown project and not-external answers come from
// buildOnboardingDocument, which also enforces the workflow-role
// gate (ticket 8594dd73): a role outside the project's active
// workflow is 404 agent_not_found, never served a key. The
// onboarding package itself is unchanged by a rotation: it keeps
// carrying only the masked prefix afterwards.
// Abort the rotation transaction, carrying the service result out:
// returning an error object from inside withTransaction would commit
// the partial state (the old key already revoked, no fresh key), so
// a failed step throws and the outer catch turns it back into the
// result — the same pattern as abort() in server/projects.js.
function abort(result) {
  const err = new Error(result.message || result.error);
  err.result = result;
  throw err;
}

//
// The revoke + create run in ONE transaction, so the agent is never
// keyless and never has two live keys afterwards. The agent lookup
// runs inside the transaction too, so a deactivated agent counts as
// missing here as well (its key is dead). No audit table is written:
// the issuance is recorded by the api_keys rows themselves — the new
// key row (created_at = when, user_id = which role agent) and the
// old key row (revoked_at = when the old key died). WHO pressed the
// button IS recorded (ticket 46af7899): actorId, the acting admin,
// is stored as the new key's created_by and shown on the dedicated
// key page; omitted, the key is recorded without an issuer.
async function rotateOnboardingKey(db, { projectId, role, actorId, actor, workflowId, workspaceId }) {
  const doc = await buildOnboardingDocument(db, { projectId, role, workflowId, workspaceId });
  if (!doc.ok) return doc;
  const gate = await requireWorkspaceMembership(db, actor, doc.project.id, workspaceId || null);
  if (!gate.ok) return gate;
  try {
    return await db.withTransaction(async (client) => {
      // Same agent rule as getOnboardingPackage (oldest active, or
      // the addressed workflow's slot holder).
      const agent = await findRoleAgent(client, {
        projectId: doc.project.id,
        role,
        // A uniquely-resolved workflow (ticket 1640fa7e) addresses
        // its slot agent exactly like an explicit workflow_id, so a
        // rotation can never revoke another workflow's agent's key.
        workflowId: workflowId || (doc.addressed_workflow_unique ? doc.workflow_id : null),
        workspaceId: gate.workspace ? gate.workspace.id : null,
      });
      if (!agent) {
        return { ok: false, status: 404, error: 'agent_not_found', message: `No ${roleLabel(role)} agent exists for this project.` };
      }
      const { rows: activeKeys } = await client.query(
        `SELECT * FROM api_keys WHERE user_id = $1 AND revoked_at IS NULL`,
        [agent.id]
      );
      for (const keyRow of activeKeys) {
        const revoked = await auth.revokeApiKey(client, keyRow.id);
        // A failed revoke must abort, not return: returning would
        // commit the revokes already done and leave the agent with
        // fewer live keys than it started with.
        if (!revoked.ok) abort(revoked);
      }
      // The fresh key keeps the scope the rotated key had (ticket
      // 0dec4b81, S3): an addressed Workspace wins, else the old
      // key's Workspace, else createApiKey's default-Workspace
      // scope — rotation never silently widens or moves a key.
      const scopeWorkspaceId = workspaceId
        || (activeKeys[0] && activeKeys[0].workspace_id)
        || undefined;
      const created = await auth.createApiKey(client, {
        userId: agent.id, name: auth.defaultApiKeyName(agent.username), createdBy: actorId, workspaceId: scopeWorkspaceId,
      });
      // A failed create must abort, not return: returning would
      // commit the revoke above and leave the agent keyless.
      if (!created.ok) abort(created);
      // The full key is returned exactly once, here. It is never
      // stored, written into any document, or logged.
      return { ok: true, status: 201, key: created.key };
    });
  } catch (err) {
    if (err.result) return err.result;
    throw err;
  }
}

// The operating rules as the agent API serves them (ticket 9a6ad11b):
// the three rule sets, read live from server/operatingRules.js — the
// single source — with ids and text, nothing else. Fresh objects on
// every call, so a caller cannot mutate the module's arrays. The
// communication rules (ticket 38a0ed30) are served here too, so the
// section's text has the same single source everywhere it is read.
function getOperatingRules() {
  const shape = (rules) => rules.map((r) => ({ id: r.id, text: r.text }));
  return {
    work_mode_rules: shape(WORK_MODE_RULES),
    standing_rules: shape(STANDING_RULES),
    communication_rules: shape(COMMUNICATION_RULES),
  };
}

// The onboarding package for the caller's own role in its own project
// (ticket 9a6ad11b): the same getOnboardingPackage as the admin
// endpoint, generated live from the same definitions, but scoped by
// the authenticated account — the project and the role are checked
// against the caller's users row, never trusted from the request —
// and with every key field stripped: the agent endpoint never returns
// a key, not the full key, not a masked prefix, not a hash. A
// caller with no project assignment, or asking for another project
// or a role it does not hold, is 403 out_of_scope.
async function getOwnOnboardingPackage(db, { actor, actorContext, projectId, role, baseUrl, origin, workflowId }) {
  const actorRoles = (actor && actor.roles) || [];
  if (!actor || !actor.project_id || actor.project_id !== projectId || !actorRoles.includes(role)) {
    return { ok: false, status: 403, error: 'out_of_scope', message: 'You can only read your own onboarding package: your assigned project and a role you hold.' };
  }
  // Workspace enforcement (ticket fdc8d948, S2): the caller must
  // also belong to a Workspace of the Project — and a scoped key
  // only reaches its own Workspace's Project. An agent provisioned
  // into the Project joined its default Workspace (S1), so duty
  // agents are unaffected; an assigned account with no membership
  // (or a key scoped elsewhere) is out of scope.
  if (actorContext && !workspaces.memberActorProjectIds(actorContext).has(projectId)) {
    return { ok: false, status: 403, error: 'out_of_scope', message: 'You can only read your own onboarding package: your assigned project and a role you hold.' };
  }
  // A scoped key reads its own Workspace's pins (ticket 0dec4b81,
  // S3); workflowId addresses one included workflow's document.
  const workspaceId = actorContext && actorContext.key_workspace_id
    ? actorContext.key_workspace_id
    : undefined;
  const result = await getOnboardingPackage(db, { projectId, role, baseUrl, origin, workflowId, workspaceId });
  if (!result.ok) return result;
  const { key: _key, ...pkg } = result;
  return pkg;
}

module.exports = {
  ROLE_LABELS,
  ONBOARDING_MODES,
  projectOnboardingMode,
  roleLabel,
  chatRoomLabel,
  ownedStates,
  nextSteps,
  computePackageVersion,
  loadPackageDefinitions,
  computeOnboardingVersion,
  getSyncRow,
  recordSyncVersion,
  isSyncStale,
  checkOnboardingVersion,
  recordTransitionVersion,
  buildOnboardingDocument,
  buildProjectPromptBundle,
  partnerOperatingLines,
  partnerSetupLines,
  getOnboardingPackage,
  rotateOnboardingKey,
  getOperatingRules,
  getOwnOnboardingPackage,
};
