#!/usr/bin/env node
// YouTube merge migration (ticket b7afdef4, S5 of the Workspace
// split, design doc ch. 49): merge the YouTube Topic Selection
// Project into the canonical YouTube Video Production Project,
// renamed "YouTube", so Dylan's default Workspace holds both
// workflows — Topic Selection and Video Production — with nine
// role slots across eight unique roles and the two PM slots held
// by two different agents who cannot act for each other.
//
// What moves (IDs, history, links and key values never change):
//   - Topic Selection workflow -> canonical Project (owned
//     alongside Video Production; canonical chosen workflow stays
//     Video Production, the template default).
//   - Topic Selection tickets and documents -> canonical Project
//     + its default Workspace.
//   - Topic Selection agents (users.project_id) -> canonical
//     Project, members of its default Workspace, holding exactly
//     their Topic Selection slot; cross-workflow assignments for
//     the nine slot agents are deleted (assignment convergence —
//     pre-S3 backfill assignments may span workflows, and the
//     narrowed migration 036 backfill never re-creates them).
//   - Human members of the canonical default Workspace gain
//     assignments for their own roles in the Topic Selection
//     workflow (the provisioning convention for a workflow joining
//     a Workspace); every canonical Workspace pins the Topic
//     Selection workflow at its latest published version.
//   - API keys scoped to the Topic Selection default Workspace ->
//     scoped to the canonical default Workspace. Values/hashes
//     are never read or printed.
//   - agent_onboarding_sync rows -> canonical Project.
//   - The Topic Selection Project is marked merged/archived
//     (archived_at + merged_into_project_id, migration 039): it
//     rejects new tickets, ticket assignment and Workspace
//     creation, and stays as the audit record. Its default
//     Workspace keeps the human-admin memberships (decision 2);
//     the moved agents' memberships there are deleted and
//     tombstoned (migration 038) so no backfill resurrects them.
//
// Safety:
//   - Default mode is DRY-RUN: one READ ONLY transaction, counts
//     before, the planned change per step, verification of the
//     current state, ROLLBACK. Provably no writes — Postgres
//     itself rejects writes in a READ ONLY transaction.
//   - --apply runs the same plan in one read-write transaction
//     under an advisory lock, verifies the merged state inside
//     the transaction, and commits only when every check passes.
//   - Idempotent: every step is guarded on the pre-merge shape,
//     so a second --apply changes nothing and still verifies.
//   - Preflight aborts (exit 2, nothing written) on any shape it
//     does not recognize: missing rows, a third project named
//     YouTube, slot agents with unexpected roles/projects, users
//     assigned to the Topic Selection Project outside the explicit
//     slot map, tickets/documents in unexpected places, or
//     migration 039 not deployed yet (--apply only; dry-run
//     reports it as an apply blocker and still counts).
//   - Output is counts, ids and usernames only — never key
//     material, hashes, prefixes or passwords.
//
// Usage (from the repo root on the VM, where node_modules and
// .env live):
//   node deploy/youtube-merge/migrate-youtube-merge.mjs [--dry-run]
//   node deploy/youtube-merge/migrate-youtube-merge.mjs --apply
//   node deploy/youtube-merge/migrate-youtube-merge.mjs --env-file /path/.env
// DB connection comes from DB_HOST / DB_ACCOUNT / DB_PASSWORD /
// DB_NAME in the environment or the env file (default: ./.env).
// See deploy/youtube-merge/README.md for the full runbook.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

export const CANONICAL_PROJECT_ID = 'f4441e54-7187-476f-be66-f9c7b550417d';
export const TOPIC_PROJECT_ID = 'ef9319d6-2a7a-41bc-aee3-ab6ce3b7fd83';
export const TOPIC_WORKFLOW_ID = '60da8220-166b-49d3-a0db-b827b02cbf30';
export const PRODUCTION_WORKFLOW_ID = '67ed83d2-cf67-4851-a075-0caa3086694a';
export const CANONICAL_NAME = 'YouTube';
export const CANONICAL_OLD_NAME = 'YouTube Video Production';

// The nine role slots of Dylan's default Workspace, mapped
// explicitly (ticket b7afdef4): username -> the one workflow slot
// the agent holds. Eight unique roles; pm appears twice, once per
// workflow, held by two different agents.
export const SLOT_MAP = [
  { username: 'youtube-topic-selection-worker', workflowId: TOPIC_WORKFLOW_ID, role: 'worker', fromProjectId: TOPIC_PROJECT_ID },
  { username: 'youtube-topic-selection-planner', workflowId: TOPIC_WORKFLOW_ID, role: 'planner', fromProjectId: TOPIC_PROJECT_ID },
  { username: 'youtube-topic-selection-pm', workflowId: TOPIC_WORKFLOW_ID, role: 'pm', fromProjectId: TOPIC_PROJECT_ID },
  { username: 'youtube-video-production-pm', workflowId: PRODUCTION_WORKFLOW_ID, role: 'pm', fromProjectId: CANONICAL_PROJECT_ID },
  { username: 'youtube-video-production-engineer', workflowId: PRODUCTION_WORKFLOW_ID, role: 'engineer', fromProjectId: CANONICAL_PROJECT_ID },
  { username: 'youtube-video-production-video_producer', workflowId: PRODUCTION_WORKFLOW_ID, role: 'video_producer', fromProjectId: CANONICAL_PROJECT_ID },
  { username: 'youtube-video-production-reviewer', workflowId: PRODUCTION_WORKFLOW_ID, role: 'reviewer', fromProjectId: CANONICAL_PROJECT_ID },
  { username: 'youtube-video-production-ui_ux', workflowId: PRODUCTION_WORKFLOW_ID, role: 'ui_ux', fromProjectId: CANONICAL_PROJECT_ID },
  { username: 'youtube-video-production-deployer', workflowId: PRODUCTION_WORKFLOW_ID, role: 'deployer', fromProjectId: CANONICAL_PROJECT_ID },
];

const WORKFLOW_ROLES = [
  'pm', 'leader', 'engineer', 'reviewer', 'tester', 'deployer',
  'ui_ux', 'video_producer', 'planner', 'worker', 'reporter',
];

function parseArgs(argv) {
  const args = { apply: false, envFile: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--apply') args.apply = true;
    else if (argv[i] === '--dry-run') args.apply = false;
    else if (argv[i] === '--env-file') args.envFile = argv[++i];
    else throw new Error(`Unknown argument: ${argv[i]}`);
  }
  return args;
}

function loadEnv(envFile) {
  const env = { ...process.env };
  const file = envFile || path.join(process.cwd(), '.env');
  if (fs.existsSync(file)) {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      const m = line.match(/^([A-Z_]+)=(.*)$/);
      if (m && env[m[1]] === undefined) env[m[1]] = m[2].replace(/^"|"$/g, '');
    }
  }
  return env;
}

async function one(client, sql, params = []) {
  const { rows } = await client.query(sql, params);
  return rows[0] || null;
}

async function count(client, sql, params = []) {
  const row = await one(client, sql, params);
  return row ? Number(row.n) : 0;
}

// Read the current shape and validate it against the explicit
// slot map. Returns { conflicts, state }; conflicts non-empty
// means abort before writing anything.
async function preflight(client) {
  const conflicts = [];
  const canonical = await one(client, 'SELECT * FROM projects WHERE id = $1', [CANONICAL_PROJECT_ID]);
  const topic = await one(client, 'SELECT * FROM projects WHERE id = $1', [TOPIC_PROJECT_ID]);
  if (!canonical) conflicts.push(`canonical project ${CANONICAL_PROJECT_ID} not found`);
  if (!topic) conflicts.push(`topic selection project ${TOPIC_PROJECT_ID} not found`);
  if (conflicts.length) return { conflicts, state: null };

  if (![CANONICAL_OLD_NAME, CANONICAL_NAME].includes(canonical.name)) {
    conflicts.push(`canonical project name is "${canonical.name}", expected "${CANONICAL_OLD_NAME}" or "${CANONICAL_NAME}"`);
  }
  const nameClash = await count(
    client,
    'SELECT count(*)::int AS n FROM projects WHERE name = $1 AND id <> $2',
    [CANONICAL_NAME, CANONICAL_PROJECT_ID],
  );
  if (nameClash > 0) conflicts.push(`another project is already named "${CANONICAL_NAME}"`);
  if (canonical.workflow_id !== PRODUCTION_WORKFLOW_ID) {
    conflicts.push(`canonical chosen workflow is ${canonical.workflow_id}, expected Video Production ${PRODUCTION_WORKFLOW_ID}`);
  }

  const topicWorkflow = await one(client, 'SELECT * FROM workflows WHERE id = $1', [TOPIC_WORKFLOW_ID]);
  const productionWorkflow = await one(client, 'SELECT * FROM workflows WHERE id = $1', [PRODUCTION_WORKFLOW_ID]);
  if (!topicWorkflow) conflicts.push(`topic selection workflow ${TOPIC_WORKFLOW_ID} not found`);
  if (!productionWorkflow) conflicts.push(`video production workflow ${PRODUCTION_WORKFLOW_ID} not found`);
  if (topicWorkflow && ![TOPIC_PROJECT_ID, CANONICAL_PROJECT_ID].includes(topicWorkflow.project_id)) {
    conflicts.push(`topic selection workflow belongs to unexpected project ${topicWorkflow.project_id}`);
  }
  if (productionWorkflow && productionWorkflow.project_id !== CANONICAL_PROJECT_ID) {
    conflicts.push(`video production workflow belongs to unexpected project ${productionWorkflow.project_id}`);
  }

  const canonicalDefault = await one(
    client, 'SELECT * FROM workspaces WHERE project_id = $1 AND is_default', [CANONICAL_PROJECT_ID],
  );
  const topicDefault = await one(
    client, 'SELECT * FROM workspaces WHERE project_id = $1 AND is_default', [TOPIC_PROJECT_ID],
  );
  if (!canonicalDefault) conflicts.push('canonical project has no default Workspace');
  if (!topicDefault) conflicts.push('topic selection project has no default Workspace');
  if (conflicts.length) return { conflicts, state: null };

  // Migration 039 columns: --apply needs them; dry-run reports.
  const archiveColumns = await count(
    client,
    `SELECT count(*)::int AS n FROM information_schema.columns
     WHERE table_name = 'projects' AND column_name IN ('archived_at', 'merged_into_project_id')`,
  );
  const archiveReady = archiveColumns === 2;

  // Explicit slot agents: exist, agent kind, exact role, project
  // either pre-merge (fromProjectId) or already canonical.
  const slotUsers = [];
  for (const slot of SLOT_MAP) {
    const user = await one(client, 'SELECT * FROM users WHERE username = $1', [slot.username]);
    if (!user) {
      conflicts.push(`slot agent ${slot.username} not found`);
      continue;
    }
    if (user.kind !== 'agent') conflicts.push(`slot agent ${slot.username} kind is ${user.kind}, expected agent`);
    if (!Array.isArray(user.roles) || user.roles.length !== 1 || user.roles[0] !== slot.role) {
      conflicts.push(`slot agent ${slot.username} roles are ${JSON.stringify(user.roles)}, expected ["${slot.role}"]`);
    }
    if (![slot.fromProjectId, CANONICAL_PROJECT_ID].includes(user.project_id)) {
      conflicts.push(`slot agent ${slot.username} assigned to unexpected project ${user.project_id}`);
    }
    slotUsers.push({ ...slot, userId: user.id, projectId: user.project_id });
  }

  // Nobody outside the slot map may be assigned to the topic
  // project: an unmapped agent would move without a slot.
  const { rows: strayUsers } = await client.query(
    'SELECT username FROM users WHERE project_id = $1 ORDER BY username',
    [TOPIC_PROJECT_ID],
  );
  const slotNames = new Set(SLOT_MAP.map((s) => s.username));
  for (const row of strayUsers) {
    if (!slotNames.has(row.username)) {
      conflicts.push(`user ${row.username} is assigned to the topic selection project but is not in the slot map`);
    }
  }

  // Tickets/documents of the topic workflow must sit in the topic
  // project/default Workspace (pre-merge) or the canonical
  // project/default Workspace (post-merge), nowhere else.
  const strayTickets = await count(
    client,
    `SELECT count(*)::int AS n FROM tickets
     WHERE workflow_id = $1
       AND NOT (
         (project_id = $2 AND workspace_id = $3)
         OR (project_id = $4 AND workspace_id = $5)
       )`,
    [TOPIC_WORKFLOW_ID, TOPIC_PROJECT_ID, topicDefault.id, CANONICAL_PROJECT_ID, canonicalDefault.id],
  );
  if (strayTickets > 0) conflicts.push(`${strayTickets} topic-selection ticket(s) outside the expected project/Workspace pair`);
  const strayDocuments = await count(
    client,
    `SELECT count(*)::int AS n FROM documents
     WHERE project_id = $1 AND workspace_id IS DISTINCT FROM $2`,
    [TOPIC_PROJECT_ID, topicDefault.id],
  );
  if (strayDocuments > 0) conflicts.push(`${strayDocuments} topic-selection document(s) outside the topic default Workspace`);

  // A published version must exist to pin (migration 037 backfill
  // creates version 1; without it the pin step cannot run).
  const topicVersions = await count(
    client, 'SELECT count(*)::int AS n FROM workflow_versions WHERE workflow_id = $1', [TOPIC_WORKFLOW_ID],
  );
  if (topicVersions === 0) conflicts.push('topic selection workflow has no published version to pin (migration 037 not converged)');

  // Onboarding-sync primary-key collisions on the move.
  const syncCollisions = await count(
    client,
    `SELECT count(*)::int AS n FROM agent_onboarding_sync s
     WHERE s.project_id = $1 AND EXISTS (
       SELECT 1 FROM agent_onboarding_sync c
       WHERE c.project_id = $2 AND c.user_id = s.user_id AND c.role = s.role
     )`,
    [TOPIC_PROJECT_ID, CANONICAL_PROJECT_ID],
  );
  if (syncCollisions > 0) conflicts.push(`${syncCollisions} onboarding-sync row(s) would collide in the canonical project`);

  return {
    conflicts,
    state: { canonical, topic, topicWorkflow, productionWorkflow, canonicalDefault, topicDefault, slotUsers, archiveReady },
  };
}

async function snapshotCounts(client, state) {
  const { canonicalDefault, topicDefault } = state;
  const byProject = async (table) => ({
    canonical: await count(client, `SELECT count(*)::int AS n FROM ${table} WHERE project_id = $1`, [CANONICAL_PROJECT_ID]),
    topic: await count(client, `SELECT count(*)::int AS n FROM ${table} WHERE project_id = $1`, [TOPIC_PROJECT_ID]),
  });
  return {
    workflows_owned: {
      canonical: await count(client, 'SELECT count(*)::int AS n FROM workflows WHERE project_id = $1', [CANONICAL_PROJECT_ID]),
      topic: await count(client, 'SELECT count(*)::int AS n FROM workflows WHERE project_id = $1', [TOPIC_PROJECT_ID]),
    },
    tickets: await byProject('tickets'),
    documents: await byProject('documents'),
    agents_assigned: {
      canonical: await count(client, "SELECT count(*)::int AS n FROM users WHERE project_id = $1 AND kind = 'agent'", [CANONICAL_PROJECT_ID]),
      topic: await count(client, "SELECT count(*)::int AS n FROM users WHERE project_id = $1 AND kind = 'agent'", [TOPIC_PROJECT_ID]),
    },
    default_workspace_members: {
      canonical: await count(client, 'SELECT count(*)::int AS n FROM workspace_members WHERE workspace_id = $1', [canonicalDefault.id]),
      topic: await count(client, 'SELECT count(*)::int AS n FROM workspace_members WHERE workspace_id = $1', [topicDefault.id]),
    },
    default_workspace_assignments: {
      canonical: await count(client, 'SELECT count(*)::int AS n FROM workspace_role_assignments WHERE workspace_id = $1', [canonicalDefault.id]),
      topic: await count(client, 'SELECT count(*)::int AS n FROM workspace_role_assignments WHERE workspace_id = $1', [topicDefault.id]),
    },
    keys_scoped_to_default: {
      canonical_active: await count(client, 'SELECT count(*)::int AS n FROM api_keys WHERE workspace_id = $1 AND revoked_at IS NULL', [canonicalDefault.id]),
      topic_active: await count(client, 'SELECT count(*)::int AS n FROM api_keys WHERE workspace_id = $1 AND revoked_at IS NULL', [topicDefault.id]),
      topic_revoked: await count(client, 'SELECT count(*)::int AS n FROM api_keys WHERE workspace_id = $1 AND revoked_at IS NOT NULL', [topicDefault.id]),
    },
    onboarding_sync_rows: await byProject('agent_onboarding_sync'),
  };
}

// The merge steps. Each step carries a count query (dry-run:
// rows that would change) and the write itself (apply). Both use
// the same predicate, so the dry-run numbers are the apply
// numbers. Steps run in order inside one transaction.
function buildSteps(state) {
  const { canonical, canonicalDefault, topicDefault, slotUsers } = state;
  const topicSlotUsers = slotUsers.filter((s) => s.fromProjectId === TOPIC_PROJECT_ID);
  const slotUserIds = slotUsers.map((s) => s.userId);
  const topicSlotUserIds = topicSlotUsers.map((s) => s.userId);
  return [
    {
      name: 'rename canonical project to YouTube',
      countSql: 'SELECT count(*)::int AS n FROM projects WHERE id = $1 AND name <> $2',
      countParams: [CANONICAL_PROJECT_ID, CANONICAL_NAME],
      sql: 'UPDATE projects SET name = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND name <> $2',
      params: [CANONICAL_PROJECT_ID, CANONICAL_NAME],
    },
    {
      name: 'move topic selection workflow into canonical project',
      countSql: 'SELECT count(*)::int AS n FROM workflows WHERE id = $1 AND project_id = $2',
      countParams: [TOPIC_WORKFLOW_ID, TOPIC_PROJECT_ID],
      sql: 'UPDATE workflows SET project_id = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND project_id = $3',
      params: [TOPIC_WORKFLOW_ID, CANONICAL_PROJECT_ID, TOPIC_PROJECT_ID],
    },
    {
      name: 'pin topic selection workflow in canonical workspaces lacking a pin',
      countSql: `SELECT count(*)::int AS n FROM workspaces w
        WHERE w.project_id = $1 AND NOT EXISTS (
          SELECT 1 FROM workspace_workflow_pins p
          WHERE p.workspace_id = w.id AND p.workflow_id = $2)`,
      countParams: [CANONICAL_PROJECT_ID, TOPIC_WORKFLOW_ID],
      sql: `INSERT INTO workspace_workflow_pins (workspace_id, workflow_id, workflow_version_id)
        SELECT w.id, $2, v.id FROM workspaces w
        JOIN workflow_versions v ON v.workflow_id = $2
        WHERE w.project_id = $1
          AND v.version = (SELECT MAX(version) FROM workflow_versions WHERE workflow_id = $2)
        ON CONFLICT DO NOTHING`,
      params: [CANONICAL_PROJECT_ID, TOPIC_WORKFLOW_ID],
    },
    {
      name: 'add topic slot agents as members of canonical default workspace',
      countSql: `SELECT count(*)::int AS n FROM users u
        WHERE u.id = ANY($2::uuid[]) AND NOT EXISTS (
          SELECT 1 FROM workspace_members m WHERE m.workspace_id = $1 AND m.user_id = u.id)`,
      countParams: [canonicalDefault.id, topicSlotUserIds],
      sql: `INSERT INTO workspace_members (workspace_id, user_id)
        SELECT $1, u.id FROM users u WHERE u.id = ANY($2::uuid[])
        ON CONFLICT DO NOTHING`,
      params: [canonicalDefault.id, topicSlotUserIds],
    },
    {
      name: 'grant the nine explicit slot assignments in canonical default workspace',
      countSql: `SELECT count(*)::int AS n FROM (VALUES ${slotUsers.map((s) => `('${s.userId}'::uuid, '${s.workflowId}'::uuid, '${s.role}')`).join(', ')}) AS slot(user_id, workflow_id, role)
        WHERE NOT EXISTS (
          SELECT 1 FROM workspace_role_assignments a
          WHERE a.workspace_id = $1 AND a.user_id = slot.user_id
            AND a.workflow_id = slot.workflow_id AND a.role = slot.role)`,
      countParams: [canonicalDefault.id],
      sql: `INSERT INTO workspace_role_assignments (workspace_id, workflow_id, user_id, role)
        SELECT $1, slot.workflow_id, slot.user_id, slot.role
        FROM (VALUES ${slotUsers.map((s) => `('${s.userId}'::uuid, '${s.workflowId}'::uuid, '${s.role}')`).join(', ')}) AS slot(user_id, workflow_id, role)
        ON CONFLICT DO NOTHING`,
      params: [canonicalDefault.id],
    },
    {
      name: 'delete cross-workflow assignments of slot agents in canonical default workspace (convergence)',
      countSql: `SELECT count(*)::int AS n FROM workspace_role_assignments a
        WHERE a.workspace_id = $1 AND a.user_id = ANY($2::uuid[])
          AND NOT EXISTS (
            SELECT 1 FROM (VALUES ${slotUsers.map((s) => `('${s.userId}'::uuid, '${s.workflowId}'::uuid, '${s.role}')`).join(', ')}) AS slot(user_id, workflow_id, role)
            WHERE slot.user_id = a.user_id AND slot.workflow_id = a.workflow_id AND slot.role = a.role)`,
      countParams: [canonicalDefault.id, slotUserIds],
      sql: `DELETE FROM workspace_role_assignments a
        WHERE a.workspace_id = $1 AND a.user_id = ANY($2::uuid[])
          AND NOT EXISTS (
            SELECT 1 FROM (VALUES ${slotUsers.map((s) => `('${s.userId}'::uuid, '${s.workflowId}'::uuid, '${s.role}')`).join(', ')}) AS slot(user_id, workflow_id, role)
            WHERE slot.user_id = a.user_id AND slot.workflow_id = a.workflow_id AND slot.role = a.role)`,
      params: [canonicalDefault.id, slotUserIds],
    },
    {
      name: 'grant human members of canonical workspaces their own roles in topic selection workflow',
      countSql: `SELECT count(*)::int AS n FROM workspace_members m
        JOIN workspaces w ON w.id = m.workspace_id AND w.project_id = $1
        JOIN users u ON u.id = m.user_id AND u.kind = 'human'
        CROSS JOIN LATERAL unnest(u.roles) AS r(role)
        WHERE r.role = ANY($3::text[]) AND NOT EXISTS (
          SELECT 1 FROM workspace_role_assignments a
          WHERE a.workspace_id = m.workspace_id AND a.workflow_id = $2
            AND a.user_id = u.id AND a.role = r.role)`,
      countParams: [CANONICAL_PROJECT_ID, TOPIC_WORKFLOW_ID, WORKFLOW_ROLES],
      sql: `INSERT INTO workspace_role_assignments (workspace_id, workflow_id, user_id, role)
        SELECT m.workspace_id, $2, u.id, r.role
        FROM workspace_members m
        JOIN workspaces w ON w.id = m.workspace_id AND w.project_id = $1
        JOIN users u ON u.id = m.user_id AND u.kind = 'human'
        CROSS JOIN LATERAL unnest(u.roles) AS r(role)
        WHERE r.role = ANY($3::text[])
        ON CONFLICT DO NOTHING`,
      params: [CANONICAL_PROJECT_ID, TOPIC_WORKFLOW_ID, WORKFLOW_ROLES],
    },
    {
      name: 'move topic slot agents to canonical project (users.project_id)',
      countSql: 'SELECT count(*)::int AS n FROM users WHERE id = ANY($2::uuid[]) AND project_id = $1',
      countParams: [TOPIC_PROJECT_ID, topicSlotUserIds],
      sql: 'UPDATE users SET project_id = $2 WHERE id = ANY($3::uuid[]) AND project_id = $1',
      params: [TOPIC_PROJECT_ID, CANONICAL_PROJECT_ID, topicSlotUserIds],
    },
    {
      name: 'move topic selection tickets to canonical project + default workspace',
      countSql: 'SELECT count(*)::int AS n FROM tickets WHERE project_id = $1',
      countParams: [TOPIC_PROJECT_ID],
      sql: 'UPDATE tickets SET project_id = $2, workspace_id = $3, updated_at = CURRENT_TIMESTAMP WHERE project_id = $1',
      params: [TOPIC_PROJECT_ID, CANONICAL_PROJECT_ID, canonicalDefault.id],
    },
    {
      name: 'move topic selection documents to canonical project + default workspace',
      countSql: 'SELECT count(*)::int AS n FROM documents WHERE project_id = $1',
      countParams: [TOPIC_PROJECT_ID],
      sql: 'UPDATE documents SET project_id = $2, workspace_id = $3, updated_at = CURRENT_TIMESTAMP WHERE project_id = $1',
      params: [TOPIC_PROJECT_ID, CANONICAL_PROJECT_ID, canonicalDefault.id],
    },
    {
      name: 'rescope api keys from topic default workspace to canonical default workspace (values unchanged)',
      countSql: 'SELECT count(*)::int AS n FROM api_keys WHERE workspace_id = $1',
      countParams: [topicDefault.id],
      sql: 'UPDATE api_keys SET workspace_id = $2 WHERE workspace_id = $1',
      params: [topicDefault.id, canonicalDefault.id],
    },
    {
      name: 'move onboarding sync rows to canonical project',
      countSql: 'SELECT count(*)::int AS n FROM agent_onboarding_sync WHERE project_id = $1',
      countParams: [TOPIC_PROJECT_ID],
      sql: 'UPDATE agent_onboarding_sync SET project_id = $2 WHERE project_id = $1',
      params: [TOPIC_PROJECT_ID, CANONICAL_PROJECT_ID],
    },
    {
      name: 'tombstone topic slot agents in topic default workspace (migration 038)',
      countSql: `SELECT count(*)::int AS n FROM users u
        WHERE u.id = ANY($2::uuid[]) AND NOT EXISTS (
          SELECT 1 FROM workspace_member_removals r
          WHERE r.workspace_id = $1 AND r.user_id = u.id)`,
      countParams: [topicDefault.id, topicSlotUserIds],
      sql: `INSERT INTO workspace_member_removals (workspace_id, user_id, removed_by)
        SELECT $1, u.id, 'youtube-merge' FROM users u WHERE u.id = ANY($2::uuid[])
        ON CONFLICT DO NOTHING`,
      params: [topicDefault.id, topicSlotUserIds],
    },
    {
      name: 'delete topic slot agent assignments in topic default workspace',
      countSql: 'SELECT count(*)::int AS n FROM workspace_role_assignments WHERE workspace_id = $1 AND user_id = ANY($2::uuid[])',
      countParams: [topicDefault.id, topicSlotUserIds],
      sql: 'DELETE FROM workspace_role_assignments WHERE workspace_id = $1 AND user_id = ANY($2::uuid[])',
      params: [topicDefault.id, topicSlotUserIds],
    },
    {
      name: 'delete topic slot agent memberships in topic default workspace',
      countSql: 'SELECT count(*)::int AS n FROM workspace_members WHERE workspace_id = $1 AND user_id = ANY($2::uuid[])',
      countParams: [topicDefault.id, topicSlotUserIds],
      sql: 'DELETE FROM workspace_members WHERE workspace_id = $1 AND user_id = ANY($2::uuid[])',
      params: [topicDefault.id, topicSlotUserIds],
    },
    {
      name: 'mark topic selection project merged/archived',
      countSql: 'SELECT count(*)::int AS n FROM projects WHERE id = $1 AND archived_at IS NULL',
      countParams: [TOPIC_PROJECT_ID],
      sql: `UPDATE projects SET archived_at = CURRENT_TIMESTAMP, merged_into_project_id = $2,
              updated_at = CURRENT_TIMESTAMP
            WHERE id = $1 AND archived_at IS NULL`,
      params: [TOPIC_PROJECT_ID, CANONICAL_PROJECT_ID],
      requiresArchiveColumns: true,
    },
  ];
}

// Post-merge verification, run inside the apply transaction
// (and, in dry-run, against the current state to show which
// checks already pass). Returns a list of { check, ok, detail }.
async function verify(client, state) {
  const { canonicalDefault, topicDefault, slotUsers } = state;
  const checks = [];
  const push = (check, ok, detail) => checks.push({ check, ok, detail });

  const canonical = await one(client, 'SELECT * FROM projects WHERE id = $1', [CANONICAL_PROJECT_ID]);
  push('canonical project renamed to YouTube', canonical.name === CANONICAL_NAME, `name=${canonical.name}`);
  const topicWorkflow = await one(client, 'SELECT * FROM workflows WHERE id = $1', [TOPIC_WORKFLOW_ID]);
  push('topic selection workflow owned by canonical project',
    topicWorkflow.project_id === CANONICAL_PROJECT_ID, `project_id=${topicWorkflow.project_id}`);
  const included = await count(
    client,
    `SELECT count(*)::int AS n FROM workflows wf JOIN projects p ON p.id = $1
     WHERE wf.project_id = p.id OR wf.id = p.workflow_id`,
    [CANONICAL_PROJECT_ID],
  );
  push('canonical project includes exactly two workflows', included === 2, `included=${included}`);

  for (const table of ['tickets', 'documents']) {
    const left = await count(client, `SELECT count(*)::int AS n FROM ${table} WHERE project_id = $1`, [TOPIC_PROJECT_ID]);
    push(`no ${table} left in topic selection project`, left === 0, `remaining=${left}`);
  }
  const usersLeft = await count(client, 'SELECT count(*)::int AS n FROM users WHERE project_id = $1', [TOPIC_PROJECT_ID]);
  push('no users assigned to topic selection project', usersLeft === 0, `remaining=${usersLeft}`);
  const keysLeft = await count(client, 'SELECT count(*)::int AS n FROM api_keys WHERE workspace_id = $1', [topicDefault.id]);
  push('no api keys scoped to topic default workspace', keysLeft === 0, `remaining=${keysLeft}`);

  // The nine slots, exactly: each slot agent holds its slot and
  // no other assignment in the canonical default Workspace. This
  // is the dual-PM separation proof at the data layer.
  for (const slot of slotUsers) {
    const { rows } = await client.query(
      `SELECT workflow_id, role FROM workspace_role_assignments
       WHERE workspace_id = $1 AND user_id = $2 ORDER BY workflow_id, role`,
      [canonicalDefault.id, slot.userId],
    );
    const exact = rows.length === 1
      && rows[0].workflow_id === slot.workflowId
      && rows[0].role === slot.role;
    push(`slot exact: ${slot.username} holds only ${slot.role} in its workflow`, exact,
      `assignments=${rows.map((r) => `${r.role}@${r.workflow_id === TOPIC_WORKFLOW_ID ? 'topic' : 'production'}`).join(',') || 'none'}`);
    const member = await count(
      client,
      'SELECT count(*)::int AS n FROM workspace_members WHERE workspace_id = $1 AND user_id = $2',
      [canonicalDefault.id, slot.userId],
    );
    push(`member of canonical default workspace: ${slot.username}`, member === 1, `memberships=${member}`);
  }

  const pins = await count(
    client,
    'SELECT count(*)::int AS n FROM workspace_workflow_pins WHERE workspace_id = $1 AND workflow_id IN ($2, $3)',
    [canonicalDefault.id, TOPIC_WORKFLOW_ID, PRODUCTION_WORKFLOW_ID],
  );
  push('canonical default workspace pins both workflows', pins === 2, `pins=${pins}`);

  if (state.archiveReady) {
    const topic = await one(client, 'SELECT * FROM projects WHERE id = $1', [TOPIC_PROJECT_ID]);
    push('topic selection project marked merged/archived',
      Boolean(topic.archived_at) && topic.merged_into_project_id === CANONICAL_PROJECT_ID,
      `archived_at=${topic.archived_at || 'null'} merged_into=${topic.merged_into_project_id || 'null'}`);
  } else {
    push('topic selection project marked merged/archived', false, 'migration 039 columns missing');
  }
  return checks;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const env = loadEnv(args.envFile);
  const client = new pg.Client({
    host: env.DB_HOST,
    user: env.DB_ACCOUNT,
    password: env.DB_PASSWORD,
    database: env.DB_NAME || 'relay',
    port: 5432,
  });
  await client.connect();
  try {
    await client.query(args.apply ? 'BEGIN' : 'BEGIN TRANSACTION READ ONLY');
    if (args.apply) {
      await client.query("SELECT pg_advisory_xact_lock(hashtext('relay-youtube-merge'))");
    }
    const { conflicts, state } = await preflight(client);
    const report = {
      mode: args.apply ? 'apply' : 'dry-run',
      canonical_project_id: CANONICAL_PROJECT_ID,
      topic_project_id: TOPIC_PROJECT_ID,
      conflicts,
    };
    if (!state) {
      console.log(JSON.stringify(report, null, 2));
      await client.query('ROLLBACK');
      process.exitCode = 2;
      return;
    }
    report.canonical_default_workspace_id = state.canonicalDefault.id;
    report.topic_default_workspace_id = state.topicDefault.id;
    report.migration_039_deployed = state.archiveReady;
    report.counts_before = await snapshotCounts(client, state);

    const steps = buildSteps(state);
    report.steps = [];
    for (const step of steps) {
      if (step.requiresArchiveColumns && !state.archiveReady) {
        report.steps.push({ step: step.name, planned: null, note: 'blocked: migration 039 not deployed' });
        if (args.apply) conflicts.push('migration 039 (archived_at) not deployed; deploy before --apply');
        continue;
      }
      const planned = await count(client, step.countSql, step.countParams);
      const entry = { step: step.name, planned };
      if (args.apply && conflicts.length === 0) {
        const result = await client.query(step.sql, step.params);
        entry.applied = result.rowCount;
      }
      report.steps.push(entry);
    }

    report.verification = await verify(client, state);
    if (args.apply) {
      report.counts_after = await snapshotCounts(client, state);
      const failed = report.verification.filter((c) => !c.ok);
      if (conflicts.length || failed.length) {
        console.log(JSON.stringify(report, null, 2));
        console.error(`ABORT: ${conflicts.length} conflict(s), ${failed.length} verification failure(s); transaction rolled back, nothing written.`);
        await client.query('ROLLBACK');
        process.exitCode = 2;
        return;
      }
      await client.query('COMMIT');
      report.committed = true;
    } else {
      await client.query('ROLLBACK');
      report.committed = false;
      report.note = 'dry-run: READ ONLY transaction rolled back; no writes were made';
      if (conflicts.length) process.exitCode = 2;
    }
    console.log(JSON.stringify(report, null, 2));
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* already closed */ }
    console.error(`youtube-merge failed: ${err.message}`);
    process.exitCode = 1;
  } finally {
    await client.end();
  }
}

const invokedDirectly = process.argv[1]
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  await main();
}
