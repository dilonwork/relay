// Relay authentication: users, password hashing, sessions, API keys,
// middleware.
// Design doc ch. 11 (locked) and ch. 12 (Phase 2, locked).
//
// Passwords are hashed with Node's built-in crypto.scrypt and a per-user
// random salt; no hashing dependency. The stored value is
// `scrypt$<salt hex>$<key hex>`. Sessions are opaque 256-bit random bearer
// tokens, valid for 7 days, deleted on logout. A session authenticates
// nothing once it expires or its user is deactivated.
//
// Every failure mode of login (unknown username, wrong password, inactive
// account) returns the same generic error, so a caller cannot probe which
// accounts exist.
//
// The service takes a `db` object with the same interface as
// server/database.js (db.query / db.withTransaction); tests inject an
// in-memory fake, so no live database is needed.
const crypto = require('crypto');
const { createLogger, errorFields } = require('./logger');
const sm = require('./stateMachine');
const workflows = require('./workflows');
const workspaces = require('./workspaces');

const log = createLogger('auth');

const WORKFLOW_ROLES = ['pm', 'leader', 'engineer', 'reviewer', 'tester', 'deployer', 'ui_ux', 'video_producer', 'story_editor', 'planner', 'worker', 'reporter'];
// Account kinds (ticket 0f26169c): 'human' accounts sign in with a
// password and never have an API key; 'agent' accounts sign in with
// an API key only and have no password (password_hash NULL).
const USER_KINDS = ['human', 'agent'];
// 'guest' is an account role like 'admin', never a workflow role: a
// guest account reads with PM's visibility but may not take any
// transition, so no workflow may name guest as the role responsible
// for a state (ticket 5519e03c). It is in ALL_ROLES so accounts can
// hold it, but not in WORKFLOW_ROLES, so workflows.js validation
// rejects it and stateMachine.js attemptedRoleFallback never records
// it in the audit table (whose actor_role CHECK allows only the
// workflow roles).
const ALL_ROLES = [...WORKFLOW_ROLES, 'guest', 'admin'];
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MIN_PASSWORD_LENGTH = 8;

// A validly-shaped hash of a random secret, used only so that a login
// attempt for an unknown username costs the same scrypt work as a real
// check (no timing leak about which accounts exist).
const DUMMY_HASH = hashPassword(crypto.randomBytes(16).toString('hex'));

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(password, salt, 64);
  return `scrypt$${salt.toString('hex')}$${key.toString('hex')}`;
}

function verifyPassword(password, stored) {
  try {
    const parts = String(stored || '').split('$');
    if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
    const salt = Buffer.from(parts[1], 'hex');
    const expected = Buffer.from(parts[2], 'hex');
    if (salt.length !== 16 || expected.length !== 64) return false;
    const actual = crypto.scryptSync(password, salt, 64);
    return crypto.timingSafeEqual(actual, expected);
  } catch (err) {
    return false;
  }
}

function normalizeUsername(username) {
  return String(username || '').trim().toLowerCase();
}

function validUsername(username) {
  return /^[a-z0-9._-]{2,64}$/.test(normalizeUsername(username));
}

function validRoles(roles) {
  return Array.isArray(roles) && roles.every((r) => ALL_ROLES.includes(r));
}

// The user as the API and the frontend ever see it: no password hash.
// project_id is the project the account is assigned to (Agent
// assignment): null means unassigned, i.e. the account sees all
// projects, as before. kind defaults to 'human' for rows written
// before migration 019 added the column.
function publicUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    username: row.username,
    display_name: row.display_name,
    roles: [...(row.roles || [])],
    kind: row.kind || 'human',
    project_id: row.project_id || null,
    is_active: row.is_active,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

async function countUsers(db) {
  const { rows } = await db.query('SELECT COUNT(*) AS count FROM users');
  return parseInt(rows[0].count, 10);
}

async function setupRequired(db) {
  return (await countUsers(db)) === 0;
}

async function findUserByUsername(db, username) {
  const { rows } = await db.query(
    'SELECT * FROM users WHERE LOWER(username) = LOWER($1)',
    [normalizeUsername(username)]
  );
  return rows[0] || null;
}

async function findUserById(db, id) {
  const { rows } = await db.query('SELECT * FROM users WHERE id = $1', [id]);
  return rows[0] || null;
}

async function listUsers(db) {
  const { rows } = await db.query('SELECT * FROM users ORDER BY created_at ASC, id ASC');
  return rows.map(publicUser);
}

// The admin Users screen lists agents with their API key status and
// last use; humans never have keys, so their key_status is null.
// One grouped query, merged in memory: the key columns come from the
// api_keys table, whose last_used_at is updated on every key use.
async function listUsersWithKeyStatus(db) {
  const users = await listUsers(db);
  const { rows } = await db.query(
    `SELECT user_id, MAX(last_used_at) AS last_used_at,
            BOOL_OR(revoked_at IS NULL) AS has_active_key
     FROM api_keys GROUP BY user_id`
  );
  const byUser = new Map(rows.map((r) => [r.user_id, r]));
  return users.map((u) => {
    if (u.kind !== 'agent') return { ...u, key_status: null };
    const k = byUser.get(u.id);
    return {
      ...u,
      key_status: {
        has_active_key: k ? !!k.has_active_key : false,
        last_used_at: k && k.last_used_at ? k.last_used_at : null,
      },
    };
  });
}

// Public directory (ticket 978e4721): the ticket detail page resolves
// actor/creator/assignee/developer ids to display names for every
// viewer, not just admins, so any authenticated account may read it.
// Only the three display fields are returned — no roles, no project
// assignment, no key status, no password hash (publicUser already
// strips the hash; this strips the rest too).
async function listPublicDirectory(db) {
  const users = await listUsers(db);
  return users.map((u) => ({ id: u.id, username: u.username, display_name: u.display_name }));
}

function validateNewAccount({ username, password, roles, kind }) {
  if (!validUsername(username)) {
    return { ok: false, status: 400, error: 'bad_request', message: 'Username must be 2-64 characters of letters, digits, dot, underscore or hyphen.' };
  }
  const cleanKind = kind === undefined || kind === null ? 'human' : kind;
  if (!USER_KINDS.includes(cleanKind)) {
    return { ok: false, status: 400, error: 'bad_request', message: `Kind must be one of: ${USER_KINDS.join(', ')}.` };
  }
  if (cleanKind === 'agent') {
    // Agents have no password: they sign in with an API key only.
    // A password supplied for an agent is a caller mistake, not a
    // value to store — reject it rather than silently dropping it.
    if (password !== undefined && password !== null && password !== '') {
      return { ok: false, status: 400, error: 'bad_request', message: 'Agent accounts have no password.' };
    }
  } else if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) {
    return { ok: false, status: 400, error: 'bad_request', message: `Password must be at least ${MIN_PASSWORD_LENGTH} characters.` };
  }
  if (!validRoles(roles)) {
    return { ok: false, status: 400, error: 'bad_request', message: `Roles must be a subset of: ${ALL_ROLES.join(', ')}.` };
  }
  return { ok: true, kind: cleanKind };
}

async function insertUser(db, { username, password, displayName, roles, kind, projectId }) {
  const name = normalizeUsername(username);
  const existing = await findUserByUsername(db, name);
  if (existing) {
    return { ok: false, status: 409, error: 'username_taken', message: `Username ${name} is already taken.` };
  }
  const cleanKind = kind === undefined || kind === null ? 'human' : kind;
  const cleanProjectId = projectId === undefined || projectId === null || !String(projectId).trim()
    ? null
    : String(projectId).trim();
  try {
    const { rows } = await db.query(
      `INSERT INTO users (username, password_hash, display_name, roles, kind, project_id, is_active)
       VALUES ($1, $2, $3, $4, $5, $6, TRUE) RETURNING *`,
      [name, cleanKind === 'agent' ? null : hashPassword(password), String(displayName || '').trim(), [...new Set(roles)], cleanKind, cleanProjectId]
    );
    return { ok: true, status: 201, user: publicUser(rows[0]) };
  } catch (err) {
    // Backstop for the race between the check above and the insert: the
    // database's case-insensitive unique index is the final authority.
    if (err.code === '23505') {
      return { ok: false, status: 409, error: 'username_taken', message: `Username ${name} is already taken.` };
    }
    throw err;
  }
}

async function createUser(db, { username, password, displayName, roles, kind, projectId }) {
  const check = validateNewAccount({ username, password, roles, kind });
  if (!check.ok) return check;
  return insertUser(db, { username, password, displayName, roles, kind: check.kind, projectId });
}

// The transactional core of agent creation: insert the agent user
// and its first API key. Takes a transaction client, so external
// project creation can create its role agents inside the same
// transaction as the project itself (the project and its agents
// commit together, or neither does). No validation here: the caller
// (createAgent, or a flow that supplies valid roles by construction)
// is responsible for it.
//
// skipKey (ticket 20559c3f, D2): pre-provisioning creates the
// account WITHOUT a key — the credential is minted later, at
// binding time, via the existing create-key endpoint, and Dylan
// hands it over in the chatroom. With skipKey the result carries no
// `key` property at all (not even null): a pre-provisioned account
// must never look like it has a key to hand out. Default is false:
// every existing caller keeps its current behavior.
//
// createdBy (ticket 46af7899): the acting admin who issues the
// key, recorded as api_keys.created_by. Omitted, the key is
// recorded without an issuer (the key still issues fine).
//
// workspaceId (ticket f9f34724, S1): the Workspace the key is
// scoped to (api_keys.workspace_id). A scoped key restricts its
// actor to that Workspace even if the user is a member of several
// (enforced since S2, ticket fdc8d948). Omitted, createApiKey
// scopes the key to the default Workspace of the owner's project.
async function createAgentTx(client, { username, displayName, role, roles, projectId, skipKey, createdBy, workspaceId }) {
  // Accept either the legacy single `role` (external project creation)
  // or the `roles` array (Admin create-agent form). No validation here:
  // the caller (createAgent, or a flow that supplies valid roles by
  // construction) is responsible for it.
  const roleList = Array.isArray(roles) ? roles : (role !== undefined && role !== null ? [role] : []);
  const created = await insertUser(client, {
    username, password: null, displayName, roles: roleList, kind: 'agent', projectId,
  });
  if (!created.ok) return created;
  if (skipKey) {
    return { ok: true, status: 201, user: created.user };
  }
  const key = await createApiKey(client, { userId: created.user.id, name: defaultApiKeyName(created.user.username), createdBy, workspaceId });
  if (!key.ok) return key;
  return { ok: true, status: 201, user: created.user, key: key.key.key };
}

// Create an agent account with its first API key, in one call: the
// create-agent form shows the key exactly once, and the external
// project creation hands each role agent its key the same way. The
// caller supplies no password (agents have none); the project, when
// given, must exist — the foreign key is the backstop, this check is
// the readable error. The full key is returned exactly once, here.
// actorId (ticket 46af7899): the acting admin, recorded as the new
// key's created_by; omitted, the key is recorded without an issuer.
async function createAgent(db, { username, displayName, role, roles, projectId, actorId, workflowId }) {
  // Accept either the legacy single `role` or the `roles` array (Admin
  // create-agent form). At least one workflow role is required.
  const roleList = Array.isArray(roles) ? roles : (role !== undefined && role !== null ? [role] : []);
  if (roleList.length === 0 || !roleList.every((r) => WORKFLOW_ROLES.includes(r))) {
    return { ok: false, status: 400, error: 'bad_request', message: `At least one role is required; each role must be one of: ${WORKFLOW_ROLES.join(', ')}.` };
  }
  const cleanProjectId = projectId === undefined || projectId === null || !String(projectId).trim()
    ? null
    : String(projectId).trim();
  if (cleanProjectId) {
    const { rows: projectRows } = await db.query('SELECT * FROM projects WHERE id = $1', [cleanProjectId]);
    if (!projectRows[0]) {
      return { ok: false, status: 400, error: 'unknown_project', message: `Unknown project: ${cleanProjectId}.` };
    }
  }
  return db.withTransaction(async (client) => {
    // S1 (ticket f9f34724): an agent created into a Project joins
    // its default Workspace with role assignments (slot scope
    // below, ticket 0dec4b81), and its first key is scoped to that
    // Workspace —
    // the same state the migration 036 backfill produces for
    // pre-existing agents. A Project with no default Workspace yet
    // (backfill not run) provisions one here.
    let workspaceId = null;
    if (cleanProjectId) {
      const workspace = await workspaces.ensureDefaultWorkspace(client, {
        projectId: cleanProjectId, createdBy: actorId,
      });
      workspaceId = workspace.id;
    }
    // Slot scope (ticket 0dec4b81, S3): an explicitly named
    // workflow, else the Project's chosen workflow, else the sole
    // included workflow. A multi-workflow Project with no chosen
    // workflow grants membership only — slots are assigned
    // explicitly, so creating a PM never silently makes it every
    // workflow's PM. An explicitly named workflow the Project does
    // not include is rejected before anything is created (S3
    // review fix): silently falling back to another workflow's
    // slot would grant authorization the admin never asked for.
    const cleanWorkflowId = workflowId === undefined || workflowId === null || !String(workflowId).trim()
      ? null
      : String(workflowId).trim();
    let slotWorkflowIds = [];
    if (cleanProjectId) {
      const { rows: projectRows } = await client.query('SELECT * FROM projects WHERE id = $1', [cleanProjectId]);
      const chosenId = projectRows[0] && projectRows[0].workflow_id;
      const included = await workspaces.includedWorkflows(client, cleanProjectId);
      if (cleanWorkflowId && !included.some((w) => w.id === cleanWorkflowId)) {
        return { ok: false, status: 404, error: 'workflow_not_found', message: 'Workflow not found.' };
      }
      if (cleanWorkflowId) {
        slotWorkflowIds = [cleanWorkflowId];
      } else if (chosenId) {
        slotWorkflowIds = [chosenId];
      } else if (included.length === 1) {
        slotWorkflowIds = [included[0].id];
      }
    } else if (cleanWorkflowId) {
      return { ok: false, status: 404, error: 'workflow_not_found', message: 'Workflow not found.' };
    }
    const created = await createAgentTx(client, {
      username, displayName, roles: roleList, projectId: cleanProjectId, createdBy: actorId, workspaceId,
    });
    if (!created.ok) {
      // Abort, do not return: createAgentTx may already have
      // inserted the user before the failing step, and returning
      // an error object from inside withTransaction would commit
      // that half-created agent (ticket 68d55f2d atomicity audit).
      const err = new Error(created.message || created.error);
      err.result = created;
      throw err;
    }
    if (!workspaceId) return created;
    await workspaces.addWorkspaceMember(client, workspaceId, created.user.id);
    await workspaces.addRoleAssignments(client, {
      workspaceId, workflowIds: slotWorkflowIds, userId: created.user.id, roles: roleList,
    });
    return created;
  }).catch((err) => {
    if (err.result) return err.result;
    throw err;
  });
}

// First-run setup: only when the users table is empty. Creates the first
// admin. The first admin also holds the PM role so the account can open
// tickets immediately; roles can be changed afterwards from the admin
// panel. Once any user exists, setup is closed for good.
async function createFirstAdmin(db, { username, password, displayName }) {
  if (!(await setupRequired(db))) {
    return { ok: false, status: 403, error: 'setup_disabled', message: 'Setup is closed: users already exist.' };
  }
  return insertUser(db, { username, password, displayName, roles: ['admin', 'pm'] });
}

async function updateUser(db, id, { displayName, roles, isActive, kind }) {
  const current = await findUserById(db, id);
  if (!current) {
    return { ok: false, status: 404, error: 'user_not_found', message: 'User not found.' };
  }
  const nextDisplayName = displayName === undefined ? current.display_name : String(displayName).trim();
  const nextRoles = roles === undefined ? current.roles : roles;
  const nextActive = isActive === undefined ? current.is_active : Boolean(isActive);
  const nextKind = kind === undefined || kind === null ? (current.kind || 'human') : kind;
  if (roles !== undefined && !validRoles(roles)) {
    return { ok: false, status: 400, error: 'bad_request', message: `Roles must be a subset of: ${ALL_ROLES.join(', ')}.` };
  }
  if (!USER_KINDS.includes(nextKind)) {
    return { ok: false, status: 400, error: 'bad_request', message: `Kind must be one of: ${USER_KINDS.join(', ')}.` };
  }
  // Never strand the system without an admin: refuse to deactivate the
  // last active admin, or to strip the admin role from them.
  const losesAdmin = (current.is_active && !nextActive && current.roles.includes('admin'))
    || (current.roles.includes('admin') && !nextRoles.includes('admin'));
  if (losesAdmin) {
    const users = await listUsers(db);
    const otherAdmins = users.filter((u) => u.id !== id && u.is_active && u.roles.includes('admin'));
    if (otherAdmins.length === 0) {
      return { ok: false, status: 409, error: 'last_admin', message: 'Cannot remove the last active admin.' };
    }
  }
  const { rows } = await db.query(
    `UPDATE users SET display_name = $1, roles = $2, is_active = $3, kind = $4, updated_at = CURRENT_TIMESTAMP
     WHERE id = $5 RETURNING *`,
    [nextDisplayName, [...new Set(nextRoles)], nextActive, nextKind, id]
  );
  // Correcting an account to agent clears its password: agents have
  // none and sign in with an API key only. Any sessions die with it,
  // like a password reset. Correcting an agent to human leaves the
  // password empty until an admin resets it — login fails until then,
  // which is the safe direction.
  if (nextKind === 'agent' && (current.kind || 'human') !== 'agent') {
    await db.query('UPDATE users SET password_hash = NULL WHERE id = $1', [id]);
    await db.query('DELETE FROM sessions WHERE user_id = $1', [id]);
    const { rows: cleared } = await db.query('SELECT * FROM users WHERE id = $1', [id]);
    return { ok: true, status: 200, user: publicUser(cleared[0]) };
  }
  return { ok: true, status: 200, user: publicUser(rows[0]) };
}

// Remove an account entirely (ticket c1ff08e3). Admin-only at the
// route level (the /api/admin router enforces it); the caller is
// identified by requesterId for the self-delete check below. In one
// transaction: tickets in non-terminal states assigned to the user
// are unassigned (assignee_id NULL, so they return to the claimable
// queue — the deletion is NOT blocked by in-progress tickets), while
// tickets in any terminal state of their own pinned workflow
// definition (delivered, published, feedback, cancelled, ...) keep
// their owner, so the ticket still shows who finished it (tickets
// c1ff08e3, 9d47da27); all of the user's
// API keys are revoked, all of their sessions are ended, and the
// users row is deleted. The keys are revoked explicitly rather than
// left to the ON DELETE CASCADE, so the operation is correct on its
// own. Audit rows are never touched: ticket_transitions.actor_id is
// plain text with no foreign key, so the removed user's id stays in
// the history.
async function deleteUser(db, id, requesterId) {
  const user = await findUserById(db, id);
  if (!user) {
    return { ok: false, status: 404, error: 'user_not_found', message: 'User not found.' };
  }
  if (requesterId && requesterId === id) {
    return { ok: false, status: 403, error: 'cannot_delete_self', message: 'You cannot remove your own account.' };
  }
  // Never strand the system without an admin: refuse to delete the
  // last active admin (same invariant as updateUser).
  if (user.is_active && user.roles.includes('admin')) {
    const users = await listUsers(db);
    const otherAdmins = users.filter((u) => u.id !== id && u.is_active && u.roles.includes('admin'));
    if (otherAdmins.length === 0) {
      return { ok: false, status: 409, error: 'last_admin', message: 'Cannot remove the last active admin.' };
    }
  }
  await db.withTransaction(async (client) => {
    // Terminal-ness is per ticket (its pinned definition), so it
    // cannot be a status list in SQL: read the assigned tickets,
    // judge each against its definition, unassign only the
    // non-terminal ones (ticket 9d47da27). A ticket whose workflow
    // row is gone counts as non-terminal unless cancelled, the
    // universal terminal state.
    const { rows: assigned } = await client.query(
      'SELECT id, status, workflow_id, workflow_version_id FROM tickets WHERE assignee_id = $1',
      [id]
    );
    const definitions = new Map();
    const unassignIds = [];
    for (const ticket of assigned) {
      const key = ticket.workflow_version_id || ticket.workflow_id || '__builtin__';
      if (!definitions.has(key)) {
        const resolved = await workflows.definitionForTicket(client, ticket);
        definitions.set(key, resolved.missing ? null : resolved.definition);
      }
      const definition = definitions.get(key);
      const terminal = definition
        ? sm.isTerminalFor(definition, ticket.status)
        : ticket.status === 'cancelled';
      if (!terminal) unassignIds.push(ticket.id);
    }
    if (unassignIds.length > 0) {
      await client.query(
        'UPDATE tickets SET assignee_id = NULL WHERE id = ANY($1)',
        [unassignIds]
      );
    }
    await client.query('UPDATE api_keys SET revoked_at = CURRENT_TIMESTAMP WHERE user_id = $1 AND revoked_at IS NULL', [id]);
    await client.query('DELETE FROM sessions WHERE user_id = $1', [id]);
    await client.query('DELETE FROM users WHERE id = $1', [id]);
  });
  return { ok: true, status: 200 };
}

// Admin sets a new password. All of the user's sessions are revoked, so
// the reset also signs them out everywhere. Agent accounts have no
// password, so resetting one is refused (the Users screen never
// offers it for agents; this is the server-side backstop).
async function resetPassword(db, id, newPassword) {
  const user = await findUserById(db, id);
  if (!user) {
    return { ok: false, status: 404, error: 'user_not_found', message: 'User not found.' };
  }
  if ((user.kind || 'human') === 'agent') {
    return { ok: false, status: 400, error: 'agent_no_password', message: 'Agent accounts have no password.' };
  }
  if (typeof newPassword !== 'string' || newPassword.length < MIN_PASSWORD_LENGTH) {
    return { ok: false, status: 400, error: 'bad_request', message: `Password must be at least ${MIN_PASSWORD_LENGTH} characters.` };
  }
  await db.query(
    'UPDATE users SET password_hash = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 RETURNING *',
    [hashPassword(newPassword), id]
  );
  await db.query('DELETE FROM sessions WHERE user_id = $1', [id]);
  return { ok: true, status: 200 };
}

function newSessionToken() {
  return crypto.randomBytes(32).toString('hex');
}

async function login(db, { username, password }) {
  const user = await findUserByUsername(db, username);
  // Same work and same error whether the account exists or not.
  const passwordOk = verifyPassword(password || '', user ? user.password_hash : DUMMY_HASH);
  // Agent accounts have no password and never log in this way, even if
  // a password hash was somehow left on the row: the kind check is the
  // rule, not the missing hash. The error stays generic either way.
  if (!user || !user.is_active || (user.kind || 'human') === 'agent' || !passwordOk) {
    return { ok: false, status: 401, error: 'invalid_credentials', message: 'Invalid username or password.' };
  }
  const token = newSessionToken();
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
  await db.query(
    'INSERT INTO sessions (token, user_id, expires_at) VALUES ($1, $2, $3) RETURNING *',
    [token, user.id, expiresAt.toISOString()]
  );
  // Best-effort cleanup of dead sessions; it must never break a login.
  try {
    await db.query('DELETE FROM sessions WHERE expires_at < NOW()');
  } catch (err) {
    // Ignore: expired sessions are inert (they fail validation below).
  }
  return { ok: true, status: 200, token, user: publicUser(user), expires_at: expiresAt.toISOString() };
}

async function logout(db, token) {
  if (token) {
    await db.query('DELETE FROM sessions WHERE token = $1', [token]);
  }
  return { ok: true, status: 200 };
}

// Resolve a bearer token to its user, or null. Expiry and deactivation are
// checked on every call: a token stops working the moment it expires or
// its user is deactivated.
async function authenticate(db, token) {
  if (!token || typeof token !== 'string') return null;
  const { rows } = await db.query('SELECT * FROM sessions WHERE token = $1', [token]);
  const session = rows[0];
  if (!session) return null;
  if (new Date(session.expires_at).getTime() <= Date.now()) return null;
  const user = await findUserById(db, session.user_id);
  if (!user || !user.is_active) return null;
  return publicUser(user);
}

function parseBearerToken(req) {
  const header = req.headers && req.headers.authorization;
  if (!header || typeof header !== 'string') return null;
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
}

// --- API keys (design doc ch. 12, Phase 2) ---
// A long-lived credential for an agent process: `rl_` + 32 random hex
// characters. Only a scrypt hash is stored (same format as passwords);
// the full key is returned exactly once, when the key is created. A key
// inherits its account's roles and is subject to the same role and
// self-work checks as a session. `key_prefix` (`rl_` + the first 4 hex
// characters) identifies the key in lists and narrows the lookup; the
// hash is verified against every candidate sharing that prefix.

const API_KEY_PREFIX = 'rl_';
const API_KEY_PREFIX_CHARS = 4;
const MAX_API_KEY_NAME_LENGTH = 64;

// The default name for a generated API key: "<username> key",
// deterministically fitted to the key-name limit (ticket
// 68d55f2d). Every generated-name minting path composes through
// here — createAgentTx (provisioning, external project agents),
// issueWorkspaceKey's default, onboarding key rotation — so a
// long username (generated slugs once reached 66 chars, and a
// manually created agent may carry a 64-char username) can never
// overflow the limit and fail the mint. Short names are
// unchanged. A name that would overflow keeps a readable head
// plus a short hash of the full username, so distinct long
// usernames still get distinct key names and re-issuing for the
// same agent reproduces the same name. A user-supplied over-long
// name is NOT fitted: createApiKey keeps answering the clean
// 400 for those; only generated names are auto-fitted.
function defaultApiKeyName(username) {
  const name = `${username} key`;
  if (name.length <= MAX_API_KEY_NAME_LENGTH) return name;
  const hash = crypto.createHash('sha256').update(String(username)).digest('hex').slice(0, 6);
  const headBudget = MAX_API_KEY_NAME_LENGTH - ' key'.length - hash.length - 1;
  const head = String(username).slice(0, headBudget).replace(/-+$/, '');
  return `${head}-${hash} key`;
}

function newApiKey() {
  return API_KEY_PREFIX + crypto.randomBytes(16).toString('hex');
}

function apiKeyPrefix(key) {
  return String(key || '').slice(0, API_KEY_PREFIX.length + API_KEY_PREFIX_CHARS);
}

// The key as the API ever shows it: no hash, and no full key except in
// the single create response that carries it. created_by is the acting
// admin who issued or rotated the key (ticket 46af7899); created_by_name
// is that admin's display name, resolved by listApiKeys — null on rows
// that were never resolved (create / revoke responses) or whose issuer
// is gone (old rows, deleted admin), which the key page renders as
// "unknown".
// workspace_id is the key's Workspace scope (ticket f9f34724, S1):
// null means legacy-unscoped (the owner's project has no default
// Workspace yet, or the owner has no project).
function publicApiKey(row) {
  if (!row) return null;
  return {
    id: row.id,
    user_id: row.user_id,
    name: row.name,
    key_prefix: row.key_prefix,
    workspace_id: row.workspace_id ?? null,
    created_by: row.created_by ?? null,
    created_by_name: row.created_by_name ?? null,
    created_at: row.created_at,
    last_used_at: row.last_used_at,
    revoked_at: row.revoked_at,
  };
}

async function createApiKey(db, { userId, name, createdBy, workspaceId }) {
  const user = await findUserById(db, userId);
  if (!user) {
    return { ok: false, status: 404, error: 'user_not_found', message: 'User not found.' };
  }
  // API keys are for agent accounts only: humans sign in with a
  // password and never need one. (Rows written before migration 019
  // carry kind 'human' by default, so a missing kind is human.)
  if ((user.kind || 'human') !== 'agent') {
    return { ok: false, status: 403, error: 'human_no_api_key', message: 'Only agent accounts can have API keys.' };
  }
  // createdBy (ticket 46af7899) is the acting admin who issues the
  // key — the caller at the route, not the key owner's userId. When
  // provided, the admin must exist (a clean 404 beats the FK's 500);
  // omitted, the key is recorded without an issuer (old callers keep
  // working — backward compatible).
  let issuerId = null;
  if (createdBy !== undefined && createdBy !== null && String(createdBy).trim() !== '') {
    const issuer = await findUserById(db, String(createdBy).trim());
    if (!issuer) {
      return { ok: false, status: 404, error: 'user_not_found', message: 'User not found.' };
    }
    issuerId = issuer.id;
  }
  const cleanName = typeof name === 'string' ? name.trim() : '';
  if (cleanName.length > MAX_API_KEY_NAME_LENGTH) {
    return { ok: false, status: 400, error: 'bad_request', message: `Key name must be at most ${MAX_API_KEY_NAME_LENGTH} characters.` };
  }
  // workspaceId (ticket f9f34724, S1): the Workspace this key is
  // scoped to. When provided, the Workspace must exist (a clean
  // 400 beats the FK's 500). Omitted, the key is scoped to the
  // default Workspace of the owner's project (ticket fdc8d948,
  // S2): since S2 a NULL-scope key reaches legacy-unscoped data
  // only, so an admin-issued or rotated key for a project agent
  // must not come out unscoped and lock the agent out of its own
  // Workspace until the next backfill. An owner with no project
  // (or a Project with no default Workspace yet) still gets a
  // legacy-unscoped key, exactly as the backfill would leave it.
  let scopeWorkspaceId = null;
  if (workspaceId !== undefined && workspaceId !== null && String(workspaceId).trim() !== '') {
    const workspace = await workspaces.getWorkspace(db, String(workspaceId).trim());
    if (!workspace) {
      return { ok: false, status: 400, error: 'unknown_workspace', message: `Unknown workspace: ${String(workspaceId).trim()}.` };
    }
    scopeWorkspaceId = workspace.id;
  } else if (user.project_id) {
    const workspace = await workspaces.defaultWorkspaceForProject(db, user.project_id);
    scopeWorkspaceId = workspace ? workspace.id : null;
  }
  const fullKey = newApiKey();
  const { rows } = await db.query(
    'INSERT INTO api_keys (user_id, name, key_hash, key_prefix, created_by, workspace_id) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *',
    [user.id, cleanName, hashPassword(fullKey), apiKeyPrefix(fullKey), issuerId, scopeWorkspaceId]
  );
  // The full key is returned exactly once, here. It is never stored.
  return { ok: true, status: 201, key: { ...publicApiKey(rows[0]), key: fullKey } };
}

async function listApiKeys(db, userId) {
  const user = await findUserById(db, userId);
  if (!user) {
    return { ok: false, status: 404, error: 'user_not_found', message: 'User not found.' };
  }
  const { rows } = await db.query(
    'SELECT * FROM api_keys WHERE user_id = $1 ORDER BY created_at ASC, id ASC',
    [user.id]
  );
  // Resolve created_by to the issuing admin's name for the key page
  // (ticket 46af7899): display name, falling back to the username. A
  // deleted issuer — or a pre-46af7899 row with created_by NULL — has
  // no name; the page renders "unknown". One lookup per distinct
  // issuer; key lists are small and issuers are usually one admin.
  const names = new Map();
  for (const row of rows) {
    if (row.created_by && !names.has(row.created_by)) {
      const issuer = await findUserById(db, row.created_by);
      names.set(row.created_by, issuer ? (issuer.display_name || issuer.username || null) : null);
    }
  }
  return {
    ok: true,
    status: 200,
    keys: rows.map((row) => publicApiKey({
      ...row,
      created_by_name: row.created_by ? (names.get(row.created_by) ?? null) : null,
    })),
  };
}

// Every key of every account, for the Admin API keys overview strip
// (ticket 76dd7642). The rows go through publicApiKey, so the response
// carries prefixes only — the full key is never stored or re-served.
// Admin-only: the /api/admin router enforces it; this service does
// not check the caller.
async function listAllApiKeys(db) {
  const { rows } = await db.query(
    'SELECT * FROM api_keys ORDER BY created_at ASC, id ASC'
  );
  return { ok: true, status: 200, keys: rows.map(publicApiKey) };
}

async function revokeApiKey(db, keyId) {
  const { rows } = await db.query('SELECT * FROM api_keys WHERE id = $1', [keyId]);
  const key = rows[0];
  if (!key) {
    return { ok: false, status: 404, error: 'api_key_not_found', message: 'API key not found.' };
  }
  if (key.revoked_at) {
    return { ok: true, status: 200, key: publicApiKey(key) };
  }
  const { rows: updated } = await db.query(
    'UPDATE api_keys SET revoked_at = CURRENT_TIMESTAMP WHERE id = $1 RETURNING *',
    [keyId]
  );
  return { ok: true, status: 200, key: publicApiKey(updated[0]) };
}

// Resolve an API key to its user and Workspace scope, or null.
// Revocation and deactivation are checked on every call: a revoked
// key, or a key whose account is deactivated, authenticates
// nothing. keyWorkspaceId is the key's scope (ticket f9f34724, S1):
// null for a legacy-unscoped key.
async function authenticateApiKeyRecord(db, key) {
  if (!key || typeof key !== 'string') return null;
  const { rows } = await db.query(
    'SELECT * FROM api_keys WHERE key_prefix = $1 AND revoked_at IS NULL',
    [apiKeyPrefix(key)]
  );
  let matched = null;
  for (const row of rows) {
    if (verifyPassword(key, row.key_hash)) {
      matched = row;
      break;
    }
  }
  if (!matched) {
    // Same scrypt work as a real check, so a wrong key costs the same
    // whether or not its prefix exists.
    verifyPassword(key, DUMMY_HASH);
    return null;
  }
  const user = await findUserById(db, matched.user_id);
  if (!user || !user.is_active) return null;
  // A key belonging to a human account authenticates nothing: keys are
  // for agents only. This is the backstop for a key row that predates
  // the kind split (migration 019 backfills such accounts to agent,
  // but a key created for a human by mistake must not work).
  if ((user.kind || 'human') !== 'agent') return null;
  // Best-effort: record last use. It must never break the request.
  try {
    await db.query('UPDATE api_keys SET last_used_at = CURRENT_TIMESTAMP WHERE id = $1', [matched.id]);
  } catch (err) {
    // Ignore: last_used_at is informational only.
  }
  return { user: publicUser(user), keyWorkspaceId: matched.workspace_id || null };
}

// Resolve an API key to its user, or null (scope-discarding wrapper
// kept for existing callers).
async function authenticateApiKey(db, key) {
  const record = await authenticateApiKeyRecord(db, key);
  return record ? record.user : null;
}

function parseApiKey(req) {
  const header = req.headers && req.headers['x-api-key'];
  if (!header || typeof header !== 'string') return null;
  return header.trim() || null;
}

// Resolve the Workspace actor context without ever failing
// authentication (ticket f9f34724, S1). initDb() is not awaited
// and the server listens immediately, so while migration 036 has
// not finished (or if it failed) the Workspace tables may not
// exist, and a valid session or API key must still authenticate
// exactly as it did before S1. On failure this degrades to empty
// memberships and role assignments, keeps the key's Workspace
// scope, and logs the error so the missing tables stay visible in
// the server log. The degraded flag (ticket fdc8d948, S2) marks
// memberships as unknown rather than known-empty, so enforcement
// can let a scoped key keep its Workspace through the migration
// window while a session fails closed to legacy data.
async function resolveActorContextOrDegraded(db, user, keyWorkspaceId, authType) {
  try {
    return await workspaces.resolveActorContext(db, user, keyWorkspaceId, authType);
  } catch (err) {
    log.error(
      'actor context resolution failed; continuing with an empty Workspace context',
      errorFields(err)
    );
    return {
      user_id: user.id,
      memberships: [],
      role_assignments: [],
      key_workspace_id: keyWorkspaceId || null,
      auth_type: authType || null,
      degraded: true,
      // No admin-session read oversight in the degraded context
      // (ticket 26fed9ef): memberships are unknown, so the widened
      // read set fails closed to the member set like every other
      // enforcement here.
      admin_session: false,
      all_workspaces: [],
    };
  }
}

// Resolve the caller by session token first, then by API key. Either
// credential resolves to the same user and roles; downstream role and
// self-work checks cannot tell which one was used. The result also
// carries the actor context (ticket f9f34724, S1): Workspace
// memberships, workflow-scoped role assignments, the API key's
// Workspace scope (null for a session or a legacy-unscoped key),
// and the auth type S2 enforcement needs to tell a legacy-unscoped
// key from a session (ticket fdc8d948). Actor resolution degrades
// gracefully (see above) so a missing Workspace table cannot turn
// into a global auth failure.
async function authenticateAny(db, req) {
  const sessionUser = await authenticate(db, parseBearerToken(req));
  if (sessionUser) {
    const actor = await resolveActorContextOrDegraded(db, sessionUser, null, 'session');
    return { user: sessionUser, authType: 'session', actor };
  }
  const record = await authenticateApiKeyRecord(db, parseApiKey(req));
  if (record) {
    const actor = await resolveActorContextOrDegraded(db, record.user, record.keyWorkspaceId, 'api_key');
    return { user: record.user, authType: 'api_key', actor };
  }
  return null;
}

// Express middleware: every route after this point requires a valid
// session or API key. Attaches req.user (public user), req.authType
// ('session' | 'api_key'), req.token (session token, or null when the
// caller authenticated with an API key) and req.actor (the Workspace
// actor context: memberships, workflow-scoped role assignments, key
// scope, auth type — exposed in S1, enforced in S2).
function requireAuth(db) {
  return async (req, res, next) => {
    try {
      const resolved = await authenticateAny(db, req);
      if (!resolved) {
        return res.status(401).json({ error: 'unauthorized', message: 'Authentication required.' });
      }
      req.user = resolved.user;
      req.authType = resolved.authType;
      req.actor = resolved.actor;
      req.token = parseBearerToken(req);
      return next();
    } catch (err) {
      return next(err);
    }
  };
}

// Express middleware (after requireAuth): the caller must hold the admin
// role. Admin is an account-management role only: it does not bypass the
// workflow role checks on ticket transitions.
function requireAdmin(req, res, next) {
  if (!req.user || !req.user.roles.includes('admin')) {
    return res.status(403).json({ error: 'forbidden', message: 'Admin role required.' });
  }
  return next();
}

// Express middleware (after requireAuth): the platform-operation gate
// for API key management (ticket 1640fa7e). Managing keys — creating,
// listing, rotating or revoking them, or viewing their metadata — is
// a platform operation: it requires an authenticated platform session
// holding the admin role. An API key never qualifies, whatever roles
// its owner holds: requireAdmin alone checks the role only, so an
// admin-role API key could call the manage-key endpoints and mint
// further keys. Refusal order: no authenticated caller is 401 (the
// requireAuth middleware normally answers first; this keeps the gate
// correct standalone), an API-key caller is 403 session_required
// regardless of owner role (the S4 error shape), and a signed-in
// non-admin is 403 wrong_role. The refusal carries no key material —
// no prefix, no existence hint — and nothing is created, rotated or
// revoked on the way out. Every admin manage-key route mounts this
// gate (server/index.js), so a future admin key endpoint inherits it
// by joining that mount list; internal provisioning (createAgentTx,
// one-click slot provisioning internals) is not an endpoint and does
// not pass through here. Every refusal logs one line — error code,
// request path and actor id only, never a secret or key prefix — so
// a leaked key probing the gate leaves a trace (ticket 1640fa7e
// review return).
function requireAdminSession(req, res, next) {
  const refuse = (status, error, message) => {
    log.warn('requireAdminSession refused', {
      error,
      path: req.path || String(req.url || '').split('?')[0],
      actor_id: req.user ? req.user.id : null,
    });
    return res.status(status).json({ error, message });
  };
  if (!req.user) {
    return refuse(401, 'unauthorized', 'Authentication required.');
  }
  if (req.authType !== 'session') {
    return refuse(
      403,
      'session_required',
      'API key management requires a signed-in admin session; an API key cannot create, list, rotate or revoke keys.'
    );
  }
  if (!req.user.roles.includes('admin')) {
    return refuse(403, 'wrong_role', 'Only an Admin may manage API keys.');
  }
  return next();
}

module.exports = {
  WORKFLOW_ROLES,
  ALL_ROLES,
  USER_KINDS,
  SESSION_TTL_MS,
  MIN_PASSWORD_LENGTH,
  hashPassword,
  verifyPassword,
  normalizeUsername,
  validUsername,
  validRoles,
  publicUser,
  countUsers,
  setupRequired,
  findUserByUsername,
  findUserById,
  listUsers,
  listUsersWithKeyStatus,
  listPublicDirectory,
  createUser,
  createAgent,
  createAgentTx,
  createFirstAdmin,
  updateUser,
  deleteUser,
  resetPassword,
  login,
  logout,
  authenticate,
  authenticateApiKey,
  authenticateApiKeyRecord,
  authenticateAny,
  parseBearerToken,
  parseApiKey,
  requireAuth,
  requireAdmin,
  requireAdminSession,
  newApiKey,
  apiKeyPrefix,
  publicApiKey,
  MAX_API_KEY_NAME_LENGTH,
  defaultApiKeyName,
  createApiKey,
  listApiKeys,
  listAllApiKeys,
  revokeApiKey,
};
