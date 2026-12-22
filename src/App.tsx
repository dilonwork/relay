import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, WAITING_LABELS, api, getToken, onUnauthorized, setToken, waitingBadgeText, waitingDurationText } from './api';
import type { LegalTransition, Project, PublicUser, QueueEntry, RoleAgent, Ticket, TicketWithHistory, Transition, User, WaitingOn, Workflow, WorkspaceSummary } from './api';
import { ROLE_LABELS, composeTicketDescription, countProjectAttention, countTicketsByProject, isClarificationState, isTerminalFor, isTerminalTicket, roleForState, stateLabelFor, statusBadgeClass, statusLabel, targetsForUser, validateNewTicket } from './helpers';
import NewTicketForm, { type CreatedTicketSummary } from './NewTicketForm';
import { ADMIN_TABS, adminTabForView, adminViewForTab, isAdminView } from './adminNav';
import type { AdminTab } from './adminNav';
import { gateView, hashToView, viewToHash } from './viewHash';
import type { MainView } from './viewHash';
import AdminPanel from './AdminPanel';
import AgentKeyPage from './AgentKeyPage';
import Dashboard from './Dashboard';
import DocumentsPanel from './DocumentsPanel';
import ProjectsPanel from './ProjectsPanel';
import TicketDetail from './TicketDetail';
import TicketGantt from './TicketGantt';
import TicketList from './TicketList';
import TitleBar from './TitleBar';
import type { TitleBarSegment } from './TitleBar';

// Top-level views: one module on screen at a time. 'detail' is the
// ticket detail opened from a Tickets sub-page; it is not a nav item —
// the Tickets nav group stays active while a detail is open, and going
// back returns to the sub-page it came from (ticketsReturnView).
// 'dashboard' is the default landing page (project overview).
// Tickets has two sub-pages, reached from the sidebar group:
// 'tickets-list' (All tickets) and 'tickets-gantt' (Gantt).
// Documents is the filing cabinet for the platform's documents
// (design doc ch. 17): one top-level view, '#/documents'.
// Admin likewise has four sub-pages, reached from the sidebar Admin
// group: 'admin-overview', 'admin-users', 'admin-workflows' and
// 'admin-keys' (see src/adminNav.ts); the Admin page itself has no
// tab switcher — the sidebar is the only way to switch sub-pages.
// One role agent's dedicated API key page (ticket db778d3b) is a
// further Admin view, 'admin-onboarding-keys', reached from the
// Onboarding sub-page — it is not a sidebar tab, so it is not in
// ADMIN_TABS; the project id, workflow id and role ride in
// selectedId, packed as '<projectId>/<workflowId>/<role>' — or the
// legacy '<projectId>/<role>' (see src/viewHash.ts).
//
// Every view has a URL hash (see src/viewHash.ts): navigating writes
// the hash, so refresh and a pasted link land on the same sub-page,
// and Back/Forward step through views. The hash is not a permission —
// a non-admin opening an Admin hash is gated back to Dashboard.
// (The MainView union lives in viewHash.ts with the mapping.)

// One role agent's dedicated API key page (ticket db778d3b): the
// project id, workflow id and role ride in selectedId, packed as
// '<projectId>/<workflowId>/<role>' (ticket 876916d0 — the exact
// slot, since a shared role has one slot agent per workflow), or
// the legacy '<projectId>/<role>' with no workflow named (the key
// page then resolves a unique carrier, or asks). Null unless the
// view is the key page and the hash carries a well-formed target —
// the render falls back to the Admin panel (onboarding tab)
// otherwise.
function keyPageTarget(
  view: MainView,
  selectedId: string | null
): { projectId: string; workflowId: string | null; role: string } | null {
  if (view !== 'admin-onboarding-keys' || !selectedId) return null;
  const parts = selectedId.split('/');
  if ((parts.length !== 2 && parts.length !== 3) || parts.some((part) => !part)) return null;
  if (parts.length === 2) return { projectId: parts[0], workflowId: null, role: parts[1] };
  return { projectId: parts[0], workflowId: parts[1], role: parts[2] };
}

export default function App() {
  const [authState, setAuthState] = useState<'loading' | 'login' | 'setup' | 'app'>('loading');
  const [user, setUser] = useState<User | null>(null);
  const [authError, setAuthError] = useState('');

  // The first view comes from the URL hash (deep link / refresh); an
  // empty or unknown hash starts on Dashboard. The hash is not gated
  // here — the user is not known yet — the gate below runs once auth
  // resolves.
  const [mainView, setMainView] = useState<MainView>(() => hashToView(window.location.hash)?.view ?? 'dashboard');
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  // Mobile drawer: at ≤720px the sidebar is hidden off-canvas and opens
  // as an overlay drawer via the hamburger button. Desktop behaviour
  // (including the collapse toggle) is unchanged.
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [ticketsGroupOpen, setTicketsGroupOpen] = useState(true);
  // The Admin nav group, mirroring the Tickets group: it opens when
  // an Admin sub-page is entered and stays open until closed.
  const [adminGroupOpen, setAdminGroupOpen] = useState(true);
  // Which Tickets sub-page a ticket detail was opened from, so going
  // back returns there instead of always to the list.
  const [ticketsReturnView, setTicketsReturnView] = useState<'tickets-list' | 'tickets-gantt'>('tickets-list');
  // Documents (design doc ch. 17) refresh: the panel owns its data,
  // so the header Refresh button bumps this key and the panel reloads.
  const [documentsRefreshKey, setDocumentsRefreshKey] = useState(0);
  const [tab, setTab] = useState('all');
  const [ganttTickets, setGanttTickets] = useState<Ticket[]>([]);
  const [histories, setHistories] = useState<Record<string, Transition[]>>({});
  const [ganttLoading, setGanttLoading] = useState(false);
  const [tickets, setTickets] = useState<QueueEntry[]>([]);
  // The role-filtered claimable queue (/api/queue): the Claimable tab
  // shows these rows, and its tab count is their length.
  const [queueTickets, setQueueTickets] = useState<QueueEntry[]>([]);
  const [dashboardTickets, setDashboardTickets] = useState<Ticket[]>([]);
  const [dashboardLoading, setDashboardLoading] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(() => hashToView(window.location.hash)?.selectedId ?? null);
  const [detail, setDetail] = useState<TicketWithHistory | null>(null);
  // The transition table of the open ticket's own workflow (ch. 15).
  // Cached per workflow id ('__builtin__' for the built-in flow) so
  // opening another ticket on the same workflow needs no request.
  const [detailMeta, setDetailMeta] = useState<LegalTransition[]>([]);
  const [detailMetaLoading, setDetailMetaLoading] = useState(false);
  const metaCacheRef = useRef<Record<string, LegalTransition[]>>({});
  // Public directory for the ticket detail page (ticket 978e4721):
  // resolves actor ids to display names. Loaded once per session,
  // when the first ticket is opened; an empty list means "not loaded
  // yet", and the detail falls back to short ids until it arrives.
  const [detailUsers, setDetailUsers] = useState<PublicUser[]>([]);
  const detailUsersLoadedRef = useRef(false);
  // Hash sync (below) writes with replaceState on its first run, so the
  // initial load does not add a history entry; later view changes use
  // pushState, so Back/Forward step through views.
  const hashSyncStartedRef = useRef(false);
  // All workflows, for the New ticket picker and for workflow-aware
  // labels (status names, terminal checks) across the ticket views.
  const [workflows, setWorkflows] = useState<Workflow[]>([]);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  // Waiting-condition control (ticket 8e8d615a) on the detail page.
  const [waitingChoice, setWaitingChoice] = useState<WaitingOn>('dylan');
  const [waitingReasonInput, setWaitingReasonInput] = useState('');

  // Projects (Project view): the formal list tickets belong to.
  // 'all' shows every project; 'none' shows uncategorized tickets only;
  // a project id shows that one project (single-project view).
  // Theme preference state: 'light' or 'dark', stored in localStorage and applied to document.documentElement.
  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    try {
      const saved = localStorage.getItem('relay_theme');
      if (saved === 'light' || saved === 'dark') return saved;
      if (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) {
        return 'dark';
      }
    } catch {}
    return 'light';
  });

  useEffect(() => {
    try {
      localStorage.setItem('relay_theme', theme);
    } catch {}
    if (theme === 'dark') {
      document.documentElement.setAttribute('data-theme', 'dark');
    } else {
      document.documentElement.removeAttribute('data-theme');
    }
  }, [theme]);

  const toggleTheme = () => {
    setTheme(prev => (prev === 'light' ? 'dark' : 'light'));
  };

  const [projects, setProjects] = useState<Project[]>([]);
  const [projectFilter, setProjectFilter] = useState('all');
  // Workspaces (ticket 119cbdf3, S4): the caller's own Workspaces
  // across all Projects — the TicketList filter options and the
  // New ticket Workspace selector. 'all' is the default filter
  // experience; membership changes reload the list.
  const [myWorkspaces, setMyWorkspaces] = useState<WorkspaceSummary[]>([]);
  const [workspaceFilter, setWorkspaceFilter] = useState('all');
  const [newWorkspaceId, setNewWorkspaceId] = useState('');
  // Admin Overview redesign (ticket 1b17c264): the status a status row
  // opened the Tickets list with. The list has no tab for every status
  // (only 7 of the 14 states have tab keys), so the row opens the
  // 'all' tab with this client-side filter instead of the tab.
  const [statusFilter, setStatusFilter] = useState<string | null>(null);
  const [newProjectName, setNewProjectName] = useState('');
  const [newProjectDescription, setNewProjectDescription] = useState('');
  const [newProjectType, setNewProjectType] = useState('internal');
  const [newProjectWorkflowId, setNewProjectWorkflowId] = useState('');
  // Whether the create form is open (behind the title bar's
  // "+ New project" action, ticket a4fdfbd1); App owns it because the
  // button lives in the title bar, not in the panel.
  const [creatingProject, setCreatingProject] = useState(false);
  // Admin - Workflows (ticket b56b1145): the title bar owns
  // "+ New workflow"; each click increments the request counter the
  // panel watches, and the panel reports the editor open state back so
  // the button hides while the editor is open.
  const [workflowsCreateRequest, setWorkflowsCreateRequest] = useState(0);
  const [workflowsFormOpen, setWorkflowsFormOpen] = useState(false);
  // Documents redesign (ticket b2d67623): "+ New document" lives in
  // the title bar; the counter opens the panel's create form.
  const [documentsCreateRequest, setDocumentsCreateRequest] = useState(0);
  const [documentsCreateFormOpen, setDocumentsCreateFormOpen] = useState(false);
  // Admin - Users redesign (ticket ea0c9a68): "+ New human / + New
  // agent" lives in the title bar; the counter opens the panel's
  // create form, and the label follows the Users tab the panel
  // reports. Same counter pattern as Workflows and Documents.
  const [usersCreateRequest, setUsersCreateRequest] = useState(0);
  const [usersCreateFormOpen, setUsersCreateFormOpen] = useState(false);
  const [usersTab, setUsersTab] = useState<'humans' | 'agents'>('humans');
  // Every ticket, unfiltered, for the Projects page attention signals
  // (same load as the Dashboard; see loadProjectTickets).
  const [projectTickets, setProjectTickets] = useState<Ticket[]>([]);
  // Role agents created with the last external project, with each
  // API key shown exactly once (cleared when the admin closes the
  // box or creates another project).
  const [createdAgents, setCreatedAgents] = useState<RoleAgent[] | null>(null);
  // Heading for the one-time keys box: null means the creation
  // heading; a type flip to external sets its own heading, since the
  // project was switched, not created (ticket e21dda61).
  const [createdAgentsHeading, setCreatedAgentsHeading] = useState<string | null>(null);
  const [assignProjectId, setAssignProjectId] = useState('');

  const [loginUsername, setLoginUsername] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  const [setupUsername, setSetupUsername] = useState('');
  const [setupPassword, setSetupPassword] = useState('');
  const [setupDisplayName, setSetupDisplayName] = useState('');

  const [newTitle, setNewTitle] = useState('');
  const [newGoal, setNewGoal] = useState('');
  const [newScope, setNewScope] = useState('');
  const [newDone, setNewDone] = useState('');
  const [newTitleError, setNewTitleError] = useState<string | undefined>(undefined);
  const [newGoalError, setNewGoalError] = useState<string | undefined>(undefined);
  const [createdTicket, setCreatedTicket] = useState<CreatedTicketSummary | null>(null);
  const [newSource, setNewSource] = useState('project');
  const [newProjectId, setNewProjectId] = useState('');
  const [newWorkflowId, setNewWorkflowId] = useState('');
  const [targetStatus, setTargetStatus] = useState('');
  const [reason, setReason] = useState('');
  const [handoff, setHandoff] = useState('');
  const [artifactsText, setArtifactsText] = useState('');

  // The open ticket's workflow (null = built-in flow), and a lookup of
  // every workflow by id for the ticket views.
  const workflowById = new Map<string, Workflow>(
    workflows.filter((w) => w.id).map((w) => [w.id as string, w])
  );
  const detailWorkflow =
    detail && detail.workflow_id ? workflowById.get(detail.workflow_id) || null : null;

  // First-run bootstrap: setup screen if no users exist yet, else restore
  // the session from the stored token, else the login screen.
  useEffect(() => {
    onUnauthorized(() => {
      setUser(null);
      setMainView('dashboard');
      setAuthState('login');
    });
    (async () => {
      try {
        const status = await api.authStatus();
        if (status.setup_required) {
          setAuthState('setup');
          return;
        }
        if (getToken()) {
          const me = await api.me();
          setUser(me);
          setAuthState('app');
        } else {
          setAuthState('login');
        }
      } catch {
        setAuthState('login');
      }
    })();
  }, []);

  const loadProjects = useCallback(async () => {
    try {
      setProjects(await api.listProjects());
    } catch (err) {
      if ((err as { status?: number }).status === 401) return; // handled by onUnauthorized
      setError(err instanceof Error ? err.message : 'Failed to load projects.');
    }
  }, []);

  const loadMyWorkspaces = useCallback(async () => {
    try {
      const result = await api.listMyWorkspaces();
      setMyWorkspaces(result.workspaces);
    } catch (err) {
      if ((err as { status?: number }).status === 401) return; // handled by onUnauthorized
      // The Workspace list only feeds filters/selectors; a failure
      // leaves the default experience rather than blocking the app.
      setMyWorkspaces([]);
    }
  }, []);

  const loadWorkflows = useCallback(async () => {
    try {
      setWorkflows(await api.listWorkflows());
    } catch (err) {
      if ((err as { status?: number }).status === 401) return; // handled by onUnauthorized
      setError(err instanceof Error ? err.message : 'Failed to load workflows.');
    }
  }, []);

  const loadTickets = useCallback(async () => {
    // The list derives its tabs and counts client-side (ticket 7da410a5),
    // so it loads the whole project once — all tickets for the counts
    // and the status tabs, plus the role-filtered queue for the
    // Claimable tab — and tab switches need no round trip. The project
    // filter applies to both, so one project view is consistent across
    // the page.
    const projectId = projectFilter === 'all' ? undefined : projectFilter;
    try {
      const [rows, queue] = await Promise.all([
        api.listTickets(undefined, projectId),
        api.getQueue(projectId),
      ]);
      setTickets(rows);
      setQueueTickets(queue);
      // Public directory for assignee names on the list (ticket
      // 7da410a5): loaded once, fire-and-forget — the list falls back
      // to short ids until it arrives, and a failure here never blocks
      // the tickets.
      if (!detailUsersLoadedRef.current) {
        detailUsersLoadedRef.current = true;
        api.listUsers().then(setDetailUsers).catch(() => {});
      }
    } catch (err) {
      if ((err as { status?: number }).status === 401) return; // handled by onUnauthorized
      setError(err instanceof Error ? err.message : 'Failed to load tickets.');
    }
  }, [projectFilter]);

  const loadDetail = useCallback(async (id: string) => {
    try {
      const data = await api.getTicket(id);
      setDetail(data);
      setTargetStatus('');
      setReason('');
      setHandoff('');
      setArtifactsText('');
      setAssignProjectId(data.project_id || '');
      // Public directory for name resolution on the detail page
      // (ticket 978e4721): loaded once, fire-and-forget — the detail
      // falls back to short ids until it arrives, and a failure here
      // never blocks the ticket itself.
      if (!detailUsersLoadedRef.current) {
        detailUsersLoadedRef.current = true;
        api.listUsers().then(setDetailUsers).catch(() => {});
      }
      // The transition table follows the ticket's own workflow (ch. 15)
      // and the version snapshot it was created under (ch. 47): the
      // built-in table for a ticket with no workflow, that version's
      // table otherwise — publishing a new version never changes the
      // transitions an in-flight ticket's detail page offers.
      const key = `${data.workflow_id || '__builtin__'}:${data.workflow_version_id || ''}`;
      const cached = metaCacheRef.current[key];
      if (cached) {
        setDetailMeta(cached);
      } else {
        setDetailMetaLoading(true);
        try {
          const m = await api.metaTransitions(data.workflow_id, data.workflow_version_id);
          metaCacheRef.current[key] = m;
          setDetailMeta(m);
        } catch {
          setDetailMeta([]);
        } finally {
          setDetailMetaLoading(false);
        }
      }
    } catch (err) {
      if ((err as { status?: number }).status === 401) return;
      setError(err instanceof Error ? err.message : 'Failed to load ticket.');
    }
  }, []);

  // Gantt data: all tickets under the current project filter (the status
  // tabs do not apply — the Gantt shows every status), plus each
  // ticket's transition history, from which the bar segments are
  // derived.
  const loadGantt = useCallback(async () => {
    const projectId = projectFilter === 'all' ? undefined : projectFilter;
    setGanttLoading(true);
    try {
      const rows = await api.listTickets(undefined, projectId);
      setGanttTickets(rows);
      const settled = await Promise.allSettled(rows.map((t) => api.getTicket(t.id)));
      const next: Record<string, Transition[]> = {};
      settled.forEach((r, i) => {
        if (r.status === 'fulfilled') next[rows[i].id] = r.value.transitions;
      });
      setHistories(next);
    } catch (err) {
      if ((err as { status?: number }).status === 401) return; // handled by onUnauthorized
      setError(err instanceof Error ? err.message : 'Failed to load Gantt data.');
    } finally {
      setGanttLoading(false);
    }
  }, [projectFilter]);

  // Dashboard data: every ticket, unfiltered, so the project overview
  // counts (in progress / waiting / done) are computed from the same
  // source as the ticket lists.
  const loadDashboard = useCallback(async () => {
    setDashboardLoading(true);
    try {
      setDashboardTickets(await api.listTickets());
    } catch (err) {
      if ((err as { status?: number }).status === 401) return; // handled by onUnauthorized
      setError(err instanceof Error ? err.message : 'Failed to load dashboard data.');
    } finally {
      setDashboardLoading(false);
    }
  }, []);

  useEffect(() => {
    if (authState !== 'app' || mainView !== 'tickets-gantt') return;
    loadGantt();
  }, [mainView, authState, loadGantt]);

  // Entering a Tickets sub-page (or its detail) opens the sidebar
  // Tickets group, so the sub-page nav is visible; closing it
  // afterwards is the user's choice and sticks until the next
  // navigation into Tickets.
  useEffect(() => {
    if (mainView === 'tickets-list' || mainView === 'tickets-gantt' || mainView === 'detail') {
      setTicketsGroupOpen(true);
    }
  }, [mainView]);

  // Same for the Admin group: entering any Admin sub-page opens it,
  // so the sub-page nav is visible. The key page (ticket db778d3b)
  // is an Admin view without a sidebar tab, so it is listed here
  // explicitly rather than through isAdminView.
  useEffect(() => {
    if (isAdminView(mainView) || mainView === 'admin-onboarding-keys') {
      setAdminGroupOpen(true);
    }
  }, [mainView]);

  // URL-hash routing (design doc ch. 15): the view and the hash stay
  // in sync, so refresh and a pasted link land on the same sub-page.
  // View changes write the hash with pushState (Back/Forward step
  // through views); the first write uses replaceState so the initial
  // load adds no history entry. pushState/replaceState do not fire
  // hashchange, so this cannot loop with the listener below.
  useEffect(() => {
    const target = viewToHash(mainView, selectedId);
    if (window.location.hash === target) {
      hashSyncStartedRef.current = true;
      return;
    }
    if (!hashSyncStartedRef.current) {
      hashSyncStartedRef.current = true;
      window.history.replaceState(null, '', target);
    } else {
      window.history.pushState(null, '', target);
    }
  }, [mainView, selectedId]);

  // Back/Forward and manual hash edits: the hash is the source of
  // truth for the view. The gate below re-checks permissions once
  // the view lands, so a disallowed hash is redirected, not rendered.
  useEffect(() => {
    const onHashChange = () => {
      const parsed = hashToView(window.location.hash);
      setSelectedId(parsed?.selectedId ?? null);
      setMainView(parsed?.view ?? 'dashboard');
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  // The hash is not a permission: once the signed-in user is known,
  // a view the user may not open is gated to a safe page. The URL is
  // replaced in place (not pushed), so Back does not loop on the
  // disallowed hash. The render already falls through to the ticket
  // list for an un-gated Admin view — this keeps the URL honest too.
  useEffect(() => {
    if (authState !== 'app' || !user) return;
    const gated = gateView(
      mainView,
      selectedId,
      user.roles.includes('admin'),
      user.roles.includes('pm') || user.roles.includes('admin')
    );
    if (gated.view !== mainView || gated.selectedId !== selectedId) {
      setSelectedId(gated.selectedId);
      setMainView(gated.view);
      window.history.replaceState(null, '', viewToHash(gated.view, gated.selectedId));
    }
  }, [authState, user, mainView, selectedId]);

  // Closing the mobile drawer whenever the view changes (a nav item,
  // a project row or a ticket was tapped), so the content underneath
  // is visible again. Also runs on mount, where it is a no-op.
  useEffect(() => {
    setMobileNavOpen(false);
  }, [mainView]);

  // Projects data: every ticket, unfiltered, so the per-project
  // waiting/stalled signals are computed from the same source as the
  // ticket lists (ticket a4fdfbd1). Same load as the Dashboard; a
  // failure leaves the signals at zero rather than blocking the page
  // (the ticket lists themselves are the authority).
  const loadProjectTickets = useCallback(async () => {
    try {
      setProjectTickets(await api.listTickets());
    } catch {
      setProjectTickets([]);
    }
  }, []);

  useEffect(() => {
    if (authState !== 'app' || mainView !== 'dashboard') return;
    loadDashboard();
  }, [mainView, authState, loadDashboard]);

  useEffect(() => {
    if (authState !== 'app' || mainView !== 'projects') return;
    loadProjectTickets();
  }, [mainView, authState, loadProjectTickets]);

  useEffect(() => {
    if (authState !== 'app') return;
    // Pre-fill the built-in table in the meta cache, so the first
    // built-in ticket detail opens without an extra request.
    api.metaTransitions().then((m) => {
      metaCacheRef.current['__builtin__'] = m;
    }).catch(() => undefined);
  }, [authState]);

  useEffect(() => {
    if (authState !== 'app') return;
    loadProjects();
    loadMyWorkspaces();
  }, [authState, loadProjects, loadMyWorkspaces]);

  // Workflows reload on login and on every view change, so the New
  // ticket picker always offers workflows created in Admin → Workflows
  // just before, and labels stay current.
  useEffect(() => {
    if (authState !== 'app') return;
    loadWorkflows();
  }, [authState, mainView, loadWorkflows]);

  // Entering the Tickets list view loads it (all tickets + queue);
  // tab switches are client-side after that, so they need no reload.
  useEffect(() => {
    if (authState !== 'app' || mainView !== 'tickets-list') return;
    loadTickets();
  }, [mainView, authState, loadTickets]);

  useEffect(() => {
    if (authState !== 'app') return;
    if (selectedId) loadDetail(selectedId);
    else setDetail(null);
  }, [selectedId, authState, loadDetail]);

  async function handleLogin(e: React.FormEvent) {
    e.preventDefault();
    setAuthError('');
    setBusy(true);
    try {
      const res = await api.login({ username: loginUsername.trim(), password: loginPassword });
      setToken(res.token);
      setUser(res.user);
      setLoginPassword('');
      // A deep link opened while logged out survives login: the view
      // comes from the hash, gated by the roles just signed in. With
      // no hash this is still Dashboard, as before.
      const loginParsed = hashToView(window.location.hash);
      const loginRestored = gateView(
        loginParsed?.view ?? 'dashboard',
        loginParsed?.selectedId ?? null,
        res.user.roles.includes('admin'),
        res.user.roles.includes('pm') || res.user.roles.includes('admin')
      );
      setSelectedId(loginRestored.selectedId);
      setMainView(loginRestored.view);
      setAuthState('app');
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Login failed.');
    } finally {
      setBusy(false);
    }
  }

  async function handleSetup(e: React.FormEvent) {
    e.preventDefault();
    setAuthError('');
    setBusy(true);
    try {
      await api.setup({
        username: setupUsername.trim(),
        password: setupPassword,
        display_name: setupDisplayName.trim(),
      });
      const res = await api.login({ username: setupUsername.trim(), password: setupPassword });
      setToken(res.token);
      setUser(res.user);
      setSetupPassword('');
      // Same deep-link restore as login (see handleLogin).
      const setupParsed = hashToView(window.location.hash);
      const setupRestored = gateView(
        setupParsed?.view ?? 'dashboard',
        setupParsed?.selectedId ?? null,
        res.user.roles.includes('admin'),
        res.user.roles.includes('pm') || res.user.roles.includes('admin')
      );
      setSelectedId(setupRestored.selectedId);
      setMainView(setupRestored.view);
      setAuthState('app');
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Setup failed.');
    } finally {
      setBusy(false);
    }
  }

  async function handleLogout() {
    try {
      await api.logout();
    } catch {
      // Token already dead; logging out locally is enough.
    }
    setToken(null);
    setUser(null);
    setSelectedId(null);
    setMainView('dashboard');
    setAuthState('login');
  }

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault();
    // Inline validation first: title and goal are required, and the
    // form shows which one is missing instead of posting and failing.
    const errors = validateNewTicket(newTitle, newGoal);
    setNewTitleError(errors.title);
    setNewGoalError(errors.goal);
    if (errors.title || errors.goal) return;
    setError('');
    setNotice('');
    setBusy(true);
    try {
      // Workspace (ticket 119cbdf3, S4): an explicit selection
      // wins; otherwise a caller who belongs to exactly one
      // Workspace of the Project files there (a joiner who is not
      // in the default Workspace would otherwise 404); with
      // several, the server default applies as before.
      const projectWorkspaces = myWorkspaces.filter(
        (w) => w.project_id === newProjectId && w.is_member !== false
      );
      const workspaceId = newWorkspaceId
        || (projectWorkspaces.length === 1 ? projectWorkspaces[0].id : null);
      const created = await api.createTicket({
        title: newTitle.trim(),
        description: composeTicketDescription(newGoal, newScope, newDone),
        source: newSource,
        project_id: newProjectId || null,
        workflow_id: newWorkflowId || null,
        workspace_id: workspaceId,
      });
      // The submit lands on a confirmation that says where the ticket
      // is and what happens next; it does not jump to the detail page.
      const workflow = created.workflow_id
        ? workflows.find((w) => w.id === created.workflow_id)
        : undefined;
      setCreatedTicket({
        id: created.id,
        title: created.title,
        workflowName: workflow ? workflow.name : 'Built-in flow (14 states)',
        startLabel: stateLabelFor(workflow ?? null, created.status),
        projectName: created.project_id
          ? projects.find((p) => p.id === created.project_id)?.name ?? 'Uncategorized'
          : 'Uncategorized',
      });
      setNewTitle('');
      setNewGoal('');
      setNewScope('');
      setNewDone('');
      await loadTickets();
      await loadProjects();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create ticket.');
    } finally {
      setBusy(false);
    }
  }

  // From the creation confirmation: open the new ticket's detail page.
  function handleOpenCreated() {
    if (!createdTicket) return;
    setSelectedId(createdTicket.id);
    // The detail was opened from New ticket, so going back returns
    // to the All tickets list.
    setTicketsReturnView('tickets-list');
    setMainView('detail');
    setCreatedTicket(null);
  }

  // From the creation confirmation: start another ticket. The fields
  // are already cleared; source, project and workflow stay as they were.
  function handleCreateAnother() {
    setCreatedTicket(null);
  }

  async function handleCreateProject(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    setNotice('');
    setBusy(true);
    try {
      const created = await api.createProject({
        name: newProjectName,
        description: newProjectDescription,
        type: newProjectType,
        workflow_id: newProjectWorkflowId || null,
      });
      setNewProjectName('');
      setNewProjectDescription('');
      setNewProjectType('internal');
      setNewProjectWorkflowId('');
      // The form closes on success: an external creation shows the
      // keys success panel instead (driven by createdAgents), an
      // internal one just leaves the notice.
      setCreatingProject(false);
      if (created.agents.length > 0) {
        setCreatedAgentsHeading(null);
        setCreatedAgents(created.agents);
        setNotice(`Project created: ${created.project.name} with ${created.agents.length} role agents. Copy their API keys now — each is shown only once.`);
      } else {
        setCreatedAgents(null);
        setCreatedAgentsHeading(null);
        setNotice(`Project created: ${created.project.name}`);
      }
      await loadProjects();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create project.');
    } finally {
      setBusy(false);
    }
  }

  // Change a project's type (ticket e21dda61, admin-only). A flip to
  // external provisions the missing role agents and shows their keys
  // once, reusing the one-time keys box; any other flip just leaves
  // a notice (the agents and keys stay when flipping to internal).
  async function handleChangeProjectType(projectId: string, type: string) {
    setError('');
    setNotice('');
    setBusy(true);
    try {
      const changed = await api.updateProjectType(projectId, type);
      if (changed.agents.length > 0) {
        setCreatedAgentsHeading('Project switched to External — role agent API keys, shown only once');
        setCreatedAgents(changed.agents);
        setNotice(`Project type changed to External: ${changed.agents.length} role agents created. Copy their API keys now — each is shown only once.`);
      } else {
        setCreatedAgents(null);
        setCreatedAgentsHeading(null);
        setNotice(
          changed.project.type === 'external'
            ? `Project type changed to External. No new role agents were needed.`
            : `Project type changed to Internal. The role agents and their keys stay; external onboarding is stopped.`
        );
      }
      await loadProjects();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to change project type.');
    } finally {
      setBusy(false);
    }
  }

  // Change a project's onboarding mode (ticket 20559c3f, admin-only).
  // No agents are created or removed and no key is issued — the mode
  // only selects which onboarding narrative the document builders
  // generate — so this just leaves a notice and reloads the list.
  async function handleChangeProjectOnboardingMode(projectId: string, mode: string) {
    setError('');
    setNotice('');
    setBusy(true);
    try {
      const changed = await api.updateProjectOnboardingMode(projectId, mode);
      setCreatedAgents(null);
      setCreatedAgentsHeading(null);
      setNotice(
        `Project onboarding mode changed to ${changed.project.onboarding_mode === 'one-agent' ? 'One-agent' : 'Platform'}.`
      );
      await loadProjects();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to change project onboarding mode.');
    } finally {
      setBusy(false);
    }
  }

  async function handleAssignProject(e: React.FormEvent) {
    e.preventDefault();
    if (!detail) return;
    setError('');
    setNotice('');
    setBusy(true);
    try {
      const updated = await api.assignTicketProject(detail.id, assignProjectId || null);
      const name = updated.project_id
        ? projects.find((p) => p.id === updated.project_id)?.name || 'a project'
        : 'Uncategorized';
      setNotice(`Ticket moved to ${name}.`);
      await loadDetail(detail.id);
      await loadTickets();
      await loadProjects();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to assign project.');
    } finally {
      setBusy(false);
    }
  }

  async function handleTransition(e: React.FormEvent) {
    e.preventDefault();
    if (!detail || !targetStatus) return;
    setError('');
    setNotice('');
    setBusy(true);
    try {
      const artifacts = artifactsText
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);
      const res = await api.transitionTicket(detail.id, {
        to_status: targetStatus,
        reason,
        handoff,
        artifacts,
      });
      setNotice(`Transition applied: ${stateLabelFor(detailWorkflow, res.transition.from_status || '')} → ${stateLabelFor(detailWorkflow, res.transition.to_status)}`);
      await loadDetail(detail.id);
      await loadTickets();
    } catch (err) {
      // Rejections (wrong role, illegal transition, self-work, missing
      // reason) come back as errors and are shown here verbatim. A
      // pickup blocked by sequencing or files (ticket 09495bf3)
      // carries the structured block: reload the detail so the
      // TicketDetail claim-blocked notice re-renders — the same
      // display the claim path shows — instead of only the message.
      // The reload runs first so its own failure note cannot clobber
      // the rejection message set below it.
      if (err instanceof ApiError && err.blocking) {
        await loadDetail(detail.id).catch(() => {});
      }
      setError(err instanceof Error ? err.message : 'Transition failed.');
    } finally {
      setBusy(false);
    }
  }

  // Claim an unassigned ticket in place (ticket c1ff08e3): the caller
  // becomes the owner without the ticket moving state.
  async function handleClaim() {
    if (!detail) return;
    setError('');
    setNotice('');
    setBusy(true);
    try {
      const res = await api.claimTicket(detail.id);
      setNotice(`Ticket claimed: you are now the owner in ${stateLabelFor(detailWorkflow, res.ticket.status)}.`);
      await loadDetail(detail.id);
      await loadTickets();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Claim failed.');
    } finally {
      setBusy(false);
    }
  }

  // Set or clear the waiting condition (ticket 8e8d615a) without
  // moving the ticket. The server enforces who may; the control is
  // disabled with the reason shown for everyone else.
  async function handleSetWaiting(waitingOn: WaitingOn | null) {
    if (!detail) return;
    setError('');
    setNotice('');
    setBusy(true);
    try {
      const res = await api.setTicketWaiting(
        detail.id,
        waitingOn,
        waitingOn ? waitingReasonInput.trim() : undefined
      );
      setNotice(res.waiting_on
        ? `Waiting condition set: ${waitingBadgeText(res)}.`
        : 'Waiting condition cleared.');
      setWaitingReasonInput('');
      await loadDetail(detail.id);
      await loadTickets();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Waiting update failed.');
    } finally {
      setBusy(false);
    }
  }

  // Top-level view navigation. Opening a ticket switches to its own
  // detail view; going back returns to the Tickets sub-page it came
  // from (list or Gantt).
  function openTicket(id: string) {
    setTicketsReturnView(mainView === 'tickets-gantt' ? 'tickets-gantt' : 'tickets-list');
    setSelectedId(id);
    setMainView('detail');
  }

  function backToTickets() {
    setSelectedId(null);
    setMainView(ticketsReturnView);
  }

  // Refresh the current view (the title bar's Refresh action): the
  // per-view reload, unchanged from the old content header.
  function handleRefresh() {
    if (mainView === 'dashboard') loadDashboard();
    else if (mainView === 'projects') {
      loadProjectTickets();
      loadProjects();
    } else if (mainView === 'tickets-gantt') loadGantt();
    else if (mainView === 'documents') setDocumentsRefreshKey((k) => k + 1);
    else loadTickets();
    if (selectedId) loadDetail(selectedId);
  }

  // Clicking a project in the Projects view filters the ticket list to
  // it and switches to the Tickets list view, so the user sees its tickets.
  function selectProject(id: string) {
    setProjectFilter(id);
    setMainView('tickets-list');
  }

  // Clicking a status row on the Admin Overview opens the Tickets list
  // filtered to that status (ticket 1b17c264). The tab stays 'all':
  // the list has no tab for every status, so the filter — not the tab
  // — is what narrows the rows; the chip shows the active status.
  function openStatusFromOverview(status: string) {
    setStatusFilter(status);
    setTab('all');
    setMainView('tickets-list');
  }

  // Clicking a project on the Dashboard opens that project's view with
  // its Gantt chart (the Tickets > Gantt sub-page).
  function openProjectFromDashboard(id: string) {
    setProjectFilter(id);
    setMainView('tickets-gantt');
  }

  // The sidebar Tickets group header: opening the group goes to All
  // tickets (unless already on a Tickets page); closing it only hides
  // the sub-page nav.
  function handleTicketsGroupClick() {
    if (!ticketsGroupOpen) {
      setTicketsGroupOpen(true);
      if (mainView !== 'tickets-list' && mainView !== 'tickets-gantt' && mainView !== 'detail') {
        setMainView('tickets-list');
      }
    } else {
      setTicketsGroupOpen(false);
    }
  }

  // The sidebar Admin group header, mirroring Tickets: opening the
  // group goes to Overview (unless already on an Admin sub-page);
  // closing it only hides the sub-page nav.
  function handleAdminGroupClick() {
    if (!adminGroupOpen) {
      setAdminGroupOpen(true);
      if (!isAdminView(mainView)) {
        setMainView('admin-overview');
      }
    } else {
      setAdminGroupOpen(false);
    }
  }

  if (authState === 'loading') {
    return (
      <div className="container">
        <p className="muted">Loading Relay…</p>
      </div>
    );
  }

  if (authState === 'setup') {
    return (
      <div className="container">
        <div className="auth-wrap card">
          <h1>Relay</h1>
          <p className="muted">
            No accounts exist yet. Create the first admin account — this
            setup screen closes permanently once any account exists.
          </p>
          {authError && <div className="banner error">{authError}</div>}
          <form onSubmit={handleSetup}>
            <label className="field" htmlFor="setup-username">Username</label>
            <input
              id="setup-username"
              type="text"
              value={setupUsername}
              onChange={(e) => setSetupUsername(e.target.value)}
              placeholder="e.g. dylan"
              autoComplete="username"
            />
            <label className="field" htmlFor="setup-display-name">Display name</label>
            <input
              id="setup-display-name"
              type="text"
              value={setupDisplayName}
              onChange={(e) => setSetupDisplayName(e.target.value)}
              placeholder="e.g. Dylan"
            />
            <label className="field" htmlFor="setup-password">Password (at least 8 characters)</label>
            <input
              id="setup-password"
              type="password"
              value={setupPassword}
              onChange={(e) => setSetupPassword(e.target.value)}
              autoComplete="new-password"
            />
            <button className="primary" type="submit" disabled={busy}>
              Create first admin
            </button>
          </form>
        </div>
      </div>
    );
  }

  if (authState === 'login' || !user) {
    return (
      <div className="container">
        <div className="auth-wrap card">
          <h1>Relay</h1>
          <p className="muted">Log in to work your ticket queues.</p>
          {authError && <div className="banner error">{authError}</div>}
          <form onSubmit={handleLogin}>
            <label className="field" htmlFor="login-username">Username</label>
            <input
              id="login-username"
              type="text"
              value={loginUsername}
              onChange={(e) => setLoginUsername(e.target.value)}
              autoComplete="username"
            />
            <label className="field" htmlFor="login-password">Password</label>
            <input
              id="login-password"
              type="password"
              value={loginPassword}
              onChange={(e) => setLoginPassword(e.target.value)}
              autoComplete="current-password"
            />
            <button className="primary" type="submit" disabled={busy}>
              Log in
            </button>
          </form>
        </div>
      </div>
    );
  }

  // Read-only oversight (ticket 26fed9ef): a ticket in a
  // Workspace the admin session does not belong to (marked
  // is_member false in the Workspace list) renders read-only —
  // no transition targets, claim, waiting control or project
  // assignment is offered, because the server refuses each of
  // them exactly as it did before oversight existed.
  const detailReadOnly = !!detail?.workspace_id
    && myWorkspaces.some((w) => w.id === detail.workspace_id && w.is_member === false);
  const targets = detail && detailMeta.length && !detailReadOnly
    ? targetsForUser(detailMeta, detail.status, user, (s) => isTerminalFor(detailWorkflow, s))
    : [];
  // Claim in place (ticket c1ff08e3): an unassigned ticket in a
  // claimable state can be taken over by the role responsible for
  // that state, without moving it. The role comes from the workflow's
  // transition table (first outgoing transition), the same derivation
  // the server uses for the roles map; the server re-checks
  // everything, including the no-self-review rule.
  const claimRole = detail ? roleForState(detailMeta, detail.status) : null;
  // A blocked ticket (ticket d9f355b4) cannot be claimed yet even
  // though the caller holds the role: the detail shows the blocked
  // reason instead of offering a claim the server would refuse.
  const couldClaim = !!detail
    && !detail.assignee_id
    && claimRole !== null
    && user.roles.includes(claimRole)
    && !isTerminalFor(detailWorkflow, detail.status)
    && !isClarificationState(detailMeta, detail.status);
  const canClaim = couldClaim && !detail.claim_blocked && !detailReadOnly;
  // Who may set/clear waiting_on (ticket 8e8d615a), mirroring the
  // server: the assignee, the role owning the current state, the
  // PM, or the Leader. Terminal tickets never wait.
  const waitingOwnerRole = detail
    ? (detailWorkflow?.roles?.[detail.status]?.role || claimRole)
    : null;
  const canSetWaiting = !!detail
    && !detailReadOnly
    && !isTerminalFor(detailWorkflow, detail.status)
    && (detail.assignee_id === user.id
      || user.roles.includes('pm')
      || user.roles.includes('leader')
      || (!!waitingOwnerRole && user.roles.includes(waitingOwnerRole)));
  const claimBlocked = couldClaim && !!detail.claim_blocked;
  const latestHandoff = detail
    ? [...detail.transitions].reverse().find((tr) => tr.handoff && tr.handoff.trim())
    : undefined;
  const selectedTarget = targets.find((t) => t.to === targetStatus);
  const isAdmin = user.roles.includes('admin');
  const isPm = user.roles.includes('pm');
  // The Tickets nav group stays active on either Tickets sub-page and
  // while a ticket detail is open.
  const ticketsActive =
    mainView === 'tickets-list' || mainView === 'tickets-gantt' || mainView === 'detail';
  // The Admin nav group stays active on any Admin sub-page, including
  // the key page (ticket db778d3b), which has no sidebar tab of its
  // own — see the keyPageTarget note above.
  const adminActive = isAdminView(mainView) || mainView === 'admin-onboarding-keys';
  // One role agent's dedicated API key page (ticket db778d3b): the
  // target the hash carries, or null when it does not carry both.
  const keyTarget = keyPageTarget(mainView, selectedId);

  // The title bar path for the current view (ticket 337e6a55): the path
  // IS the page title — the last segment is the current page. Mirrors
  // the view rendering below, so the bar and the panel agree.
  function titleBarSegments(): TitleBarSegment[] {
    if (mainView === 'dashboard') return [{ label: 'Dashboard' }];
    // One role agent's dedicated API key page (ticket db778d3b): Admin
    // / Onboarding / API keys, with the middle segment navigating back
    // to the onboarding tab. Before the generic Admin branch below —
    // the key page has no sidebar tab, so the generic branch would
    // label it just 'Admin'.
    if (mainView === 'admin-onboarding-keys' && isAdmin) {
      return [
        { label: 'Admin', onNavigate: () => setMainView('admin-overview') },
        { label: 'Onboarding', onNavigate: () => setMainView('admin-onboarding') },
        { label: 'API keys' },
      ];
    }
    if (adminActive && isAdmin) {
      const tab = ADMIN_TABS.find((t) => t.view === mainView);
      return [
        { label: 'Admin', onNavigate: () => setMainView('admin-overview') },
        { label: tab ? tab.label : 'Admin' },
      ];
    }
    if (mainView === 'documents') return [{ label: 'Documents' }];
    if (mainView === 'projects' && canManageProjects) return [{ label: 'Projects' }];
    if (mainView === 'new') {
      return [
        { label: 'Tickets', onNavigate: () => setMainView('tickets-list') },
        { label: 'New ticket' },
      ];
    }
    if (mainView === 'detail') {
      return [
        { label: 'Tickets', onNavigate: backToTickets },
        { label: detail ? detail.title : 'Ticket' },
      ];
    }
    if (mainView === 'tickets-gantt') {
      return [
        { label: 'Tickets', onNavigate: () => setMainView('tickets-list') },
        { label: 'Gantt' },
      ];
    }
    return [
      { label: 'Tickets', onNavigate: () => setMainView('tickets-list') },
      { label: 'All tickets' },
    ];
  }

  // The ticket status badge lives in the title bar on the detail page
  // (ticket 337e6a55), next to the actions, so the state is visible
  // without scrolling; it no longer sits in the detail card.
  const detailBadge =
    mainView === 'detail' && detail ? (
      <>
        <span className={statusBadgeClass(detail.status, isTerminalTicket(detail, detailWorkflow ?? undefined))}>{stateLabelFor(detailWorkflow, detail.status)}</span>
        {waitingBadgeText(detail) && (
          <span
            className="badge in-progress"
            title={detail.waiting_reason || undefined}
            style={{ marginLeft: 4, whiteSpace: 'nowrap' }}
          >
            {waitingBadgeText(detail)}
            {waitingDurationText(detail) ? ` · ${waitingDurationText(detail)}` : ''}
          </span>
        )}
      </>
    ) : undefined;
  const canManageProjects = isPm || isAdmin;
  // The project currently in view: a specific project (single-project
  // view), 'none' for uncategorized, or undefined for all projects.
  const selectedProject =
    projectFilter !== 'all' && projectFilter !== 'none'
      ? projects.find((p) => p.id === projectFilter)
      : undefined;
  const dashboardCounts = countTicketsByProject(dashboardTickets, workflowById);
  const projectAttention = countProjectAttention(projectTickets, workflowById);

  function projectName(id: string | null): string {
    if (!id) return '—';
    return projects.find((p) => p.id === id)?.name || '—';
  }

  // While the mobile drawer is open the desktop `collapsed` class is
  // dropped, so the drawer renders at full width with labels instead
  // of the 60px icon rail; on desktop this class is never applied
  // (the hamburger button is hidden above 720px).
  const layoutClass = mobileNavOpen
    ? 'layout nav-open'
    : sidebarCollapsed
      ? 'layout collapsed'
      : 'layout';

  return (
    <div className={layoutClass}>
      <aside className="sidebar">
        <div className="sidebar-brand">
          <span className="brand-text">Relay</span>
          <button
            className="collapse-toggle"
            onClick={() => setSidebarCollapsed((v) => !v)}
            aria-label={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            title={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          >
            {sidebarCollapsed ? '»' : '«'}
          </button>
          <button
            className="drawer-close"
            onClick={() => setMobileNavOpen(false)}
            aria-label="Close navigation"
            title="Close navigation"
          >
            ✕
          </button>
        </div>

        <nav className="sidebar-nav" aria-label="Modules">
          <button
            className={mainView === 'dashboard' ? 'active' : ''}
            onClick={() => setMainView('dashboard')}
            title="Dashboard"
          >
            <span className="nav-icon" aria-hidden="true">▤</span>
            <span className="nav-label">Dashboard</span>
          </button>
          <div className="sidebar-group">
            <button
              className={ticketsActive ? 'active' : ''}
              onClick={handleTicketsGroupClick}
              title="Tickets"
              aria-expanded={ticketsGroupOpen}
            >
              <span className="nav-icon" aria-hidden="true">☰</span>
              <span className="nav-label">Tickets</span>
              <span className="nav-chevron" aria-hidden="true">
                {ticketsGroupOpen ? '▾' : '▸'}
              </span>
            </button>
            {ticketsGroupOpen && (
              <div className="sidebar-subnav">
                <button
                  className={mainView === 'tickets-list' ? 'active' : ''}
                  onClick={() => setMainView('tickets-list')}
                  title="All tickets"
                >
                  <span className="nav-icon" aria-hidden="true">☰</span>
                  <span className="nav-label">All tickets</span>
                </button>
                <button
                  className={mainView === 'tickets-gantt' ? 'active' : ''}
                  onClick={() => setMainView('tickets-gantt')}
                  title="Gantt"
                >
                  <span className="nav-icon" aria-hidden="true">▬</span>
                  <span className="nav-label">Gantt</span>
                </button>
              </div>
            )}
          </div>
          <button
            className={mainView === 'new' ? 'active' : ''}
            onClick={() => setMainView('new')}
            title="New ticket"
          >
            <span className="nav-icon" aria-hidden="true">+</span>
            <span className="nav-label">New ticket</span>
          </button>
          <button
            className={mainView === 'documents' ? 'active' : ''}
            onClick={() => setMainView('documents')}
            title="Documents"
          >
            <span className="nav-icon" aria-hidden="true">▧</span>
            <span className="nav-label">Documents</span>
          </button>
          {canManageProjects && (
            <button
              className={mainView === 'projects' ? 'active' : ''}
              onClick={() => setMainView('projects')}
              title="Projects"
            >
              <span className="nav-icon" aria-hidden="true">▦</span>
              <span className="nav-label">Projects</span>
            </button>
          )}
          {isAdmin && (
            <div className="sidebar-group">
              <button
                className={adminActive ? 'active' : ''}
                onClick={handleAdminGroupClick}
                title="Admin"
                aria-expanded={adminGroupOpen}
              >
                <span className="nav-icon" aria-hidden="true">⚙</span>
                <span className="nav-label">Admin</span>
                <span className="nav-chevron" aria-hidden="true">
                  {adminGroupOpen ? '▾' : '▸'}
                </span>
              </button>
              {adminGroupOpen && (
                <div className="sidebar-subnav">
                  {ADMIN_TABS.map((t) => (
                    <button
                      key={t.key}
                      className={mainView === t.view ? 'active' : ''}
                      onClick={() => setMainView(t.view)}
                      title={t.label}
                    >
                      <span className="nav-icon" aria-hidden="true">{t.icon}</span>
                      <span className="nav-label">{t.label}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
        </nav>

        <div className="sidebar-filter">
          <label className="field" htmlFor="project-filter">Project</label>
          <select
            id="project-filter"
            value={projectFilter}
            onChange={(e) => setProjectFilter(e.target.value)}
          >
            <option value="all">All projects</option>
            <option value="none">Uncategorized</option>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </div>

        <div className="sidebar-user">
          <span className="who">
            {user.display_name || user.username}{' '}
            <span className="sidebar-username">({user.username})</span>
          </span>
          <span className="roles">
            {user.roles.map((r) => (
              <span key={r} className="badge">
                {ROLE_LABELS[r] || r}
              </span>
            ))}
          </span>
          <button className="link logout" onClick={handleLogout} title="Log out">
            <span className="nav-icon" aria-hidden="true">⎋</span>
            <span className="nav-label">Log out</span>
          </button>
        </div>
      </aside>

      {/* Mobile drawer scrim: tapping it closes the drawer. Hidden on
          desktop (display: none above 720px). */}
      <div
        className="sidebar-overlay"
        onClick={() => setMobileNavOpen(false)}
        aria-hidden="true"
      />

      <div className="container content">
      {/* Title bar (ticket 337e6a55): one slim bar per page carrying the
          path, the page title (the last path segment) and the actions.
          It replaces the old content header (H1 + tagline + Refresh)
          and the per-panel H2s; the sidebar keeps the single "Relay".
          The hamburger lives in the title bar (ticket 1ddcd4ed): it
          opens the sidebar drawer below 720 px. */}
      <TitleBar
        segments={titleBarSegments()}
        title={mainView === 'detail' && detail ? detail.title : undefined}
        badge={detailBadge}
        onMenuClick={() => setMobileNavOpen(true)}
        theme={theme}
        onToggleTheme={toggleTheme}
        actions={
          mainView === 'dashboard' ? (
            <button type="button" className="primary" onClick={() => setMainView('new')}>
              + New ticket
            </button>
          ) : mainView === 'projects' && canManageProjects && !createdAgents ? (
            // Hidden while the one-time keys panel is up: the keys are
            // the only thing on screen until the PM closes the panel,
            // so starting another creation must not dismiss them.
            <button type="button" className="primary" onClick={() => setCreatingProject(true)}>
              + New project
            </button>
          ) : mainView === 'admin-workflows' && isAdmin && !workflowsFormOpen ? (
            // Admin - Workflows (ticket b56b1145): Create moves to the
            // title bar, same pattern as the other redesigned pages.
            <button
              type="button"
              className="primary"
              onClick={() => setWorkflowsCreateRequest((n) => n + 1)}
            >
              + New workflow
            </button>
          ) : mainView === 'documents' && canManageProjects && !documentsCreateFormOpen ? (
            // Documents redesign (ticket b2d67623): Create moves to the
            // title bar; the panel opens its create form per click.
            <button
              type="button"
              className="primary"
              onClick={() => setDocumentsCreateRequest((n) => n + 1)}
            >
              + New document
            </button>
          ) : mainView === 'admin-users' && isAdmin && !usersCreateFormOpen ? (
            // Admin - Users redesign (ticket ea0c9a68): Create moves to
            // the title bar; the label follows the Users tab.
            <button
              type="button"
              className="primary"
              onClick={() => setUsersCreateRequest((n) => n + 1)}
            >
              {usersTab === 'humans' ? '+ New human' : '+ New agent'}
            </button>
          ) : undefined
        }
        onRefresh={handleRefresh}
      />

      {error && <div className="banner error">{error}</div>}
      {notice && <div className="banner notice">{notice}</div>}

      {mainView === 'dashboard' ? (
        <Dashboard
          projects={projects}
          counts={dashboardCounts}
          loading={dashboardLoading}
          onSelectProject={openProjectFromDashboard}
        />
      ) : mainView === 'admin-onboarding-keys' && isAdmin && keyTarget ? (
        // Keyed by the packed target so a target switch remounts the
        // page (ticket 876916d0): the selector is disabled during a
        // load/rotate, but Back/Forward or a manual hash edit can
        // still switch target mid-flight, and an unkeyed page would
        // let the older load/rotate resolving last overwrite the new
        // target's package, keys, or shown-once key. Remounting
        // discards those stale responses with the old instance. The
        // unsaved-key warning is unaffected: the selector switch and
        // Back both warn before the target ever changes.
        <AgentKeyPage
          key={selectedId}
          projectId={keyTarget.projectId}
          workflowId={keyTarget.workflowId}
          role={keyTarget.role}
          onSelectWorkflow={(workflowId) =>
            setSelectedId(`${keyTarget.projectId}/${workflowId}/${keyTarget.role}`)
          }
          onBack={() => setMainView('admin-onboarding')}
        />
      ) : adminActive && isAdmin ? (
        <AdminPanel
          tab={adminTabForView(mainView) || 'overview'}
          user={user}
          onTabChange={(t: AdminTab) => setMainView(adminViewForTab(t))}
          onOpenStatus={openStatusFromOverview}
          workflowsCreateRequest={workflowsCreateRequest}
          onWorkflowsFormOpenChange={setWorkflowsFormOpen}
          onWorkflowsCreateRequestConsumed={() => setWorkflowsCreateRequest(0)}
          usersCreateRequest={usersCreateRequest}
          onUsersCreateFormOpenChange={setUsersCreateFormOpen}
          onUsersCreateRequestConsumed={() => setUsersCreateRequest(0)}
          onUsersTabChange={setUsersTab}
        />
      ) : mainView === 'documents' ? (
        <DocumentsPanel
          projects={projects}
          projectFilter={projectFilter}
          onProjectFilterChange={setProjectFilter}
          isPm={isPm}
          canMutate={canManageProjects}
          refreshKey={documentsRefreshKey}
          createRequest={documentsCreateRequest}
          onCreateOpenChange={setDocumentsCreateFormOpen}
          onCreateRequestConsumed={() => setDocumentsCreateRequest(0)}
          onOpenTicket={openTicket}
          onError={setError}
          onNotice={setNotice}
        />
      ) : mainView === 'projects' && canManageProjects ? (
        <ProjectsPanel
          projects={projects}
          projectFilter={projectFilter}
          attention={projectAttention}
          creating={creatingProject}
          onCreatingChange={setCreatingProject}
          newProjectName={newProjectName}
          newProjectDescription={newProjectDescription}
          newProjectType={newProjectType}
          newProjectWorkflowId={newProjectWorkflowId}
          createdAgents={createdAgents}
          createdAgentsHeading={createdAgentsHeading}
          isAdmin={isAdmin}
          busy={busy}
          onNewProjectNameChange={setNewProjectName}
          onNewProjectDescriptionChange={setNewProjectDescription}
          onNewProjectTypeChange={setNewProjectType}
          onNewProjectWorkflowIdChange={setNewProjectWorkflowId}
          onCreateProject={handleCreateProject}
          onChangeProjectType={handleChangeProjectType}
          onChangeProjectOnboardingMode={handleChangeProjectOnboardingMode}
          onClearCreatedAgents={() => {
            setCreatedAgents(null);
            setCreatedAgentsHeading(null);
          }}
          onSelectProject={selectProject}
          currentUserId={user.id}
          onWorkspacesChanged={loadMyWorkspaces}
        />
      ) : mainView === 'new' ? (
        <NewTicketForm
          title={newTitle}
          goal={newGoal}
          scope={newScope}
          done={newDone}
          titleError={newTitleError}
          goalError={newGoalError}
          source={newSource}
          projectId={newProjectId}
          workflowId={newWorkflowId}
          workflows={workflows}
          projects={projects}
          isPm={isPm}
          busy={busy}
          created={createdTicket}
          onTitleChange={(v) => {
            setNewTitle(v);
            if (newTitleError) setNewTitleError(undefined);
          }}
          onGoalChange={(v) => {
            setNewGoal(v);
            if (newGoalError) setNewGoalError(undefined);
          }}
          onScopeChange={setNewScope}
          onDoneChange={setNewDone}
          onSourceChange={setNewSource}
          onProjectIdChange={(value) => {
            setNewProjectId(value);
            setNewWorkspaceId('');
          }}
          onWorkflowIdChange={setNewWorkflowId}
          workspaces={myWorkspaces}
          workspaceId={newWorkspaceId}
          onWorkspaceIdChange={setNewWorkspaceId}
          onSubmit={handleCreate}
          onOpenCreated={handleOpenCreated}
          onCreateAnother={handleCreateAnother}
        />
      ) : mainView === 'detail' ? (
        <>
        {/* Waiting condition (ticket 8e8d615a): who/what this ticket
            waits for, why, and since when — plus the set/clear
            control for the assignee, state-owner role, PM and
            Leader. Everyone else sees it disabled with the reason.
            Theme variables only, so dark mode stays dark; the row
            wraps for mobile. */}
        {detail && (
          <div
            className="card"
            style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', marginBottom: 12 }}
          >
            <strong>Waiting</strong>
            {detail.waiting_on ? (
              <span>
                <span className="badge in-progress">{waitingBadgeText(detail)}</span>{' '}
                {detail.waiting_reason}
                {waitingDurationText(detail) ? (
                  <span className="muted"> · waiting {waitingDurationText(detail)}</span>
                ) : null}
              </span>
            ) : (
              <span className="muted">Not waiting on anything in particular.</span>
            )}
            <span style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', marginLeft: 'auto' }}>
              <select
                value={waitingChoice}
                onChange={(e) => setWaitingChoice(e.target.value as WaitingOn)}
                disabled={!canSetWaiting || busy}
                aria-label="Waiting on"
              >
                <option value="dylan">{WAITING_LABELS.dylan}</option>
                <option value="agent">{WAITING_LABELS.agent}</option>
                <option value="external">{WAITING_LABELS.external}</option>
              </select>
              <input
                type="text"
                value={waitingReasonInput}
                onChange={(e) => setWaitingReasonInput(e.target.value)}
                disabled={!canSetWaiting || busy}
                placeholder="Reason (required)"
                aria-label="Waiting reason"
                maxLength={500}
              />
              <button
                type="button"
                disabled={!canSetWaiting || busy || !waitingReasonInput.trim()}
                onClick={() => handleSetWaiting(waitingChoice)}
              >
                Set waiting
              </button>
              <button
                type="button"
                disabled={!canSetWaiting || busy || !detail.waiting_on}
                onClick={() => handleSetWaiting(null)}
              >
                Clear
              </button>
            </span>
            {!canSetWaiting && (
              <span className="muted" style={{ flexBasis: '100%' }}>
                {isTerminalFor(detailWorkflow, detail.status)
                  ? 'A terminal ticket cannot wait on anything.'
                  : 'Only the assignee, the role owning the current state, the PM, or the Leader can set the waiting condition.'}
              </span>
            )}
          </div>
        )}
        <TicketDetail
          detail={detail}
          workflow={detailWorkflow}
          user={user}
          targets={targets}
          targetsLoading={detailMetaLoading}
          latestHandoff={latestHandoff}
          selectedTarget={selectedTarget}
          isPm={isPm && !detailReadOnly}
          detailReadOnly={detailReadOnly}
          projects={projects}
          assignProjectId={assignProjectId}
          targetStatus={targetStatus}
          reason={reason}
          handoff={handoff}
          artifactsText={artifactsText}
          busy={busy}
          users={detailUsers}
          onAssignProjectIdChange={setAssignProjectId}
          onTargetStatusChange={setTargetStatus}
          onReasonChange={setReason}
          onHandoffChange={setHandoff}
          onArtifactsTextChange={setArtifactsText}
          onAssignProject={handleAssignProject}
          onTransition={handleTransition}
          canClaim={canClaim}
          onClaim={handleClaim}
          claimBlocked={claimBlocked}
          projectName={projectName}
        />
        </>
      ) : mainView === 'tickets-gantt' ? (
        <TicketGantt
          projects={projects}
          projectFilter={projectFilter}
          onProjectFilterChange={setProjectFilter}
          selectedProject={selectedProject}
          ganttTickets={ganttTickets}
          histories={histories}
          ganttLoading={ganttLoading}
          workflowById={workflowById}
          selectedId={selectedId}
          onSelectTicket={openTicket}
        />
      ) : (
        <TicketList
          projects={projects}
          projectFilter={projectFilter}
          onProjectFilterChange={setProjectFilter}
          statusFilter={statusFilter}
          onStatusFilterChange={setStatusFilter}
          selectedProject={selectedProject}
          tab={tab}
          onTabChange={setTab}
          tickets={tickets}
          queueTickets={queueTickets}
          users={detailUsers}
          workflowById={workflowById}
          selectedId={selectedId}
          onSelectTicket={openTicket}
          projectName={projectName}
          workspaces={myWorkspaces}
          workspaceFilter={workspaceFilter}
          onWorkspaceFilterChange={setWorkspaceFilter}
        />
      )}
      </div>
    </div>
  );
}
