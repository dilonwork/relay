import { useCallback, useEffect, useState } from 'react';
import { api } from './api';
import type {
  ApiKey, Project, ProvisionSlotsResult, PublicUser, WorkspaceDetail, WorkspaceSummary,
} from './api';
import { ROLE_LABELS } from './helpers';

interface WorkspacesPanelProps {
  project: Project;
  // The signed-in user: the panel hides Remove on their own row
  // (the server refuses self-removal too).
  currentUserId: string;
  // Creating a Workspace or changing membership changes the
  // caller's own Workspace list (the TicketList filter source);
  // App reloads it.
  onWorkspacesChanged: () => void;
}

// Workspace management for one Project (ticket 119cbdf3, S4): the
// caller's own Workspaces under the Project template, member and
// workflow role-slot management, Workspace-scoped keys shown
// exactly once, and pinned workflow versions with the explicit
// upgrade action. The API only ever returns Workspaces the caller
// belongs to, so a maintainer who is not a member sees an empty
// list plus the create form — never another team's Workspace
// (locked decisions 3/4). Controls render from the server-computed
// can_manage flag; the server re-checks every mutation.
export default function WorkspacesPanel(props: WorkspacesPanelProps) {
  const { project, currentUserId, onWorkspacesChanged } = props;
  const [workspaces, setWorkspaces] = useState<WorkspaceSummary[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<WorkspaceDetail | null>(null);
  const [users, setUsers] = useState<PublicUser[]>([]);
  const [latestVersions, setLatestVersions] = useState<Record<string, number>>({});
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');
  const [addUserId, setAddUserId] = useState('');
  const [assignUserId, setAssignUserId] = useState<Record<string, string>>({});
  const [issueUserId, setIssueUserId] = useState('');
  // The one-time key box: the full key exists only in this state,
  // only until the manager closes it.
  const [issuedKey, setIssuedKey] = useState<{ username: string; key: string } | null>(null);
  const [copied, setCopied] = useState(false);
  // Inline confirmations, the ProjectsPanel pattern: a destructive
  // action is never a misclick.
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  const [confirmRevoke, setConfirmRevoke] = useState<string | null>(null);
  const [confirmUpgrade, setConfirmUpgrade] = useState<string | null>(null);
  // One-click slot provisioning (ticket 9f8086c9): the confirm step
  // and the shown-once package (full keys exist only in this
  // state, only until the manager closes it).
  const [confirmProvision, setConfirmProvision] = useState(false);
  const [provisionPackage, setProvisionPackage] = useState<ProvisionSlotsResult | null>(null);
  const [packageCopied, setPackageCopied] = useState(false);

  const loadList = useCallback(async () => {
    try {
      const result = await api.listProjectWorkspaces(project.id);
      setWorkspaces(result.workspaces);
      setSelectedId((prev) => {
        if (prev && result.workspaces.some((w) => w.id === prev)) return prev;
        const fallback = result.workspaces.find((w) => w.is_default) || result.workspaces[0];
        return fallback ? fallback.id : null;
      });
    } catch (err) {
      if ((err as { status?: number }).status === 401) return;
      setError(err instanceof Error ? err.message : 'Failed to load Workspaces.');
    }
  }, [project.id]);

  const loadDetail = useCallback(async (workspaceId: string) => {
    try {
      const loaded = await api.getWorkspaceDetail(project.id, workspaceId);
      setDetail(loaded);
      // Latest published version per included workflow, so the
      // upgrade action only appears when a newer version exists.
      const latest: Record<string, number> = {};
      await Promise.all(loaded.workflows.map(async (w) => {
        try {
          const versions = await api.listWorkflowVersions(w.workflow_id);
          const last = versions.versions[versions.versions.length - 1];
          if (last) latest[w.workflow_id] = last.version;
        } catch {
          // Version list is advisory; the upgrade call itself
          // re-checks server-side.
        }
      }));
      setLatestVersions(latest);
    } catch (err) {
      if ((err as { status?: number }).status === 401) return;
      setDetail(null);
      setError(err instanceof Error ? err.message : 'Failed to load the Workspace.');
    }
  }, [project.id]);

  useEffect(() => {
    void loadList();
    api.listUsers().then(setUsers).catch(() => setUsers([]));
  }, [loadList]);

  useEffect(() => {
    // Inline confirms and the shown-once key box are armed for one
    // Workspace only: switching the selector disarms them, so a
    // confirmation armed in one Workspace can never execute in
    // another on a single click (member/workflow ids are shared
    // across Workspaces).
    setConfirmRemove(null);
    setConfirmRevoke(null);
    setConfirmUpgrade(null);
    setConfirmProvision(false);
    setProvisionPackage(null);
    setPackageCopied(false);
    setIssuedKey(null);
    setCopied(false);
    if (selectedId) void loadDetail(selectedId);
    else setDetail(null);
  }, [selectedId, loadDetail]);

  async function run(action: () => Promise<void>, success: string) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await action();
      setNotice(success);
    } catch (err) {
      if ((err as { status?: number }).status !== 401) {
        setError(err instanceof Error ? err.message : 'The action failed.');
      }
    } finally {
      setBusy(false);
    }
  }

  async function refresh() {
    await loadList();
    if (selectedId) await loadDetail(selectedId);
    onWorkspacesChanged();
  }

  function handleCreate(e: React.FormEvent) {
    e.preventDefault();
    void run(async () => {
      const result = await api.createWorkspace(project.id, newName.trim());
      setNewName('');
      setCreating(false);
      await loadList();
      setSelectedId(result.workspace.id);
      onWorkspacesChanged();
    }, 'Workspace created. You are its first member and manager.');
  }

  const canManage = Boolean(detail && detail.workspace.can_manage);
  const memberIds = new Set((detail?.members || []).map((m) => m.user_id));
  const addableUsers = users.filter((u) => !memberIds.has(u.id));
  const agentMembers = (detail?.members || []).filter((m) => m.kind === 'agent');

  function memberName(userId: string): string {
    const member = detail?.members.find((m) => m.user_id === userId);
    if (member) return member.display_name || member.username;
    const user = users.find((u) => u.id === userId);
    return user ? user.display_name || user.username : userId.slice(0, 8);
  }

  async function handleCopyKey() {
    if (!issuedKey) return;
    try {
      await navigator.clipboard.writeText(issuedKey.key);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  // Slots one-click provisioning would fill: no active agent
  // member holds them (a human holder — e.g. the creator's own PM
  // staffing — still gets a PM agent with a key). Mirrors the
  // server rule; the server re-checks inside its transaction.
  const unfilledSlots = (detail?.workflows || []).reduce((count, w) => count + w.roles.filter(
    (role) => !detail!.assignments.some((a) => {
      if (a.workflow_id !== w.workflow_id || a.role !== role) return false;
      const holder = detail!.members.find((m) => m.user_id === a.user_id);
      return Boolean(holder && holder.kind === 'agent' && holder.is_active);
    })
  ).length, 0);

  async function handleCopyPackage() {
    if (!provisionPackage) return;
    try {
      await navigator.clipboard.writeText(provisionPackage.package_markdown);
      setPackageCopied(true);
    } catch {
      setPackageCopied(false);
    }
  }

  function handleDownloadPackage() {
    if (!provisionPackage || !detail) return;
    const slug = `${project.name}-${detail.workspace.name}`
      .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    const blob = new Blob([provisionPackage.package_markdown], { type: 'text/markdown' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${slug || 'workspace'}-onboarding-package.md`;
    link.click();
    URL.revokeObjectURL(url);
  }

  return (
    <div className="workspaces-panel">
      <div className="workspaces-head">
        <h4>Workspaces</h4>
        <button
          type="button"
          className="link"
          disabled={busy}
          onClick={() => setCreating((v) => !v)}
        >
          {creating ? 'Cancel' : '+ New Workspace'}
        </button>
      </div>
      <p className="muted">
        Your Workspaces under this Project. A Workspace is your team's instance of the
        flow: its members, role slots, keys and pinned workflow versions are separate
        from every other Workspace.
      </p>
      {error && <p className="workspaces-error" role="alert">{error}</p>}
      {notice && <p className="muted" role="status">{notice}</p>}

      {creating && (
        <form onSubmit={handleCreate} className="workspaces-create">
          <div>
            <label className="field" htmlFor={`new-workspace-${project.id}`}>Workspace name</label>
            <input
              id={`new-workspace-${project.id}`}
              type="text"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="e.g. Partner Team"
            />
          </div>
          <button className="primary" type="submit" disabled={busy || !newName.trim()}>
            Create Workspace
          </button>
        </form>
      )}

      {workspaces.length === 0 ? (
        <p className="muted">
          You do not belong to any Workspace in this Project yet. Create one to start
          your team's instance of the flow.
        </p>
      ) : (
        <div className="chiprow" role="group" aria-label="Select Workspace">
          {workspaces.map((w) => (
            <button
              key={w.id}
              type="button"
              className={`chip${selectedId === w.id ? ' active' : ''}`}
              aria-pressed={selectedId === w.id}
              onClick={() => setSelectedId(w.id)}
            >
              {w.name}
              {w.is_default && <span className="badge">Default</span>}
            </button>
          ))}
        </div>
      )}

      {issuedKey && (
        <div className="projects-success">
          <h3>API key for {issuedKey.username} — shown only once</h3>
          <p className="muted">Copy it now; it will never be shown again.</p>
          <div className="projects-keyrow">
            <code>{issuedKey.key}</code>
            <button type="button" className="link" onClick={() => void handleCopyKey()}>
              {copied ? 'Copied' : 'Copy'}
            </button>
            <button
              type="button"
              className="secondary"
              onClick={() => {
                setIssuedKey(null);
                setCopied(false);
              }}
            >
              Done
            </button>
          </div>
        </div>
      )}

      {detail && (
        <div className="workspaces-detail">
          <h5>Members</h5>
          {detail.members.map((m) => (
            <div className="workspaces-row" key={m.user_id}>
              <span>
                <b>{m.display_name || m.username}</b>{' '}
                <span className="muted">
                  {m.username} · {m.kind}
                  {m.roles.length > 0 && ` · ${m.roles.map((r) => ROLE_LABELS[r] || r).join(', ')}`}
                  {!m.is_active && ' · deactivated'}
                </span>
              </span>
              {canManage && m.user_id !== currentUserId && (
                confirmRemove === m.user_id ? (
                  <span className="workspaces-confirm">
                    <span className="muted">
                      Remove? Their assignments here end and their keys scoped to this
                      Workspace are revoked.
                    </span>
                    <button
                      type="button"
                      className="primary"
                      disabled={busy}
                      onClick={() => void run(async () => {
                        await api.removeWorkspaceMember(project.id, detail.workspace.id, m.user_id);
                        setConfirmRemove(null);
                        await refresh();
                      }, `${m.display_name || m.username} removed from the Workspace.`)}
                    >
                      Confirm remove
                    </button>
                    <button type="button" className="secondary" onClick={() => setConfirmRemove(null)}>
                      Cancel
                    </button>
                  </span>
                ) : (
                  <button
                    type="button"
                    className="link"
                    disabled={busy}
                    onClick={() => setConfirmRemove(m.user_id)}
                  >
                    Remove
                  </button>
                )
              )}
            </div>
          ))}
          {canManage && (
            <div className="workspaces-form-row">
              <label className="field" htmlFor={`add-member-${project.id}`}>Add member</label>
              <select
                id={`add-member-${project.id}`}
                value={addUserId}
                onChange={(e) => setAddUserId(e.target.value)}
              >
                <option value="">Select a user</option>
                {addableUsers.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.display_name || u.username} ({u.username})
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="secondary"
                disabled={busy || !addUserId}
                onClick={() => void run(async () => {
                  await api.addWorkspaceMember(project.id, detail.workspace.id, addUserId);
                  setAddUserId('');
                  await refresh();
                }, 'Member added.')}
              >
                Add
              </button>
            </div>
          )}

          <h5>Workflow role slots</h5>
          {detail.workflows.length === 0 ? (
            <p className="muted">This Project includes no workflow yet.</p>
          ) : detail.workflows.map((w) => (
            <div key={w.workflow_id} className="workspaces-workflow">
              <div className="workspaces-row">
                <span>
                  <b>{w.name}</b>{' '}
                  <span className="muted">
                    pinned at {w.pinned_version ? `v${w.pinned_version}` : 'no version yet'}
                    {latestVersions[w.workflow_id] && w.pinned_version
                      && latestVersions[w.workflow_id] > w.pinned_version
                      && ` · v${latestVersions[w.workflow_id]} published`}
                  </span>
                </span>
                {canManage && w.pinned_version && latestVersions[w.workflow_id]
                  && latestVersions[w.workflow_id] > w.pinned_version && (
                  confirmUpgrade === w.workflow_id ? (
                    <span className="workspaces-confirm">
                      <span className="muted">
                        Upgrade to v{latestVersions[w.workflow_id]}? New tickets follow it;
                        in-flight tickets keep their snapshot.
                      </span>
                      <button
                        type="button"
                        className="primary"
                        disabled={busy}
                        onClick={() => void run(async () => {
                          await api.upgradeWorkspacePin(project.id, detail.workspace.id, w.workflow_id);
                          setConfirmUpgrade(null);
                          await refresh();
                        }, `${w.name} upgraded to v${latestVersions[w.workflow_id]} for new tickets.`)}
                      >
                        Confirm upgrade
                      </button>
                      <button type="button" className="secondary" onClick={() => setConfirmUpgrade(null)}>
                        Cancel
                      </button>
                    </span>
                  ) : (
                    <button
                      type="button"
                      className="link"
                      disabled={busy}
                      onClick={() => setConfirmUpgrade(w.workflow_id)}
                    >
                      Upgrade to v{latestVersions[w.workflow_id]}
                    </button>
                  )
                )}
              </div>
              {w.roles.map((role) => {
                const holders = detail.assignments.filter(
                  (a) => a.workflow_id === w.workflow_id && a.role === role
                );
                const assignKey = `${w.workflow_id}:${role}`;
                return (
                  <div className="workspaces-row workspaces-slot" key={assignKey}>
                    <span>
                      {ROLE_LABELS[role] || role}:{' '}
                      {holders.length === 0 ? (
                        <span className="muted">unassigned</span>
                      ) : holders.map((a) => (
                        <span className="chip" key={a.user_id}>
                          {memberName(a.user_id)}
                          {canManage && (
                            <button
                              type="button"
                              className="link"
                              aria-label={`Unassign ${memberName(a.user_id)} from ${ROLE_LABELS[role] || role}`}
                              disabled={busy}
                              onClick={() => void run(async () => {
                                await api.unassignWorkspaceRole(
                                  project.id, detail.workspace.id, a.user_id, w.workflow_id, role
                                );
                                await refresh();
                              }, 'Assignment removed.')}
                            >
                              ✕
                            </button>
                          )}
                        </span>
                      ))}
                    </span>
                    {canManage && (
                      <span className="workspaces-form-row">
                        <select
                          aria-label={`Assign ${ROLE_LABELS[role] || role} in ${w.name}`}
                          value={assignUserId[assignKey] || ''}
                          onChange={(e) => setAssignUserId((prev) => ({ ...prev, [assignKey]: e.target.value }))}
                        >
                          <option value="">Select member</option>
                          {detail.members
                            .filter((m) => !holders.some((a) => a.user_id === m.user_id))
                            .map((m) => (
                              <option key={m.user_id} value={m.user_id}>
                                {m.display_name || m.username}
                              </option>
                            ))}
                        </select>
                        <button
                          type="button"
                          className="secondary"
                          disabled={busy || !assignUserId[assignKey]}
                          onClick={() => void run(async () => {
                            await api.assignWorkspaceRole(
                              project.id, detail.workspace.id,
                              assignUserId[assignKey], w.workflow_id, role
                            );
                            await refresh();
                          }, `${ROLE_LABELS[role] || role} slot assigned.`)}
                        >
                          Assign
                        </button>
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          ))}

          <h5>One-click slot provisioning</h5>
          <p className="muted">
            Provision every unfilled role slot at once: agent account, membership,
            slot assignment and a Workspace-scoped key per slot, returned as a
            shown-once package with onboarding documents to hand to your PM agent.
            Slots already held by an active agent are skipped.
          </p>
          {provisionPackage && (
            <div className="projects-success">
              <h3>Onboarding package — shown only once</h3>
              <p className="muted">
                Copy or download it now; the full keys will never be shown again.
                {' '}{provisionPackage.provisioned.length} agent(s) provisioned
                {provisionPackage.skipped.length > 0
                  && `, ${provisionPackage.skipped.length} slot(s) already staffed and skipped`}.
              </p>
              {provisionPackage.provisioned.map((slot) => (
                <div className="projects-keyrow" key={`${slot.workflow_id}:${slot.role}`}>
                  <span>
                    {slot.workflow_name} — {ROLE_LABELS[slot.role] || slot.role}:{' '}
                    <b>{slot.username}</b>
                  </span>
                  <code>{slot.key}</code>
                </div>
              ))}
              <div className="workspaces-form-row">
                <button type="button" className="secondary" onClick={() => void handleCopyPackage()}>
                  {packageCopied ? 'Copied' : 'Copy package'}
                </button>
                <button type="button" className="secondary" onClick={handleDownloadPackage}>
                  Download .md
                </button>
                <button
                  type="button"
                  className="secondary"
                  onClick={() => {
                    setProvisionPackage(null);
                    setPackageCopied(false);
                  }}
                >
                  Done
                </button>
              </div>
            </div>
          )}
          {canManage && (
            confirmProvision ? (
              <span className="workspaces-confirm">
                <span className="muted">
                  Provision {unfilledSlots} unfilled slot(s)? Each gets a new agent
                  account and a Workspace-scoped key, shown once in the package.
                </span>
                <button
                  type="button"
                  className="primary"
                  disabled={busy}
                  onClick={() => void run(async () => {
                    const result = await api.provisionWorkspaceSlots(project.id, detail.workspace.id);
                    setProvisionPackage(result);
                    setPackageCopied(false);
                    setConfirmProvision(false);
                    await refresh();
                  }, 'Slots provisioned — copy or download the package above; it is shown only once.')}
                >
                  Confirm provision
                </button>
                <button type="button" className="secondary" onClick={() => setConfirmProvision(false)}>
                  Cancel
                </button>
              </span>
            ) : (
              <button
                type="button"
                className="secondary"
                disabled={busy || unfilledSlots === 0}
                onClick={() => setConfirmProvision(true)}
              >
                {unfilledSlots === 0
                  ? 'All slots staffed'
                  : `Provision ${unfilledSlots} unfilled slot(s)`}
              </button>
            )
          )}

          <h5>Scoped API keys</h5>
          {detail.keys.length === 0 ? (
            <p className="muted">No keys scoped to this Workspace yet.</p>
          ) : detail.keys.map((k: ApiKey) => (
            <div className="workspaces-row" key={k.id}>
              <span>
                <code>{k.key_prefix}…</code>{' '}
                <span className="muted">
                  {memberName(k.user_id)}
                  {k.name && ` · ${k.name}`}
                  {k.revoked_at ? ' · revoked' : ' · active'}
                </span>
              </span>
              {canManage && !k.revoked_at && (
                confirmRevoke === k.id ? (
                  <span className="workspaces-confirm">
                    <span className="muted">Revoke this key? The agent loses access immediately.</span>
                    <button
                      type="button"
                      className="primary"
                      disabled={busy}
                      onClick={() => void run(async () => {
                        await api.revokeWorkspaceKey(project.id, detail.workspace.id, k.id);
                        setConfirmRevoke(null);
                        await refresh();
                      }, 'Key revoked.')}
                    >
                      Confirm revoke
                    </button>
                    <button type="button" className="secondary" onClick={() => setConfirmRevoke(null)}>
                      Cancel
                    </button>
                  </span>
                ) : (
                  <button
                    type="button"
                    className="link"
                    disabled={busy}
                    onClick={() => setConfirmRevoke(k.id)}
                  >
                    Revoke
                  </button>
                )
              )}
            </div>
          ))}
          {canManage && (
            <div className="workspaces-form-row">
              <label className="field" htmlFor={`issue-key-${project.id}`}>Issue key for agent member</label>
              <select
                id={`issue-key-${project.id}`}
                value={issueUserId}
                onChange={(e) => setIssueUserId(e.target.value)}
              >
                <option value="">Select agent member</option>
                {agentMembers.map((m) => (
                  <option key={m.user_id} value={m.user_id}>
                    {m.display_name || m.username} ({m.username})
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="secondary"
                disabled={busy || !issueUserId}
                onClick={() => void run(async () => {
                  const result = await api.issueWorkspaceKey(project.id, detail.workspace.id, issueUserId);
                  const member = detail.members.find((m) => m.user_id === issueUserId);
                  setIssuedKey({
                    username: member ? member.username : issueUserId,
                    key: result.key.key || '',
                  });
                  setCopied(false);
                  await refresh();
                }, 'Key issued — copy it from the box above; it is shown only once.')}
              >
                Issue key
              </button>
            </div>
          )}
          {!canManage && (
            <p className="muted">
              You are a member of this Workspace. A manager (Admin member, or member
              holding a PM assignment here) manages members, slots and keys.
            </p>
          )}
        </div>
      )}
    </div>
  );
}
