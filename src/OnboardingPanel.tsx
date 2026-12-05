import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api';
import type { OnboardingPackage, Project, User, Workflow } from './api';
import { ROLE_LABELS, formatTime } from './helpers';
import { renderMarkdownToHtml } from './documentRender';

interface OnboardingPanelProps {
  users: User[];
  projects: Project[];
}

// The roles one workflow assigns, in state order — the same
// derivation as ProjectsPanel's flowRoles and the server's
// flowRolesFromDefinition: the distinct non-null roles in the
// workflow's roles map, in the workflow's state order.
function flowRoles(workflow: Workflow): string[] {
  const seen: string[] = [];
  for (const s of workflow.states || []) {
    const role = workflow.roles[s.code]?.role;
    if (role && !seen.includes(role)) seen.push(role);
  }
  return seen;
}

// The roles of the built-in 14-state flow, read from the Global
// workflow that carries it (the former Default row, now an ordinary
// Global workflow named 'Default', migration 020) — the same fallback
// ProjectsPanel uses. When that row is gone the list is empty rather
// than guessed; the server still derives the same list from the
// built-in definition itself.
function builtinFlowRoles(workflows: Workflow[]): string[] {
  const builtin = workflows.find((w) => !w.project_id && w.name === 'Default');
  return builtin ? flowRoles(builtin) : [];
}

// Admin sub-page: the onboarding package for one role agent of an
// external project (ticket 0f26169c) — its API key (masked), the live
// onboarding document, the project prompt bundle (ticket 883eee58 —
// the whole project context in one shareable document), and the
// chat-room recommendation. The document and the bundle are generated
// on demand from the live workflow and role definitions: Regenerate
// re-reads them, so a workflow edit is reflected immediately. The
// full API key was shown exactly once when the agent was created and
// is never stored, so it cannot be revealed here.
export default function OnboardingPanel({ users, projects }: OnboardingPanelProps) {
  const externalProjects = projects.filter((p) => p.type === 'external');
  const [projectId, setProjectId] = useState('');
  const [role, setRole] = useState('');
  const [pkg, setPkg] = useState<OnboardingPackage | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<number | null>(null);
  // The freshly rotated key (ticket 3c34953d): shown exactly once
  // after a rotation, with its own copy button. Navigating away (or
  // regenerating) clears it — rotating again is the only way to see
  // a key. `confirmRotate` arms the two-step confirmation: rotating
  // invalidates the old key, so any running agent using it breaks.
  const [rotatedKey, setRotatedKey] = useState<string | null>(null);
  const [rotating, setRotating] = useState(false);
  const [confirmRotate, setConfirmRotate] = useState(false);
  const [keyCopied, setKeyCopied] = useState(false);
  const keyCopyTimer = useRef<number | null>(null);

  // Clear the "Copied" feedback timers when the panel unmounts.
  useEffect(() => () => {
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
    if (keyCopyTimer.current !== null) window.clearTimeout(keyCopyTimer.current);
  }, []);

  // The role agents of the selected project, in creation order —
  // only used to name the agent next to each role in the dropdown.
  const projectAgents = users.filter((u) => u.kind === 'agent' && u.project_id === projectId);

  // The roles of the selected project's active workflow (ticket
  // 8594dd73): the panel lists workflow roles, not the roles of the
  // project's agent accounts — agents created under a previous or
  // broader workflow keep their accounts, but their roles are not in
  // this workflow and get no package. Null while the workflow for
  // this project is loading.
  const [workflows, setWorkflows] = useState<Workflow[]>([]);
  const [workflowsLoaded, setWorkflowsLoaded] = useState(false);
  const [workflowRoles, setWorkflowRoles] = useState<string[] | null>(null);
  const roles = workflowRoles ?? [];

  const loadPackage = useCallback(async (pid: string, r: string) => {
    if (!pid || !r) {
      setPkg(null);
      return;
    }
    setLoading(true);
    setError('');
    setNotice('');
    setCopied(false);
    // A fresh load loses the one-time rotated key (same as creation:
    // shown once, then gone until the next rotation).
    setRotatedKey(null);
    setConfirmRotate(false);
    setKeyCopied(false);
    try {
      setPkg(await api.getOnboardingPackage(pid, r));
    } catch (err) {
      setPkg(null);
      setError(err instanceof Error ? err.message : 'Failed to load onboarding package.');
    } finally {
      setLoading(false);
    }
  }, []);

  // The workflows list is loaded when the panel mounts: it carries
  // the Global workflow that holds the built-in flow roles, the
  // fallback when a project has chosen no workflow.
  async function ensureWorkflows() {
    if (workflowsLoaded) return;
    setWorkflowsLoaded(true);
    try {
      setWorkflows(await api.listWorkflows());
    } catch {
      setWorkflows([]);
    }
  }
  useEffect(() => {
    void ensureWorkflows();
    // Load once on mount; the list is small and the fallback needs it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Fetch the selected project's active workflow and derive its
  // roles; a project with no chosen workflow falls back to the
  // built-in flow roles (same as the server). Re-runs when the
  // workflows list loads, so the fallback is re-derived once the
  // Global workflow that carries it is available.
  useEffect(() => {
    if (!projectId) {
      setWorkflowRoles(null);
      return;
    }
    let cancelled = false;
    setWorkflowRoles(null);
    void api
      .getActiveWorkflow(projectId)
      .then(({ workflow }) => {
        if (cancelled) return;
        setWorkflowRoles(workflow ? flowRoles(workflow) : builtinFlowRoles(workflows));
      })
      .catch(() => {
        if (!cancelled) setWorkflowRoles([]);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, workflows]);

  // Default to the first external project and its first workflow role.
  useEffect(() => {
    if (!projectId && externalProjects.length > 0) {
      setProjectId(externalProjects[0].id);
    }
  }, [projectId, externalProjects]);
  useEffect(() => {
    if (projectId && !role && roles.length > 0) {
      setRole(roles[0]);
    }
  }, [projectId, role, roles]);
  // When the project or workflow changes and the selected role is no
  // longer in the list, reset the selection to the first workflow
  // role (ticket 8594dd73).
  useEffect(() => {
    if (projectId && role && workflowRoles && workflowRoles.length > 0 && !workflowRoles.includes(role)) {
      setRole(workflowRoles[0]);
    }
  }, [projectId, role, workflowRoles]);
  useEffect(() => {
    if (projectId && role) void loadPackage(projectId, role);
    else setPkg(null);
  }, [projectId, role, loadPackage]);

  function handleProjectChange(id: string) {
    setProjectId(id);
    setRole('');
    setPkg(null);
  }

  async function handleRegenerate() {
    if (!projectId || !role) return;
    await loadPackage(projectId, role);
    setNotice('Document regenerated from the live workflow and role definitions.');
  }

  // Fallback copy for browsers where the Clipboard API is
  // unavailable — the deployed site is plain http, not a secure
  // context, so navigator.clipboard is undefined there. Selects a
  // temporary textarea and copies with execCommand; throws when the
  // copy does not take.
  function copyTextFallback(text: string) {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    try {
      if (!document.execCommand('copy')) throw new Error('execCommand copy failed');
    } finally {
      document.body.removeChild(area);
    }
  }

  // Copy the whole project prompt bundle markdown to the clipboard
  // (ticket 3b436bdd): Clipboard API first, textarea fallback when
  // it is unavailable or fails, manual-copy notice when both fail.
  async function handleCopyBundle() {
    if (!pkg) return;
    const text = pkg.prompt_bundle.markdown;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        copyTextFallback(text);
      }
    } catch {
      try {
        copyTextFallback(text);
      } catch {
        setNotice('Copy failed — select the bundle text and copy it manually.');
        return;
      }
    }
    setCopied(true);
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => setCopied(false), 2000);
  }

  // Rotate this role agent's API key (ticket 3c34953d): the old key
  // stops working immediately, so the first click only arms the
  // confirmation and the second performs the rotation. The fresh key
  // is shown once, below, with its own copy button; navigating away
  // loses it.
  async function handleRotateKey() {
    if (!projectId || !role || rotating) return;
    if (!confirmRotate) {
      setConfirmRotate(true);
      return;
    }
    setConfirmRotate(false);
    setRotating(true);
    setError('');
    setNotice('');
    try {
      const rotated = await api.rotateOnboardingKey(projectId, role);
      setRotatedKey(rotated.key ?? null);
      setKeyCopied(false);
      setNotice('Key rotated — the old key no longer works. Copy the new key now; it is shown only once.');
      // Point the masked display at the fresh key without
      // reloading the package: a reload would clear the one-time
      // display above (loadPackage clears it by design).
      setPkg((prev) =>
        prev
          ? {
              ...prev,
              key: {
                id: rotated.id,
                user_id: rotated.user_id,
                name: rotated.name,
                key_prefix: rotated.key_prefix,
                masked: `${rotated.key_prefix}…`,
                created_at: rotated.created_at,
                last_used_at: rotated.last_used_at,
                revoked_at: rotated.revoked_at,
              },
            }
          : prev
      );
    } catch (err) {
      setRotatedKey(null);
      setError(err instanceof Error ? err.message : 'Failed to rotate the API key.');
    } finally {
      setRotating(false);
    }
  }

  // Copy the freshly rotated key (same Clipboard API first,
  // textarea fallback pattern as the bundle copy above).
  async function handleCopyKey() {
    if (!rotatedKey) return;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(rotatedKey);
      } else {
        copyTextFallback(rotatedKey);
      }
    } catch {
      try {
        copyTextFallback(rotatedKey);
      } catch {
        setNotice('Copy failed — select the key text and copy it manually.');
        return;
      }
    }
    setKeyCopied(true);
    if (keyCopyTimer.current !== null) window.clearTimeout(keyCopyTimer.current);
    keyCopyTimer.current = window.setTimeout(() => setKeyCopied(false), 2000);
  }

  return (
    <div className="card">
      <p className="muted">
        The complete package to hand out to an external role agent: its token, a live onboarding
        document, the project prompt bundle (the whole project context — purpose, workflow, roles,
        rules, and how to connect — in one shareable document), and the recommendation to open the
        role&apos;s chat room. The token <b>is</b> included in this handoff at creation time; afterwards
        only the masked key is shown — the full key was shown exactly once and is never stored.
        Rotating the key below issues a fresh one, shown once.
      </p>
      {externalProjects.length === 0 ? (
        <p className="muted">No external projects yet. Create one from the Projects view — its role agents and packages are created with it.</p>
      ) : (
        <>
          <div className="form-row">
            <div>
              <label className="field" htmlFor="pkg-project">Project (external)</label>
              <select id="pkg-project" value={projectId} onChange={(e) => handleProjectChange(e.target.value)}>
                {externalProjects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="field" htmlFor="pkg-role">Role agent</label>
              <select id="pkg-role" value={role} onChange={(e) => setRole(e.target.value)} disabled={roles.length === 0}>
                {roles.map((r) => {
                  const agent = projectAgents.find((u) => u.roles.includes(r));
                  return (
                    <option key={r} value={r}>
                      {ROLE_LABELS[r] || r} ({agent ? agent.username : r})
                    </option>
                  );
                })}
              </select>
            </div>
          </div>
          {workflowRoles !== null && roles.length === 0 && projectId && (
            <p className="muted">This project&apos;s workflow assigns no roles.</p>
          )}
          {error && <div className="banner error">{error}</div>}
          {notice && <div className="banner notice">{notice}</div>}
          {loading && <p className="muted">Loading…</p>}
          {pkg && (
            <>
              <div style={{ marginTop: 12, borderTop: '1px solid #e2e8ee', paddingTop: 12 }}>
                <h3 className="section">1 · API key</h3>
                {pkg.key ? (
                  <>
                    <p>
                      <code>{pkg.key.masked}</code>{' '}
                      <button
                        type="button"
                        className="link"
                        onClick={() => void handleRotateKey()}
                        disabled={rotating || loading}
                      >
                        {rotating ? 'Rotating…' : 'Rotate key'}
                      </button>
                    </p>
                    <p className="muted">
                      Last used: {pkg.key.last_used_at ? formatTime(pkg.key.last_used_at) : 'Never'} · Created: {formatTime(pkg.key.created_at)}
                    </p>
                    {confirmRotate && (
                      <p>
                        Rotating invalidates the old key immediately — any running agent using it
                        stops working until its key file is updated.{' '}
                        <button
                          type="button"
                          className="link"
                          onClick={() => void handleRotateKey()}
                          disabled={rotating || loading}
                        >
                          Confirm rotate
                        </button>{' '}
                        <button type="button" className="link" onClick={() => setConfirmRotate(false)}>
                          Cancel
                        </button>
                      </p>
                    )}
                    {rotatedKey && (
                      <>
                        <p>
                          <code>{rotatedKey}</code>{' '}
                          <button type="button" className="link" onClick={() => void handleCopyKey()}>
                            {keyCopied ? 'Copied' : 'Copy key'}
                          </button>
                        </p>
                        <p className="muted">
                          This is the only showing of the new key — store it in the agent&apos;s key
                          file now. Navigating away loses it; rotating again is the only way to
                          see a key.
                        </p>
                      </>
                    )}
                    <p className="muted">
                      The full key was shown once when the agent was created. It is the only copy in
                      the handoff — store it in the agent&apos;s key file, never in chat logs. To get
                      a key on demand, rotate it here: the old key stops working and the fresh key
                      is shown once, above.
                    </p>
                  </>
                ) : (
                  <p className="muted">No active key for this agent — create one from API keys.</p>
                )}
              </div>
              <div style={{ marginTop: 12, borderTop: '1px solid #e2e8ee', paddingTop: 12 }}>
                <h3 className="section">2 · Onboarding document (generated live)</h3>
                <p className="muted">
                  Generated {formatTime(pkg.document.generated_at)} from the live workflow and role
                  definitions.{' '}
                  <button type="button" className="link" onClick={() => void handleRegenerate()} disabled={loading}>
                    Regenerate from live definitions
                  </button>
                </p>
                <div
                  className="document-markdown"
                  dangerouslySetInnerHTML={{ __html: renderMarkdownToHtml(pkg.document.markdown) }}
                />
              </div>
              <div style={{ marginTop: 12, borderTop: '1px solid #e2e8ee', paddingTop: 12 }}>
                <h3 className="section">3 · Project prompt bundle (shareable)</h3>
                <p className="muted">
                  Generated {formatTime(pkg.prompt_bundle.generated_at)} from the live project, workflow
                  and role definitions. One document with the whole project context — hand this to the
                  external user as-is; it carries no token (the key travels with the creation handoff).{' '}
                  <button type="button" className="link" onClick={() => void handleCopyBundle()} disabled={loading}>
                    {copied ? 'Copied' : 'Copy bundle'}
                  </button>
                </p>
                <div
                  className="document-markdown"
                  dangerouslySetInnerHTML={{ __html: renderMarkdownToHtml(pkg.prompt_bundle.markdown) }}
                />
              </div>
              <div style={{ marginTop: 12, borderTop: '1px solid #e2e8ee', paddingTop: 12 }}>
                <h3 className="section">4 · Open the chat room</h3>
                <p>
                  Open the <b>{pkg.chat_room}</b> chat room for {pkg.project.name} and introduce the agent.
                </p>
                <p className="muted">
                  Follow the work mode in the document: 5-minute ticket checks, one ticket at a time,
                  clarify instead of guessing. First check runs 5 minutes after onboarding; the agent
                  reports only new tickets.
                </p>
              </div>
            </>
          )}
        </>
      )}
    </div>
  );
}
