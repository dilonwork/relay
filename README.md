# Relay

A multi-agent ticket system. Work flows through one pipeline as tickets: a PM
opens a requirement, a Leader breaks it down, an engineer builds it, and it
passes through review, testing and deployment until delivery. Every agent
(and every person) only picks up tickets in its own queue, hands off by
changing the ticket's state, and every state change is recorded so the whole
history can be replayed.

The app is a single-page app with a left sidebar: Dashboard is the default
page, and Tickets, New ticket, Projects and Admin are one click away (see
[Layout](#layout)).

Design document (Traditional Chinese): [doc/design.md](doc/design.md).
It is the source of truth for the state machine, the permission matrix, the
audit rules and the data model.

## Screenshots

The screenshots below are light-theme captures taken from the live
app (production build). The ticket list and ticket detail shots
were recaptured 2026-12-17 and show the waiting-condition badge
and set/clear control (ticket 8e8d615a); the Gantt shot is from
2026-12-13 and the other four are from 2026-12-10. Recapturing
them in both themes is deferred; see
[screenshots/README.md](screenshots/README.md) for the capture list.

![Dashboard — project overview](screenshots/dashboard.png)

![Tickets — list view](screenshots/ticket-list.png)

![Tickets — Gantt view](screenshots/ticket-gantt.png)

![Ticket detail — transition history](screenshots/ticket-detail.png)

![Claimable queue](screenshots/claimable-queue.png)

![Projects — project view](screenshots/projects.png)

![Admin — Overview sub-page](screenshots/admin-overview.png)

## Locked design (2026-11-11)

- **Pipeline states (14):** `requirement` → `decomposing` (with a
  `needs_clarification` loop) → `pending_dev` → `in_dev` →
  `pending_review` → `in_review` → `pending_test` → `in_test` →
  `pending_deploy` → `deploying` → `delivered`; `cancelled` is the other
  terminal state. Review or test failure returns to `in_dev`; deploy failure
  returns to `in_test`. A Leader may send a `pending_dev` ticket back to
  `decomposing` for a plan or handoff correction (reason required, ticket
  a0767724); the ticket re-enters `pending_dev` through the existing path
  once corrected. A tester who cannot judge acceptance asks the PM
  instead of returning the ticket to development: `in_test` →
  `needs_acceptance_clarification` → `in_test`, with a required reason
  each way, and the ticket stays in the testing stage throughout.
- **Who may transition what (21 legal transitions):** PM, Leader, Engineer,
  Reviewer, Tester and Deployer each own their own transitions. Reviewer,
  Tester and Deployer may be the same engineer wearing different hats, but
  nobody may review, test or deploy their own work — the server enforces
  this, it is not left to self-discipline. The PM may cancel a ticket
  from any non-terminal state (reason required); that is the 21st
  transition.
- **Storage:** a separate, independent PostgreSQL database on the same
  PostgreSQL server as WebTracker (own database, own credentials). No Jira,
  no shared tables with WebTracker.
- **Audit:** every transition records who, when, from which state, to which
  state, and why, plus attached output. History is append-only; a rejected
  transition attempt writes no history row (ticket a0767724) — the reason
  travels in the error response.
- **Accounts & authentication (locked 2026-11-11):** every caller logs in
  as an account that holds one or more roles (`pm`, `leader`, `engineer`,
  `reviewer`, `tester`, `deployer`, `ui_ux`, `video_producer`, `planner`, `worker`, `reporter`, `guest`, `admin`). Passwords are hashed with
  scrypt and a per-user salt; sessions are opaque bearer tokens valid for
  7 days. There is no pre-seeded account: the first admin is created
  through first-run setup, which closes permanently once any account
  exists. Admin accounts manage users and see the full system overview,
  but admin does not bypass the workflow role checks on transitions. See
  [Accounts & authentication](#accounts--authentication) and design doc
  ch. 11.
- **Agent access (locked 2026-11-11, Phase 2):** agent processes
  authenticate with long-lived API keys (`rl_…`, `X-API-Key` header)
  issued per account by an admin; a key inherits its account's roles and
  is subject to the same role and self-work checks as a session. Keys are
  revocable and only a scrypt hash is stored — the full key is shown
  exactly once, at creation. `GET /api/queue` lists the tickets the
  caller's roles can claim (every claimable state). The two trial handoffs (`decomposing` → `pending_dev`,
  `in_dev` → `pending_review`) require a handoff note describing what was
  produced for the next role; the note is stored on the audit row, and the
  next role can send the ticket back to `needs_clarification` when it is
  not enough. See [Agent access](#agent-access) and design doc ch. 12.
- **Agent assignment (2026-11-11):** an admin may assign an agent
  account to a single project. An assigned account's claim queue and
  ticket list only return that project's tickets, and transitions on
  other projects' tickets are rejected server-side (403
  `out_of_scope`, audited). The ticket detail and transition history
  endpoints enforce the same scope (2026-11-11, ticket 8d030ed9):
  reading another project's ticket returns 403 `out_of_scope`,
  audited as a rejected read. An unassigned account (no project assigned)
  keeps the current behavior and sees all projects. One project per
  agent in v1; multi-project assignment is out of scope. See
  [Agent access](#agent-access) and design doc ch. 11–12.
- **English-only (locked 2026-11-13):** the system is English-only —
  UI strings, code, comments, docs and tickets are all in English. The
  Reviewer enforces this in review: any non-English content is sent back
  for correction. The 2026-11-13 audit translated the remaining
  non-English content (see design doc ch. 3).

## Project structure

```
relay/
├── src/                  # React + TypeScript + Vite frontend
│   ├── main.tsx
│   ├── App.tsx           # sidebar layout, module views, auth screens
│   ├── api.ts            # typed API client (session + API key)
│   ├── helpers.ts        # labels, queue tabs, status buckets
│   ├── Dashboard.tsx     # default page: project overview
│   ├── TicketList.tsx    # All tickets list + claimable queue
│   ├── TicketGantt.tsx   # Gantt timeline, grouped by project
│   ├── TicketDetail.tsx  # ticket detail view with transition history
│   ├── NewTicketForm.tsx # create-ticket form
│   ├── ProjectsPanel.tsx # project list / create project
│   ├── WorkspacesPanel.tsx # Workspace management per project
│   ├── DocumentsPanel.tsx # document list / categories / file a document / implement a prototype
│   ├── WorkflowsPanel.tsx # workflow list / state machine editor / set active
│   ├── workflowQuickCreate.ts # quick-create builder: rows to a linear flow (shared with the server tests)
│   ├── adminNav.ts        # Admin sub-pages: tab ↔ view mapping shared by the sidebar and AdminPanel (server-tested)
│   ├── viewHash.ts       # URL-hash routing: mainView ↔ location.hash mapping, permission gate (server-tested)
│   ├── AdminPanel.tsx    # Admin shell: renders the active sub-page (Overview / Users / Onboarding / Workflows / API keys)
│   ├── AdminOverview.tsx # system overview, tickets by status, audit
│   ├── AdminUsers.tsx    # Humans/Agents tabs, create/edit, assign project, reset password, workflow responsibilities
│   ├── OnboardingPanel.tsx # external project onboarding packages (admin only)
│   ├── AgentKeyPage.tsx  # one role agent's dedicated API key page: current key, rotate, issuance history (admin only)
│   ├── AdminApiKeys.tsx  # per-user API key management
│   └── index.css
├── server/               # Express backend (Node.js)
│   ├── index.js          # entry point, API routes
│   ├── database.js       # pg Pool, auto-creates tables on startup
│   ├── stateMachine.js   # definition-driven state machine; built-in 14 states, 21 legal transitions, role checks
│   ├── workflowExamples.js # the three example flows (spec with/without confirmation, incident), test fixtures
│   ├── tickets.js        # ticket service: create / transition / history / claim queue
│   ├── documents.js      # document service: file / list / categories / download
│   ├── projects.js       # project service (internal/external, role agents on external creation)
│   ├── workspaces.js     # Workspace service: default Workspace provisioning, membership, workflow-scoped role assignments, actor context, backfill verification
│   ├── onboarding.js     # onboarding packages: live doc from the project's chosen workflow + role definitions, project prompt bundle; agent-readable operating rules and own onboarding
│   ├── operatingRules.js # standing operating rules: the single source for the onboarding doc and the prompt bundle
│   ├── publicUrl.js      # public base URL resolution (explicit > PUBLIC_URL env > request origin > localhost default)
│   ├── logger.js         # structured JSON logging + request-id context (ticket a61209b4)
│   ├── workflows.js      # workflow service: CRUD, chosen workflow, role maps
│   ├── monitor.js        # PM stall monitor: detect stalled tickets, reminder state
│   ├── auth.js           # users, scrypt passwords, sessions, API keys, auth middleware
│   ├── admin.js          # admin overview aggregation, project assignment
│   ├── stateMachine.test.js
│   ├── tickets.test.js
│   ├── projects.test.js
│   ├── workspaces.test.js
│   ├── onboarding.test.js
│   ├── operatingRules.test.js
│   ├── publicUrl.test.js
│   ├── logger.test.js
│   ├── auth.test.js
│   ├── admin.test.js
│   ├── apikeys.test.js
│   ├── monitor.test.js
│   ├── workflows.test.js
│   ├── workflowQuickCreate.test.js
│   ├── documents.test.js
│   ├── adminNav.test.js
│   ├── viewHash.test.js
│   └── migrations.test.js
├── db/
│   └── migrations/       # schema as SQL migrations (001-046)
├── doc/
│   └── design.md         # design document (Traditional Chinese)
├── screenshots/          # README screenshots (see screenshots/README.md)
├── index.html
├── vite.config.ts
├── tsconfig.json
├── package.json
├── Startup.sh / Startup.bat
└── LICENSE
```

## Quickstart

```bash
cp .env.example .env   # fill in the PostgreSQL connection for the relay database
npm install
npm run dev            # frontend on http://localhost:8090, backend on :8890
```

Or use `./Startup.sh` (Linux/macOS) / `Startup.bat` (Windows), which frees
the frontend and backend ports and then starts the same dev servers.

The backend needs a PostgreSQL database (default name `relay`, see
`.env.example`). Creating that database is a separate deployment step and is
not done by the code in this repo; the server creates the `tickets`,
`ticket_transitions`, `users`, `sessions`, `api_keys`, `projects`,
`monitor_reminders`, `workflows`, `tasks`, `workspaces`,
`workspace_members`, `workspace_role_assignments` and
`workspace_member_removals` tables itself on startup (migrations
`db/migrations/001-046`). The `tasks` table holds the Task sub-dimension
under Tickets: leaders decompose a ticket into Tasks (Pending / In
Progress / Completed), engineers update Task statuses, and the ticket
detail and list payloads carry `task_completed` / `task_total`.

On first run the users table is empty, so the app shows a setup screen:
create the first admin account there (username, display name, password).
Setup closes permanently once any account exists — there is no default
account or password anywhere in the code.

## Deployment

- **Ports** are configurable through `.env`: `FRONTEND_PORT` (default
  8090) and `BACKEND_PORT` (default 8890). In development the Vite dev
  server proxies `/api` to the backend, so the frontend and the API share
  one origin.
- **Build** the frontend with `npm run build` (`tsc` + `vite build`,
  output in `dist/`); start the backend with `node server/index.js`
  (or `nodemon` in development via `npm run dev`). The backend reads
  `DB_HOST`, `DB_ACCOUNT`, `DB_PASSWORD` and `DB_NAME` from `.env`
  (`.env` is git-ignored and never committed).
- **Automatic restart after a backend crash:** the live service runs
  `node server/index.js` directly under systemd (`relay.service`,
  `Restart=always`, `RestartSec=5`; ticket b5149295, production build
  2026-12-08). If the backend crashes, the node process exits and
  systemd restarts the service within 5 seconds; `/api/health`
  returns 200 again. (The `npm run dev` setup — nodemon `--exitcrash`
  and concurrently `--kill-others-on-fail` — still exists for local
  development only; the live service no longer runs it.) The crash
  output and systemd's exit/restart lines all land in the journal
  (`journalctl -u relay.service`). See the design doc, ch. 41.
- **Timezone:** the server defaults to `America/Phoenix` (`TZ` in `.env`).
- **Public access:** nginx serves the production build's static files
  from `dist/` and proxies `/api/` directly to the backend on `:8890`
  (ticket b5149295; see the design doc, ch. 35). No Vite dev server
  runs and `:3000` no longer listens. The `/@fs/` and `/@id/` blocks
  and the dotfile block stay as defense in depth, returning 404.
  HTTPS is live on the VM (2026-12-13, ticket b6e3c619): a Let's
  Encrypt IP certificate (shortlived profile, ~6-day lifetime,
  auto-renewed by acme.sh via opc cron) on the 443 listener, with
  the `/.well-known/acme-challenge/` location kept reachable for
  renewal. The checked-in `deploy/nginx/relay.conf` is the source
  of truth and references certificate paths only — no key or cert
  material in the repo. OCI security list 443 ingress opened
  2026-12-13; every agent helper moved to https the same day
  (ticket ad5e67f9), so port 80 now only serves the ACME challenge
  path and 301-redirects everything else to https. No HSTS
  (short-lived IP certificate). Since 2026-12-16 (ticket ff355427)
  443 is the single external entry: the VM's other services live
  behind nginx paths on the same listener — `/webtracker/`,
  `/pgadmin/`, `/drydock/`, `/dashboard/`, `/atlas/`,
  `/tts-queue/` (the dylan-tts reverse-pull queue, proxied to
  `127.0.0.1:8892`; token auth lives in the service itself,
  ticket 61d163bd) (plus the earlier `/shop-admin/`,
  `/chargers/`, `/masks/`) — and their
  direct ports (`3001`, `3002`, `3003`, `5050`, `8000`, `8080`)
  are closed externally (firewalld / localhost docker binds).
  SSH `:22` is the documented exception; see the design doc,
  ch. 54.
- **VM-level settings (dylannet-2, not in the repo):** `/home/opc` is
  `711` and `/home/opc/relay` is `2711` (setgid + 711 — traverse only,
  no listing); `.env` stays `600`; `dist/` is `2755` with the SELinux
  context `httpd_sys_content_t` (persisted with `semanage fcontext`,
  so a rebuild's new files inherit the context — verified by the
  2026-12-08 rebuild and a file-creation check, ticket b5149295). The
  firewall (firewalld public zone) opens only `80`/`443` plus SSH;
  `3000` stays closed and `3001`/`3002`/`3003`/`5050`/`8080` were
  removed 2026-12-16 when those services moved behind nginx paths
  (ticket ff355427; Docker-published ports `3001`/`5050`/`8000`
  are bound to `127.0.0.1` in their compose files).

## Logging

Structured JSON logging (ticket a61209b4, P1; design doc ch. 60).
The backend writes one JSON object per line to stdout (`info`) /
stderr (`warn`, `error`) via `server/logger.js`; journald stays
the sink (`journalctl -u relay.service`), with no log shipping or
extra infrastructure. Every line carries `ts` (ISO 8601 UTC),
`level`, `source` (module name), `service` (`relay-api`),
`request_id` (the current request's id, or `null` outside a
request) and `msg`, plus allowlisted extras only — callers pass
explicit fields, there is no free-form object dumping, and keys
matching secret patterns (`key`, `token`, `password`,
`authorization`, `cookie`, `secret`) are dropped as defense in
depth. `console.*` is banned in server code outside `logger.js`
and tests (a test asserts it).

- **Request id:** nginx generates `$request_id` and passes it to
  the backend as `X-Request-Id` on the `/api/` location
  (`deploy/nginx/relay.conf`); the backend honors a well-formed
  incoming id (bounded length/charset, otherwise it generates a
  UUID — direct-to-API requests included), echoes it in the
  `X-Request-Id` response header, and carries it through
  `AsyncLocalStorage` so every log line in the request includes
  it. The nginx `/api/` access log
  (`/var/log/nginx/relay-api.access.log`, format
  `relay_api_combined`) ends each line with the same
  `request_id=...`, so one request traces across the nginx and
  API logs by that id. Other proxied services keep their default
  logging.
- **Access line:** one per API request — `method`, `path` (path
  only, never the query string), `status`, `duration_ms`,
  `request_id`. Client-aborted requests are logged too (the line
  fires on response finish or socket close, exactly once).
- **Errors:** an Express error handler (after the JSON parser and
  at the end of the app) answers malformed JSON with 400,
  oversized bodies with 413 and anything else with 500 — always
  JSON, never Express's default HTML stack page — and logs one
  JSON error line (generic `msg` + error name/code).
- **Never logged:** query strings, headers, request bodies, SQL
  text or parameters, row data, API keys, passwords or session
  tokens. Error lines carry the error name/code and, only when
  it cannot embed values, the message: coded (pg) errors log
  name + SQLSTATE code with a generic `msg`, because pg messages
  and details can embed row values.
- **Database:** the pg pool sets `application_name` to
  `relay-api`, so Relay's connections are identifiable in
  `pg_stat_activity`.

## Layout

- **Left sidebar:** a sidebar holds the module navigation —
  Dashboard, Tickets, New ticket, Documents, Projects (PM or Admin only)
  and Admin (admin only) — plus a project filter, the
  signed-in user's name, username and role badges, and Log out. Tickets is an expandable group
  with two sub-pages, All tickets and Gantt; the group stays active on
  either sub-page and while a ticket detail is open. Admin is likewise an
  expandable group with five sub-pages — Overview, Users, Onboarding,
  Workflows and API keys — switched from the sidebar; the Admin page itself has no
  tab switcher. The active module is
  highlighted. A collapse toggle shrinks the sidebar to a 60px icon rail;
  on narrow screens (≤720px) the sidebar is hidden by default and opens
  as an overlay drawer from a hamburger button (tap the scrim or the
  close button to dismiss it). On mobile the ticket list becomes cards,
  the Gantt timeline scrolls horizontally with a sticky label column,
  and detail pages and forms stack in a single column. The workflow
  editor tables become cards below 700px, with a scrollable section tab
  row, a sticky Save/Cancel bar at the bottom, and 44px / 16px controls;
  the hamburger button lives in the title bar. See the design doc,
  ch. 31.
- **Module views:** one module is shown at a time. The Dashboard is the
  default view; Tickets holds the ticket list (All tickets sub-page, with
  the Claimable queue tab and the project filter) and the Gantt timeline
  (Gantt sub-page), and the ticket creation entry; New ticket is the
  create form; Documents is the filing cabinet for the platform's
  documents (see [Documents](#documents)); Projects is the project list; Workflows is the workflow
  manager (see [Workflows](#workflows)); Admin is the admin area (see [Admin](#admin)).
- **Ticket detail is its own view:** clicking a ticket (from the list, a
  Gantt bar or the claimable queue) opens the detail view with its full
  transition history and handoff notes; a back link returns to the
  Tickets sub-page it came from. The detail reads top-down in a main
  column — description first, latest handoff as a callout, the move as
  target buttons, history — with the ticket facts and the PM project
  form in a right rail; people show as names (resolved from the public
  user directory, `GET /api/users`), and history rows expand for reason
  and handoff.
- **URL-hash routing:** every view has a URL hash (`#/dashboard`,
  `#/tickets/list`, `#/tickets/gantt`, `#/new`, `#/documents`, `#/projects`,
  `#/admin/overview|users|workflows|keys`, `#/ticket/<id>`), so refresh
  and a pasted link land on the same sub-page, and Back/Forward step
  through views. The hash is not a permission — a non-admin opening an
  Admin hash is gated back to Dashboard. The queue tab and the project
  filter are not in the hash: refresh resets them to their defaults.

## Theme

The UI has two themes, light and dark. A toggle button in the title
bar (beside the hamburger) switches the whole UI between them; the
choice persists across reloads in localStorage (`relay_theme`) and
follows the system `prefers-color-scheme` on first visit. All pages
render through theme CSS variables in `src/index.css` (`:root` for
light, `[data-theme='dark']` for dark), including state tint variables
for status colours (amber, green, red, blue) so text stays readable on
tinted backgrounds in both themes. The sidebar stays dark in both
themes (light `#0f2a3d`, dark `#0b1a26`). Theme work: toggle button
(ticket 265f984a), tint variables (ticket 5ac8689c), and the colour
conversion of Admin, Dashboard, Tickets list, Ticket detail, Gantt,
Projects, Documents and the title bar (tickets bcfc2250, afa29133,
b73fac07, 7a9f8898, cd4d406c, 68d017d9, 9719ee35, 8b25e589, e01284ca,
4fb116a5, 1e248c03, 0648c61d, 5d67f208, 2a55707b, a1efa937, bc7cd7aa).
See the design doc, ch. 37.

## Tests

```bash
npm test
```

Tests run with plain Node (`node:assert/strict`, no test framework) and do
not need a live database: the state machine is tested directly, and the
ticket service is tested against an in-memory fake implementing the same
`query()` interface as the real `pg` pool. The PM stall monitor is tested
the same way, with controlled clocks for the 30-minute stall rule and
the 15-minute reminder cycle. The workflow service is tested the same
way, including the three-layer role-map fallback and the delete rules.
Custom workflow definitions are covered too: the three example flows
are walked end to end (including the backward move), the definition
validator's rules are tested case by case, and the migration files
(001-046) are checked statically, including the Workspace schema and
backfill guards in 036, the removal tombstones in 038, and the
merged/archived project columns and handoff link in 039, the story_editor role CHECK widenings in 043-045, and the waiting result CHECK widening in 046. The document service is tested the
same way, including the filename slug, the project scope rules, the
project ownership (project_id stored and returned, the list filters by
project, unassigned documents show as Unassigned, the agent upload
accepts an omitted project_id) and the download filename. Document ticket payloads are tested too — the Implement
payload is locked byte-identical and the Not OK re-planning payload carries
the reason and a link back to the source document, and the Implement
ticket inherits the document's project — and document rendering
is covered (type detection from title extension and content, Markdown
rendering with raw HTML escaped, the sandbox flag). Gantt helpers are
covered as pure functions: search filtering, status-chip counts,
grouping, the zoom window, and the 6-hour stalled rule. The users
split is tested too: the migration backfill, agent password-login
rejection, human key creation and authentication rejection, external
project creation (one agent per flow role, with keys and onboarding
packages, rolled back when a role has no free username), the
onboarding document regenerating from a live workflow edit, and the
project prompt bundle (whole project context, base-URL resolution,
no token in the bundle).

966 tests in total: state machine 26, tickets 135, tasks 13, projects 53, workspaces 44, onboarding 62, agent-readable operating rules 14, public base URL 5, logger 11, auth 44,
admin 11, API keys 14, monitor 23, workflows 47, quick-create builder 12, documents 43, document tickets 16, document render 18, gantt helpers 37, admin nav 5, view hash 9, migrations 66, role lists 7, title bar 11, dashboard redesign 22, ticket detail redesign 20, projects redesign 27, tickets list redesign 29, workflows redesign 15, admin API keys redesign 12, documents redesign 23, workflow editor mobile redesign 17, workflow duplicate 12, repo guard 4, nginx allowlist 11, admin users 3, theme tints 12, new ticket redesign 12, admin overview redesign 10, admin users redesign 11.

## Accounts & authentication

- **Accounts:** one account, one username (case-insensitive, unique), a
  display name, and one or more roles. Roles are `pm`, `leader`,
  `engineer`, `reviewer`, `tester`, `deployer`, `ui_ux`, `video_producer`, `story_editor`, `planner`, `worker`, `reporter`, plus `guest`
  (read-only, with the PM's visibility) and `admin` for account
  management. The `video_producer` role finds matching images online, assembles them into a video, and adds subtitles; it owns the editing step (YouTube Video Production project, ticket de601e61). The `story_editor` role owns story framing and narrative polish states (YouTube flow v2, ticket e599f389); it is a distinct workflow role and slot — initially the PM doubles in it, and partner Workspaces stay pinned to flow v1 (nine slots) until flow v2 is published and the pin upgraded, when the default Workspace gains the tenth slot. Publishing flow v2, upgrading the pin, and creating/provisioning the story_editor agent and key are admin-session steps for Dylan, not API-key actions. An account may hold several roles at once — for example
  `engineer` + `reviewer`, matching the design doc's rule that one person
  may wear several hats but never review, test or deploy their own work.
  Deactivated accounts cannot log in, and their sessions stop working
  immediately. Every account also has a kind, `human` or `agent`:
  humans log in with a password, agents have no password and
  authenticate with an API key (see [Users split](#users-split-humans-and-agents)).
  Accounts with a key backfill to `agent` when the split is applied; an
  admin corrects a wrong kind in the Users screen.
- **Passwords:** hashed with Node's built-in `crypto.scrypt` and a
  per-user random salt (`scrypt$<salt>$<hash>`); no hashing dependency.
  Minimum 8 characters. Only hashes are stored, never plaintext.
- **Sessions:** `POST /api/auth/login` returns an opaque bearer token
  valid for 7 days. The client sends `Authorization: Bearer <token>`; the
  server checks the token, its expiry, and the account's active flag on
  every request. `POST /api/auth/logout` deletes the session.
  `GET /api/auth/me` returns the current account and its roles.
- **First-run setup:** `GET /api/auth/status` reports
  `{ "setup_required": true }` while the users table is empty. Then
  `POST /api/auth/setup` creates the first admin (roles `admin` + `pm`,
  so the account can open tickets immediately). Once any account exists,
  setup returns 403.
- **Admin:** accounts holding the `admin` role manage users and API keys
  from the Admin area (see [Admin](#admin)) and view the system
  overview (`GET /api/admin/overview`: user count and list without
  password hashes, ticket counts by status plus
  `tickets.terminalStatuses` — the sorted status codes that are
  terminal for the visible tickets: the built-in terminals and the
  universal `cancelled` are always named, plus terminal codes read
  from the visible tickets' pinned workflow definitions (ticket
  9d47da27), which the Admin Overview bars use for their Active/Done
  grouping — total transition count, the 10 most recent audit
  entries, database health). The last active admin
  cannot be deactivated or stripped of the admin role — and cannot be
  removed either. An admin can remove any other account
  (`DELETE /api/admin/users/:id`): in one transaction it unassigns the
  account's in-progress tickets (back to the Claimable queue), revokes
  all of its API keys, ends all of its sessions, and deletes the row;
  the audit history keeps the removed id. Removal is refused for the
  signed-in admin themself (403 `cannot_delete_self`), for the last
  active admin (409 `last_admin`), and for an unknown account (404
  `user_not_found`); in-progress tickets do not block it. Admin does
  **not** bypass workflow role checks: to move a ticket, the admin's
  account must hold the role that transition requires, like anyone else.

## Agent access

- **API keys:** an admin issues a key for an agent account from the Admin
  panel (per account: list, create, revoke). A key looks like
  `rl_` + 32 random hex characters and is sent as the `X-API-Key`
  header. Only a scrypt hash of the key is stored; the full key is shown
  exactly once, when it is created, and is never logged. Keys are
  agent-only: creating a key for a human account is refused, and a key
  whose account is human does not authenticate. A key inherits
  its account's roles and is subject to exactly the same role checks,
  self-work check and audit rules as a password session. Managing keys
  is the exception: creating, listing, rotating or revoking a key — or
  viewing key metadata — is a platform operation that requires a
  signed-in admin session (ticket 1640fa7e). An API key answers 403
  `session_required` on every manage-key path whatever roles its owner
  holds, so an admin-role key cannot mint further keys. The same gate
  covers the other credential-issuing paths — creating a user,
  resetting a password, and flipping a project to external (which
  provisions role agents with shown-once keys) — so a key cannot
  obtain a session or harvest fresh keys that way either; refusals
  are logged with error code, path and actor id, never a secret. A
  signed-in non-admin answers 403 `wrong_role`, and Workspace key
  issue/revoke stays with the session manager gate (ch. 48). Admin
  routes that issue no credentials (overview, role/kind/active
  edits, account removal, project assignment, keyless
  pre-provisioning) remain role-gated only; the seal covers
  credential issuance, not every admin action (ch. 55). Revoking a key (or deactivating its account) makes it
  stop working immediately. Last use is recorded per key. Who issued or
  rotated each key is recorded too (`created_by`, ticket 46af7899,
  migration 032) and shown as an 'Issued by' column on both the Admin
  API keys page and the dedicated per-agent key page (the issuing or
  rotating admin's display name; keys issued before migration 032 show
  'unknown', and if the issuing admin's account is later deleted the
  value degrades to 'unknown' instead of blocking the deletion).
- **Claim queue:** `GET /api/queue` returns the tickets the caller can
  currently pick up, each with the transition they would take next. Any
  non-terminal state except the two clarification states is claimable
  while its assignee is null: a ticket in `requirement` waits for a
  leader, a ticket in `pending_dev` waits for an engineer, an unassigned
  ticket in `in_dev` waits for an engineer to claim it in place, and so
  on. A ticket already in progress is not claimable while it
  has an owner; if its owner was removed, it returns to the queue and
  the role for its state can claim it in place with
  `POST /api/tickets/:id/claim` (the next step is a `pickup` whose
  destination is the ticket's current state). Picking up a ticket
  records the engineer as its developer (`developer_id`, ticket
  b6fdf0c2, migration 033 backfills it from the pickup history): a
  ticket sent back for rework is reassigned to that developer instead
  of the queue, and the self-work check — nobody reviews, tests or
  deploys their own work — now fires for Default-workflow tickets
  because the developer is recorded. The Leader's return of a
  `pending_dev` ticket to `decomposing` is the exception: it goes back
  to the Leader's queue unassigned. A pickup through
  `POST /api/tickets/:id/transitions` on a ticket assigned to someone
  else is refused 409 `already_assigned`, the same as the claim
  endpoint (ticket c6c5a61f): when a ticket is assigned, only its
  assignee may pick it up; an unassigned ticket may be picked up by
  any eligible actor, and the same actor may pick up their own claimed
  ticket. Two callers sharing one account are indistinguishable to the
  platform (the chat-side Engineer and the Engineer service share the
  engineer account), so a same-account pickup is not blocked — the
  guard there is process: never chain claim and transition in one
  command without checking the claim result; a 409 means stop.
  Clarification and
  terminal tickets are never claimable. Done is a bucket, not a state
  name (ticket 9d47da27): a ticket in any terminal state of its own
  pinned workflow definition — `published`, `feedback`, `done`,
  `delivered`, `cancelled` — counts as Done in the Done tab, the
  status-group chips and grouping, tab and group counts, Dashboard
  buckets, the Admin Overview bars, and the Gantt (bar ends at
  `updated_at`, never stalled),
  while its badge keeps the actual state label. Done also has one
  colour (ticket e54fb591): every non-cancelled terminal state
  renders in the delivered green `#1d6b3c` on status dots, Gantt
  bars, and Admin Overview bars, and its badge shares the delivered
  badge tint, so Published and Feedback look Done next to Delivered
  while keeping their labels; `cancelled` keeps its grey `#9aa7b1`,
  distinct from Done, and active states keep their own colours.
  `cancelled` is
  terminal in every workflow even when unlisted; legacy tickets
  without a workflow follow the built-in flow. List rows carry a
  server-computed `is_terminal` flag judged against the pinned
  definition, and `GET /api/tickets?status=__terminal__` is the Done
  filter (resolved per ticket server-side, unioned with any plain
  statuses in the same parameter) — never a hard-coded
  `delivered,cancelled` list. The same rule governs dependency
  satisfaction, the stall monitor, account removal (terminal tickets
  keep their assignee; only non-terminal ones return to the queue),
  prototype implementation badges (any non-cancelled terminal state
  is Implemented; cancelled clears the badge), and the plan lock
  (a terminal ticket's plan cannot change). One exception (ch. 40, ticket
  d9f355b4): a ticket whose dependencies are unmet or whose files
  overlap with an in-progress ticket still appears in the queue, but
  cannot be claimed until its dependencies have reached a terminal state and no
  in-progress ticket overlaps its files. Claiming a blocked ticket is
  refused with a structured reason: 403 `dependency_unmet` when a
  dependency has not reached a terminal state of its own workflow
  (`delivered` in the built-in flow, `reported`/`false_positive` in Red
  Team Operations; `cancelled` is terminal everywhere; a missing
  dependency is unmet), and 403 `file_conflict` when the ticket's files
  overlap an in-progress ticket (`in_dev`, `in_review` or `in_test`).
  Both responses are human-readable and carry a `blocking` array naming
  the blocking tickets and files. The same checks also run on a pickup
  made through `POST /api/tickets/:id/transitions` (ticket 09495bf3):
  picking up a blocked ticket that way is refused with the same 403
  `dependency_unmet` / `file_conflict` and `blocking` array, and the attempt
  writes no history row (ticket a0767724), and the detail page shows the
  blocked reason for a transitions pickup too. A second exception (ch. 18, ticket
  474f772a): a claim carries the onboarding version the agent last read
  (`onboarding_version` in the claim body), and an agent holding a stale
  copy cannot claim new work — 403 `onboarding_stale`, carrying the
  current version so the agent re-fetches and retries. An agent that
  never recorded a version is grandfathered, not blocked. Transitions
  accept the same optional version and record it when it matches the
  current one, but never block mid-work. The frontend has a Claimable tab
  for this queue. The tab is not redundant with the status tabs: a status
  tab lists every ticket in that state, while Claimable lists only the
  tickets the caller can claim by role (merged across roles for
  multi-role accounts), each with its next transition.
- **Agent assignment:** an admin assigns an agent account to one project
  from the Admin panel (per account: a project dropdown, or unassigned).
  Assignment is per account; an API key inherits its account's
  assignment, so the scope applies whether the agent logs in with a
  session or a key. An assigned account's queue (`GET /api/queue`) and
  ticket list (`GET /api/tickets`) only return that project's tickets,
  whatever project filter it passes, and a transition on another
  project's ticket is rejected server-side (403 `out_of_scope`; no history
  row is written for the refusal, ticket a0767724). The same scope covers
  reading a ticket:
  `GET /api/tickets/:id` and `GET /api/tickets/:id/transitions` on
  another project's ticket return 403 `out_of_scope`, audited as a
  rejected read. An unassigned account sees all projects, as
  before. v1 assigns one project per agent; multi-project assignment is
  out of scope.
- **Handoff notes:** the two trial handoffs — `decomposing` →
  `pending_dev` and `in_dev` → `pending_review` — require a non-empty
  `handoff` note in the transition request (missing or blank → 400
  `handoff_required`). On every other transition a handoff note is
  optional and is stored when given. The note is returned with the ticket
  history and shown in the ticket detail view, next to the path for
  judging it: if the handoff is not enough to proceed, the next role
  sends the ticket back to `needs_clarification` with a specific
  question. A missing required reason or handoff note is a validation
  error (400); a wrong role, illegal transition or self-work attempt is
  an authorization error (403). Neither writes a history row
  (ticket a0767724): the error response carries the reason.
- **Waiting condition:** a ticket can declare who or what it waits
  for, orthogonal to its status: `waiting_on` is `agent` (another
  agent or role must act), `dylan` (the human owner must decide or
  act) or `external` (outside Relay entirely); `null` means not
  waiting on anything in particular. A `waiting_reason` is required
  whenever `waiting_on` is set, and `waiting_since` stamps the
  set/change so the UI can show the duration. Set or clear it with
  `PATCH /api/tickets/:id/waiting` (`{ waiting_on, reason }`, or
  `waiting_on: null` to clear) — authorized for the assignee, the
  role owning the current state, the PM and the Leader, with the
  usual Workspace 404 for tickets the caller cannot see — or carry
  `waiting_on` + `waiting_reason` in a transition payload to set it
  atomically with the move. Any status transition clears the
  condition unless the payload sets a new one; a claim clears it; a
  terminal ticket never carries one, so the badge can never go
  stale. Every set/change/clear writes a history row with
  `result: 'waiting'` (migration 046) — audit, not a move, so the
  stall monitor's clock ignores it; re-setting the identical
  condition is a no-op. The list
  filters with `?waiting_on=agent|dylan|external|none`, the ticket
  list and detail show a `Waiting: Dylan/Agent/External` badge with
  duration (the status badge is unchanged), and the detail page
  carries the set/clear control. A workflow definition may mark a
  transition `requiresWaiting`, making the payload mandatory for
  that move; the flag is authorable in the workflow editor
  ("Waiting required" toggle, ticket 2678b0e6) and preserved
  through create, update, publish and version snapshots, while
  definitions stored without it read as false. The platform
  default forces nothing (design doc ch. 56).
- **Per-transition actor role:** a workflow transition may carry an
  explicit `actorRole` — the only role that may perform that one
  transition, ahead of the from-state's derived role — so a skip
  transition out of an engineer-owned state can be PM-only (the
  YouTube flow v2 skips). Absent or `null` keeps the derived
  source-state role exactly (backward/return transitions keep their
  designer-set role as before). The workflow editor sets it with the
  "Actor role" selector beside the reason/handoff/waiting toggles
  ("Source state role (default)" clears it); validation rejects a
  value that is not a workflow role instead of dropping it, and the
  field survives create, update, publish and version snapshots, so a
  ticket enforces the rules of the version it was created under.
  Enforcement is server-side (`403 wrong_role` naming the required
  role, history records the role exercised); a pickup performed
  through the transitions endpoint is governed like any transition,
  while the in-place claim endpoint keeps its state-owner rule. An
  `actorRole` no state owner covers still gets a provisioned slot.
  No migration; existing workflows and snapshots are unchanged
  (design doc ch. 57).
- **Gate history:** a workflow transition may carry
  `requiresHistory` — a list of `{from, to}` gate pairs that must
  appear in the ticket's applied transition history before the
  move may execute, so a publish cannot skip review even through
  a skip transition. A gate pass counts only after the most
  recent return/backward move: work sent back and changed must
  pass the gate again, a stale pre-return pass does not satisfy
  it. A refused move is `409 gate_not_passed` naming the first
  missing gate (also as the structured `missingGate` field), with
  no history row and the state unchanged; the check runs after
  the role/reason/handoff/waiting checks, so an unauthorized
  caller learns nothing about gates. The workflow editor sets
  gates with the "Gate history required" column beside the
  Actor role selector and the toggles (pick gate pairs from the
  defined transitions, add/remove chips); validation rejects a
  pair naming an undefined state, a loop, or more than 10 gates
  instead of dropping it, and the field survives create, update,
  publish and version snapshots, so a ticket enforces the gates
  of the version it was created under and in-flight tickets on
  older snapshots are unaffected. Absent or empty is ungated,
  exactly as before; Cancel stays the implicit PM-only rule.
  Applying it to the live YouTube definition (publish + pin
  upgrade, `upload -> published` gated on the review passes) is
  a PM admin-editor step after delivery, not part of this change.
  No migration (ticket 443c1ca1, design doc ch. 58).
- **PM monitor:** the PM duty agent polls `GET /api/monitor/stalled`
  every 15 minutes for tickets stuck in a working state (or
  `needs_clarification`) with no transition for over 30 minutes. The
  server detects the stall, keeps the reminder count and the escalation
  flag, and tells the agent who to remind and what would unblock the
  ticket; the agent sends the reminder and records it with
  `POST /api/monitor/stalled/:id/reminded`, and escalates to the main
  chat after 3 reminders with `POST /api/monitor/stalled/:id/escalated`.
  At most one reminder per ticket per 15-minute cycle. The server has
  no channel to the chat rooms, so it never sends a message itself.
  A ticket waiting on Dylan (`waiting_on: 'dylan'`) is never
  stalled — it is blocked on the owner, and reminding an agent only
  creates noise; waiting on an agent or something external still
  surfaces after the usual threshold, labelled with `waiting_on`,
  `waiting_reason`, `waiting_since` and `waiting_minutes`. No
  waiting condition keeps the original behavior exactly.

## Users split (humans and agents)

- **Kind:** every account is `human` or `agent` (migration 019).
  Humans log in with a password; agents have no password and
  authenticate with an API key. Password login rejects agent accounts
  with the same generic error as a wrong password; key creation and
  key authentication reject human accounts. Existing accounts backfill
  to `agent` when they already have an API key, otherwise `human`; an
  admin corrects a wrong kind in the Edit form (human → agent clears
  the password and revokes sessions; agent → human leaves the password
  empty until an admin resets it).
- **Users screen:** the Admin Users page splits into Humans and Agents
  subtabs. Humans show username, display name, roles, project and
  active, with Edit, Project, Reset password, Remove and
  Responsibilities; they have no key actions and no key column. Agents
  show username, role, project, API key status, last seen and chat room,
  with Edit, Keys, Project, Deactivate, Remove and Responsibilities;
  they have no password actions. Edit is a dark button, Reset password
  renders amber and Deactivate red, and Active is a green / grey status
  pill instead of Yes/No. The edit, assign, reset, responsibilities and
  remove panels open as a detail row under the clicked user, with the
  user's name in the heading, and only one panel is open at a time.
  Remove is a danger-styled link on
  every row (hidden on the signed-in admin's own row) with a two-step
  confirm panel stating what removal does (see [Accounts &
  authentication](#accounts--authentication)). Creating an account
  opens from the title bar ("+ New human" / "+ New agent", following
  the active tab); creating a human takes a password (min 8 characters)
  and role checkboxes, creating an agent takes a username, one or more
  workflow roles (checkboxes) and a project (internal projects only, or
  assign later), and roles are grouped Workflow / System in both forms.
  Creating an agent returns its first API key exactly once, in a notice
  banner with a Copy button — the banner warns the key is lost for good
  on tab switch or leaving, and switching tabs while it is on screen
  waits for confirmation. Last seen reuses `api_keys.last_used_at`; an
  agent with an active key that was never used shows an amber "Never
  used" pill. The chat room is a
  display label derived from role + project (`"<Project> <Role>"`) —
  Relay has no chat system.
- **Onboarding package:** admin-only, on the Admin Onboarding sub-page
  (`GET /api/admin/projects/:id/onboarding/:role`). Per role agent it
  shows a live onboarding document generated from the project's
  current workflow and role definitions (with a generated-at timestamp
  and a Regenerate action that re-reads the live definitions — after a
  workflow edit, Regenerate shows the new definition), the project
  prompt bundle (the whole project context — purpose, workflow, roles,
  rules, how agents communicate, and how to connect — in one shareable document, same bundle
  for every role agent), and the chat-room recommendation — plus a link
  to the agent's dedicated API key page. The document and the bundle
  carry a **Version** line: the first 12 hex characters of the SHA-256
  fingerprint of the workflow definition, the operating rules, and the
  project (ticket 474f772a) — any workflow, rules, or project change
  changes the version, so the claim gate can tell a stale copy from a
  fresh one. The view shows no key material
  at all: the document and the bundle never contain a token, and the
  masked key is not displayed here. Each project also carries an
  **onboarding mode** (ticket 20559c3f, migration 030, default
  `platform`): `platform` is the shown-once key flow, `one-agent` is
  the split-chatroom flow — the document gains a "One-agent mode
  (split chatrooms)" section (announcement, chatroom switch, key
  handoff, store, verify, confirm) and the bundle's key-source
  sentences switch to the chatroom handoff, while every other section
  stays identical; the package response carries a `mode` field. The
  version fingerprint does not include the mode. An Admin flips the
  mode from the Projects panel (next to the type control) or via
  `PATCH /api/projects/:id`; a mode change creates no agents and
  issues no key. Role agents for one-agent mode are pre-provisioned
  without a key via `POST /api/admin/projects/:id/agents` (admin
  only, external projects only, one active agent per role); the key
  is minted later on the agent's key page and Dylan hands it over in
  the chatroom. See the design doc, ch. 18 and
  ch. 20.
- **Agent-readable rules and own onboarding:** any authenticated role
  agent may also read the live operating rules (`GET
  /api/operating-rules` — the work-mode rules, the standing rules, and the
  communication rules, ids and text exactly as in `server/operatingRules.js`) and its own
  onboarding package (`GET /api/projects/:id/onboarding/:role` — the
  same live document and prompt bundle as the admin endpoint, but
  scoped to the caller's own project and a role it holds, and with no
  key data of any kind: not the full key, not a masked prefix, not a
  hash; another project or another role is 403). The admin endpoint
  is unchanged. One standing rule to note is `leader-decomposition-plan`
  (ch. 40): when the Leader decomposes a requirement into sub-tasks it
  must set `depends_on` and `files` on each sub-task — sub-tasks whose
  file lists do not overlap may run in parallel, overlapping ones must
  be sequential (the later one `depends_on` the earlier one). There is
  no new status: a blocked ticket stays in `pending_dev` and is simply
  unclaimable. See the design doc, ch. 18. Another is
  `interactive-evidence` (ticket ef4d2c6e, ch. 61): interactive/UI
  tickets require real-path click evidence — click-through on the
  actual served origin including in-app/SPA navigation to the
  feature, the target device/browser where relevant, and
  clipboard/permission paths where the feature uses them. Static
  grep, build success and HTML existence are never functional pass
  evidence; a known-unverified item is never presented to Dylan
  for first test (the tester verifies first, or escalates the
  blocker with an alternative verification proposal), and missing
  evidence means the ticket is returned. The Default workflow's
  `pending_review`/`in_review` responsibilities require checking
  that evidence plan/results, `pending_test` requires planning
  the click-through (served origin, SPA navigation, target
  device/browser, clipboard/permission paths), `in_test` requires
  performing it and attaching the filled checklist, and a tester acceptance checklist
  template (path taken incl. SPA navigation, device/browser,
  actions clicked, observed result, evidence, unverified items)
  is rendered from `server/operatingRules.js` into the tester
  onboarding document and the project prompt bundle.

## Admin

The Admin area is only visible to accounts holding the `admin` role. It
is split into five sub-pages, switched from the sidebar Admin group
(defaulting to Overview); the shell owns the shared data load, and
each sub-page owns its own form state and handlers.

- **Overview:** a health strip on top — Database as a status pill
  (green OK / red UNREACHABLE), Users / Tickets / Transitions stat
  cards, and a "Needs attention" card naming the current problem
  (database down, tickets waiting on clarification, or a rejected
  transition in the recent audit; "Nothing needs attention." when
  clear) — then tickets by status as grouped proportional bars
  (Active / Done groups, including custom workflow statuses present
  in the counts; terminal statuses from the visible tickets' pinned
  workflow definitions — for example `published` and `feedback` —
  group under Done instead of Active (ticket 9d47da27). A bare status
  count carries no workflow, so a code that is terminal in one
  visible pinned definition groups as Done in these bars even if
  another workflow keeps that code active; per-ticket surfaces use
  the `is_terminal` flag instead. Zero-count states sit behind a
  "Show empty states" toggle; clarification states amber with a
  warning mark when they hold tickets; clicking a status row opens
  the Tickets list filtered to that status), an Onboarding sync section (ticket 474f772a:
  per project the current onboarding version, the agents whose recorded
  version is stale, and the stale / current / never-recorded counts —
  an agent that never recorded a version is listed as never-recorded,
  not stale), and the most recent audit entries with the
  actor's display name (short id fallback) plus result chips (All /
  Applied / Rejected) and a role select.
- **Users:** Humans / Agents subtabs (see [Users split](#users-split-humans-and-agents)):
  a toolbar with search (username or display name) and role and
  project filters over the loaded users, with a "Showing N of M"
  count; the create form sits behind a "+ New human / + New agent"
  button in the title bar (closed by default; the label follows the
  active tab); user list with edit (display name, roles, kind, active
  flag), project assignment (the Agent assignment dropdown, or
  unassigned), password reset (which revokes that user's sessions;
  refused for agent accounts) and removal (see [Accounts &
  authentication](#accounts--authentication)); the edit, assign,
  reset, responsibilities and remove panels open as a detail row under
  the clicked user, one at a time. Switching tabs while a fresh agent
  API key is on screen waits for confirmation, so the one-time key is
  never lost silently.
- **Onboarding:** onboarding packages for external projects, per role
  agent — live onboarding document with Regenerate, project prompt bundle,
  and the chat-room recommendation, plus a link to the agent's dedicated
  API key page (see [Users split](#users-split-humans-and-agents)). The panel lists the roles of the project's active workflow, and the API serves a package only for a role in that workflow — a role outside it gets 404 `agent_not_found`, even when an agent account holds that role. API key handling lives only on the dedicated key page (`#/admin/onboarding/keys/<projectId>/<workflowId>/<role>`; the legacy `#/admin/onboarding/keys/<projectId>/<role>` still works): current key status, rotate with two-step confirmation (the fresh key is shown once with a copy button; the old key stops working immediately), and the issuance history of every key the agent ever had. A role shared by several included workflows (e.g. PM in Topic Selection and Video Production) has a different slot agent per workflow, so the page addresses the exact workflow — the onboarding link carries the selected workflow, a legacy link for a shared role asks the admin to choose before showing or rotating anything, and the page names the workflow and agent before any rotate. The onboarding view itself shows no key material.
- **Workflows:** the workflow list shows each workflow as a flow strip
  (state chips joined by →, terminal states green, "+N more" past
  five), the projects it is active for and how many tickets use it,
  with one line naming every project's choice at once; creating a
  workflow is a "+ New workflow" button in the title bar, and the editor
  is a separate card below the list with section navigation (Basics /
  Start from / States / Transitions / Roles) marking problem sections,
  a read-only flow preview, and validation grouped by section (see
  [Workflows](#workflows) and the design doc, ch. 28). Creating,
  editing, duplicating, deleting and setting the active workflow are
  admin-only.
- **API keys:** API key management with an overview strip (total / active / revoked / never used across all
  accounts, from `GET /api/admin/api-keys`, prefixes only), agents first in the user picker with search,
  All / Active / Never used / Revoked filter chips, and status pills (Active green, Revoked grey, Never used
  amber for active keys with no last use). Creating a key shows it once in an amber panel with a Copy button
  and an "I have saved this key" confirmation — the panel only closes on confirm, and switching users or
  closing with an unsaved key warns first. Revoking asks inline first. Each key row also shows an 'Issued by'
  column with the display name of the admin who issued or rotated it ('unknown' for keys issued before
  migration 032 or whose issuer was deleted, ticket 46af7899). The Users table's Keys button jumps
  here with that user pre-selected. See the design doc, ch. 29.

## Projects

- **Project list:** projects are cards, not a table — name + Internal/External badge, one-line description + workflow, and labelled ticket/agent counts with an amber waiting/stalled signal when either is above zero. A search box filters by name with an "N of M projects" count. Clicking a card filters the ticket list to that project. The create form is hidden behind a "+ New project" button in the title bar and opens as a panel on the same page; Cancel closes it without creating anything. The waiting/stalled signals are computed client-side from the unfiltered ticket load (the same source as the Dashboard counts): waiting is the pending bucket, stalled is the 6-hour working-state rule. See the design doc, ch. 24.
- **Project types:** a project is `internal` (ours, the default) or
  `external` (a client project). Creating an external project
  auto-creates one role agent per role in the configured flow —
  username `<project-slug>-<role>`, each with its own API key and
  onboarding package — in a single transaction; for the default flow
  that is six agents (leader, pm, engineer, reviewer, tester,
  deployer). The type is picked as one of two cards (Internal /
  External) and an external creation previews the role agents as
  username chips. The full keys are shown once, in a distinct green
  success panel with a Copy button per key (the form is not visible at
  the same time); Done closes the panel. Creating an internal project
  creates no agents. An admin may change a project's type afterwards
  (ticket e21dda61): the project card carries a change control with a
  confirmation step, and `PATCH /api/projects/:id` does the same from
  the API. Flipping to external provisions the role agents the project
  is still missing — same roles, same username scheme, keys shown once
  in the same success panel — and never duplicates an active agent or
  re-issues a key; flipping to internal keeps the agents and their
  keys and only stops external onboarding (both onboarding endpoints
  answer `not_external` while the project is internal). Flipping to
  the same type is a no-op. A role whose only agent is deactivated
  counts as missing — the deactivated agent's key is dead — so the
  flip provisions a fresh agent with a new one-time key for that role
  (the old agent stays deactivated; the flip never reactivates it).
  See the design doc, ch. 18.
- **YouTube Video Production project:** a new external project (ticket c6bf9e9a) with a dedicated 7-state workflow (see the Workflows section). Six role agents are auto-provisioned — pm, engineer, video_producer, reviewer, ui_ux, deployer — where the YouTube producer / scriptwriter / designer / publisher map to pm / engineer / ui_ux / deployer. Dylan (admin) creates the project via the Admin UI; the six API keys are shown once at creation. See the design doc, ch. 44.
- **Workspaces:** a Project is a flow template that can hold multiple
  Workspaces (ticket f9f34724, S1 of the Workspace chain). Every
  Project has exactly one default Workspace — created in the same
  transaction as the Project, and backfilled by migration 036 for
  existing Projects, inheriting their tickets, documents, project
  agents and key scope; NULL-project tickets/documents stay
  legacy-unscoped. Human admins are members of every default
  Workspace; role permissions are workflow-scoped assignments
  (workspace + workflow + user + role), so the same role in two
  workflows is two assignments that never substitute for each other.
  Provisioned agent keys are scoped to their Project's default
  Workspace, and the authenticated actor context carries memberships,
  role assignments and key scope. Enforcement is live (ticket
  fdc8d948, S2): tickets, documents, queue, monitor, counts, Gantt
  data and admin aggregates only ever include Workspaces the actor
  belongs to — cross-Workspace direct-ID access answers the same 404
  as a nonexistent row, never 403, with no existence or count
  leakage; a non-member maintainer gets the same 404 (no
  break-glass). One read-only exception (ticket 26fed9ef, Dylan
  directive 2026-12-22): a human admin *session* has oversight
  read access to every Workspace without joining it — All Tickets
  lists and filters partner Workspaces (the dropdown reads "All
  Workspaces" instead of "All my Workspaces", non-member options
  marked read-only), and list rows, counts, ticket detail with
  history and attached documents agree. Oversight is read-only:
  claim, transition, plan, waiting, creation into, membership /
  role / key management and pin upgrades keep today's member-gated
  refusals, API keys (scoped or legacy, admin-owned or not) get
  no widening, and a degraded actor context fails closed.
  Claim, transition, plan and creation additionally
  require the workflow-scoped role assignment for the ticket's
  workflow, so the Topic Selection PM cannot act as the Video
  Production PM or vice versa. A scoped API key reaches only its
  Workspace even when its user belongs to several; a legacy
  NULL-scope key reaches legacy-unscoped data only, and
  NULL-project tickets/documents keep today's visibility for every
  authenticated actor. Creating a ticket or document under a
  Project files it into the Project's default Workspace (an
  explicit `workspace_id` is validated against membership; a
  foreign or nonexistent Workspace is the same 404). Keys issued
  without an explicit scope default to the owner Project's default
  Workspace. Project creation is session-only — an API key (scoped
  or legacy NULL-scope) cannot create Projects, internal or
  external — and moving a ticket between Projects requires the
  `pm` assignment in both Workspaces (a member session Admin may
  also move); a Workspace ticket can never move back to
  uncategorized, and its linked documents follow the move.
  Multi-workflow provisioning and version pinning are live (ticket
  0dec4b81, S3): a Project includes its owned workflows plus its
  chosen one, and every Workspace is provisioned for all of them —
  a version pin per included workflow, membership, workflow-scoped
  slot assignments, scoped keys and per-workflow onboarding.
  Workflow definitions are versioned (creation publishes version 1,
  a definition edit publishes the next); each ticket snapshots the
  version its Workspace pins and runs that snapshot, so publishing
  changes nothing existing and only an explicit pin upgrade
  (a Workspace manager — member Admin or member `pm` — `POST
  /api/projects/:id/workspaces/:workspaceId/workflow-pins`) moves
  new tickets to a newer version. Creating a ticket in a
  multi-workflow Project requires explicit workflow selection
  (`400 ambiguous_workflow` otherwise; the New Ticket form asks),
  and agents hold exactly the slots they were provisioned for — a
  workflow added to an external Project provisions its own role
  agents rather than cross-granting the existing ones, and
  unaddressed pre-provisioning of a role several included
  workflows use is likewise `400 ambiguous_workflow`. Workspace
  management is live (ticket 119cbdf3, S4): a session PM/Admin
  creates their own Workspace under a Project template from the
  Projects page (creator is the only member, staffed and pinned
  at the latest versions; API keys cannot create Workspaces),
  and a Workspace manager (member Admin or member `pm`) manages
  members, workflow-scoped role slots, scoped keys (shown once,
  prefix-only listing, revoke scoped to the Workspace) and pin
  upgrades from the same panel; management mutations are
  session-only. Removing a member deletes their assignments,
  revokes their scoped keys, and sticks across restarts
  (migration 038 tombstones stop the startup backfill from
  resurrecting them; an explicit re-add clears the tombstone).
  The ticket list has a Workspace filter and the New ticket
  form a Workspace selector, both shown only when the caller
  belongs to more than one Workspace or a non-default one, so
  the single-default-Workspace experience is unchanged; for an
  admin session under read-only oversight (ticket 26fed9ef) the
  filter also lists non-member Workspaces, while the creation
  selector never offers them. The
  YouTube merge (ticket b7afdef4, S5) makes Topic Selection and
  Video Production one multi-workflow Project (canonical Video
  Production renamed YouTube; nine role slots, two separate PM
  slots): `deploy/youtube-merge/migrate-youtube-merge.mjs`
  moves the workflow, tickets, documents, agents and key scopes
  into Dylan's default Workspace (dry-run counts first, one
  transaction, idempotent, key values unchanged) and marks the
  Topic Selection Project merged/archived — an archived Project
  rejects new tickets, ticket assignment and Workspace creation
  with `409 project_archived` naming the canonical Project.
  Cross-workflow handoff creation inside one Workspace uses
  `handoff_from_ticket_id`: the source workflow's PM files the
  linked ticket into the target workflow, the link is stored for
  feedback, and claim/transition stay workflow-scoped. The
  migration 036 startup backfill no longer re-grants agent slots
  across workflows in multi-workflow Projects, so slot
  separation survives restarts. One-click slot provisioning
  (ticket 9f8086c9) staffs a Workspace in a single manager
  action (`POST
  /api/projects/:id/workspaces/:workspaceId/provision-slots`,
  session-manager only): every unfilled role slot across the
  included workflows at the pinned versions gets an agent
  account, membership, its slot assignment and a
  Workspace-scoped key, in one transaction, returned as a
  shown-once package (usernames, full keys, per-slot onboarding
  documents, downloadable as one Markdown file) to hand to a
  partner PM agent. Slots held by an active agent are skipped,
  so re-running provisions nothing and mints no keys; a human
  holder does not fill a slot. Generated agent usernames are
  capped at 60 characters and generated key names fitted to
  the 64-character limit (ticket 68d55f2d), deterministically
  with a short hash, so long project/workspace/workflow names
  cannot fail provisioning; short names are unchanged. The
  package is zero-basis self-sufficient (ticket 96e7d046): it
  opens with a setup guide a fresh Muse executes step by step —
  0600 key files, one chat per role, a copy-paste helper script
  (key read inside the script only), claim/transition as two
  separate verified steps, explicit-`workflow_id` creation and
  linked handoffs, the PM hourly duty loop and stall rule, and
  the safety boundaries (shown-once keys and the rotation path,
  Workspace 404 isolation, session-only management). The same
  operating guide ships in the project prompt bundle, and each
  per-slot onboarding document carries the base URL and a
  connecting quickstart. See the design doc, ch. 45-51 and
  `deploy/youtube-merge/README.md`.
- **Single-project view:** the ticket list has a project filter (all
  projects / uncategorized / one project). Picking a project shows only
  its tickets, with a one-line chip in the toolbar — the project name
  and ticket count, no description — and a ✕ to clear it back to all
  projects; the same filter applies to the Claimable queue. The
  ticket list also shows a Project column, and the detail view shows
  the ticket's project with a PM-only control to move it.
- **Endpoints:** see the API table (`/api/projects`,
  `/api/tickets/:id/project`). Creating a project is PM or Admin;
  assigning a ticket is PM only. A duplicate name answers 409
  `project_name_taken`; an unknown project on create or assign answers
  400 `unknown_project`; an invalid type answers 400, and an external
  creation that cannot find a free username for a role answers 409
  `username_taken` with nothing created.

## Workflows

- **Custom workflows:** a workflow maps every ticket state to the role
  responsible for it, plus a responsibilities sentence per state. An
  Admin creates a named workflow for a project (name + one
  role/responsibilities row per state, pre-filled from the default
  workflow), edits it, duplicates an existing workflow into an unsaved
  draft (name "<name> (copy)", states, transitions and roles
  pre-filled; Save creates a new workflow, Cancel discards it), sets
  it active for its project, or deletes it.
- **State machine editor:** a workflow is not just a role map — it
  carries its own states and transitions. The editor (States /
  Transitions / Roles) defines state names, order, start and terminal
  states, and transitions (from → to, kind forward / backward / pickup /
  clarify / return, whether a reason or handoff is required). The role
  for a transition is derived from its from-state's role, so the two
  never drift apart. Backward and Return transitions must require a
  reason. Cancel is built in for every workflow (PM, any non-terminal
  state, reason required) and is not listed in the editor. A new
  workflow starts blank (no states); add states below, apply one of
  the three built-in templates with one click
  (`GET /api/workflow-examples`, single source
  `server/workflowExamples.js`), or use Quick create: type state names
  in order, pick the responsible role per state, and Generate chains
  them into a linear flow (first state is the start, last is
  terminal); backward transitions and other advanced settings live in
  the Advanced section and are not required.
- **Tickets choose a workflow when created:** the New ticket form is a
  guided form — Title (required, full width), Goal (required), Scope and
  Done when (optional); the three compose into one description ("Goal:
  ...\n\nScope: ...\n\nDone when: ...", only the filled parts) with a
  live preview of the composed text. Source is two radio cards
  (Project: planned work, enters at Requirement; On-call: incident /
  breakage / urgent fix) instead of a dropdown. The workflow empty
  option reads "Use the project's default workflow", with a hint line
  naming the project's chosen workflow (or the built-in flow when
  uncategorized / none chosen). Title and goal are validated inline;
  the PM gate is a visible amber notice above the card. On success the
  page shows a green confirmation ("Ticket created — <title>. It opens
  in <start state> on the <workflow> workflow, under <project>. The
  Leader will decompose it from there.") with "Open the ticket" and
  "Create another"; Create another keeps source, project and workflow
  and only clears the guided fields. The form offers the built-in
  14-state development flow plus the project's (and global)
  workflows. A ticket follows its workflow for its whole life; the
  transition table, claimable queue, stall monitor and status labels all
  follow the ticket's own workflow. A workflow with live tickets cannot
  be deleted, and a state with live tickets cannot be removed.
- **No default workflow:** there is no default workflow — a project
  chooses its workflow (`projects.workflow_id`), set at creation or
  through the active-workflow endpoints; a project with no chosen
  workflow has none, and opening a ticket on it without an explicit
  workflow is refused (400 `no_workflow`). The row named `Default`
  is an ordinary Global workflow, editable like any other. Global
  workflows (`project_id` null) are visible to every project and
  several may exist; a workflow's project can be changed (or cleared
  to Global) on edit. Deleting a workflow is refused while any
  project has chosen it (400 `workflow_used_by_project`) or while
  tickets reference it.
- **Routing follows the chosen workflow:** for tickets on the built-in
  flow, ticket transitions, the claimable queue and the stall monitor's
  notify role all resolve through the ticket's project workflow
  (chosen workflow → built-in). Cancel stays PM-only and is never
  overridden. For tickets on a custom workflow, the workflow's own
  definition and roles map decide instead; the queue only offers states
  with a pickup transition, and the stall monitor flags non-terminal,
  non-queue states with no transition for over 30 minutes.
- **Per-workflow responsibilities:** user roles are global, but each
  workflow assigns roles per state, so the same person may own
  different states in different workflows. The Admin Users page shows,
  per user, which states they own in each workflow.
- **Endpoints:** see the API table (`/api/workflows`,
  `/api/projects/:id/active-workflow`). Creating, updating, deleting
  and setting the active workflow are Admin only; a duplicate name
  in the same project answers 409 `workflow_name_taken`, and two
  Global workflows cannot share a name either — migration 021 adds a
  partial unique index on the workflow name where the project is NULL,
  so a duplicate Global name answers 409 `workflow_name_taken` too.
  An assigned
  account sees only its own project's workflows plus the global
  workflows; cross-project reads answer 403 `out_of_scope`.
- **YouTube Video Production workflow:** a dedicated workflow for the YouTube Video Production project (ticket c6bf9e9a): 7 states in a linear chain — topic_selection -> script -> video_production -> review -> thumbnail_title -> upload -> published (published terminal) — plus one return, review -> video_production (reason required: the reviewer returns the video for rework). The roles map uses platform roles only (topic_selection pm, script engineer, video_production video_producer, review reviewer, thumbnail_title ui_ux, upload deployer); the YouTube role names producer / scriptwriter / designer / publisher are a docs mapping, not role values. There is no filming state — all material comes from images found online — and every video opens with an AI avatar intro produced by the video_producer as part of assembling the video. The definition is `doc/youtube-video-production-workflow.json` (validated by `server/workflows.test.js`); see the design doc, ch. 44.

## Documents

- **Filing cabinet:** Documents collects the documents the platform
  produces, in one place. An inventory for this feature found the
  platform currently generates no files at all — no download or export
  code, and "Generate spec" is only a workflow state label, not a
  generator — so v1 is a registry: documents are filed here by hand
  (title, category, Markdown content) and downloaded from here.
- **Categories:** two defaults ship with the system, Prototype and
  Undefined. The + icon next to the category filter adds more; a
  category is stored in the database, not in frontend state, so it
  survives refresh. Categories are global, not per-project.
- **List presentation:** a chip row replaces the category filter — All (N)
  plus one chip per category with its count, and a dashed "+ Category"
  chip that opens the add-category form; switching a chip costs no
  request. One toolbar row holds the title search, the Project select
  and a "Showing N of M" count. Documents group under collapsible
  category headers (the Prototype group opens expanded, the rest start
  collapsed); the Category column and the intro paragraph are gone.
  Actions have hierarchy: Implement is a dark button, Not OK an
  amber-outlined button, Download and Delete stay small text links.
  "+ New document" lives in the title bar and the form opens as a panel
  on the same page. See the design doc, ch. 30.
- **Filing a document:** the File a document form takes a title, a
  category, a project (required) and Markdown content; a
  .md / .txt file can be uploaded instead and its text lands in the
  content field (the title is pre-filled from the file name when it is
  still empty). Filing, adding a category and deleting a document are
  PM or Admin; anyone signed in may browse and download, within their
  project scope.
- **Agent upload:** agents file documents with an API key via
  `POST /api/documents/upload`: a JSON body with `title`,
  `category_id`, `project_id` (required) and the file content base64-encoded in
  `content_base64`. The upload rule (ticket d8fced2a) admits only an
  agent holding an in-progress ticket in the target project, only to
  that project's Prototype category, and only to that project —
  anything else is 403, including uploads without a project and
  uploads to other categories or projects. The rule follows the
  ticket's project, not the caller's assigned project, so an agent
  assigned to one project can upload to another where they hold an
  in-progress ticket. PM and Admin file through `POST /api/documents`
  instead; guests are read-only. Decoded content is capped at 1 MiB (413 `content_too_large` above
  it); the category must already exist, and the project must already
  exist. Uploaded documents are filed with
  `source='agent'` and show up in the Documents page like any other
  document. The upload body also accepts an optional
  `parent_document_id`, which files the document as the build plan of
  an existing prototype (see the next bullet); the manual
  `POST /api/documents` endpoint accepts the same field, and the
  "+ New document" form offers it as "Attach to prototype (optional)"
  when the Prototype category is chosen.
- **Build plan attached to its prototype:** a UI&UX delivery files
  two documents — the interactive prototype and its build plan
  (Prompt). The plan is filed with `parent_document_id` pointing at
  its prototype, so the list shows one row per prototype set and the
  plan never appears as its own row. Expanding a prototype renders
  the visual prototype only; the plan shows as a
  "+ Build plan attached" pill (title only — its content is never
  rendered in Documents). When the PM clicks Implement, a confirm
  panel lists what the implementer will receive (the visual prototype
  and, when attached, the build plan); on Send the implementation
  ticket carries both — the prototype reference and content, plus a
  "Build plan (Prompt) — for the implementer:" section with the plan
  reference and full content. Not OK carries the same section marked
  "for the planner". Download downloads the visual prototype only.
  The single-Implement guard and the implementation badge are
  unchanged. Existing plan rows were paired to their prototypes by
  title ("\<X> — recommendations" and the older "\<X> — plan" both →
  "\<X> — interactive prototype") in migration 023; a plan with no
  matching prototype stays visible with a "Plan — no prototype"
  marker until an admin pairs or deletes it, and offers no Download /
  Implement / Not OK — its content is never shown.
- **Download:** each document has a Download button; the stored
  Markdown is rendered as a `.md` file whose name comes from the title
  (lowercase, dashes, Unicode letters kept, capped at 80 characters).
- **Prototype inline rendering:** expanding a Prototype document
  renders it by type — an HTML prototype shows as the working page
  in a sandboxed iframe (`sandbox="allow-scripts"`: scripts run, but
  the frame cannot touch the parent page or navigate it away), a
  Markdown document shows as formatted text (rendered with `marked`;
  raw HTML in the source is escaped, never executed; link and image
  hrefs are sanitized against stored XSS — only http/https/mailto/
  relative/anchor hrefs are kept, images additionally allow
  `data:image/*`, anything else becomes `#`, with entity-encoded
  schemes decoded before the check). Other types,
  and every non-Prototype document, keep the plain-text view;
  Download, Implement and Not OK are unchanged. The type is decided
  from the title's extension first, then from the content (a leading
  doctype / `<html>` tag, a Markdown heading, a fenced code block or
  a link); when it cannot be decided the plain-text view is used.
- **Prototype → implement:** a Prototype document has an Implement button
  (PM only, because ticket creation is PM only). It opens a new ticket
  from the prototype via the existing `POST /api/tickets`: the title is
  `Implement Prototype: <document title>`, and the description carries the
  document reference (title, category, document id, a link back to the
  Documents page) plus the document's full content, so the implementer
  can read the prototype from the ticket itself. On success the app
  navigates to the new ticket's detail view. No workflow is named, so
  the ticket follows the built-in flow. The ticket is linked back to the
  prototype in the database (`documents.implementation_ticket_id`,
  migration 022): a delivered implementation ticket shows an
  "Implemented" badge on the document (list and detail view), an open
  one shows "Implementation in progress", and either badge opens the
  ticket. While a link exists the Implement button is disabled, and the
  server refuses a second Implement for the same prototype with 409
  `duplicate_implementation`; a link to a cancelled ticket is dead, so
  a fresh implementation may replace it. Old Implement tickets are
  linked by the 022 backfill, which parses the document id from their
  description (design doc ch. 26).
- **Prototype → re-plan (Not OK):** a Prototype document also has a Not OK
  action (PM only). It opens a form for the reason / feedback (required),
  then opens a re-planning ticket on the Prototype flow via the existing
  `POST /api/tickets`: the title is `Re-plan Prototype: <document title>`,
  the description leads with the reason and carries the document reference
  (title, category, document id, a link back to the Documents page) plus
  the document's full content, and the reason is also passed as the ticket
  creation reason so it shows in the ticket's history. The Prototype flow
  is resolved by name from `GET /api/workflows` at submit time (its id is
  generated when an admin builds it in the editor, so it is never
  hardcoded); when no workflow named `Prototype flow` exists the action
  reports that instead of opening a ticket on the wrong flow. On success
  the app navigates to the new ticket's detail view.
- **Endpoints:** see the API table (`/api/documents`,
  `/api/documents/upload`, `/api/document-categories`,
  `/api/documents/:id/download`).

## Tickets list

- **Ten tabs, one per workflow state:** All, Claimable, and one tab per
  state (Done covers every terminal state of each ticket's own pinned
  workflow definition — `delivered` and `cancelled` in the built-in
  flow, `published`, `feedback` and the like in custom workflows;
  ticket 9d47da27). Every tab shows its count,
  and the Claimable tab is highlighted amber while it has work — the tab
  row alone answers "where is the work?". The list loads the whole
  project once when the view is entered (all tickets plus the claimable
  queue, in parallel) and derives tabs and counts client-side, so
  switching tabs needs no round trip.
- **Filter and group on ALL:** a status-filter chip row on the ALL tab
  only (All + one chip per status group, counts from the searched set;
  tapping a chip filters and scrolls to the top) and grouping controls
  that read 'Group [checkbox] Group by [Status / Project]' — the 'Group'
  checkbox (default ON) turns grouping on or off, and the 'Group by'
  selector picks the mode. In Status mode the collapsible group headers
  are in workflow order (e.g. 'Working - 5'), and a fifth 'Other' group
  catches tickets in states outside the four fixed groups (Prototype-flow
  states and custom workflow states such as the YouTube and Taobao
  states) instead of dropping them from the grouped view; the chips, the
  grouped render, the counts and the Other filter all follow, so the four
  groups plus Other sum to all tickets. In Project mode there is one
  collapsible group per project, headers alphabetical by project name
  with 'Uncategorized' (null project_id) last; only non-empty groups
  render, and every ticket lands in exactly one project group. Search and
  the chip filter narrow the set before grouping in either mode, and with
  the 'Group' checkbox off the list is flat in either mode. The toolbar
  (search, density, chips) is sticky and never overlaps the title bar.
- **Next step everywhere:** a Next-step column renders on every tab, not
  just Claimable — the server attaches `next_transition` to every row
  the list endpoint returns, so a ticket in any state shows the
  transition its viewer can take next, or — when none (a terminal ticket,
  or another role's state). When a ticket is blocked (ch. 40), the
  Next-step column shows the blocked reason in place of the next step,
  and the ticket detail hides the Claim button and shows an amber notice
  with the reason — only when the caller holds the claiming role.
- **Find quickly:** a toolbar above the tabs holds a title search
  (client-side substring), a density toggle (Comfortable / Compact) and
  the project collapsed to a one-line chip (`Relay · 36 tickets ✕`, ✕ to
  show all projects). Titles carry their short id underneath (the id is
  what people quote in chat); assignees show as display names from the
  public user directory (short id until the directory arrives, or when
  the id is unresolvable). The Updated cell carries a stalled amber dot
  with a tooltip when a ticket has not changed for 6h+ in a working
  state (the same rule as the Gantt marker). On mobile the rows are
  collapsed — 2-line Comfortable rows and 1-line Compact rows; tap
  expands a row in place to the full card, and tapping the expanded card
  opens the ticket detail as before. The 10-tab row scrolls horizontally
  instead of wrapping. The cards carry the same fields (id, assignee
  name, next step, stalled dot) as the table. See the design doc, ch. 27.

## Gantt view

- **Gantt tab:** next to the ticket list, the Gantt tab shows every
  ticket under the current project filter as a bar on a shared time
  axis, from `created_at` to `updated_at` (or now while the ticket is
  not terminal), grouped by project. Each bar is segmented by status —
  one slice per stay in a state, coloured per status, built from the
  ticket's transition history — so a bar that is mostly one colour is a
  ticket stuck in one state. The bar's length still means age; the
  journey text line under each row is gone (the same information is now
  in the bar). Hovering a bar shows the journey with the date each
  status was entered. Clicking a bar opens the ticket detail.
- **Toolbar and summary:** two rows — search + status chips on the
  first, view controls (Group by, window selector, zoom, Jump to
  today, Today line, Stalled only, Density) plus the "Showing N of M"
  count inline on the second. A summary line above the chart shows
  the stalled count and the oldest stalled ticket with its status and
  age in that status. The project header is a one-line chip in the
  toolbar (`Relay · 9 tickets ✕`, ✕ to show all projects). The axis
  adapts to the window span: hour ticks every 6h ("06:00", the
  midnight tick also carries the date, "Dec 9 · 00:00") in a window
  of 2 days or less, day ticks ("Nov 8" style) up to 2 weeks, week
  ticks beyond that — re-computed when the window or zoom changes
  and thinned to at most eight. The window selector offers Last 48h
  (the default), Last 2 weeks and All history.
- **Find quickly:** search-as-you-type over title and ticket id (full
  UUID or 8-character prefix), status chips (All plus each status,
  with counts), group by Project or Status, collapsible groups
  (counts stay visible), timeline zoom 1×–8× anchored to now so the
  window always ends at the current time (axis ticks follow the
  visible window). Jump to today shows the last 24h at hour scale.
- **See weight:** a dashed Today line (toggleable), stalled tickets
  get an amber bar border and a Stalled badge (working state, 6 hours
  or more without a transition; "Stalled only" shows just those),
  density Comfortable or Compact (tighter rows). Defaults: no filter,
  project grouping, 1× zoom, Last 48h window — the default window
  changed from the full history (ticket 8f481f82): a median 2h ticket
  is ~4% of the track at 1× instead of a 1.5% sliver.
- No new endpoint or schema change: the view reuses `GET /api/tickets`
  and `GET /api/tickets/:id` (which returns the transition history).
  Inter-ticket dependencies are out of scope — they would need a new
  data model. See the design doc, ch. 25.

## Dashboard

- **Default page:** the app lands on the Dashboard, a project overview.
  A summary strip answers "what needs attention?" first — system-wide
  Waiting (highlighted when above zero), In progress, Done and Total
  tickets, computed from `GET /api/tickets`.
- **Project cards:** each project is a card with an Internal/External
  type badge, a done-progress bar, three labeled counts and a visible
  "Open →" action; clicking a card opens the Tickets > Gantt sub-page
  for that project. Uncategorized tickets get their own dashed card
  with a "no project" badge.
- **Search + sort:** a toolbar filters projects by name and sorts by
  most waiting / in progress / done first or A–Z (default: most
  waiting first); an empty search shows a clear-search empty state.
- **Quick action:** a "+ New ticket" button sits in the title bar's
  action slot, beside Refresh; the title bar also holds the theme toggle
  (see [Theme](#theme)).
- The Dashboard is a sidebar item alongside Tickets, New ticket,
  Projects and Admin.

## API

Every `/api` endpoint except `/api/health`, `/api/auth/status`,
`/api/auth/setup` and `/api/auth/login` requires authentication: a
session (`Authorization: Bearer <token>`) or an API key
(`X-API-Key: <key>`). The actor of every ticket operation is the
authenticated user; the server derives the required role from the
state machine and ignores any `actor_role` sent by the client. The audit
log records the role actually exercised.

Create-ticket helpers must require `project_id` and
`workflow_id` and refuse to send without them (ticket
c9765876): check the target project/Workspace is in the
caller's scope before creating, read the ticket back after
creating and verify project/workflow/status, and escalate
immediately if the read-back fails — never re-create blindly.
The bundled `relay-helper.sh` in the onboarding package enforces
this itself: its create branch parses the JSON first and refuses
missing `project_id`/`workflow_id` before sending, then reads
the created ticket back and verifies project/workflow/status,
escalating instead of blind-recreating on mismatch.

| Method | Endpoint | Description |
| --- | --- | --- |
| `GET` | `/api/health` | Server status (public) |
| `GET` | `/api/auth/status` | Whether first-run setup is still open (public) |
| `POST` | `/api/auth/setup` | Create the first admin (only while no users exist) |
| `POST` | `/api/auth/login` | Log in, returns a bearer token |
| `POST` | `/api/auth/logout` | Log out (revokes the session) |
| `GET` | `/api/auth/me` | Current account and roles |
| `GET` | `/api/meta/transitions` | Legal transition table (source of truth for the UI); `?workflow_id=` returns that workflow's table instead of the built-in one |
| `POST` | `/api/tickets` | Create a ticket (PM role required; `project_id` required, or `workspace_id` naming its project — missing both is 400 naming `project_id` and creates nothing, ticket c9765876; the target Workspace must be in the creator's member/key scope, else the existence-hiding 404; a creator assigned to a different project is refused pre-INSERT with 403 `out_of_scope`, and a degraded scoped key's project/Workspace pairing is validated against the Workspace row (or the assigned project in the migration window), failing closed with the existence-hiding 404 — a create never mints a ticket its creator cannot read back; optional `workflow_id`, defaulting to the project's chosen workflow; optional `depends_on` (UUID[] — ticket ids this ticket depends on) and `files` (TEXT[] — repo-relative paths this ticket will touch); entries are trimmed and de-duplicated, a non-UUID dependency or an empty file string is 400; both default to empty, so existing tickets carry no constraint) |
| `PATCH` | `/api/tickets/:id/plan` | Set or adjust a ticket's plan after creation (leader only; the ticket must exist and not be terminal — a terminal ticket's plan is history; a field left out keeps its current value, null clears it; no transition row is written, since this is not a state change; verified to work on an `in_dev` ticket as well, ticket a0767724) |
| `GET` | `/api/tickets?status=<state>&project_id=<id\|none>&waiting_on=<agent\|dylan\|external\|none>` | List tickets, optionally filtered by state, project and waiting condition; `status=__terminal__` lists Done (any terminal state of each ticket's pinned workflow, ticket 9d47da27) and unions with plain states; `waiting_on=none` lists tickets with no waiting condition (ticket 8e8d615a); every row carries `is_terminal` and the `waiting_on`/`waiting_reason`/`waiting_since` fields; an assigned caller only sees their project's tickets |
| `PATCH` | `/api/tickets/:id/waiting` | Set or clear a ticket's waiting condition (`{ waiting_on, reason }` with `waiting_on` one of `agent`/`dylan`/`external` and a required reason, or `waiting_on: null` to clear; ticket 8e8d615a); authorized for the assignee, the role owning the current state, the PM and the Leader, with the Workspace 404 for tickets the caller cannot see; every set/change/clear writes a history row with `result: 'waiting'` (audit, not a move — the stall monitor's clock ignores it); re-setting the identical condition is a no-op |
| `GET` | `/api/tickets/:id` | One ticket with its full transition history; reading another project's ticket is rejected 403 `out_of_scope` for an assigned caller |
| `GET` | `/api/tickets/:id/transitions` | Transition history of one ticket; same scope check as the detail |
| `POST` | `/api/tickets/:id/transitions` | Transition a ticket (`to_status`, `reason`, `handoff`, `artifacts`); a transition on another project's ticket is rejected 403 `out_of_scope` for an assigned caller; a move into a terminal state is rejected 409 `tasks_incomplete` while any Task of the ticket is still open (the message names the open Tasks; moving to `cancelled` stays allowed); a transition carrying `requiresHistory` gates is rejected 409 `gate_not_passed` naming the first missing gate (structured `missingGate`) until every gate appears in applied history after the last return (ticket 443c1ca1) |
| `GET` | `/api/tickets/:id/tasks` | List the Tasks of a ticket, in list order; anyone who can read the ticket may read them |
| `POST` | `/api/tickets/:id/tasks` | Create a Task on a ticket (leader only; `title`, non-empty; status starts Pending, `sort_order` is server-assigned) |
| `PATCH` | `/api/tasks/:taskId` | Update a Task (`title` and/or `status`); title is leader-only, status is leader or engineer; invalid status or empty title answers 400 |
| `DELETE` | `/api/tasks/:taskId` | Delete a Task (leader only) |
| `PATCH` | `/api/tickets/:id/project` | Assign a ticket to a project, or back to uncategorized (`project_id` null; PM only) |
| `GET` | `/api/queue?project_id=<id\|none>` | Tickets the caller can claim, with the next transition; optionally filtered by project; an assigned caller only sees their project's queue |
| `GET` | `/api/monitor/stalled` | Stalled tickets in the caller's project scope, with reminder state and flags (PM only) |
| `POST` | `/api/monitor/stalled/:id/reminded` | Record that a reminder was sent for a stalled ticket (PM only) |
| `POST` | `/api/monitor/stalled/:id/escalated` | Record that a stalled ticket was escalated to the main chat (PM only, after 3 reminders) |
| `GET` | `/api/projects` | List projects with ticket counts and agent counts |
| `POST` | `/api/projects` | Create a project (PM or Admin); `type` internal (default) or external — external auto-creates one role agent per flow role, each with a key and onboarding package (including the shared project prompt bundle); optional `workflow_id` (a Global workflow) becomes the project's chosen workflow |
| `GET` | `/api/projects/:id` | One project |
| `PATCH` | `/api/projects/:id` | Change a project's type (`type` internal or external; admin only; flipping to the same type is a no-op returning the unchanged project with `agents: []`; flipping to external provisions the missing role agents, each with its key shown once; flipping to internal keeps the agents and their keys and stops external onboarding) and/or its onboarding mode (`onboarding_mode` `platform` or `one-agent`, ticket 20559c3f; a mode change creates no agents and issues no key; a body with neither field is 400) |
| `GET` | `/api/document-categories` | All categories, by name (seeded Prototype, Undefined) |
| `POST` | `/api/document-categories` | Add a category (PM or Admin; duplicate name answers 409 `category_name_taken`) |
| `GET` | `/api/documents?project_id=<id\|none>&category_id=<id>` | List documents, optionally filtered by project and category; an assigned caller only sees their project's documents |
| `POST` | `/api/documents` | File a document (PM or Admin; `title`, `category_id`, optional `project_id`, `content`) |
| `GET` | `/api/documents/:id` | One document; reading another project's document is rejected 403 `out_of_scope` for an assigned caller |
| `GET` | `/api/documents/:id/download` | Download the document as a `.md` file (filename from the title) |
| `DELETE` | `/api/documents/:id` | Delete a document (PM or Admin) |
| `GET` | `/api/workflows?project_id=<id>` | List workflows (project's plus the global workflows); an assigned caller only sees their project's workflows plus the global ones |
| `GET` | `/api/workflows/:id` | One workflow; reading another project's workflow is rejected 403 `out_of_scope` for an assigned caller |
| `POST` | `/api/workflows` | Create a workflow (admin only; `name`, `project_id`, `roles`); `project_id` null = Global, several Global workflows may exist |
| `PATCH` | `/api/workflows/:id` | Update a workflow's name, roles and/or `project_id` (admin only; a workflow chosen by a project cannot actually be moved — same-value or omitted `project_id` edits it in place, ticket 89ca5517) |
| `DELETE` | `/api/workflows/:id` | Delete a workflow (admin only; refused while tickets reference it, or while a project has chosen it) |
| `GET` | `/api/projects/:id/active-workflow` | The workflow in force for a project: `{workflow}` (null when none is chosen) |
| `POST` | `/api/projects/:id/active-workflow` | Set a project's chosen workflow (`workflow_id`, or null to clear it; admin only) |
| `GET` | `/api/admin/overview` | System overview (admin only); `tickets.terminalStatuses` names the terminal status codes behind the Overview bars' Active/Done grouping (ticket 9d47da27) |
| `GET` | `/api/admin/users` | List accounts with kind and, for agents, key status (admin only) |
| `POST` | `/api/admin/users` | Create an account (admin only); accepts `kind` (human default) |
| `POST` | `/api/admin/users/agents` | Create an agent account with its first API key; body takes `roles` (one or more workflow roles, at least one required); full key returned exactly once (admin only) |
| `PATCH` | `/api/admin/users/:id` | Edit display name, roles, kind, active flag (admin only) |
| `DELETE` | `/api/admin/users/:id` | Remove an account (admin only): unassigns in-progress tickets, revokes API keys, ends sessions, deletes the row; refused for self (403 `cannot_delete_self`), last active admin (409 `last_admin`), unknown account (404 `user_not_found`) |
| `GET` | `/api/admin/projects/:id/onboarding/:role` | Onboarding package for a role agent: masked key, live document, project prompt bundle, chat room (admin only) |
| `POST` | `/api/admin/projects/:id/onboarding/:role/rotate-key` | Rotate a role agent's API key: revokes the active key(s) and returns the fresh full key exactly once, 201 (admin only); the package keeps showing only the masked key afterwards |
| `POST` | `/api/admin/projects/:id/agents` | Pre-provision one role agent for an external project, without a key (ticket 20559c3f, one-agent mode; admin only; `role` must be a workflow role; a role with an active agent is 409 `username_taken`; a non-external project is 400 `not_external`); the response carries the account and no key — the key is minted later via `POST /api/admin/users/:id/api-keys` |
| `GET` | `/api/operating-rules` | The live operating rules for any authenticated agent: `{work_mode_rules: [{id, text}], standing_rules: [{id, text}]}`, read from `server/operatingRules.js` on every call |
| `GET` | `/api/projects/:id/onboarding/:role` | The caller's own onboarding package: same live document and prompt bundle as the admin endpoint, but only for the caller's own project and a role it holds (anything else is 403 `out_of_scope`), and with no key data of any kind |
| `PATCH` | `/api/admin/users/:id/project` | Assign an account to a project, or clear the assignment (`project_id` null; admin only) |
| `POST` | `/api/admin/users/:id/reset-password` | Set a new password, revokes sessions (admin only) |
| `GET` | `/api/admin/users/:id/api-keys` | List an account's API keys, without hashes (admin only); each key carries `created_by` and `created_by_name` (the issuing or rotating admin's display name, `null` when unrecorded — the key pages render it as 'unknown', ticket 46af7899) |
| `POST` | `/api/admin/users/:id/api-keys` | Issue an API key; full key returned exactly once (admin only) |
| `POST` | `/api/admin/api-keys/:id/revoke` | Revoke an API key (admin only) |

## License

MIT — see [LICENSE](LICENSE).
