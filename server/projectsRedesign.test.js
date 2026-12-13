// Projects redesign unit tests (ticket a4fdfbd1, UI&UX prototype
// "Projects redesign — recommendations"; no live database needed).
// Run: node server/projectsRedesign.test.js
// The layout logic is the shared pure helpers in src/helpers.ts (node
// requires the .ts file directly, type stripping), so the tests
// exercise the exact code the component runs. The structural tests read
// the frontend sources as text and pin the redesign invariants.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  countProjectAttention,
  filterProjectsByName,
  previewAgentUsernames,
  slugifyProjectName,
} = require('../src/helpers.ts');

const SRC = path.join(__dirname, '..', 'src');

let passed = 0;
function ok(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { passed++; console.log(`  ✓ ${name}`); })
    .catch((err) => { console.error(`  ✗ ${name}\n    ${err.message}`); process.exitCode = 1; });
}

function readSrc(name) {
  return fs.readFileSync(path.join(SRC, name), 'utf8');
}

function ticket(overrides) {
  return {
    id: 'aaaaaaaa-0000-4000-8000-000000000000',
    title: 'Ticket',
    source: 'manual',
    status: 'in_dev',
    creator_id: 'u1',
    assignee_id: null,
    developer_id: null,
    description: '',
    project_id: 'p1',
    workflow_id: null,
    created_at: '2026-11-01T00:00:00.000Z',
    updated_at: '2026-11-10T00:00:00.000Z',
    ...overrides,
  };
}

function project(overrides) {
  return {
    id: 'p1',
    name: 'Relay',
    description: 'On-call agent ticket system',
    type: 'internal',
    workflow_id: null,
    created_by: 'admin',
    created_at: '2026-11-14T00:00:00.000Z',
    ticket_count: 0,
    agent_count: 0,
    ...overrides,
  };
}

const NOW = new Date('2026-11-13T12:00:00.000Z').getTime();
const hoursAgo = (h) => new Date(NOW - h * 3600 * 1000).toISOString();

async function main() {
  await ok('waiting counts the pending bucket per project', () => {
    const rows = [
      ticket({ status: 'pending_dev', project_id: 'p1' }),
      ticket({ status: 'needs_clarification', project_id: 'p1' }),
      ticket({ status: 'in_dev', project_id: 'p1', updated_at: hoursAgo(5) }),
      ticket({ status: 'pending_dev', project_id: 'p2' }),
    ];
    const out = countProjectAttention(rows, undefined, NOW);
    assert.equal(out.p1.waiting, 2);
    assert.equal(out.p1.stalled, 0);
    assert.equal(out.p2.waiting, 1);
  });

  await ok('stalled counts 6h+ tickets in working states, not waiting ones', () => {
    const rows = [
      ticket({ status: 'in_dev', updated_at: hoursAgo(40), project_id: 'p1' }),
      ticket({ status: 'in_dev', updated_at: hoursAgo(5), project_id: 'p1' }),
      ticket({ status: 'in_review', updated_at: hoursAgo(50), project_id: 'p1' }),
      // Waiting (pickup) states never stall, however old.
      ticket({ status: 'pending_dev', updated_at: hoursAgo(100), project_id: 'p1' }),
      // Terminal states are neither waiting nor stalled.
      ticket({ status: 'delivered', updated_at: hoursAgo(100), project_id: 'p1' }),
      ticket({ status: 'cancelled', updated_at: hoursAgo(100), project_id: 'p1' }),
    ];
    const out = countProjectAttention(rows, undefined, NOW);
    assert.equal(out.p1.waiting, 1);
    assert.equal(out.p1.stalled, 2);
  });

  await ok('stall boundary is exactly 6 hours', () => {
    const rows = [
      ticket({ status: 'in_test', updated_at: hoursAgo(6), project_id: 'p1' }),
      ticket({ status: 'in_test', updated_at: new Date(NOW - 6 * 3600 * 1000 + 1000).toISOString(), project_id: 'p1' }),
    ];
    const out = countProjectAttention(rows, undefined, NOW);
    assert.equal(out.p1.stalled, 1);
  });

  await ok('uncategorized tickets have no card and are skipped', () => {
    const rows = [
      ticket({ status: 'pending_dev', project_id: null }),
      ticket({ status: 'in_dev', updated_at: hoursAgo(40), project_id: null }),
    ];
    assert.deepEqual(countProjectAttention(rows, undefined, NOW), {});
  });

  await ok('custom workflows resolve buckets and stall by their own definition', () => {
    const workflow = {
      states: [
        { code: 'spec_generation', label: 'Generate spec', sort_order: 0, is_start: true, is_terminal: false },
        { code: 'pending_spec', label: 'Pending spec', sort_order: 1, is_start: false, is_terminal: false },
        { code: 'delivered', label: 'Delivered', sort_order: 2, is_start: false, is_terminal: true },
      ],
      transitions: [
        { from: 'pending_spec', to: 'spec_generation', role: 'ui_ux', kind: 'pickup' },
        { from: 'spec_generation', to: 'delivered', role: 'ui_ux', kind: 'forward' },
      ],
    };
    const byId = new Map([['w1', workflow]]);
    const rows = [
      // spec_generation is not in_* and not terminal: waiting bucket,
      // and stalled after 6h (no pickup out).
      ticket({ status: 'spec_generation', updated_at: hoursAgo(40), workflow_id: 'w1' }),
      // pending_spec waits on a pickup: waiting, never stalled.
      ticket({ status: 'pending_spec', updated_at: hoursAgo(40), workflow_id: 'w1' }),
      // Terminal: neither.
      ticket({ status: 'delivered', updated_at: hoursAgo(40), workflow_id: 'w1' }),
    ];
    const out = countProjectAttention(rows, byId, NOW);
    assert.equal(out.p1.waiting, 2);
    assert.equal(out.p1.stalled, 1);
  });

  await ok('empty ticket list rolls up to nothing', () => {
    assert.deepEqual(countProjectAttention([], undefined, NOW), {});
  });

  await ok('search filters by name substring, case-insensitive', () => {
    const rows = [
      project({ id: 'p1', name: 'Relay' }),
      project({ id: 'p2', name: 'WebTracker' }),
      project({ id: 'p3', name: 'AiAgent' }),
    ];
    assert.equal(filterProjectsByName(rows, 'track').length, 1);
    assert.equal(filterProjectsByName(rows, 'RELAY').length, 1);
    assert.equal(filterProjectsByName(rows, 'a').length, 3);
    assert.equal(filterProjectsByName(rows, 'zzz').length, 0);
    assert.equal(filterProjectsByName(rows, '').length, 3);
    assert.equal(filterProjectsByName(rows, '   ').length, 3);
  });

  await ok('slugify matches the server rule for role agent usernames', () => {
    assert.equal(slugifyProjectName('WebTracker'), 'webtracker');
    assert.equal(slugifyProjectName('Acme Support'), 'acme-support');
    assert.equal(slugifyProjectName('  My  Cool_Project! '), 'my-cool-project');
    assert.equal(slugifyProjectName(''), 'project');
    assert.equal(slugifyProjectName('---'), 'project');
  });

  await ok('preview usernames are slug-role in flow order', () => {
    assert.deepEqual(previewAgentUsernames('Acme Support', ['pm', 'leader', 'engineer']), [
      'acme-support-pm',
      'acme-support-leader',
      'acme-support-engineer',
    ]);
    assert.deepEqual(previewAgentUsernames('', ['pm']), ['project-pm']);
    assert.deepEqual(previewAgentUsernames('Relay', []), []);
  });

  await ok('panel renders cards, not a table', () => {
    const panel = readSrc('ProjectsPanel.tsx');
    assert.ok(!panel.includes('<table'), 'the 6-column table is gone');
    assert.ok(panel.includes('projects-grid'), 'cards live in a grid');
    assert.ok(panel.includes('project-card'), 'each project is a card');
    assert.ok(panel.includes('project-counts'), 'labelled ticket/agent counts');
    assert.ok(panel.includes('waiting') && panel.includes('stalled'), 'amber waiting/stalled signals');
    assert.ok(panel.includes('onSelectProject(p.id)'), 'card click filters the ticket list');
  });

  await ok('panel hides the form until creating, and the keys panel wins', () => {
    const panel = readSrc('ProjectsPanel.tsx');
    assert.ok(panel.includes('creating &&'), 'the create form renders only when creating');
    assert.ok(panel.includes('Cancel'), 'Cancel closes the form without creating');
    assert.ok(panel.includes('projects-success'), 'keys get their own success panel');
    assert.ok(panel.includes('Done — back to projects'), 'Done closes the keys panel');
    // The success panel is returned before the form/list render.
    const successAt = panel.indexOf('if (createdAgents');
    const formAt = panel.indexOf('creating &&');
    assert.ok(successAt !== -1 && formAt !== -1 && successAt < formAt, 'keys panel precedes the form');
    assert.ok(!panel.includes('banner notice'), 'the old keys banner is gone');
  });

  await ok('panel has search with a count, type cards, and username chips', () => {
    const panel = readSrc('ProjectsPanel.tsx');
    assert.ok(panel.includes('Search projects'), 'search box above the list');
    assert.ok(panel.includes('of {projects.length} projects'), '"N of M projects" count');
    assert.ok(panel.includes('typecard'), 'type renders as two selectable cards');
    assert.ok(panel.includes('chiprow'), 'external preview renders as username chips');
    assert.ok(panel.includes('previewAgentUsernames'), 'chips reuse the slug + flowRoles logic');
    assert.ok(panel.includes('No projects match'), 'empty search state');
    assert.ok(panel.includes('Clear search'), 'clear-search action');
  });

  await ok('no duplicate page titles on the Projects page', () => {
    const panel = readSrc('ProjectsPanel.tsx');
    assert.ok(!panel.includes('<h1'), 'no content H1; the title bar owns the page title');
    assert.ok(!panel.includes('<h2'), 'no content H2 either');
  });

  await ok('App loads project tickets, passes attention, and wires the action', () => {
    const app = readSrc('App.tsx');
    assert.ok(app.includes('loadProjectTickets'), 'App loads all tickets for the Projects view');
    assert.ok(app.includes("mainView === 'projects'"), 'loaded when entering the Projects view');
    assert.ok(app.includes('countProjectAttention(projectTickets, workflowById)'), 'attention rollup from the load');
    assert.ok(app.includes('attention={projectAttention}'), 'rollup passed to the panel');
    assert.ok(app.includes('creating={creatingProject}'), 'creating flag passed to the panel');
    assert.ok(app.includes("mainView === 'projects'"), 'title-bar action is projects-scoped');
    assert.ok(app.includes('+ New project'), 'title bar carries "+ New project"');
    assert.ok(app.includes("mainView === 'projects'"), 'Refresh reloads the projects data');
    assert.ok(app.includes('loadProjectTickets();'), 'Refresh reloads the ticket rollup');
  });

  await ok('CSS covers the grid, cards, type cards, chips, and success panel', () => {
    const css = readSrc('index.css');
    for (const cls of ['.projects-grid', '.project-card', '.project-counts', '.projects-typecards', '.typecard', '.chiprow', '.chip', '.projects-success', '.projects-keyrow']) {
      assert.ok(css.includes(cls), `missing CSS: ${cls}`);
    }
    assert.ok(css.includes('@media (max-width: 720px)'), 'mobile rules exist');
    assert.ok(css.includes('.projects-grid { grid-template-columns: 1fr; }'), 'cards go single column on mobile');
    assert.ok(css.includes('.projects-typecards { grid-template-columns: 1fr; }'), 'type cards stack on mobile');
  });

  await ok('panel shows both type badges and an admin-only change control with confirmation', () => {
    const panel = readSrc('ProjectsPanel.tsx');
    assert.ok(panel.includes('>External<'), 'external badge on external projects');
    assert.ok(panel.includes('>Internal<'), 'internal badge on internal projects');
    // The change control is admin-only: PMs see the badges but no
    // control (the API is admin-only too).
    assert.ok(panel.includes('isAdmin'), 'panel takes an admin flag');
    assert.ok(panel.includes('{isAdmin && ('), 'change control renders for admins only');
    // A button cannot nest inside the card button, so the control is
    // a sibling below the card, inside a wrapper.
    assert.ok(panel.includes('project-card-wrap'), 'card and control share a wrapper');
    assert.ok(panel.includes('project-card-actions'), 'actions row below the card');
    assert.ok(panel.includes('Change to '), 'change button names the target type');
    // Confirmation first: the flip provisions agents (to external)
    // or stops onboarding (to internal), so it must not be a misclick.
    assert.ok(panel.includes('Confirm switch'), 'confirm step before the flip');
    assert.ok(panel.includes('Cancel'), 'cancel backs out of the confirmation');
    assert.ok(panel.includes('shown only once'), 'external confirmation warns the keys are shown once');
    assert.ok(panel.includes('external onboarding stops'), 'internal confirmation states the onboarding half');
    assert.ok(panel.includes('onChangeProjectType(p.id, targetType)'), 'confirm calls the flip handler');
  });

  await ok('App wires the type flip and reuses the one-time keys box', () => {
    const app = readSrc('App.tsx');
    assert.ok(app.includes('handleChangeProjectType'), 'App owns the flip handler');
    assert.ok(app.includes('api.updateProjectType'), 'handler calls the client');
    assert.ok(app.includes('onChangeProjectType={handleChangeProjectType}'), 'handler passed to the panel');
    assert.ok(app.includes('isAdmin={isAdmin}'), 'admin flag passed to the panel');
    // A flip to external reuses the creation success panel, with its
    // own heading — the project was switched, not created.
    assert.ok(app.includes('createdAgentsHeading'), 'heading state for the keys box');
    assert.ok(app.includes('Project switched to External'), 'flip heading set when agents are created');
    const panel = readSrc('ProjectsPanel.tsx');
    assert.ok(panel.includes('createdAgentsHeading ||'), 'keys box falls back to the creation heading');
  });

  await ok('the PATCH route exists and delegates to the type-change service', () => {
    const index = fs.readFileSync(path.join(__dirname, 'index.js'), 'utf8');
    assert.ok(index.includes("app.patch('/api/projects/:id'"), 'PATCH /api/projects/:id route exists');
    assert.ok(index.includes('projects.updateProjectType'), 'route delegates to the service');
    assert.ok(index.includes('type: body.type'), 'route passes the requested type');
    assert.ok(index.includes('origin: `${req.protocol}://${req.get(\'host\')}`'), 'route passes origin for the prompt bundle');
    // No HTTP-level route harness exists in this repo (every route is
    // a thin pass-through tested at the service level); the admin-only
    // enforcement lives in the service and is covered there
    // (projects.test.js: only an admin may change a project type).
    const api = readSrc('api.ts');
    assert.ok(api.includes('updateProjectType'), 'client call exists');
    assert.ok(api.includes("method: 'PATCH'"), 'client uses PATCH');
  });

  // Onboarding mode (ticket 20559c3f, D4): the PATCH route also
  // accepts onboarding_mode, and the panel gets a mode control next
  // to the type control.
  await ok('the PATCH route also accepts onboarding_mode and delegates to the mode service', () => {
    const index = fs.readFileSync(path.join(__dirname, 'index.js'), 'utf8');
    assert.ok(index.includes('projects.updateProjectOnboardingMode'), 'route delegates to the mode service');
    assert.ok(index.includes('onboardingMode: body.onboarding_mode'), 'route passes the requested mode');
    assert.ok(index.includes('Nothing to update: provide type or onboarding_mode.'), 'a body with neither field is 400');
    const api = readSrc('api.ts');
    assert.ok(api.includes('updateProjectOnboardingMode'), 'client call exists');
    assert.ok(api.includes('onboarding_mode: mode'), 'client sends onboarding_mode');
    assert.ok(api.includes('onboarding_mode: string'), 'Project interface carries the mode');
  });

  await ok('panel shows the onboarding mode and an admin-only mode control with confirmation', () => {
    const panel = readSrc('ProjectsPanel.tsx');
    assert.ok(panel.includes('onChangeProjectOnboardingMode'), 'panel takes the mode handler');
    assert.ok(panel.includes('Onboarding: '), 'mode control names the current mode');
    assert.ok(panel.includes('switch to '), 'mode control names the target mode');
    assert.ok(panel.includes('modeChange'), 'mode switch has its own confirmation state');
    assert.ok(panel.includes('onChangeProjectOnboardingMode(p.id, targetMode)'), 'confirm calls the mode handler');
    assert.ok(panel.includes('split-chatroom handoff section'), 'one-agent confirmation names what changes');
    assert.ok(panel.includes('shown-once key flow'), 'platform confirmation names what it goes back to');
  });

  await ok('App wires the onboarding-mode change and the pre-provision route exists', () => {
    const app = readSrc('App.tsx');
    assert.ok(app.includes('handleChangeProjectOnboardingMode'), 'App owns the mode handler');
    assert.ok(app.includes('api.updateProjectOnboardingMode'), 'handler calls the client');
    assert.ok(app.includes('onChangeProjectOnboardingMode={handleChangeProjectOnboardingMode}'), 'handler passed to the panel');
    const index = fs.readFileSync(path.join(__dirname, 'index.js'), 'utf8');
    assert.ok(index.includes("app.post('/api/admin/projects/:id/agents'"), 'pre-provision route exists');
    assert.ok(index.includes('projects.preprovisionProjectAgent'), 'route delegates to the service');
  });

  await ok('CSS covers the card wrapper and the type-change actions row', () => {
    const css = readSrc('index.css');
    assert.ok(css.includes('.project-card-wrap'), 'wrapper style exists');
    assert.ok(css.includes('.project-card-actions'), 'actions-row style exists');
  });

  // Workspace management UI (ticket 119cbdf3, S4).
  await ok('S4: the Workspaces panel manages members, slots, keys and pin upgrades (ticket 119cbdf3)', () => {
    const panel = readSrc('WorkspacesPanel.tsx');
    assert.ok(panel.includes('api.listProjectWorkspaces'), 'panel lists only the caller\'s Workspaces');
    assert.ok(panel.includes('api.createWorkspace'), 'panel creates a Workspace under the Project');
    assert.ok(panel.includes('api.getWorkspaceDetail'), 'panel loads members/assignments/pins/keys');
    assert.ok(panel.includes('api.addWorkspaceMember'), 'panel adds members');
    assert.ok(panel.includes('api.removeWorkspaceMember'), 'panel removes members');
    assert.ok(panel.includes('confirmRemove'), 'removal asks for inline confirmation');
    assert.ok(panel.includes('api.assignWorkspaceRole'), 'panel assigns role slots explicitly');
    assert.ok(panel.includes('api.unassignWorkspaceRole'), 'panel unassigns role slots');
    assert.ok(panel.includes('api.issueWorkspaceKey'), 'panel issues scoped keys');
    assert.ok(panel.includes('shown only once'), 'the one-time key box says so');
    assert.ok(panel.includes('api.revokeWorkspaceKey'), 'panel revokes scoped keys');
    assert.ok(panel.includes('confirmRevoke'), 'revoke asks for inline confirmation');
    assert.ok(panel.includes('api.upgradeWorkspacePin'), 'panel carries the explicit pin upgrade action');
    assert.ok(panel.includes('can_manage'), 'controls render from the server-computed gate');
    // Switching the selected Workspace disarms every inline
    // confirm and the shown-once key box: a confirmation armed in
    // one Workspace must never execute in another on one click
    // (member/workflow ids are shared across Workspaces).
    const disarm = panel.indexOf('setConfirmRemove(null)');
    assert.ok(disarm > 0, 'switching Workspace disarms the remove confirm');
    const effect = panel.slice(disarm, panel.indexOf('[selectedId, loadDetail]', disarm));
    for (const clear of [
      'setConfirmRevoke(null)', 'setConfirmUpgrade(null)', 'setIssuedKey(null)',
      'setConfirmProvision(false)', 'setProvisionPackage(null)',
    ]) {
      assert.ok(effect.includes(clear), `switching Workspace clears ${clear} in the selectedId effect`);
    }
    const projectsPanel = readSrc('ProjectsPanel.tsx');
    assert.ok(projectsPanel.includes('WorkspacesPanel'), 'Projects page hosts the panel per project card');
    assert.ok(projectsPanel.includes('workspacesProjectId'), 'one project\'s panel open at a time');
  });

  await ok('S4: App loads my Workspaces and wires the TicketList filter and New ticket selector (ticket 119cbdf3)', () => {
    const app = readSrc('App.tsx');
    assert.ok(app.includes('api.listMyWorkspaces'), 'App loads the caller\'s Workspaces');
    assert.ok(app.includes('workspaceFilter'), 'App owns the Workspace filter state');
    assert.ok(app.includes('onWorkspacesChanged={loadMyWorkspaces}'), 'membership changes reload the list');
    assert.ok(app.includes('workspace_id: workspaceId'), 'ticket creation names the Workspace');
    const list = readSrc('TicketList.tsx');
    assert.ok(list.includes('filterTicketsByWorkspace'), 'list filters by Workspace client-side');
    assert.ok(list.includes('Filter by Workspace'), 'selector is labelled');
    assert.ok(list.includes('Legacy unscoped'), 'legacy rows stay reachable');
    assert.ok(list.includes('showWorkspaceFilter'), 'selector hidden in the single-default default experience');
    const form = readSrc('NewTicketForm.tsx');
    assert.ok(form.includes('showWorkspaceSelector'), 'New ticket selector only when there is a choice');
    assert.ok(form.includes('new-workspace'), 'selector is labelled');
  });

  await ok('S4: management routes exist and delegate to the service (ticket 119cbdf3)', () => {
    const index = fs.readFileSync(path.join(__dirname, 'index.js'), 'utf8');
    for (const route of [
      "app.get('/api/workspaces'",
      "app.get('/api/projects/:id/workspaces'",
      "app.post('/api/projects/:id/workspaces'",
      "app.get('/api/projects/:id/workspaces/:workspaceId'",
      "app.post('/api/projects/:id/workspaces/:workspaceId/members'",
      "app.delete('/api/projects/:id/workspaces/:workspaceId/members/:userId'",
      "app.post('/api/projects/:id/workspaces/:workspaceId/assignments'",
      "app.delete('/api/projects/:id/workspaces/:workspaceId/assignments'",
      "app.post('/api/projects/:id/workspaces/:workspaceId/keys'",
      "app.post('/api/projects/:id/workspaces/:workspaceId/keys/:keyId/revoke'",
    ]) {
      assert.ok(index.includes(route), `route exists: ${route}`);
    }
    for (const service of [
      'projects.listMyWorkspaces', 'projects.createWorkspace', 'projects.getWorkspaceDetail',
      'projects.addWorkspaceMember', 'projects.removeWorkspaceMember',
      'projects.assignWorkspaceRole', 'projects.unassignWorkspaceRole',
      'projects.issueWorkspaceKey', 'projects.revokeWorkspaceKey',
    ]) {
      assert.ok(index.includes(service), `route delegates: ${service}`);
    }
  });

  await ok('S6: one-click provisioning button, confirm, shown-once package with copy/download (ticket 9f8086c9)', () => {
    const panel = readSrc('WorkspacesPanel.tsx');
    assert.ok(panel.includes('api.provisionWorkspaceSlots'), 'panel calls the provisioning endpoint');
    assert.ok(panel.includes('confirmProvision'), 'provisioning asks for inline confirmation');
    assert.ok(panel.includes('Provision'), 'the action is labelled');
    assert.ok(panel.includes('unfilledSlots'), 'the button counts unfilled slots');
    assert.ok(panel.includes('Onboarding package — shown only once'), 'package view says shown once');
    assert.ok(panel.includes('handleCopyPackage'), 'package can be copied');
    assert.ok(panel.includes('handleDownloadPackage'), 'package can be downloaded as one file');
    assert.ok(panel.includes('package_markdown'), 'download/copy use the composed package');
    const index = fs.readFileSync(path.join(__dirname, 'index.js'), 'utf8');
    assert.ok(
      index.includes("app.post('/api/projects/:id/workspaces/:workspaceId/provision-slots'"),
      'provision-slots route exists',
    );
    assert.ok(index.includes('projects.provisionWorkspaceSlots'), 'route delegates to the service');
    const api = readSrc('api.ts');
    assert.ok(api.includes('provisionWorkspaceSlots'), 'client method exists');
    assert.ok(api.includes('ProvisionSlotsResult'), 'package type exists');
  });

  await ok('S4: workspace CSS uses theme variables only, no light blocks in dark mode (ticket 119cbdf3)', () => {
    const css = readSrc('index.css');
    const start = css.indexOf('.workspaces-panel');
    assert.ok(start > 0, 'workspace panel styles exist');
    const block = css.slice(start);
    assert.ok(block.includes('.tickets-workspace-filter'), 'TicketList selector styled');
    assert.ok(block.includes('@media (max-width: 720px)'), 'mobile rules exist');
    const hexes = block.match(/#[0-9a-fA-F]{3,8}\b/g) || [];
    assert.deepEqual(hexes, [], `no hard-coded colours in the S4 block: ${hexes.join(', ')}`);
  });

  console.log(`\n${passed} projects redesign tests passed.`);
}

main();
