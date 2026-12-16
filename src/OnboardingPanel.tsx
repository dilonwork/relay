import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api';
import type { OnboardingPackage, Project, User, Workflow } from './api';
import { ROLE_LABELS, formatTime, includedWorkflows } from './helpers';
import { renderMarkdownToHtml } from './documentRender';
import { viewToHash } from './viewHash';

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
// external project (ticket 0f26169c) — the live onboarding document,
// the project prompt bundle (ticket 883eee58 — the whole project
// context in one shareable document), and the chat-room
// recommendation. The document and the bundle are generated on
// demand from the live workflow and role definitions: Regenerate
// re-reads them, so a workflow edit is reflected immediately. API
// key handling lives on the role agent's dedicated key page (ticket
// db778d3b) — this view shows no key material at all, only a link to
// that page. The document and the bundle never contain a token.
export default function OnboardingPanel({ users, projects }: OnboardingPanelProps) {
  const externalProjects = projects.filter((p) => p.type === 'external');
  const [projectId, setProjectId] = useState('');
  const [workflowId, setWorkflowId] = useState('');
  const [role, setRole] = useState('');
  const [pkg, setPkg] = useState<OnboardingPackage | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<number | null>(null);

  // Clear the "Copied" feedback timer when the panel unmounts.
  useEffect(() => () => {
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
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

  const loadPackage = useCallback(async (pid: string, r: string, wid?: string) => {
    if (!pid || !r) {
      setPkg(null);
      return;
    }
    setLoading(true);
    setError('');
    setNotice('');
    setCopied(false);
    try {
      setPkg(await api.getOnboardingPackage(pid, r, wid || undefined));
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

  // The workflows the selected Project includes (ticket 0dec4b81,
  // S3): owned plus chosen. More than one means the package is
  // addressed per workflow — a selector appears and the roles come
  // from the selected workflow.
  const included = includedWorkflows(projectId, projects, workflows);
  const multiWorkflow = included.length > 1;

  // Default the workflow selection to the Project's chosen workflow
  // (else the first included one) whenever the Project changes.
  useEffect(() => {
    if (!projectId) {
      setWorkflowId('');
      return;
    }
    const project = projects.find((p) => p.id === projectId);
    const preferred = included.find((w) => w.id === project?.workflow_id) || included[0];
    setWorkflowId(preferred && preferred.id ? preferred.id : '');
    // included is derived from workflows/projects; re-run when they load.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, workflows]);

  // Derive the selected workflow's roles; a project that includes no
  // workflow falls back to the built-in flow roles (same as the
  // server). Re-runs when the workflows list loads, so the fallback
  // is re-derived once the Global workflow that carries it is
  // available.
  useEffect(() => {
    if (!projectId) {
      setWorkflowRoles(null);
      return;
    }
    const selected = included.find((w) => w.id === workflowId);
    if (selected) {
      setWorkflowRoles(flowRoles(selected));
      return;
    }
    if (included.length > 0) {
      setWorkflowRoles(null);
      return;
    }
    setWorkflowRoles(builtinFlowRoles(workflows));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, workflowId, workflows]);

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
    if (projectId && role) void loadPackage(projectId, role, workflowId);
    else setPkg(null);
  }, [projectId, role, workflowId, loadPackage]);

  function handleProjectChange(id: string) {
    setProjectId(id);
    setWorkflowId('');
    setRole('');
    setPkg(null);
  }

  function handleWorkflowChange(id: string) {
    setWorkflowId(id);
    setRole('');
    setPkg(null);
  }

  async function handleRegenerate() {
    if (!projectId || !role) return;
    await loadPackage(projectId, role, workflowId);
    setNotice('Document regenerated from the pinned workflow version.');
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

  // Open this role agent's dedicated API key page (ticket db778d3b):
  // key handling lives only there, not in this view. The hash is the
  // navigation — App's hashchange listener picks it up and renders
  // the key page, so refresh and a pasted link land on it too. The
  // currently selected workflow rides in the hash (ticket 876916d0)
  // so the page addresses that workflow's exact slot agent — a role
  // shared by several included workflows has a different agent per
  // workflow. With no workflow selected (the built-in flow) the
  // legacy two-segment hash is used and the key page decides.
  function handleOpenKeyPage() {
    if (!projectId || !role) return;
    window.location.hash = viewToHash(
      'admin-onboarding-keys',
      workflowId ? `${projectId}/${workflowId}/${role}` : `${projectId}/${role}`
    );
  }

  return (
    <div className="card">
      <p className="muted">
        The complete package to hand out to an external role agent: a live onboarding
        document, the project prompt bundle (the whole project context — purpose, workflow, roles,
        rules, how agents communicate, and how to connect — in one shareable document), and the recommendation to open the
        role&apos;s chat room. The document and the bundle carry no key material at all —
        API key handling lives on the agent&apos;s dedicated key page (ticket db778d3b),
        linked below.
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
            {multiWorkflow && (
              <div>
                <label className="field" htmlFor="pkg-workflow">Workflow</label>
                <select id="pkg-workflow" value={workflowId} onChange={(e) => handleWorkflowChange(e.target.value)}>
                  {included.map((w) => (
                    <option key={w.id || w.name} value={w.id || ''}>
                      {w.name}
                    </option>
                  ))}
                </select>
              </div>
            )}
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
              <div style={{ marginTop: 12, borderTop: '1px solid var(--border)', paddingTop: 12 }}>
                <h3 className="section">1 · API keys</h3>
                <p>
                  API key handling for this agent lives on its own page — current key,
                  rotate, and issuance history.{' '}
                  <button type="button" className="link" onClick={handleOpenKeyPage} disabled={loading}>
                    Manage API keys →
                  </button>
                </p>
              </div>
              <div style={{ marginTop: 12, borderTop: '1px solid var(--border)', paddingTop: 12 }}>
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
              <div style={{ marginTop: 12, borderTop: '1px solid var(--border)', paddingTop: 12 }}>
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
              <div style={{ marginTop: 12, borderTop: '1px solid var(--border)', paddingTop: 12 }}>
                <h3 className="section">4 · Open the chat room</h3>
                <p>
                  Open the <b>{pkg.chat_room}</b> chat room for {pkg.project.name} and introduce the agent.
                </p>
                <p className="muted">
                  Follow the work mode in the document: the PM checks the queues hourly and notifies
                  the role chat when a ticket needs that role, one ticket at a time, clarify instead
                  of guessing. The agent reports only new tickets.
                </p>
              </div>
            </>
          )}
        </>
      )}
    </div>
  );
}
