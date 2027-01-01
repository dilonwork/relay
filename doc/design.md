# Agent Ticket System Design Document

> Document version: v1.1 (four decisions locked; the rest of the chapters expand on them)
> Date: 2026-11-11
> v1.1 added: Ch. 11 Accounts, Authentication, and Administration (locked and implemented 2026-11-11)
> v1.2 added: Ch. 15 Custom Workflows: State Machine Editor (2026-11-12)
> Scope: the Project requirement development flow is the main line; on-call alerts are one ticket source, sharing the same pipeline

Tickets carry project development work through a pipeline: the PM creates a requirement, the Leader decomposes it, the engineer develops it, and it passes through Review, testing, and deployment in order before delivery. Each agent only takes tickets within its own responsibility, and every state transition is traceable.

## Locked Decisions

| Decision | Content | Expanded in |
| --- | --- | --- |
| Development chain states | Requirement → Decomposition (clarification round-trips) → Development → Review → Testing (acceptance-clarification round-trips) → Deployment → Delivered, with Cancelled as a terminal state | Ch. 5 |
| Who may switch states | PM, Leader, engineer, Reviewer, Tester, and Deployer each take their own transitions; nobody reviews their own code | Ch. 6 |
| Ticket storage | Independent PostgreSQL database, separate from the WebTracker database, on the same PostgreSQL server | Ch. 8 |
| Accounts and authentication | Accounts hold multiple roles; passwords are scrypt-hashed; 7-day Bearer sessions; first activation creates the first admin; admins can manage accounts and see the system overview but cannot bypass flow role checks | Ch. 11 |
| Agent access | Agents log in with API keys and inherit the account's roles; the pickup queue covers every claimable state (any non-terminal state except the clarification states, while unowned); handoff notes are required for both stages | Ch. 12 |

## Contents

1. Purpose and Design Principles
2. System Positioning and Ticket Sources
3. Locked Decisions Overview
4. Roles and Responsibilities
5. Development Chain State Machine
6. State Transition Permissions
7. Traceability and Audit
8. Data Model and Storage
9. Agent Pickup and Handoff Rules
10. Implementation Phases and Open Items
11. Accounts, Authentication, and Administration
12. Agent Access (Phase 2)
13. PM Monitoring (Stall Prevention)
14. Custom Workflows
15. Custom Workflows: State Machine Editor
16. URL Hash Routing (Refresh and Deep Links)
17. Documents (Filing Cabinet)
18. Users Split: Humans and Agents + Onboarding
19. Global Workflows, Project Workflow Choice, Removal of the Default Concept
20. External Project Prompt Bundle
21. Title Bar: Sidebar & Title Deduplication
22. Dashboard Redesign: Attention First, Cards Second
23. Ticket Detail Redesign: Two Columns, Description First, the Move as Buttons
24. Projects Redesign: The List Is the Page, Creation Behind an Action
25. Gantt Redesign: Segmented Bars, One Toolbar, a Summary Line
26. Prototype Implementation: Stored Link, Badge, Duplicate Block
27. Tickets List Redesign: Counts, Search, and the Next Step Everywhere
28. Admin - Workflows Redesign: The Flow in the List, a Map for the Editor
29. Admin API Keys Redesign: Overview First, the One-Time Key Guarded
30. Documents Redesign: Chips, Groups, and Actions with Hierarchy
31. Workflow Editor Mobile Redesign: Cards Below 700 px, a Sticky Save Bar
32. Workflow Duplicate: Copy into an Unsaved Draft
33. Agent Upload Rule: In-Progress Ticket, Prototype Category, Own Project
34. Build Plan Attached to Its Prototype: One Row per Delivery
35. Page Error: Invalid import.meta.glob from an External Probe
36. Admin Users: Edit Form Scrolls into View, Tables Scroll Horizontally
37. Title Bar: Theme Toggle Button
38. Task Sub-Dimension: Tasks under Tickets, Progress, and the Closure Guard
39. New Ticket Redesign: Guided Fields, a Preview, and a Confirmation
40. Ticket Sequencing and File-Overlap Prevention: depends_on and files
41. Backend Restart after a Crash: Crash Propagation to systemd
42. Leader Return from Pending Dev, and No History Row for Rejected Transitions
43. Developer ID on the Stored Default Workflow: Pickup, Self-Check, Return, and Backfill
44. YouTube Video Production Project: Dedicated Workflow
45. Workspaces: Schema, Default Backfill, Membership, Workflow-Scoped Roles, Scoped Keys (S1)
46. Workspace Enforcement: Visibility and Workflow-Scoped Roles on Every Endpoint (S2)
47. Multi-Workflow Provisioning, Explicit Workflow Selection, Version Pinning and Upgrades (S3)
48. Workspace Management UI/API: Create, Members, Role Slots, Scoped Keys, Pin Upgrades, List Filter (S4)
49. YouTube Merge: One Multi-Workflow Project, Archived Source, Handoff Link (S5)
50. Workspace Onboarding: One-Click Slot Provisioning with Keys and Onboarding Documents
51. Zero-Basis Partner Package: Self-Sufficient Setup Guide and Simulated Acceptance
52. Every Workflow Terminal State Counts as Done
53. One Done Colour for Every Terminal Status Badge
54. Non-Standard Ports Behind Nginx Paths; 443 the Single Entry
55. Manage Key Is a Platform Operation: Session-Only Key Management
56. Ticket Waiting Condition: waiting_on
57. Per-Transition Actor Role: actorRole
58. Required Prior Gate History: requiresHistory
59. Admin-Session Read-Only Workspace Oversight (ticket 26fed9ef)
60. Structured JSON Logging with Request Id (ticket a61209b4)
61. Interactive/UI Acceptance Gate: Real-Path Click Evidence (ticket ef4d2c6e)
62. Ticket Create Guard: Project Required, Scope-Validated, No Orphans (ticket c9765876)
- Appendix A State Code Reference
- Appendix B Ticket Lifecycle Example

---

## 1. Purpose and Design Principles

The problem this system solves is simple: when work flows between people and agents, handoffs often happen by word of mouth or chat messages, and afterwards nobody can tell who took it, how far it got, or why it was sent back. This system borrows the Jira-style ticket concept and turns every piece of work into a ticket; every handoff goes through a state transition on the ticket, and the transition itself is the record.

### Five Principles

- **Stay in your lane.** Every agent and every role has a clear responsibility: only pick up tickets in your own area and in a state you own. Don't touch tickets outside your area, and don't switch states on someone else's behalf.
- **The state is the handoff.** The only way work moves forward is by switching the ticket's state. When the state changes, the owner changes with it, and so does the queue. There is no side channel for handoffs.
- **Every transition is traceable.** Every state transition is written to the audit log: who, when, from which state, to which state, and why. The full history can be replayed at any time.
- **Fill gaps, don't redo.** Agents pull data and process tickets incrementally: data already held is not processed again, only the missing parts are filled in, unless the user explicitly asks for a forced refresh.
- **Returns have a path, cancellations have an end.** Not understanding, failing review, failing tests, failing deployment — each has a defined return path. When a requirement is void or duplicated, close it with "Cancelled" so no ticket hangs in limbo.

## 2. System Positioning and Ticket Sources

The main line of this system is the Project development flow, not an on-call system. On-call is just one ticket source, sharing the same development chain, states, and permission rules as Project requirements.

| Source | How it enters | What follows |
| --- | --- | --- |
| **Project (main source)** | PM creates a requirement ticket, with goal, scope, and acceptance criteria | Enters the full development chain: decompose → develop → review → test → deploy → deliver |
| **On-call** | An alert triggers, or on-call staff open a ticket, with the alert content and initial evidence | Same development chain; if it only needs handling and no development, the handling is still recorded through ticket states (see the open items in Ch. 10) |
| **Other sources (reserved)** | When a new source is added, only define "how to open a ticket" and "the initial state" | No separate flow; everything merges into the same development chain |

> **Positioning conclusion:** the source only decides how a ticket is born, not how it flows. There is only one set of flow rules: the state machine in Ch. 5 and the permission matrix in Ch. 6.

## 3. Locked Decisions Overview

The first three items below were confirmed and locked one by one on 2026-11-11; the fourth (accounts and authentication) and fifth (agent access) were locked and implemented the same day. A sixth decision, English-only, was locked on 2026-11-13 (see the table). They are the foundation of this document. Later chapters expand and define the implementation of these decisions; if implementation needs to change any of them, come back to this chapter and revise the version instead of quietly drifting in code.

| Decision | Content | Expanded in |
| --- | --- | --- |
| Development chain states | Requirement → Decomposition (clarification round-trips) → Development (pending dev → in dev) → Review (pending review → in review) → Testing (pending test → in test; unclear acceptance criteria → needs acceptance clarification, back to in test after the PM adds detail) → Deployment (pending deploy → deploying) → Delivered; Cancelled as a terminal state. Each stage splits into "waiting for pickup → in progress". | Ch. 5 |
| Who may switch states | Seven roles each take their own transitions (see the permission matrix). Reviewer, Tester, and Deployer may also be held by an engineer, but nobody reviews their own code; clarification returns to decomposing after the PM adds detail. | Ch. 4, 6 |
| Ticket storage | Independent PostgreSQL database: separate from WebTracker's database, on the same PostgreSQL server in another database. Not Jira, and not parked inside the WebTracker database. | Ch. 8 |
| Accounts and authentication | One account holds one or more roles (including the admin role); passwords are hashed with scrypt plus a per-person random salt; login issues a Bearer session valid for 7 days; on first activation the first admin creates their own account, after which the setup flow closes permanently; admins can manage accounts and view the system overview, but cannot bypass the flow role checks in Ch. 6. | Ch. 11 |
| Agent access | Agents log in with long-lived API keys (`rl_…`, `X-API-Key` header) and inherit the account's roles; the pickup queue covers every claimable state, and the required handoff notes are trialled first on the decomposition and development stages, and whether the handoff is sufficient is judged by the next person to take the ticket. | Ch. 12 |
| English-only | The system is English-only: UI strings, code, comments, docs, and tickets are all in English. The Reviewer enforces it in review and sends non-English content back for correction. The 2026-11-13 audit translated the remaining non-English content. | — |

---

## 4. Roles and Responsibilities

A role is the unit of permission. People and agents both operate on tickets as roles; the same person or agent can hold multiple roles, subject to the concurrency limits in Ch. 6. Roles attach to accounts (Ch. 11): one account holds one or more roles, and when a transition is made the system checks whether the account holds the role that transition requires.

| Role | Responsibilities | Main queues (only these states) |
| --- | --- | --- |
| **PM** | Create requirements, add clarifications, decide cancellations; hold the final say on a requirement before delivery | Needs clarification, all tickets they opened |
| **Leader** | Decompose requirements into executable development work; send back to needs clarification when something is unclear; release to development once decomposition is done | Requirement, decomposing |
| **Engineer** | Take development work and implement it; send to review when done; send back to needs clarification when a development ticket is unclear | Pending dev, in dev (their own) |
| **Reviewer** | Review code changes, send to testing on pass, send back to development on fail | Pending review, in review |
| **Tester** | Run tests, send to deployment on pass, send back to development on fail; send back to the PM for clarification when the acceptance criteria are unclear | Pending test, in test, needs acceptance clarification |
| **Deployer** | Deploy; deliver on success, send back to testing on failure | Pending deploy, deploying |

> **Concurrency rule (locked):** Reviewer, Tester, and Deployer may be held by an engineer, but no person or agent may review, test, or deploy a ticket they developed themselves. The system enforces this at transition time; it does not rely on self-discipline.

## 5. Development Chain State Machine

The development chain is one forward trunk plus four return paths. Every working stage splits into "waiting for pickup" and "in progress" states, so the queue's pickup points are explicit: a ticket sitting in a waiting-for-pickup state is waiting for the matching role to take it; entering in-progress means someone or some agent has claimed it.

```
requirement → decomposing ⇄ needs_clarification → pending_dev → in_dev → pending_review → in_review
  → pending_test → in_test ⇄ needs_acceptance_clarification → pending_deploy → deploying → delivered
```

Return paths: failed review → back to in dev; failed testing → back to in dev; unclear acceptance criteria in testing → needs acceptance clarification, back to in test after the PM adds detail; failed deployment → back to in test; a Leader sends a pending_dev ticket back to decomposing when its plan or handoff needs correction (ticket a0767724); decomposition or development unclear → needs clarification. From any non-terminal state, the PM may switch to cancelled. Delivered and cancelled are terminal; nothing transitions out of them.

A return to in dev goes back to the developer who wrote the ticket (`developer_id`, recorded when the ticket was picked up — ticket b6fdf0c2, Ch. 43), so the developer resumes directly with no re-claim. Before that fix, tickets on the stored Default workflow never recorded a developer, so a return landed unassigned in the queue instead.

> **Custom workflows (Ch. 14):** the responsible role for each state is not necessarily the one in the table above — a project's active workflow may rewrite the responsible role for each state (for example, making pending dev picked up by the Tester). The state machine itself does not change, only "who may switch it"; transition roles follow the active workflow, and cancel stays PM-only.

| State | Code | Meaning and entry condition |
| --- | --- | --- |
| Requirement | `requirement` | PM has opened it; waiting for the Leader to start decomposing |
| Decomposing | `decomposing` | Leader is breaking the requirement into executable development work |
| Needs clarification | `needs_clarification` | Requirement or development ticket lacks information; waiting for the PM to add detail; returns to decomposing after that |
| Pending dev | `pending_dev` | Decomposition done; waiting for an engineer to pick it up |
| In dev | `in_dev` | Engineer has picked it up and is implementing |
| Pending review | `pending_review` | Development done; waiting for a Reviewer to pick it up |
| In review | `in_review` | Reviewer is reviewing |
| Pending test | `pending_test` | Review passed; waiting for a Tester to pick it up |
| In test | `in_test` | Tester is testing |
| Needs acceptance clarification | `needs_acceptance_clarification` | Acceptance criteria unclear during testing; waiting for the PM to add detail; returns to in test, to the original Tester |
| Pending deploy | `pending_deploy` | Testing passed; waiting for a Deployer to pick it up |
| Deploying | `deploying` | Deployer is deploying |
| Delivered | `delivered` | Terminal: deployment succeeded, work delivered |
| Cancelled | `cancelled` | Terminal: requirement void or a duplicate ticket, switched in by the PM |

## 6. State Transition Permissions

The table below is the complete list of legal transitions. Any transition not in the table is forbidden: when the system receives an unlisted transition request it rejects it outright, writes no state and no history row (see Ch. 7). Every transition must carry a reason or a work product; return-type transitions especially must not omit it.

| Acting role | From → To | Conditions and required content |
| --- | --- | --- |
| PM | (create) → Requirement | Attach goal, scope, acceptance criteria |
| PM | Needs clarification → Decomposing | Switch back after adding clarification |
| PM | Any non-terminal state → Cancelled | Before delivery only; attach the cancellation reason (void or duplicate) |
| Leader | Requirement → Decomposing | Switch in when decomposition starts |
| Leader | Decomposing → Needs clarification | Attach the specific questions |
| Leader | Decomposing → Pending dev | Decomposition done; attach the decomposed development work list |
| Engineer | Pending dev → In dev | Switch in on pickup; the ticket records its owner |
| Leader | Pending dev → Decomposing | Plan or handoff needs correction; attach the reason; the ticket returns to the Leader's queue unassigned (ticket a0767724) |
| Engineer | In dev → Pending review | Attach change notes and self-test results |
| Engineer | In dev → Needs clarification | When the development ticket is unclear; attach the points in question |
| Reviewer | Pending review → In review | Switch in on pickup; must not be that ticket's developer |
| Reviewer | In review → Pending test | Review passed |
| Reviewer | In review → In dev | Review failed; attach the return reason and items to change |
| Tester | Pending test → In test | Switch in on pickup; must not be that ticket's developer |
| Tester | In test → Pending deploy | Testing passed; attach test results |
| Tester | In test → In dev | Testing failed; attach the failed items and how to reproduce them |
| Tester | In test → Needs acceptance clarification | Acceptance criteria unclear; attach the specific questions, reason required |
| PM | Needs acceptance clarification → In test | Add acceptance criteria, send back to the original Tester; reason required |
| Deployer | Pending deploy → Deploying | Switch in on pickup; must not be that ticket's developer |
| Deployer | Deploying → Delivered | Deployment succeeded; attach deployment version and verification results |
| Deployer | Deploying → In test | Deployment failed; attach the failure reason, back to testing for re-verification |

> **Enforced checks:** before executing each transition the system checks four things in order — project scope (an assigned account may only touch tickets in its own project, see Ch. 12), whether the current state allows this transition, whether the actor's role is in the table above, and whether it violates "must not handle a ticket you developed yourself". If any check fails, the transition does not happen.

> **Custom workflows (Ch. 14):** the check "is the actor's role in the table above" follows the project's chosen workflow instead: the role a transition requires is the role the chosen workflow assigns to that state, not the role hard-coded in the table above. A ticket on a custom workflow follows that workflow's own roles map (Ch. 15); with no chosen workflow the built-in mapping applies (which matches the table above). Cancel stays PM-only and cannot be rewritten by a workflow.

---

## 7. Traceability and Audit

Traceability is not an add-on; it is one of the reasons this system exists. A ticket's current state is only the result of the latest transition; the real history lives in the transition records, which must be complete, ordered, and tamper-proof.

### What each transition record contains

- **Who:** the actor's identity (person or agent ID) and the role they used at the time.
- **When:** the server timestamp, unchangeable once written.
- **From where to where:** a copy of the original state code and a copy of the new state code, not derived afterwards.
- **Why:** a reason or work product note. Required for return, cancellation, and needs-clarification transitions; a blank reason must not switch. The handoff note (`handoff`) is a separate column: required for the two trial handoffs (decomposing → pending dev, in dev → pending review) during the trial phase, optional for other transitions; see Ch. 12.
- **Attached output:** a reference to the step's deliverable, for example the decomposition list, change notes, test results, or deployment version. Artifacts are stored as a JSONB array on the transition record: plain strings stay strings, artifact objects stay objects (ticket 390f717f — `String()` on an object used to store the literal "[object Object]" and destroy the data). The read-back returns the same values, so a delivery can be verified from the ticket itself. Already-stored "[object Object]" rows are not rewritten; the data they lost cannot be recovered.

### Audit rules

- Transition records can only be added, never modified or deleted; the status field and the record are written in the same database transaction, so the state can never change without a record.
- Rejected transition attempts leave no trace (ticket a0767724): no history row is written, and the reason travels in the error response instead, so a permission problem is investigated from the response, not the log. That includes a pickup refused by the dependency / file checks (ticket 09495bf3): the 403 response carries the human-readable blocked reason and the structured `blocking` array. (A rejected cross-project *read* still writes a `rejected` row; see Ch. 12.)
- The self-check ("must not handle a ticket you developed yourself", Ch. 6) fires on the recorded `developer_id`: a ticket's developer is recorded when an engineer picks it up, and on an in-place claim of a development state (ticket b6fdf0c2, Ch. 43). Before that fix, tickets on the stored Default workflow never recorded a developer, so the check silently never fired for them — an engineer could review, test, or deploy their own work.
- Any ticket can replay its full lifecycle from its transition records: opened, every step forward, every return, final delivery or cancellation.
- This matches the `agent_audit_log` concept WebTracker already has, but ticket audit records live in the ticket system's own independent database, not in shared tables with WebTracker.

## 8. Data Model and Storage

Tickets live in an independent PostgreSQL database: separate from WebTracker's database, on the same PostgreSQL server in another database. The benefit is that permissions, backups, and evolution are independent — a ticket system failure or redesign does not affect WebTracker, and vice versa.

### Core tables (schema outline)

```
tickets
  id            UUID / sequential primary key
  title         Requirement or work title
  source        project | oncall (extensible later)
  status        Current state code (see Appendix A)
  creator_id    Opened by (PM or source system)
  assignee_id   Current owner (written on pickup)
  developer_id  Actual developer (used by the concurrency check)
  description   Goal, scope, acceptance criteria
  project_id    Owning project; nullable, uncategorized tickets are null (project scoping)
  created_at / updated_at

ticket_transitions
  id            Primary key
  ticket_id     The ticket
  actor_id      Actor
  actor_role    Role at execution time
  from_status   Original state (empty on creation)
  to_status     New state
  reason        Reason or work product note
  handoff       Handoff note (Ch. 12: required for the two trial handoffs, optional otherwise)
  artifacts     Attached output references (JSON)
  result        applied | rejected
  created_at    Server timestamp (unchangeable)
```

PM monitoring has one more status table (Ch. 13):

```
monitor_reminders
  ticket_id           The ticket (primary key, deleted with the ticket)
  last_transition_id  Latest applied transition id of the current stalled episode
  reminder_count      Reminders sent this episode
  last_reminded_at    Last reminder time (empty if never reminded)
  escalated_at        Escalation time this episode (empty if not escalated)
  updated_at
```

Custom workflows have one more table (Ch. 14):

```
workflows
  id            UUID / primary key
  project_id    Owning project; nullable, null means a Global workflow, visible to every project
  name          Workflow name; unique within a project (NULL project_id values are distinct in Postgres, so same-name Global workflows are possible)
  roles         JSONB: one {role, responsibilities} entry per state
  states        JSONB: the workflow's states (Ch. 15)
  transitions   JSONB: the workflow's transitions (Ch. 15)
  created_by    Creating account ID
  created_at / updated_at
```

Document filing has two more tables (Ch. 17):

```
document_categories
  id            UUID / primary key
  name          Category name, unique (Prototype, Undefined are the defaults)
  created_by    Creating account ID
  created_at

documents
  id            UUID / primary key
  project_id    Owning project; nullable, unassigned documents are null (project scoping)
  category_id   Owning category (required)
  title         Document title
  content       Document content (Markdown text)
  source        Document source (v1 only manual; future auto-filing marks its own source value)
  created_by    Creating account ID
  created_at / updated_at
```

The tables above are an outline, not the final DDL; column types, indexes, and how decomposition child tickets link to their parent (when one requirement splits into several development tickets) were settled in the first implementation phase, see Ch. 10.

Accounts and sessions have two more tables (Ch. 11):

```
users
  id            UUID / primary key
  username      Account name, case-insensitive and unique
  kind          human | agent (Ch. 18; default human; agents have no password and use API keys)
  password_hash scrypt hash (format scrypt$salt$hash), never plaintext; nullable — agents have no password (Ch. 18)
  display_name  Display name
  roles         Role array: a subset of pm / leader / engineer / reviewer / tester / deployer / ui_ux / video_producer / story_editor / planner / worker / reporter / guest / admin
  project_id    Assigned project (agent assignment, Ch. 11–12): nullable, unassigned means all projects; cleared when the project is deleted
  is_active     A deactivated account cannot log in; existing sessions become invalid immediately
  created_at / updated_at

projects
  id            UUID / primary key
  name          Project name, unique
  description   Project description
  type          internal | external (Ch. 18; default internal; external creation auto-creates one role agent per flow role; an admin may change the type afterwards, PATCH /api/projects/:id, ticket e21dda61)
  workflow_id   The project's chosen workflow (Ch. 19); NULL means no workflow chosen
  created_by    Creating account ID
  created_at / updated_at

sessions
  token         Bearer token (256-bit random value), primary key
  user_id       The account, deleted with the account
  expires_at    Expiry (7 days from login)
  created_at

API keys have one more table (Ch. 12):

```
api_keys
  id            UUID / primary key
  user_id       The account, deleted with the account
  name          Key name (filled in by the admin, for identification)
  key_hash      Scrypt hash of the key; only the hash is stored, never plaintext
  key_prefix    Key prefix (rl_ plus the first 4 characters), for listing and lookup
  created_at
  last_used_at  Last used time (informational)
  revoked_at    Revocation time; a value means invalid
  created_by    The admin who issued/rotated the key (ticket 46af7899, migration 032); NULL for rows issued before that ticket, or whose issuer was since deleted — the key page shows "unknown"
```

### Isolation and access

- A separate database account and connection string, not shared with WebTracker; the application layer only accesses data through the ticket system's own services.
- Backups and restores are scheduled independently; a restore test must not overwrite the WebTracker database.
- If WebTracker's UI ever needs to show a ticket summary, read it through the API; do not join tables across databases directly.

## 9. Agent Pickup and Handoff Rules

### Pickup: only pull your own queue

- Each agent subscribes to queues by role: a queue is defined as "tickets I can pick up by role" — waiting-for-pickup states plus any unowned ticket in a state I own. For example, an engineer agent sees `pending_dev` and an unassigned `in_dev`; a Reviewer agent sees `pending_review` and an unassigned `in_review`.
- Pickup is an atomic operation: switching into the in-progress state and writing the owner happen together, so two people or two agents cannot pick up the same ticket at once.
- Incremental processing: when an agent scans the queue again, tickets already handled, already in its hands, or already moved on are not processed again — only newly arrived and missing ones are filled in. Unless the user explicitly asks, there is no full re-pull or redo.
- A ticket in a state that is not yours is not yours to handle even if you can see it: don't switch its state on someone else's behalf. When someone else needs to handle it, the correct move is to finish your own step and hand it off properly.

### Handoff: state plus evidence, both required

- A handoff = one legal state transition + the required content for that transition in Ch. 6. When required content is missing, the system must block the transition instead of switching first and filling it in later.
- Forward handoffs carry output: decomposition carries the work list, development carries change notes, testing carries results, deployment carries the version and verification.
- Return handoffs carry reasons: a return to development states the items to change, a return to needs clarification states the specific questions, a failed deployment states the failure reason. The next person should not have to guess why the previous person sent it back.
- Once a handoff is done, the previous owner's work is finished; the ticket's further progress belongs to the owner of the new state. The previous owner can follow it through the transition records, but does not intervene.

> **One-line version:** agents recognize states, not people. See a state of yours, take it; when done, switch it to the next person with evidence; if it won't switch, something is missing — fill it in first, then switch.

---

## 10. Implementation Phases and Open Items

### Suggested phases (suggested, not locked)

1. **Phase 1 · Foundation:** independent database, ticket and transition record tables, enforced state machine and permission checks, ticket history lookup. First let people open tickets, switch states, and check traceability.
2. **Phase 2 · Agent access (locked, 2026-11-11):** role agents pick up tickets from queues and hand off, trialled first on the decomposition and development stages, verifying whether the handoff content is enough for the next person to use. Implementation in Ch. 12.
3. **Phase 3 · Source expansion:** connect the on-call alert source, and decide from usage whether notifications, boards, and statistics are needed.

### Open items (awaiting a decision)

- Decomposition parent/child links: when one requirement splits into several development tickets, use a parent ticket plus child tickets, or a work list inside one ticket? This affects the Ch. 8 data model.
- Whether ticket priority and severity fields are needed (for example severity), and whether they affect pickup order.
- For on-call tickets that only need handling and no development, whether they follow the full development chain or may be delivered directly from a specific state.
- UI form: start with an API plus a simple list page, or build a full ticket board from the start.
- Notifications: after a state transition, is the next owner actively notified, and through which channel? — PM monitoring (Ch. 13) has answered half of it: stall detection and reminder state are provided by the server, sending is the PM on-call agent's job; active notification for other state transitions is still undecided.
- Automatic document filing: the platform currently produces no files, so Document v1 only files manually archived documents. If the "Generate spec" step ever really produces a spec file, whether that feature files it into Documents with `source='spec_generation'` or manual filing stays the rule — awaiting a decision.

---

## 11. Accounts, Authentication, and Administration

> This chapter is locked (2026-11-11), matching the fourth decision in Ch. 3.

At first launch, requests carried a self-declared identity from the caller and the server only checked the permission matrix; this chapter changes "who is operating" to the real identity after login. Identity is no longer whatever the client claims: the actor of every ticket creation and transition is the account behind the login session.

### Accounts and roles

- An account has a username (case-insensitive, unique), a display name, a password, and one or more roles.
- An account also has a kind: `human` or `agent` (Ch. 18). Humans log in with a password; agents have no password and authenticate with an API key. The kind is set at creation and corrected by an admin in the Edit form when the backfill got it wrong.
- Thirteen roles in total: eleven flow roles (PM, Leader, Engineer, Reviewer, Tester, Deployer, UI&UX, Video Producer, Planner, Worker, Reporter) plus two account roles: `guest` (read-only, with the PM's visibility, no writes at all) and admin (`admin`). Neither of the two is a flow role and neither can switch ticket states.
- One account may hold multiple roles at once, for example engineer plus Reviewer. At transition time the system checks whether the account holds the role that transition requires; holding any matching role is enough, no identity switching needed.
- Accounts can be deactivated: once deactivated, login is impossible and existing sessions become invalid immediately.
- The database also locks the role list: `users.roles` has the CHECK constraint `users_roles_check`, allowing only subsets of the thirteen roles above. The UI&UX role was added to the CHECK by migration 014 (ticket 45e47047) — f5d2020 only changed the JS constant and missed the DB CHECK, so creating a ui_ux account was blocked on the live DB; 003 was updated in place to the full eight-role list, and 014 does DROP+ADD on existing databases (with a guard, see the migration 011 pattern in Ch. 15). The guest role was added to the CHECK by migration 016 (ticket 5519e03c), with 003 updated in place again to the full nine-role list. The planner, worker and reporter roles were added to the CHECK by migration 027 (ticket 4b487343), with 003 updated in place again to the full twelve-role list. The video_producer role was added to the CHECK by migration 034 (ticket de601e61), with 003 updated in place again to the full thirteen-role list.

### Passwords

- Passwords are stored hashed with Node's built-in `crypto.scrypt` plus a per-person random salt, in the format `scrypt$salt$hash`; no hashing library is introduced, and no plaintext is stored.
- Passwords are at least 8 characters. On login failure — account does not exist, wrong password, or deactivated account — the same generic error is always returned, without revealing which case it was.
- Agent accounts have no password (`password_hash` is NULL) and cannot log in with one: a password login for an agent account is rejected with the same generic error as a wrong password, so the failure does not reveal the account kind (Ch. 18).

### Sessions

- A successful login issues one opaque Bearer token (256-bit random value), valid for 7 days; the client sends `Authorization: Bearer <token>` on every request.
- On every request the server checks that the token exists, has not expired, and that the account is still active; if any check fails, the request is refused.
- Logging out deletes the session. When an admin resets an account's password, all of that account's sessions are revoked together — the equivalent of logging out on all devices.

### First activation: no default account

- The system ships with no accounts or passwords. When the `users` table is empty, the frontend shows the setup screen; the first admin creates their own account (username, display name, password).
- Once any account exists, the setup flow closes permanently (further calls return 403). The first admin holds both `admin` and `pm` roles, so they can open tickets right away; roles can be adjusted later in the admin UI.

### Admins

- An account holding the `admin` role can manage accounts (add, change display name / roles / active state, reset passwords) and view the system-wide overview: account count and list (without password hashes), ticket counts per state, total transition count, the latest 10 audit records, and database health.
- An admin cannot lock themselves out: the system refuses to deactivate the last active admin, and refuses to remove their admin role.
- **Admins do not bypass flow checks.** To switch a ticket's state, an admin's account must still hold the flow role that transition requires; `admin` by itself cannot open tickets, review, or deploy. An admin's power is seeing everything and managing accounts, not skipping the flow.

### Project assignment (agent assignment)

- In the admin UI, an admin can assign an account to one project (`users.project_id`, nullable); removing the assignment restores visibility of all projects. v1 assigns an account to at most one project; multi-project assignment is out of scope.
- Assignment is per account: API keys inherit their account's assignment, with no separate assignment.
- Public account data includes the assigned project (`project_id`, null when unassigned).
- Assignment does not affect the account's roles or active state; unassigned accounts (including all on-call accounts) keep their current behavior.

### Roles in the audit log

- A transition record's `actor_role` is the role actually exercised by that transition — the role the state machine requires for it — not a client-declared value, and not all the roles the account holds.
- Rejected attempts write no history row (ticket a0767724), but the validator still carries the role the attempt was made as (`attemptedRole`) in its result, so a caller that records the attempt can attribute it: when a rule applies, that rule's role; when no rule applies, the account's first flow role; if the account holds no flow role, `pm` (a placeholder, since the audit table requires one of the eleven workflow roles).
- The audit table locks the role list too: `ticket_transitions.actor_role` has the CHECK constraint `ticket_transitions_actor_role_check`, allowing only the eleven flow roles. The UI&UX role was added to the CHECK by migration 017 (ticket 16763904) — ui_ux was in the JS role lists but missing from the CHECK, so every transition by a ui_ux account failed with 500 on the live database. Guest and admin are deliberately excluded: guest is read-only and admin does not transition. The video_producer role was added to the CHECK by migration 035 (ticket de601e61), with 002 updated in place again to the full eleven-role list.

---

## 12. Agent Access (Phase 2)

> This chapter is locked (2026-11-11), matching Phase 2 in Ch. 10: role agents pick up tickets from queues and hand off, trialled first on the decomposition and development stages, verifying whether the handoff content is enough for the next person to use.

### API keys

- Agent programs do not log in with passwords: in the admin UI, an admin issues a long-lived API key for an account, in the format `rl_` plus 32 random hexadecimal characters, sent with the `X-API-Key` header.
- Keys are only for agent accounts (Ch. 18): creating a key for a human account is refused (403 `human_no_api_key`), and a key whose account is human — for example because the kind was corrected after the key was issued — does not authenticate. An agent account created by an admin gets its first key at creation; a human account never gets one.
- Only the hash is stored: keys are stored hashed with scrypt plus a random salt (same format as passwords), and the full key appears only once, in the response at creation time — never shown again, never logged, never stored in plaintext. Listings only show the name and the prefix (`rl_` plus the first 4 characters), for identification and lookup.
- Keys inherit the account's roles: key login and password login are the same account; flow role checks, the no-self-review rule, and audit records are exactly the same. The server cannot tell whether the caller used a session or a key, and does not need to. A key cannot use admin endpoints unless its account holds the `admin` role.
- Revocation takes effect immediately: an admin can revoke a key at any time, and it cannot authenticate afterwards; deactivating an account also invalidates all of that account's keys. Each successful use updates the key's last-used time (informational; a failed update does not affect that request).
- Audit — who/when/which role (ticket 46af7899, migration 032): each key row records who issued or rotated it (`created_by`, the acting admin's user id — `req.user.id` at the issuing route, not the key owner's `user_id`), when (`created_at`, and `revoked_at` on the old row at rotation), and which role agent the key belongs to (`user_id`). The dedicated key page (Ch. 18) shows the issuing admin's name per key; a NULL `created_by` — rows issued before this ticket, or an issuer since deleted (the FK is `ON DELETE SET NULL`, so deleting an admin never blocks admin removal and never deletes the key) — reads "unknown".

### Pickup queues

- `GET /api/queue` only returns tickets the caller can currently pick up: filtered by the roles the caller holds, each entry carrying its next transition (destination, role, kind, whether a reason and handoff note are required). The frontend has a "Claimable" tab showing this queue.
- The "Claimable" tab is not redundant (2026-11-11, ticket 6cac9d1f): the state tabs list all tickets in that state (limited only by project scope, regardless of who is looking or whether they can pick it up); "Claimable" only lists tickets the caller can pick up by role, so a multi-role user sees pickup tickets from every claimable state on one page, each with its next transition. A Reviewer, for example, sees `pending_review` tickets and any unassigned `in_review` ticket whose owner was removed (ticket c1ff08e3); the same holds for Tester (`pending_test`, unassigned `in_test`) and Deployer (`pending_deploy`, unassigned `deploying`). `GET /api/queue` must not be removed: the PM's hourly check and the UI's Claimable tab use it.
- The trial scope covers only the decomposition and development stages: `requirement` waits for the Leader to take it for decomposition, `pending_dev` waits for an engineer to take it for development. In-progress states (decomposing, in dev, and so on) normally already have owners and are not in the queue — but a ticket whose owner was removed (for example when an admin deletes the owner's account, ticket c1ff08e3) returns to the queue: any non-terminal state except the two clarification states is claimable while its assignee is null, and the role that may claim it is the role of that state in the workflow's roles map. Clarification states never enter the queue: they wait for the PM's answer. Terminal states are never claimable. One exception (ch. 40, ticket d9f355b4): a ticket whose dependencies are unmet or whose files overlap with an in-progress ticket still appears in the queue, but cannot be claimed until its dependencies have reached a terminal state and no in-progress ticket overlaps its files.
- Claiming in place (`POST /api/tickets/:id/claim`): when the queue shows a next step of kind `pickup` whose destination is the ticket's current state, the caller takes over the work without moving it. The claim is a status-preserving assignment, not a transition — same-state transitions are forbidden and the transition table is unchanged. An in-place claim on a development state (`pending_dev` or `in_dev`) of the Default definition also records the claimer as the ticket's developer (`developer_id` — ticket b6fdf0c2, Ch. 43; an `in_dev` reclaim overwrites a stale value, since the claimer is doing the rework now). Claims on review / test / deploy states, on Leader states, or on custom workflows leave `developer_id` untouched. The endpoint refuses an already-owned ticket (409 `already_assigned`), a caller who does not hold the state's role (403 `wrong_role`), a terminal ticket (403 `terminal`), a clarification ticket (403 `not_claimable`), a caller claiming their own review or test (403 `self_work`), a ticket whose dependency has not reached a terminal state (403 `dependency_unmet`), and a ticket whose files overlap an in-progress ticket (403 `file_conflict`). The claim writes one audit row with from and to both set to the current state. The ticket detail page shows a "Claim this ticket" button for an unowned ticket in a claimable state when the viewer holds the state's role, unless the ticket is blocked by sequencing or files (ch. 40, ticket d9f355b4) — then it shows the blocked reason instead. The same dependency / file checks also run on a pickup through `POST /api/tickets/:id/transitions` (ticket 09495bf3): picking up a blocked ticket that way is refused with the same 403 `dependency_unmet` / `file_conflict` and `blocking` array, with no history row written (ticket a0767724), and the detail page re-renders the blocked reason for a transitions pickup too. The same pickup also enforces the already-assigned check (ticket c6c5a61f): a pickup on a ticket assigned to a different agent is refused 409 `already_assigned` (`This ticket already has an owner.`), the same error as the claim endpoint, with no history row written (ticket a0767724); an unassigned ticket may be picked up by any eligible actor, and the same actor may pick up their own claimed ticket. The platform cannot distinguish two callers sharing one account (the chat-side Engineer and the Engineer service share the engineer account), so a same-account pickup is not blocked — the guard there is process, not code: never chain claim and transition in one command without checking the claim result; a 409 means stop.
- Sending a ticket back for correction (ticket a0767724): a Leader may send a `pending_dev` ticket back to `decomposing` with a reason when its plan or handoff needs correction. The move is Leader-only, returns the ticket to the Leader's queue unassigned (decomposing is owned by whoever claims it), and writes a normal applied row — the history shows the clean round trip. The plan (`depends_on` / `files`) may be edited while the ticket sits in `decomposing`, and the claim-block checks read the live plan at the next pickup, so a correction is re-checked automatically. The plan PATCH (`PATCH /api/tickets/:id/plan`) also works on an `in_dev` ticket: it only refuses a terminal ticket.
- Pickup is still an atomic operation: switching into the in-progress state and writing the owner happen together (Ch. 9), so two parties cannot pick up the same ticket. The incremental processing rule does not change: when an agent scans the queue again it only fills in newly arrived and missing items, and does not redo handled tickets.

### Project assignment and scope enforcement

- An assigned account's pickup queue (`GET /api/queue`) and ticket list (`GET /api/tickets`) only return tickets in that project; passing another project's filter cannot widen the scope. Uncategorized tickets are out of an assigned account's scope.
- When an assigned account tries a state transition on another project's ticket, the server refuses directly (403 `out_of_scope`) and writes no history row (ticket a0767724). The scope check runs before the state, role, and no-self-review checks (Ch. 6).
- Ticket detail (`GET /api/tickets/:id`) and transition history (`GET /api/tickets/:id/transitions`) use the same scope check (`stateMachine.checkProjectScope`, added by ticket 8d030ed9): an assigned account may only read tickets in its own project; a cross-scope read returns 403 `out_of_scope` and leaves an audit record. A rejected read writes one `rejected` row in the audit table, with from_status and to_status both set to the ticket's current state (a read points at no new state); a rejected transition writes no row (ticket a0767724).
- Enforcement is server-side, not just frontend blocking: the frontend project filter is only a display; the real scope is enforced by the backend at five points: queue, list, transition, detail, and history.
- Unassigned accounts behave as before: queues and lists see all projects, and transitions, detail, and history have no scope limits.

### Handoff notes

- Handoff notes are required for the two trial handoffs: when decomposition hands off to development (decomposing → pending dev), attach the work list; when development sends for review (in dev → pending review), attach change notes and self-test results. When the handoff note is blank or missing, the transition is blocked by the system (400 `handoff_required`), not switched first and filled in later.
- Other transitions may carry a handoff note or not; when attached it is recorded in the transition record, visible in both the ticket history and the ticket detail page.
- Whether the handoff is sufficient is judged by the next person: after receiving the handoff note, if they find it insufficient, no new state is needed — send the ticket straight back with the existing needs-clarification mechanism and state the specific questions. The frontend points out this return path next to the latest handoff note. Whether the handoff is sufficient is what the Phase 2 trial verifies; it is not pre-judged by the system.
- Missing required content (a reason or a handoff note) is a validation error, returning 400; a mismatched role, an illegal transition, or reviewing your own work is an authorization error, returning 403. Neither kind of rejected attempt writes a history row (ticket a0767724): the error response carries the reason.

### Trial scope notes

- API keys themselves are not stage-limited: key authentication is the same as session authentication, and a call is not blocked just because a stage is outside the trial scope. "Trial" means the required handoff notes currently cover only the decomposition and development stages, and handoff sufficiency is verified on those two stages. The pickup queue is not stage-limited: any non-terminal state except the two clarification states is claimable while its assignee is null (see ch. 14). One exception (ch. 40, ticket d9f355b4): a ticket whose dependencies are unmet or whose files overlap with an in-progress ticket still appears in the queue, but cannot be claimed until its dependencies have reached a terminal state and no in-progress ticket overlaps its files. Other stages follow the original rules, with no agent-specific limits added.

### PM monitoring

- The PM polls `GET /api/monitor/stalled` every 15 minutes for stalled tickets in scope (Ch. 13). All three monitoring endpoints require the PM role and go through the same project scope check (`stateMachine.checkProjectScope`); a reminder or escalation record across projects returns 403 `out_of_scope`.

---

## 13. PM Monitoring (Stall Prevention)

> This chapter implements ticket c3f13041: the PM owns keeping the whole task running smoothly and not getting stuck, checking once every 15 minutes and reminding members.

### What counts as stalled

- In a working state (`decomposing`, `in_dev`, `in_review`, `in_test`, `pending_deploy`) for over 30 minutes with no transition at all, or in `needs_clarification` for over 30 minutes with no reply.
- The clock is the latest applied transition record (`ticket_transitions`.`created_at`), not `tickets.updated_at`: moving a ticket to another project also updates `updated_at`, and rejected attempts write no row at all (ticket a0767724), so they cannot reset the clock either.
- Deliberately excluded: `requirement`, `pending_dev`, `pending_review`, `pending_test` (queue states waiting for pickup) and `needs_acceptance_clarification`. The spec lists only the five working states plus needs clarification; if the Leader wants waiting-for-pickup queues monitored too, change one line in `server/monitor.js` (`STALLED_STATES`).

### Stalled on the Gantt (display rule, not the monitor rule)

- Ticket 78462e97 adds a separate, display-only stalled flag on the Gantt view: a ticket in a working state (`decomposing`, `in_dev`, `in_review`, `in_test`, `pending_deploy`) with no transition for 6 hours or more gets an amber border on its bar, a Stalled badge, and can be isolated with the "Stalled only" toggle. It is not the monitor rule: the threshold is 6 hours (not 30 minutes) and `needs_clarification` does not count — on the Gantt a ticket waiting on the PM is waiting, not stuck in someone's hands. The threshold was 36 hours until ticket 8f481f82 retuned it to 6h (3× the median ticket lifetime of 2h, measured 2026-12-09): the 36h flag almost never fired because only 3 of 182 tickets ever lived past 36h.
- The clock is `tickets.updated_at` (every applied transition bumps it), because the Gantt's data carries no transition timestamps. A project move also bumps `updated_at`, so it resets the display clock — unlike the monitor, whose clock is the latest applied transition. A display approximation, documented in `src/helpers.ts` (`isStalledTicket`).
- Custom workflows follow the monitor's generic rule (Ch. 15): a non-terminal state with no outgoing pickup transition counts as stalled after 6 hours; a state with a pickup transition is a queue and never counts.
- P2 (row virtualization for 200+ rows) was measured and not built: rendering 300 rows server-side takes ~15 ms (100 rows ~9 ms, 500 rows ~27 ms), so no virtualization is needed at current scale; re-measure if the ticket count grows past 500.

### Division of labor: the server detects, the on-call agent sends

- The Relay server has no channel into Muse chat rooms, so "notify the role chat room" cannot be done by the server directly. The division is:
  - Server: detect stalls, save reminder state (the `monitor_reminders` table), de-duplicate, decide whether to escalate, and provide polling endpoints for the PM.
  - PM on-call agent: call `GET /api/monitor/stalled` every 15 minutes, send reminders for tickets where `needs_reminder` is true and call `POST .../reminded` to report back; escalate tickets where `needs_escalation` is true to the main chat room for Dylan and call `POST .../escalated` to report back.
- The 15-minute rhythm is controlled by the PM on-call schedule (outside the repo); the server only provides "who needs reminding now" state. The server itself runs no scheduled tasks (no new dependencies).

### Reminder state and de-duplication

- Each ticket has at most one row in `monitor_reminders`, distinguished by "stalled episode": the episode key is the latest applied transition's id. As soon as a ticket has a new transition, the episode changes, the reminder count restarts from 0, and the escalation state clears — no hook on the transition path is needed; the server just compares the key on read.
- At most one reminder per ticket per 15-minute cycle: `needs_reminder` is only true when "never reminded" or "the last reminder was at least 15 minutes ago". After reminding, the PM calls the ack endpoint, which writes `last_reminded_at`; checking again within 15 minutes will not flag it again. Even if the PM does not ack in time, the next poll still sends only one reminder (one per cycle).
- Escalation: when the same episode has been reminded 3 times (about 45 minutes) and is still stalled, `needs_escalation` becomes true. After the PM escalates, they call the ack endpoint, which writes `escalated_at`; each episode escalates at most once. Reminders continue every 15 minutes after escalation (the ticket is still stuck) until the ticket moves and the episode ends. After the 3rd reminder, the next poll flags escalation right away; the PM may also re-check immediately after sending the 3rd reminder and escalate within the same cycle. Both approaches satisfy "escalate after 3 reminders".
- The responsible role for `needs_clarification` is the PM: the reminder's target is the PM themselves — the polling PM agent should add the clarification directly (their own job) instead of forwarding a message to themselves.

### Endpoints (all require the PM role, all go through the project scope check)

- `GET /api/monitor/stalled`: all stalled tickets in scope, each with `stalled_since`, `stalled_minutes`, `reminder_count`, `last_reminded_at`, `escalated_at`, `needs_reminder`, `needs_escalation`, `notify_role` (the responsible role), and `next_actions` (that role's next legal transitions — "what it takes to unstick it").
- `POST /api/monitor/stalled/:id/reminded`: records a sent reminder; the count for the same episode goes up by 1, and a new episode resets it to 1. A ticket that is not currently stalled returns 400 `not_stalled`; a non-PM returns 403 `wrong_role`; cross-project returns 403 `out_of_scope`.
- `POST /api/monitor/stalled/:id/escalated`: records an escalation; each episode accepts it once — before 3 reminders, or after an escalation, returns 400 `not_due`.

### Notes

- Migration 009 is the `monitor_reminders` table. The CHECK constraint gap (the 14th state `needs_acceptance_clarification`) is handled by migration 011 (ticket 16f227ff): the three CHECK lists in 001/002 gain the 14th state, and 011 fixes existing databases with DROP+ADD.
- Not verified: the migration SQL and upsert statements have not actually run on a live PostgreSQL instance (no database on this machine); before merging and deploying, run one full cycle on a develop preview environment with real tickets (stalled → reminder → 3 times → escalation).

---

## 14. Custom Workflows

> This chapter implements ticket 3269ec1c: a project can customize which role owns each state, replacing the hard-coded built-in mapping; the built-in flow behaves exactly as it does today. Ticket 7c2fefc5 (Ch. 19) later removed the Default concept: there is no default workflow anymore — a project chooses its workflow, and a project with no chosen workflow has none.

### Motivation

The Ch. 5/6 state machine and role mapping are hard-coded in the program: pending dev always waits for the engineer, in test is always the Tester. When a different project wants different staffing (for example, a project's pending dev is first picked up by the Tester to write the test plan), the only option used to be changing the code. Custom workflows move the "state → role" mapping into the database: each project can have a named workflow, and ticket routing, pickup queues, and stall reminders all follow the project's chosen workflow.

### Data model

- The `workflows` table (outline in Ch. 8, DDL in migration 010): `name`, one `{role, responsibilities}` per state (`roles` JSONB), `states` / `transitions` JSONB (Ch. 15). Since migration 020 there are no `is_default` / `is_active` flags: the project's chosen workflow is `projects.workflow_id`.
- The shape of `roles`: all 14 states are required, extra keys are rejected. For a non-terminal state, `role` must be one of the 12 workflow roles (pm / leader / engineer / reviewer / tester / deployer / ui_ux / video_producer / story_editor / planner / worker / reporter), and `responsibilities` must be a non-empty string; for a terminal state (`delivered` / `cancelled`), `role` must be `null` and `responsibilities` a string. The validator is `validateRolesMap` in `server/workflows.js`.
- `story_editor` (label "Story Editor", ticket e599f389) is the twelfth workflow role, added for YouTube flow v2 story framing / narrative polish states, following the `video_producer` shape (de601e61): JS role lists (auth/stateMachine/onboarding labels, frontend helpers/quick-create), DB CHECK widenings 043 (users roles, 14), 044 (actor_role, 12 flow) and 045 (workspace_role_assignments, 12 flow), with 003/002/036 updated in place. It is a distinct role and slot — initially the PM doubles in it, which is staffing, not an alias. No workflow definition changed in that ticket: partner Workspaces (youtube-dory, youtube-james) stay pinned to flow v1 with nine slots; the default Workspace gains the tenth slot only once flow v2 is published and its pin upgraded, because provisioning derives slots from the pinned definition (no hardcoded slot count). Publishing flow v2, upgrading the pin, and creating/provisioning the story_editor agent and key are admin-session steps for Dylan, never API-key actions. Ch. 11's role counts predate this role and are left as-is (locked chapter).
- Name uniqueness: (`project_id`, `name`) is unique within a project; a collision returns 409 `workflow_name_taken` (following the projects convention: the service turns 23505 into 409). Global workflows share one namespace: the (`project_id`, `name`) index cannot enforce it (Postgres treats NULL `project_id` values as distinct), so migration 021 adds a partial unique index on (`name`) WHERE `project_id` IS NULL, and the same 409 applies.

### Scope and the project's chosen workflow

- **Global workflows**: a workflow with `project_id` NULL is Global — visible to every project and usable by any of them. Multiple Global workflows are allowed; there is no single default.
- **A project chooses its workflow**: `projects.workflow_id` names the project's chosen (primary) workflow. It is set at project creation (`POST /api/projects` accepts an optional `workflow_id`, which must be a Global workflow) or later through the active-workflow endpoints (`GET` / `POST /api/projects/:id/active-workflow`; the endpoint names are kept, they now read and write `projects.workflow_id`). Passing `workflow_id` null clears the choice — the project then has no workflow.
- **A workflow's project is re-assignable**: `PATCH /api/workflows/:id` accepts `project_id` — move the workflow to another project, or set it NULL to make it Global. The target project must exist (400 `unknown_project`). A workflow that is any project's chosen workflow cannot actually be moved (400 `workflow_in_use` — change that project's workflow first), or the project would point at a workflow belonging to another project. The guard compares before it fires (ticket 89ca5517): a `project_id` equal to the workflow's current project (null and '' equivalent), or an omitted `project_id`, is not a move, so a chosen workflow is editable in place and definition edits publish a new version as usual; the editor likewise omits an unchanged `project_id` on update, and a failed save keeps the form open with its edits and a visible error beside Save.
- **Deletion rules**: a workflow with tickets cannot be deleted (400 `workflow_in_use`); a workflow that is any project's chosen workflow cannot be deleted either (400 `workflow_used_by_project` — change that project's workflow first). The tickets keep working because the tickets guard refuses the delete. A workflow neither referenced by tickets nor chosen by a project can be deleted directly.

### Seed — historical (pre-020)

- Migration 010 wrote one workflow named `Default` with `INSERT ... SELECT ... WHERE NOT EXISTS (SELECT 1 FROM workflows WHERE is_default)`, its content equal to the current built-in flow, so existing behavior was completely unchanged at the time. Migration 020 turned that row into an ordinary Global workflow (same name, no longer the default) and assigned it to every project that had no chosen workflow.
- The built-in flow's role mapping is derived from the `TRANSITIONS` in `server/stateMachine.js` (each state takes the role of the first rule whose `from` is that state): requirement→leader, decomposing→leader, needs_clarification→pm, pending_dev→engineer, in_dev→engineer, pending_review→reviewer, in_review→reviewer, pending_test→tester, in_test→tester, needs_acceptance_clarification→pm, pending_deploy→deployer, deploying→deployer, delivered / cancelled→null.
- **The responsibilities text is mine**: no existing document or program had ready-made wording, so I wrote the responsibility sentence for each state of the built-in flow fresh for this ticket (see `BUILTIN_RESPONSIBILITIES` in `server/workflows.js`); it was not copied from an existing document.
- The seed JSON and `BUILTIN_WORKFLOW_ROLES` in `server/workflows.js` are exactly the same: generate it from the program (node reads workflows.js and prints the JSON, then write it into the SQL) — never hand-copy two copies.

### Role resolution: two layers

`workflows.getRoleMap(db, projectId)` returns the roles map in effect for that project:

1. The project's chosen workflow's roles map (`projects.workflow_id` → that workflow row);
2. Otherwise the built-in `BUILTIN_WORKFLOW_ROLES` constant in the program (derived from TRANSITIONS, see above).

A null `projectId` (uncategorized tickets) goes straight to the built-in map. Both queries are written in fixed form so the test fake can handle them: `SELECT * FROM projects WHERE id = $1`, and `SELECT * FROM workflows WHERE id = $1`.

### Three integration points for role resolution

- **Transitions (`transitionTicket` in `server/tickets.js`)**: inside the transaction (using the passed-in client), first fetch the role map with `getRoleMap(db, ticket.project_id)` and pass it to `validateTransition` as `roleOverrides`. `validateTransition` and `allowedTransitions` in `stateMachine.js` each take an optional `roleOverrides` parameter (a state→role map): when an override exists, the required role for that rule's `from` state becomes the override's role (only when the override is one of the 12 workflow roles); the returned rule's role also becomes the overridden role, so the audit row records it correctly. The cancel rule stays PM-only and takes no override. Without `roleOverrides` the behavior is exactly as today.
- **Pickup queue (`listClaimable` in `server/tickets.js`)**: no hard-coded state list. Any non-terminal state except the two clarification states is claimable while its assignee is null; the responsible role comes from the ticket's own workflow roles map (cached once per project), and a ticket is only listed when the caller holds that role. `next_transition` is the claim the caller would make (`claimNextTransition`, shared with the list's Next-step column): the pickup rule when the state has one, the forward rule from a start state, otherwise an in-place pickup signal whose destination is the ticket's current state. Clarification states never enter the queue (they wait on the PM's answer); terminal states are never claimable. One exception (ch. 40, ticket d9f355b4): a ticket whose dependencies are unmet or whose files overlap with an in-progress ticket still appears in the queue, but cannot be claimed until its dependencies have reached a terminal state and no in-progress ticket overlaps its files. (Ticket c1ff08e3: a ticket whose owner was removed returns to the queue instead of becoming an invisible orphan.)
- **PM monitoring (`listStalled` in `server/monitor.js`)**: each stalled ticket's `notify_role` and `next_actions` are resolved from that ticket's own project role map (cached once per project); `next_actions` passes the ticket's role map to `allowedTransitions` as `roleOverrides`. The original `responsibleRole(status)` (built-in derivation) is kept and exported, as the fallback and for existing tests.

### Endpoints

| Method | Endpoint | Notes |
| --- | --- | --- |
| `GET` | `/api/workflows?project_id=` | List; an assigned account only sees its own project's workflows plus the global ones; cross-project returns 403 `out_of_scope` |
| `GET` | `/api/workflows/:id` | One workflow; same scope check (a workflow with `project_id` null is global and visible to everyone) |
| `POST` | `/api/workflows` | Create (Admin only; name required, unknown project 400, duplicate name 409, roles validation 400). `project_id` null = Global; multiple Global workflows are allowed |
| `PATCH` | `/api/workflows/:id` | Update name / roles / `project_id` (Admin only; moving to another project or to Global — unknown project 400; a workflow chosen by a project cannot actually be moved, 400 `workflow_in_use`; same-value or omitted `project_id` edits in place, ticket 89ca5517) |
| `DELETE` | `/api/workflows/:id` | Delete (Admin only; see deletion rules) |
| `GET` | `/api/projects/:id/active-workflow` | Returns `{workflow}`: the project's chosen workflow, or `null` when none is chosen |
| `POST` | `/api/projects/:id/active-workflow` | Body `{workflow_id: string \| null}`, null = clear the project's chosen workflow (Admin only) |

### Frontend

- Admin → Workflows tab (only shown to Admins), loading the project's workflows and active workflow when opened. Changes (create / update / delete / set active) are Admin only; the PM can read workflows (opening a ticket still needs to read them) but cannot write.
- The workflow admin screen (`src/WorkflowsPanel.tsx`, layout follows the card+table+form style of ProjectsPanel): project filter, workflow list (name, Active badge for the selected project's chosen workflow, per-state role summary), create form (name + project selector with a Global option + one row per each of the 14 states: role dropdown + responsibilities text field; a new workflow's initial values come from the built-in flow's roles), edit form (same structure, including the project selector), set-active button, clear-workflow button, delete button; backend error messages show on the screen. Role dropdown options use the 12 workflow roles (not admin), with labels from `ROLE_LABELS` in `helpers.ts`.
- Editing the states and transitions themselves (the state machine editor) is Ch. 15: this chapter's form structure has been extended into three sections, States / Transitions / Roles.

### Notes

- Historical (pre-020): the migration 010 SQL had not actually run on a live PostgreSQL instance when this chapter was written (no database on this machine); the note asked to confirm on a develop preview environment that the Default workflow was written correctly and that existing tickets' transitions, queues, and monitoring behaved unchanged. That verification happened when 010 shipped.
- The live DB CHECK constraint missing the 14th state is handled by migration 011 (ticket 16f227ff, not this ticket's concern).

---

## 15. Custom Workflows: State Machine Editor

> This chapter implements ticket baebf8b7: a workflow is no longer just a role mapping — the states and transitions themselves can be customized; choose the workflow when opening a ticket; a ticket with no workflow follows the project's chosen workflow, or the built-in 14-state flow when the project has chosen none (Ch. 19).

### Motivation

A Ch. 14 workflow can only change "which role owns a state": the 14 states are hard-coded in `stateMachine.js` — no adding states, no renaming, no reordering, and short flows cannot be built. None of the three flows Dylan wants is a development flow:

1. User requirement → Feature planning → User confirmation → Generate spec → Delivered
2. User requirement → Feature planning → Generate spec → Delivered
3. System event → Create incident → Closed

This chapter turns the state machine into data: each workflow carries its own states and transitions, and the editor lets Dylan add flows himself later. The three flows are the first acceptance examples, not hard-coded templates (the fixtures only live in `server/workflowExamples.js` for tests and editor reference, never as a migration seed).

### Core decision: each ticket follows one workflow definition

- A ticket picks a workflow when it is opened and never changes it afterwards (`tickets.workflow_id`, `ON DELETE SET NULL`).
- A ticket with no `workflow_id` follows the built-in 14-state flow (Ch. 5); the built-in flow is the fallback definition, not a special code path — the state machine functions became definition-driven (`validateTransitionFor` / `allowedTransitionsFor` / `legalTransitionsFor` / `isTerminalFor` / `startStateFor`), and the old functions (`validateTransition` and friends) are now wrappers around the built-in definition, behavior unchanged.
- Definition resolution order (`workflows.definitionForTicket`): the ticket's `workflow_id` → that workflow's states / transitions / roles; no workflow → the built-in definition. When a ticket points at a workflow row that does not exist, return `missing: true` and the caller treats it as an internal error (500) — **do not silently fall back to the built-in flow**, because a fallback would leave the ticket in an unknown state. The deletion rule (a workflow with tickets cannot be deleted) and the foreign key make this unreachable in practice.
- A project's chosen-workflow role map (Ch. 14) **only applies to tickets with no workflow of their own**. A ticket on a workflow — including one carrying the built-in definition — follows that workflow's own roles map. Reason: the chosen workflow is "which role mapping this project's development flow uses", and a ticket on its own workflow is not governed by the project's mapping.

### Data model

- The `workflows` table gains `states` JSONB and `transitions` JSONB (migration 013). State: `{code, label, sort_order, is_start, is_terminal}`; transition: `{from, to, role, requiresReason, requiresHandoff, kind, selfCheck}`. The field formats match the existing `TRANSITIONS` constant: transitions use camelCase (`requiresReason` / `requiresHandoff` / `selfCheck`), states use snake_case (`sort_order` / `is_start` / `is_terminal`).
- The `tickets` table gains `workflow_id UUID REFERENCES workflows(id) ON DELETE SET NULL` plus the index `idx_tickets_workflow` (migration 013). Historical: the Default workflow row's states / transitions were generated by node from `stateMachine.js` (14 states, 18 non-create transitions) and filled in only when states was empty; after migration 020 that row is an ordinary Global workflow.
- **DB state CHECK removal (migration 012)**: the three constraints `tickets_status_check`, `ticket_transitions_from_status_check`, and `ticket_transitions_to_status_check` are all DROPPED (all `IF EXISTS`, not re-added). State legality is now validated by the application layer against the ticket's workflow; the database layer can no longer spell out every workflow's state list. Migrations 001/002 were updated in place (state CHECKs removed, source / actor_role / result CHECKs kept, with a note in the file header that 012 removed them). Migration 011 adds a guard (DO block): the CHECK is only re-added when all stored states are within the 14 built-in states — because the server re-runs all migrations on every startup, an unconditional re-add after 012 ships would fail on every startup once a custom-state ticket exists, and block migrations 012/013 and later. Migration 011's own purpose is unaffected: when it first applies, all stored states are built-in states, so the guard always passes.

### Validation rules (`workflows.validateWorkflowDefinition`)

States: non-empty; code is lowercase snake_case and unique; label is non-empty; exactly one start; at least one terminal; a listed `cancelled` must be terminal. Transitions: from/to must be existing states; from ≠ to; kind is one of `forward` / `backward` / `pickup` / `clarify` / `return`; requiresReason / requiresHandoff are booleans; backward / return must require a reason; role must be one of the 12 workflow roles; no duplicate (from, to). Roles: cover exactly this workflow's states (`validateRolesMap` generalized to take a states parameter, defaulting to the built-in 14 states; role failures keep the old error code `invalid_roles`, structure failures are `invalid_workflow`). Structure: every non-terminal state has at least one exit; all states are reachable from the start (a listed `cancelled` counts as reachable).

### Implicit rules: create and cancel are not stored in the workflow

- **create**: NULL → start state, opened by the PM. The ticket creation API's audit row has `to_status` set to that workflow's start state.
- **cancel**: PM, any non-terminal state → `cancelled`, reason required. Applies to all workflows, never listed in the workflow's transitions.
- **`cancelled` is the universal cancel target**: even when not listed in the workflow's states it counts as terminal; a listed `cancelled` must be terminal. The state machine always answers terminal for it; transition validation allows `to_status='cancelled'` even when it is not in states.

### Roles: the relationship between a transition's role and the roles map

- One state has exactly one responsible role (the Ch. 14 model is unchanged) — with one exception (ticket a0767724): a transition performed by a different role than the state's owner keeps its own role. In the built-in flow, pending_dev is picked up by an engineer but sent back to decomposing by the Leader, so the roles map's engineer must not rewrite the return's leader role (see `effectiveTransitionRole` in `server/stateMachine.js`). Otherwise a transition's role is "the role at design time for that flow", and the roles map is "the roles this workflow assigns". At validation time the roles map overrides the transition's role (the Ch. 14 override mechanism, now also applied to custom flows).
- So **changing only the roles map does not require changing the transition table**: swapping a state's role is a legal roles-only update, and the transition table does not need to follow. On save, the server re-derives each transition's role from the roles map (`normalizeDefinition`), keeping the stored rows consistent — except a backward transition (kind `return` or `backward`), whose role is set by the workflow designer and kept as passed in (ticket a0767724); re-deriving it would silently change who may send work back on every save. Tradeoff: reassigning a state's owner no longer changes who may return work from that state. At execution time the roles map is always authoritative for the transitions the state's owner performs.
- Role / responsibility definitions live on Admin / User, noting which workflow they target (reading requirement 3): user roles are still global; per-workflow differences are decided by each workflow's own state→role mapping — the same person is a leader for one state in workflow A and an engineer for another state in workflow B. Implementation: (a) the workflow editor defines state→role + responsibilities per workflow (marked with the owning workflow); (b) the Admin Users page adds a derived display: the states each user owns in each workflow (matching their global roles against each workflow's role map), marked with the workflow name. The alternative (a separate `workflow_user_roles` table, authorizing roles per workflow) was considered and not adopted: it conflicts with the existing "an account holds global roles" model, and the core of the requirement is "the same person owns different states in different workflows", which the roles map already expresses.

### Transition validation, queue, monitoring, ownership

- **Transitions (`transitionTicket`)**: validated against the ticket's definition; a custom-flow ticket's roleOverrides is its own workflow's roles map, while a built-in flow ticket keeps the project's chosen-workflow role map. Returns (`kind=backward` / `return`) require a reason, enforced by the state machine's requiresReason.
- **Queue (`listClaimable`)**: the queue follows the ticket's definition, not whether it carries a workflow id. Any non-terminal state except a clarification state is claimable while its assignee is null, and the caller must hold the state's role from the roles map. A clarification state is one entered only through clarify transitions, computed from the definition, so custom workflows get the same rule without hard-coding the built-in clarification states. `next_transition` is the claim (`claimNextTransition`, shared with the list's Next-step column): the pickup rule when the state has one, the forward rule from a start state, otherwise an in-place pickup signal. Claiming in place is a status-preserving assignment (`POST /api/tickets/:id/claim`), not a transition. One exception (ch. 40, ticket d9f355b4): a ticket whose dependencies are unmet or whose files overlap with an in-progress ticket still appears in the queue, but cannot be claimed until its dependencies have reached a terminal state and no in-progress ticket overlaps its files.
- **Monitoring stalled (`listStalled` / `isStalledState`)**: the built-in flow keeps the Ch. 13 `STALLED_STATES` list (`pending_deploy` is included as an established exception: deployment is the last step, and it is not worth deriving it from transition kinds); custom flows use the general rule: **non-terminal, and not a waiting-for-pickup queue state (no exit pickup transition), with no transition for over 30 minutes**. Reason: a ticket waiting for pickup is not stuck, it is waiting for someone to take it; any other in-progress state with no movement for over 30 minutes is stuck, consistent with the 30-minute threshold in Ch. 13. `notify_role` and `next_actions` are resolved from the ticket's own workflow (custom: roles map or the first exit transition's role; built-in: project role map + `responsibleRole` fallback). In practice the candidate set can no longer be pre-filtered by state; it reads all tickets in scope and filters them in JS by definition (each workflow's / project's definition and role map cached once).
- **Ownership (custom flows, `nextOwnershipForCustom`)**: pickup / cancel are claimed by the actor; everything else hands off, clearing the assignee and waiting for the next role to pick it up. `developer_id` is untouched; custom flows have no self-check (self-check is a Review / testing / deployment rule of the development flow).
- **Ownership discriminator (ticket b6fdf0c2)**: ownership follows the ticket's workflow *definition*, not whether it carries a workflow id. `transitionTicket` keeps `isCustom = !!ticket.workflow_id` for the roles map, but selects the ownership rule with a separate discriminator, `workflows.isBuiltinDefinition(resolved.definition)` — a semantic compare of states + transitions against the built-in definition, ignoring roles. A ticket on the Default definition (stored, or with no workflow at all) gets the built-in ownership rule: pickup records the developer, and a return to `in_dev` goes back to them. A genuinely custom flow keeps the generic rule above, which never records a developer — there is no canonical developer role in a custom workflow. **Drift case**: if an admin edits the Default workflow in the editor, its definition stops matching the built-in one and its tickets fall to the custom path (developer not recorded, returns unassigned). That drift is detected by `isBuiltinDefinition` elsewhere but is out of scope here; do not "fix" it by matching on the workflow's name. The same discriminator governs the in-place claim (`claimTicket`): a claim on a development state of the Default definition records the developer, other claims do not (Ch. 12).

### Opening a ticket with a workflow

- `POST /api/tickets` accepts `workflow_id`. Omitted, the ticket follows the project's chosen workflow; on a project with no chosen workflow and no explicit workflow the creation is refused (400 `no_workflow`) — nothing is silently fallen back to. An uncategorized ticket (no project) with no explicit workflow follows the built-in flow (creation now requires a project, ch. 62; this covers pre-existing rows). An unknown workflow returns 404; a project workflow may only be used for tickets in its own project, otherwise 400 `workflow_project_mismatch`; a global workflow (`project_id` NULL) may be used for any project. A new ticket's state is that workflow's start state.
- `GET /api/meta/transitions?workflow_id=` returns that workflow's legal transitions (no parameter = the built-in table, unchanged).
- The frontend New ticket form adds a workflow dropdown: the empty option reads "Use the project's default workflow" (ticket 31fccba3; it used to read "Project's chosen workflow" with a project selected and "Built-in flow (14 states)" without one). The rest are the usable workflows (that project's or global ones). The row named `Default` is an ordinary Global workflow now and appears in the list like any other.

### Workflow editor (Admin / PM)

- `src/WorkflowsPanel.tsx` heavily revised: states editor (label, code, move up/down, start radio, terminal checkbox, add / delete; renaming a code automatically re-points every transition that references it; deleting a state also deletes its transitions and roles entries), transitions editor (from / to dropdowns, kind dropdown forward / backward / pickup / clarify / return, requiresReason / requiresHandoff checkboxes, role shown as derived read-only from the from-state), roles table driven by that workflow's own states (no longer the hard-coded 14 states).
- New workflows start blank (0 states) instead of copying the built-in flow's full definition; one-click templates and quick create are in the next section.
- The frontend first does the same lightweight validation as the server (exactly one start, at least one terminal, code format and uniqueness, backward / return require a reason, every non-terminal state has an exit, and so on), and the server validates again; the backend message wins. Cancel is not listed in the editor (implicit rule, see above).
- Rules: a state with tickets still in it cannot be deleted (400 `state_in_use`); a workflow with tickets cannot be deleted (400 `workflow_in_use`). The Ch. 14 deletion rules stay unchanged (a workflow chosen by a project cannot be deleted either, 400 `workflow_used_by_project`).

### Simplifying creation: blank start, templates, quick create

> Ticket ecf671fb: the editor copied the built-in flow's full definition (14 states) when creating a workflow, so building a short flow meant deleting a pile of unwanted states first. Dylan reported that creating a flow was too complicated.

- **Blank start**: a new workflow's form starts with 0 states, 0 transitions, and an empty roles map (`WorkflowsPanel.openCreate` no longer copies the built-in flow). Existing workflows are unaffected.
- **One-click templates**: the create form's "Start from" section lists the three built-in templates; one click fills the form with that template's states / transitions / roles, then tweak and save. The single source of the templates is still `server/workflowExamples.js`, read by the frontend through `GET /api/workflow-examples` (read-only reference data, not per project, readable by any signed-in user) — no second copy. When the form already has content, applying a template asks for confirmation before overwriting.
- **Quick create**: the same section's Quick create: enter a list of state names, pick an owner per state, and Generate chains them into a linear flow automatically (the first state is the start, the last is terminal; the first transition is kind `pickup`, the rest `forward`; each state's owner goes into the roles map; responsibilities get a default sentence automatically, editable in the Roles table). Return, reason, and other advanced settings live in the "Advanced" section (add one backward transition, from/to freely chosen, reason automatically required) and are not needed by default. The generation logic is the shared pure function `buildLinearFlow` in `src/workflowQuickCreate.ts` (no React, no DOM), shared by the editor and the server tests; labels that cannot be slugified, such as Chinese, fall back to `state_N` codes, with a numeric suffix on collision.
- **Validation rules unchanged**: a 0-state draft only lives in the browser form; on save it still has to satisfy the existing rules (exactly one start, at least one terminal, every non-terminal state has an exit, and so on). The frontend `validateForm` blocks submitting with 0 states (`Add at least one state.`), and the backend `createWorkflow` also returns 400 `invalid_workflow` for explicitly passed empty states / transitions (locked by a test). The old behavior when `createWorkflow` omits states / transitions — defaulting to the built-in definition — is unchanged (roles-only creation still takes that path).

### The three example flows

`server/workflowExamples.js` (fixture, for tests and editor reference only):

| Flow | States | Transitions | Roles |
| --- | --- | --- | --- |
| A: with user confirmation | User requirement → Feature planning → User confirmation → Generate spec → Delivered | requirement→planning pickup (leader); planning→confirmation forward (leader); confirmation→spec forward (pm); confirmation→planning **backward** (pm, reason required); spec→delivered forward (engineer) | requirement: leader, planning: leader, confirmation: pm, spec: engineer |
| B: without confirmation | User requirement → Feature planning → Generate spec → Delivered | requirement→planning pickup (leader); planning→spec forward (leader); spec→delivered forward (engineer) | Same as A without confirmation |
| C: incident | System event → Create incident → Closed | event→incident pickup (pm); incident→closed forward (engineer) | event: pm, incident: engineer (the incident is opened by PM pickup and closed by the engineer) |

Acceptance: all three flows can be built in the editor, picked when opening a ticket, walked through in order, and user confirmation can return to feature planning; the built-in development flow behaves unchanged (existing tests all pass).

### Endpoints (new / changed)

| Method | Endpoint | Notes |
| --- | --- | --- |
| `POST` | `/api/tickets` | Adds `workflow_id` (see above) |
| `GET` | `/api/meta/transitions?workflow_id=` | That workflow's legal transitions; no parameter = built-in table |
| `GET` | `/api/workflow-examples` | The three built-in templates (editor one-click apply); read-only, not per project |
| `POST` | `/api/workflows` | Adds `states` / `transitions` (omitted → defaults to the built-in definition; validation failure 400 `invalid_workflow` / `invalid_roles`) |
| `PATCH` | `/api/workflows/:id` | Adds `states` / `transitions` (same; plus the `state_in_use` rule) |
| `DELETE` | `/api/workflows/:id` | Adds the `workflow_in_use` rule (refused when tickets exist) |

### Frontend (workflow-aware display)

- `src/api.ts`: Ticket gains `workflow_id`; Workflow gains `states` / `transitions`; new types `WorkflowState` / `WorkflowTransition`; `metaTransitions(workflowId?)`.
- `src/helpers.ts`: `stateLabelFor` / `isTerminalFor` / `statusBucketFor` (custom states: terminal→done, `in_*` / decomposing / deploying→active, the rest pending); `statusColor` picks a color by hash for unknown state codes; `transitionTargets` / `targetsForUser` take a terminal-check function (Cancel only appears on non-terminal states); `countTicketsByProject` / `ganttRange` take a workflow mapping.
- State labels, Dashboard buckets, Gantt terminal checks, ticket detail, and queue next-steps all use the workflow-aware helpers; custom states only appear on the All / Claimable tabs, no dynamic tabs are added. The Admin Users page adds the "Workflow responsibilities" derived display.

### Tests

- `stateMachine.test.js`: `validateTransitionFor` / `allowedTransitionsFor` / `legalTransitionsFor` against custom definitions (can be built, walked through, returned, cancelled, start state, unknown state, terminal, wrong role, backward requires a reason); `legalTransitionsFor(BUILTIN_DEFINITION)` equals `legalTransitions()`.
- `workflows.test.js`: `validateWorkflowDefinition` rules, the three example flow fixtures, create / update with states / transitions, roles-only updates re-deriving transition roles, the `state_in_use` / `workflow_in_use` rules, `definitionForTicket`; `listWorkflowExamples` returns the three templates matching the fixtures, each passing validation; explicitly passed empty states / transitions return 400 on create (a blank draft cannot be saved).
- `workflowQuickCreate.test.js`: `buildLinearFlow` — three states chaining linearly (start / terminal, first transition pickup), two states, fewer than two rejected, blank labels skipped, Chinese labels fall back to `state_N` codes, colliding codes get a suffix, a non-terminal state without a role is rejected, a terminal state's role is ignored, transition roles match the from-state, input is not mutated; generated definitions all pass server validation.
- `tickets.test.js`: opening a ticket with a workflow (start state, audit row, 404 / 400), walking all three flows through plus return plus cancel, queue custom pickup rules; existing default-flow tests all pass.
- `monitor.test.js`: custom-flow general stall rules (working states stall, queue / terminal states do not, 30-minute threshold), built-in list unchanged.
- `migrations.test.js`: 001/002 have no state CHECK, 011 still re-adds the 14-state CHECK, 012 removes the three constraints and does not re-add them, 013 fields and seed content equal the built-in definition; the 003 `users.roles` CHECK is the full fourteen-role list (043; 034 is the historical thirteen-role list), 016's is the historical nine-role list and 014's the historical eight-role list, all DROP+ADDs sit inside guards (skipped when violating rows exist, so startup is not blocked); 002's `ticket_transitions.actor_role` CHECK is the full twelve-role list (044; 035 is the historical eleven-role list), and 045 widens the 036 `workspace_role_assignments` role CHECK to the same twelve flow roles and 017's DROP+ADD is the historical seven-role list, also guarded.

### Notes

- Not verified: the frontend editor has no browser click-through verification (no browser); migrations 012/013 have not actually run on a live PostgreSQL instance (no database on this machine). Before merging and deploying, verify on a VM scratch database that 001→013 apply in order and create all tables fresh — never touch the live database.
- Migration 014 was verified on a VM scratch database (ticket 45e47047): a fresh database applies 001→014 in order, all 8 role types of accounts can be created, violating roles are still blocked, and re-runs are idempotent; the old-database upgrade path (database built with old 003 → ui_ux blocked reproduced → apply 014 → ui_ux creatable → idempotent re-run with a ui_ux row present) all passed; the scratch database was deleted, the live database untouched. Migration 014 has not yet run on the live DB; after deployment, verify on the live DB that a ui_ux account can be created, so the UI&UX on-call setup can continue.
- Migration 017 was verified on a VM scratch database (ticket 16763904): a fresh database applies 001→017 in order, the `ticket_transitions_actor_role_check` holds all 7 flow roles, ui_ux transitions are accepted while guest / admin / superuser are still rejected, and re-runs are idempotent; the old-database upgrade path (database built with old 002 → ui_ux transition blocked reproduced → apply 017 → ui_ux transition accepted → idempotent re-run with a ui_ux row present) all passed; the scratch databases were deleted, the live database untouched. Migration 017 has not yet run on the live DB; after deployment, verify on the live DB that ticket 8941c042 can be sent to delivered, so the Gantt prototype ticket can close.
- Ch. 14's "Custom Workflow" now means "a project's role mapping"; this chapter's "state machine editor" means "the workflow's own states / transitions". Both share the `workflows` table: the roles map is the Ch. 14 layer, states / transitions are the layer this chapter adds.

---

## Appendix A. State Code Reference

> This table is the built-in 14-state development flow's states. Custom workflows have their own states (see Ch. 15), not listed here.

| State | Code | Type | Responsible role |
| --- | --- | --- | --- |
| Requirement | `requirement` | Waiting for pickup | Leader |
| Decomposing | `decomposing` | In progress | Leader |
| Needs clarification | `needs_clarification` | Waiting for input | PM |
| Pending dev | `pending_dev` | Waiting for pickup | Engineer |
| In dev | `in_dev` | In progress | Engineer |
| Pending review | `pending_review` | Waiting for pickup | Reviewer |
| In review | `in_review` | In progress | Reviewer |
| Pending test | `pending_test` | Waiting for pickup | Tester |
| In test | `in_test` | In progress | Tester |
| Needs acceptance clarification | `needs_acceptance_clarification` | Waiting for input | PM |
| Pending deploy | `pending_deploy` | Waiting for pickup | Deployer |
| Deploying | `deploying` | In progress | Deployer |
| Delivered | `delivered` | Terminal | - |
| Cancelled | `cancelled` | Terminal | - |

## Appendix B. Ticket Lifecycle Example

The example below walks one Project requirement ticket through its full history, including one clarification round-trip and one review return. Each row is one transition record — exactly the content Ch. 7 requires to be replayable at any time.

| # | Actor | From → To | Reason / output |
| --- | --- | --- | --- |
| 1 | PM | (create) → Requirement | Create requirement: goal, scope, acceptance criteria |
| 2 | Leader | Requirement → Decomposing | Start decomposing |
| 3 | Leader | Decomposing → Needs clarification | Question: the performance metric in the acceptance criteria is undefined |
| 4 | PM | Needs clarification → Decomposing | Add the performance metric definition |
| 5 | Leader | Decomposing → Pending dev | Decomposition done, with the development work list |
| 6 | Engineer | Pending dev → In dev | Pick up development |
| 7 | Engineer | In dev → Pending review | With change notes and self-test results |
| 8 | Reviewer | Pending review → In review | Pick up review |
| 9 | Reviewer | In review → In dev | Return: with items to change |
| 10 | Engineer | In dev → Pending review | Resubmit after fixes |
| 11 | Reviewer | In review → Pending test | Review passed (via pending review → in review pickup) |
| 12 | Tester | In test → Pending deploy | Testing passed, with test results (via pending test → in test pickup) |
| 13 | Deployer | Deploying → Delivered | Deployment succeeded, with version and verification results (via pending deploy → deploying pickup) |

The example illustrates the flow and does not correspond to any real ticket. Omitted pickup steps are noted in the reason column; in the actual records each transition is its own row.

## 16. URL Hash Routing (Refresh and Deep Links)

> This chapter implements the return fix for ticket 9d562e41 (Admin sub-page switching moves to the sidebar): the Reviewer pointed out that the "refresh stays on the same sub-page" acceptance item was not met — the App had no routing mechanism at all, `mainView` was plain React state, and a refresh always returned to the Dashboard. Dylan decided to add the routing mechanism within that ticket's scope.

### Why URL hash, not localStorage

localStorage can only survive a refresh in the same browser; it cannot do "open a link straight into the matching sub-page". A hash written into the URL is a real deep link. The hash never reaches the server (the SPA is served from `/`), so no backend change and no nginx configuration are needed.

### Hash format

| View | Hash |
| --- | --- |
| Dashboard | `#/dashboard` |
| Tickets list | `#/tickets/list` |
| Tickets Gantt | `#/tickets/gantt` |
| New ticket | `#/new` |
| Projects | `#/projects` |
| Admin overview / users / Workflows / API keys | `#/admin/overview` / `users` / `workflows` / `keys` |
| Admin onboarding key page | `#/admin/onboarding/keys/<projectId>/<workflowId>/<role>` (legacy `#/admin/onboarding/keys/<projectId>/<role>` still parses) |
| Ticket detail | `#/ticket/<id>` |

An empty hash or an unknown path always returns to the Dashboard. The mapping logic is the shared pure function `src/viewHash.ts` (`viewToHash` / `hashToView` / `gateView`), with no React and no DOM; the `MainView` type also moved into that file, next to the mapping table. That file has no runtime import (node type-stripping cannot resolve an extensionless import, confirmed by testing): the Admin tab list is duplicated as a constant inside the file, and the tests cross-check it against `ADMIN_TABS` — miss a tab and the test fails.

### Sync mechanism (App.tsx)

- The first view is read from the hash (`useState` lazy init); after login / account creation the view is also restored from the hash (on logout it is already back at the Dashboard, leaving no stale deep link).
- When the view changes, `pushState` writes the hash, so Back / Forward move with it; the first write uses `replaceState`, so the initial load does not take a history entry. `pushState` / `replaceState` do not fire `hashchange`, so they cannot loop with the listener.
- A `hashchange` listener (Back / Forward, manually edited hash): the hash is the source of the view; after parsing, switch `mainView` (detail also carries `selectedId`).
- On refresh, the queue tab and project filter do not go into the hash: they return to their defaults (all queues, all projects). That is the existing behavior, unchanged by this chapter.

### The hash is not a permission

A non-admin opening an Admin hash, or a non-PM / non-Admin opening `#/projects`, is always gated back to the Dashboard (`gateView`); a detail hash without a ticket id falls back to the Tickets list. Gating runs once the login state is known, and the URL is replaced in place with `replaceState` — not a push, or Back would return to the blocked hash and get blocked again. Rendering already has the same gate (a non-admin Admin view falls through to the Tickets list); the gate just makes the URL honest too.

### Handling detail

A detail hash also carries the ticket id (`#/ticket/<id>`); after a refresh the ticket is reloaded. A detail without an id is not a view, so it falls back to the list. The "back" destination after a refresh (`ticketsReturnView`) is React state and does not go into the hash, so it defaults to the list; a ticket opened from Gantt, refreshed, then Back goes to the list rather than Gantt — a known trade-off.

### Tests

`server/viewHash.test.js` (8 items): round-trip hash mapping for every view, detail without an id falls back to the list, empty hash and unknown paths return null, every Admin tab has a hash mapping (cross-checked against `ADMIN_TABS`), `gateView` blocks in three cases. The actual refresh / Back / Forward behavior has no browser test infrastructure, so it is left for the Tester / Reviewer to verify on a real browser.

## 17. Documents (Filing Cabinet)

> This chapter implements ticket abe5fa10 (add the Documents feature), ticket 8f52044c (documents belong to a project) and ticket 6df4ba74 (a build plan is attached to its prototype; one row per delivery, Ch. 34).

### Inventory: what documents does the platform produce today

Before implementing, inventory the existing features that produce documents. The result: **the platform currently produces no files at all**.

- A full code search for download / export / Blob / `createObjectURL` finds no download or export feature anywhere.
- "Generate spec" in the template flows is only a workflow state name (`spec_generation`, template flows A / B): that step is a person's job ("Write the spec, then deliver it"), and no code produces a spec file.
- The README and this design document are repo files, not documents the platform produces.
- The closest thing to a "platform-produced document" is a ticket's handoff / transition records (text in the database), not files.

### Filing scope for v1 (trade-offs)

Because there are no automatically produced documents to file, Document v1 is a **filing cabinet**: documents are filed in by hand (a form takes a title, picks a category, pastes content, or uploads a .md / .txt file whose text is read into the content field), listed together on the Documents page, browsable and downloadable. No document source was invented, and no non-existent generation feature was written in.

- Files: manually archived documents (`source='manual'`). The `source` column is reserved for the future: if the "Generate spec" step ever really produces a file, that feature files it with its own `source` value (Ch. 10 open item).
- Not filed: ticket handoff records (that is ticket history, already visible in Ticket detail), README / design document (repo files, not database rows).

### Data model

Migration 015 (`db/migrations/015_create_documents.sql`, idempotent):

- `document_categories`: `id`, `name` (unique), `created_by`, `created_at`. The two defaults, Prototype and Undefined, are seeded by the migration with `INSERT ... SELECT ... WHERE NOT EXISTS`, so re-running does not duplicate them.
- `documents`: `id`, `project_id` (nullable — a document with no project is Unassigned; SET NULL when the project is deleted, matching tickets), `category_id` (required, points at the category), `title`, `content` (Markdown text), `source` (default `'manual'`), `created_by`, `created_at` / `updated_at`, `parent_document_id` (nullable — a build plan points at its prototype; a prototype has none; FK to `documents(id)` ON DELETE SET NULL, a self-parent CHECK, and an index; migration 023, Ch. 34). Migration 018 (`db/migrations/018_add_documents_project_id.sql`) guarantees the column, the foreign key and the index exist on every database: 015 already created all three on a fresh database, so 018 is an idempotent ensure-step (add column if missing, add the FK only when every stored `project_id` references an existing project, create the index if missing). Existing documents keep `project_id` NULL — nothing is backfilled; NULL is a legitimate state, displayed as Unassigned.

Content lives in a database TEXT column, with no separate file store: all platform state already lives in PostgreSQL, so documents travel with it and no file layer needs managing; on download the backend renders the stored content as a .md file.

Categories are global (not per project): one shared category table, and a category added by any project is visible in every project. That is simplest for v1; if categories ever need to split per project, split them then.

### Permissions

| Action | Who can |
| --- | --- |
| Browse / download | Any signed-in account, with the same project scope as tickets (an account assigned to a project only sees that project's documents; unassigned documents are out of scope for them) |
| File a document, add a category, delete a document | PM or Admin (same rule as creating a project: documents are flow products that need organizing) |
| Agent upload (`POST /api/documents/upload`) | The agent upload rule (ticket d8fced2a, Ch. 33): the caller must hold an in-progress ticket in the target project, the category must be that project's Prototype category, and the project must be named — otherwise 403. Guests are read-only (403) as everywhere else |
| Prototype "Implement" button | PM only (because opening a ticket is itself PM-only, see below) |
| Prototype "Not OK" action | PM only (same reason: it opens a ticket, see below) |

### Endpoints

| Method | Endpoint | Notes |
| --- | --- | --- |
| `GET` | `/api/document-categories` | All categories (sorted by name, Prototype before Undefined) |
| `POST` | `/api/document-categories` | Add a category (PM or Admin; duplicate name returns 409 `category_name_taken`) |
| `GET` | `/api/documents?project_id=<id\|none>&category_id=<id>` | Document list (project + category filters; an assigned account only sees its own project's documents; documents with a parent set — attached build plans — are excluded, one row per prototype set, Ch. 34) |
| `POST` | `/api/documents` | File a document (PM or Admin; unknown category 400 `unknown_category`, unknown project 400 `unknown_project`; optional `parent_document_id` files it as the build plan of an existing prototype, Ch. 34) |
| `POST` | `/api/documents/upload` | Agent upload (see below; the agent upload rule, ticket d8fced2a; optional `parent_document_id`, Ch. 34) |
| `GET` | `/api/documents/:id` | One document |
| `DELETE` | `/api/documents/:id` | Delete a document (PM or Admin) |
| `GET` | `/api/documents/:id/download` | Download: `text/markdown`, `Content-Disposition: attachment`, filename generated from the title (see below) |

### Agent upload (ticket 63544206; rule narrowed by ticket d8fced2a, Ch. 33)

Give agents an upload endpoint that writes into the same `documents` table and follows the same list / download flow: uploaded documents are visible on the Documents page and downloadable, with no separate storage.

- **Format: JSON + base64, not multipart.** Multipart would need another parsing dependency (multer / busboy or similar), while agents already call the API with JSON; `content_base64` carries the file content as base64, and the JSON body is received directly, adding no new dependency. Request fields: `title`, `category_id`, `project_id` and `content_base64` are all required — since ticket d8fced2a the project must be named, because the upload is only allowed to the project of an in-progress ticket the caller holds (see Ch. 33); an upload without a project is refused with 403. An optional `parent_document_id` files the upload as the build plan of an existing prototype (Ch. 34); the parent must exist, be in the same project, be in the Prototype category and not itself be an attached plan, otherwise 400.
- **Authentication and permissions:** the route sits under the existing `requireAuth`, so `X-API-Key` and sessions are fully equivalent (Ch. 12); an invalid key returns 401 in the middleware and never reaches the service. The agent upload rule (ticket d8fced2a, Ch. 33) decides who may upload: the caller must hold an in-progress ticket in the target project, the category must be that project's Prototype category, and the project must be named — anything else is 403. The old "authenticated + within project scope" rule (an assigned account may only upload to its own project, an unassigned account to any project or none) is gone: the upload follows the ticket's project, not the caller's assigned project, so an agent assigned to one project can upload to another where they hold an in-progress ticket. PM and Admin file through POST `/api/documents` instead; the upload path carries the same rule for every caller.
- **Category and project must already exist:** an unknown category returns 400 `unknown_category`, an unknown project returns 400 `unknown_project`; categories are not auto-created. A `project_id` must reference an existing project. The manual filing form requires a project (see Frontend below); the agent upload requires one too, for the rule above.
- **Content validation:** `content_base64` must be standard base64 (correct alphabet and padding; `Buffer.from` on its own is lenient and would silently accept garbage, so an extra round-trip check is done) and the decoded bytes must be valid UTF-8 (`content` is a TEXT column, and invalid UTF-8 would fail at the database layer as a 500, so the service blocks it first); otherwise 400 `invalid_content`. Missing title / category / content all return 400; a missing project is 403 under the upload rule (see above), not filed as Unassigned.
- **Limit:** decoded content is at most 1 MiB (`MAX_AGENT_UPLOAD_BYTES`); above that returns 413 `content_too_large`. Base64 inflates by 4/3, so 1 MiB of content arrives as about 1.4 MB — the global `express.json()` limit is raised from the 100 KB default to 2 MB (see `server/index.js`); the service-level 1 MiB is the real enforced limit, and bodies over 2 MB are answered 413 directly by the JSON parser.
- **Source:** uploaded documents are always `source='agent'` (the caller cannot pick a source, so the filing origin stays trustworthy); the write logic shares the same `insertDocumentRow` as manual filing, and only the earlier validation and permission rules differ.
- **No frontend change:** uploaded documents go through the existing `GET /api/documents` list and `GET /api/documents/:id/download`, so the Documents page shows and downloads them directly.

### Download

The filename comes from the title (`slugifyTitle` in `server/documents.js`): lowercase, runs of non-alphanumeric characters merged into one `-`, at most 80 characters; Unicode letters such as Chinese are kept (a Chinese title stays readable), and titles with no usable characters fall back to `document.md`. The response carries both `filename="document.md"` and the RFC 5987 `filename*=UTF-8''...`, so non-ASCII titles download correctly. The frontend triggers the download as a blob (`fetch` with the Bearer token → `createObjectURL` → `<a download>`), so the token never enters the URL.

The list response already includes the full content (no separate endpoint to fetch content for one document); clicking a title in the panel expands it to show the content. Documents are text and small in scale, so this is the v1 simplification — split it out when documents get large.

### Prototype inline rendering (ticket 2f32761f)

Expanding a Prototype document renders its content by type instead of showing raw text: an HTML prototype shows as the working page in a sandboxed iframe, a Markdown document shows as formatted text, and anything else keeps the plain-text `<pre>`. Non-Prototype documents are untouched — they always show the `<pre>`, whatever their content looks like.

- **Kind detection** (`src/documentRender.ts`, pure, no React): the title's extension first — `.html` / `.htm` is HTML, `.md` / `.markdown` is Markdown, `.txt` is plain text — then the content: a leading `<!doctype html>` or `<html>` tag is HTML; an ATX heading at the start of a line, a fenced code block, or a Markdown link is Markdown. The extension wins when the two disagree. The title-first rule covers agent uploads (the file name stays in the title); the content rule covers hand-filed documents (the filing form strips the extension from the title when pre-filling it). A document whose type cannot be decided falls back to the plain-text `<pre>`.
- **HTML:** an `<iframe>` with `srcDoc` and `sandbox="allow-scripts"` — the single flag. Scripts run so the prototype stays interactive, but the frame gets an opaque origin (no `allow-same-origin`, so it cannot touch the parent page, its cookies or its session), cannot navigate the app away (no `allow-top-navigation`), and cannot submit forms, open windows or pop dialogs. The frame is 600px tall with its own scrolling, so a real prototype page is visible at work rather than as a strip.
- **Markdown:** rendered with `marked` (the only new dependency), GFM on by default, so tables and fenced code blocks render. Raw HTML in the source is escaped, never rendered: marked passes HTML through by default, and the output goes into the page with `dangerouslySetInnerHTML`, so a `walkTokens` hook escapes every `html` token (`<script>` and `<img onerror>` show as visible text). A Markdown document that legitimately embeds HTML shows that HTML as text — the trade-off for never executing filed content. Link and image hrefs are sanitized with an allowlist (links: http / https / mailto / relative / anchor; images additionally data:image/*): javascript:, vbscript:, data:text/html and any other protocol become `#`. Entity-encoded schemes are decoded and whitespace/control characters stripped before the protocol check, so `&#106;avascript:` and `java<TAB>script:` do not slip through (marked's `cleanUrl` only does `encodeURI` and does not block dangerous protocols).
- **Unchanged:** Download (still renders the stored content as a `.md` file), the Implement and Not OK buttons, and the expanded view of every non-Prototype document.

### Prototype "Implement" button

A Prototype-category document has an "Implement" button in its list row (only the PM sees it enabled; non-PM users see a disabled button with an explanation, following the New ticket form's approach). Pressing it does not create the ticket immediately: it opens a confirm panel in the document's expanded row listing what the implementer will receive (the visual prototype, and the attached build plan when one exists — Ch. 34), with Send / Cancel. The confirm step is deliberate: the Prompt handoff is the one irreversible moment in this flow. On Send it calls the existing `POST /api/tickets` directly to open a ticket — no separate ticket-opening logic:

- Title: `Implement Prototype: <document title>`.
- Description: a source-document block (document title, category, document ID, Documents page link `<origin>/#/documents`, project) plus the document's full content, and — when a build plan is attached — a "Build plan (Prompt) — for the implementer:" section with the plan reference and full content (Ch. 34). The ticket carries the full prototype text, so the implementer can read the Prototype from the ticket itself; the ticket freezes the document as it was when implementation was requested, while the link points at the live document.
- Project: the document's owning project (a ticket opened from an unassigned document has no project); no workflow is named, so the opened ticket follows the built-in flow, matching a New ticket opened without a workflow. The payload builder (`buildImplementTicketPayload` in `src/documentTickets.ts`) returns the full `POST /api/tickets` payload — title, description, `source: 'project'` and the document's `project_id` — so the panel passes the project straight through instead of assembling it at the call site.
- On success, navigate straight to the new ticket's detail page.

### Prototype "Not OK" action

A Prototype-category document also has a "Not OK" action in its list row, next to Implement, under the same display conditions (Prototype only, PM only; non-PM users see both buttons disabled with an explanation). It is the "not OK" half of the prototype review: Implement is the OK path, Not OK sends the prototype back for re-planning.

Pressing Not OK opens a reason form in the document's expanded row — it asks what is not OK, and the reason is required: the submit button stays disabled while the reason is blank, and the submit handler guards on it, so an empty reason can never open a ticket. Submitting calls the existing `POST /api/tickets` directly to open a re-planning ticket — no separate ticket-opening logic:

- Title: `Re-plan Prototype: <document title>` — so the ticket reads as a re-plan at a glance, not an implementation.
- Description: the reviewer's reason first ("Reason / feedback:"), then the same source-document block as the Implement ticket (document title, category, document ID, Documents page link `<origin>/#/documents`, project) plus the document's full content, and — when a build plan is attached — the same plan section marked "for the planner" (Ch. 34). The ticket carries the full prototype text and the feedback, so the planner can read both from the ticket itself.
- Reason: the reason is also passed as the ticket creation reason, so it shows in the ticket's history.
- Workflow: the ticket follows the Prototype flow — the workflow the Gantt prototype ticket (8941c042) follows. The flow's id is generated when an admin builds it in the editor, so it is resolved by name from `GET /api/workflows` at submit time, never hardcoded (the server looks a workflow up by its full id, so the 8-character prefix in a ticket title would not work). A project-scoped flow named `Prototype flow` wins over a global one with the same name; when no such workflow exists, the action reports that and opens no ticket, instead of opening one on the wrong flow.
- Project: the document's owning project, like Implement.
- On success, navigate straight to the new ticket's detail page, like Implement, so the submitter sees the ticket was created. On failure the error is shown and the form stays open with the reason intact, so nothing is lost.

Both payloads live in `src/documentTickets.ts`, the single source of truth for what the two tickets say: the panel builds both through it, and `server/documentTickets.test.js` requires that module directly (type stripping, like the view-hash and admin-nav tests), so the tests exercise the exact code the frontend runs. The server side needs no change: opening a ticket on a named workflow is the existing `POST /api/tickets` `workflow_id` path, and the ticket starts in the Prototype flow's start state (covered by the `tickets.test.js` prototype-flow test, which asserts a ticket opened on a `Prototype flow` workflow starts in `requirement`).

### Frontend

- A Documents entry is added at the top level of the sidebar (visible to all signed-in accounts), with view `documents` and hash `#/documents` (the Ch. 16 routing table already covers it).
- `src/DocumentsPanel.tsx`: list (category filter + project filter — All projects / each project / Unassigned — click a title to expand it — a Prototype document renders by type, HTML in a sandboxed iframe / Markdown as formatted text / anything else as plain text, while other documents always show the plain text; each row shows the document's project name, Unassigned when it has none; one row per prototype set — an attached build plan never appears as its own row, the prototype carries a "+ Build plan attached" pill and an unpaired plan an amber "Plan — no prototype" pill and offers no Download / Implement / Not OK, Ch. 34), a + icon to add a category, a filing form (title, category, project, content; a .md / .txt file can be uploaded and read into the content field, and the title is pre-filled from the file name when still empty — filing requires a project: the form has no Unassigned option, pre-fills the current project filter or the first project, and the submit stays disabled until a project is picked; when the Prototype category is chosen the form offers "Attach to prototype (optional)", Ch. 34), Download / Implement (Prototype — opens a confirm panel first, Ch. 34) / Not OK (Prototype, opens a reason form and then a re-planning ticket) / Delete buttons per row. The panel manages its own data loading (following AdminPanel's approach); the Refresh button in the App header triggers a panel reload through `refreshKey`. The rendering rules live in `src/documentRender.ts` (kind detection, the Markdown renderer, the sandbox flags); the rendered Markdown gets its sizing from `.document-markdown` in `src/index.css`.
- Category filtering is done in the frontend (the list is already loaded per project), so switching categories needs no extra API call.

### Tests

- `server/documents.test.js` (35 items): filename slug (ASCII, Chinese, unusable, over-long truncation), category list order, adding a category (PM succeeds, duplicate name 409, engineer 403, missing name 400), filing documents (PM / Admin succeed, engineer 403, missing title / category / unknown category / unknown project all 400), list filters (project, category, combined, unassigned) and assigned-account scoping (including the `none` filter being overridden by assignment), listed rows carry `project_id` (including null for unassigned), single document read (404, cross-project 403), delete (403, 404, cross-project 403), download filename and 404; the list excludes attached build plans and attaches `attached_plan` (title only, no content key) in all four filter shapes, `getDocument` attaches it too, unpaired plans stay visible; `createDocument` stores a parent (null when absent) and the four parent 400s (unknown parent, parent in another project, parent not a Prototype, parent itself attached); `uploadDocument` stores a parent (source agent) and rejects an unknown parent with 400; Agent upload (an agent with an in-progress ticket uploads a prototype successfully, `source='agent'`, Chinese content round-trip; visible in the list after upload, download byte-identical; the upload rule admits only agents with an in-progress ticket in the project — PM / Admin file via POST `/api/documents`, guest refused; missing title / category / content and unknown category / unknown project all 400; `project_id` is required — omitted is 403 `no_in_progress_ticket`; garbled base64, missing padding, non-UTF-8 content all 400 `invalid_content`; over 1 MiB returns 413, exactly 1 MiB succeeds; the upload follows the ticket's project, not the assigned project — cross-project upload to a project with an in-progress ticket succeeds, without one it is 403, an unassigned caller with no ticket is 403; a non-Prototype category is 403 `wrong_category` even with a ticket; an agent with no ticket in the project is 403; only in-progress statuses count — terminal, requirement, clarification and unclaimed do not; a Prototype flow ticket counts by its own workflow definition — user_requirement, feature_planning and spec_generation admit, require_clarify and delivered refuse, a ticket naming a deleted workflow never counts).
- `server/migrations.test.js` adds the 015 checks (two tables, `documents.project_id` FK, Prototype / Undefined seeds, seeds protected by `WHERE NOT EXISTS`) and the 018 checks (column, FK and index present; the FK add is guarded — skipped when a stored `project_id` references no project) and the 023 checks (column, FK with ON DELETE SET NULL, self-parent CHECK and index present; the pairing UPDATE matches the plan title suffix, derives the prototype title, only touches plans with no parent, only pairs to top-level prototypes, stays in the same project, earliest wins; the FK add is guarded — skipped when a stored parent references no document).
- `server/viewHash.test.js` adds the `#/documents` round-trip mapping and `gateView` not blocking Documents.
- `server/documentTickets.test.js` (12 items): the two payload builders (Implement title / description unchanged, empty content falls back to `(No content)`; re-plan title says re-plan, description leads with the reason, links back to the source document and carries its content, the reason is trimmed in both the description and the returned reason), the Implement ticket payload inherits the document's project (and a document with no project opens a ticket with no project), the reason validation (blank / whitespace-only invalid, any text valid), and the Prototype flow lookup (finds by name, project-scoped wins over global, null when absent, rows without an id skipped).
- `server/documentRender.test.js` (18 items): kind detection (HTML / Markdown / plain text by title extension and by content, extension wins, an HTML fragment inside Markdown does not flip the kind, undeterminable falls back to text), the Markdown renderer (headings / bold / links / lists, tables and fenced code, raw HTML escaped, dangerous link hrefs neutralized — javascript: / vbscript: / data:text/html including case, leading-space and entity-encoded variants, autolinks, safe hrefs still work, image data:image allowed but javascript: blocked, empty input), and the sandbox flags (`allow-scripts` only — no `allow-same-origin` / `allow-top-navigation` / `allow-forms` / `allow-popups` / `allow-modals`).
- The frontend editor / list has no browser test infrastructure; actual clicks (filing, upload, the + icon adding a category, download, Implement opening a ticket and navigating to the new ticket, Not OK opening the reason form and then a re-planning ticket on the Prototype flow) are left for the Tester / Reviewer to verify on a real browser.

## 18. Users Split: Humans and Agents + Onboarding

> This chapter implements ticket 0f26169c (users split — humans/agents — plus onboarding, from the interactive prototype in Document a7fb04dd).

### Why split users

Until now every account was the same shape: a username, a password, and roles, with an API key optionally added on top. Humans and agents use the system differently — a human logs in with a password and works in the browser, an agent authenticates with a long-lived key and polls a queue from a duty chat — and the old shape let the two leak into each other: a human account could hold a key, an agent account could hold a password. This chapter separates them: `kind` says which one an account is, and each kind can only use its own credential. The split also makes onboarding concrete: an external project (a client project, not one of ours) is staffed by a fresh set of role agents, one per role in the project's flow, each handed a live onboarding package when it is created.

### Data model (migration 019)

Migration 019 (`db/migrations/019_users_split_humans_agents.sql`, idempotent, DO-block guards for the CHECK changes):

- `users.kind` — `human | agent`, default `human`, CHECK `users_kind_check`.
- `users.password_hash` becomes nullable (`ALTER TABLE ... DROP NOT NULL`): agent accounts have no password. Human accounts keep the existing hash; the minimum-8-characters rule (Ch. 11) is unchanged.
- `projects.type` — `internal | external`, default `internal`, CHECK `projects_type_check`.
- `003_create_users.sql` and `007_create_projects.sql` are updated in place to the same final shape, so a fresh database and a migrated one agree (the migrations test locks both).
- Backfill rule: `UPDATE users SET kind = 'agent' WHERE id IN (SELECT DISTINCT user_id FROM api_keys)` — an existing account is an agent when it already has an API key (revoked keys count: the account was an agent account even if its key is gone), otherwise it is human. An admin corrects a wrong backfill in the Users screen (see Kind correction below).

### Kind rules

- **Password login rejects agent accounts.** `auth.login` loads the account and, when `kind = 'agent'`, returns the same generic 401 `invalid_credentials` as a wrong password (and as an unknown username): the failure does not reveal that the account exists, or that it is an agent. An agent account that still carries a leftover `password_hash` from before the split is rejected the same way — the kind, not the hash, decides.
- **API keys are agent-only.** `auth.createApiKey` refuses a human account (403 `human_no_api_key`); `auth.authenticateApiKey` returns null for a key whose account is human (for example a key issued before the kind was corrected). The two credential paths are now disjoint: password for humans, key for agents.
- **Service-level role restriction: none by kind.** An agent account may hold any valid role, including `admin` — the existing rule "a key cannot use admin endpoints unless its account is admin" still applies unchanged, and no endpoint gains a kind check beyond the credential checks above. The create-agent form only offers the twelve workflow roles (that is the form's choice, not a service rule), and the Edit form offers the workflow roles for agents and all fourteen roles for humans.
- **Kind correction.** The Edit form has a Kind selector. Human → agent: the password is cleared (set NULL) and all of the account's sessions are revoked — the account's keys keep working, because keys are the agent's credential. Agent → human: the password stays empty until an admin resets it, so the account cannot log in by password until then (the safe direction: a login that should work is blocked rather than a login that should not work being allowed). A password reset for an agent account is refused (400 `agent_no_password`); creating an agent with a password is refused (400); creating a human account still requires a password of at least 8 characters.

### Users screen split (`src/AdminUsers.tsx`)

The Users sub-page has two subtabs, Humans and Agents, sharing the same component and the same data load (`GET /api/admin/users` now returns one row per account with `kind` plus, for agents, `key_status`: whether any key is active and the latest `last_used_at` across the account's keys — one grouped query over `api_keys`, not one query per account).

| Tab | Columns | Actions |
| --- | --- | --- |
| Humans | Username, Display name, Roles, Assigned project, Active | Edit, Project, Reset password, Responsibilities |
| Agents | Username, Role, Assigned project, API key, Last seen, Chat room | Edit, Keys, Project, Deactivate / Activate, Responsibilities |

- **Humans have no key actions and no key column; agents have no password actions** (no Reset password on the Agents tab, and the service refuses it too). The acceptance test for the split is at this level: the tab action sets are disjoint.
- **Edit is offered on both tabs.** The Leader's decomposition lists Edit only for humans, but the kind correction above needs an Edit form on the Agents tab too — an agent whose kind was backfilled wrongly can only be fixed by editing it. The deviation is deliberate and documented here; the action separation the acceptance criteria check (no key actions for humans, no password actions for agents) still holds.
- **Create-human form:** username, display name, password (min 8 characters), role checkboxes (all fourteen roles), project assignment. No key is created.
- **Create-agent form:** username, roles (workflow roles only, checkboxes — an agent may hold several, same as the edit form), project (internal projects only, or Assign later — an agent with no project sees all projects, like any unassigned account). The form creates the account and its first API key in one call (`POST /api/admin/users/agents` returns `{user, key}`) and shows the full key **exactly once**, in a notice banner with a Copy button; closing the banner discards it — the server never stored it and cannot show it again. The key is never stored or logged in plaintext, same as Ch. 12.
- **Last seen** reuses `api_keys.last_used_at`, already updated on every key use — no new tracking column.
- **Chat room** is a display label only, derived from role + project (`"<Project> <Role>"`, e.g. "Acme Support Engineer"; `"<Role> (unassigned)"` when the agent has no project). Relay has no chat system and this chapter builds none: the label tells the operator which chat room the agent belongs in, nothing more. The same label is computed in `src/helpers.ts` (`chatRoomFor`) for the frontend and in `server/onboarding.js` (`chatRoomLabel`) for the package, from the same rule.

### Project types and external creation (`src/ProjectsPanel.tsx`, `server/projects.js`)

- The project create form gains an Internal / External radio. The project list shows Type (Internal / External badge) and Agents (count of agent accounts assigned to the project; `listProjects` carries `agent_count` per project).
- **Internal creation creates no agents.** The response is `{project, agents: []}`.
- **External creation auto-creates one role agent per role in the configured flow**, each with its own API key and onboarding package. The response is `{project, agents: [{user, key, onboarding}]}` and the frontend shows the one-time keys in a banner after creation (per-agent key + Copy button + chat room), with a note to copy them now.
- **"Configured flow" — the interpretation.** The configured flow is the workflow the project chooses at creation: `POST /api/projects` accepts an optional `workflow_id`, which must be a Global workflow (the project does not exist yet, so no workflow can belong to it). When no workflow is chosen, the configured flow is the built-in 14-state definition (`workflows.builtinDefinition`). The roles are the distinct non-null roles from the workflow's roles map, in the workflow's state order (`workflows.flowRolesFromDefinition`). For the built-in flow that is **six roles: leader, pm, engineer, reviewer, tester, deployer** — in that order, because the roles map assigns each state the role of its first outgoing transition (`requirement` belongs to the Leader, who takes requirement → decomposing; the PM owns the two clarification states). The prototype's sample role list has five roles and omits the deployer; the Leader's decomposition ("one role agent per role in the configured flow") governs, so the deployer gets an agent. The create form has a Workflow selector (Global workflows only, plus "No workflow chosen (built-in 14-state flow)").
- **Agent usernames:** `<project-slug>-<role>`, where the slug is the lowercased project name with runs of non-alphanumeric characters merged into one `-`, leading/trailing hyphens trimmed, falling back to `project` when nothing is left (`Acme Support` + `engineer` → `acme-support-engineer`). A collision appends `-2`, `-3`, … up to `-10`; when all ten are taken the whole creation fails with 409 `username_taken` and nothing is created (see Atomicity below).
- **Display names:** `"<Project name> <Role label>"` (`Acme Support Engineer`).
- **Atomicity:** the project and all its agents are created in one transaction (`projects.createProject` runs inside `withTransaction` and calls the transactional `auth.createAgentTx` per role; a mid-transaction failure throws an error carrying the service result so the transaction rolls back instead of committing partial state). A failed external creation leaves no project, no agents, and no keys behind.
- **Nested transactions, one rule:** a service function that opens its own transaction must have a transactional core that accepts a client (`createAgent` wraps `createAgentTx`), because a pg transaction client has no `withTransaction` method — a nested service call that opened its own transaction would pass the FakeDb tests and fail on live pg.

### Onboarding package (external projects, admin-only)

The package lives on a new Admin sub-page, Onboarding (the fifth Admin tab: Overview / Users / Onboarding / Workflows / API keys), not in the Projects panel — the package is admin-only and the Projects panel is visible to PMs too. The endpoint is `GET /api/admin/projects/:id/onboarding/:role`, under `/api/admin`, so the `requireAdmin` middleware enforces admin-only. The panel picks an external project, then a role from the project's active workflow, and shows the package — plus a link to the role agent's dedicated API key page (ticket db778d3b), where all key handling lives. The onboarding view itself shows no key material.

The package has four parts (`server/onboarding.js`, `getOnboardingPackage`):

1. **API key (masked).** The agent's latest active key, shown as `key_prefix + "…"` — in the API response only. The onboarding view does not display it: key handling lives on the dedicated key page, which reads the same package to resolve the agent and the per-user key list for status and history. The full key is **not** returned here: the server never stores it, so it cannot be revealed later. The full key's only showing is the handoff at creation time — the one-time key banner in the create-agent form, or the one-time keys box after external project creation. That is the secure reading of the prototype's "full key shown here as the handoff": the handoff *is* the creation response.
2. **Live onboarding document.** Generated on every request from the project's *live* workflow and role definitions — never a frozen snapshot. The document (`buildOnboardingDocument`) carries a `Generated:` timestamp, the role and project, the flow name, the chat-room recommendation, the work-mode bullets (the PM checks the queues hourly and notifies the responsible role chat when a ticket needs that role; wait for the PM's notice instead of polling the queue yourself; one ticket at a time; clarify instead of guessing; test locally first, then deploy; never print an API key), "What you own in this flow": the states the role owns in the project's chosen workflow (or the built-in flow when none is chosen), each with its responsibilities sentence from the workflow's roles map, and "How agents communicate" (ticket 38a0ed30): the role's next step, computed live from the workflow (for every state the role owns, the outgoing transitions — where the work goes next, who owns the destination state, whether the move needs a handoff note or a reason; terminal destinations end the work), then the static mechanism text from `COMMUNICATION_RULES` in `server/operatingRules.js` (ticket handoffs, PM routing, who to ask, the duty-chat model, and a reference — not a restatement — to the twelve-hour sync rule in the standing rules). The project prompt bundle carries the static half only: it is the same for every role agent, so it has no per-role next step. A **Regenerate** button re-fetches the package; because generation re-reads the live definitions each time, a workflow edit shows up in the regenerated document — the onboarding test proves this by editing a responsibilities sentence through the workflow service and asserting the new text appears and the old text is gone, and by reassigning a state's role and asserting the next step follows. The document itself never contains a token, for internal agents or external ones.
3. **Project prompt bundle** (ticket 883eee58, Ch. 20). The whole project context in one shareable document — purpose, workflow, roles, standing rules, and how to connect — generated live from the same definitions, the same bundle for every role agent. It carries no token at all, not even a masked prefix.
4. **Chat-room recommendation.** The same `"<Project> <Role>"` display label, with the steps to join it. Display only — no chat system exists.

The endpoint answers 400 `not_external` for an internal project, 400 `unknown_project` / `unknown_role` for a missing project or role, and 404 `agent_not_found` when the project has no agent holding that role. A role outside the project's active workflow is also 404 `agent_not_found` (ticket 8594dd73): the package is served only for roles the workflow uses, even when an agent account holds that role — agents created under a previous or broader workflow keep their accounts, but their roles get no package and no key. The single check sits in `buildOnboardingDocument`, right after the workflow definition is loaded, so it covers both the admin endpoint and the agent's own-package endpoint at once; a project with no chosen workflow falls back to the built-in definition, so it still serves all built-in roles. The panel lists the workflow's roles, fetched from the active workflow (`GET /api/projects/:id/active-workflow`), with the built-in flow roles as the fallback when the project has chosen none, and resets the selection to the first workflow role when the selected role leaves the list. The onboarding document generation is also reused at external creation time: each created agent's package document is built inside the creation transaction, from the same live definitions.

### Dedicated API key page (ticket db778d3b)

Each role agent of an external project has a dedicated API key page, reached from the onboarding view (`#/admin/onboarding/keys/<projectId>/<workflowId>/<role>` — a hash-routed Admin view, `admin-onboarding-keys`, not a sidebar tab; the legacy two-segment `#/admin/onboarding/keys/<projectId>/<role>` still parses). The onboarding document view shows no key material at all; key handling lives only here.

Exact workflow addressing (ticket 876916d0): a role shared by several included workflows (e.g. `pm` in YouTube Topic Selection and Video Production) has a different slot agent per workflow, so the page must never silently default to one of them. The onboarding panel's Manage API keys link carries the currently selected workflow in the hash; the package load and the rotate both pass it as explicit `workflow_id`, and the page names the workflow and the agent username prominently before any rotate. A legacy hash naming no workflow resolves a unique carrier exactly as ticket 1640fa7e left it; a shared role with no workflow named shows a workflow selector (the included workflows carrying the role, labelled by name) and shows no key status and enables no rotate until the admin chooses. Switching workflow is a fresh target — package and keys reload, rotated-key/confirm/copy state clears, and the unsaved shown-once key warning protects the key across the switch exactly as it does on leaving. The page is keyed by its packed target, so any target switch (selector, Back/Forward, or a manual hash edit) remounts it: a load or rotate still in flight for the old target resolves into the discarded instance and can never overwrite the new target's package, keys, or shown-once key. An invalid or foreign workflow id is the server's clean 404, never a fallback to a different slot. The session-only gate, shown-once copy-then-confirm, two-step rotate, and Workspace scoping of ticket 1640fa7e are unchanged, and no key material rides in the hash.

The page loads the admin onboarding package to resolve the project + role to the agent — which also enforces the 8594dd73 workflow-role gate: a role outside the project's active workflow is 404 `agent_not_found`, so it gets no key page — then reads the per-user key list (`GET /api/admin/users/:id/api-keys`) for status and history. No new backend route: the page composes those two existing endpoints, plus the 3c34953d rotate endpoint. It shows the current key (masked prefix, created date, last used), a rotate action with two-step confirmation, and the issuance history: every key the agent ever had, newest first, each marked Active or Revoked with its revoked date. The fresh full key is shown once, in the break-all keypanel, with its own copy button — and it follows the AdminApiKeys one-time pattern (D2 governs over the looser D3 "same one-time display" wording): the panel only closes when the admin confirms "I have saved this key" (enabled by copying first), navigating back with an unsaved key warns instead of discarding it ("Stay and copy it" or "Leave without saving"), and rotating is disabled until the key is saved. Reloading the page still loses the key — it lives only in page state. The history comes from the `api_keys` rows themselves (new row `created_at`, old row `revoked_at`); WHO issued or rotated each key is recorded too (ticket 46af7899): `created_by` on the row, resolved to the admin's display name and shown in an "Issued by" column — NULL (rows issued before that ticket, or an issuer since deleted) reads "unknown".

### Rotating a role agent's key (ticket 3c34953d)

The full key is shown exactly once — at creation — and the server never stores the plaintext, so the same key cannot be revealed later. When an admin needs a key on demand (a lost key file, a suspected leak), the dedicated key page offers a **Rotate key** action next to the current key: it revokes the agent's active key(s) and issues a fresh one, shown once with its own copy button. Rotating invalidates the old key immediately, so the action asks for confirmation first (the first click arms it, the second performs the rotation), and the one-time display closes only when the admin confirms "I have saved this key" or chooses "Leave without saving" on the leave warning; reloading the page still loses it — the key lives only in page state, so rotating again is the only way to see a key.

The endpoint is `POST /api/admin/projects/:id/onboarding/:role/rotate-key`, admin-only (`requireAdmin`, under `/api/admin` like the other admin key routes). The service function is `rotateOnboardingKey` in `server/onboarding.js`, reusing `auth.createApiKey` / `auth.revokeApiKey`; it takes the acting admin's id and passes it to `createApiKey` as `createdBy`, so the new key records who rotated it (ticket 46af7899, migration 032). Gates, in order: admin role → project exists → project is external (400 `not_external`) → the role is in the project's active workflow (404 `agent_not_found`, the same 8594dd73 gate `buildOnboardingDocument` enforces, reused not duplicated) → the role agent exists and is active (404 `agent_not_found`; a deactivated agent counts as missing). A role agent may not rotate its own key: there is no agent-facing rotate endpoint, and letting an agent rotate its own key would let a compromised agent invalidate the admin's copy and mint one the admin never sees. The revoke + create run in one transaction, so the agent is never keyless and never has two live keys afterwards; a failure mid-rotation rolls the revoke back. The response is 201 with the key object, same shape as the create-key route — the full key only in that response and the key page's one-time display, never in the document, the bundle, or any log. The onboarding package itself is unchanged by a rotation: it keeps carrying only the masked prefix afterwards.

Audit: there is no admin-action audit log in Relay to write to, so no new audit table was built. The issuance is recorded by the `api_keys` rows themselves — the new key row (`created_at` = when, `user_id` = which role agent) and the old key row (`revoked_at` = when the old key died). WHO pressed the button **is** recorded (ticket 46af7899): `created_by` on the new key row holds the acting admin's id, and the key page shows the admin's name — NULL reads "unknown". The same column covers the other key-issuing paths: the admin create-key route and project provisioning (creation and the flip to external) all pass the current admin's id.

### Changing a project's type (ticket e21dda61)

An admin may change a project's type after creation, from the Admin Projects panel (each card carries a change control with a confirmation step, admin-only — PMs see the type badges but no control) or via `PATCH /api/projects/:id` (admin-only; the service enforces it). Flipping to external provisions the role agents the project is still missing — same roles (the project's chosen workflow, or the built-in flow when none), same username scheme, same one-time keys + onboarding package — in one transaction with the type UPDATE, so a failed provisioning rolls the type change back too. The provisioning is idempotent: a role that already has an ACTIVE agent in the project gets no duplicate and no re-issued key. A role whose only agent is deactivated counts as missing — the deactivated agent's key is dead — so the flip provisions a fresh agent with a new one-time key for that role (the old agent stays deactivated; the flip never reactivates it). Flipping to internal keeps the agents and their keys; the type flip itself stops external onboarding, because both builders answer 400 `not_external` for an internal project — no agent is deactivated (deactivation would break its key and strand its in-progress tickets; removing an agent stays a separate, deliberate action through the Admin remove-user flow). Flipping to the same type is a no-op returning the unchanged project with an empty agents list. A flip to external reuses the one-time keys box from creation, with its own heading ("Project switched to External").

### Agent-readable operating rules and own onboarding (ticket 9a6ad11b)

The admin endpoint above stays admin-only and unchanged. A role agent that needs to keep up with platform changes — the local-agent use case, where Relay is the source of truth and the agent must not hard-code its duties — gets two endpoints under `/api`, outside `/api/admin`:

- `GET /api/operating-rules` — any authenticated account (session or API key) may call it. It returns `{work_mode_rules: [{id, text}], standing_rules: [{id, text}], communication_rules: [{id, text}]}` read live from `server/operatingRules.js` on every call (`onboarding.getOperatingRules` maps the three arrays to fresh `{id, text}` objects, so the response can never mutate the module's arrays and no rule text is copied anywhere else). The ids are byte-identical to the module's; there are 5 work-mode rules, 9 standing rules, and 5 communication rules.
- `GET /api/projects/:id/onboarding/:role` — the same `getOnboardingPackage` as the admin endpoint, generated live from the same definitions, but scoped to the caller: `onboarding.getOwnOnboardingPackage` checks the path's project and role against the authenticated account's `users.project_id` and `users.roles` — the caller-supplied parameters are never trusted as authorization. Another project or another role is 403 `out_of_scope`; an account with no project assignment reads nothing (403). The response carries **no key data of any kind** — not the full key, not the masked prefix, not a hash — the `key` field is stripped before the response is built, while the document, the prompt bundle, the agent, the chat room and the states are identical to the admin package.

Both endpoints sit behind the `/api` `requireAuth` middleware, so no session or API key is 401. No migration was needed: nothing is stored, everything is generated live.

### Onboarding sync: version fingerprint, claim gate, Admin stale list (ticket 474f772a)

The onboarding document is generated live, but until now it carried no version: an agent could hold a copy from before a workflow change and nothing would tell it — or the platform — that the copy was stale. The twelve-hour-sync standing rule asked agents to re-read their package, but nothing enforced it. This ticket makes the sync enforceable, not instruction-only.

**Version (D1).** The version is a content fingerprint, not a counter: the first 12 hex characters of the SHA-256 of the canonical JSON of the workflow definition (`states`, `transitions`, `roles`), the operating rules (`WORK_MODE_RULES`, `STANDING_RULES`, `COMMUNICATION_RULES`), and the project (`id`, `name`, `type`) — `computePackageVersion` in `server/onboarding.js`, keys sorted recursively so serialization order cannot change the hash. Any workflow, rules, or project change changes the version; identical inputs hash identically. The document carries it as a `**Version:**` line next to `Generated:`, the prompt bundle carries the same line, and the package response carries top-level `version` alongside `generated_at`. No workflow or rules bump hook is needed: the version is derived on every read, so there is no version to forget to bump.

**Sync state (D2).** Migration 029 (`db/migrations/029_create_agent_onboarding_sync.sql`, idempotent) creates `agent_onboarding_sync`: `project_id` (FK, cascade), `user_id` (FK, cascade), `role`, `synced_version` (nullable — NULL means never recorded), `synced_at`, `created_at`, `updated_at`; primary key `(project_id, user_id, role)`. The migration backfills one row per existing (project, role agent) with `synced_version` NULL. Staleness is derived at read time, never marked: stale = (recorded version is non-NULL and differs from the current fingerprint). A NULL recorded version is treated as current (grandfathered): existing agents are unaffected until a workflow / rules change happens, and the agent-side cycle re-fetch records a version within one cycle, so NULL only covers the window between the platform change and the agent-side change (and agents that never run a cycle, which never claim anyway). There is no "mark stale" write when a workflow changes — the marking IS the derived comparison, so there is no marking step to miss, and it covers all three triggers (workflow, rules, project) uniformly.

**Claim gate (D3).** Enforcement is at CLAIM only. The claim endpoint accepts an optional `onboarding_version` in the request body and passes it to `claimTicket`; the check sits after the role check and alongside the dependency / file checks, inside the same FOR UPDATE transaction. The agent's version is the reported version when provided, else the stored sync row's `synced_version`. A non-NULL version that differs from the current fingerprint is 403 `onboarding_stale`, carrying the current version in the message and the `current_version` response field so the agent knows what to fetch (the same structured-error pattern as the dependency / file blocks). A reported version that matches the current fingerprint records the sync row (`synced_version` + `synced_at`) and proceeds. No version and a NULL row is grandfathered: the claim proceeds and no version is written — the agent has not read one. A ticket with no project has no package to be stale against, so the gate is skipped for it. A version computation failure (unknown project) also skips the gate rather than blocking the claim.

Transitions accept the same optional `onboarding_version` and record it (`recordTransitionVersion`: update the sync row when the reported version matches the current fingerprint) but NEVER block mid-work: blocking a transition would strand in-flight work. A stale or missing version on a transition is ignored, not an error. The title's "stop work on stale copies" is enforced at the claim gate — no NEW work on a stale copy; in-flight work finishes, and the agent must re-sync before its next claim. Rejected transitions are not part of this ticket: ticket a0767724 decided they are not recorded in history — a rejected attempt writes no row, and the reason travels in the error response.

**Admin stale list (D4).** `getOverview` gains `onboarding_sync: {projects: [{project, version, stale[], counts}]}` — no new endpoint, and the queue response is unchanged. Per project: the current version, the stale agents (each with `user_id`, `username`, `role`, `synced_version`, `synced_at`, `stale: true`), and counts `{total, stale, current, never_recorded}`. Every project is listed, even one with no recorded agents yet; a never-recorded row counts as never-recorded, not stale. The Admin Overview renders it as an "Onboarding sync" section between Tickets by status and Recent audit entries: current version + counts per project, and a table of the stale agents (or "No stale agents."). The `AdminOverview` type in `src/api.ts` carries the new shape.

**Agent side (D5, local-agent).** Every role agent that claims re-fetches its own onboarding package (`GET /api/projects/:id/onboarding/:role` — the agent's own endpoint, key fields stripped) at the start of each cycle and reports the version at claim: `RelayClient.get_own_onboarding(project_id, role)`; the claim (a pickup transition to `in_dev` / `decomposing` via `transition_ticket`) carries `onboarding_version`; the server records it. On a 403 `onboarding_stale` the agent re-fetches the package and retries the claim once (the re-fetch gives it the new version, so the retry succeeds). The helpers live in each role module (`_sync_onboarding_version`, `_is_stale_error`, `_pickup` in `engineer.py` and `leader.py`, following the existing duplicated `_claim_one` pattern); the Engineer also has a `sync_onboarding` tool in `engineer_tools.py` following the `get_operating_rules` tool pattern, returning the version and `generated_at` (not the full document). The Engineer system prompt no longer says "do not call get_operating_rules unless you need the working rules": it now instructs re-fetching the onboarding package at cycle start, reporting the version at claim, and re-syncing + retrying on `onboarding_stale`. The PM prompt needs no change. Reviewer / Tester have no main-flow claim code in local-agent (their modules are red-team-only), so there was nothing to change for them; the red-team Worker's `_claim_one` is a separate workflow and was left alone.

The twelve-hour-sync standing rule is now enforced by the claim gate plus the cycle re-fetch, not just a standing rule: an agent that stops re-fetching can finish its in-flight work but cannot claim new work once its copy goes stale.

### One-agent mode (split chatrooms) (ticket 20559c3f)

Dylan's correction governs the shape of this ticket: one-agent mode is NOT a separate document or a mode parameter on the onboarding endpoints. It is integrated into the original onboarding document as a section, and into the prompt bundle as a switched key-source sentence. The ticket title still says "separate" because the title cannot be changed; the implementation follows the correction.

**Mode (D4).** Migration 030 (`db/migrations/030_add_projects_onboarding_mode.sql`, idempotent) adds `projects.onboarding_mode TEXT NOT NULL DEFAULT 'platform'` with a `projects_onboarding_mode_check` CHECK allowing exactly `'platform'` and `'one-agent'`. A project created before the migration reads as `platform`. An Admin sets the mode via `PATCH /api/projects/:id` (extended to accept `onboarding_mode` alongside `type`; a body with neither field is 400; a body with both applies the type flip first, then the mode). The Admin UI Projects panel gets a mode control next to the type control, with the same inline-confirm pattern. A mode change creates no agents and issues no key — it only selects which onboarding narrative the builders generate.

**Document and bundle (D4/D4b).** `buildOnboardingDocument` reads `project.onboarding_mode` (`projectOnboardingMode` in `server/onboarding.js` normalizes anything other than `'one-agent'` to `'platform'`). `platform` is byte-identical to before this ticket. `one-agent` is the FULL document plus a "One-agent mode (split chatrooms)" section after "How to reach the team" — the flow displaces nothing: announcement in the main chat, switch to the chatroom labelled `"<Project> <Role>"`, the key handoff in a single message, store it in the key file immediately and never repeat / quote / echo / log it anywhere else, verify with `GET /api/auth/me`, confirm back with project + role + "key installed and verified" without the key value, and later rotations on the dedicated API key page, not in the chatroom. `buildProjectPromptBundle` switches only the two key-source sentences on the mode: the auth paragraph becomes "Dylan will provide your API key in this chatroom; store it in your key file only, never in chat logs" and the assignment paragraph becomes the pre-provisioned-account wording with the `GET /api/auth/me` verification step. The auth instruction (`X-API-Key` header) is identical in both modes, and the role gate (ticket 8594dd73) applies identically. The package response carries a top-level `mode` field (`getOnboardingPackage` returns `doc.mode`; the bundle builder returns `mode` too). The version fingerprint is mode-agnostic: `computePackageVersion` hashes the workflow, the rules, and the project id + name + type — not the mode — so flipping the mode does not change the version and the sync requirement (ticket 474f772a) is stated identically in both modes.

**Pre-provisioning (D2).** `POST /api/admin/projects/:id/agents` (admin only, under `/api/admin`) pre-provisions one role agent WITHOUT a key: the announcement step of one-agent mode. `preprovisionProjectAgent` in `server/projects.js` requires an admin caller, a workflow role, an existing external project, and no ACTIVE agent already holding that role in the project (409 `username_taken`, the same error as the creation path; a role whose only agent is deactivated counts as missing, and the username takes a numeric suffix when the plain form is taken). The username is `<slug>-<role>` via `uniqueAgentUsername`. The account is created through `auth.createAgentTx` with a new `skipKey` option (default false — every existing caller keeps creating a key); with `skipKey` the result carries no `key` property at all, and no `api_keys` row is written. At binding, the admin mints the key via the existing `POST /api/admin/users/:id/api-keys` and Dylan pastes it in the chatroom handoff message.

**Key handoff and binding (D3/D5).** The key is handed over in the ONE chatroom handoff message and never appears in the document text — not the full key, not even a masked prefix, in either mode. The agent stores it in its key file immediately, verifies it with `GET /api/auth/me` (plus a first queue read), and confirms back without the key value. Secure Vault is not the mechanism, and the one-time display is not used in this mode. Binding verification is the key's `last_used_at`: the key page shows last used, and NULL means "never used" — binding incomplete. No new "bound" flag or table.

### Cadences: no scheduler

The prototype's Cadences tab (5-minute ticket check, 12-hour rules sync) is **not** a Relay feature: no scheduler, cron, or background job is added. The 5-minute queue check and the 12-hour rules sync are duty-chat operating rules — how the on-call agents use Relay — not something Relay runs. They appear in Relay only as text: the 5-minute check in the onboarding document's work-mode section, the 12-hour sync in the project prompt bundle's standing rules (Ch. 20). The only live-definition requirement is the doc generation in the section above.

The 12-hour sync itself lives outside Relay, as one scheduled job per role chat (ticket 6099d68a): `relay-<role>-rules-sync`, every 12 hours, each running its role's `check-rules-sync.sh` and reporting only when something changed. The job re-reads the live inputs the onboarding document is generated from — the workflow definitions (`GET /api/workflows`) and the operating rules (`GET /api/operating-rules`, any authenticated role key; the file `origin/main:server/operatingRules.js` is the same source) — and diffs them against a snapshot. It reads those inputs, not the onboarding package endpoint, because that endpoint is admin-only (a role key gets 403) and the two inputs are exactly what a change to the generated document would come from.

### Endpoints

| Method | Endpoint | Notes |
| --- | --- | --- |
| `POST` | `/api/admin/users/agents` | Create an agent account + first API key (admin only). Body: username, displayName, roles (array of workflow roles, at least one required; a legacy single `role` is still accepted), optional projectId. Returns 201 `{user, key}` — the key appears only here. Duplicate username 409 `username_taken`; unknown role or empty roles 400; unknown project 400 `unknown_project`. |
| `GET` | `/api/admin/users` | User list now returns `kind` per account and, for agents, `key_status` (`has_active_key`, `last_used_at`); humans get `key_status: null`. |
| `POST` | `/api/admin/users` | Create a user; now accepts `kind` (default human). Agent + password 400; human password still min 8. |
| `PATCH` | `/api/admin/users/:id` | Update a user; now accepts `kind` (see Kind correction above). |
| `POST` | `/api/projects` | Create a project; now accepts `type` (`internal` default, `external`). External creation returns `{project, agents: [{user, key, onboarding}]}` (each `onboarding` also carries the shared `prompt_bundle`, Ch. 20); internal returns `{project, agents: []}`. |
| `GET` | `/api/admin/projects/:id/onboarding/:role` | Onboarding package (admin only). Returns `{version, mode, agent, role, role_label, key: {masked, key_prefix, last_used_at}, document: {markdown, generated_at, version}, prompt_bundle: {markdown, generated_at, version, base_url}, chat_room}` — `version` is the onboarding fingerprint (ticket 474f772a); `mode` is the project's onboarding mode, `platform` or `one-agent` (ticket 20559c3f). 400 `not_external` / `unknown_project` / `unknown_role`; 404 `agent_not_found` (also for a role outside the project's active workflow). |
| `POST` | `/api/admin/projects/:id/agents` | Pre-provision one role agent for an external project, without a key (ticket 20559c3f, one-agent mode, admin only). Body: `role` (a workflow role). Returns 201 `{user}` with no `key` property. A role with an active agent is 409 `username_taken`; a non-external project is 400 `not_external`; unknown project 404 `project_not_found`; unknown role 400. The key is minted later via the existing create-key endpoint. |
| `PATCH` | `/api/projects/:id` | Change a project's type and/or onboarding mode (ticket 20559c3f, admin only). `onboarding_mode` is `platform` or `one-agent`; a mode change creates no agents and issues no key; a body with neither field is 400. |
| `POST` | `/api/admin/projects/:id/onboarding/:role/rotate-key` | Rotate a role agent's API key (ticket 3c34953d, admin only): revokes the active key(s) and returns the fresh full key exactly once, 201, same shape as the create-key route. 400 `not_external` / `unknown_project` / `unknown_role`; 404 `agent_not_found` (also for a role outside the project's active workflow, or a deactivated agent). The revoke + create run in one transaction; the package keeps showing only the masked key. Audit is the `api_keys` rows themselves (new row `created_at` + `created_by`, old row `revoked_at`); WHO rotated is recorded (ticket 46af7899). |
| `GET` | `/api/operating-rules` | Live operating rules for any authenticated agent (ticket 9a6ad11b). Returns `{work_mode_rules: [{id, text}], standing_rules: [{id, text}], communication_rules: [{id, text}]}` read from `server/operatingRules.js` on every call; 5, 9, and 5 rules. No key or role check beyond authentication. |
| `GET` | `/api/projects/:id/onboarding/:role` | Own onboarding package (ticket 9a6ad11b). Same live document and prompt bundle as the admin endpoint, but only the caller's own project and a role it holds (anything else 403 `out_of_scope`), and with no key data of any kind. Carries top-level `version`, the onboarding fingerprint (ticket 474f772a). |

### Compatibility

Existing users, keys, and projects keep working through the defaults: existing accounts backfill to `agent` only when they already have a key, existing projects are `internal` and gain no agents, existing keys keep authenticating for agent accounts, and password login is unchanged for human accounts. The only behavior change for an existing setup is that an account backfilled as `agent` can no longer log in by password — by design, and an admin corrects the kind in the Users screen when the backfill got it wrong.

### Tests

- `server/migrations.test.js` (28 items, was 21): migration 019 checks — the `kind` column and its CHECK with the human default, the backfill UPDATE (agent where a key exists), the kind CHECK guard, `password_hash` nullable, the `projects.type` column and its CHECK with the internal default, the type CHECK guard, and the in-place updates to 003 (kind column + CHECK, `password_hash` nullable) and 007 (type column + CHECK).
- `server/auth.test.js` (30 items, was 29): kind defaults to human on creation; an agent account is created without a password; password login rejects agent accounts, including one with a leftover hash; resetting an agent's password is refused; a human → agent kind change clears the password and revokes sessions, and agent → human leaves the password empty until a reset; agent creation returns the key exactly once, with a bad role / unknown project / duplicate username refused; `listUsersWithKeyStatus` shapes (agent rows carry `key_status`, human rows `null`); `listApiKeys` returns the full issuance history, revoked rows included; `createAgentTx` with `skipKey` creates the account with no key row and no `key` in the result, while the default still creates a key (ticket 20559c3f).
- `server/apikeys.test.js` (8 items, was 6): creating a key for a human account is refused (403 `human_no_api_key`); a key planted on a human account does not authenticate. The existing key tests now use agent accounts (the admin-endpoint test uses an agent holding the admin role).
- `server/projects.test.js` (32 items, was 27): internal creation creates no agents and an omitted type defaults to internal; external creation creates exactly six agents for the built-in flow (usernames `acme-support-leader/pm/engineer/reviewer/tester/deployer`, kind agent, one role each, distinct `rl_` keys, onboarding documents naming the project with a generated-at timestamp and no token, and listing the role's states); a taken agent username gets a numeric suffix; a fully blocked role (all ten username candidates taken) fails with 409 `username_taken` and rolls the whole creation back (no project, no agents, no keys); an invalid type is 400; the list carries `type` and `agent_count`; the onboarding mode (ticket 20559c3f: a new project defaults to `platform`, flipping to `one-agent` and back creates no agents and issues no keys, same-mode is a no-op, and non-admins / bad modes / unknown projects are refused); pre-provisioning (creates the account with no key row and no `key` in the response, then a key minted via the existing create-key endpoint authenticates and sets `last_used_at`; duplicate active role 409, non-external 400, non-admin 403, invalid role 400, unknown project 404; a role whose only agent is deactivated proceeds with a suffixed username).
- `server/onboarding.test.js` (45 items, was 40): the chat-room label (project + role, unassigned variant); `flowRolesFromDefinition` (built-in flow → six roles in state order; a custom definition with repeated and null roles; empty input → `[]`); the live document (role states + responsibilities, generated-at, chat room, no token); a project with no chosen workflow gets the built-in flow doc; the package shape (agent, masked key, no full key anywhere, live doc); Regenerate reflects a workflow edit (create a project workflow, set it active, build the doc, edit a responsibilities sentence through the workflow service, build again — the new text appears, the old text is gone); internal / unknown project / unknown role rejections and the 404 when the role has no agent; rotation returns a fresh working key (old key dead, new key works immediately, exactly one live key); a failure mid-rotation rolls the revoke back so the old key keeps working; a rotation that fails on the return path (a key name over the 64-character limit) returns 400 and also rolls the revoke back so the old key keeps working; rotation for a workflow-outside role is 404 with the old key untouched; internal / unknown project / unknown role / missing or deactivated agent rejections; the rotated key never appears in the package, document or bundle; the key page data path (the package resolves the agent and the per-user key list is the issuance history, revoked rows included); the dedicated key page rotates with confirmation and shows the new key once with copy; the onboarding view shows no key material and links to the key page; the key page hash round-trips; App renders the key page for its view; the version fingerprint (ticket 474f772a: stable for identical inputs, key order irrelevant, changes on any state / transition / responsibilities / rules / project change); the document, the bundle and the package carry the same version; a workflow edit changes the version on regenerate; the claim-version check (a stale reported version is 403 with the current version and writes no row; a matching version proceeds and records the sync row; no version and no row is grandfathered and writes nothing; a stored stale version blocks a version-less claim until re-sync); transition recording (a matching version is recorded, a stale version is ignored, no version is a no-op); one-agent mode (ticket 20559c3f: the package carries `mode`, defaulting to `platform` for a row with no mode value and for an unknown value; the platform document and bundle are unchanged across a mode round-trip and the version is mode-agnostic; the one-agent document starts with the whole platform document plus the flow section, keeps every header and responsibility, and never contains a token; the one-agent bundle keeps every section and differs only in the two key-source sentences, with the `X-API-Key` instruction identical; the workflow-role gate is 404 identically in both modes); "How agents communicate" (ticket 38a0ed30: the document carries the section after "What you own" and before "How to reach the team", with the live next step — the engineer's pickup, forward-with-handoff and clarify-with-reason moves, in order before the five static bullets — and the twelve-hour sync rule named but its full text absent; the next step differs by role (PM, deployer with a terminal destination) and follows a custom workflow (planner → worker, terminal end); a workflow edit (reassigning a state's role) changes the next step on regenerate; the bundle carries the static half only, no per-role next step, identical in both modes; the version follows a communication-rules change).
- `server/tickets.test.js` (75 items, was 70): the claim gate (ticket 474f772a: a stale reported version blocks the claim with the current version and leaves the ticket unassigned; a matching version claims and records the sync row; a stored stale version blocks a version-less claim until re-sync; no version and no row is grandfathered, and a ticket without a project skips the gate); a transition records a matching version and never blocks mid-work (a stale version on a transition is ignored, never blocks, never writes).
- `server/admin.test.js` (8 items, was 7): the overview carries onboarding sync (ticket 474f772a: current version, stale agents and counts per project, with never-recorded rows counted as never-recorded, not stale, and projects with no rows listed at zero).
- `server/migrations.test.js` (45 items, was 44): migration 029 creates `agent_onboarding_sync` with the (project, agent, role) primary key, a nullable `synced_version` (NULL = never recorded), and the backfill INSERT (one NULL row per existing role agent, `ON CONFLICT DO NOTHING` so re-runs are safe); migration 030 adds `projects.onboarding_mode` idempotently with the `platform` default and the two-value CHECK (ticket 20559c3f).
- `server/operatingRules.test.js` (13 items): HTTP tests against the real Express app with the database module swapped for the in-memory FakeDb — `GET /api/operating-rules` returns the three rule sets byte-identical to `server/operatingRules.js` (5 work-mode, 9 standing, 5 communication, ids and text); the response objects are fresh copies; no credentials or a bad key is 401; an agent reads its own onboarding (live document and bundle, no `key` field, no full key, no prefix, no `rl_` substring anywhere); a second role reads its own; another project and another role are 403 `out_of_scope`; an unassigned agent reads nothing (403); the admin onboarding endpoint still refuses a role key (403 `forbidden`); an admin rotates a role key over HTTP (201, full key once, old keys dead, new key works, package masks the fresh key); a role key gets 403 `forbidden` on the rotate endpoint and no credentials 401; a non-external project is 400 and a workflow-outside role is 404; own onboarding without credentials is 401.
- `server/adminNav.test.js` (5 items): the Admin area now has five sub-pages (Overview, Users, Onboarding, Workflows, API keys), in that order.
- `server/viewHash.test.js` (8 items): `#/admin/onboarding` round-trips to the `admin-onboarding` view, and the cross-check over `ADMIN_TABS` covers the new tab.
- The frontend tab split has no browser test infrastructure; actual clicks (switching tabs, the create-human / create-agent forms, the one-time key banner, the external creation keys box, the Onboarding panel and its Regenerate button) are left for the Tester / Reviewer to verify on a real browser.

---

## 19. Global Workflows, Project Workflow Choice, Removal of the Default Concept

> This chapter implements ticket 7c2fefc5: workflows become Global or project-scoped with a re-assignable project, a project chooses its workflow at creation, and the Default concept is removed entirely. No "default workflow" remains anywhere in the code, UI, or docs — the name `Default` survives only as an ordinary workflow row's name.

### What changed

1. **Global workflows on create.** `POST /api/workflows` accepts `project_id` NULL: a Global workflow, visible to every project and usable by any of them. Multiple Global workflows are allowed; the single-Default assumption is gone.
2. **Re-assignable workflow project.** `PATCH /api/workflows/:id` accepts `project_id`: move a workflow to another project, or set NULL to make it Global. The target project must exist (400 `unknown_project`). A workflow that is any project's chosen workflow cannot actually be moved (400 `workflow_in_use`); same-value or omitted `project_id` is not a move and edits in place (ticket 89ca5517).
3. **Project chooses its workflow at creation.** `POST /api/projects` accepts an optional `workflow_id`, stored as `projects.workflow_id`. Only a Global workflow may be chosen (the project does not exist yet, so no workflow can belong to it); a project-scoped workflow is refused (400 `workflow_project_mismatch`), an unknown one 404 `workflow_not_found`.
4. **The Default concept is gone.** Migration 020 drops `workflows.is_default` and `workflows.is_active`, and removes every implicit Default fallback.
5. **Migration / compatibility.** The existing Default 14-state dev flow becomes an ordinary Global workflow (same name, no longer the default); every project without a chosen workflow is assigned it, so existing projects keep working.
6. **Delete rules.** A workflow currently used by a project cannot be deleted directly — change the project's workflow first.

### Migration 020

- `projects` gains `workflow_id UUID` with foreign key `projects_workflow_id_fkey` (`REFERENCES workflows(id) ON DELETE SET NULL`, guarded the 018 way: only added when every stored `workflow_id` references an existing workflow) and index `idx_projects_workflow`.
- Backfill, before the flags are dropped: a project whose workflow was active (`is_active`) keeps that workflow as its chosen one; every project still without one is assigned the former Default workflow (`is_default`). A project whose workflow was neither keeps `workflow_id` NULL — a legitimate state. When no Default row exists (a database whose seed never ran), the second backfill writes NULL and the project keeps no chosen workflow.
- `workflows` loses `is_default` and `is_active`. `is_active` was the old representation of exactly "the project's workflow"; keeping it would leave two mechanisms for one fact. The single source of truth is `projects.workflow_id`.
- Migration 020 does everything; 007 and 010 are NOT updated in place. 007 cannot carry the foreign key inline (the `workflows` table does not exist at migration 007 time), and 010 must keep `is_active` / `is_default` so 020's backfill can read them — a fresh database runs 010 then 020 and converges on the same final schema. (This is a deliberate deviation from the 019 convention of updating the earlier migration in place; the reason is recorded in `server/migrations.test.js`.)
- Idempotent: the backfills only touch rows with `workflow_id IS NULL` and are guarded on the columns existing (`is_active` / `is_default` are dropped below, so an unguarded backfill would fail on the second run — the server re-runs every migration on startup, and the guarded UPDATE is only planned when its branch runs); the FK is guarded, the drops use `IF EXISTS`.
- Re-run guards on the old seeds (Reviewer return, 2026-11-13): migration 010's seed INSERT and migration 013's seed UPDATE both reference `is_default`, which 020 drops — and the server re-runs every migration on startup, so the unguarded statements would fail on the second run (`column is_default of relation workflows does not exist`) and block 011-021, including every future migration. Both statements are now wrapped in a DO block guarded on the `is_default` column existing in `information_schema.columns` (the 020 guard convention). The 010 CREATE TABLE keeps the `is_default` / `is_active` columns: a fresh database still needs them so 020's backfill can read them. Locked by `server/migrations.test.js` (010 guard test, 013 seed test guard assertions).

### The project's chosen workflow (single source of truth)

- `getActiveWorkflow` / `setActiveWorkflow` keep their names and endpoints but now mean "the project's chosen workflow": they read and write `projects.workflow_id`. `GET /api/projects/:id/active-workflow` returns `{workflow}` (`null` when none is chosen); `POST` takes `{workflow_id | null}` — null clears the choice. No `is_default` in either response.
- `getRoleMap` is two layers: the chosen workflow's roles map, else the built-in constant `BUILTIN_WORKFLOW_ROLES`. A null project goes straight to the built-in map.
- Renames: `DEFAULT_WORKFLOW_ROLES` → `BUILTIN_WORKFLOW_ROLES`, `DEFAULT_RESPONSIBILITIES` → `BUILTIN_RESPONSIBILITIES`, `defaultRolesFor` (stateMachine.js) → `builtinRolesFor`; `DEFAULT_WORKFLOW_NAME` and `getDefaultWorkflowDefinition` are gone. `workflows.builtinDefinition()` returns the built-in 14-state definition in the shape a workflow row carries (states, transitions, roles map) — used where no workflow row exists: onboarding for a project with no chosen workflow, and external project creation without a chosen workflow. (`stateMachine.BUILTIN_DEFINITION` carries roles as plain role strings; `builtinDefinition()` is the map form, matching what `definitionFromRow` returns for a stored workflow.)

### Ticket creation

- Explicit `workflow_id` wins. Otherwise the ticket follows the project's chosen workflow (start state + definition + roles map from that workflow). On a project with no chosen workflow and no explicit workflow, creation is refused with 400 `no_workflow` ("This project has no workflow chosen — choose one for the ticket, or set the project's workflow first.") — nothing is silently fallen back to. An uncategorized ticket (no project) with no explicit workflow follows the built-in flow (creation now requires a project, ch. 62; this covers pre-existing rows).
- New error code: `no_workflow` (400).

### Delete and move guards (judgment calls)

- A workflow is "used by a project" when any project's `workflow_id` is it. Deleting it is refused with 400 `workflow_used_by_project` (the message names the project); change that project's workflow first, then delete.
- Tickets referencing the workflow keep working: delete is also refused while any ticket references it (400 `workflow_in_use`, the existing guard), so the `tickets.workflow_id` foreign key's `ON DELETE SET NULL` is unreachable through the API.
- Moving a workflow that is any project's chosen workflow is refused with the same 400 `workflow_in_use` ("change that project's workflow first") — otherwise the project would point at a workflow belonging to another project and ticket creation on it would fail the mismatch check. This mirrors the delete rule; it is not in the ticket text, it follows from it.

### Queue: one rule for every definition (judgment call)

- `listClaimable` keys on the ticket's *definition*, not on whether it carries a `workflow_id`. There is one queue rule for every definition (ticket c1ff08e3): any non-terminal state except the two clarification states is claimable while its assignee is null, with the role from the ticket's own workflow roles map (cached once per project); a ticket is only listed when the caller holds that role. `next_transition` is the claim the caller would make (`claimNextTransition`, shared with the list's Next-step column): the pickup rule when the state has one, the forward rule from a start state, otherwise an in-place pickup signal whose destination is the ticket's current state. Clarification states never enter the queue (they wait on the PM's answer); terminal states are never claimable. One exception (ch. 40, ticket d9f355b4): a ticket whose dependencies are unmet or whose files overlap with an in-progress ticket still appears in the queue, but cannot be claimed until its dependencies have reached a terminal state and no in-progress ticket overlaps its files. A clarification state is one entered only through clarify transitions, computed from the definition, so custom workflows get the same rule without hard-coding the built-in clarification states.
- Why the definition still matters: after migration 020 every existing project runs the former Default flow as its chosen workflow, so its new tickets carry a `workflow_id`. Keying on the definition (not on `workflow_id` presence) means those tickets follow the same rule as uncategorized ones, and a leader can still claim a ticket sitting in `requirement`. The definition is also what decides which states are clarification states and which role may claim each state — so the queue behaves the same for the built-in flow and for custom workflows, with each workflow's own roles map.
- This is NOT the separate `/api/queue` claimability blind-spot fix (tickets on non-active workflows): that fix is tracked separately and is not attempted here.

### Onboarding and external project creation

- Onboarding (`buildOnboardingDocument`) for a project with no chosen workflow uses the built-in definition (`workflows.builtinDefinition()`), flow name `Built-in flow`. With a chosen workflow it uses that workflow, flow name = the workflow's name.
- External project creation without a workflow derives its role agents from the built-in definition (same six roles as before); with a chosen workflow, from that workflow's definition (`workflows.getWorkflowDefinition`).
- Project creation can only choose a Global workflow (judgment call): the project does not exist yet, so no workflow can belong to it.

### Frontend

- Workflows panel (`src/WorkflowsPanel.tsx`): the create form's Project selector gains a "Global (all projects)" option; the edit form also shows the Project selector (it was create-only); the "Set active" button works for Global or own-project workflows when a project filter is selected; "Switch back to default" is now "Clear workflow" (the project has no workflow chosen afterwards); the Active badge marks the selected project's chosen workflow; the "Create workflow" button is no longer disabled when there are no projects. The intro text states there is no default workflow.
- Projects panel (`src/ProjectsPanel.tsx`): the create form gains a Workflow selector (Global workflows only, plus "No workflow chosen (built-in 14-state flow)"); the projects table gains a Workflow column (the chosen workflow's name, `None` when none is chosen); the role-agent preview follows the selected workflow, else the built-in flow.
- New ticket form (`src/NewTicketForm.tsx`): the empty workflow option reads "Use the project's default workflow" (ticket 31fccba3; it used to read "Project's chosen workflow" when a project is selected, "Built-in flow (14 states)" when uncategorized). The row named `Default` is an ordinary Global workflow and appears in the list.
- `src/api.ts`: `Project` gains `workflow_id: string | null`; `Workflow` loses `is_default` / `is_active`; `createProject` accepts `workflow_id?`; `updateWorkflow` accepts `project_id?`; the active-workflow endpoints return `{workflow: Workflow | null}`.

### Tests

- `server/workflows.test.js` (31 items, was 26): multiple Global workflows are allowed; a workflow moves to another project or to Global, an unknown project is 400, a name taken in the target project is 409, a workflow that is a project's chosen workflow cannot be moved; set-active chooses a workflow (Global works too, null clears it); `getRoleMap` — empty table returns built-in, the chosen workflow wins, no chosen workflow means built-in; delete is free when unused, refused while a project has chosen it, allowed once the project changes; `isBuiltinDefinition` (built-in matches, a role override still matches, a different flow does not). The old "default workflow is read-only" test is deleted.
- `server/projects.test.js` (15 items, was 13): creation with a workflow stores it as the project's chosen workflow (Global ok; project-scoped 400 `workflow_project_mismatch`; unknown 404 `workflow_not_found`); external creation with a chosen workflow creates agents from that flow.
- `server/tickets.test.js` (36 items, was 32): creation defaults to the project's chosen workflow; 400 `no_workflow` on a project with no chosen workflow and no explicit choice; uncategorized without a workflow follows the built-in flow; an explicit workflow wins over the chosen one. The tests that create tickets on projects now seed a chosen workflow for the project first.
- `server/onboarding.test.js` (7 items, was 6): a project with no chosen workflow gets the built-in flow doc (`workflow_name` "Built-in flow"); the live-doc test now chooses the seeded Global `Default` workflow for the project.
- `server/monitor.test.js` (18 items): the FakeDb now carries projects with `workflow_id`; the "notify_role follows the ticket project active workflow" test still passes via the chosen-workflow mechanism.
- `server/migrations.test.js` (33 items, was 32): migration 020 checks — `workflow_id` column + FK + index, the two backfills before the drops, the drops of `is_default` / `is_active`, and the 018-style DO-block guard for the FK; migration 021 checks — the partial unique index on Global workflow names (`idx_workflows_global_name_unique`, `(name) WHERE project_id IS NULL`); the 010 seed INSERT guard test and the 013 seed UPDATE guard assertions (both guarded on `is_default` existing, so the full 001-021 run is safe to re-run after 020).
- `server/roles.test.js` (4 items): the "default 14-state flow" test is renamed "the built-in 14-state flow".
- Frontend browser verification was not possible (no headless browser on the VM); only `tsc` + `vite build` were run.

---

## 20. External Project Prompt Bundle

> This chapter implements ticket 883eee58: for an External Project, the onboarding package contains a single shareable Project prompt bundle — the entire Project prompt (the complete instructions and context for working on the project) in one document, generated in real time from the live definitions.

### Why a bundle, and why project-level

The per-role onboarding document (Ch. 18) is role-specific: it tells one agent what it owns in the flow. An external user joining a project needs more than their own slice — the project's purpose, the whole workflow, every role's responsibilities, the standing rules, and how to reach the platform. Handing those out as separate pieces invites drift (a stale copy of the workflow next to a current one) and leaves the newcomer guessing which piece is current. The bundle is the answer: one document, generated live from the same definitions the platform itself reads, covering the whole project context. It is project-level, not role-level — every role agent of the project gets the same bundle, and their role-specific instructions stay in the onboarding document.

### Shape: one more field on the package, one builder

- The bundle is a `prompt_bundle: { markdown, generated_at, base_url }` field on the onboarding package — both in `getOnboardingPackage` (the `GET /api/admin/projects/:id/onboarding/:role` endpoint) and in each agent's `onboarding` object in the external-creation response (`POST /api/projects`). Both paths call the same builder, `buildProjectPromptBundle` in `server/onboarding.js`; there is no second implementation and no separate flow.
- At creation time the bundle is built **once per project** (inside the creation transaction) and attached to every role agent's package — identical markdown for all six agents. Building it once guarantees the agents cannot receive different versions of the same project prompt, and it avoids re-reading the definitions once per role.
- The bundle markdown is the shareable unit: copy the markdown and hand it to the external user as-is. The Admin Onboarding panel shows it as section 3 ("Project prompt bundle (shareable)"), after the onboarding document and before the chat-room recommendation; Regenerate re-fetches the whole package, bundle included.

### Bundle contents

`buildProjectPromptBundle` assembles, in order, from the live definitions (the project's chosen workflow, or the built-in flow when none is chosen — the same resolution the onboarding document uses):

1. **Project** — the project name and description (the purpose/scope; "No description recorded for this project." when empty), plus the assignment line: the agent is joining this project, and its role, states, and chat room are in its onboarding document.
2. **Workflow** — states grouped by role, in flow order (`### {Role label}` with each state's responsibilities sentence from the workflow's roles map), the terminal states, and the transitions (`**from** → **to** — Role (kind)`, with "; requires a reason" / "; requires a handoff note" where the transition demands them).
3. **Standing operating rules** — the full rule set from `server/operatingRules.js` (see below).
4. **Connecting to the platform** — the base URL, the `X-API-Key` header rule, and the endpoints with full URLs: `GET /api/queue`, `GET /api/tickets?status=<status>`, `GET /api/tickets/:id`, `POST /api/tickets/:id/transitions` (with the body shape and when reason/handoff are required), `GET /api/meta/transitions`, `GET /api/projects`, `GET /api/health`.
5. **Your assignment** — the project name again, and where the role agent account and API key came from (the handoff that carried this bundle).

### Standing operating rules: one module (judgment call)

The rules text (one ticket at a time, English-only, 5-minute check, 12-hour rules sync, develop-branch rules, and the rest) is not in the database, so it needs a single home in code: `server/operatingRules.js`. It exports `WORK_MODE_RULES` — the five bullets the per-role onboarding document has carried since 0f26169c, wording byte-identical except the five-minute-check bullet, rewritten by ticket 38a0ed30 (D7, merged from 7c98ceb6) to the current PM-hourly mechanism — `STANDING_RULES`, the full nine (the five plus English-only, the 12-hour rules sync, the develop-branch rule, and the leader-decomposition-plan rule), and `COMMUNICATION_RULES` (ticket 38a0ed30) — the five bullets of the "How agents communicate" section (ticket handoffs, PM routing, who to ask, the duty-chat model, and a reference — not a restatement — to the twelve-hour sync rule). The onboarding document renders its "Your work mode" section from `WORK_MODE_RULES` (the rendered document does not change) and its "How agents communicate" section from `COMMUNICATION_RULES` plus the live next step computed from the workflow; the bundle renders `STANDING_RULES` and the same communication section (static half only). `GET /api/operating-rules` serves all three sets. A rule change is made once, in that module, and shows up in both documents the next time either is generated. Ch. 18 said the 12-hour rules sync appears in the onboarding document's work-mode section; it never did — the bundle is where it is now stated.

### Base URL: configured, else live, never hardcoded (judgment call)

The bundle must print the platform's base URL — the address an external agent connects to — and the host must not be hardcoded anywhere. `server/publicUrl.js` (`resolvePublicUrl`) resolves it, first set wins:

1. An explicit `baseUrl` passed by the caller (tests, and any caller that already knows the address).
2. The `PUBLIC_URL` environment variable — the deployment's configured public address (documented in `.env.example`). Set this on the deployed server so every bundle carries the canonical address.
3. The request origin (protocol + host the request came in on), passed by the routes. This is the live address: whatever origin the admin's browser used to reach the server is the origin the external agent should use too.
4. A local default, `http://localhost:<FRONTEND_PORT or 3000>` — the development setup. Nothing in production should rely on it; it only keeps the bundle complete when no address is configured and no request is in flight (e.g. unit tests).

The routes pass the origin (`req.protocol + '://' + req.get('host')`) — not a base URL — so a configured `PUBLIC_URL` still wins. The API lives under the same origin as the app (`/api/...`), so the base URL is the app origin, not a separate API host.

The request-origin fallback only works if the browser's Host actually reaches the backend. The deployed app runs behind the Vite dev server, whose `/api` proxy must preserve the Host (`changeOrigin: false` in `vite.config.ts`); with the origin rewritten the backend sees `localhost:<backendPort>` and the bundle prints a localhost endpoint no external agent can reach (ticket 3b436bdd). The proxy change is pinned by a test in `server/publicUrl.test.js`.

### Token handling: the bundle carries no key at all (judgment call)

The full key must never be embedded in a generated or stored document — and the bundle goes further than the existing rule: it carries **no key value at all**, not even the masked prefix (the masked key is already in the package's `key` field). The bundle's "Connecting" section says how to authenticate (send the key in the `X-API-Key` header on every request) and where the key came from. In platform mode the bundle says the key was "handed to you with this package — shown once when the project was created and not written in this document", and the full key is shown once — at creation (the creation response, shown in the one-time keys box) and, after a rotation, in the key page's one-time display of the fresh key — and never stored. In one-agent mode the bundle instead says "Dylan will provide your API key in this chatroom": there is no creation-time keys box, and the full key is shown once in the binding-time create-key response (and, after a rotation, in the key page's one-time display, as before). Regenerating the package later via the GET endpoint returns the same bundle shape with no key in it — a regenerated bundle cannot leak a key it never contained. The tests assert the bundle contains neither the agent's full key nor its masked prefix.

### Internal vs external (judgment call)

The bundle is for External Projects only. `buildProjectPromptBundle` returns 400 `not_external` for an internal project, the same error the onboarding document returns; internal creation returns `{project, agents: []}` and no bundle. Nothing about internal projects changes.

### No migration

No schema change: the bundle is generated on demand from the live definitions and is never stored. No migration was added for this ticket.

### Frontend

- `src/api.ts`: `RoleAgent.onboarding` and `OnboardingPackage` gain `prompt_bundle: { markdown, generated_at, base_url }`.
- `src/OnboardingPanel.tsx`: the package display gains section 3, "Project prompt bundle (shareable)", rendering the bundle markdown (sanitized, same renderer as the document); the chat-room section becomes section 4. The intro paragraph names the bundle. Section 3 has a Copy button (ticket 3b436bdd) that copies the whole bundle markdown to the clipboard: Clipboard API first, with a textarea + `execCommand` fallback, because the deployed site is plain http, not a secure context, so `navigator.clipboard` is unavailable there. The button shows "Copied" for two seconds on success; when both paths fail it shows a notice to select the bundle text and copy it manually.
- `src/ProjectsPanel.tsx`: the creation keys-box note now mentions the bundle alongside the live onboarding document.

### Endpoints

| Method | Endpoint | Notes |
| --- | --- | --- |
| `POST` | `/api/projects` | External creation now attaches the same `prompt_bundle` (`{markdown, generated_at, base_url}`) to every role agent's `onboarding` object; internal creation unchanged (`{project, agents: []}`). |
| `GET` | `/api/admin/projects/:id/onboarding/:role` | The package now carries `prompt_bundle` (`{markdown, generated_at, base_url}`) alongside the masked key, the live document, and the chat room. |

### Tests

- `server/onboarding.test.js` (12 items, was 7): the bundle assembles the whole project context (purpose, flow, per-role states with responsibilities, transitions with handoff flags, terminal states, all eight standing rules, base URL, endpoints, assignment, no token); the bundle uses the request origin when no base URL is configured; the bundle reflects a workflow edit on regeneration; the package carries the bundle with no token in it (neither the full key nor the masked prefix); the bundle rejects internal and unknown projects.
- `server/projects.test.js` (16 items, was 15): external creation attaches the same prompt bundle to every role agent (identical markdown, origin as base URL, no token).
- `server/publicUrl.test.js` (5 items): explicit baseUrl wins with trailing slashes trimmed; `PUBLIC_URL` beats the request origin; the request origin is used when nothing is configured; the local default uses `FRONTEND_PORT` or 3000; the Vite dev proxy preserves the request Host (`changeOrigin: false`), so the request-origin fallback resolves to the external address instead of localhost.
- Frontend browser verification was not possible (no headless browser on the VM); only `tsc` + `vite build` were run.

## 21. Title Bar: Sidebar & Title Deduplication

Implements the UI&UX prototype "Sidebar & title deduplication — recommendations" (Document, Prototype category; interactive reference `sidebar-titlebar-prototype.html` in the same category). One slim title bar per page replaces the old content header and the per-panel H2s, so "Relay" appears exactly once on every page (the sidebar brand) and each page shows exactly one page title.

### The title bar (judgment call)

`src/TitleBar.tsx` renders the bar: a breadcrumb nav (the path) on the left, actions on the right. The path IS the page title — the last segment is the current page (bold, not a link, `aria-current="page"`), there is no separate title element. Earlier segments navigate up. The actions are Refresh on every page, plus the ticket status badge on the detail page (next to Refresh, so the state is visible without scrolling) and page-specific actions in the same slot — the Dashboard carries a "+ New ticket" button there (ch. 22).

Path map (computed in `App.tsx` from the same state the view rendering uses, so the bar and the panel agree): Dashboard → `Dashboard`; Tickets list → `Tickets / All tickets`; Gantt → `Tickets / Gantt`; New ticket → `Tickets / New ticket`; Documents → `Documents`; Projects → `Projects`; Admin sub-pages → `Admin / <tab label>` (the `Admin` segment goes to Overview); Ticket detail → `Tickets / <ticket title>` (the `Tickets` segment returns to the sub-page the detail was opened from). Long ticket titles truncate with an ellipsis (`max-width: 420px`, `200px` at ≤720px); the full title stays in the `title` attribute. Refresh behavior is unchanged (per-view reload, plus reloading the open detail); it only moved into the bar's action slot.

### What went away

- The content `<header>` (H1 "Relay" + tagline + Refresh) on all views, and the Gantt special case that hid the H1 there — the exception disappears with the header.
- The per-panel H2s that duplicated the sidebar label: Dashboard, All tickets, Gantt, New ticket, Documents, Projects, Users, API keys, System overview, Workflows, Onboarding package, and the ticket-title H2 on the detail page.
- The `← Back to tickets` links on the detail page — the `Tickets` segment in the title bar navigates back.

### What stayed

- The sidebar, unchanged: brand "Relay", nav groups, project filter, user card. The setup/login screens keep their own H1 (they have no sidebar, so it is the only "Relay" there).
- Section headings inside a page (Latest handoff, Transition, Create user, File a document, Tickets by status, and the rest) — demoted one level, H2 → H3 with the `section` class (`h3.section`, 13px), so the title bar stays the single H1-equivalent. The Workflows panel's existing H3 section headings take the same class.
- Routing / view state (`mainView`, `viewHash`) — the title bar reads the same state, it adds no routes.

### No migration

No schema change: this is a frontend-only change. No migration was added for this ticket.

### Frontend

- `src/TitleBar.tsx` (new): the `TitleBar` component (`segments`, `title`, `badge`, `actions`, `onRefresh`). `actions` is the page-specific slot in the action row (ch. 22 adds the Dashboard "+ New ticket" button there; Refresh always stays beside it).
- `src/App.tsx`: the `<header>` block is replaced by `<TitleBar>`; the per-view Refresh logic moves into `handleRefresh` unchanged; `titleBarSegments()` computes the path; the detail status badge moves from the detail card into the bar.
- `src/TicketDetail.tsx`: the Back links, the title H2 and the Status row in the detail grid are gone (the badge lives in the title bar now); the `onBack` prop is removed.
- `src/index.css`: the `header` rules are replaced by `.titlebar` / `.crumbs` / `.here` / `.sep` / `.actions`; `h3.section` styles the demoted section headings; the now-dead `.card h2` rule is removed.

### Tests

- `server/titleBar.test.js` (6 items, new file): TitleBar renders a breadcrumb nav with a Refresh action; App renders the TitleBar with the ticket title and status badge; the old content header is gone; no panel H2 remains anywhere in `src`; the Back to tickets links are gone; the title bar path map covers every view.
- Frontend browser verification was not possible (no headless browser on the VM); only `tsc` + `vite build` were run. The Tester verifies every view in the browser after deploy (detail, Gantt, Admin sub-pages, mobile width).

## 22. Dashboard Redesign: Attention First, Cards Second

Implements the UI&UX prototype "Dashboard redesign — recommendations" (Document, Prototype category; interactive reference `dashboard-redesign-prototype.html` in the same category; design ticket `f374b464` already delivered). This is the first of 9 redesign tickets (Dashboard, Tickets list, Ticket detail, Gantt, Projects, Documents, New ticket, Admin - Overview, Admin - Users), and the pattern it establishes is the template the other eight follow unless a page's own audit says otherwise.

### The pattern

- **Attention first:** the page answers "what needs attention?" before listing anything — a system-wide summary strip, computed from the same per-project counts the page already receives.
- **Cards with visible actions:** rows become cards with a progress signal, labeled counts, and a visible action; the whole card stays clickable with the same navigation.
- **Search + sort:** a small toolbar covers the list once it grows.
- **Title bar untouched:** the bar keeps its single title + Refresh (ch. 21); page-specific quick actions go in its action slot, they do not redo the bar.

### The Dashboard

The summary strip is four stat cards — Waiting (highlighted amber when above zero), In progress, Done, Total tickets — computed by summing every per-project bucket including Uncategorized. Below it, a toolbar with a search box (project-name substring, case-insensitive) and a sort select (Most waiting / Most in progress / Most done / A–Z; default Most waiting first). An empty search shows "No projects match" with a Clear search action.

Each project is a card: name + Internal/External type badge (the `badge` vocabulary from Projects, plain for Internal, `delivered` for External), muted description, a thin done-progress bar (done / total), three labeled counts (in progress / waiting / done, waiting amber when above zero), and a footer with "% done · N tickets" plus a visible "Open →" action. Clicking a card opens that project's Gantt view exactly as before (`onSelectProject` unchanged).

Uncategorized keeps the same card shape but is visually a bucket, not a project: dashed border, muted background, and a "no project" badge. The "+ New ticket" button lives in the title bar's action slot (App passes it through; Refresh stays beside it).

Unchanged on purpose: the title bar (single "Dashboard" title + Refresh, no duplicate titles anywhere), the sidebar, routing, `onSelectProject`, and the data shapes (`Project`, `ProjectTicketCounts`). Loading ("Loading projects…") and empty ("No projects yet…") states still work. At ≤720px the stat cards go 2-up and the project cards go single column.

### No migration

No schema change: this is a frontend-only change. No migration was added for this ticket.

### Frontend

- `src/helpers.ts`: the pure Dashboard helpers — `sumProjectCounts` (system totals), `buildDashboardEntries` (one card entry per project plus the Uncategorized entry when `counts['none']` exists), `filterDashboardEntries` (name substring), `sortDashboardEntries` (waiting / active / done / A–Z). `DashboardSort` and `DashboardCardEntry` are exported for the component. As with the Gantt helpers, the server tests require this module directly and exercise the exact code the component runs.
- `src/Dashboard.tsx`: rewritten around the helpers — summary strip, toolbar, card grid, empty-search state. No page title is added (the title bar owns it) and the old `.dashboard-list` rows are gone.
- `src/TitleBar.tsx`: new optional `actions` prop, rendered in the action row between the badge and Refresh.
- `src/App.tsx`: passes the "+ New ticket" button as `actions` when (and only when) the current view is the Dashboard; it opens the New ticket page (`setMainView('new')`).
- `src/index.css`: the old `.dashboard-list` / `.dashboard-row` rules are replaced by `.dashboard-stats` / `.dashboard-stat` (`.hot` amber), `.dashboard-toolbar`, `.dashboard-grid`, `.dashboard-card` (`.uncategorized` dashed + muted), the progress bar, the labeled counts and the footer; `.titlebar .actions button.primary` drops the form `margin-top` so the button aligns with Refresh; a ≤720px block collapses the strip to 2-up and the grid to one column.

### Tests

- `server/dashboard.test.js` (17 items, new file): summary totals sum every project plus Uncategorized (and are zero with no counts); entries carry one card per project in order, add the Uncategorized card only when uncategorized tickets exist, and start a project with no counts at zero; search filters by name substring case-insensitively and an empty query keeps all; the default sort is most waiting first and sorting covers in progress, done and A–Z without mutating the input; the component renders the summary strip before the cards, cards carry a progress bar, labeled counts and Open, Uncategorized is a dashed card with a no-project badge, search/sort/clear-search are present, no page title is added and the old rows are gone, the title bar carries "+ New ticket" on the Dashboard only, and the layout holds at ≤720px.
- Frontend browser verification was not possible (no headless browser on the VM); only `tsc` + `vite build` were run. The Tester verifies the Dashboard in the browser after deploy (summary strip, cards, search/sort, "+ New ticket", mobile width).

## 23. Ticket Detail Redesign: Two Columns, Description First, the Move as Buttons

Implements the UI&UX prototype "Ticket detail redesign — recommendations" (Document, Prototype category; interactive reference `ticket-detail-redesign-prototype.html` in the same category; design ticket `ddf206f8` already delivered). This is the third of 9 redesign tickets (Dashboard and Tickets list delivered first); the pattern holds — attention first (journey line + handoff callout), the action visible without hunting (target buttons), facts out of the reading flow (right rail).

### The page

A one-line journey summary sits under the title bar — the current status plus every legal target with its role, computed from the same `targets` list the form already receives ("In test · you can move it to Deploy (Tester) or Require clarification (PM)."). Below it, two columns on desktop (single column on mobile, rail stacked below): the main column reads top-down — description lead, latest handoff as a callout, the move, history — and the right rail holds "About this ticket" plus the PM project form.

The description moves out of the metadata grid into a lead paragraph at the top of the main column; the grid shrinks to the facts rail (Workflow, Source, Project, Created by, Assignee, Developer, Created, plus Updated and the ticket id). The latest handoff is a bordered callout (blue left edge) with the handoff text and a one-line "Handed off … by … (role)"; the history keeps the full record, the callout is the current instruction.

The legal targets render as visible buttons (label + role), so the options are seen without opening a dropdown. Clicking one sets the same `targetStatus` state and submit path as the old select; only then do the fields appear — Reason and Handoff with required/optional marking per the target, Evidence always visible but clearly optional — and the submit button names the move ("Apply: Deploy"). An empty required field is blocked on the client with the same message the server would return (server validation stays the authority).

People resolve to display names via the public user directory (below); the short id is the fallback, as before. History is 4 columns (When / Who / From → To / Result); clicking a row expands its Reason and Handoff inline.

Unchanged on purpose: the title bar (path + ticket title + status badge + Refresh, no duplicate titles anywhere), the sidebar, routing, the transition submit behavior, server validation, the "no legal transition" state, and the loading state. At ≤720px the rail stacks below the main column.

### Names need a directory every viewer can read

The detail page resolves ids for every viewer, not just admins, but the only users endpoint was admin-only (`GET /api/admin/users`). So this ticket adds `GET /api/users` — any authenticated account may read it — returning only `{id, username, display_name}` per account (`auth.listPublicDirectory`, tested to return exactly those three fields: no roles, no project assignment, no key status, no password hash). The frontend loads it once per session when the first ticket is opened (`App` holds it, `TicketDetail` receives it as `users`); a failure never blocks the ticket — the short id is the fallback.

### No migration

No schema change: this is a frontend change plus one read-only endpoint. No migration was added for this ticket.

### Frontend

- `src/helpers.ts`: the pure Ticket detail helpers — `buildJourneyLine` (status + targets, Oxford comma for three or more, status alone with no targets), `resolveUserName` (display name, username, short id, '—' for null), `missingTransitionField` (reason before handoff, mirroring the server order), `missingFieldMessage` (the server wording with status labels). As with the Dashboard helpers, the server tests require this module directly and exercise the exact code the component runs.
- `src/TicketDetail.tsx`: rewritten around the helpers — journey line, two-column layout, description lead, handoff callout, target buttons with conditional fields, 4-column expandable history, right rail. No page title is added (the title bar owns it) and the old `.detail-grid` description row, the "Move to" select and the 7-column history table are gone.
- `src/App.tsx`: loads the public directory once per session when the first ticket is opened and passes it to TicketDetail as `users`.
- `src/api.ts`: `PublicUser` type and `api.listUsers()` for `GET /api/users`.
- `server/auth.js`: `listPublicDirectory` (exported); `server/index.js`: the `GET /api/users` route.
- `src/index.css`: `.detail-layout` / `.detail-columns` (1fr + 250px rail), `.lead`, `.callout` (blue left edge), `.target-btns` (`.on` selected), `.req` (amber required mark), `.hist-row` / `.hist-detail`, and a ≤720px block that stacks the rail below the main column.

### Tests

- `server/ticketDetail.test.js` (16 items, new file): journey line with zero/one/two/three targets; name resolution (display name, username, short id, null); missing-field order (reason first) and messages; the public directory returns exactly id/username/display_name; the component renders the journey line, two columns, description lead, handoff callout, target buttons with roles, conditional fields, "Apply: <move>", 4-column expandable history, rail with names plus the PM project form; App loads the directory once and passes it down; api exposes listUsers and the server serves GET /api/users; CSS carries the layout, callout, buttons, history rows and the mobile stack.
- Frontend browser verification was not possible (no headless browser on the VM); only `tsc` + `vite build` were run. The Tester verifies the Ticket detail in the browser after deploy (journey line, two columns, callout, target buttons with conditional fields, history expansion, names, mobile width).

## 24. Projects Redesign: The List Is the Page, Creation Behind an Action

Implements the UI&UX prototype "Projects redesign — recommendations" (Document, Prototype category; interactive reference `projects-redesign-prototype.html` in the same category; design ticket `80b796f8` already delivered). This is the fifth of 9 redesign tickets (Dashboard, Tickets list, Ticket detail, Gantt delivered first); the pattern holds — the list is the page, attention first (waiting/stalled signals), creation behind a visible action, and the one-time keys treated as the highest-stakes content on the page.

### The page

The 6-column table is gone. Each project is a card — name + Internal/External badge, one-line description + workflow, labelled ticket/agent counts — with an amber waiting/stalled signal when either is above zero. Clicking a card filters the ticket list to that project and switches to Tickets, exactly as the old row click did. A search box above the grid filters by name substring with an "N of M projects" count; an empty search shows "No projects match" with a Clear search action.

The create form is hidden until the title bar's "+ New project" action opens it as a panel on the same page (not a modal — the page stays put, and the list stays visible behind the form). Cancel closes it without creating anything. The type is picked as one of two compact cards (Internal / External) with a one-line description each — the paragraph radio labels are gone — and picking External reveals the role-agent preview as username chips (`<slug>-<role> · <Role>`, same `slugify` + `flowRoles` logic, rendering only). Name, Description, the Workflow select and the submit behavior are unchanged; the "new tickets follow the chosen workflow" note is shortened to one line under the select.

After creating an external project the form is replaced by a distinct success panel (green border): "External project created — role agent API keys, shown only once", one key per row with a Copy button, the chat room, and the onboarding note. The keys are the only thing on screen until the PM closes the panel with "Done — back to projects"; the "+ New project" button is hidden while the panel is up, so starting another creation cannot dismiss keys that have not been copied yet. An internal creation just closes the form and leaves the notice.

Unchanged on purpose: the title bar (path + page title + Refresh, plus the "+ New project" action; no duplicate titles anywhere), the sidebar, routing, PM/admin-only access, the workflow choice rules (Global workflows only at creation), the one-time key semantics, and the onboarding documents (Admin → Onboarding). At ≤720px the cards go single column and the type cards stack.

### Waiting/stalled: computed client-side, no new endpoint

The waiting/stalled signals need a per-project rollup the table did not carry (`ticket_count` is a total). The rollup is computed client-side from the unfiltered ticket load (`GET /api/tickets`, the same load the Dashboard uses): waiting is the pending bucket (requirement, pending_*, needs_* — tickets waiting on someone), stalled is the Gantt stall rule (`isStalledTicket`, 6 hours in a working state). App loads the tickets when the Projects view is entered (`loadProjectTickets`, same pattern as `loadDashboard`/`loadGantt`) and passes the rollup as `attention`; a failed load leaves the signals at zero rather than blocking the page. No new endpoint was added.

### No migration

No schema change: this is a frontend change only. No migration was added for this ticket.

### Frontend

- `src/helpers.ts`: the pure Projects helpers — `countProjectAttention` (waiting = pending bucket, stalled = `isStalledTicket`, keyed by project id, uncategorized skipped), `filterProjectsByName` (case-insensitive substring), `slugifyProjectName` (the server's `<project-slug>` rule), `previewAgentUsernames` (`<slug>-<role>` in flow order). As with the Dashboard helpers, the server tests require this module directly and exercise the exact code the component runs.
- `src/ProjectsPanel.tsx`: rewritten around the helpers — card grid with labelled counts and waiting/stalled signals, search with the "N of M projects" count, create form behind `creating` (type cards, username chips), keys success panel (returned before the form/list render, so it is the only thing on screen). No page title is added (the title bar owns it) and the 6-column table, the paragraph radio labels, the preview table and the old keys banner are gone.
- `src/App.tsx`: `creatingProject` state (owned here because the button lives in the title bar), `projectTickets` + `loadProjectTickets` on entering the Projects view, `projectAttention` passed to the panel, "+ New project" in the TitleBar `actions` slot (hidden while the keys panel is up), Refresh reloads the project tickets and the project list, and `handleCreateProject` closes the form on success (the keys panel is driven by `createdAgents` alone).
- `src/index.css`: `.projects-toolbar`, `.projects-grid`, `.project-card` (`.selected`), `.project-desc`, `.project-counts` (`.wait` amber), `.projects-typecards` / `.typecard` (`.on` selected), `.chiprow` / `.chip`, `.projects-success` (green border), `.projects-keyrow`, and a ≤720px block that stacks the cards and the type cards.

### Tests

- `server/projectsRedesign.test.js` (22 items, was 19): attention rollup (waiting bucket, stalled rule, 6-hour boundary, uncategorized skipped, custom-workflow definition, empty list); name search (case-insensitive, empty query); slugify (server rule, empty → 'project'); preview usernames (slug-role in flow order); the panel renders cards not a table, hides the form until creating, the keys panel wins over the form, search with count, type cards, username chips, no duplicate page titles; App loads project tickets, passes the attention rollup and the creating flag, and wires the title-bar action; CSS carries the grid, cards, type cards, chips, success panel and the mobile rules; the onboarding mode (ticket 20559c3f: the PATCH route also accepts `onboarding_mode` and delegates to the mode service, the client carries `updateProjectOnboardingMode` and the `Project` interface carries the mode, the panel shows the mode with an admin-only control and confirmation, App wires the handler, and the pre-provision route exists and delegates to the service).
- Frontend browser verification was not possible (no headless browser on the VM); only `tsc` + `vite build` were run. The Tester verifies the Projects page in the browser after deploy (cards with signals, search, "+ New project" panel, type cards, username chips, keys success panel with Copy, mobile width).
## 25. Gantt Redesign: Segmented Bars, One Toolbar, a Summary Line

The Gantt page already carried the 78462e97 improvements (search, status chips with counts, group-by project/status, collapsible groups, zoom 1×–8×, Today line, stalled highlighting, density) — this redesign builds on them, it does not redo them. It fixes what was still wrong: the controls sprawled over four rows, the project header sat inside the card on every visit, a bar ran from `created_at` to `updated_at` in one colour so a long bar read as "duration of work" when it really meant "old ticket", the journey text under every row doubled the row height, the axis had 5 fixed fraction ticks (percentages of the zoom window, not dates), and nothing answered "what needs attention?".

Bars become the journey (the headline change): each bar is segmented by status, coloured per status, from the ticket's transition history. The bar's length still means age, but its colours now show where the time went — a bar that is mostly one colour is a ticket stuck in one state. The journey text line under each row is gone (the same information is now in the bar; the hover tooltip keeps the detail, with the date each status was entered). The toolbar is two rows: search + status chips on the first, view controls (Group by, zoom, Today line, Stalled only, Density) plus the "Showing N of M" count inline on the second. The project header is a one-line chip in the toolbar (`Relay · 9 tickets ✕`, ✕ to show all projects); the description lives on the Projects page. A summary line above the chart shows the stalled count (the existing `isStalledTicket` rule, 6h+ in a working state — retuned from 36h by ticket 8f481f82) and the oldest stalled ticket with its status and age in that status. The axis adapts to the window span — hour ticks every 6h in a window of 2 days or less, day ticks up to 2 weeks, week ticks beyond that, thinned to at most eight — and the window defaults to the last 48h with a selector (Last 48h / Last 2 weeks / All history) and a Jump to today button in the toolbar; zoom 1×–8× is anchored to now, so the window always ends at the current time. The Today line still renders only while today falls inside the visible window.

Segment data comes from the transition history the page already loads: `App.loadGantt` fetches each ticket's full history (`api.getTicket`) and now keeps the raw transitions (`histories`) instead of collapsing them to status codes, so no new endpoint and no extra requests. `segmentsFromTransitions` builds one slice per status stay (first slice from `created_at`, last slice to `updated_at` for a terminal ticket or now while it is open; consecutive repeats collapse). A history that does not end at the ticket's current status, or a ticket whose history fetch failed, falls back to one slice in the current status colour — the documented fallback — and a missing history additionally gets a visible end dot at the last update. A zero-length final slice (a terminal ticket entered its terminal state at `updated_at`) carries no time and is dropped, so the bar ends with the status the time was actually spent in.

Unchanged on purpose: the title bar ("Tickets / Gantt" + Refresh, no duplicate titles anywhere), the sidebar, routing, search/chips/group-by/collapse/zoom/today/stalled/density behaviour, click-a-bar-opens-detail, and the loading and empty states. At ≤720px the axis shows every other day tick (the old rule hid the 2nd and 4th of 5 fixed ticks, which no longer exist).

### No migration

No schema change: this is a frontend-only change. No migration was added for this ticket.

### Frontend

- `src/helpers.ts`: the pure Gantt redesign helpers — `segmentsFromTransitions` (status slices with the fallback above), `timeTicks` (adaptive ticks by window span: hour every 6h up to 2 days, day up to 2 weeks, week beyond, thinned to at most eight, DST-safe via `setHours`/`setDate` — it replaced the day-only `dayTicks` in ticket 8f481f82), `formatDayLabel` ("Nov 8" style), `formatHourLabel` ("06:00", the midnight tick also carries the date), `ganttRange` (window modes Last 48h — the default — Last 2 weeks, All history), `zoomWindow` (zoom levels 1×/2×/4×/8× anchored to now, so the window always ends at the current time), `ganttSummary` (stalled count + oldest stalled ticket from the visible set), `formatStalledAge` (days, then hours). `GanttSegment` and `GanttSummary` are exported for the component. As with the earlier Gantt helpers, the server tests require this module directly and exercise the exact code the component runs. `formatAxisTime` and `journeyFromTransitions` are removed: the axis no longer shows times and the journey is derived from the segments now.
- `src/App.tsx`: `loadGantt` keeps each ticket's raw transition history as `histories` (`Record<string, Transition[]>`) instead of the status-code `journeys`; the prop to `TicketGantt` is renamed the same way. No new fetch, no new dependency.
- `src/TicketGantt.tsx`: the toolbar is two `.gantt-row` divs (search + chips; options + inline showing count), the project header is a `.gantt-project-chip` in the toolbar, a `.gantt-summary` line sits above the chart, the axis renders `timeTicks` with `formatHourLabel`/`formatDayLabel` by tick unit, the window selector (Last 48h / Last 2 weeks / All history, default Last 48h) and a Jump to today button (48h window at 2×, the last 24h at hour scale) sit in the toolbar next to the zoom chips, each bar is a flex row of `.gantt-segment` slices (each slice a share of the bar's visible span, clipped to the window; a bar that only touches the window keeps one full-width slice in the current status colour), the `.gantt-journey` line is gone, the tooltip lists the journey with entry dates, and a `.gantt-end-dot` marks the last update when a ticket has no history. `TicketProjectHeader` stays as the Tickets list page's header — the Gantt no longer uses it.
- `src/index.css`: `.gantt-controls` is a column of `.gantt-row`s; new `.gantt-project-chip` / `.gantt-summary` / `.gantt-segment` / `.gantt-end-dot` rules; `.gantt-bar` is a flex row with `overflow: hidden` so slices clip to its rounded corners; `.gantt-track` is `position: relative` for the end dot; `.gantt-showing` loses its full-width line and sits at the end of the second row (`margin-left: auto`); the `.gantt-journey` rules are gone; the ≤720px axis rule hides every other tick (`nth-child(even)`).

### Tests

- `server/gantt.test.js` (8 new items, 35 total): segments split a terminal ticket by status ending at `updated_at` (the zero-length terminal slice is dropped), an open ticket's last slice runs to now, no history or a history not ending at the current status falls back to one slice, a revisited status opens a new slice while a no-op transition opens none, the stalled flag fires at 6h idle (5h59m is not stalled, 6h01m is) and never in waiting or terminal states, zoom 2×/4×/8× anchors the window end at now, hour ticks for a 48h window run every 6h (at most eight), day ticks for a 2-week window fall on local-midnight boundaries and thin to at most eight, week ticks for a 28-day window step 7 days, a sub-day window gets a single tick at its start, day labels read "Nov 8" style and hour labels "06:00" with the date on midnight ticks, the default range is the last 48h (14d and all-history modes keep their spans), Jump to today is the 48h window at 2× (the last 24h at hour scale), a median 2h ticket is ~4% of the track at 1× in the 48h window, the summary counts stalled tickets and names the oldest by `updated_at` (and is empty when nothing is stalled), stalled ages read in days then hours, the component renders the two-row toolbar, summary, segments, project chip and end dot with the journey line gone (and `App` passes `histories`, not `journeys`), and the styles cover the new elements with the journey rules gone.
- Frontend browser verification was not possible (no headless browser on the VM); only `tsc` + `vite build` were run. The Tester verifies the Gantt in the browser after deploy (two-row toolbar, summary line, project chip, segmented bars, adaptive axis, search/chips/group-by/collapse/zoom/today/stalled/density, click-to-detail, mobile width).
## 26. Prototype Implementation: Stored Link, Badge, Duplicate Block

**Ticket:** b14207c5 — "Document Prototype: mark implemented prototypes and prevent duplicate implementation".

### The problem

Implementing a prototype (the Implement button on a Prototype document) only embedded the document id in the ticket's description text. Nothing on the document said it had been implemented, so the button could be clicked again and open a second implementation ticket for work already done or in progress. The description text is a human-readable reference; it was never a link the system could act on.

### The link: stored on the document

`documents.implementation_ticket_id UUID REFERENCES tickets(id) ON DELETE SET NULL` (migration 022), set by the server inside `createTicket`'s transaction when the ticket is created with a `document_id` — the ticket and the link commit (or roll back) together, and the ticket still carries the description text as before.

The direction was chosen deliberately. The badge is a property of the document (it is read wherever the document is listed), and the duplicate check is a single-row check on the document (`implementation_ticket_id` is set and the linked ticket is live). Storing `document_id` on the ticket would have made both reads join the tickets table in the other direction. The link is never derived from the title — titles can collide or be renamed, and the description text stays a reference only.

### The badge: derived at read time

The server derives the badge from the linked ticket's status, on every read, and the frontend only renders what the server sends — the status is never stored on the document, so the badge follows the ticket as it moves:

- linked ticket `delivered` → `implementation_status: 'implemented'` → green **Implemented** badge.
- linked ticket in any other live status → `'in_progress'` → amber **Implementation in progress** badge.
- no link, or the linked ticket is `cancelled` → `null` → no badge.

A cancelled link is dead on purpose: a cancelled implementation attempt must not block a fresh one, so the badge disappears and Implement is allowed again (the new Implement overwrites the dead link). `server/documents.js` carries `implementationStatusFor` (exported for tests) and `attachImplementationStatus`, which resolves all linked tickets in the list with one `SELECT id, status FROM tickets WHERE id = ANY($1)` and applies it in `listDocuments` (all filter variants) and `getDocument`. The linked ticket lives in the document's own project (Implement inherits it), so the badge never leaks across the project scope the list already enforces.

The badge shows in both places a prototype is seen: next to the title in the document list row and at the top of the expanded detail view (with a "View implementation ticket" link). It is a button — clicking it opens the implementation ticket via `onOpenTicket`.

### Preventing duplicates: disabled button plus a server 409

The frontend disables Implement whenever `implementation_status` is set, with a title that says why ("Already implemented — open the implementation ticket from the badge" / "Implementation already in progress — open it from the badge"). The button alone is not the enforcement: `createTicket` with a `document_id` checks the document server-side before inserting anything, and refuses a second live implementation with **409 `duplicate_implementation`** (the message names the existing ticket id), so no caller — UI or API key — can open a duplicate. The same validation refuses an unknown document (400 `unknown_document`), a document that is not a Prototype (400 `not_a_prototype`), and a ticket in a different project than the document (400 `document_project_mismatch`).

### Backfill: option (a), link the old Implement tickets

Several prototypes were already implemented through the old flow (the Dashboard / Ticket detail / Projects / Gantt redesign implementations among them) and have no stored link; leaving them unlinked would have failed the acceptance criteria for exactly the prototypes the ticket is about. So migration 022 backfills them. The old Implement tickets embed the document id in their description ("Source document: ... (category: Prototype, document ID: <uuid>)"), so the link is recoverable deterministically. Two details make the backfill safe:

- **The title filter is essential.** Re-plan tickets embed the same "document ID:" line, so the backfill only considers tickets titled `Implement Prototype: %`.
- **One ticket wins per document.** A delivered one first, then an in-progress one, then a cancelled one (a cancelled link only wins when nothing else exists — a dead link is better than no link at all, and a fresh Implement overwrites it anyway); earliest within each class. Only documents with no link yet are touched, so re-running the migration is a no-op.

### The link landed on the plan, not the prototype (ticket f3642631)

Migration 022 backfilled the link from the document named in each implementation ticket's description — and most `Implement Prototype:` tickets were created from the PLAN (recommendations) document, not the interactive prototype, so the link landed on the plan. Plans are Prototype-category documents with `parent_document_id` pointing at their prototype (migration 023), and the Documents list only returns `parent_document_id IS NULL` rows, so the link, the badge and the duplicate block all sat on a row the list never shows, while the prototype itself showed no badge and Implement stayed enabled. That is how a duplicate implementation ticket was opened for the Gantt presentation improvement (ticket a35b7f18, which was itself already implemented by 78462e97).

Live inventory before the fix (2026-11-16, read from the database, not the list API — the API hides plans): 15 documents carry a link. 3 are correct, on the prototype — Gantt presentation improvement (a35b7f18), Users split (0f26169c), Admin - API keys (76dd7642). 10 links sit on a plan and move up to the parent prototype — Sidebar & title (337e6a55), Dashboard (4c7601fb), Tickets list (7da410a5), Ticket detail (978e4721), Gantt redesign (2b62f706), Projects (a4fdfbd1), Documents (b2d67623), Admin - Workflows (b56b1145), Workflow editor mobile (1ddcd4ed), Document Prototype presentation (6df4ba74). 2 are conflicts — the prototype and its plan link to different live tickets: Gantt presentation (prototype → a35b7f18, plan → 78462e97) and Users split (prototype → 0f26169c, plan → 6099d68a), both pairs delivered. All 15 linked tickets are delivered; no cancelled-link case exists in live data. Every `Implement Prototype:` ticket (15) has a linked document, so no implementation is unlinked entirely.

Migration 024 moves each plan link up to its parent prototype, in three steps: (1) a parent with no link yet takes the plan's ticket — when two plans of one prototype both carry a link, the best ticket wins (delivered, then in progress, then cancelled — the 022 ranking), earliest within each class, so the move is deterministic; (2) a parent linked to a cancelled ticket takes the plan's live ticket instead; (3) the plan's link is cleared. When the parent already links to a different live ticket, the parent's link is kept and only the plan's is cleared — two live implementation tickets claiming one prototype is a PM decision, not something the migration silently picks, so the pairs above are reported in the ticket instead. Ticket descriptions are not rewritten. A plan with no parent keeps its link (there is no prototype to move it to), and a plan whose parent row is missing keeps its link too, instead of losing the only record of which ticket implemented what. Re-running is a no-op: after the move no plan link is left to move. The migration was verified against a scratch database on the VM with seeded plan / prototype / ticket rows covering the plain move, the already-linked case, the cancelled-link replacement, the conflict keep, and the unpaired-plan keep — and a second run changed nothing.

Going forward, `createTicket` resolves a plan `document_id` to its parent prototype before the duplicate check and before the link write (ticket f3642631): the Prototype-category check, the same-project check, the 409 `duplicate_implementation` check and the cancelled-link replacement all apply to the resolved parent, so the link, the badge and the duplicate block all land on the prototype. The ticket description keeps naming the document the PM acted on; only the stored link resolves upward. A plan whose parent row is missing is refused with 400 `unknown_document`. The Documents panel needed no change — verified, not modified: it only offers Implement on top-level rows (attached plans never reach the list, unpaired plans offer no actions) and disables it whenever `implementation_status` is set.

### Frontend

- `src/api.ts`: `DocumentItem` gains `implementation_ticket_id` and `implementation_status` (`'implemented' | 'in_progress' | null`); `createTicket` payload gains `document_id?`.
- `src/documentTickets.ts`: `buildImplementTicketPayload` includes `document_id: doc.id` (the title, description, source and project are unchanged).
- `src/DocumentsPanel.tsx`: `ImplementationBadge` (button styled as a badge, opens the linked ticket), rendered next to the title in the list row and at the top of the expanded view; Implement is disabled when `implementation_status` is set, with the reason in its title.
- `src/index.css`: `.badge.in-progress` (amber, same colors as the stalled signal) and `button.badge` (badge look, pointer cursor).
- `server/index.js`: `POST /api/tickets` passes `document_id` through to `createTicket`.

### Tests

- `server/documents.test.js` (+3): `implementationStatusFor` for every status class (delivered, cancelled, live, none); `listDocuments` attaches the badge for delivered / in-progress / cancelled / unlinked documents; `getDocument` attaches it for one document.
- `server/tickets.test.js` (+4): `document_id` sets the link on creation; a second Implement is 409 for both an in-progress and a delivered link (and the message names the existing ticket); a cancelled link is dead and a fresh Implement replaces it; unknown document / non-Prototype / project mismatch are 400 and create no ticket.
- `server/tickets.test.js` (+4, ticket f3642631): Implement via a plan `document_id` links the parent prototype, not the plan; a second Implement via the plan or the prototype is 409; a cancelled link on the parent may be replaced via a plan id; a plan whose parent row is missing is 400 and creates no ticket.
- `server/documentTickets.test.js` (+1): the Implement payload carries `document_id`.
- `server/migrations.test.js` (+1): static checks for 022 (column + FK + index, title filter, document-id parse, only-unlinked update, delivered-first ranking).
- `server/migrations.test.js` (+1, ticket f3642631): static checks for 024 (parent resolution, move onto an unlinked parent, delivered-first ranking, cancelled-link replacement by a live ticket only, plan-link clear guarded on the parent existing, only-linked-plans touch).
- The migration chain 001→022 was run twice against a scratch database on the VM (see the ticket report): the second run is clean and the backfill links the old Implement tickets, including a delivered one, an in-progress one, a cancelled one, and a Re-plan ticket embedding the same document id (which the title filter correctly ignores). Migration 024 was verified the same way (ticket f3642631): the chain 001→024 applies cleanly on a fresh database, then seeded plan / prototype / ticket rows were run through 024 — plain move, already-linked, cancelled-link replacement, conflict keep, unpaired-plan keep — and a second run of 024 changed nothing.

### Not verified

Frontend browser verification was not possible (no headless browser on the VM); only `tsc` + `vite build` were run. The Tester verifies in the browser after deploy: an implemented prototype shows the Implemented badge in the list and in the expanded view, an in-progress one shows the amber badge and a disabled Implement with the reason, and clicking a badge opens the implementation ticket.

## 27. Tickets List Redesign: Counts, Search, and the Next Step Everywhere

The Tickets list already had the right queues (the 10 tabs map 1:1 to workflow states, and each duty role's queue is a status) but it hid the work: tabs without counts, no search, the "Next step for you" column only on the Claimable tab, assignee as a truncated id, no stalled signal, and the project header costing vertical space on every visit — while the mobile card view dropped the Assignee column entirely, so the two views disagreed about what a ticket shows. This redesign fixes the presentation, not the tab set.

Every tab now shows its count (`All 12 · Claimable 6 · … · Done 4`), and the Claimable tab is highlighted amber while it has work — the tab row alone answers "where is the work?" without clicking through tabs. The Next-step column renders on every tab: the server attaches `next_transition` to every row the list endpoint returns (see below), so a ticket in any state shows the transition its viewer can take next, or — when none. The Assignee column shows a display name from the public user directory (short id until the directory arrives, or when the id is unresolvable). The title carries its short id underneath, muted — the id is what people quote in chat. The Updated cell carries a stalled amber dot with a tooltip when a ticket has not changed for 6h+ in a working state (the same rule as the Gantt marker). One toolbar above the tabs holds a title search (client-side substring), a density toggle (Comfortable, the default row height, / Compact), and the project header collapsed to a one-line chip (`Relay · 36 tickets ✕`, ✕ to show all projects; the description lives on the Projects page) — the same collapse the Gantt uses. The Uncategorized note stays as a one-line muted note in the same spot. The sidebar project filter stays wired to the same state. Mobile cards gain the same fields (id, assignee name, next step, stalled dot) so the two views match; the table/card switch stays CSS-driven, no new component.

The list loads differently now. It used to load one tab at a time from the server (per-tab status filter, Claimable from /api/queue), so per-tab counts could not be computed from what was loaded. It now loads the whole project once when the view is entered — all tickets plus the role-filtered queue, in parallel — and derives tabs and counts client-side (`ticketsForTab`, `countTicketsByTab`); tab switches need no round trip. Counts come from the searched set, so a tab's count is exactly the rows it shows. The title-bar Refresh action and the reloads after a transition or a new ticket still reload both lists.

Next step for the list: the list endpoint used to return bare ticket rows — `next_transition` only existed on queue rows. `attachNextTransitions` computes it for every row from the ticket's own workflow definition: the outgoing transitions from the current state, preferred pickup, then forward, then clarify, then return, then backward, in definition order; cancel never counts (it is implicit, not a step). The effective role is the workflow's role map for the state (ch. 14 override), falling back to the transition row's own role — the same authority `listClaimable` consults. A row with no transition the caller can take (a terminal ticket, or another role's state) gets null and renders as —. The queue and the list agree on claimable rows by construction (the same candidate and the same role rule), and a test asserts the agreement. The stalled rule deliberately reuses `updated_at` (the Gantt's documented approximation): the recommendations note suggested the last-transition time if `updated_at` proves insufficient, and it has not — the list loads the same ticket data as the Gantt, which accepted it — so no per-ticket history fetch was added.

Unchanged on purpose: the title bar ("Tickets / All tickets" + Refresh, no duplicate titles anywhere), the sidebar, routing, the 10-tab set, click-a-row-opens-detail, status badges, relative times. The old `TicketProjectHeader` component is gone (the Gantt stopped using it in ch. 25; the list's chip replaced its last use). English-only.

### No migration

No schema change: the list endpoint attaches a derived field to rows it already returns. No migration was added for this ticket.

### Frontend

- `src/helpers.ts`: the pure list helpers — `ticketsForTab` (Claimable from the queue rows, every other tab by its QUEUE_TABS status; Done matches delivered or cancelled), `filterTicketsByTitle` (substring, case-insensitive), `countTicketsByTab` (per-tab counts from the searched set, Claimable from the queue). As with the earlier view helpers, the server tests require this module directly and exercise the exact code the component runs.
- `src/App.tsx`: `loadTickets` loads all tickets for the project filter plus the queue in parallel and keeps them in `tickets` / `queueTickets`; it also triggers the one-time public-directory load the list needs for assignee names (the same lazy load the detail page uses). Entering the Tickets list view loads it; tab switches and the Refresh action reuse the same loader. `TicketList` receives `queueTickets` and `users` as new props.
- `src/TicketList.tsx`: the toolbar (search input, density toggle, project chip, Uncategorized note), tabs with `<span className="count">` and the amber `claimable` class, the Next-step column on every tab, assignee display names with short-id fallback, short ids under titles, stalled dots on Updated, mobile cards with the same fields, and the compact density class on the card wrapper. `TicketProjectHeader` is removed.
- `src/index.css`: `.tickets-toolbar` / `.tickets-search` / `.tickets-density` / `.tickets-project-chip`, `.tabs button.claimable:not(.active)` (amber), `.ticket-id`, `.stalled-dot`, `.card.ticket-compact` (tighter table and card padding), `.ticket-card-assignee`.

### Server

- `server/tickets.js`: `attachNextTransitions(db, rows, actorRoles)` (see the design above; one role-map lookup per project and one definition lookup per workflow, shared across the rows — the same caching `listClaimable` uses).
- `server/index.js`: `GET /api/tickets` returns `attachNextTransitions(db, rows, req.user.roles)`. The Gantt and Dashboard callers of the same endpoint ignore the extra field.

### Tests

- `server/tickets.test.js` (3 new items, 44 total): the caller sees their pickup and forward steps on the built-in flow (requirement for the leader, pending_dev pickup and in_dev forward for the engineer, pending_review pickup and in_review forward for the reviewer, in_test forward for the tester, pending_deploy pickup and deploying forward for the deployer; delivered is null for everyone; the input rows are not mutated); clarify is the fallback when no forward step exists for the caller (needs_clarification and needs_acceptance_clarification for the PM, null for the engineer); a custom workflow reroutes the step (pending_dev belongs to the tester) and the queue agrees with the list on every claimable row. The 44th item is the artifact round-trip test (ticket 390f717f, ch. 7): an artifact object attached on delivery is stored and read back with its data, not as "[object Object]".

### Review return (2026-11-14)

The Reviewer returned the first submission (commit 2311f63) on four items: (1) the README migration range still read 001-021 in three places while migration 022 exists — already fixed on develop by commit aea96c3 (Engineer1's README fix for ticket b14207c5), which landed after this submission; no change was needed here, only verification that no 001-021 remains. (2) The assignee showed the username, not the display name: `TicketList.tsx` `userName()` returned `found.username`; it now delegates to the shared `resolveUserName(users, id)` helper (display_name, then username, then short id), the same resolver the ticket detail uses. (3) The README Single-project view sentence was stale (it described a project name, description and ticket count on top of the list, from before TicketProjectHeader was removed); rewritten as the toolbar chip — project name and ticket count, no description — with a ✕ to clear. (4) This chapter's Tests line said `tickets.test.js` 39 total; the file now has 43 (the +4 document-link items from ticket b14207c5 landed after the submission); corrected to 43. Everything else was verified as submitted.
- `server/ticketsList.test.js` (8 items, new file): tab rows filter by status (Done matches delivered or cancelled), the Claimable tab shows the queue rows, an unknown tab falls back to the full list, title search is a case-insensitive substring (empty query keeps all), tab counts count the searched set with Claimable from the queue, the component renders the toolbar/counts/next-step-everywhere/stalled-dot with the old Claimable gating and `TicketProjectHeader` gone, App loads all tickets plus the queue and passes them to the list, and the styles cover the new elements.
- Frontend browser verification was not possible (no headless browser on the VM); only `tsc` + `vite build` were run. The Tester verifies the Tickets list in the browser after deploy (tab counts, amber Claimable, search, project chip + clear, assignee names, Next step on every tab, stalled dots with tooltips, density toggle, mobile cards matching the table, title bar unchanged, no duplicate titles).

## 28. Admin - Workflows Redesign: The Flow in the List, a Map for the Editor

**Ticket:** b56b1145 — "Implement Prototype: Admin - Workflows redesign — recommendations" (prototype ticket 9e84c5a8, recommendations document a68326d4).

The Admin Workflows page was two pages in one card: the list (a table of names, state counts, and a "Roles per state" summary string) and the editor (five sections) stacked in the same card, so opening the editor pushed the list away. The list never showed the flow — a workflow IS a flow — validation reported one problem at a time on submit only, and applying a template or generating a flow over entered states asked through a browser confirm dialog.

The list now shows the flow. Each workflow row carries a mini flow strip — the state labels as chips joined by →, terminal states green, "+N more" past five — the projects it is active for, and how many tickets use it. Next to the project filter, one line names every project's choice at once ("Relay: Default · WebTracker: AiAgent flow · AiAgent: No workflow chosen"), so checking a project's workflow never needs a filter switch. Edit is a small button, Delete is red, Clear workflow is an amber link with its consequence stated ("New tickets will need an explicit workflow."). Create workflow moved to the title bar as "+ New workflow", the same pattern as the other redesigned pages. The intro is one line: "A workflow is a state machine: states, transitions, and the role for each state. Each project chooses one."

The editor is a separate card below the list, with its own heading ("New workflow" / "Edit — Prototype flow"), so the list stays visible above it. A section navigation (Basics / Start from / States / Transitions / Roles) jumps to each section and marks problem sections with a red dot (green when clean; the dots appear after the first submit). A read-only flow preview sits at the top of the editor — the same chip strip, full length. Validation collects every problem, grouped by the section where it is fixed: a summary box at the top of the editor plus error text under each affected section. The name no longer gates the submit button alone; all rules are checked together. Applying a template or generating a flow over existing states shows an inline amber notice ("This will replace the N states you have entered. [Replace them] [Keep mine]") instead of a browser confirm. The States table's one-click-at-a-time ↑↓ buttons are replaced by a "Move to position" select. Delete keeps its browser confirm — it is destructive, and the server refuses it while any ticket uses the workflow.

Two wiring notes. The usage counts come from the ticket list the app already loads (App passes `tickets` through AdminPanel into the panel as a prop — no API change). The per-project active map is loaded by the panel in parallel (`getActiveWorkflow` per project, failures tolerated as null) alongside the workflow list, so the line and the "Active for" column never need a second round trip. The title-bar Create is a counter prop (`workflowsCreateRequest`, incremented by App's title-bar action, watched by the panel) because the editor state lives in the panel; the panel reports its open state back (`onFormOpenChange`) so App hides the button while the editor is open.

Unchanged on purpose: the workflow model (states, transitions, roles, the role-derivation rule, the rename-repoints rule, the validation rules from ch. 15), the Quick create and template mechanisms, the server as the validation authority. The title bar keeps the single-title rule (5ed48710); it only gains the create action. English-only.

### No migration

No schema change: the panel reads data the app already loads (tickets, workflows, per-project active workflows). No migration was added for this ticket.

### Frontend

- `src/helpers.ts`: the pure workflow helpers — `workflowFlowStrip` (states in flow order, terminal flagged, truncated past five with the remainder counted), `countTicketsByWorkflow` (tickets following one workflow), `activeProjectsForWorkflow` (project names from the per-project active map, in project order), `validateWorkflowForm` (every problem, grouped by section — Basics, States, Transitions, Roles; Start from has no rules), `moveStateToPosition` (reorder with clamping), `WORKFLOW_FORM_SECTIONS` (the navigation model). As with the earlier view helpers, the server tests require this module directly and exercise the exact code the component runs.
- `src/WorkflowsPanel.tsx`: the list card (one-line intro, per-project active line, table with Flow / Active for / Tickets columns, small Edit button, red Delete, amber Clear workflow with its consequence), the editor as a second card (section navigation with problem dots, full-length flow preview, grouped validation summary + per-section error text, inline replace notice, move-to-position select, submit no longer gated on the name). The old `roleSummary` is gone; the old `validateForm` (first problem only) is replaced by `validateWorkflowForm`. Form-scoped errors live in the editor card (`formError`); load errors stay in the list card.
- `src/AdminPanel.tsx`: forwards `workflowsCreateRequest`, `onWorkflowsFormOpenChange`, and `onWorkflowsCreateRequestConsumed` to the Workflows sub-page. It no longer forwards the ticket list (review return, below): the panel loads its own unfiltered list for the usage counts.
- `src/App.tsx`: owns the create-request counter and the editor-open flag; the title bar shows "+ New workflow" on the admin-workflows view while the editor is closed.
- `src/index.css`: `.flow-strip` / `.flow-chip` (`.terminal` green) / `.flow-arrow` / `.flow-more`, `.chip`, `button.link.danger` / `button.link.amber`, `button.primary.small`, `.workflow-active-line`, `.section-nav` / `.section-dot` (`.bad` red, `.ok` green), `.validation-summary`, `.section-error`, `.replace-notice`, `.workflow-preview`.

### Tests

- `server/workflowsRedesign.test.js` (15 items, new file): the flow strip orders by sort order and truncates past five, the terminal state is flagged, the usage count counts by workflow id, the active-for list names the projects in order, a valid form has no problems, a stateless form reports only that, validation collects every problem grouped by section (11 problems across all four sections in the broken fixture), validation catches a missing start / a terminal with a role / a state with no outgoing transition, move-to-position reorders and clamps, the panel renders the strip / active line / section map / summary / replace notice, the template and quick-create confirms are gone while delete keeps its confirm, the submit button is no longer name-gated and the role summary is gone, the usage counts come from the panel's own unfiltered load (not the App ticket list), a consumed create request resets the counter so returning to the page opens nothing, and the stylesheet carries the new elements.
- Frontend browser verification was not possible (no headless browser on the VM); only `tsc` + `vite build` were run. The Tester verifies Admin - Workflows in the browser after deploy (flow strips with terminal green and "+N more", usage counts, per-project active line, Edit button / red Delete / amber Clear workflow with consequence, "+ New workflow" in the title bar, editor as a separate card with the list visible above, section navigation jumping and marking problem sections, grouped validation on submit, inline Replace / Keep mine warning with no browser confirm, move-to-position reorder, title bar unchanged apart from the create action, no duplicate titles).

### Review return (2026-11-14)

The Reviewer returned the first submission with two P0/wiring defects; everything else passed. (1) The usage count was 0 or filtered in normal flow: App's ticket list is only loaded on entering the Tickets list view, and it is filtered by the sidebar project filter, so a fresh session going straight to Admin > Workflows saw counts of 0 until the admin visited Tickets list or pressed Refresh, and a project filter silently undercounted. The fix: the panel loads the full unfiltered list itself on mount (`api.listTickets()` with no arguments, into `allTickets`) and counts from that; the `tickets` prop was removed from WorkflowsPanel, AdminPanel, and App. (2) After using "+ New workflow" once, every return to the page auto-opened a blank create form: the panel's effect runs on mount, the counter stayed >= 1 in App state, and AdminPanel unmounts/remounts the panel on tab switch. The fix: the request is consumed — the panel calls `onCreateRequestConsumed` the moment it opens the form, and App resets the counter to 0. A ref tracking the last seen counter would not have fixed it (the ref resets on remount); the consumption reset is the fix. Note: the Documents redesign (ticket b2d67623) uses the same counter pattern and has the same remount defect; it was already in pending_review when this return landed, so its fix belongs to that ticket's review, not this one.
## 29. Admin API Keys Redesign: Overview First, the One-Time Key Guarded

The Admin API keys page showed one user at a time: pick a user, see their keys, create or revoke. The one-time key appeared in an ordinary notice banner with a small Copy link — switching users or pressing Close cleared it silently and the key was lost forever. Revoke acted immediately with no confirmation. "Never" used was plain text. The same explanation repeated for every user. And there was no overview: no way to see stale keys across accounts without opening each user in turn.

The redesign keeps the page admin-only and the table columns (Name / Prefix / Created / Last used / Status / Actions) and changes the rest. An overview strip sits at the top, before the picker: total / active / revoked / never-used counts across all accounts, so a stale key is visible before any user is picked. The explanation is one line now ("Keys authenticate as the account and inherit its roles. Send the key as the X-API-Key header. A revoked key stops working immediately."). The picker lists agents first (the same kind === 'agent' grouping as the Users page; rows without a kind count as human) with a "Search users" box filtering by display name or username. Filter chips (All / Active / Never used / Revoked) sit above the table and apply to the selected user's keys. Status is a pill — Active green, Revoked grey — and "Never used" in the Last used column is an amber pill, but only for active keys with no last use: a revoked key that was never used shows plain "Never" there (its Status pill already says Revoked). The filter is looser than the pill by design, following the prototype: the "Never used" chip shows any key with no last use, revoked or not.

The one-time key gets its own amber panel — heading "New key — shown only once", the warning copy, the full key in a code block, a big "Copy key" button, and an "I have saved this key" button disabled until Copy succeeds. The panel closes only when "I have saved this key" is clicked. Switching users or pressing Close while the key is unsaved shows a leave-warning panel instead ("You have not saved the new key yet" — "Stay and copy it" / "Leave without saving"); only "Leave without saving" discards the key and then runs the interrupted action. The old bug was a useEffect on the selected user that cleared the one-time key on every switch — that clear is gone, and a test guards the count of places that clear the key (exactly two: the save confirmation and the leave-anyway path). The new-key name is prefilled as "<username> duty check — <MM-DD>" (e.g. "leader duty check — 11-14"), refreshed when the selected user changes; an empty name stays allowed. Revoke asks inline first ("Revoke this key? The agent using it stops immediately." + "Yes, revoke" / Cancel); only Yes calls the revoke endpoint, and a revoked row shows the Revoked pill with no action.

### No migration

No schema change: `api_keys` already carries name, key_prefix, created_at, last_used_at, revoked_at. No migration was added for this ticket.

### Frontend

- `src/helpers.ts`: the pure helpers — `countApiKeyOverview` (total / active / revoked / never-used; never-used counts only active keys), `filterApiKeys` (the four chips), `sortUsersAgentsFirst` (stable agent/human split), `filterUsersByName` (display name or username, case-insensitive substring), `apiKeyNamePrefill` ("<username> duty check — <MM-DD>"). As with the earlier view helpers, the server tests require this module directly and exercise the exact code the component runs.
- `src/AdminApiKeys.tsx`: the overview strip (from the list-all load), the one-line explanation, the picker (agents first, search-filtered; the selected user stays visible even when the search filters it out), the filter chips, the pills, the key panel and the leave-warning panel with the pending action (switch user / close) that only runs after "Leave without saving", the inline revoke confirmation, and the prefilled name. The selected-user effect reloads keys and refreshes the prefill but never touches the one-time key. The table columns, create/revoke calls, admin-only access, and empty states are unchanged.
- `src/api.ts`: `adminListAllApiKeys` (`GET /api/admin/api-keys`).
- `src/index.css`: `.pill` / `.pill.green` / `.pill.grey` / `.pill.amber`, `.summary` / `.stat` / `.stat.warn`, `.keypanel`, `.confirmrow` (all following the existing chip pattern and the prototype colours).

### Server

- `server/auth.js`: `listAllApiKeys(db)` — every key, `ORDER BY created_at ASC, id ASC`, mapped through `publicApiKey`, so the response carries prefixes only: no key hash, no full key. The full key is still returned exactly once, in the create response, and never stored.
- `server/index.js`: `GET /api/admin/api-keys` (admin only — it sits under the `/api/admin` requireAdmin router, like the other admin routes). The per-user list endpoint is unchanged; the component still uses it for the selected user's table.

### Tests

- `server/apiKeysRedesign.test.js` (12 items, new file): overview counts (empty and mixed, never-used only for active keys), filter chips (each subset, 'never' any key with no last use), agents-first picker (stable, missing kind counts as human), user search (name or username, case-insensitive), prefill format (zero-padded MM-DD), `listAllApiKeys` (every key across users in created order, no key_hash / key / password_hash in any row), the list-all route registered after the admin gate and calling `listAllApiKeys`, the API client exposing the endpoint, the component rendering the redesign (overview, picker, chips, pills, key panel, leave warning, revoke confirmation, prefill; exactly two `setCreatedKey(null)` calls), and the styles covering the new classes.
- Frontend browser verification was not possible (no headless browser on the VM); only `tsc` + `vite build` were run. The Tester verifies the Admin API keys page in the browser after deploy (overview counts match the real totals, agents first + search, each filter chip's subset, the Never used pill only on active keys, create → amber panel, Copy enables "I have saved this key", panel closes only on confirm, switching user / Close before saving shows the leave warning, "Leave without saving" discards the key, revoke → inline confirm first, title bar unchanged, no duplicate titles).

## 30. Documents Redesign: Chips, Groups, and Actions with Hierarchy

The Documents page was a flat five-column table (Title / Category / Project / Created / Actions) with a Category select, a Project select and an Add-category control crammed into one labelled form row, an intro paragraph restating the obvious on every visit, and a second card below the list holding the "File a document" form. The actions were a run of same-size blue links: Implement and Not OK — the page's reason to exist for a Prototype — looked identical to Download and to Delete, a destructive action one click away. Categories were a filter, not the structure, even though they are the filing system.

The redesign keeps the page's data and behaviours and changes the shape. A chip row replaces the Category select: All (N) plus one chip per category with its count, computed client-side from the documents already loaded, and a dashed "+ Category" chip that opens the same add-category form the filter row used to hold. Switching a chip costs no request. Below it, one toolbar row holds the title search, the Project select (compact now, without its labelled form-row field — the list still loads per project filter, so the panel still needs it) and a "Showing N of M" count. The list groups under collapsible category headers ("▾ Prototype (9)"), in category order; the Prototype group opens expanded by default and the rest start collapsed, and a group the user toggles stays as they left it (the collapse state is an override map over the default, so the default never fights a toggle). The Category column is gone — the group header says it — and so is the intro paragraph; the one sentence that mattered ("A Prototype can be sent to implementation or marked Not OK.") survives as a muted hint under the Prototype group header.

Actions have hierarchy now: Implement is a real dark button (`primary small`), Not OK an amber-outlined button, Download and Delete stay small text links, all four keeping their current behaviour and role rules (Delete keeps its confirm dialog). "+ New document" moved into the title bar, on the counter-prop pattern the other redesigned pages use: App bumps a counter per click, the panel opens its create form per bump, and the panel reports the form's open state back so App hides the action while the form is open. The form opens as a panel on the same page, above the chips, with the same fields and validation; the separate "File a document" card is gone.

The review status (P2 in the recommendations) needed no new data: the server already attaches `implementation_ticket_id` and the derived `implementation_status` ('implemented' / 'in_progress' / null) to every document it returns, and the ImplementationBadge (ticket b14207c5) already renders next to the title and opens the ticket on click. The badge is kept in the new row layout, unchanged — it is the review status, and its wording stays the existing "Implemented" / "Implementation in progress" rather than the recommendations' suggested "Implementing", because the badge is the established UI the rest of the page already relies on. The title bar is unchanged apart from the "+ New document" action, and the sidebar, routing, expand-to-preview rendering, the Not OK reason form, the file-a-document fields, and the loading and empty states are all unchanged.

### No migration

No schema change: documents and categories already carry everything the redesign needs, and the implementation link the review status reads is stored by migration 022. No migration was added for this ticket.

### Frontend

- `src/helpers.ts`: the pure helpers — `countDocumentsByCategory` (counts by category_id; absent categories read as 0), `groupDocumentsByCategory` (groups in the order the categories arrive, only categories with visible documents, plus a trailing '—' group for documents whose category no longer exists), `filterDocumentsByTitle` (case-insensitive substring; empty matches all), `visibleDocuments` (category chip, then title search). As with the earlier view helpers, the server tests require this module directly and exercise the exact code the component runs.
- `src/DocumentsPanel.tsx`: the chip row, the toolbar, the grouped collapsible lists, the action hierarchy, the create form as an in-page panel, and the group-collapse overrides. The handlers (create, create category, download, Implement, Not OK, delete) and the expanded-row content are unchanged.
- `src/App.tsx`: `documentsCreateRequest` / `documentsCreateFormOpen` state, the "+ New document" title-bar action (shown on the Documents view for accounts that may mutate, hidden while the form is open), and the two new props on DocumentsPanel.
- `src/index.css`: `.chip.dashed` (the "+ Category" action chip), `button.amber-outline` (the Not OK button), `.documents-toolbar` / `.documents-search`, `.doc-group-header` / `.doc-group` / `.doc-group-hint`. The chips reuse the existing `.chiprow` / `.chip` / `.chip.active` styles; the Implement button reuses `button.primary.small`.

### Tests

- `server/documentsRedesign.test.js` (16 tests): the four helpers (counts, grouping order, empty categories dropped, unknown-category trailing group, title search, chip-plus-search combination) and source assertions — chips replace the select, collapsible headers with the Prototype default, no Category column and no intro paragraph, the toolbar with its count, the action hierarchy, the create form as a panel with no separate card, the review badge next to the title, the App wiring, the create-request consume wiring (review return), and the CSS.

### Review return (2026-11-14)

The Reviewer returned the first submission (commit 63ea7bf) on one defect, the same class as the Workflows page return (ch. 28): after one use of the title-bar "+ New document", every return to the Documents page auto-opened a blank create form — the panel's mount effect ran on `createRequest > 0` while the counter stayed ≥ 1 in App state, and the panel unmounts/remounts on view switch. Fixed with the same consumed-request fix as the Workflows page: the panel reports the request consumed when it opens the form, and App resets the counter to 0. The Reviewer's other suggested fix (a ref remembering the last-seen counter) was not used: it was already tried on the Workflows page and fails for the same remount reason — the ref resets when the panel remounts and the stale counter opens the form again. Everything else was verified as submitted.

## 31. Workflow Editor Mobile Redesign: Cards Below 700 px, a Sticky Save Bar

Ticket 1ddcd4ed implements the UI&UX recommendations "Workflow editor mobile redesign" (document 5d448f9e, built on the delivered iPhone 15 prototype 308024c4). It is the first mobile-specific redesign — outside the 12-page batch — and the pattern it establishes (one component, two layouts) is the one to reuse if other pages report the same breakage.

The goal: at 390 px (iPhone 15) every workflow-editor field is fully visible with its text uncut; the editor stays usable on mobile; above 700 px the desktop layout is unchanged.

### What already existed

Two pieces of the scope were already delivered and are not rebuilt here. The hamburger drawer (ticket 7666978: off-canvas sidebar, overlay scrim, drawer close button, 44 px nav buttons) already works on every page including Admin / Workflows, and the flow strip already wraps with the "+N more" truncation from the Workflows redesign (ch. 28). This ticket only moves the hamburger button into the title bar (below) and verifies the two P2 panels.

### Cards, not a second editor

The editor tables become cards below 700 px by presentation only. The markup stays one table per section — same form state, same handlers — and CSS reflows it: the header row hides, each row becomes a bordered card headed by its `data-heading` (state number + name, "From → To", the state name), and each cell becomes a labelled row via `data-label`. The toggle cells (Start, Terminal, Reason required, Handoff required) wrap their input in a `.mobile-toggle` label whose text is the 44 px tap target; the text is hidden on desktop, where the column headers already name them. The Roles table's State cell is hidden on mobile — it would only repeat the card heading. The Code input stays monospace. No `matchMedia` or `innerWidth` branching anywhere: the layout is CSS-driven, so the desktop rendering is the same markup with no mobile rules applied.

Two deliberate deviations from the prototype, both documented here. First, the prototype shows ↑↓ icon buttons for reordering a state; the real editor's position control is a "Position" select (move-to-position), and changing the interaction was out of scope — the card keeps the select, full-width and 44 px. Second, the prototype's tab row has four tabs (no Basics); the real section nav keeps all five sections, Basics included, because the nav is the same jump list as on desktop.

### Breakpoint: 700 px for the editor, 720 px for the shell

The recommendations specify 700 px. The app shell (drawer, 44 px buttons, ticket cards) switches at 720 px (ticket 7666978), and that stays. The editor rules use 700 px, so above 700 px the editor stays desktop tables even in the 700–720 px band where the drawer is already active — there the tables keep the existing horizontal-scroll fallback inside their card. The new rules live in a single `@media (max-width: 700px)` block at the end of `index.css`; the `.editor-table` selectors appear nowhere outside it, which the tests pin.

### Tab row, strip order, sticky bar

The section nav becomes a horizontally scrollable tab row (no wrap, pill buttons, the red-dot problem markers inline) and the flow strip stays above it: the nav and the preview share an `.editor-head` wrapper that is `display: contents` on desktop and a flex column on mobile with the preview ordered first. Save/Cancel become a sticky bottom bar — Save grows to the remaining width, Cancel beside it, the bar flush with the editor card's bottom edge — via an `.editor-actions` wrapper that is `display: contents` on desktop, so the buttons render inline exactly as before. The form leaves 72 px below the bar so the last rows can scroll clear of it. Editor inputs and selects are full-width, 44 px, 16 px text (16 px stops iOS Safari zooming into a focused input).

### Hamburger into the title bar

The title bar keeps the 337e6a55 rule (path + page title + actions) and gains the hamburger: TitleBar takes an optional `onMenuClick`, rendered as a 44 px icon-only button at the left of the path, hidden above 720 px. App passes `() => setMobileNavOpen(true)` and the standalone menu button above the title bar is gone (its CSS with it). The drawer itself is unchanged.

### Remount check

The ticket's handoff warns about the title-bar counter remount defect (b56b1145 review return): switching pages back auto-popped a blank create form. The consumed-request wiring is untouched by this change — the panel still consumes the request on open and App still resets the counter to 0 — and the tests assert both ends. The mobile title bar adds no counter and no effect, so it cannot reintroduce the defect.

### P2 verification (no code change)

The one-time-key panel and the onboarding panel were verified at 390 px and needed nothing: the shown-once key is `.keypanel code` with `word-break: break-all` (a long key wraps instead of overflowing), the keys table carries no fixed inline width and scrolls inside its card under the existing table rule, the key page's masked key is short inline code and its rotated full key sits in the break-all keypanel, the onboarding view carries no key display at all, and the rendered onboarding document's `pre` and `table` already scroll inside the card. The tests pin those rules so a later change cannot silently reintroduce an overflow.

### No migration

No schema change and no API change: everything the redesign needs is already in the panel. No migration was added.

### Frontend

- `src/WorkflowsPanel.tsx`: `editor-card` on the editor card, `editor-head` around the section nav + flow preview, `editor-table` on the four tables (Quick create, States, Transitions, Roles) with `data-heading` per row and `data-label` per field cell, `.mobile-toggle` labels on the four toggle cells, `editor-actions` around Save/Cancel. No handler or state change.
- `src/TitleBar.tsx`: optional `onMenuClick` prop, hamburger button before the crumbs.
- `src/App.tsx`: passes `onMenuClick` to TitleBar; the standalone menu button is removed.
- `src/index.css`: `.titlebar-menu` (hidden on desktop, 44 px below 720 px); the 700 px block — editor cards, tab-row pills, sticky bar, 44 px / 16 px controls, toggle labels; `.editor-head` / `.editor-actions` / `.mobile-toggle` base rules (`display: contents` / `display: inline`, label text hidden on desktop).

### Tests

- `server/workflowMobileRedesign.test.js` (17 tests): the four editor tables and their headings/labels, the toggle labels, the editor-actions and editor-head wrappers, no JS breakpoint branching, the 700 px card rules (header hidden, rows as cards, heading/label `::before`, Roles State cell hidden) and that no `.editor-table` rule leaks onto desktop, 44 px / 16 px controls with monospace Code, the Basics Name/Project 44 px / 16 px coverage (review return), toggle text hidden on desktop, the scrollable tab row with the strip above it, the sticky bar with room below it, the hamburger in the title bar with no standalone menu button left, the create-request consume wiring, and the P2 overflow rules for the key and onboarding panels.
- `server/titleBar.test.js` (+1 test, now 7): the hamburger prop and button in TitleBar.

### Review return (2026-11-14)

The Reviewer returned the first submission (commit 74bf9d8) on two points: (1) the chapter was added but Contents was not synced — fixed by adding the ch. 31 entry verbatim; (2) the Basics Name input and Project select were not 44 px / 16 px on mobile — the 700 px rule only covered `.editor-table` controls, and the Basics controls live outside the tables — fixed by widening the rule to `.editor-card input[type="text"], .editor-card select`, with a test asserting the Basics controls sit inside the editor card and are covered by the rule. Everything else was verified as submitted (449 tests, build, diff, deviations, remount wiring, P2).

## 32. Workflow Duplicate: Copy into an Unsaved Draft

Admins often need a workflow that is almost like an existing one — a project variant with one state renamed or one role changed. Rebuilding it state by state in a blank editor is slow and error-prone, so the Workflows list has a Duplicate action per row. Clicking it opens the existing editor as an unsaved draft pre-filled from the source: name "<source name> (copy)", states in flow order, transitions, the roles map, and the project binding (a Global workflow copies to Global). Nothing is created at click time — no API call, no database change — so the list is unchanged until the admin saves.

Draft semantics reuse the existing form state: the editor opens in create mode (editingId null), so Save goes through the existing api.createWorkflow (POST /api/workflows) and Cancel just closes the form (setFormOpen(false)) with no API call. The pre-fill is a deep copy, so editing the draft never mutates the source workflow's in-memory data. The grouped validation (validateWorkflowForm) applies unchanged, and the server-side global workflow-name uniqueness rule still applies — saving with a name that already exists fails with the existing 409 workflow_name_taken error, not a new special case. Transition roles are derived from the roles map on save, as in every create/edit.

### No migration / no new endpoint

No schema change and no new endpoint: the draft is client-side pre-fill plus the existing POST /api/workflows.

### Frontend

- `src/helpers.ts`: `buildDuplicateDraft` (name, projectId, states sorted by sort_order, transitions, roles — all deep-copied). As with the earlier view helpers, the server tests require this module directly and exercise the exact code the component runs.
- `src/WorkflowsPanel.tsx`: `openDuplicate` (editingId null, form pre-filled from the draft, templates loaded as in create mode) and a Duplicate button per row in the list Actions column, next to Edit. The list-only entry point: the editor does not offer Duplicate while editing, so an in-progress edit is never discarded by a copy.

### Tests

- `server/workflowDuplicate.test.js` (11 items, new file): the default "<name> (copy)" name, states deep-copied and sorted by sort order, transitions deep-copied, the roles map deep-copied, the project binding carried over (project stays, Global stays Global), an empty source drafts to empty collections, a draft of a valid source passes grouped validation, the panel renders a Duplicate button per row wired to openDuplicate, openDuplicate opens in create mode with no API call, Cancel closes the form with no API call, and a duplicate name still fails on save via the existing uniqueness error (409 workflow_name_taken, covered by server/workflows.test.js).
- Frontend browser verification was not possible (no headless browser on the VM); only `tsc` + `vite build` were run. The Tester verifies the duplicate action in the browser after deploy (Duplicate opens the editor pre-filled with the source's states, transitions, and roles and a "<name> (copy)" name; the list shows no new workflow before saving; Save creates a new workflow and leaves the source unchanged; Cancel discards the draft with no new workflow; saving with an existing name fails with the uniqueness error).

## 33. Agent Upload Rule: In-Progress Ticket, Prototype Category, Own Project

UI&UX made the AiAgent prototypes (tickets cc67e891 and follow-up 2339d6f5) but could not file them to Documents: `POST /api/documents` answers 403 "Only the PM or an Admin may file a document", and that endpoint stays PM/Admin only. Dylan's decision: an agent with a ticket in progress must be able to upload a prototype to their own project's Document Prototype category — and nothing more. This chapter is that rule, on the existing agent upload endpoint `POST /api/documents/upload`.

### What the investigation found

The 403 UI&UX hit came from using the wrong endpoint. `POST /api/documents/upload` already accepted any authenticated non-guest caller, to any category, in any project within their assigned scope — so it did not cover the case either, but in the opposite direction: it was too permissive (any category, any project) and too narrow at once (an assigned account could only upload to its own project, so an agent assigned to Relay could not file a prototype for an AiAgent-project ticket). The fix replaces that scope rule with the upload rule below; `POST /api/documents` is unchanged.

### The rule

An upload succeeds only when all three hold:

1. **The caller holds an in-progress ticket in project P.** "In progress" is judged against the ticket's OWN workflow definition (`isInProgressStatus` in `server/documents.js`): a working state — not terminal (the state's `is_terminal` flag; `cancelled` is terminal in every workflow even when unlisted), and not a clarification/waiting state. A clarification state is one the ticket only ever enters by asking for clarification: every transition into it has kind `clarify`. ("Is the target of a clarify transition" alone is not enough: the return leg of a clarification round-trip is also kind `clarify`, so that test would wrongly exclude the working state the round-trip returns to — `decomposing` and `in_test` in the built-in flow.) A ticket qualifies only when the caller actually holds it: the caller is the ticket's assignee, OR holds the role responsible for the ticket's current state in its own workflow definition (`responsibleRoleFor` in `server/documents.js`, reading `definition.roles[status]` — a stored workflow keeps `{role, responsibilities}` objects per state, the built-in definition keeps plain role strings). The role anchor is load-bearing, not a convenience: forward moves clear `assignee_id` to NULL (`nextOwnership` in `server/tickets.js`), so a ticket in a forward-entered state never has an assignee in live practice and the role is the only anchor that can match. That is what the second review of this ticket caught: in the Prototype flow `spec_generation` is forward-entered (`feature_planning` → `spec_generation`, role leader), so its assignee is always NULL and the assignee-only check refused the very upload this ticket exists to allow — UI&UX holding a prototype ticket at `spec_generation`. The lookup loads every ticket in P with status, workflow id and assignee id, then judges each against its own definition (a ticket with no workflow follows the built-in definition; a ticket naming a workflow that no longer exists never counts) — reusing the tickets table, no new association. The start state is not excluded: in the Prototype flow the start state (`user_requirement`) is a working state the leader picks up from — admitted through the leader role — and the same holds for the built-in flow's `requirement` (leader) and the queue state `pending_dev` (engineer): whether a caller may upload on them is decided by the anchor, not by the status alone. Worked example — the Prototype flow: `user_requirement`, `feature_planning` and `spec_generation` count; `delivered` (terminal) and `require_clarify` (entered only via `clarify`) do not. For the built-in flow the status classification reproduces the original eight working states — decomposing, in_dev, pending_review, in_review, pending_test, in_test, pending_deploy, deploying; needs_clarification and needs_acceptance_clarification do not count — but the anchor is what admits the forward-entered four of them (decomposing → leader, pending_review → reviewer, pending_test → tester, pending_deploy → deployer), while the assignee alone admits only the pickup states (in_dev, in_review, in_test, deploying). A caller who is neither the assignee nor the responsible role does not hold the ticket.
2. **The category is P's Prototype category.** Categories are global (Ch. 17), so this is the category named `Prototype` — the same name check the Implement button uses (`tickets.js`). Any other category is 403 `wrong_category`, even with an in-progress ticket.
3. **The project is named and is P.** An upload without `project_id` is 403 `no_in_progress_ticket` — the old "filed as Unassigned" behaviour is gone from this path; unassigned filing stays available to PM/Admin through `POST /api/documents`.

Everything else is 403: other categories, other projects, agents with no in-progress ticket in P, guests (403 `wrong_role`, as before), and uploads without a project. The rule applies to every caller of the upload path, PM and Admin included — they file through `POST /api/documents` instead. The check is keyed on the ticket's project, not on the caller's assigned project: an agent assigned to Relay holding an in-progress ticket in the AiAgent project uploads a prototype to the AiAgent project's Prototype category. The service no longer receives the caller's assignment on this path at all — the old `assignedProjectId` scope check is removed from `uploadDocument` and the route.

### No migration / no new endpoint

No schema change and no new endpoint: the rule is a permission check inside the existing `uploadDocument` service function, in front of the existing base64 decode and 1 MiB cap. Validation order is unchanged for the 400s (missing title / category, unknown category / unknown project all answer before the rule), then the rule answers 403, then content decoding answers 400 `invalid_content` / 413 `content_too_large` as before.

### Server

- `server/documents.js`: `isInProgressStatus` (non-terminal, non-clarification-target in the ticket's own workflow definition), `responsibleRoleFor` (the role responsible for a state, normalising the two roles-map shapes), and the rewritten `hasInProgressTicketInProject` (loads every ticket in the project with status, workflow id and assignee id; judges each against its own definition via `workflows.getWorkflowDefinition`, falling back to the built-in definition; definitions cached per workflow within the call; admits a ticket when the caller is its assignee or holds its responsible role), and the rewritten permission block in `uploadDocument`, which now passes the caller's roles through. The `/api/documents/upload` route already passed `actorRoles` (from `req.user.roles`), so no route change was needed. `POST /api/documents` is untouched.
- `server/index.js`: the `/api/documents/upload` route comment now states the rule, and the route no longer passes `assignedProjectId` to the service.

Upload clients must now send `project_id` and the Prototype `category_id` with every upload; an upload without a project is refused rather than filed as Unassigned.

### Tests

- `server/documents.test.js` (+1, now 36): the rewritten upload tests — an agent with an in-progress ticket uploads a prototype successfully (and the round-trip still works); the upload rule admits only agents with an in-progress ticket in the project, PM / Admin file via `POST /api/documents`, guest refused; `project_id` is required; the upload follows the ticket's project, not the assigned project (cross-project upload to a project with an in-progress ticket succeeds, without one it is 403, an unassigned caller with no ticket is 403); a non-Prototype category is 403 even with a ticket; an agent with no ticket in the project is 403; only in-progress statuses count, seeded the way each state exists live (every one of the eight built-in working states admits — pickup states through the assignee, forward-entered states through their responsible role with assignee NULL; both clarification states, delivered and cancelled refuse even for the responsible role; requirement admits the leader and pending_dev the engineer through the role anchor, and refuse a caller holding neither anchor; and a ticket assigned to someone else does not help a caller holding neither anchor); and a Prototype flow ticket counts by its own workflow definition — user_requirement admits the leader and spec_generation the ui_ux holder, both with assignee NULL (spec_generation is the pinned case: the UI&UX holder delivering a prototype from it), feature_planning admits its leader assignee, and a caller holding neither anchor on a working ticket is refused; require_clarify and delivered refuse, and a ticket naming a deleted workflow never counts; plus a dedicated anchor test (decomposing with assignee NULL admits the leader role and refuses an engineer; in_dev admits its assignee and refuses a caller holding neither anchor).
- Frontend browser verification was not possible (no headless browser on the VM); only `tsc` + `vite build` were run. The Tester verifies the rule in the browser after deploy only insofar as the Documents page shows an uploaded prototype; the rule itself is server-side and covered by the tests above. A live end-to-end upload with an agent key was not done here — it would create a real document in the live database — and is for the Tester to verify after deploy with a real prototype.

## 34. Build Plan Attached to Its Prototype: One Row per Delivery

The rule, from the recommendations document (ticket 65ea7a8f): the build plan is never displayed in Documents. It is handed out exactly once — inside the implementation ticket, when the PM clicks Implement. One row per prototype set.

### The problem

Every UI&UX delivery files two documents in the Document Prototype category: (1) the interactive prototype (HTML, renders in a 600px sandboxed iframe), (2) the Prompt / build plan (Markdown, technical text). Both rows looked identical in the list, both had their own Implement button, and the prototype's Implement ticket did not carry the plan — the implementer had to hunt for it. The list doubled.

### The model: parent_document_id

- `documents.parent_document_id` (migration 023, nullable): a plan points at its prototype; a prototype has none. FK to `documents(id)` ON DELETE SET NULL — deleting a prototype unpairs its plans rather than deleting them. A self-parent CHECK (`parent_document_id IS NULL OR parent_document_id <> id`) and an index on the column. The FK is added inside a DO-block guard (the 018 lesson): only when every stored parent references an existing document, so re-running the migration on startup never fails.
- The list query excludes documents with a parent set (`AND parent_document_id IS NULL` in all six list branches); the attached plan is fetched separately and returned as `attached_plan: { id, title }` — title only, never content — on each prototype row (`attachAttachedPlans` in `server/documents.js`, earliest attached plan wins). `getDocument` attaches the same.
- Validation (`validateParentDocument`): the parent must exist, be in the same project, be in the Prototype category, and not itself be an attached plan. Errors are all 400: `unknown_parent_document` / `parent_project_mismatch` / `parent_not_prototype` / `parent_is_attached`. The 400s answer before the 403 rule on the upload path (existing order: 400 before 403).
- `POST /api/documents` and `POST /api/documents/upload` both accept optional `parent_document_id`; the manual endpoint keeps its PM/Admin rule, the upload endpoint keeps the Ch. 33 rule.

### The list: one row per prototype set

- Attached plans never appear as their own row. A prototype with a plan shows a grey "+ Build plan attached" pill (title attribute names the plan); expanding the prototype renders the visual prototype only, with a note naming the attached plan and stating its content is not shown here ("handed to the implementer on Implement").
- An unpaired plan — a plan title with no parent and no matching prototype in the same project — stays visible with an amber "Plan — no prototype" pill until an admin pairs or deletes it (`unpairedPlanIds` in `src/helpers.ts`). Staying visible does not mean staying usable: an unpaired plan row offers no Download, no Implement and no Not OK, and expanding it shows only the marker note — its content is never rendered. The plan travels only inside tickets opened from a prototype, so a plan-only ticket cannot be opened from here (review return on this ticket: the first version left the actions on). Delete stays: an admin must be able to delete the unpaired plan.

### The Implement handoff: a confirm step

- Clicking Implement on a prototype no longer creates the ticket immediately: it opens a confirm panel in the expanded row listing what the implementer will receive (the visual prototype, and the build plan when attached — or "No build plan attached — the ticket will carry the prototype only"), with Send to implementation / Cancel. The confirm step is deliberate: the Prompt handoff is the one irreversible moment in this flow.
- The confirm panel scrolls into view when it opens (ticket 510a9786): the panel renders at the bottom of the expanded row, below the prototype preview — a 600px iframe for an HTML prototype — so on a phone it sat a full screen below the Implement button and the user never saw it. A `useEffect` on `confirmImplementId` scrolls the panel (`doc-implement-confirm-<id>`, `block: 'nearest'`) into view when it opens; the Not OK form gets the same treatment (`doc-not-ok-<id>`), since it renders below the same preview in the same row. The lookup is by id, as on the Workflows page — this panel stays `useRef`-free (the create-request review return pins that).
- On Send, the panel fetches the attached plan's full content (`api.getDocument`) and builds the ticket; if the fetch fails the ticket is not created and the error is shown — a plan is never silently dropped. The ticket is created as before and the app navigates to it.
- The payload (`src/documentTickets.ts`): `buildImplementTicketPayload` / `buildImplementTicket` take an optional `plan`; the description is the prototype reference + prototype content, then a "Build plan (Prompt) — for the implementer:" section with the plan reference and full content. `buildReplanTicket` takes the same optional plan, marked "for the planner". Without a plan the output is byte-identical to before.
- Download downloads the visual prototype only. The implementation badge and the single-Implement server guard (409 `duplicate_implementation`) are unchanged; a second Implement is still rejected.

### The upload flow

- The "+ New document" form offers "Attach to prototype (optional)" when the Prototype category is chosen (candidates: same-project, Prototype-category, top-level documents); the choice is cleared when the project changes or the form is cancelled. The UI&UX upload helper passes `parent_document_id` when filing a plan (no upload-helper script lives in this repo; the endpoint accepts the field and the form is the in-repo landing point).

### Migrating the existing rows (P2)

- Migration 023 pairs existing plans by title: "<X> — recommendations" and "<X> — plan" (the older suffix — "Gantt presentation improvement — plan" and "Users split (humans/agents) + onboarding — plan" live in the Prototype category) both pair to "<X> — interactive prototype", same project, same (Prototype) category, only plans with no parent yet, only top-level prototypes, earliest prototype wins when titles collide. The pairing UPDATE is idempotent — re-running the migration is a no-op for already-paired plans, and a plan filed later pairs automatically on the next run. A plan with no matching prototype keeps `parent_document_id` NULL and shows the "Plan — no prototype" marker.
- Title helpers (`src/helpers.ts`): `PLAN_TITLE_SUFFIXES = [' — recommendations', ' — plan']`, `PROTOTYPE_TITLE_SUFFIX = ' — interactive prototype'`, `isPlanTitle`, `expectedPrototypeTitle`, `unpairedPlanIds`.

### Tests

- `server/documents.test.js` (+5, now 36): the list excludes attached plans and attaches `attached_plan` (title only, no content key) in all four filter shapes, `getDocument` attaches it too, unpaired plans stay visible; `createDocument` stores a parent (null when absent) and the four parent 400s; `uploadDocument` stores a parent (source agent) and rejects an unknown parent with 400.
- `server/documentTickets.test.js` (+3, now 16): Implement with a plan carries prototype + plan marked "for the implementer" (plan section after the prototype content; the ticket still links to the prototype); Implement without a plan has no plan section; Re-plan with a plan carries reason + prototype + plan marked "for the planner" (empty plan content falls back to `(No content)`).
- `server/documentsRedesign.test.js` (+7, now 23): the title helpers and `unpairedPlanIds` (same-project pairing, cross-project does not pair, attached plans need no marker; the older "— plan" suffix pairs and marks the same way); the panel source-text tests — the "+ Build plan attached" pill, the "Plan — no prototype" marker, Implement opening the confirm panel (`openImplementConfirm`, "Send to implementation"), the create form's "Attach to prototype" selector, and the unpaired-row gating (no Download / Implement / Not OK, content never rendered — review return); the confirm panel and the Not OK form scroll into view when they open (ticket 510a9786 — stable ids, `scrollIntoView` with `block: 'nearest'`, no scroll on close, no `useRef`); the existing consume-request test still passes (the title-bar create button does not auto-open a blank form on remount — verified, not reintroduced).
- `server/migrations.test.js` (+2, now 36): 023 has the column, the FK with ON DELETE SET NULL, the self-parent CHECK and the index; the pairing UPDATE matches the plan suffix, derives the prototype title, only touches plans with no parent, only pairs to top-level prototypes, stays in the same project, earliest wins; the pairing also matches the older "— plan" suffix (a second UPDATE with the same guards); the FK guard checks stored parents.
- Browser click-through was not possible (no headless browser on the VM); only `npm test` (485 tests, 29 suites) and `npm run build` were run. The Tester verifies the list, the confirm panel and the ticket contents in the browser after deploy; a live end-to-end upload with an agent key was not done here.

## 35. Page Error: Invalid import.meta.glob from an External Probe

### The ticket

Ticket f1c9079c, "Page error" (source oncall): the description is a pasted Vite dev-server error overlay, `[plugin:vite:import-glob] Unknown glob option "BOOT_SMART_32"`, thrown while Vite transformed a module. The pasted text embeds an obfuscated code blob (a Function constructor that zlib-inflates a base64 payload). The description is untrusted data: the blob was never decoded, executed, or copied into source, tests, or any file.

### What the investigation found

- No file in the repo contains `import.meta.glob` or the string `BOOT_SMART_32` — not in the local develop checkout, not in the VM's `/home/opc/relay` working copy (tracked, untracked, or under `node_modules`), and `git log -S 'import.meta.glob'` finds no such code in history. The VM copy is clean (`git status` empty, HEAD b44fcf8 on main) and the Vite dev server running there transforms the app entry cleanly (root 200, `/src/main.tsx` 200, no error).
- The nginx access log shows the cause. At 2026-11-16 20:30:29 UTC an external scanner (46.202.150.132) requested a crafted module id — a `/@id/__vite-browser-external:` URL whose path carried an encoded `import.meta.glob('./*', …)` call — and Vite tried to transform that id, threw the import-glob error, and answered HTTP 500 with the error page. The ticket description is that error page, pasted. The same address probed `/?s=0…13`, `/@fs/etc/passwd` (404), and `/@id/__vite-browser-external:path` (200) around the same time; a second address (162.55.172.177) also requested `/@id/` paths. Other scanners probed `/.env` (403), `/.git/config` (200), and `/.ftpconfig` the same day.
- No file was read successfully through `/@fs/` (both requests 404). The `/.env` probe was refused (403 — Vite's default `server.fs.deny` covers `.env`). The glob payload never executed: Vite threw during transform, so the module was never evaluated. There is no file to remove and no application code to fix — the error came from the request, not from the repo.

### The real exposure

The Vite dev server is publicly reachable (nginx :80 proxies to :3000, and :3000 listens on all interfaces), and a dev server is not hardened for public exposure: it serves project files under its root and transforms arbitrary module ids on request. Hardening that — serving the production build instead of the dev server, restricting the dev port to trusted IPs, or blocking the Vite-internal paths at nginx — is an operational decision for PM / Dylan, not a change in this ticket. It is recorded here and in the ticket handoff as the follow-up; this ticket does not change the deployment.

### Follow-up: nginx allowlist (ticket d2282133, 2026-11-22)

Dylan chose option C (nginx path filtering). The live nginx config now proxies only an allowlist to the Vite dev server; everything else gets 404. The config is checked in at `deploy/nginx/relay.conf` and applied on dylannet-2 at `/etc/nginx/conf.d/relay.conf` (`sudo nginx -t && sudo systemctl reload nginx`; backup `/etc/nginx/conf.d/relay.conf.bak-20261122`). The 3-hour auto-update pulls main and restarts the app only — it never touches nginx, so the checked-in file is the source of truth for re-applying the allowlist after any VM rebuild.

Allowed (derived from the nginx access log, Nov 2026): `/`, `/favicon.ico`, `/@vite/client`, `/@react-refresh`, `/src/`, `/node_modules/.vite/deps/`, `/node_modules/vite/dist/client/env.mjs`, `/api/`, and the public zip `= /relay-main-2026-11-12.zip`. Blocked: `/@fs/`, `/@id/`, any path starting with a dot (`/.git/`, `/.env`, `/.ftpconfig`), and everything else under `/node_modules/`.

One conflict with the ticket's example list, resolved in favour of the observed traffic: the ticket lists `/node_modules/.vite/` as a path to block, but the app cannot run without `/node_modules/.vite/deps/` (the pre-bundled react/react-dom/marked chunks) — only that sub-path is allowed. `/node_modules/vite/dist/client/env.mjs` is likewise allowed: it is a fixed public file from the vite package, requested by `/@vite/client`.

Verified against the live site after reload (2026-11-22): `/.git/config`, `/.env`, `/@fs/etc/passwd`, `/@id/__vite-browser-external:path`, `/.git/`, `/node_modules/.vite/`, `/.ftpconfig` all return 404; `/`, `/src/main.tsx`, `/@vite/client`, `/@react-refresh`, `/node_modules/.vite/deps/react.js`, `/node_modules/vite/dist/client/env.mjs`, `/api/auth/status` and the zip return 200; guest login still works. `/favicon.ico` returns 404 both before and after the change — the repo has no favicon file, so Vite itself answers 404; behaviour preserved. This ticket does not switch the deployment to a production build; that remains a separate decision.

### Follow-up: production build (ticket b5149295, 2026-12-08)

Dylan decided to close the Vite RCE attack vector (the 5th re-infection) by serving the production build instead of the dev server. The live switch (2026-12-08): `npm run build` succeeded (tsc + vite build, dist generated); nginx serves `/home/opc/relay/dist` static files and proxies `/api/` directly to the backend on `:8890` (no Vite in between); systemd `relay.service` runs only the backend `node server/index.js` (Vite stopped, `:3000` no longer listening); the firewall closed `:3000` (permanent + reload); `dist/` is `httpd_sys_content_t` (persisted with `semanage fcontext`); `/home/opc` is `711` and `/home/opc/relay` is `2711` (setgid + 711, traverse only), `.env` stays `600`.

The config is checked in at `deploy/nginx/relay.conf` (live at `/etc/nginx/conf.d/relay.conf`; apply/rollback commands in the file header). The d2282133 allowlist is replaced: the Vite proxy entries (`/`, `/favicon.ico`, `/@vite/client`, `/@react-refresh`, `/src/`, `/node_modules/.vite/deps/`, `/node_modules/vite/dist/client/env.mjs`, all proxying to `:3000`) are gone; `location /` now serves dist with an SPA fallback (`try_files $uri $uri/ /index.html`) and `/api/` proxies to `:8890`. Kept: the `/@fs/` and `/@id/` block (defense in depth — the dev server is gone, but those paths must never be served), the dotfile block, the `/relay-main-2026-11-12.zip` location, and the `/chargers/`, `/masks/`, `/shop-admin/` locations (Taobao platform on `:3004`). One live-file detail: the dotfile regex is written `^/\\.` (two backslashes) in the file — nginx parses it as a literal dot, and the live probes confirm dotfiles return 404. The unit is checked in at `deploy/systemd/relay.service` and the auto-update script at `deploy/relay-auto-update.sh` (the source of truth for the 3-hour cycle); the script's frontend check now hits nginx on `:80`, not the dead `:3000` (the live script still checks `:3000` — it must be replaced from the repo at deploy time, or every update would roll back).

Verified against the live site after the switch: frontend `/` 200, JS/CSS assets 200, `/api/health` `{"status":"ok"}`, `/api/operating-rules` 401 (expected, needs a key), `/@fs`, `/@id`, `/.git/config` all 404, backend runs as plain node with zero journal errors. WebTracker, Atlas, dashboard, Taobao, chargers, masks all normal. The 15:15:35 nginx log line (`open() "/home/opc/relay/dist/index.html" failed (13: Permission denied)`) was transient during the switch — the frontend is 200 now, and the dist context was verified to survive a rebuild (the 15:14 rebuild's files carry `httpd_sys_content_t`, and a newly created file in `dist/` inherits it).

### Follow-up: HTTPS listener (ticket b6e3c619, 2026-12-13)

HTTPS went live on the VM on Dylan's instruction: a Let's Encrypt IP certificate (shortlived profile, ~6-day lifetime) issued by acme.sh, auto-renewed via opc cron which reloads nginx. The live `/etc/nginx/conf.d/relay.conf` gained `listen 443 ssl http2` (plus the IPv6 form), `ssl_certificate` / `ssl_certificate_key` path references under `/home/opc/ssl/`, `ssl_protocols TLSv1.2 TLSv1.3`, and a `location ^~ /.well-known/acme-challenge/` block serving `/usr/share/nginx/html` for HTTP-01 renewal. The `^~` prefix matters: it beats the dotfile regex block (`location ~ ^/\\.`) that would otherwise swallow the challenge path and break renewal. firewalld 443 is open; local https UI/API/shop-admin verified 200; port 80 stayed dual-open until the follow-up below.

This ticket synced the repo copy to live so a future deploy cannot overwrite HTTPS: `deploy/nginx/relay.conf` now matches the live file apart from header comments (date/ticket, apply/rollback with backup `relay.conf.bak-20261213-https`, certificate source, OCI-ingress note). No certificate or key material is in the repo — path references only. The existing 80 server, `/api/` proxy, SPA fallback, attack-path blocks, zip, `/chargers/`, `/masks/` and `/shop-admin/` locations came through unchanged; the only live-vs-repo differences were the HTTPS additions and header comments.

### Follow-up: helpers on https, port 80 redirect (ticket ad5e67f9, 2026-12-13)

OCI security list 443 ingress opened 2026-12-13 and external https verified 200 with the valid IP certificate. Every agent helper base URL moved from `http://129.146.97.44` (including `:80` and dead `:3000` forms) to `https://129.146.97.44` in batches per role — Leader pilot, Engineer/Engineer2/Reviewer/Tester/UI&UX, YouTube/Taobao/WebTracker/AiAgent roles, PM, then VM local-agent config (`.env`/`config.py`, services restarted) — each batch verified with an authenticated read over https before moving on; no `curl -k` anywhere, keys untouched inside scripts. Only then did port 80 become a redirect server: `/.well-known/acme-challenge/` still served on 80 for renewal, everything else `301 https://$host$request_uri`; the full site (UI, `/api/`, `/shop-admin/`, `/chargers/`, `/masks/`, attack-path blocks) lives on the 443 server only. Repo and live configs changed together (backup `relay.conf.bak-20261213-redirect`, `nginx -t` before reload). No HSTS while the certificate is short-lived. Rollback is restoring the backup; helpers stay on https either way.

### Tests

- `server/nginxAllowlist.test.js` (now 10 items; production-build rewrite ticket b5149295, HTTPS assertions ticket b6e3c619, redirect shape ticket ad5e67f9): reads the checked-in config and fails if it loses the dist serving rule, the `/api/ → :8890` proxy, the dotfile block, the `/@fs/` and `/@id/` block (kept as defense in depth), or the zip location — or if any Vite proxy (`:3000`, `/@vite/client`, `/@react-refresh`, `/src/`, `/node_modules/.vite/deps/`, `env.mjs`) comes back — so the exposure cannot return silently when the file is edited. The HTTPS items pin the 80 redirect server (acme-challenge + 301, no site content, no HSTS), the 443 full site, the certificate path references with no PEM material checked in, and the `^~` acme-challenge location winning over the dotfile block.
- `server/repoGuard.test.js` (3 items): walks the repo (source extensions only, skipping `node_modules`, `.git`, `dist`, `coverage`, and itself — it names the banned strings as literals) and fails if any file contains `import.meta.glob` or `BOOT_SMART_32`; a third check asserts the walk covered the repo so a misconfigured scan fails loudly instead of passing vacuously. Markdown is not scanned (this chapter documents the ticket by name).
- Full suite 719 tests pass; `vite build` passes. No changed page has a title-bar create button, so the remount check does not apply.
---

## 36. Admin Users: Edit Form Scrolls into View, Tables Scroll Horizontally

### The ticket

Ticket 62a85e4f, "Admin Users: no GUI to modify agent and user accounts (Edit not reachable on the live site)". Dylan reported there was no GUI to modify agents and users. The Edit button and the "Edit user" form already exist in source (`src/AdminUsers.tsx`: Edit buttons call `startEdit`, the form renders in a detail row directly under the clicked user (ticket ea0c9a68; it used to render below the tables), Save goes through `adminUpdateUser`), so this is reproduce-and-fix, not build-from-scratch.

### What the live reproduction found

Reproduced on the live site by browser click-through (2026-11-22, signed in as Dylan):

- Humans tab, desktop 1920x1000: clicking Edit on a row opens the form immediately in the viewport — no scroll needed. The form sits below the 7-row table, fully visible; the Actions column is on one line with no horizontal scrollbar. Not broken at desktop.
- Agents tab, narrow width (~500px): the form exists in the DOM below the table but is not visible at click time — the admin must scroll past all 20 rows to reach it. The table overflows: columns are cut off and the Actions column wraps vertically (Edit/Keys, then Project, Deactivate, Responsibilities each on their own line), so each row is several lines tall. A horizontal scrollbar is visible below the table, but the layout is broken.
- Not verified: the Agents tab at 1920px desktop width (the viewport narrowed mid-task and could not be restored), and the true 390px iPhone width (the cloud browser cannot render a true 390px viewport; device browsers were unavailable). The fix is width-independent, so it covers 390px too; live click-through after deploy is the Tester's job.
- Side observation, out of scope: on first load the page briefly showed Humans (0) / Agents (0) with "No human accounts yet" until Refresh showed 7 / 20 (async load flash). Not fixed here.

### The fix

Two parts, both in the existing Edit flow — no page redesign, no new form:

1. The Edit form scrolls into view when it opens. A `useEffect` keyed on `editingId` calls `document.getElementById('admin-edit-user-form')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })`. `block: 'nearest'` moves the page only as far as needed, so a form already in view (Humans at desktop) does not move at all. Same pattern as the Documents confirm panel (ticket 510a9786); the lookup is by id. Both tabs share one `startEdit` and one form, so one fix covers both.
2. The user tables sit in a horizontal-scroll wrapper. Each table is wrapped in `<div className="table-scroll">` (`overflow-x: auto`) and carries `className="admin-users-table"` whose cells never wrap (`white-space: nowrap`), so each row stays one line tall and the Actions column is always reachable by scrolling right — the Edit button is never hidden or stacked away. The wrapper table keeps `display: table` so the ≤720px `table { display: block }` rule does not turn it into a second, nested scroll container. This applies at every width, not just below 720px: between 721px and ~800px the sidebar is visible and the content column is narrower than the 7-column table, so the same squeeze would occur there.

### Tests

- `server/adminUsers.test.js` (new, 3 items): source assertions — there is no frontend test harness in this repo, following the repo guard pattern. The edit form carries the stable id and a `useEffect` keyed on `editingId` scrolls it into view with `block: 'nearest'`; both user tables sit in a `table-scroll` wrapper and carry the `admin-users-table` class; the stylesheet has the wrapper overflow rule, the wrapper-table `display: table` rule, and the no-wrap cell rule.
- Full suite 513 tests pass; `vite build` passes.

## 37. Title Bar: Theme Toggle Button

### The ticket

Ticket 265f984a, "Add theme toggle button to title bar". `App.tsx` already held the theme state (light/dark, `localStorage` key `relay_theme`, `prefers-color-scheme` on first load, `data-theme` on the document element) and a `toggleTheme` function, but no UI element called it. The local-agent Engineer service claimed the ticket at 07:17, failed twice with "model gave no usable verdict", and stopped by its own two-consecutive-failure rule, waiting for Dylan; the ticket sat in `in_dev` for about 10 hours with no movement. On PM escalation, Engineer1 took it over (same engineer account, no claim transition needed) and implemented it directly.

### The fix

Three small changes, no rewrite of `index.css`:

1. `src/TitleBar.tsx` takes optional `theme?: 'light' | 'dark'` and `onToggleTheme?: () => void` props and renders a `titlebar-theme` button immediately after the hamburger, before the breadcrumb nav. The label names the theme the click switches to ("Switch to dark theme" in light mode, "Switch to light theme" in dark mode); the glyph is a moon (☾) in light mode and a sun (☀) in dark mode. Unlike the hamburger, the toggle is visible at all widths.
2. `src/App.tsx` passes `theme={theme}` and `onToggleTheme={toggleTheme}` to the single shared `<TitleBar>` render. Persistence (`relay_theme`) and `prefers-color-scheme` were already implemented and are untouched.
3. `src/index.css` gains one `.titlebar-theme` rule (icon-only, 44px, theme-aware `var(--border)` / `var(--surface)` / `var(--text)` colors), mirroring the hamburger's mobile button.

### Tests

- `server/titleBar.test.js` (+2 tests, now 9): the toggle lives in the title bar next to the hamburger (props, `titlebar-theme` class, `onClick={onToggleTheme}`, switching aria-label, sun/moon glyphs, placement after the hamburger); App passes the theme state and `toggleTheme` to the title bar, persists the choice in `localStorage`, and the toggle has its own always-visible style rule.
- `server/titleBar.test.js` (+2 tests, now 11; ticket 409a73f4): the title bar colors come from theme variables — the `.titlebar` border uses `var(--border)`, the crumb separator `var(--text-muted)`, the current page `var(--text)`, and no hard-coded light color (`#e2e8ee` / `#94a3b8` / `#0f2a3d`) remains in the titlebar block; the three variables are defined in both the `:root` and `[data-theme='dark']` blocks, and dark `--text` is not the old dark-on-dark `#0f2a3d`. This pins the main/develop drift the Tester found during 3c34953d acceptance (main shipped the three hard-coded lines, develop the variables) so it cannot recur.
- Full suite 519 tests pass; `vite build` passes.

## 38. Task Sub-Dimension: Tasks under Tickets, Progress, and the Closure Guard

### The ticket

Ticket 0ae37c3b, "Implement Prototype: Add Task sub-dimension to Tickets — spec". Leaders need to break a large ticket into smaller Tasks that Engineers and AI Agents can complete independently, with progress visible on the ticket and a guard that prevents closing a ticket while Tasks are still open. The local-agent Engineer service claimed the ticket at 19:36, failed twice with "model gave no usable verdict", and stopped by its own two-consecutive-failure rule; Engineer1 took it over on PM escalation (same engineer account, no claim transition needed) and implemented it directly.

### The change

1. **Migration `025_create_tasks.sql`** — new `tasks` table, idempotent: `id` UUID PK, `ticket_id` FK → `tickets(id)` ON DELETE CASCADE, `title`, `status` CHECK `Pending` / `In Progress` / `Completed` defaulting to `Pending`, `sort_order`, `created_by`, `created_at` / `updated_at`. Index `idx_tasks_ticket` on `ticket_id`. Deleting a ticket removes its Tasks through the FK — no application code deletes Tasks on ticket delete. The Task statuses are workflow-independent by design, so the CHECK is safe here (unlike ticket statuses, migration 012).
2. **New `server/tasks.js`** — `listTasks`, `createTask`, `updateTask`, `deleteTask`, following the `tickets.js` structure. Create / edit title / delete are leader-only (403 otherwise); status update is leader or engineer; reads are open to anyone who can read the parent ticket (same `checkProjectScope` as `getTicketDetail`). Title must be non-empty (400), status must be one of the three values (400), PATCH needs at least one field (400); unknown ticket / task are 404 `ticket_not_found` / `task_not_found`. POST returns 201, PATCH 200, DELETE 204; `updated_at` is refreshed on every update; `sort_order` is server-assigned (`COALESCE(MAX(sort_order), -1) + 1` within the ticket, read and inserted in one transaction) and never accepted from the client. Routes in `server/index.js` next to the ticket routes: `GET /api/tickets/:id/tasks`, `POST /api/tickets/:id/tasks`, `PATCH /api/tasks/:taskId`, `DELETE /api/tasks/:taskId`.
3. **Closure guard in `transitionTicket` (`server/tickets.js`)** — after `validateTransitionFor` passes, before the status UPDATE, inside the same transaction: when `sm.isTerminalFor(definition, toStatus)` and `toStatus !== 'cancelled'`, open Tasks (`status <> 'Completed'`, list order) block the move with 409 `tasks_incomplete` and a message naming them (`<N> task(s) still open: <titles, up to 5>, and <M> more`); the blocked attempt writes no history row (ticket a0767724) — the open Tasks travel in the 409 message. `cancelled` stays allowed and non-terminal moves are unaffected. The guard uses the workflow-aware terminal check, not a hardcoded status list, so it covers every workflow; no state machine definition or existing transition changed.
4. **Counts** — `getTicketDetail` and `listTickets` both carry `task_completed` / `task_total` (0/0 when no Tasks), via one aggregate query (`COUNT(*) FILTER (WHERE status = 'Completed') GROUP BY ticket_id`) merged into the rows — never one query per ticket. Client: optional `task_completed?: number; task_total?: number;` on the `Ticket` interface in `src/api.ts`, plus a `Task` interface and `listTasks` / `createTask` / `updateTask` / `deleteTask` client functions.
5. **Ticket Detail Tasks section (`src/TicketDetail.tsx`)** — a "Tasks" card in the rail after "About this ticket": header with "x/y tasks completed" (visible to all readers, "0/0 tasks completed" when empty) plus a progress bar; task rows with title, a status `<select>` (Pending / In Progress / Completed) for leaders and engineers (read-only text for others), and Edit (inline rename) / Delete controls for leaders only; an add-task row (leaders only) that appends the created Task without a page reload. Controls are hidden, not merely disabled, for roles that cannot use them (`user.roles` gating, the same pattern as the rest of the page). The section fetches its own list with `api.listTasks` when the ticket opens. A blocked close needs no new UI: the guard message already surfaces in the existing top-level transition-error banner in `App.tsx`, which shows the API error verbatim. Empty state: "No tasks yet."
6. **Tickets List progress (`src/TicketList.tsx`)** — each row and mobile card shows "n/m" (title attribute "n of m tasks completed") when `task_total > 0`, from the list payload; nothing extra when no Tasks, no extra request per ticket.

### Tests

- `server/tasks.test.js` (new, 12 tests): leader create (201, Pending, sort_order 0), server-assigned incrementing sort_order and list order (a client-sent sort_order is ignored), engineer/reviewer create 403, empty title 400, unknown ticket 404, out-of-scope 403 for an assigned caller, list open to any reader role, leader rename with refreshed `updated_at`, status update by leader and engineer / 403 for other roles, engineer rename 403 even with a status change, title+status in one call, PATCH validation (neither field / invalid status / empty title 400, unknown task 404), leader delete 204 / engineer delete 403 / unknown task 404.
- `server/tickets.test.js` (+5 tests, now 54): guard blocks `deploying → delivered` with open Tasks (409 `tasks_incomplete`, message names the open Tasks, ticket stays put, blocked attempt writes no history row), the message names up to 5 titles then "and N more" (7 open Tasks), delivered allowed once all Tasks are Completed, non-terminal moves and cancel not blocked by open Tasks, counts on list and detail (1/2 and 0/0; completing a Task moves the count to 2/2). The `FakeDb` gains a `tasks` collection, a `seedTask` helper, and handlers for the counts aggregate and the guard query. One fix found while writing the tests: `delivered` is reached from `deploying`, not `pending_deploy` — the first guard test seeded the wrong state and failed with 403 until corrected.
- `server/migrations.test.js` (+1 test, now 38): migration 025 creates the table idempotently, FK with ON DELETE CASCADE, the three-value status CHECK with Pending default, sort_order, created_by, the `idx_tasks_ticket` index, and a header naming ticket 0ae37c3b. The cascade itself is proven at the SQL level (the FK clause); there is no ticket-delete endpoint to exercise it against a live database, and no live database on this machine.
- `server/ticketDetail.test.js` (+4 tests, now 20): the Tasks section (header, progress bar, rows, add-task, empty state, placement after About), the role gating (leader-only create/edit/delete, leader/engineer status, read-only text for others), the api.ts client functions and Ticket counts, and the theme-variable CSS for the progress bar and rows.
- `server/ticketsList.test.js` (+1 test, now 9): "n/m" on rows with Tasks, nothing without, from the list payload, on both the table row and the mobile card.
- `server/monitor.test.js`: no new tests, but its `FakeDb` needed the counts-aggregate handler — `monitor.listStalled` reads through `listTickets`, which now always runs the aggregate query, so 15 monitor tests failed with "unhandled query" until the handler was added (returns no rows; the monitor's tickets have no Tasks, so every row reports 0/0).
- Full suite 543 tests pass (520 baseline + 23 new: tickets +5, tasks +12, migrations +1, ticket detail +4, tickets list +1); `vite build` (tsc + vite) passes.
- Not verified: live browser click-through of the Tasks section (no browser here; the Tester verifies live), and migration 025 against a live PostgreSQL instance (no database on this machine).

## 39. New Ticket Redesign: Guided Fields, a Preview, and a Confirmation

The New ticket page already had the right pieces (title, source, project, workflow, description, PM gate) but it hid how to use them: four fields squeezed into one row so the title got a quarter of the width; Source unexplained; the workflow empty option read as "no selection" while meaning "use the default"; the description a bare textarea with only a placeholder for guidance; nothing marked what is required; the PM gate a disabled button plus grey text; and the submit landed on a bare notice line (then jumped straight to the detail page). This redesign fixes the presentation, not the creation rules: the same POST, the same server validation, the same states.

The form is now guided. Title gets the full width, in a larger input, marked required; Goal is required too ("what outcome do you want?"), Scope ("what is in, what is out?") and Done when ("how do we know it is done?") are optional. The three description fields compose into one description on submit — "Goal: …\n\nScope: …\n\nDone when: …", only the filled parts, in that order — and a live preview ("HOW THE DESCRIPTION WILL READ") shows the composed text as soon as any of the three is filled, so the PM sees exactly what the Leader will decompose from. Source is two radio cards that say what each choice means (Project: planned work, enters at Requirement, the Leader decomposes it; On-call: something found on duty — an incident, a breakage, an urgent fix) instead of an unexplained dropdown. Project and Workflow share one row; the workflow empty option is renamed "Use the project's default workflow" (the old "Project's chosen workflow" / "Built-in flow (14 states)" split read as two different meanings for one choice), and a hint line names the chosen workflow — "the project's chosen workflow is Prototype flow" — or the built-in flow when the ticket is uncategorized or the project chose none. The submit validates inline before posting: an empty title or goal shows its message under the field ("Give the ticket a title — it is what every role sees first." / "Say what the goal is — the Leader decomposes from this.") and the field gets a red border; typing clears the message. The PM gate is a visible amber notice above the card ("Only the PM can create tickets. Ask the project PM to open this ticket…"), not grey text; the submit stays disabled for non-PM accounts. On success the submit lands on a green confirmation that says where the ticket is and what happens next — "Ticket created — <title>. It opens in <start state> on the <workflow> workflow, under <project>. The Leader will decompose it from there." — with "Open the ticket" (goes to the detail page) and "Create another" (a fresh form; source, project and workflow stay as they were).

Unchanged on purpose: the title bar ("Tickets / New ticket" + Refresh), the sidebar, routing, the POST payload (title, composed description, source, project_id, workflow_id), server validation, the workflow list rule (usable workflows only — this project's or global ones), and the PM-only creation rule. The prototype's "I hold the PM role" checkbox is a preview device only — it is not implemented; the real page uses the signed-in user's actual roles, as before. The prototype's before/after toggle is likewise not implemented. English-only.

### No migration

No schema change: the description is composed client-side from fields the server already stores as one string. No migration was added for this ticket.

### Frontend

- `src/helpers.ts`: the pure form helpers — `composeTicketDescription` (only the filled parts, Goal / Scope / Done when, blank line between parts, each part trimmed), `validateNewTicket` (one message per missing field, keyed by field), `chosenWorkflowLabel` (the project's chosen workflow by name, else the built-in flow). As with the earlier view helpers, the server tests require this module directly and exercise the exact code the component runs.
- `src/NewTicketForm.tsx`: the guided form (full-width big title input, Goal / Scope / Done-when textareas, live preview, radio-card source, Project + Workflow in one row with the renamed empty option and the chosen-workflow hint, inline errors with `.err` / `.bad`, the non-PM `.notice`, the submit gated on the PM role) and the `.success` confirmation panel (`CreatedTicketSummary`: id, title, workflow name, start-state label, project name). The old single description textarea and the "Create ticket (PM only)" button are gone.
- `src/App.tsx`: holds the three guided fields and the per-field errors; `handleCreate` validates inline first (no POST when title or goal is missing), composes the description, and on success sets the confirmation summary (workflow name from the created ticket's resolved `workflow_id`, "Built-in flow (14 states)" when null; start-state label via `stateLabelFor`, which falls back to the built-in labels) instead of navigating to the detail page; `handleOpenCreated` opens the detail page (return view: All tickets list) and `handleCreateAnother` resets to a fresh form.
- `src/index.css`: `input[type="text"].big`, `.radiocards` / `.radiocard` (selected: `var(--text)` border, `var(--hover-bg)` background — a stronger selected background would drop the dark muted description to 3.70:1), `.notice` (amber tints), `.success` (green tints), `.preview`, `.err` / `.err.show` / `input.bad, textarea.bad` (error text reuses the `--tint-red-text` precedent from `.section-error`; the red input border is a border, not text, so `var(--error)` is fine there), radio cards collapse to one column at ≤720px.

### Tests

- `server/newTicketRedesign.test.js` (11 items, new file): the description composes in order with blank lines, trims and skips empty parts, is empty when nothing is filled; validation requires title and goal with the exact messages shown (whitespace-only counts as missing) and passes when filled; the chosen-workflow hint names the project's workflow, else the built-in flow (no project, no chosen workflow, unknown project); the component renders the guided fields, the preview, the radio-card source and the renamed empty option, with the old description field and "Create ticket (PM only)" gone; the non-PM notice and the PM-gated submit; the success panel with Open the ticket / Create another; App validates before posting and shows the confirmation instead of navigating (handleCreate no longer jumps to detail or sets the old notice); a successful create clears the guided fields but keeps source, project and workflow for the next ticket (review return, see below); and the stylesheet carries the new classes in theme variables (no hard-coded hex in the new rules).
- Full suite 592 tests pass (583 at first submission + 8 Admin Overview + 1 review-return test); `vite build` (tsc + vite) passes.
- Not verified: live browser click-through of the new form (no browser here; the Tester verifies live — the guided fields, preview, radio cards, inline errors, non-PM notice, and the confirmation panel with both buttons, in both themes and at ~390px).

### Review return (2026-11-25)

The Reviewer returned the first submission (commit b2587aa) on one item: `handleCreate` cleared all six fields on success, including `setNewProjectId('')` and `setNewWorkflowId('')`, so "Create another" reopened the form as Uncategorized with the default workflow — contradicting the prototype (which resets only created / title / goal / scope / done), this chapter, and the `handleCreateAnother` comment. Fixed in the follow-up commit: the two resets are removed from `handleCreate` (source was already kept), so Create another now reopens the form on the same source, project and workflow with the four guided fields cleared; a new test pins exactly that (clears title / goal / scope / done, keeps source / project / workflow, and Create another touches nothing but the confirmation). The same commit corrects two optimistic contrast numbers in the CSS comment above the new rules: the red input border in Dark theme is 5.99:1 (was "~7:1") and the selected radio-card description in Light theme is 4.96:1 (was "~5.1:1"); both still clear the bar, only the comments were imprecise. Everything else was verified as submitted.

## 40. Ticket Sequencing and File-Overlap Prevention: depends_on and files

Relay had a one-ticket-at-a-time rule per agent, but Engineer1 and Engineer2 are different agents, so they could each hold a ticket in parallel and collide on the same file — and a ticket whose predecessor was not done could be claimed anyway. The ParallACT paper (UT Austin, arXiv:2611.00314) measured two coding agents on one shared codebase at 62% success for non-conflicting parallel tasks but only 16% for conflicting ones, and found that merely telling agents about each other does not help. The fix is structural (the system prevents the conflict), not agent-to-agent coordination: the Leader declares each ticket's plan, and Relay enforces it at claim time.

The plan is two arrays on the ticket (migration 026): `depends_on` (UUID[] — the ticket ids this ticket depends on; empty means no dependency) and `files` (TEXT[] — the repo-relative paths this ticket will touch, e.g. `["src/index.css", "src/TicketList.tsx"]`; empty means no file constraint). Both default to an empty array, so existing tickets carry no constraint. The lists are estimates declared by the Leader at decomposition time; the claim-time check is best-effort against those lists, not a guarantee against an Engineer discovering extra files mid-work.

### API

- Creating a ticket (`POST /api/tickets`) accepts `depends_on` and `files`. Both are optional; entries are trimmed and de-duplicated. A `depends_on` entry must be a UUID (the column is UUID[] — a non-UUID would fail the INSERT in Postgres, so it is a 400 here instead); a `files` entry must be a non-empty string. Invalid shapes are 400, not a database error. A dependency id that does not exist is accepted at creation — it blocks at claim time (see below), which makes a bad id visible instead of silent.
- `PATCH /api/tickets/:id/plan` lets the Leader set or adjust the plan after creation. Leader-only; the ticket must exist and not be terminal (a delivered ticket's plan is history). A field left out keeps its current value; null clears it. No transition row is written: this is not a state change, the same way creating a Task writes no transition row. Verified (ticket a0767724): the PATCH also works on an `in_dev` ticket — the only status check is the terminal one.
- Claiming (`POST /api/tickets/:id/claim`, `claimTicket` in `server/tickets.js`) enforces the plan after the existing role/assignee checks and before the owner is written, inside the same FOR UPDATE transaction, so the check and the claim cannot race:
  - Dependency check: every ticket in `depends_on` must be in a terminal state of its own workflow (ticket 491ccf87). A dependency is satisfied only by a terminal state — `delivered` in the built-in flow, `reported` or `false_positive` in Red Team Operations — read off the workflow definition's `is_terminal` flags (`isTerminalFor` in `server/stateMachine.js`); `cancelled` is terminal in every workflow even when unlisted. No workflow's state names are hardcoded in the check. A dependency that does not exist is unmet (it can never reach a terminal state). Otherwise the claim is rejected 403 `dependency_unmet`, naming the blocking ticket(s) with their short ids and statuses.
  - File-overlap check: the ticket's `files` must not overlap with the files of any ticket currently in an in-progress state (`in_dev`, `in_review`, `in_test`). Otherwise the claim is rejected 403 `file_conflict`, naming the conflicting ticket(s) and the overlapping file(s).
  - Both rejections are human-readable (`Cannot claim yet: depends on … — not in a terminal state.` / `Cannot claim yet: … overlaps with … .`) and carry a structured `blocking` array in the response, so an API caller can see which tickets and files stand in the way without parsing the message. The check is shared with the list paths through `findClaimBlock` (pure) plus `loadClaimBlockInputs` (three queries no matter how many tickets: dependency rows, their workflows' terminal states, then in-progress tickets with their files) — the list never fires one query per ticket, and `attachClaimBlocks` skips the queries entirely when no row carries a dependency or a file list.
  - The same check also runs on a pickup through `POST /api/tickets/:id/transitions` (ticket 09495bf3): `transitionTicket` enforces `findClaimBlock` for every transition whose rule kind is `pickup` (dev, review, test and deploy pickups, built-in or custom), after validation passes and before the status UPDATE, inside the same FOR UPDATE transaction — a blocked pickup is refused with the same 403 `dependency_unmet` / `file_conflict` and `blocking` array (the route forwards `blocking`, the same spread the claim route has), and writes no history row (ticket a0767724). Non-pickup transitions are unaffected, and the claim endpoint is unchanged.
  - The same pickup also enforces the already-assigned check (ticket c6c5a61f): `transitionTicket` refuses a pickup when `assignee_id` is set and differs from the caller, with 409 `already_assigned` (`This ticket already has an owner.`), the same error code and message as the claim endpoint — and changes neither the assignee nor the status, and writes no history row (ticket a0767724). The check runs next to the claim-block guard, after the closure guard and before the ownership selection and the status UPDATE, inside the same FOR UPDATE transaction, for every transition whose rule kind is `pickup` (dev, review, test and deploy pickups, built-in or custom). An unassigned ticket may be picked up by any eligible actor, and the same actor may pick up their own claimed ticket (claim in place, then the transitions pickup); a stricter rule would break that flow. The same-account case is out of scope: the chat-side Engineer and the Engineer service share the engineer account, so the platform cannot distinguish them — the guard there is process (never chain claim and transition without checking the claim result; a 409 means stop). Non-pickup transitions are unaffected, and the claim endpoint is unchanged.

### UI

The blocked reason is shown where a claim would be attempted, not after it fails. The list, the queue and the detail all carry `claim_blocked` (null when sequencing and files do not block the ticket) on every ticket row:

- The Tickets list (`src/TicketList.tsx`): the Next-step column shows the blocked reason in place of the next step, so the queue shows why a ticket is waiting instead of a claim that would be refused. The ticket stays in the queue — it is unclaimable until its dependencies have reached a terminal state and no in-progress ticket overlaps its files, not hidden.
- The ticket detail (`src/TicketDetail.tsx`, `src/App.tsx`): when the caller holds the claiming role but the ticket is blocked, the Claim button stays hidden and an amber notice shows the reason ("It stays in the queue until then."). When the caller does not hold the claiming role, no notice is shown — the block is only their business when they could otherwise claim. A pickup through the transitions endpoint that is refused the same way re-renders the same notice: the move handler reloads the detail, so `claim_blocked` shows the reason (ticket 09495bf3; `ApiError` in `src/api.ts` carries the structured `blocking` array from the 403 response).
- The API types (`src/api.ts`): `Ticket` carries `depends_on`, `files` and `claim_blocked` (all optional, so older payloads still type-check).

### Leader operating rules

When the Leader decomposes a requirement into sub-tasks, it must set `depends_on` and `files` on each sub-task: sub-tasks whose file lists do not overlap may run in parallel; sub-tasks that overlap must be sequential — the later one `depends_on` the earlier one. This is required in two places, so it shows up wherever the Leader reads its rules: the `decomposing` responsibilities in `server/workflows.js` (rendered in the onboarding document's "What you own in this flow" and in the project prompt bundle's per-role section) and a new standing rule `leader-decomposition-plan` in `server/operatingRules.js` (rendered in the project prompt bundle and served by `GET /api/operating-rules`, which the duty agents re-read every 12 hours). The five work-mode bullets are unchanged.

### PM dispatch (process note, no code change)

The PM's hourly queue check should also skip notifying Engineers about tickets whose dependencies are unmet or whose files overlap with in-progress work, so Engineers are not asked to claim a ticket the API will reject. The API enforcement above remains the authoritative check — the dispatch skip is only a courtesy, and a ticket that becomes claimable again is notified on the next check.

### No new status

Out of scope, deliberately: there is no `blocked` or `locked` state. A blocked ticket stays in `pending_dev` and is simply unclaimable until its dependencies have reached a terminal state and no in-progress ticket overlaps its files. No change to the one-ticket-at-a-time rule. No cycle detection on `depends_on`: a cycle (or a self-dependency) blocks forever with the reason visible in the UI — the Leader must fix the plan, not the claim check.

### Tests

- `server/tickets.test.js` (6 items, ticket d9f355b4): creating a ticket stores `depends_on` and `files` (trimmed, de-duplicated) and defaults both to empty; bad plan shapes are 400; claiming with an unmet dependency is 403 `dependency_unmet` naming the blocking ticket (and a missing dependency blocks the same way), and succeeds once the dependency has reached a terminal state; claiming with files overlapping an in-progress ticket is 403 `file_conflict` naming the ticket and the overlapping files only, and succeeds once the other ticket is delivered; the Leader updates the plan (including a partial update that keeps the other field, and null clearing a field), while other roles are 403, bad shapes are 400, a missing ticket is 404 and a delivered ticket is 403; the queue, the list and the detail all carry `claim_blocked` for a blocked ticket and null for a clean one.
- `server/tickets.test.js` (1 item, ticket 491ccf87): a dependency in `reported` or `false_positive` (Red Team Operations terminal states) satisfies the claim, `cancelled` satisfies it in any workflow even when unlisted, a dependency in a non-terminal state (`executing`) is refused 403 `dependency_unmet` naming the ticket and its status, and a dependency whose workflow row is gone falls back to the built-in definition.
- `server/tickets.test.js` (7 items, ticket 09495bf3): a transitions-endpoint pickup of a dependency-blocked ticket is 403 `dependency_unmet` with the `blocking` array (and a missing dependency blocks the same way, status `missing`), and succeeds once the dependency is delivered; a file-conflicting pickup is 403 `file_conflict` with the `blocking` array, and succeeds once the other ticket is delivered; a legal pickup still works for every pickup kind (dev, review, test, deploy); the block applies to the review, test and deploy pickups too; non-pickup transitions (forward moves, cancel) on a blocked ticket still work — the check is pickup-only; a rejected pickup writes no history row (ticket a0767724); and the transitions route forwards the `blocking` array, the same shape as the claim route.
- `server/tickets.test.js` (5 items, ticket c6c5a61f): a pickup on a ticket assigned to a different agent is 409 `already_assigned` with the message `This ticket already has an owner.`, the status and assignee unchanged and no history row written; a pickup on an unassigned ticket still works; the same actor may pick up their own claimed ticket (claim in place, then the transitions pickup); the check applies to the review, test and deploy pickups and to a custom-workflow pickup (and the same worker may pick up their own custom ticket); a blocked pickup does not change the assignee even when the request carries a handoff.
- `server/migrations.test.js` (1 item): migration 026 adds both columns idempotently with empty defaults.
- Full suite 619 tests pass (618 baseline + 1 new); `vite build` (tsc + vite) passes.
- Not verified: live browser click-through of the blocked notice on the detail page and the blocked reason in the list (no browser here; the Tester verifies live — a blocked ticket in the queue, its detail page, and the claim attempt from the UI, in both themes).

## 41. Backend Restart after a Crash: Crash Propagation to systemd

On 2026-11-27 at 14:22 (America/Phoenix) the Relay backend node process died. nodemon reported the crash and waited for a file change instead of restarting, so the backend stayed down: `/api/health` and all ticket status queries returned HTTP 500 for about 36 minutes (14:22-14:58) while the Vite frontend kept returning 200. The Tester manually restarted `relay.service` on Dylan's instruction; health returned 200 on both :80 and :3000. The exact crash error never reached the journal — the only line at the crash time was nodemon's `[nodemon] app crashed - waiting for file changes before starting...`, with no error or stack trace — so the crash cause is unknown. OOM was ruled out and the database was normal. Finding the root cause is a separate ticket; this chapter is only about recovering automatically.

The systemd unit already had the restart policy. `relay.service` (on dylannet-2, `/etc/systemd/system/relay.service`) already carried `Restart=always` and `RestartSec=5` before this ticket. The policy was not the gap: the supervised process is `npm run dev` (concurrently running vite and nodemon), and when the backend crashed, nodemon stayed alive waiting for a file change, concurrently kept running vite, and npm never exited — so systemd saw a running service and had nothing to restart. Adding another Restart policy would not have changed anything.

The fix is to make the crash propagate out of the process tree. The dev script is now `concurrently --kill-others-on-fail "vite" "nodemon --exitcrash server/index.js"`:

- `nodemon --exitcrash`: nodemon exits (with the app's exit code) when the backend crashes, instead of waiting for a file change.
- `concurrently --kill-others-on-fail`: when nodemon exits with a non-zero code, concurrently kills the vite process and exits with a non-zero code, so the npm process ends.
- systemd `Restart=always` then restarts the service (5s delay) and the backend listens again; `/api/health` returns 200.

Verification (crash-chain repro, no live database needed): a dummy app that throws after one second, run under the new flags, exits code 1 in about 2 seconds with concurrently killing the other process; under the old flags the same crash prints `app crashed - waiting for file changes before starting...` and hangs until killed — the exact 2026-11-27 behaviour. The flags are nailed in place by a repo-guard test (`server/repoGuard.test.js`: the dev script must contain `--exitcrash` and `--kill-others-on-fail`).

The crash output, nodemon's crash line, and systemd's `Main process exited` + `Started Relay` lines all land in `journalctl -u relay.service`, so the next crash is observable there. One honest limit: the 2026-11-27 crash printed no error or stack at all — a silent exit still produces the systemd exit and restart record, but there is no guarantee a stack trace appears for every crash type; the restart itself is what is now guaranteed, not the diagnosis.

Scope notes: the frontend and the database were not touched. `Startup.sh` / `Startup.bat` start the same `npm run dev`, so they inherit the flags. A persistent startup failure (for example a bad deploy that crashes on every start) still stops after systemd's default start limit (5 restarts in 10 seconds) until someone restarts the service by hand — that is the correct behaviour for a failure that will not heal itself, not a silent hang.

### Production build (ticket b5149295, 2026-12-08)

The live service no longer runs `npm run dev`. Since the production-build switch (2026-12-08, Dylan's decision), systemd `relay.service` runs only the backend (`ExecStart=/usr/bin/node server/index.js`; unit checked in at `deploy/systemd/relay.service`, live at `/etc/systemd/system/relay.service`). The crash-propagation chain above (nodemon `--exitcrash` + concurrently `--kill-others-on-fail`) is now a local-development mechanism only: `npm run dev` still has those flags (nailed by the repo-guard test), but the live service has no nodemon, no concurrently, and no Vite. If the backend crashes now, the node process exits and systemd restarts it (`Restart=always`, `RestartSec=5`, unchanged). The journal still records the exit and restart lines (`journalctl -u relay.service`).

VM-level settings recorded here (not in the repo): `/home/opc` is `711` and `/home/opc/relay` is `2711` (setgid + 711 — traverse only, no listing); `.env` stays `600`; `dist/` is `2755` with SELinux context `httpd_sys_content_t` (persisted with `semanage fcontext`; a rebuild's new files inherit it — verified by the 2026-12-08 rebuild and a file-creation check). The firewall has `:3000` closed (permanent); `:80`, SSH, `3001`, `3002`, `3003`, `5050`, `8080` unchanged. The 3-hour auto-update (`deploy/relay-auto-update.sh`, the source of truth) pulls main, runs `npm run build`, and restarts the backend; its frontend check hits nginx on `:80`.

### Tests

- `server/repoGuard.test.js` (1 item, ticket df187520): the dev script contains `--exitcrash` and `--kill-others-on-fail`.
- Full suite 620 tests pass (619 baseline + 1 new); `vite build` (tsc + vite) passes.
- Not verified: the live kill test — killing the backend on dylannet-2 and watching it come back, twice in a row. The fix reaches live through the normal deploy (develop → main → the 3-hour auto-update); the Tester verifies the kill test live after deployment. The live `package.json` was not touched by hand — the live directory is deployer-only.

## 42. Leader Return from Pending Dev, and No History Row for Rejected Transitions

Ticket a0767724, "Allow Leader to return a pending_dev ticket to decomposing (Leader-only), and stop recording rejected transitions in history". Dylan decided option (A)+(D) together: add the return transition, and stop writing history rows for rejected transitions — the two land together, never the second alone.

### The problem

A Leader who spotted a bad plan or handoff on a `pending_dev` ticket had no way back to `decomposing`: the Default workflow has no `pending_dev → decomposing` transition. The only path was to send the two 403 transitions the state machine already refuses and rely on the undocumented behaviour that rejected attempts were still written to history — leaving a record that reads like an error. And every rejected attempt (wrong role, illegal transition, missing reason, blocked pickup, open Tasks) left a `rejected` row in the history, so a ticket's history mixed real work with refused attempts.

### The change

1. **New transition `pending_dev → decomposing`, Leader-only, kind `return`, reason required** (`server/stateMachine.js`): the Leader sends the ticket back with a reason, corrects the plan and handoff while it sits in `decomposing`, and re-submits it through the existing `decomposing → pending_dev` path. The history then shows a clean round trip with reasons. The transition sits in the `TRANSITIONS` array right after the `pending_dev → in_dev` pickup, so `builtinRolesFor` still maps `pending_dev` to `engineer` (the first outgoing transition per state decides the map) and the pickup is unaffected. The legal-transition table grows from 20 to 21 (20 explicit + cancel).
2. **Ownership: the return unassigns the ticket** (`server/tickets.js`, `nextOwnership` default branch): `assignee_id` becomes null, `developer_id` is carried over unchanged (null for a ticket no engineer has picked up yet). Decomposing is owned by whoever claims it, not by the engineer who held the ticket — the same model as the `requirement → decomposing` pickup, which also claims in place. No code was added for this: the return falls through to the existing default branch, and the choice is documented in the code comment. The Leader re-submits the ticket without needing to be its assignee: the plan PATCH checks only the leader role, and `decomposing → pending_dev` does not check assignee either.
3. **The roles-map override must not rewrite the return** (`server/stateMachine.js`, `effectiveTransitionRole`): the map names the role responsible for a state, and that role replaces the transition's built-in role — but only for the transitions the state's owner performs. A transition performed by a different role keeps its own role. This is the first exception to the "one responsible role per state" model (Ch. 15): `pending_dev` is picked up by an engineer but sent back by the Leader. The reference is the BUILTIN roles map, not the definition's own map — comparing against the definition's own map would mistake a custom workflow's override for an intrinsic role (the `seedActiveWorkflow('proj-1', {pending_dev: {role: 'tester'}})` test in `tickets.test.js` pins this). The helper is used in all three places that resolve an effective role: `validateTransitionFor`, `allowedTransitionsFor`, and `attachNextTransitions` in `server/tickets.js` — so the Leader sees the return as their next step from `pending_dev`, and the engineer still sees the pickup claim.
4. **`normalizeDefinition` keeps a backward transition's role** (`server/workflows.js`): a `return` / `backward` transition's role is set by the workflow designer and kept as passed in; other kinds are still re-derived from the roles map. Without this, creating a workflow from the built-in defaults, or an admin editing the Default workflow in the editor, would silently re-derive the return's role to `engineer` and break the feature. Tradeoff, documented in the code and Ch. 15: reassigning a state's owner no longer changes who may return work from that state.
5. **Rejected transitions write no history row** (`server/tickets.js`, `transitionTicket`): the three rejected-row INSERTs are removed — validation failures (400 reason/handoff, 403 wrong role / illegal transition / self-work / out-of-scope / terminal), the closure guard (409 `tasks_incomplete`), and the claim-block guard (403 `dependency_unmet` / `file_conflict`). A rejected attempt returns the error without a `transition` field; only successful transitions append history. The routes already forward only `{error, message, blocking?}` on failure, and the UI reads `res.transition` only on success, so nothing breaks when the field is absent. The rejected-READ audit (a `rejected` row for a cross-scope read, in a different function) is untouched: it is not a transition, and the decision names only the three `transitionTicket` sites.
6. **09495bf3 rework, folded in**: the claim-block guard itself (D1) stays — only its audit row goes. This ticket replaces 09495bf3's D1 audit row; the Leader notes that in the plan.
7. **Migration 031** (`db/migrations/031_add_pending_dev_to_decomposing.sql`): inserts the same transition object into the stored Default workflow row's `transitions` array, in the same position as the code (right after the `pending_dev → in_dev` pickup, via `jsonb_insert` anchored on that pickup), so the stored row still matches the built-in definition exactly (`isBuiltinDefinition` compares the array in order). Idempotent: the UPDATE only runs when the row exists, the pickup is present, and the return is not already there. Ticket 46af7899 also planned a 031 migration; this ticket takes 031, and 46af7899 becomes 032.
8. **Claim-block re-evaluation needs no code**: `findClaimBlock` reads live state at claim/pickup time, so a plan edited in `decomposing` is automatically reflected at the next pickup — proven by test (see below).
9. **Plan PATCH on `in_dev`, verified not changed**: `updateTicketPlan` only refuses a terminal ticket (and a non-Leader), so the PATCH works on an `in_dev` ticket — proven by test and documented in the README and Ch. 12. No behaviour was changed, only verified and documented.

### Tests

- `server/stateMachine.test.js` (+1 test, now 22): the override does not rewrite a transition performed by a different role — with `pending_dev` overridden to tester, the Leader's return still works and the tester may not take it; without overrides the return is Leader-only and reason-required. The `LEGAL` list gains the new transition; `legalTransitions` is now 21; `allowedTransitions` shows the Leader `decomposing` and the engineer `in_dev` from `pending_dev`.
- `server/tickets.test.js` (+4 tests, now 86): the Leader round trip (return with a reason, unassigned in `decomposing`, plan edit, re-submit, clean applied-only history, correct next steps for Leader and engineer; a non-Leader is refused with no row); returning to `pending_dev` re-runs the claim-block checks (a dependency added in `decomposing` blocks the next pickup on both the transitions and the claim endpoints, and the pickup works once the dependency is delivered); a `file_conflict` pickup refusal writes no history row; the plan PATCH works on an `in_dev` ticket and writes no transition row. The eight pre-existing tests that asserted rejected rows now assert the opposite (history length unchanged, no `transition` field): illegal transition, self-work, wrong role, missing handoff, blocked pickup (09495bf3), cross-project, flow A, closure guard; the guest test asserts the same.
- `server/workflows.test.js` (+1 test, now 33): creating a workflow from the built-in definition keeps the return with the Leader, and a roles-only update reassigning `pending_dev` to tester moves the pickup but keeps the return with the Leader.
- `server/migrations.test.js` (+1 test, now 46): migration 031 targets the Default row, inserts the return in position (not appended), is Leader-only kind `return` with a required reason, and the inserted object equals the built-in transition exactly. The 013 seed test now compares against the built-in transitions minus the 031 row (the seed predates it).
- Full suite 706 tests pass (699 baseline + 7 new); `vite build` (tsc + vite) passes.
- Migration verified on a VM scratch database (ticket 16763904's pattern): a temporary Postgres container applied 001→031 twice; after both runs the Default row's transitions are 19, contain exactly one `pending_dev → decomposing` row at the same position as the code, and the full array is identical (order-sensitive) to `BUILTIN_DEFINITION.transitions`. The scratch container and files were deleted; the live database was untouched.
- Not verified: live browser click-through of the Leader's return from the ticket detail page (no browser here; the Tester verifies live — a `pending_dev` ticket, the Leader's return button, the corrected plan, and the re-submit, in both themes).

---

## 43. Developer ID on the Stored Default Workflow: Pickup, Self-Check, Return, and Backfill

Ticket b6fdf0c2, "developer_id never recorded for tickets on the stored Default workflow (self-check dead, returns go to queue)".

### The problem

Observed on live (2026-12-06): five tickets had `developer_id` NULL even though each had a successful pickup by the engineer account (`02a03e0c`): a0767724, 38a0ed30, 09495bf3, e21dda61, 8594dd73. Root cause: `transitionTicket` (`server/tickets.js`) treated any ticket with a `workflow_id` as custom (`const isCustom = !!ticket.workflow_id`). Every Relay ticket carries the stored Default workflow id, so all of them took `nextOwnershipForCustom`, whose pickup branch returns `developerId: ticket.developer_id || null` — it never records the actor. The built-in `nextOwnership`, which sets the developer on a `pending_dev → in_dev` pickup and returns a rework ticket to its developer, only ran when `workflow_id` was NULL. `claimTicket` also never set `developer_id`. Two consequences: (1) the self-check never fired for Default-workflow tickets — the `self_work` refusal requires a non-null `developer_id`, so an engineer could review, test, or deploy their own work without the platform refusing; (2) a returned ticket degraded to unassigned (`in_dev`, assignee null) and went back to the queue instead of to its developer.

### The change

1. **Ownership discriminator (D1)** (`server/tickets.js`, `transitionTicket`): `isCustom` is split. It stays `!!ticket.workflow_id` for the roles map (unchanged — the roles map stays the authority for who may act). Ownership gets a separate discriminator, `const useBuiltinOwnership = workflows.isBuiltinDefinition(resolved.definition)` (`server/workflows.js`, a semantic compare of states + transitions against the built-in definition, ignoring roles; already exported, no `workflows.js` change needed). The ownership selection becomes `useBuiltinOwnership ? nextOwnership(...) : nextOwnershipForCustom(...)`. `isBuiltinDefinition` returns true when `workflow_id` is NULL (the definition *is* the built-in one) and when a stored workflow's definition matches the built-in one — so the NULL case keeps its existing behavior, the stored Default (plus any project workflow created with the built-in shape) now gets built-in ownership. The discriminator is semantic, not row identity (`name='Default' AND project_id IS NULL`): a project workflow created with the built-in shape behaves exactly like the built-in flow, so it should get the built-in ownership too; the identity check would miss it.
2. **Custom path unchanged**: `nextOwnershipForCustom` keeps `developerId: ticket.developer_id || null`. The developer is not recorded in the custom path even when the workflow has a single developer-like role — there is no canonical developer role in a custom workflow (Ch. 15: "no single developer role"). If a custom workflow needs developer tracking, that is a separate design decision (a new ticket).
3. **Drift case, documented not fixed**: if an admin edits the Default workflow via the editor, its definition stops matching the built-in one and the ticket falls to the custom path (developer not recorded, returns unassigned). That drift is already detected by `isBuiltinDefinition` elsewhere; do not "fix" it here by matching on the workflow's name.
4. **In-place claim records the developer (D2)** (`server/tickets.js`, `claimTicket`): when the ticket's workflow is the Default definition (same `isBuiltinDefinition` check) AND the claimed state is a development state (`pending_dev` or `in_dev`), the UPDATE also sets `developer_id = actor`. For review / test / deploy states (`pending_review`, `pending_test`, `pending_deploy`, `in_review`, `in_test`, `deploying`) it is not recorded (the claimer is the reviewer / tester / deployer, not the developer). For `decomposing` / `requirement` claims (the Leader) it is not recorded. For custom workflows `developer_id` is untouched. For an `in_dev` reclaim (an unassigned `in_dev` ticket claimed in place), the claimer is doing the rework now, so `developer_id` becomes the claimer, overwriting a stale value — consistent with D1 (the transitions pickup overwrites `developer_id` with the pickup actor). No change to `claimTicket`'s roleMap logic or to its checks (role, self-check, already_assigned, onboarding gate, claim-block) — only the UPDATE gains `developer_id` for the development-state claims above. The local-agent flow claims in place first and the transitions pickup may not follow (or may be blocked by the claim-block), so without this the ticket would keep `developer_id` NULL even though someone is doing the development work.
5. **Return flow restored (D4)**: the fix restores the designed return (the built-in `nextOwnership` return branch: `rule.kind === 'return' && to === 'in_dev'` → `assigneeId = developerId`). After the fix, a ticket returned for rework is assigned to its developer, not unassigned to the queue — the developer resumes directly, no re-claim needed (the ticket is already theirs). The Leader's return (`pending_dev → decomposing`) still falls to the default branch (unassigned, back to the Leader's queue) — unchanged; only a return *to* `in_dev` goes to the developer. Verified: the local-agent Engineer flow does not require a claim for an already-assigned `in_dev` ticket — `run_engineer_cycle` first resumes its own `in_dev` tickets (`_resume_mine`: assignee is me, oldest first) and only claims from the queue when it holds none, and manual mode works an `in_dev` ticket directly — so no local-agent change is needed.
6. **Backfill (D3)** (`db/migrations/033_backfill_tickets_developer_id.sql`): sets `developer_id` for Default-workflow tickets with `developer_id` NULL, from the transition history (the latest applied development pickup). The three pickup row shapes: the transitions pickup (`pending_dev → in_dev`) and the in-place claims (`pending_dev → pending_dev`, `in_dev → in_dev`, reason 'Claimed from the queue'), with an `actor_role = 'engineer'` filter (excludes in-place claims on review / test / deploy states). Latest wins; no pickup → leave NULL; custom workflows untouched (the `workflow_id IN (SELECT id FROM workflows WHERE name = 'Default' AND project_id IS NULL)` filter). `developer_id` is TEXT with no FK to users (`001_create_tickets.sql:17`), so a deleted actor's id is harmless — no EXISTS guard needed. Idempotent (only NULL rows). 032 is reserved for ticket 46af7899; this is 033 per the decomposition.

### Tests

- `server/tickets.test.js` (+4 tests, now 90): a stored-Default ticket records `developer_id` on a transitions pickup, a ticket with no workflow keeps the built-in ownership, and a Prototype-flow pickup does not record it; the self-check refuses the developer on claim and on transition into review, and on claims into test and deploy (driving one ticket through to `pending_deploy`, asserting each refusal); a return assigns back to the developer on the Default flow and hands off unassigned on a custom flow (a small `REVIEW_FLOW` fixture with a `checking → doing` return); an in-place claim on `pending_dev` records the developer, on `pending_review` it does not, an `in_dev` reclaim overwrites a stale developer, and a custom-workflow claim does not record one. The FakeDb claim handler mirrors the new UPDATE (sets `developer_id` when the SQL includes it).
- `server/migrations.test.js` (+1 test, now 47): migration 033 updates `developer_id` from the transition history, covers all three pickup shapes, filters on applied + engineer, takes the latest pickup, touches only NULL rows, and targets only the stored Default workflow.
- `server/workflows.test.js` (unchanged, 33): `isBuiltinDefinition` was already covered (built-in matches, a role override still matches, a different flow does not, null does not) — the discriminator function needed no new test, only its use in `tickets.js`.
- Full suite 711 tests pass (706 baseline + 5 new); `vite build` (tsc + vite) passes.
- Migration verified on a VM scratch database: a fresh database applied 001→032, the seed covered all nine cases (claim + pickup, reclaim only, reviewer claim ignored + pickup, reviewer claim only, two pickups with latest winning, already-set untouched, custom workflow, no pickup, rejected-only) — 033 set exactly the expected `developer_id` for each, left the rest NULL, and a second run changed nothing. The scratch database was deleted; the live database was untouched.
- Live scope (read-only check, 2026-12-06): the five known tickets all still have `developer_id` NULL and each resolves to the engineer account (`02a03e0c`) under the backfill query; across live, 97 Default-workflow tickets have NULL `developer_id`, of which 91 have a development pickup in history (033 will set them) and 6 have none (stay NULL). The backfill runs automatically when the deployment restarts the server.
- Not verified: live browser click-through of a returned ticket landing on its developer, and of the self-check refusing the developer in the UI (no browser here; the Tester verifies live).


## 44. YouTube Video Production Project: Dedicated Workflow

Dylan's decision (2026-12-10, ticket c6bf9e9a): a new Relay project, "YouTube Video Production", with a dedicated 7-state workflow. The videos are the project's tickets; all video material comes from images found online, assembled by the video_producer — there is no live filming step at all. An earlier ticket (255293a4) wrongly included a filming state and was cancelled; the "filming by Dylan" note is void.

### The project

- **Name:** "YouTube Video Production". **Type:** external, so the six roles are auto-provisioned as agents with API keys (ch. 18 pattern: `createAgentTx` + onboarding document + prompt bundle, one transaction). Internal would create zero agents — do not use internal.
- **The six roles:** the project works with six YouTube roles, but only two of them (`video_producer`, `reviewer`) are platform roles. The other four are mapped to existing platform roles (Leader's decision, 2026-12-10, option (a)): topic planning, script writing, thumbnail design and publishing are existing capabilities — pm plans, engineer produces the written artifact, ui_ux does visual design, deployer delivers — so no platform ticket was opened to add them. `video_producer` needed a new role (ticket de601e61) because video production is a genuinely new capability no existing role does. The workflow JSON below uses platform roles only; `validateWorkflowDefinition` rejects any other role with `invalid_roles` (`server/workflows.js:203-204`, `:278-279`).

| YouTube role | Platform role | Agent |
| --- | --- | --- |
| producer | pm | the platform pm agent plans the topic |
| scriptwriter | engineer | the platform engineer agent writes the script |
| video_producer | video_producer | new role (ticket de601e61) |
| reviewer | reviewer | the platform reviewer agent reviews the video |
| designer | ui_ux | the platform ui_ux agent designs the thumbnail |
| publisher | deployer | the platform deployer agent uploads the video |

The external project's auto-provisioning creates one agent per platform role (pm, engineer, video_producer, reviewer, ui_ux, deployer) — 6 agents, with the platform role names in their display names.

### Creation (admin only)

Dylan (admin) creates the project and the workflow via the Admin UI. The Engineer cannot create either: project creation is PM or Admin, workflow creation is Admin only (`createWorkflow`, `server/workflows.js:410`, 403 `wrong_role` otherwise). The workflow depends on de601e61 being delivered first — the `video_producer` role must exist before the workflow can reference it, and the video_producer agent cannot be created before the role exists. The six API keys are shown ONCE at creation and must be captured then; never paste a key into chat; keys go into the agents' key files (0600, helper scripts only), the same handling as the local-agent project keys.

### The workflow

Seven states, a linear chain, `published` terminal:

`topic_selection -> script -> video_production -> review -> thumbnail_title -> upload -> published`

Plus one return (D2): `review -> video_production`, kind `return`, reason required. The review reviews the VIDEO (the video_production output); if it fails, the video is reworked in video_production by the video_producer. This mirrors the Default workflow's `in_review -> in_dev` return. No other return is added: review does not return to script — the script was already passed; a bad script is caught by reworking the video. Cancel is implicit for every workflow (PM, any non-terminal state, reason required) and is not listed.

There is no filming state. All material comes from images found online.

**Avatar intro (content format, Dylan's decision 2026-12-10):** every video opens with an AI avatar intro — the avatar "Dylan" (built from Dylan's photo; HeyGen free version; Taiwanese Mandarin male voice Chihming; a 6-second test clip was generated 2026-12-10) speaks the opening, then the main content follows. The video_producer produces the avatar intro as part of assembling the video; it is part of the video_producer's output, not a separate role or step. The first video ("Muse 常用功能介紹" / Muse common features intro) follows this format. This is a content-format requirement for the video_production step only — it does not change the workflow structure (7 states, 6 roles) and does not change ticket de601e61.

### The definition

The canonical copy is `doc/youtube-video-production-workflow.json` — the JSON passed to `createWorkflow` (`server/workflows.js:410`), with `projectId` set to the new project's id at creation. The block below is the same definition, pretty-printed. `server/workflows.test.js` loads the file and runs `validateWorkflowDefinition` on it, so the definition stays valid.

```json
{
  "name": "YouTube Video Production",
  "roles": {
    "published": {
      "responsibilities": "The video is published on the channel; the ticket is done, no further work.",
      "role": null
    },
    "review": {
      "responsibilities": "Review the finished video: check the content, the images, the subtitles, and the avatar intro against the script and the topic. Return it to video_production for rework when it fails, with a reason.",
      "role": "reviewer"
    },
    "script": {
      "responsibilities": "Write the video script: the full narration and on-screen text, in the order the video presents them.",
      "role": "engineer"
    },
    "thumbnail_title": {
      "responsibilities": "Design the thumbnail and write the video title: the thumbnail image and the title that appear on the channel.",
      "role": "ui_ux"
    },
    "topic_selection": {
      "responsibilities": "Plan the video topic: pick the subject, the angle, and the target audience, and define what the video must cover.",
      "role": "pm"
    },
    "upload": {
      "responsibilities": "Upload the video to Dylan's YouTube channel (@Dylan-p8m) with its thumbnail, title, and description, and confirm it is published.",
      "role": "deployer"
    },
    "video_production": {
      "responsibilities": "Find matching images online, assemble them into the video, and add subtitles. Every video opens with an AI avatar intro: the avatar \"Dylan\" (built from Dylan's photo; HeyGen free version; Taiwanese Mandarin male voice Chihming) speaks the opening, then the main content follows. The avatar intro is produced as part of assembling the video, not as a separate step.",
      "role": "video_producer"
    }
  },
  "states": [
    {
      "code": "topic_selection",
      "is_start": true,
      "is_terminal": false,
      "label": "Topic selection"
    },
    {
      "code": "script",
      "is_start": false,
      "is_terminal": false,
      "label": "Script"
    },
    {
      "code": "video_production",
      "is_start": false,
      "is_terminal": false,
      "label": "Video production"
    },
    {
      "code": "review",
      "is_start": false,
      "is_terminal": false,
      "label": "Review"
    },
    {
      "code": "thumbnail_title",
      "is_start": false,
      "is_terminal": false,
      "label": "Thumbnail & title"
    },
    {
      "code": "upload",
      "is_start": false,
      "is_terminal": false,
      "label": "Upload"
    },
    {
      "code": "published",
      "is_start": false,
      "is_terminal": true,
      "label": "Published"
    }
  ],
  "transitions": [
    {
      "from": "topic_selection",
      "kind": "forward",
      "requiresHandoff": false,
      "requiresReason": false,
      "role": "pm",
      "selfCheck": false,
      "to": "script"
    },
    {
      "from": "script",
      "kind": "forward",
      "requiresHandoff": false,
      "requiresReason": false,
      "role": "engineer",
      "selfCheck": false,
      "to": "video_production"
    },
    {
      "from": "video_production",
      "kind": "forward",
      "requiresHandoff": false,
      "requiresReason": false,
      "role": "video_producer",
      "selfCheck": false,
      "to": "review"
    },
    {
      "from": "review",
      "kind": "forward",
      "requiresHandoff": false,
      "requiresReason": false,
      "role": "reviewer",
      "selfCheck": false,
      "to": "thumbnail_title"
    },
    {
      "from": "thumbnail_title",
      "kind": "forward",
      "requiresHandoff": false,
      "requiresReason": false,
      "role": "ui_ux",
      "selfCheck": false,
      "to": "upload"
    },
    {
      "from": "upload",
      "kind": "forward",
      "requiresHandoff": false,
      "requiresReason": false,
      "role": "deployer",
      "selfCheck": false,
      "to": "published"
    },
    {
      "from": "review",
      "kind": "return",
      "requiresHandoff": false,
      "requiresReason": true,
      "role": "reviewer",
      "selfCheck": false,
      "to": "video_production"
    }
  ]
}
```

### Tests

- `server/workflows.test.js` (+1 test, now 34): loads `doc/youtube-video-production-workflow.json`, runs `validateWorkflowDefinition` on it (must return ok), and asserts the structure: 7 states in chain order, `topic_selection` the only start, `published` the only terminal (role null), 7 transitions (the 6-step linear chain, all `forward`, plus the `review -> video_production` return with `requiresReason` true and role `reviewer`), platform roles only (no `producer` / `scriptwriter` / `designer` / `publisher` as role values), no filming state, and the avatar intro in `video_production`'s responsibilities.
- Full suite 734 tests pass (733 baseline + 1 new); `vite build` passes.
- Not verified: the Admin UI creation of the project and workflow, and the six agents' onboarding (admin-only; Dylan creates them).

---

## 45. Workspaces: Schema, Default Backfill, Membership, Workflow-Scoped Roles, Scoped Keys (S1)

Ticket f9f34724, the first of a five-ticket chain (S1 schema/backfill,
S2 enforcement, S3 multi-workflow provisioning and version pinning,
S4 management UI/API, S5 YouTube merge migration). The architecture
(Dylan-approved 2026-12-12): a Project is a flow template that can
hold multiple Workspaces; an agent sees and claims only its own
Workspace's tickets; existing Projects get an auto-created default
Workspace holding their current tickets, agents and documents; other
joiners create their own Workspace. Role permissions are
workflow-scoped (a topic-selection PM and a production PM are both
`pm` but cannot act for each other). Workflows get version pinning
(S3). A Project maintainer by default cannot see other Workspaces'
private tickets.

S1 was behavior-preserving: schema, backfill, membership,
workflow-scoped role assignments, scoped keys and the actor context
existed, but no endpoint changed behavior. Visibility/role
enforcement (404 for cross-Workspace access, never 403; lists and
counts exclude other Workspaces) landed in S2 — see ch. 46 for the
current behavior; this chapter is the S1 record.

### Locked decisions carried by the chain

1. Legacy NULL-project tickets/documents keep `workspace_id` NULL and
   today's visibility; new tickets under a Project always resolve to
   a Workspace (S2).
2. Existing human admins are backfilled as members of every default
   Workspace; the maintainer restriction applies to non-members from
   S2.
3. No admin break-glass: a non-member admin/maintainer gets the same
   404 as anyone else. Amended by ticket 26fed9ef (Dylan directive
   2026-12-22, option B) for reads only: a human admin *session*
   has read-only oversight of every Workspace without joining it
   (ch. 59). Every mutation and management gate stays
   member/manager-gated exactly as before, and API keys are
   unchanged.
4. Cross-Workspace direct-ID access is 404, never 403; lists/counts
   exclude other Workspaces with no leakage.
5. Workflow versioning: `workflow_versions` snapshots, a Workspace
   pin per workflow, ticket snapshots `workflow_version`; publishing
   changes nothing existing; upgrading affects new tickets only (S3).
6. A scoped key restricts the actor to that Workspace. Existing keys
   are backfilled to the default Workspace of the owner's project;
   owner-has-no-project keys are reported in verification output and
   restricted to legacy-unscoped in S2 until scoped. Key values never
   change in S1/S5.
7. A merged/archived Project rejects new tickets (S5); existing ones
   stay readable for audit.
8. English-only; develop branch; README/design sync in the same
   delivery; no secret values in code, docs, logs or tickets.

### Schema (migration 036)

- `workspaces`: `id`, `project_id` (FK, cascade), `name` (unique per
  Project), `is_default`, `created_by` (free text, like
  `projects.created_by`), timestamps. Exactly one default per Project
  is enforced by the partial unique index
  `idx_workspaces_one_default ON workspaces (project_id) WHERE
  is_default`.
- `workspace_members`: primary key `(workspace_id, user_id)`, both
  FKs cascade, `joined_at`.
- `workspace_role_assignments`: primary key `(workspace_id,
  workflow_id, user_id, role)`; the role CHECK allows exactly the 11
  workflow roles — `guest` and `admin` are account roles and never
  become assignments. The same role in two workflows is two rows and
  the two are never interchangeable.
- `tickets.workspace_id`, `documents.workspace_id`,
  `api_keys.workspace_id`: nullable FKs (`ON DELETE SET NULL`, so
  deleting a Workspace unlinks rows instead of deleting them), each
  indexed. NULL means legacy-unscoped.

### Backfill (migration 036, idempotent)

Migrations run on every startup (`initDb`), so every backfill
statement is ensure-style: `ON CONFLICT DO NOTHING`, or an UPDATE
guarded by `workspace_id IS NULL`. Re-running is a no-op and never
moves an assigned row.

1. One default Workspace per Project (name `Default`, created_by
   `system`), only where missing.
2. Tickets/documents with a project move into that Project's default
   Workspace; NULL-project rows stay NULL (decision 1).
3. Membership: every user assigned to the Project
   (`users.project_id`) joins its default Workspace, and every human
   admin joins every default Workspace (decision 2).
4. Role assignments: for each member, their workflow roles are
   assigned in each of the Project's workflows — workflows the
   Project owns plus its chosen workflow (`projects.workflow_id`).
   Human admins get assignments for their workflow roles (e.g. `pm`)
   in every default Workspace, so a human admin who acts as PM today
   keeps that capability when S2 enforces.
5. Key scope: each key is scoped to the default Workspace of its
   owner's project; a key whose owner has no project stays NULL-scope
   (decision 6). Key values/hashes are never touched.

Deliberate consequence, to revisit in S4: because the backfill
re-runs on every startup, removing a membership or assignment that
the backfill would re-create is not meaningful until S4 adds an
applied-marker or a narrower guard.

### Provisioning paths (server/workspaces.js)

`ensureDefaultWorkspace` creates a Project's default Workspace when
missing and returns the existing one otherwise; human admins and the
creator (when the creator id names a real user) join with their
workflow-role assignments, mirroring the backfill. It runs inside the
caller's transaction on every path that creates a Project or a
project agent:

- Project creation (internal and external) provisions the default
  Workspace in the same transaction; external role agents join it and
  their first keys are scoped to it.
- Internal-to-external type flip provisions missing agents the same
  way (scoped keys, membership, assignments).
- Pre-provisioning an external Project agent joins it with its role
  assignment; no key is issued at pre-provision time, so the key
  minted later at binding time is scoped by the backfill until
  S3/S4 wire the binding flow.
- `createAgent` into a Project joins the agent and scopes its first
  key; `createApiKey` accepts an explicit `workspaceId` (validated,
  `400 unknown_workspace`) and otherwise stays legacy-unscoped until
  the backfill scopes it.
- Assigning a ticket to a Project moves it into that Project's
  default Workspace; clearing the project returns it to legacy scope.
  A Project without a default Workspace (pre-migration row) leaves
  `workspace_id` NULL rather than failing the assignment.

### Actor context

`requireAuth` attaches `req.actor` beside the unchanged `req.user`:
`{ user_id, memberships, role_assignments, key_workspace_id }` —
memberships with Project/name/default flag, workflow-scoped role
assignments, and the authenticating key's Workspace scope (null for
sessions and legacy-unscoped keys). `server/workspaces.js` exports
`actorWorkspaces`, `actorRoleAssignments`, `isWorkspaceMember`,
`hasWorkflowRole`, `resolveActorContext` and the pure predicates
`contextIsMember` / `contextHasWorkflowRole`. At S1 nothing enforced
on the context yet; S2 consumes it (ch. 46).

Actor resolution never fails authentication: if the Workspace
tables are missing or the actor query throws (the startup window
before migration 036 finishes — `initDb()` is not awaited and the
server listens immediately — or a failed 036), `requireAuth`
degrades to empty memberships and role assignments, keeps the
key's Workspace scope, logs the error, and the valid session or
API key authenticates exactly as it did before S1. A regression
test covers both credential paths with the Workspace tables
missing.

### Verification runbook

`verifyBackfill(db)` in `server/workspaces.js` reports per-Project
counts (tickets/documents/agents/members/keys, in-default and scoped
subcounts), legacy NULL-project counts, unmappable active keys (id,
prefix, owner only — never key material), and a `problems` list:
a Project without exactly one default Workspace, a project ticket or
document outside the default, a project agent who is not a member,
or an active key whose owner has a project but which is unscoped or
scoped elsewhere. `ok` is true when `problems` is empty.

Equivalent spot-check SQL against the live database:

```sql
-- exactly one default Workspace per Project (expect no rows)
SELECT p.id, COUNT(w.id) FILTER (WHERE w.is_default) AS defaults
FROM projects p LEFT JOIN workspaces w ON w.project_id = p.id
GROUP BY p.id HAVING COUNT(w.id) FILTER (WHERE w.is_default) <> 1;

-- project tickets/documents outside the default (expect 0)
SELECT COUNT(*) FROM tickets t
WHERE t.project_id IS NOT NULL AND t.workspace_id IS DISTINCT FROM
  (SELECT id FROM workspaces WHERE project_id = t.project_id AND is_default);

-- unmappable keys: active, unscoped, owner has no project (report ids/prefixes)
SELECT k.id, k.key_prefix, k.user_id FROM api_keys k
JOIN users u ON u.id = k.user_id
WHERE k.revoked_at IS NULL AND k.workspace_id IS NULL AND u.project_id IS NULL;
```

### Known S1 gaps (by design, later tickets)

- Ticket/document creation paths did not set `workspace_id` at S1;
  rows created under a Project between S1 and S2 were picked up by
  the backfill on the next startup. S2 creation resolves the
  Workspace (ch. 46).
- Onboarding binding-time key minting and the admin create-key
  endpoint issue unscoped keys until the backfill scopes them
  (S3/S4 wire explicit scope).
- No Workspace management UI/API (S4), no version pinning (S3), no
  YouTube merge (S5). Enforcement landed in S2 (ch. 46).

### Tests

- `server/workspaces.test.js` (new, 9): ensure/idempotence, human
  admin + creator membership, synthetic creator skipped,
  owned-plus-chosen workflow resolution, same role in two workflows
  never interchangeable, account-role filtering, actor context and
  predicates, `verifyBackfill` passing on production-shaped seed data
  (multi-workflow Project, NULL-project legacy rows, agent with a
  role in two workflows, unmappable key) and flagging each problem
  class.
- `server/migrations.test.js` (+4): migration 036 schema, partial
  unique index, 11-role CHECK, nullable FKs, backfill statements and
  idempotence guards, key material untouched.
- `server/auth.test.js` (+3): createAgent into a Project joins and
  scopes; `requireAuth` actor context with key scope;
  `createApiKey` scope validation.
- `server/projects.test.js` (+4): creation provisions the default
  Workspace, external agents join with scoped keys, ticket assignment
  moves the Workspace, pre-provisioning joins.
- Fake-DB workspace handlers added to `apikeys.test.js`,
  `onboarding.test.js` and `operatingRules.test.js` (their fakes meet
  the new provisioning/context queries); no assertions changed there.

## 46. Workspace Enforcement: Visibility and Workflow-Scoped Roles on Every Endpoint (S2)

Ticket fdc8d948, S2 of the Workspace chain (S1 is ch. 45). S1 was
behavior-preserving; S2 turns the actor context into enforcement.
The locked decisions from the Leader decomposition are implemented
as written; where S2 had to interpret, the interpretation is stated
here so review can challenge it in one place.

### The visibility predicate

One predicate decides everything, in `server/workspaces.js`:
`visibleWorkspaceIds(actor)` returns the set of Workspaces the
authenticated actor may see, and `rowVisibleTo(actor, row)` applies
it to a ticket/document row.

- Session actor: every Workspace they are a member of.
- Scoped API key: only its scoped Workspace, and only while its
  owner remains a member — membership revoked after issue empties
  the set (decision 6: a key scoped to Workspace A cannot read or
  act in Workspace B even if its user belongs to both).
- Legacy NULL-scope API key: no Workspace data at all, only
  legacy-unscoped rows (decision 6).
- Legacy rows (`workspace_id IS NULL`, i.e. NULL-project
  tickets/documents) stay visible to every authenticated actor,
  including scoped keys (decision 1: today's visibility). This is
  the one place a scoped key reaches outside its Workspace; the
  alternative would hide every legacy ticket from all duty agents
  and let a PM file an uncategorized ticket it then cannot read.
- Degraded actor context (Workspace tables missing, the S1
  migration window): memberships are unknown, not known-empty. A
  scoped key keeps its scope — the key row itself names it — so
  duty keys keep working through the window, writes included: the
  scoped-role gate degrades to pass (visibility is already
  governed by the preserved scope) and creation resolution lands
  on the key scope without querying the missing tables. A session
  or NULL-scope key has no such anchor and fails closed — legacy
  data for reads, an explicit 404 `workspace_not_found` for
  Project creation, never a 500 and never filing private work as
  legacy. Admin onboarding package / key rotation and ticket
  project assignment likewise fail closed with an explicit 404
  under a degraded actor; they are not duty paths. Authentication
  itself never fails (ch. 45).
- No actor (`undefined`): no enforcement. HTTP routes always pass
  `req.actor`; internal callers and pre-S2 service tests that omit
  it keep prior behavior, the same convention as a null
  `assignedProjectId` skipping project-scope checks. The live HTTP
  surface always enforces.

Rows outside the visible set are indistinguishable from nonexistent
rows: direct-ID access answers the same 404 (`ticket_not_found`,
`document_not_found`, `task_not_found`, `workflow_not_found`,
`project_not_found`, `workspace_not_found`) as a missing id, never
403 (decision 4), and writes no audit/history row — an audit row
would tell the Workspace's members someone probed their ticket.
List, queue, search, count, Gantt and aggregate responses exclude
other Workspaces entirely, with no existence or count leakage.
Search and Gantt are frontend views over `GET /api/tickets`; the
server list filter is the enforcement point. A non-member
maintainer gets the same 404 as anyone else — no break-glass
(decision 3). The one exception is read-only oversight for a
human admin session (ticket 26fed9ef, ch. 59): reads widen to
every Workspace, mutations do not. Human admins are backfilled
into every default Workspace (S1), so Dylan's session is
unaffected for default Workspaces.

### Workflow-scoped role gate

Claim, transition, plan update and ticket creation require, on top
of membership, the role assignment `(workspace_id, workflow_id,
role)` for the role the action needs in the ticket's workflow
(`checkScopedRole`). The ticket's effective workflow is its own
`workflow_id`, else its Project's chosen workflow — matching
role-map resolution and the S1 backfill's owned-plus-chosen set.
The Topic Selection PM therefore cannot claim, transition or create
as the Video Production PM, and vice versa; both directions are
tested for all three actions. Refusal is 403 `wrong_role` — the
ticket is visible, the scoped role is what is missing.

Three fallbacks keep the gate from locking out flows S1 could not
provision, and each is deliberate:

- Legacy ticket (no Workspace): account role decides, as today.
- No effective workflow (built-in flow, Project chose none): there
  is no workflow row to scope against, so membership plus account
  role decide.
- Workflow never provisioned into the Workspace (no assignment
  rows at all for the pair — e.g. a global Prototype workflow used
  inside a Project, whose assignments the S1 backfill did not
  cover): membership plus account role decide. S3 (ch. 47)
  provisions assignments for every included workflow, so the
  scoped gate bites there; the fallback remains only for workflows
  a Project does not include. Visibility and the 404 rule apply
  regardless of fallback.

### Creation resolution (decision 1)

Ticket and document creation resolve the Workspace through
`resolveCreationWorkspace`. An explicit `workspace_id` must exist,
match the named Project if one is supplied, and be in the actor's
visible set; it may imply its Project when `project_id` is omitted.
Project-only creation files into the Project's default Workspace
when the actor can see it. Non-member, nonexistent Workspace and
Project mismatch are one identical 404 `workspace_not_found`. A
Project with no default Workspace fails closed with 404 for an
enforcing actor rather than filing private work as legacy. No
Project and no Workspace stays legacy. Agent document upload
anchors on a visible in-progress ticket and the document lands in
the anchor ticket's Workspace. Assigning a ticket to a Project
requires visibility of the ticket and membership in the target
default Workspace. A prototype/parent document the actor cannot
see reads as unknown (`unknown_document` /
`unknown_parent_document`), the same as a missing one.

Interim consequence, until S5 merges YouTube into one Project: the
Topic Selection PM is not a member of the Video Production default
Workspace, so handoff creation of the production ticket by the
Topic PM is refused. The Video Production PM creating it, or an
administrator adding membership directly in the database, are the
workarounds; there is no membership UI until S4.

### Project creation and ticket assignment (Leader ruling)

Project creation is a session action. An API-key actor — scoped to
a Workspace, or a legacy NULL-scope key — creating a Project is
always refused with 403 `api_key_cannot_create_project`, internal
and external alike: a key must not mint a new Project, default
Workspace, role agents and fresh keys outside its scope. Session
PM/Admin creation is unchanged, so external-project keys are only
ever returned to a session. Ticket creation inside the key's own
Workspace is unaffected.

Moving a ticket between Projects (`PATCH /api/tickets/:id/project`)
is gated on both ends. A scoped ticket requires membership in its
Workspace (visibility already proves it) plus that workflow's `pm`
assignment there; a session admin who is a member is also allowed,
an admin API key is not. The target can never be
NULL/uncategorized — a scoped ticket cannot be downgraded to
legacy-unscoped, where every authenticated actor could read it
(400 `uncategorized_not_allowed`; a legacy ticket assigned to
uncategorized is unchanged). Moving into a Workspace requires
membership plus the `pm` assignment there (session-admin-member
exception as above), `workspace_id` updates with the move, and
documents linked to the ticket — the prototype it implements and
that prototype's attached plans — follow from the source Workspace
so the link stays consistent; a linked document in some other
Workspace is left in place, covered by the extras/duplicate-guard
redaction below. A legacy ticket moving in requires the target
`pm` assignment the same way. Moving into a Workspace the actor
does not belong to answers the same 404 `workspace_not_found` as a
nonexistent Workspace.

### Endpoint coverage

Enforced with `req.actor`: tickets list/detail/transitions
read+write/claim/create/plan/project-patch, tasks
list/create/update/delete (parent-ticket visibility), queue,
monitor stalled + reminded/escalated acknowledgement, documents
list/detail/download/upload/delete, onboarding own package
(membership in a Workspace of the Project; a scoped key only
reaches its own Workspace's Project) and admin package + key
rotation + agent pre-provisioning (default-Workspace membership),
projects list (`ticket_count` counts visible tickets only),
workflows list/detail/create/update/delete and active-workflow
get/set, `/api/meta/transitions?workflow_id=`, and admin overview
(ticket total, by-status, transition total, recent transitions and
the onboarding-sync section all computed from visible tickets /
member Projects only; recent fetches a 200-row window and keeps
the first 10 visible so foreign activity cannot push visible rows
out).

Templates stay templates (decision 3 separates template rights
from data access; ticket 26fed9ef widens only admin-session
reads, ch. 59): Project list/detail remain visible with
filtered counts (`agent_count` is provisioning metadata and stays
unfiltered); global workflows are visible to everyone, Project
workflows only to members of a Workspace of that Project, and
creating/editing a Project workflow or setting the active workflow
requires that membership. Unchanged by design: the public user
directory (`/api/users`, ids/names only, no Workspace data),
document categories (global), operating rules (static), and admin
user/API-key management (account management) — except that keys
issued without an explicit scope now default to the owner
Project's default Workspace, because a NULL-scope key reaches
legacy data only and an admin-issued or rotated duty key must not
lock its agent out. Owners with no Project still get NULL-scope
keys.

Claim-block details redact blockers the actor cannot see: a hidden
dependency or file-conflict blocker reports
`{ id: 'hidden', status: 'hidden' }` (files `[]`) and the message
names no id, status or files. Document read extras filter by the
same predicate: an attached plan filed into another Workspace
yields `attached_plan: null` (the earliest visible plan attaches),
a linked implementation ticket in another Workspace yields a null
badge, and the duplicate-implementation 409 still blocks but
redacts the linked ticket's id and status when the actor cannot
see it. `depends_on` ids on a visible ticket
are not redacted — opaque references declared by someone with
access. Queue and next-step display filter by visibility but still
use account roles to decide claimability, so a member may see a
queue item whose claim then refuses for a missing scoped
assignment; that is a display wart, not a data leak.

### Tests

37 new tests (769 -> 806), all two-Workspace isolation in both
directions where the ticket asks for it: `workspaces.test.js` +9
(visible-set matrix incl. scoped/revoked/NULL-scope/degraded,
legacy visibility, scoped-role provisioned refusal and fallbacks,
creation resolution, degraded gate/creation write paths),
`tickets.test.js` +10 (list/detail/history/queue isolation,
cross-Workspace claim/transition/plan 404 with no history, scoped
and NULL-scope keys, non-member maintainer, Topic-vs-Production PM
both directions for claim/transition/create, creation resolution,
claim-block redaction, duplicate-guard redaction, degraded claim/
create, scoped PM key filing in its own Workspace),
`documents.test.js` +4 (incl. extras isolation), `projects.test.js`
+5 (count leakage, assign visibility/membership, API-key project
creation ban, assign source/target pm gates with no legacy
downgrade and linked documents following, legacy move-in gate),
`onboarding.test.js` +3 (incl. degraded admin gate fail-closed),
`auth.test.js` +2 (key default scope, auth_type/degraded),
`monitor.test.js` +1, `admin.test.js` +1, `workflows.test.js` +1,
`tasks.test.js` +1.
Existing fakes gained Workspace tables/handlers; one seed changed
(`operatingRules.test.js`: the seeded admin agent is now a member
of the Project default Workspace with its key scoped there, the
state a provisioned admin agent is in — a NULL-scope admin key can
no longer rotate keys, per decision 6). The full pre-S2 suite
passes unchanged otherwise, which is the default-Workspace
regression evidence: current Projects and duty agents keep
working.

### Known gaps deferred

- S3 (delivered, ch. 47): multi-workflow provisioning and version
  pinning.
- S4: Workspace/membership management UI/API; until then membership
  changes are database operations, and the S1 backfill re-adding
  members on startup makes removal non-durable.
- S5: YouTube merge into one Project/Workspace, retiring the
  interim handoff-creation refusal above.
- Guest accounts: S1 backfilled project-assigned users into default
  Workspaces; whether the read-only guest account should keep that
  reach is a product decision, not changed here.

## 47. Multi-Workflow Provisioning, Explicit Workflow Selection, Version Pinning and Upgrades (S3)

Ticket 0dec4b81, S3 of the Workspace chain (S1 ch. 45, S2 ch. 46).
A Project may include several workflows — the ones it owns plus its
chosen workflow — and every Workspace of the Project is provisioned
for all of them: a version pin per included workflow, membership,
workflow-scoped role assignments (slots), scoped keys and
onboarding. Definitions are versioned; publishing changes nothing
existing, and only an explicit Workspace pin upgrade moves new
tickets to a newer version. Leader decision 5 is implemented as
locked.

### Versions, pins, snapshots (migration 037)

- `workflow_versions(id, workflow_id, version, definition,
  published_at, published_by)`, unique per (workflow, version).
  The definition is the full `{states, transitions, roles}`
  snapshot. Creation publishes version 1; a definition edit
  publishes the next version; a name-only or move-only edit
  publishes nothing. The workflow row always carries the latest
  definition (the template).
- `workspace_workflow_pins(workspace_id, workflow_id,
  workflow_version_id)`, one pin per Workspace per workflow.
- `tickets.workflow_version_id`: the version the ticket was
  created under. `definitionForTicket` resolves the snapshot
  first, so transitions, claim gates, queue next-steps, monitor
  stall checks, claim-block terminal states, the ticket detail
  page's transition table (the UI passes `workflow_version_id`
  and caches per version) and the document upload anchor all run
  the snapshot, never a later publish. The role map for
  built-in-flow tickets comes from the Workspace's pinned chosen
  workflow.
- Migration 037 is ensure-style and idempotent like 036: version 1
  from the current definition where none exists, pins for every
  Workspace/included-workflow pair `ON CONFLICT DO NOTHING` (an
  existing pin never moves on re-run), ticket snapshots from the
  Workspace pin, then the latest version for the rest.
  `ensureDefaultWorkspace` also pins every included workflow on
  every ensure, so provisioning converges without a restart.
- Migration window: version/pin reads degrade to the live workflow
  row when the tables are missing, provisioning writes skip, a
  degraded actor creates tickets with a NULL snapshot (pre-S3
  behavior), and the 037 backfill converges everything later.
  Auth never fails; pin management fails closed with 404.

### Explicit selection

Creating a ticket in a multi-workflow Project without
`workflow_id` is rejected `400 ambiguous_workflow`, naming the
included workflows — the chosen workflow is the template default
only and must not silently file a Topic Selection ticket into
Video Production. Single-workflow Projects keep the chosen
default; a Project with no chosen workflow still answers
`no_workflow`; an explicit Global workflow is still allowed
anywhere, another Project's workflow still mismatches. The New
Ticket form mirrors this: multi-workflow Projects list only the
included workflows, require a selection, and disable submit until
one is chosen. `setActiveWorkflow` (the chosen workflow) is
redefined as the template default for new Workspaces and
single-workflow creation; changing it provisions the newly chosen
workflow into the default Workspace (pin if unpinned, human
assignments) and never re-points existing pins or tickets.
Removing a state in a new version is allowed when the tickets in
it carry snapshots (they keep running the old version); only
snapshot-less tickets block with `state_in_use`.

### Provisioning coverage

Slots are explicit: an agent holds exactly the (workflow, role)
slots it was provisioned for, and no path silently grants another
workflow's slot.

- Workflow created into (or moved into) a Project: version 1
  published, pinned in every Workspace of the Project, human
  members gain assignments for their own roles. For an external
  Project the route then provisions role agents for the workflow's
  missing slots (`projects.provisionWorkflowAgents`), each with a
  Workspace-scoped key shown once and the workflow's onboarding
  document; only a signed-in session mints agents (the S2
  API-key rule), and a provisioning failure is reported beside the
  created workflow, never uncreating it. Moving a workflow into a
  Project requires membership in one of its Workspaces, like
  creating one there: a non-member admin gets the same 404
  `project_not_found` as a nonexistent Project, before any pin,
  assignment or key is provisioned (no break-glass key mint;
  read-only oversight, ticket 26fed9ef, does not apply).
  Moving a workflow out leaves inert pins behind; ticket
  snapshots are untouched.
- External Project creation: agents hold the chosen workflow's
  slot only. Type flip to external provisions every missing slot
  across all included workflows (the chosen slot is also filled by
  a legacy role-holding agent, who gains the assignment; other
  workflows' slots always get their own agent). Re-flips provision
  nothing.
- Pre-provisioning accepts `workflow_id`: the duplicate check is
  per slot, so a second workflow's PM can be provisioned while
  the first exists. Unaddressed pre-provisioning grants the
  role's slot only when exactly one included workflow uses the
  role; when several do it is rejected `400 ambiguous_workflow`,
  like ticket creation, and creates nothing.
- Admin agent creation accepts `workflow_id`; unaddressed it
  grants the chosen workflow's slot (or the sole included
  workflow's), never every workflow's. An explicit `workflow_id`
  the Project does not include is rejected 404
  `workflow_not_found` before any agent or key is created — no
  silent fallback to another workflow's slot.
- S2's unprovisioned-workflow scoped-role fallback is retired for
  included workflows (assignments now exist); it remains for
  workflows a Project does not include, e.g. a Global Prototype
  flow used inside a Project.

### Onboarding per workflow

Documents are addressed by `?workflow_id=` (and `?workspace_id=`
for the admin package/rotation): the addressed workflow must be
included, the role gate is that workflow's flow roles, the chat
room names the workflow in multi-workflow Projects ("YouTube
Topic Selection PM"), and the package names the agent holding
that workflow's slot rather than the oldest agent with the role.
An addressed slot with no active holder answers 404
`agent_not_found` for both package and rotation — never another
workflow's agent, whose key a rotation would wrongly revoke.
Rotation keeps the rotated key's Workspace scope. The bundle
carries one `## Workflow:` section per included workflow; a
single-workflow bundle is byte-identical to before. Definitions
come from the addressed Workspace's pins, so a publish does not
rewrite what agents were onboarded with: the version fingerprint
covers every included workflow's pinned definition, moves only on
pin upgrade (agents then re-fetch), and hashes single-workflow
Projects exactly as before S3. The onboarding panel gains a
workflow selector for multi-workflow Projects.

### Pin upgrade API

`GET /api/workflows/:id/versions` lists published versions under
the workflow's visibility rule.
`GET /api/projects/:id/workspaces/:workspaceId/workflow-pins`
lists a Workspace's pins; `POST` on the same path is the explicit
upgrade (Admin + membership; non-visible Workspace 404, workflow
not included 404, version of another workflow 400
`unknown_workflow_version`, omitted version means latest).
Upgrading assigns human members their slots in the upgraded
workflow and affects new tickets only. `GET /api/meta/transitions`
accepts `?workflow_version_id=` for a ticket's snapshot table.
Management UI for pins/memberships is S4.

### Tests

24 new tests (806 -> 830): `workflows.test.js` +6 (publish on
create/definition-edit, name-only no-publish, snapshot resolution,
state-removal guard split, create-into-Project pinning with
human-only assignments, setActive pin stability, versions
visibility), `workspaces.test.js` +3 (pin-all-included and
re-ensure stability, upgrade gates, upgrade + list + assignments),
`tickets.test.js` +4 (ambiguous rejection and pin snapshot,
single-workflow default, the publish/upgrade headline acceptance,
claim-block terminal from snapshot), `onboarding.test.js` +4
(per-workflow document, multi-section bundle, fingerprint
publish-vs-upgrade, slot-agent package and own addressing),
`projects.test.js` +4 (added-workflow provisioning with scoped
keys and no cross-grant, internal no-op, multi-workflow flip,
per-slot pre-provisioning), `migrations.test.js` +2 (037 schema
and idempotent backfill), `newTicketRedesign.test.js` +1
(included-workflow helpers). Existing fakes gained
version/pin tables and handlers; two source-shape assertions
follow the panel/api changes. No assertion was weakened: the
pre-S3 live-edit onboarding tests seed no Workspace pin, so they
still exercise the live-definition fallback, and pinned behavior
is covered by the new tests. First-round review fix +5
(830 -> 835): `workflows.test.js` +1 (foreign-Project move 404,
zero provisioning), `documents.test.js` +1 (upload anchor judged
by the snapshot definition, both directions), `projects.test.js`
+1 (unaddressed pre-provisioning ambiguity), `auth.test.js` +1
(explicit non-included `workflow_id` rejected, nothing created),
`onboarding.test.js` +1 (addressed absent slot 404s, other
workflow's key untouched).

### Known gaps deferred

- S4: Workspace/membership/pin management UI; membership removal
  durability against the startup backfill; onboarding fingerprint
  for non-default Workspaces (the version is computed from the
  default Workspace's pins).
- S5: YouTube merge migration — one Project, Topic Selection and
  Video Production workflows, explicit per-workflow assignments
  for the existing separate agents (pre-S3 backfill assignments
  may span workflows until then), merged/archived Project rejects
  new tickets. The interim handoff-creation refusal from S2
  retires there.
- Guest-account reach: unchanged, still Dylan's decision.

## 48. Workspace Management UI/API: Create, Members, Role Slots, Scoped Keys, Pin Upgrades, List Filter (S4)

Ticket 119cbdf3, S4 of the Workspace chain (ch. 45-47). S1-S3
built the schema, enforcement, multi-workflow provisioning and
version pinning; memberships, assignments and keys could only
change through provisioning or direct database edits, and the
ticket list had no Workspace dimension. S4 adds the management
surface — API plus UI — without changing any S1-S3 rule: the
Project template stays visible, Workspace data stays member-only,
cross-Workspace stays the same 404 as nonexistent, and the
single-default-Workspace experience is unchanged.

### Who may manage a Workspace

The management gate is a *Workspace manager*: a member who holds
the admin account role or a `pm` assignment in that Workspace
(any included workflow). Dylan manages every default Workspace
as a backfilled human-admin member; a joiner manages their own
Workspace through its `pm` slot. A non-member maintainer/admin
manages nothing (locked decision 3 — no break-glass; the
ticket 26fed9ef read-only oversight grants no management), and a
plain member without `pm` reads but does not manage.

Management *mutations* are session-only: an API key answers 403
`session_required`, whatever its scope — the same posture as
Project creation (ch. 46), because a scoped agent key must never
rewrite the membership it is confined by. Reads (list, detail)
follow the S2 visibility rule for any auth type: visible to
members (and to a key scoped to that Workspace), the same 404
`workspace_not_found` for everyone else. Visibility is always
resolved before the manager gate, so a non-member learns nothing
from a 403. A degraded actor (ch. 45) fails closed with the same
404, never 500.

### Creating a Workspace under a Project template

`POST /api/projects/:id/workspaces { name }` is session PM/Admin
only — an API key answers 403 `api_key_cannot_create_workspace`,
mirroring Project creation. The creator is the first and only
member: human admins are *not* backfilled into non-default
Workspaces (locked decision 2 covers default Workspaces only),
so the joiner's Workspace is private to them until they add
people. The creator receives their own account-role assignments
in every included workflow and pins at each workflow's latest
published version, in the same transaction. Names are unique per
Project (409 `workspace_name_taken`, at most 80 characters).
Creation does not touch the default Workspace, its members, or
any existing ticket: the new Workspace starts empty, which is
the point — a joiner runs the same flow template on their own
tickets, invisible to the default Workspace and vice versa.

### Members, role slots, and removal durability

`GET /api/projects/:id/workspaces` lists only the caller's
Workspaces in that Project; `GET /api/workspaces` lists the
caller's across all Projects (the TicketList filter source).
`GET .../workspaces/:workspaceId` returns members, assignments,
included workflows with their pinned slot roles and version, and
scoped keys as prefixes only, plus `can_manage` so the UI
renders controls from the server-computed gate.

Adding a member (`POST .../members { user_id }`) takes an
existing active user: a human receives their own account-role
assignments across the included workflows (the provisioning
convention); an agent receives no slot automatically — agent
slots are always assigned explicitly, so a second agent never
silently duplicates a slot. Slot management is explicit and
validated: `POST .../assignments { workflow_id, user_id, role }`
requires the workflow to be included in the Project (else the
same 404 `workflow_not_found` as an unknown workflow), the user
to be a member (400 `not_a_member`), and the role to be a slot
of the Workspace's pinned definition (400 `unknown_role_slot`);
it is idempotent. `DELETE .../assignments` (JSON body) removes
one assignment (404 `assignment_not_found` when absent).
Assignments stay workflow-scoped: granting `pm` in one workflow
never grants it in another (S2).

Removal (`DELETE .../members/:userId`) deletes the membership
and every assignment in the Workspace and revokes the user's
API keys scoped to it — a scoped key's reach ends with the
membership, and re-adding the member later does not resurrect
the revoked key. Two guards: nobody removes themselves (400
`cannot_remove_self`, so a Workspace cannot lose its last
manager by accident), and a human admin cannot be removed from
a *default* Workspace (400 `cannot_remove_admin_from_default`):
decision 2 makes admins members of every default Workspace, and
the backfill below would re-add them anyway, so the API refuses
instead of pretending. Removing a non-member is the same 404
`member_not_found`.

Removal durability is migration 038: a tombstone table
`workspace_member_removals` (workspace + user) plus BEFORE
INSERT triggers on `workspace_members` and
`workspace_role_assignments` that silently skip tombstoned
pairs. The S1 ensure-style backfill re-runs on every startup and
would otherwise resurrect a removed member on the next restart;
the triggers make every insert path — backfill, provisioning,
pin upgrade — honor the removal without editing migration 036.
An explicit re-add deletes the tombstone in the same
transaction, so re-adding works and then sticks. The migration
also deletes any assignment whose membership row is already
gone. Because removals can only be recorded after 038 ships,
there is no window in which a removal predates its tombstone.

### Scoped keys: issue and revoke

`POST .../keys { user_id, name? }` issues a key for a member
agent, scoped to this Workspace; the full key is in the 201
response exactly once and only its hash and prefix are stored
(the existing `auth.createApiKey` path). A human target answers
403 `human_no_api_key`; a non-member 400 `not_a_member`. The
detail lists keys prefix-only with active/revoked state.
`POST .../keys/:keyId/revoke` revokes only keys scoped to this
Workspace — a key of another Workspace answers the same 404
`api_key_not_found` as a nonexistent one, so key existence does
not leak across Workspaces. Revoke is idempotent.

### Pin upgrade gate widened to managers

The S3 explicit upgrade (`POST .../workflow-pins`) required
Admin + membership, which locked a joiner out of upgrading
their own Workspace. S4 widens the gate to Workspace managers
(member admin or member `pm`); a member without `pm` still
answers 403, and a non-visible Workspace still 404s first.
Everything else about pins is unchanged (ch. 47): publishing
changes nothing existing, an upgrade affects new tickets only,
and human members gain their slots in the upgraded workflow.

### UI

The Projects page carries a "Workspaces" toggle under each
project card (visible to every PM/Admin, since creating one's
own Workspace under a template is the joiner flow) opening the
management panel: selector chips for the caller's Workspaces in
that Project (Default badge), a create form, then per selected
Workspace the members list with inline-confirm removal, an
add-member picker over the public user directory, per-workflow
slot rows (holders as chips with unassign, an assign picker),
the pinned version with an explicit "Upgrade to vN" action when
a newer version exists (inline confirm, naming that existing
tickets keep their version), and scoped keys (prefix, owner,
state, inline-confirm revoke, issue picker for agent members,
shown-once box with copy). Controls render only when the
server says `can_manage`; a plain member sees the same data
read-only. All colours are theme variables — dark mode has no
light blocks — and rows wrap, so the panel stays usable at
~390px.

The ticket list gains a Workspace selector (All my Workspaces /
one Workspace / Legacy unscoped; "All Workspaces" with read-only
non-member options for an admin session under ticket 26fed9ef
oversight, ch. 59) shown only when the caller
belongs to more than one Workspace or a non-default one, so the
default experience is unchanged; the filter composes client-side
with search, status chips, tabs and grouping, and the claimable
queue is filtered the same way so counts agree. The New ticket
form shows a Workspace selector under the same condition for
the chosen Project; with no explicit selection a caller who
belongs to exactly one Workspace of the Project files there (a
joiner outside the default Workspace would otherwise 404),
otherwise the server default applies as before.

### Tests

14 new tests (835 -> 849): `workspaces.test.js` +8 (joiner
create/staffed/pinned with no default visibility and the
session/name refusals; detail member-only with non-member admin
404; explicit staffing gates; keys shown-once, prefix-only
listing, foreign-key revoke 404; removal durability against a
simulated backfill re-insert, re-add, and both removal guards;
pm-manager pin upgrade; pin upgrade session-only, API-key
manager refused with the pin unmoved; my-Workspaces listing),
`ticketsList.test.js` +1 (Workspace filter helper),
`migrations.test.js` +1 (038 tombstone/triggers/cleanup shape),
`projectsRedesign.test.js` +4 (panel wiring, App/list/form
wiring, routes, theme-variable-only CSS). The FakeDb models the
038 triggers so the durability test exercises the same contract
the database enforces.

### Known gaps deferred

- S5: YouTube merge migration — one Project, Topic Selection
  and Video Production workflows, explicit per-workflow
  assignments for the existing separate agents (pre-S3 backfill
  assignments may span workflows until then), merged/archived
  Project rejects new tickets. The interim handoff-creation
  refusal from S2 retires there; the Topic Selection PM still
  cannot open a Video Production handoff ticket until then
  (workaround unchanged: the Production PM opens it, or a
  manager adds the member through the new UI).
- Onboarding fingerprint for non-default Workspaces is still
  computed from the default Workspace's pins (ch. 47).
- No Workspace rename/delete/archive, no ticket move between
  Workspaces of one Project, no cross-Workspace aggregate for
  PM patrol — none were in S4 scope.
- Guest-account reach: unchanged, still Dylan's decision.

## 49. YouTube Merge: One Multi-Workflow Project, Archived Source, Handoff Link (S5)

Ticket b7afdef4, S5 of the Workspace chain (ch. 45-48), the last
of the five. S1-S4 built the model; S5 uses it for the merge the
chain was designed for: YouTube Topic Selection and YouTube Video
Production become one Project — the Video Production Project
(`f4441e54`) retained as canonical and renamed **YouTube**, the
Topic Selection workflow (`60da8220`) moved in alongside Video
Production (`67ed83d2`, still the chosen/default workflow), and
the Topic Selection Project (`ef9319d6`) marked merged/archived.
Dylan's default Workspace then holds both workflows, nine role
slots across eight unique roles: worker, planner, Topic Selection
pm, Video Production pm, engineer, video_producer, reviewer,
ui_ux, deployer. The two PM slots are two different agents with
workflow-scoped assignments; neither can claim, transition or
(unlinked) create as the other (ch. 46, tested both directions
since S2).

### Merged/archived Projects (migration 039, decision 7)

`projects.archived_at` + `projects.merged_into_project_id` mark a
Project that merged into another. An archived Project rejects new
tickets (`409 project_archived` in `createTicket`, naming the
canonical Project), ticket assignment into it (same 409 in
`assignTicketProject` — moving a ticket in is landing a ticket
there), and Workspace creation under it (same 409 in
`createWorkspace` — a tenant under a dead template could never
accept a ticket). Existing rows stay readable for audit; nothing
is deleted, and no endpoint un-archives. Project templates are
visible to every authenticated actor, so the refusal leaks
nothing about Workspace data; Workspace resolution still answers
its identical 404 first to actors who cannot see the target
Workspace.

### The handoff link

Selection handing off to production is a cross-workflow creation
inside one Workspace, which the S2 creation gate (pm assignment
for the ticket's workflow) would refuse — that refusal was the
interim consequence ch. 46 recorded, first as a membership wall
between two Projects' default Workspaces, then as the scoped
gate. S5 retires it narrowly: `POST /api/tickets` accepts
`handoff_from_ticket_id`. The source ticket must exist, be
visible to the actor (an invisible source answers exactly like a
nonexistent one, `400 unknown_handoff_ticket`), and live in the
Workspace the new ticket lands in (`400
handoff_workspace_mismatch` otherwise). When the scoped PM gate
refuses, creation is still allowed if the actor holds the pm
assignment for the *source* ticket's workflow in that Workspace —
filing the linked ticket is the handoff itself. The link is
stored (`tickets.handoff_from_ticket_id`, migration 039) so
feedback reads the production outcome back; it is deliberately
not `depends_on`, which would block the production ticket's
first claim until the selection ticket terminated. The link
grants no acting rights: claim and transition stay
workflow-scoped, and unlinked cross-workflow creation stays
refused.

### Assignment convergence and the narrowed 036 backfill

Pre-S3 backfill assignments may span workflows, and migration
036's ensure-style assignment backfill re-runs on every startup:
un-narrowed, it would grant every agent of a multi-workflow
Project its role in *every* included workflow after every
restart — the Topic Selection PM would silently become the Video
Production PM again the first night after the merge. S5 narrows
backfill 4 in place (the 019 in-place-update precedent):
agent assignments are backfilled only when the Project includes
exactly one workflow; humans keep the every-workflow backfill
(the pre-Workspace access model), and existing rows are never
deleted by the backfill. Slot explicitness (S3) is therefore
restart-safe for every multi-workflow Project, not just YouTube.
The merge script performs the one-time convergence for the nine
slot agents: grant exactly their slot, delete any other
assignment they hold in the canonical default Workspace.

### The merge script

`deploy/youtube-merge/migrate-youtube-merge.mjs` (runbook:
`deploy/youtube-merge/README.md`) is the only writer. Default
mode is dry-run: one `READ ONLY` transaction — Postgres itself
rejects writes — reporting counts before (workflows, tickets,
documents, agents, members, assignments, scoped keys,
onboarding-sync rows), the planned change per step, preflight
conflicts, and verification against the current state. `--apply`
runs the same steps in one transaction under an advisory lock
and commits only when in-transaction verification passes:
canonical renamed, exactly two included workflows, nothing left
in the source Project, each of the nine slot agents holding
exactly its slot and membership (the dual-PM proof at the data
layer), both workflows pinned, source marked merged/archived.
Every step is guarded on the pre-merge shape, so re-running
changes nothing. Preflight aborts on anything unrecognized —
missing rows, a name clash, slot agents with unexpected
roles/projects, users assigned to the source Project outside the
explicit slot map, stray tickets/documents, onboarding-sync
collisions, or migration 039 not yet deployed (`--apply` only;
dry-run reports it and still counts). Key values are never read
or printed; keys only change Workspace scope. The moved agents'
memberships in the old default Workspace are deleted and
tombstoned (migration 038); human-admin memberships there stay
(decision 2). Deploy order matters: migration 039 and the
narrowed 036 must be live before `--apply`, and the dry-run
counts go to PM/Dylan for approval before any live write.

### Tests

7 new tests (849 -> 856): `tickets.test.js` +3 (archived Project
rejects creation naming the canonical Project, canonical filing
unchanged; handoff link creation in-Workspace with the link
stored, unlinked cross-creation still refused, link grants no
claim rights; handoff guards — invisible/nonexistent source one
answer, foreign-Workspace source mismatch, slotless member
refused), `projects.test.js` +2 (assign into archived refused
409 with nothing moved, canonical assign unchanged; Workspace
creation under archived refused 409 with no tenant minted,
canonical template unchanged; the projects FakeDb learned
non-default Workspace inserts), `migrations.test.js` +2 (039
archived/handoff columns and index; 036 narrowing — humans
unconditional, agents single-workflow only). The merge script
itself is verified by its live dry-run counts and in-transaction
verification, not by a fake-DB unit test.

### Known gaps deferred

- Live merge execution is a deployment operation, not part of
  this delivery: dry-run counts first, PM/Dylan approval, then
  `--apply`, then the runbook's live verification (dual-PM
  separation, handoff creation, archived refusal, fresh
  Workspace isolation, restart safety).
- Outside the repo, after the live merge: `TOPIC-SELECTION.md`
  and the weekly topic-selection schedule/helper configuration
  point at the canonical Project; agent keys and helpers are
  unchanged because key values never changed.
- Onboarding fingerprint for non-default Workspaces is still
  computed from the default Workspace's pins (ch. 47).
- No Workspace rename/delete/archive, no ticket move between
  Workspaces of one Project, no cross-Workspace aggregate for
  PM patrol — none were in S5 scope.
- Guest-account reach: unchanged, still Dylan's decision.

## 50. Workspace Onboarding: One-Click Slot Provisioning with Keys and Onboarding Documents

Ticket 9f8086c9, building on S4 management (ch. 48) and S3
per-workflow onboarding (ch. 47). S4 let a joiner create their
own Workspace under a Project template, but staffing it was
manual: agent accounts had to pre-exist (admin pre-provisioning
joins the default Workspace), and the manager added members,
assigned slots and issued keys one by one. For a partner joining
a multi-workflow Project (YouTube after the S5 merge: two
workflows, nine slots) that is nine rounds of setup before their
PM agent can start. This chapter adds the one action that does
it all: a Workspace manager provisions every unfilled role slot
and receives a shown-once package to hand over.

### The action and its gates

`POST /api/projects/:id/workspaces/:workspaceId/provision-slots`
(`projects.provisionWorkspaceSlots`). Gate posture is exactly
the S4 management mutations: visibility resolves first — a
Workspace the caller does not belong to (including a non-member
maintainer/admin, decision 3) answers the same 404
`workspace_not_found` as a nonexistent one — then an API-key
actor answers 403 `session_required`, then a plain member
answers 403 `wrong_role`. Only a session manager (member Admin
or member holding a pm assignment in the Workspace) provisions.
Key issuance stays session-only by design: a partner PM agent
cannot self-provision, the partner human clicks once. A
degraded actor fails closed with the 404, never a 500. A
merged/archived Project provisions nothing (409
`project_archived`, decision 7): its Workspaces accept no
tickets, so new agents there could never work.

### What gets provisioned

Slots come from the definitions the Workspace pins (S3), for
every included workflow. A slot held by an **active agent
member** is skipped and reported in `skipped` with its holder —
the action is idempotent, never duplicates an agent and never
re-issues a key, mirroring `provisionWorkflowAgents` (ch. 47).
A slot held only by a human (the creator's own-role staffing
from S4 creation) or by a deactivated agent is unfilled: the
package is for agents, and the human manager still needs a PM
agent with a key, so both PM slots of a fresh partner Workspace
are provisioned even though the creator holds pm assignments.

For each unfilled slot, in **one transaction** for the whole
package: create the agent account (`kind=agent`, project set,
unique username — project/workspace/workflow/role slugs, the
workflow slug only when the Project includes several workflows,
so the two PMs are distinguishable), add Workspace membership,
assign exactly that one slot (explicit, S3 — no cross-grant),
and mint a Workspace-scoped API key. Partial failure cannot
leave half-provisioned slots with lost keys: any failure (no
free username, onboarding document build) aborts the
transaction and nothing is created. That is the chosen
semantics; there are no per-slot partial results.

### Generated username and key-name length fitting (ticket 68d55f2d)

Live verification of this action failed on a long Workspace
name: the composed username
`youtube-onboarding-verify-20261213-video-production-video_producer`
is 66 characters, so the first key mint — named
`<username> key` — exceeded the 64-character key-name limit
(`MAX_API_KEY_NAME_LENGTH`) and aborted the whole package. The
username itself also exceeded the 64-char username rule, which
the transactional creation core does not re-validate. Tests had
used short names.

The fitting rule, enforced centrally so every provisioning
path inherits it:

- Generated usernames are capped at **60 characters** inside
  `uniqueAgentUsername` (`projects.js`), the single funnel for
  external createProject agents, type flip, pre-provisioning,
  `provisionWorkflowAgents` and `provisionWorkspaceSlots`.
  60 leaves room for the ` key` suffix inside the key-name
  limit, and the cap reserves room for the `-2`..`-10`
  collision suffixes. A base that fits passes through
  unchanged (existing provisioning keeps its names, nobody is
  renamed); a long base keeps a readable head and its role
  tail joined by a 6-hex hash of the full base
  (`fitAgentUsernameBase`), so distinct long bases stay
  distinct and re-running reproduces the same username.
- Generated key names compose through one helper,
  `auth.defaultApiKeyName(username)`: `<username> key` when it
  fits, otherwise a fitted head plus the same style of hash.
  All three generated-name minting paths use it —
  `createAgentTx` (first key), `issueWorkspaceKey`'s default
  name, and onboarding key rotation — so even a manually
  created agent with a 64-char username can be issued and
  rotated keys. A user-supplied over-long key name is not
  fitted: `createApiKey` keeps the clean 400. Both guarantees
  are kept (username cap on generated paths *and* key-name
  fitting), because pre-existing long usernames are not
  renamed.
- Audit of the other generated-name paths: username
  composition exists only at the five `uniqueAgentUsername`
  call sites above; key-name composition only at the three
  sites above; display names are unbounded TEXT with no app
  limit; document download filenames are already capped at 80
  (`slugifyTitle`).

Atomicity finding: the failed live attempts left nothing
behind. Read-only live checks after the failure showed no
users created that day, no username over 60 chars, and the
verify Workspace holding only its creator; the nine agent
accounts seen in the Add member dropdown were the pre-existing
YouTube slot agents (created 2026-12-10/12, members of the
default Workspace, not of the verify Workspace). The package
transaction rolled back as designed. One adjacent leak was
found and fixed in the same ticket: manual `createAgent`
returned a `createAgentTx` failure from inside its transaction,
which would have committed a half-created agent; it now aborts
and rolls back.

### The shown-once package

The response carries, per provisioned slot: username, workflow,
role, the full key, and the role onboarding document for that
Workspace/workflow at its pinned version (plus the project
prompt bundle), and a composed `package_markdown` — the single
downloadable file the partner PM distributes, containing every
slot, key and document. Full keys exist only in this response;
the database keeps hash + prefix, list/detail keep serving
prefixes only, and nothing logs a key. A re-run provisions
nothing, returns 200 with every slot in `skipped`, and its
package carries no keys. Onboarding documents are an
external-Project surface (`buildOnboardingDocument` refuses
internal Projects), so an internal Workspace provisions agents,
membership, slots and keys with `onboarding: null` per slot;
the package then has no prompt-bundle section.

### UI

The Workspaces panel gains a "One-click slot provisioning"
section for managers: it counts unfilled slots from the detail
payload (same active-agent-holder rule), asks inline
confirmation, then shows the package view — per-slot username
and key, Copy package, Download .md, Done. The confirm and the
shown-once package clear on Workspace switch, like the issued
key box. Theme variables only (dark mode has no light blocks),
rows wrap at ~390px, English UI. Browser click-through
(light/dark, desktop/mobile) remains Dylan's manual check.

### Tests

8 new tests (856 -> 864): `workspaces.test.js` +7 (nine-slot
two-workflow provisioning with scoped keys, documents and
package contents, detail prefix-only; gate order foreign 404 /
api_key `session_required` / plain member `wrong_role` /
degraded 404, refusals create nothing; idempotent re-run, no
new users or keys, re-run package keyless; active-agent slot
skipped, deactivated holder replaced; provisioned key reaches
only its Workspace and cannot self-provision; internal Project
provisions without documents; archived Project 409 with
nothing created — the workspaces FakeDb learned user inserts
and username lookup), `projectsRedesign.test.js` +1 (panel
button/confirm/package copy+download, route and client wiring;
the S4 disarm assertion now also covers the provision confirm
and package). Ticket 68d55f2d adds 5 (867 -> 872, counting the
nginx-config sync tests that landed between):
`workspaces.test.js` +3 (the live long-name shape provisions
nine slots with fitted usernames/key names, deterministic and
idempotent; extreme names still provision; a forced
mid-package failure leaves zero users/memberships/assignments/
keys/documents and the retry succeeds — the workspaces FakeDb
gained snapshot/rollback transaction semantics),
`projects.test.js` +1 (long-name external creation fits;
`fitAgentUsernameBase` unit checks), `auth.test.js` +1
(`defaultApiKeyName` fitting, 64-char-username agent creation,
manual over-long key name still 400). The onboarding rotation
test that pinned the old over-long-name 400 now pins the fitted
rotation succeeding, keeping its return-path atomicity half.

### Known gaps deferred

- Invite links and cross-Workspace agent sharing stay out of
  scope (ticket); API-key self-provisioning stays forbidden.
- A slot whose active agent holder lost its key is not
  re-issued here — rotation/issue-key (S4) is the path, so the
  idempotent skip never surprises a working agent.
- Onboarding fingerprint for non-default Workspaces is still
  computed from the default Workspace's pins (ch. 47); the
  documents themselves are generated at the addressed
  Workspace's pinned definitions.
- Guest-account reach: unchanged, still Dylan's decision.

## 51. Zero-Basis Partner Package: Self-Sufficient Setup Guide and Simulated Acceptance

Ticket 96e7d046. The incoming YouTube partner is a zero-basis
Muse user: their Muse must operate purely from the onboarding
package produced by one-click slot provisioning (ch. 50), with no
prior Relay knowledge and no help from Dylan's agents. Auditing
the package against that bar found the mechanics sound but the
instructions missing: `package_markdown` named no base URL and
gave no setup steps; the per-slot onboarding document carried no
address and no API at all; the prompt bundle listed endpoints
but described the transitions endpoint as claiming, and said
nothing about key storage, helper scripts, the duty loop, linked
handoffs, or the isolation/session-only boundaries.

### What changed

- One shared builder, `partnerOperatingLines(base)` in
  `server/onboarding.js`, renders the operating guide:
  connecting (base URL over HTTPS, `X-API-Key`, the endpoint
  list), claiming and transitioning as two separate verified
  steps with the refusal codes (`already_assigned`,
  `dependency_unmet`, `file_conflict`, `onboarding_stale`),
  PM ticket creation (explicit `workflow_id`,
  `ambiguous_workflow`) and the linked handoff
  (`handoff_from_ticket_id`, unlinked cross-workflow creation is
  `403 wrong_role`), clarification back to the human owner, the
  PM hourly duty loop with the one-hour stall rule and the
  12-hour package re-read, and the safety boundaries
  (shown-once keys and the manager rotation path, Workspace 404
  isolation, session-only management, English-only).
- The project prompt bundle renders that guide verbatim in place
  of its old endpoint list; the mode-specific key-source
  sentences (platform shown-once vs one-agent chatroom handoff)
  are preserved.
- `partnerSetupLines(...)` wraps the guide with the setup steps
  only the provisioning package needs: store each shown-once key
  in its own 0600 key file, open one chat per role (the full
  slot map, already-staffed slots included, keys never repeated
  in the guide), install the copy-paste `relay-helper.sh`
  (key read inside the script only, `me|queue|get|list|claim|
  transition|create` subcommands, never `curl -k`, never prints
  the key), verify every key with `me` + `queue` before claiming
  anything, and pass the package version as
  `onboarding_version`. `composeProvisioningPackage` puts the
  guide before the per-slot keys and names the base URL in the
  package header.
- The per-slot onboarding document gains a Connecting section:
  base URL, key verification, separate-step claim/transition,
  the own-package re-fetch URL for `onboarding_stale`, and the
  isolation/session-only boundaries. `origin` is threaded from
  the routes and provisioning callers; `PUBLIC_URL` still wins
  (server/publicUrl.js).
- The onboarding fingerprint is deliberately unchanged: its
  inputs (pinned definitions, operating rules, project) did not
  change, so existing agents are not marked stale by a
  documentation-only improvement; they pick the guide up on the
  12-hour re-read, and new partners get it in the package.

### Simulated acceptance (where a fresh Muse got stuck)

Three tests simulate the zero-basis walk, each step using only
what the package states:

- `onboarding.test.js` — completeness checklist over guide +
  bundle + slot document (setup, semantics, duty loop, safety),
  every named endpoint asserted to be a real route in
  `server/index.js`, and the guide's bash blocks extracted and
  syntax-checked with `bash -n` (helper subcommands present, no
  `curl -k`, no key echo).
- `workspaces.test.js` — provision a fresh partner Workspace,
  parse base URL, usernames, chat rooms, and keys out of
  `package_markdown` alone, authenticate every parsed key
  through the live auth path, and verify the promised isolation
  (partner key sees its Workspace, never the Project default).
- `tickets.test.js` — the duty walk itself: PM creation refused
  without `workflow_id` then accepted with it, worker queue →
  claim (ticket unmoved, assignee verified) → clarification
  round-trip with reason → onward transition with handoff,
  unlinked cross-workflow creation `403`, linked handoff
  creation landing in the same Workspace, production PM claim,
  and a foreign-Workspace read answering 404.

Gaps found by the audit and fixed above: no base URL or setup
steps in the package; no API in the slot document; misleading
"transitions claim a ticket" wording; no helper pattern, duty
loop, stall rule, handoff link, rotation path, or boundary
statements anywhere in the package. Deferred: invite links and
cross-Workspace agent sharing (unchanged from ch. 50); the live
partner Workspace is provisioned by Dylan only after this
package is approved.

## 52. Every Workflow Terminal State Counts as Done (ticket 9d47da27)

Done is a bucket, not a rename and not a status list. A ticket in
any terminal state of its own pinned workflow version definition
(`published`, `feedback`, `done`, `delivered`, `cancelled`, ...)
counts as Done everywhere the platform groups, filters, counts, or
judges completion, while its badge keeps the actual state label.
`cancelled` is terminal in every workflow even when unlisted.
Legacy tickets without a workflow follow the built-in definition.
Terminal-ness always comes from the ticket's pinned definition
(`isTerminalFor` over the version snapshot), never the live
template and never a global list; the built-in
`delivered`/`cancelled` set survives only as the built-in flow's
own terminals and the fallback for unannotated rows.

### Mechanism

- `GET /api/tickets` rows carry a server-computed `is_terminal`
  flag (`attachTerminalFlags` in `server/tickets.js`), judged per
  ticket against its pinned definition, one definition lookup per
  distinct version/workflow. Client grouping, the Done tab and its
  count, group chips and counts, Dashboard buckets, project
  attention, and the Gantt (bar end, stall rule) all read that flag
  (`isTerminalTicket` in `src/helpers.ts`), so every surface agrees
  with the pinned definition; rows without the flag fall back to a
  workflow definition when given, else the built-in set.
- The Done filter is `GET /api/tickets?status=__terminal__`, a
  reserved token resolved server-side per ticket; combined with
  plain statuses it unions. The Done tab sends that token, never
  `status=delivered,cancelled`. List counts and filter results use
  the same classification, so they agree.
- One client classification (`statusGroupKeyFor`) drives the
  status-group filter, counts, and grouping: terminal is Done,
  otherwise the fixed group listing the status, otherwise Other. A
  status named like a built-in terminal but non-terminal in its own
  workflow is not Done.
- Already-correct paths verified by tests: dependency satisfaction
  (`terminalStatesOf`), the stall monitor, the claimable queue and
  claim refusal, Gantt end-time.
- Fixed leftovers: account removal keeps `assignee_id` on tickets
  in any terminal state and unassigns only non-terminal ones
  (judged per ticket in `server/auth.js`, not a SQL status list);
  the prototype implementation badge is Implemented for any
  non-cancelled terminal state and null for cancelled
  (`implementationStatusFor` in `server/documents.js`, judged
  against the linked ticket's pinned definition); the plan lock
  refuses any terminal ticket and names its actual state.
- Legitimate keeps: the built-in Default definition itself,
  workflow examples, CSS badge class names, the universal-cancel
  rule, and the cancelled-specific rules (a cancelled implementation
  attempt does not block a fresh one; cancelling abandons open
  Tasks).

### Tests

Regression tests use a custom workflow with two non-cancelled
terminal states, `published` and `feedback`: list flags and the
`__terminal__` filter, dependency satisfaction, queue exclusion and
claim refusal, plan-lock message (`tickets.test.js`); assignee
preservation (`auth.test.js`); implementation badge
(`documents.test.js`); stall exclusion (`monitor.test.js`); Done
grouping/filter/counts/tab, Dashboard done count, overview bars
(`dashboard.test.js`); overview `terminalStatuses` wiring grouping
a published ticket under Done (`admin.test.js`,
`adminOverview.test.js`); Gantt end-time and stall
(`gantt.test.js`).
Existing delivered/cancelled behaviour is unchanged.

### Admin Overview bars

The Admin Overview status bars receive bare per-status counts with
no workflow attached, so the overview payload names the terminal
set alongside the counts: `GET /api/admin/overview` returns
`terminalStatuses`, derived in `server/admin.js` from the visible
tickets' pinned definitions' `is_terminal` flags (plus the
built-in definition's own terminals and the universal
`cancelled`), and `src/AdminOverview.tsx` passes it to
`overviewStatusGroups(byStatus, terminalStatuses)` — a published
or feedback ticket groups under Done, not Active. A bare count
carries no workflow, so a code terminal in one visible definition
groups as Done even if another workflow keeps it active;
per-ticket surfaces read the `is_terminal` flag instead. The bar
scale (`maxCount`) covers every counted status, custom ones
included, so no bar exceeds 100% width. The Gantt bar end reads
the same pinned flag (`isTerminalTicket(t, workflow)` in
`src/TicketGantt.tsx`), never the live template.

## 53. One Done Colour for Every Terminal Status Badge (ticket e54fb591)

Done is one colour as well as one bucket (ch. 52). Every
non-cancelled terminal state renders in the delivered green
`#1d6b3c` on colour-valued surfaces — ticket list status dots,
Gantt bar segments and fallback bars, Admin Overview status bars —
and its badge shares the delivered badge tint, so Published and
Feedback look Done next to Delivered. The badge label always keeps
the actual status name; Done is a colour, not a rename.
`cancelled` is the one exception: it keeps its grey `#9aa7b1` and
grey badge, distinct from Done, even though it is terminal.
Active states keep their colours: built-in states from the
`STATUS_COLORS` table, custom states their deterministic hash
colour. A state that is terminal in the ticket's pinned definition
wins over any table or hash colour for that code. The reverse also
holds: a state merely named `delivered` that is active in its
pinned definition (`isTerminal === false`) must not wear the Done
green or badge tint — it takes a hash colour (from a palette
without the Done green or cancelled grey) and a plain badge.

### Mechanism

- Centralized in `src/helpers.ts`: `statusColor(code, { isTerminal })`
  returns the cancelled grey for `cancelled`, the Done green
  (`DONE_COLOR`) for a non-cancelled terminal state, else the table
  or hash colour as before. `statusBadgeClass(code, isTerminal)`
  adds `done-terminal` for a non-cancelled terminal state; in
  `src/index.css` `.badge.done-terminal` shares the
  `.badge.delivered` rule (theme-aware tint variables, so dark mode
  gets the same tint with no light block).
- Terminal-ness is never guessed from the code name. Ticket
  surfaces pass the ticket's flag (`isTerminalTicket`): list badges
  and dots (`src/TicketList.tsx`), the detail title badge
  (`src/App.tsx`), Gantt row badges and fallback bars
  (`src/TicketGantt.tsx`). Gantt segments resolve each segment
  status against the ticket's workflow definition
  (`isTerminalFor`). Aggregate surfaces use their terminal set:
  Admin Overview bars read `tickets.terminalStatuses`
  (`src/AdminOverview.tsx`); the list's status-group chip dots use
  the Done group definition. Active Admin Overview rows keep the
  default bar colour; only terminal rows are recoloured.
- Keeps (audited, not status colours): transition result badges
  (applied/rejected), the Stalled badge, Dashboard
  External/Internal/no-project badges, and the documents
  implementation badge (already the delivered tint when
  implemented). Dashboard renders no per-status colour surface.

### Tests

`statusColor`/`statusBadgeClass` regression tests
(`ticketsList.test.js`): published/feedback/done (and any other
terminal code) green, cancelled grey with and without the flag,
terminal flag beating the table colour for a reused code, active
custom hash colour unchanged, built-in active colours unchanged,
badge class shape, and the shared CSS tint rule. Source assertions
pin the terminal-aware call sites in `gantt.test.js` and
`adminOverview.test.js`; `dashboard.test.js` covers the aggregate
terminal-set colour pattern.

## 54. Non-Standard Ports Behind Nginx Paths; 443 the Single Entry (ticket ff355427)

Dylan's decision 2026-12-16: every externally open non-80/443 port
on the VM moves behind an nginx virtual directory on the 443
listener, and direct port exposure closes. Relay and shop-admin
routing is untouched; SSH :22 stays open as the documented
exception; port 80 stays ACME-challenge plus https redirect
(ch. 35 / ticket ad5e67f9).

### Audit (2026-12-16, before any change)

Externally reachable non-standard ports: Drydock frontend :3001,
agent dashboard :3002, Atlas :3003, pgAdmin :5050, Drydock backend
:8000 (Docker-published, bypassing firewalld), WebTracker :8080.
Listening but externally filtered: rpcbind :111, WebTracker
backend :8888, Relay backend :8890. Localhost-only already:
shop-admin backend :3004, Postgres :5432. Chargers/masks were
already nginx paths. firewalld public zone opened
5050/8080/80/3001/3002/3003/443 plus ssh.

### Mechanism

One service at a time, verify-then-close: add the nginx location,
verify page/assets/auth through the https path, only then close
the direct port. Locations in `deploy/nginx/relay.conf` (live
`/etc/nginx/conf.d/relay.conf` identical): `/webtracker/` → :8080,
`/pgadmin/` → :5050, `/drydock/` → :3001, `/dashboard/` → :3002,
`/atlas/` → :3003, each with a bare-path 301 to the trailing-slash
form (the `/shop-admin` pattern) and prefix-stripping `proxy_pass`.
Frontends that call absolute `/api/...` paths get them rewritten
under their prefix by `sub_filter` (HTML and JS), so they cannot
hit Relay's `/api/`; Drydock's `${location.host}/ws/...` websocket
URLs are rewritten the same way and the upgrade headers pass
through (its frontend proxies `/api/` and `/ws/` to the backend
internally, so the backend needed no path of its own). pgAdmin
builds URLs from the `X-Script-Name: /pgadmin` header. App auth is
unchanged — every service still requires its own login; cookie
paths are rewritten to the prefix.

Closing: :8080/:3002/:3003 removed from firewalld (permanent);
Docker-published :3001/:5050/:8000 rebound to `127.0.0.1` in their
compose files (Drydock `docker-compose.override.yml`, postgres
compose for pgAdmin) and recreated, because Docker's iptables
rules bypass firewalld; the now-redundant firewalld entries for
3001/5050 were removed too. Final firewalld public zone: 80/443
plus ssh. External verification: 111/3001/3002/3003/5050/8000/
8080/8888/8890 all refuse/time out; every moved service answers
on its https path with auth intact; Relay UI/API, shop-admin,
chargers, masks, the port-80 redirect and the ACME challenge path
unchanged.

Rollback per service: re-open the firewalld port
(`firewall-cmd --permanent --add-port=<port>/tcp && firewall-cmd
--reload`) or restore the compose backup
(`*.bak-20261216-ff355427`) and `docker compose up -d`; nginx
backup `relay.conf.bak-20261216-ff355427` restores the pre-move
config. References to the old ports in other repos'/chats' helpers
and docs are PM follow-ups, not edited here.

## 55. Manage Key Is a Platform Operation: Session-Only Key Management (ticket 1640fa7e)

### Problem

The `/api/admin` router gated on `requireAdmin`, which checks the
account's roles only — never the credential type. An API key whose
owner holds the `admin` role therefore passed, and could call the
manage-key endpoints (`POST/GET /api/admin/users/:id/api-keys`,
`GET /api/admin/api-keys`, `POST /api/admin/api-keys/:id/revoke`,
onboarding `rotate-key`) and mint further keys: a leaked admin-role
key was self-replicating. Workspace key issue/revoke already had
the S4 session-manager gate (ch. 48); the admin paths did not.

### Rule

Managing keys — creating, listing, rotating or revoking them, or
viewing their metadata — is a platform operation: an authenticated
platform session plus the correct role/scope. Refusal order:
visibility/scope 404 where S2/S4 do that, then 401 unauthenticated,
403 `session_required` for API-key callers whatever roles the owner
holds, 403 `wrong_role` for a signed-in non-admin/non-manager. A
refused call creates, rotates and revokes nothing, leaks no key
prefix, and logs no secret.

### Mechanism

- `auth.requireAdminSession` (`server/auth.js`) is the centralized
  gate: no caller 401, non-session credential 403
  `session_required` (the S4 error shape), signed-in non-admin 403
  `wrong_role`, admin session passes.
- `server/index.js` mounts it on every admin manage-key path prefix
  (`/api/admin/users/agents` — minting the new agent's first key,
  `/api/admin/users/:id/api-keys`, `/api/admin/api-keys`,
  `/api/admin/projects/:id/onboarding/:role` — the package read with
  masked key metadata and `rotate-key` under it) plus the exact
  `GET /api/admin/users` (per-agent key status), before the
  role-only `requireAdmin`. A future admin key endpoint joins the
  mount list and inherits the gate.
- Workspace key issue/revoke and one-click provisioning keep the
  S4 session-manager gate unchanged (`requireWorkspaceManager` in
  `server/projects.js`); internal provisioning (`createAgentTx`,
  slot-provisioning internals) is not an endpoint and is untouched.
- Credential issuance beyond keys is gated the same way (review
  return): `POST /api/admin/users` can create a human admin with a
  caller-chosen password and
  `POST /api/admin/users/:id/reset-password` can take over an
  existing admin account — either would let an admin-role key sign
  in as a session and walk through the gate — so both exact-POST
  routes mount `requireAdminSession` before `requireAdmin`.
  `PATCH /api/projects/:id` carrying `type` passes the gate too:
  flipping to external provisions the missing role agents and
  returns their shown-once keys. A mode-only PATCH body issues
  nothing and keeps the service's admin-role check;
  `updateProjectType` re-checks the credential type on the
  external branch as a service-level backstop, mirroring
  `createProject`.
- Every gate refusal logs one line — error code, request path and
  actor id, never a secret or key prefix — so a leaked key
  probing the gate leaves a trace.

### Audit

Session-gated credential paths (all refuse API-key callers with
403 `session_required`, whatever roles the owner holds):

| Path | What it issues or exposes |
| --- | --- |
| `POST/GET /api/admin/users/:id/api-keys` | Create/list keys for an account |
| `GET /api/admin/api-keys`, `POST /api/admin/api-keys/:id/revoke` | List/revoke keys |
| `POST /api/admin/users/agents` | New agent plus its first key |
| `GET /api/admin/users` | Per-agent key status |
| `GET /api/admin/projects/:id/onboarding/:role`, `POST …/rotate-key` | Package with masked key metadata; key rotation |
| `POST /api/admin/users` | New account, possibly a human admin with a chosen password |
| `POST /api/admin/users/:id/reset-password` | Password reset for any account |
| `PATCH /api/projects/:id` with `type` | Type flip; external provisions role agents with shown-once keys |
| Workspace key issue/revoke, one-click provisioning | Scoped keys (S4 session-manager gate) |

Boundary, stated honestly: this seals credential issuance, not
every admin action. The remaining admin routes — overview,
`PATCH /api/admin/users/:id` (roles/kind/active),
`DELETE /api/admin/users/:id`, `PATCH /api/admin/users/:id/project`
and pre-provisioning with `skipKey` — issue no credentials and
leak no keys, so they stay behind the role-only `requireAdmin`
and are outside this ticket's scope. An admin-role key can still
reach them; what it can no longer do is mint keys, create or take
over an account, or flip a project to external to harvest fresh
keys.
- Workspace detail (`getWorkspaceDetail`) serves scoped key
  metadata to sessions only: an API-key member receives an empty
  `keys` list, never prefixes.
- Onboard Manage key data path: the admin key page
  (`admin-onboarding-keys`) loads the package by project + role
  only. In a multi-workflow Project, a role carried by exactly one
  included workflow now resolves to that workflow (and its slot
  agent) when no `workflow_id` is addressed — previously it
  answered 404 `agent_not_found` whenever the role lived outside
  the chosen workflow. A role carried by several workflows keeps
  the chosen-workflow default at the API; explicit `workflow_id`
  still wins; no carrier, no agent, a deactivated-only agent, and
  an agent with no key yet all answer cleanly (404 / `key: null`),
  never a 500. Ticket 876916d0 then made the page itself exact:
  the hash carries the workflow, package and rotate pass explicit
  `workflow_id`, and a legacy link for a shared role requires the
  admin to choose a workflow before any key status or rotate — the
  API default is no longer reachable from the page for a shared
  role.

### Tests

`auth.test.js` pins the gate matrix and the secret-free refusal
log line; `apikeys.test.js` proves an admin-role key is refused
with nothing created/rotated/revoked and no prefix leak, that
user creation and password reset refuse it with nothing created
or reset, and that every gated route mounts the gate before
`requireAdmin`; `projects.test.js` covers session-only key
metadata in Workspace detail, foreign/nonexistent 404 parity, and
the admin-role key refused on the external type flip with zero
agents/keys created; `onboarding.test.js` runs the Manage key
matrix (multi-workflow unique role, shared role, absent role,
no-key agent, deactivated-only agent) through package, key list
and rotation.

## 56. Ticket Waiting Condition: waiting_on (ticket 8e8d615a)

### Problem

A ticket's status says where it sits in the workflow, not what it
is blocked on. A ticket in `in_dev` waiting for Dylan's decision,
for another agent's answer, or for a vendor looks exactly like a
ticket being actively worked — so the PM stall monitor nags the
owner about tickets nobody can move, and Dylan has no list of
"what is waiting on me".

### Semantics (locked)

- `waiting_on` ∈ `agent` | `dylan` | `external`, nullable.
  `agent`: another agent or role must act. `dylan`: the human
  owner must decide or act. `external`: outside Relay entirely
  (vendor, shipment, third-party system). NULL means not waiting
  on anything in particular and keeps every pre-existing behavior,
  the stall monitor included.
- `waiting_reason` (free text, ≤ 500 chars) is required whenever
  `waiting_on` is set — a badge without a why sends the reader
  hunting through history. `waiting_since` stamps each set/change
  so duration can be shown. Clearing clears all three fields.
- The badge is information only; the status badge is unchanged.

### Setting and clearing

- `PATCH /api/tickets/:id/waiting` with `{ waiting_on, reason }`
  sets; `{ waiting_on: null }` clears. Authorized for the
  assignee, the role owning the ticket's current state, the PM,
  and the Leader. Role-based authorization passes the
  workflow-scoped gate (ch. 47); the assignee path relies on
  Workspace visibility. Cross-Workspace answers the same 404 as a
  nonexistent ticket. A terminal ticket refuses (403 `terminal`).
- A transition payload may carry `waiting_on` + `waiting_reason`
  to set the condition atomically with the move.
- Clearing rule (never stale): any status transition clears the
  condition unless the payload sets a new one; a claim clears it;
  terminal tickets never carry one, and setting one on the move
  into a terminal state is refused (400) rather than
  stored-then-cleared.
- Every set/change/clear writes a same-status history row
  (actor, old → new, reason) in the same transaction, with
  `result = 'waiting'` (migration 046) — audit, not a move, so
  the stall monitor's applied-only clock and reminder episode
  ignore it exactly like a `rejected` row. Clearing an
  already-clear ticket is a no-op with no row, and re-setting
  the identical condition (same `waiting_on`, same reason) is
  likewise a no-op that keeps the original `waiting_since`.
  Refusals write no row, like every other refusal (ch. 7).

### Definition-driven requirement (flow v2 contract)

A workflow definition may mark a transition `requiresWaiting:
true`: that move declares a waiting condition, and a payload
without `waiting_on` is refused cleanly (400 `waiting_required`,
no history row, ticket unmoved). The platform default forces
nothing — any transition may set a waiting condition, none must —
until a definition opts in. This is the hook flow v2 uses for
states like "waiting for Dylan's approval": the definition marks
the entering transition, and the agent cannot enter the state
without declaring who it waits for and why. Authoring support
landed with ticket 2678b0e6: the workflow editor carries a
"Waiting required" toggle beside the reason/handoff toggles, and
`normalizeDefinition` preserves `requiresWaiting` as a strict
boolean on every path that normalizes (create, update, publish,
version snapshot), so a published snapshot carries the flag and
tickets created under it enforce it. Definitions and snapshots
stored without the flag read as false; validation accepts the
flag only as a boolean when present. The built-in Default
definition marks no transition.

### Stall monitor

`waiting_on = 'dylan'` is never stalled and cannot be
acknowledged as stalled: the ticket is blocked on the owner, and
reminding an agent only creates noise. `agent`/`external` waits
surface after the existing 30-minute threshold, labelled with
`waiting_on`, `waiting_reason`, `waiting_since` and
`waiting_minutes` so the PM's reminder names the blocker. NULL
keeps today's behavior exactly. The 30 minutes run from the
latest applied transition: declaring, changing or clearing a
wait never resets the clock or the reminder episode, so a ticket
29 minutes into a working state still surfaces one minute later
even if a wait is declared in between, and repeated re-declaring
cannot suppress it.

### API and GUI

List/detail/queue payloads carry the three fields (they ride the
ticket row). `GET /api/tickets?waiting_on=agent|dylan|external|
none` filters server-side; an unknown value is a 400. The ticket
list shows the badge next to the status (desktop and mobile) with
duration and the reason in the tooltip, plus a Waiting filter.
The detail page shows the badge in the title bar and a waiting
panel (who, why, duration) with the set/clear control — enabled
for the assignee, state-owner role, PM and Leader, disabled with
the reason shown otherwise. Amber tint via theme variables only,
so dark mode stays dark; the panel wraps for mobile.

### Schema and tests

Migration 040 adds the three nullable columns (existing rows stay
NULL — no backfill), the enum CHECK (guarded add, the
011/014/016/017 convention), and a partial index for the filter.
Migration 046 widens the `ticket_transitions.result` CHECK with
`'waiting'` (002 updated in place; waiting rows written before
046 stay `applied` — the table is append-only — and age out at
the ticket's next real transition). `tickets.test.js` covers
set/change/clear history, reason-required and enum/cap refusals,
the authorization matrix, cross-Workspace 404 parity,
transition/claim/terminal clearing, the definition-required
refusal, and the list filter; `monitor.test.js` covers the Dylan
exemption, agent/external labelling, NULL unchanged, the ack
refusal, and — through the real `updateTicketWaiting` path — that
declaring or clearing a wait neither delays stall surfacing nor
resets the reminder episode; `migrations.test.js` pins the 040
and 046 SQL statically.

## 57. Per-Transition Actor Role: actorRole (ticket e9b1d134)

### Problem

A transition's role is derived from its from-state's owner in the
roles map (ch. 15), so every forward move out of a state belongs to
that state's role. YouTube flow v2 needs skip transitions
(`topic_selection -> script`, `script -> visual_assets`,
`visual_assets -> video_production`) that only the PM may take —
the source states are owned by other roles, and the deviation of
leaving the skips to the source role was not accepted (Dylan,
2026-12-16). Overloading the stored `role` field cannot express
this: the editor always sends a derived role, so normalize cannot
distinguish explicit intent from derivation, and freezing derived
roles would silently break state-owner reassignment (the tradeoff
already documented for return transitions, ch. 42).

### Semantics (locked)

- A transition may carry an optional `actorRole`. Present, it is
  the only role that may perform that transition, ahead of both
  the derived/stored role and the roles-map override (ch. 14).
  Absent or `null` is the legacy behavior exactly: forward and
  pickup moves belong to the from-state's role, backward/return
  moves keep their designer-set role.
- Validation: `actorRole`, when present and non-null, must be a
  workflow role (the same list the roles map validates against,
  `story_editor` included). An invalid value fails definition
  validation cleanly; it is never silently dropped, or the
  designer would believe a transition is restricted when it is
  not. A present-but-unknown value in a hand-edited stored
  definition fails closed at enforcement: no account holds it, so
  the attempt is refused naming it.
- Storage: `normalizeDefinition` preserves `actorRole`; absent or
  `null` stays absent in the stored JSON, so legacy definitions
  normalize byte-identically (no spurious version publish) and
  clearing the editor selector restores the default with no
  residue. Every transition-rebuild site was audited: normalize
  preserves; `definitionFromRow` / `definitionFromVersionRow` /
  `definitionSnapshotFromRow` pass transitions through;
  create/update publish snapshots carry the normalized
  transitions; the editor load (clone), duplicate draft (clone)
  and submit (spread) round-trip it; quick-create and the example
  templates author new definitions and simply carry no
  `actorRole` (the default).
- Enforcement reads the ticket's pinned snapshot definition, so
  publishing a version that adds or removes an `actorRole` never
  changes the rules under an in-flight ticket. A refused attempt
  is `403 wrong_role` naming the required role, with no history
  row, like every refusal (ch. 7); a successful move records the
  actor role as the role exercised. The workflow-scoped gate
  (ch. 46) checks the same effective role, and an `actorRole` no
  state owner covers counts as a flow role, so provisioning still
  creates its slot and assignment.
- Claim behavior: a pickup performed through the transitions
  endpoint is a transition like any other, so an `actorRole` on
  the pickup transition governs it. The in-place claim endpoint
  (`POST /api/tickets/:id/claim`) is an assignment, not a
  transition, and keeps its state-owner rule unchanged — claim
  rules were not redesigned by this ticket. Designers who
  restrict a pickup transition should note the claim itself still
  belongs to the state owner.
- Cancel stays the implicit PM-only rule and carries no
  `actorRole`. No migration; existing workflows, snapshots and
  the built-in Default definition are unchanged, and nothing is
  republished by this change.

### Editor

The Transitions table gains an "Actor role" selector beside the
reason/handoff/waiting toggles: "Source state role (default)"
clears `actorRole`, otherwise the workflow roles. Load and save
round-trip the value; the derived Role column still shows the
from-state's role. Existing themed form controls only, so dark
mode stays dark and the mobile card layout carries the field with
its label.

### Tests

`stateMachine.test.js` covers the PM-only skip shape (source owner
refused naming `pm`, PM succeeds, history role, allowed-transitions
offering), absent/null legacy enforcement, and a pickup transition
under old vs new snapshots. `workflows.test.js` covers normalize
preserve/omit, validation (valid, `story_editor`, null, invalid),
create/publish snapshot persistence, clearing on update, flow-role
provisioning for an actor-only role, editor selector binding, and
an in-flight ticket resolving its v1 snapshot after v2 restricts
the move.

## 58. Required Prior Gate History: requiresHistory (ticket 443c1ca1)

### Problem

Dylan directive 2026-12-19: no video publishes without passing
review. Videos had gone public first with ticket state backfilled
afterwards, bypassing review off-system. The workflow graph forces
sequential states, but nothing enforces that the review gate was
actually passed before a ticket reaches its terminal state, and a
skip transition could silently bypass it. The platform needs a
guard a definition can attach to a (typically terminal) transition:
this move may execute only when named earlier moves are in the
ticket's history.

### Semantics (locked)

- A transition may carry an optional `requiresHistory`: a list of
  `{from, to}` state-code gate pairs. Absent or empty is today's
  behavior byte-identical. Present, every listed gate must appear
  in the ticket's applied transition history before the move may
  execute.
- Satisfaction: an applied (`result='applied'`) history row
  matching `{from, to}` counts; waiting and rejected rows never
  do. A later return/backward transition invalidates earlier gate
  passes — the gate must occur again after the most recent
  return/backward row. This is the whole point of the guard:
  review passed, then work sent back and changed, must be
  re-reviewed before publish; a stale pre-return review does not
  satisfy the gate. History rows carry no kind, so a past row's
  kind is read from the pinned definition transition matching its
  `{from, to}`; a pair the definition does not list (claim rows,
  waiting rows, moves from an older definition) is never a return.
- Enforcement sits in the transition endpoint after the existing
  role/reason/handoff/waiting checks pass, so an unauthorized
  caller learns nothing about gates. A missing gate is
  `409 gate_not_passed`, naming the first missing `{from, to}`
  pair in the message and in the structured `missingGate` field;
  no history row is written for the rejection (ch. 7 posture) and
  the ticket state is unchanged.
- Validation at definition authoring: entries must reference
  states defined in the workflow, `from != to`, duplicates are
  deduplicated, and the deduplicated list is capped at 10.
  Invalid entries fail validation cleanly, never silently
  dropped, or the designer would believe a publish is gated when
  it is not. A gate pair need not itself be a defined transition;
  the editor offers the defined transitions as the pick list.
- Storage: `normalizeDefinition` preserves `requiresHistory`
  (deduplicated, `{from, to}` pairs only); absent, `null` or empty
  stays absent in the stored JSON, so legacy definitions
  normalize byte-identically and clearing every gate restores the
  ungated move with no residue. Every transition-rebuild site was
  audited: normalize preserves; `definitionFromRow` /
  `definitionFromVersionRow` / `definitionSnapshotFromRow` pass
  transitions through; create/update publish snapshots carry the
  normalized transitions; the editor load (clone), duplicate
  draft (clone) and submit (spread) round-trip it, and state
  rename/remove re-point or strip gate pairs so they never
  dangle; quick-create and the example templates author new
  definitions and simply carry no `requiresHistory` (ungated).
- Enforcement reads the ticket's pinned snapshot definition, so
  publishing a version that adds or removes a gate never changes
  the rules under an in-flight ticket; existing workflows and
  in-flight tickets are unaffected, and nothing is republished by
  this change. Claim/pickup transitions may carry
  `requiresHistory` like any transition, with no special case: a
  pickup through the transitions endpoint is gated, while the
  in-place claim endpoint is an assignment, not a transition, and
  keeps its state-owner rule (the ch. 57 posture). Cancel stays
  the implicit PM-only rule and carries no gate. No migration;
  the built-in Default definition is unchanged.
- Platform capability only: this ticket does not edit the live
  YouTube definition. PM follow-up after delivery, via the admin
  editor: confirm the exact state codes against the live flow
  definition, set `upload -> published` to require the review
  gate history (per the decomposition: `review -> thumbnail_title`
  and `final_design_review -> review`), publish the new version,
  and upgrade the default Workspace pin. Partner Workspaces stay
  on their pinned version until separately upgraded.

### Editor

The Transitions table gains a "Gate history required" column
beside Actor role and the reason/handoff/waiting toggles: current
gates render as removable chips, and a dropdown of the workflow's
defined transitions (excluding the transition itself and gates
already listed, capped at 10) adds a pair. Load and save
round-trip the list; removing the last gate sends an empty list,
which normalize omits. Existing themed form controls only, so
dark mode stays dark and the mobile card layout carries the field
with its label.

### Tests

`stateMachine.test.js` covers `missingHistoryGate` directly:
applied-only counting, return/backward invalidation and
re-passing, ungated rules, allowed-transitions offering carrying
the gate list only when declared. `workflows.test.js` covers
normalize preserve/dedupe/omit, validation (defined states,
unknown state, loop, non-list, over-cap), create/publish snapshot
persistence, clearing on update, and editor binding.
`tickets.test.js` covers the endpoint: wrong-role caller learns
nothing, `409 gate_not_passed` naming the first missing gate with
the structured field, no history row and unchanged state,
multiple gates all required, return invalidation end to end,
publish after both gates pass post-return, legacy ungated
definition unchanged, and snapshot enforcement with an in-flight
ticket on the old snapshot unaffected.

## 59. Admin-Session Read-Only Workspace Oversight (ticket 26fed9ef)

Dylan directive 2026-12-22, option B: the human admin session
can filter All Tickets by any Workspace — including partner
Workspaces (youtube-james, youtube-dory) Dylan never joined —
for read-only oversight, without being added as a member. This
partially supersedes Workspace decision 3 (no admin break-glass)
for reads only.

### Visibility split

Visibility is two named sets in `server/workspaces.js`, so the
audit is greppable and a mutation caller cannot inherit the
widening by accident:

- `memberWorkspaceIds` — today's set, semantics unchanged:
  session memberships, a scoped key's one Workspace (while its
  owner remains a member), legacy NULL-scope key empty, degraded
  scoped key keeps its scope. Every mutation and management gate
  uses it (directly or via `memberRowVisibleTo` /
  `memberActorProjectIds`): create-target resolution, pin
  listing/upgrade, onboarding package gate, project/Workspace
  management, document create/upload/delete, claim, transition,
  plan, waiting, task writes, monitor ack, workflow
  create/move/set-active/update/delete.
- `readVisibleWorkspaceIds` — the member set, widened to every
  Workspace only when the actor context is a human admin session
  (`admin_session`, set in `resolveActorContext` only for
  `auth_type` session + human kind + `admin` role; the context
  then also carries `all_workspaces`). Read paths use it (via
  `rowVisibleTo` / `filterVisible` / `actorProjectIds`): ticket
  and document lists, detail, history, downloads, counts and
  aggregates (project `ticket_count`, admin overview), workflow
  list/detail/versions and active-workflow reads, task lists,
  the stalled list. Action offerings stay member-gated: the
  claimable queue excludes non-member rows and a non-member
  row's `next_transition` is null.

API-key actors — scoped or legacy, admin-owned or not — never
carry `admin_session` or the Workspace list, so their behavior
is byte-identical. A degraded actor context fails closed: the
widening is ignored even if a flag were present. Non-admin
non-members are unchanged (hidden everywhere, direct access
404); members are unchanged.

### Surfaces

`GET /api/workspaces` (`listMyWorkspaces`) returns every
Workspace for an admin session, each row marked `is_member`
(true membership, never faked) and `can_manage` (the real
manager gate, false for non-members). The All Tickets dropdown
labels the unfiltered option "All Workspaces" when any listed
Workspace is non-member, else "All my Workspaces"; non-member
options carry a "(read-only)" suffix. The legacy-unscoped
option and the group-by/status/waiting filter composition are
unchanged, and a filtered partner row always opens: detail,
history/transitions and attached documents read under the same
widened set. The creation picker and creation Workspace
resolution exclude non-member rows, and a non-member detail
renders without transition/claim/waiting/assign controls — the
UI hides only what the server already refuses, reusing the
existing capability flags. The project Workspace list is a read
and shows partner rows marked non-member/unmanageable; detail
and every management mutation remain member-gated 404s.

Read-only means read-only: an admin non-member's claim,
transition (including PM cancel), plan, waiting, create-into,
membership/role/key management, pin upgrade and ticket move
refusals are identical to decision 3 (same 404s, no history
row). No write path and no oversight audit log were added.

### Tests

`tickets.test.js`: admin session lists/opens/reads history of a
partner ticket with an empty claimable queue and null
next-step; claim/transition/cancel/plan/waiting/create refusals
unchanged; admin-owned scoped/legacy keys, degraded context and
non-admin unchanged. `workspaces.test.js`: context carries
oversight only for a human admin session; read/member set split
and member helpers never widen; `listMyWorkspaces` marks
non-members, pin/detail refusals unchanged, project list marks
the partner row. `projects.test.js`: counts include partner
Workspaces; assign/manage refusals unchanged.
`documents.test.js`: partner documents readable/downloadable,
delete/create/parent/upload refusals unchanged.
`admin.test.js`: overview aggregates cover every Workspace.
`ticketsList.test.js`: dropdown label, read-only suffix,
creation/detail gates in source.

## 60. Structured JSON Logging with Request Id (ticket a61209b4)

P1 only (Dylan approved 2026-12-31): structured logs and a
request id, zero new infrastructure, journald stays the sink.
A logs API/CLI (P2) and cross-service aggregation (P3) are out
of scope; only the shared field names are chosen with them in
mind. Before this ticket the backend had five ad-hoc
`console.*` sites (auth x2, database x2, the listen line), no
request correlation, and the DB pool had no `application_name`.

### Format

`server/logger.js` writes one JSON object per line to stdout
(`info`) / stderr (`warn`, `error`). Fields: `ts` (ISO 8601
UTC), `level` (`info`/`warn`/`error`), `source` (module name),
`service` (`relay-api`), `request_id` (current request, else
`null`), `msg`, plus allowlisted extras only (`method`, `path`,
`status`, `duration_ms`, `error`, `error_code`, `error_message`,
`actor_id`, `port`). Callers pass explicit fields; there is no
free-form object dumping — non-allowlisted keys and
non-primitive values are dropped, and keys matching secret
patterns (`key`, `token`, `password`, `authorization`,
`cookie`, `secret`) are dropped even if allowlisted later, as
defense in depth. `console.*` is banned in server code outside
`logger.js` and tests; a source assertion in `logger.test.js`
keeps it that way. dotenv loads with `quiet: true` in
`index.js`/`database.js` so its tip lines do not break the
one-JSON-object-per-line contract (verified by booting the
backend and parsing every output line).

### Request id and access line

nginx generates `$request_id` and passes it as `X-Request-Id`
on the `/api/` location only (`deploy/nginx/relay.conf`); the
backend honors a well-formed incoming id (8-128 chars,
`[A-Za-z0-9._-]`, starting alphanumeric — nginx ids are 32 hex,
UUIDs 36) and otherwise generates a UUID, so direct-to-API
requests and malformed/injection-shaped ids are covered. The id
is echoed in the `X-Request-Id` response header and carried in
`AsyncLocalStorage`, so every log line in the request includes
it without threading parameters. The middleware mounts first in
`server/index.js`, before CORS/body parsing/auth, so refusals
and parse failures are covered too. One access line per request
(`source: "http"`, `msg: "request"`): `method`, `path` (from
`originalUrl` with the query string cut off — queries can carry
tokens and are never logged), `status`, `duration_ms`,
`request_id`. The line fires on response `finish` or socket
`close` behind a once guard, so a client-aborted request still
gets exactly one access line and a completed one never gets two
(review fix on this ticket).

The nginx `/api/` location writes its own access log
(`/var/log/nginx/relay-api.access.log`, format
`relay_api_combined`: combined-like, but method + `$uri` path
only instead of `$request`, ending `request_id=$request_id`).
A location-level `access_log` replaces the inherited default
for that location only; every other location/service keeps its
existing logging (P3 territory). nginx's error log has no
custom format, so error-log correlation is by time and request
line only. Repo and live config must match (b6e3c619
precedent); the live sync and the one-request-traced-across-
both-logs check happen at deploy, with evidence in the ticket
handoff — this ticket changes the repo config only.

### What is never logged

Query strings, headers, request bodies, SQL text or parameters,
row data, API keys, passwords, session tokens. Error lines
carry name/code and message only when the message cannot embed
values: `errorFields(err)` drops the message for coded errors
(pg SQLSTATE), because pg messages/details can embed row
values (duplicate-key detail, constraint values), and the
caller supplies a generic `msg`; uncoded errors keep name +
message. Stack traces are never logged. An Express error
handler (`errorHandlerMiddleware`, mounted after the JSON body
parser and again at the end of the app) keeps that true on the
error path: without it, malformed JSON fell through to
Express's default handler — an HTML stack page to the client
and a stack trace on stderr. It logs a generic `msg` plus
`errorFields` (body-parser errors are coded, so the message
that can embed a body excerpt is dropped) and answers JSON,
preserving 400 (parse failure) / 413 (too large), 500
otherwise (review fix on this ticket). The five migrated
sites: database init success/failure, actor-context degraded
fallback, `requireAdminSession` refusal (error code, path,
actor id — the path fallback now also strips any query string),
and the listen line (port as a field).

### Database

The pg pool sets `application_name: 'relay-api'`, so Relay's
connections are identifiable in `pg_stat_activity` next to the
other services sharing the cluster.

### Tests

`logger.test.js` (11): JSON line shape and required fields;
allowlist/secret-pattern dropping with no secret value in the
line; `request_id` null outside / set inside
`AsyncLocalStorage`; id sanitization (nginx/UUID shapes
honored, malformed/oversized/injection shapes rejected);
`errorFields` pg rule (code only, no row values); middleware
integration on a bare express app (incoming id honored and
echoed, handler line carries the id, access line path has no
query string and no query values anywhere; malformed id
replaced by a UUID that matches the access line); error
handler (malformed JSON 400 / oversized 413 / route throw 500,
JSON answers only, no body or stack in response or log, one
JSON error line per failure); client abort still yields
exactly one access line and a completed request exactly one;
zero
`console.*` outside `logger.js`/tests; nginx conf assertions
(format carries `$request_id`, `X-Request-Id` on exactly the
`/api/` location, dedicated access log) and the pool
`application_name`.

## 61. Interactive/UI Acceptance Gate: Real-Path Click Evidence (ticket ef4d2c6e)

Functional verification of an interactive feature means
exercising it the way a user reaches it. A static check that
code or markup exists — grep, a successful build, HTML
presence — proves nothing about the click path, in particular
not about in-app/SPA navigation to the feature, clipboard or
permission prompts, or the target device/browser. This gate
makes that a standing rule on every surface agents read, so a
known-unverified item is never presented to Dylan for first
test.

### The rule

`interactive-evidence` in `WORK_MODE_RULES`
(`server/operatingRules.js`, the single source): interactive/UI
tickets require real-path evidence — a browser click-through
on the actual served origin, including in-app/SPA navigation
to the feature (not just a direct URL load), on the target
device/browser where relevant, exercising clipboard/permission
paths where the feature uses them. Static grep, build success,
and HTML existence are never functional pass evidence. The
tester verifies a known-unverified item first, or escalates
the blocker with an alternative verification proposal; missing
evidence means return the ticket, with no presentation to
Dylan. Because `STANDING_RULES` spreads `WORK_MODE_RULES`, the
rule renders in both the per-role onboarding document ("Your
work mode") and the project prompt bundle ("Standing
operating rules") from the one definition, and is served by
`GET /api/operating-rules` with the rest.

### Flow responsibilities

The Default flow's `BUILTIN_RESPONSIBILITIES`
(`server/workflows.js`) carry the gate on both sides:
`pending_review`/`in_review` require checking an
interactive/UI ticket carries a real-path evidence plan or
results and returning it when absent; `pending_test` requires
planning the click-through; `in_test` requires performing it,
attaching the filled tester acceptance checklist, returning
the ticket when evidence is absent, and never presenting a
known-unverified item to Dylan for first test. The live
stored Default workflow definition is a database row, so the
builtin text reaches live agents only when a new definition
version is published through the admin path and Workspace
pins are assessed (in-flight tickets keep their snapshots);
that publish step and its read-back evidence are recorded on
the ticket, not in code.

### Tester acceptance checklist

`TESTER_ACCEPTANCE_CHECKLIST` in `server/operatingRules.js`
(single source) is fill-in text rendered into the tester
role's onboarding document and the project prompt bundle.
Fields: path taken (served origin and in-app/SPA navigation
steps), device/browser, actions clicked (including
clipboard/permission prompts), observed result, evidence
attachment/link, and unverified items — which must be empty,
or each escalated with its blocker and an alternative
verification proposal.

This is a process gate: no transition is blocked in code
(`requiresHistory`, ch. 58, exists if hard enforcement is
wanted later), and stricter per-series gates (e.g. the
YouTube two-gate rules) are unchanged.

### Tests

`operatingRules.test.js` pins the rule counts/ids (work mode
6, standing 10) and asserts the gate end to end: rule present
in both rule sets with its key phrases, rendered in the
onboarding document and the prompt bundle, every checklist
line rendered in the bundle with all fields present, and the
four Default responsibilities carrying the gate text.

## 62. Ticket Create Guard: Project Required, Scope-Validated, No Orphans (ticket c9765876)

A create must never produce a ticket its creator cannot read.
Ticket 5caaea10 was created through the API without
`project_id`, landed legacy-unscoped, and was out of scope for
every scoped key — unreadable and uncancellable except through
an admin session. Uncategorized creation was deliberate legacy
behavior (`createTicket` accepted a null project and
`resolveCreationWorkspace` returned a null Workspace); that
path is now closed for tickets.

### Guard

`POST /api/tickets` requires a resolvable Project: explicit
`project_id`, or explicit `workspace_id` naming its Project.
Missing both answers `400 bad_request` naming `project_id`,
before any INSERT — no ticket is created. The resolved target
Workspace must be in the creator's member/key scope
(`memberWorkspaceIds` semantics): out-of-scope creation answers
the same existence-hiding `404 workspace_not_found` as before,
and admin-session read oversight (ch. 59) grants no creation.
Archived-Project `409 project_archived` and unknown-Project
`400 unknown_project` are unchanged. Pre-existing
legacy-unscoped tickets keep today's visibility; only new
orphan creation closes (deleting/migrating legacy rows and the
5caaea10 cleanup are out of scope).

Implementation: `resolveCreationWorkspace` takes
`requireProject` (ticket creation passes it; document filing
keeps the legacy unassigned path). Under a degraded actor a
`workspace_id` alone cannot name its Project (no lookup is
possible), so `requireProject` demands the explicit
`project_id` there too. `createTicket` then asserts the
read-back invariant before the INSERT: an enforcing actor's
ticket lands in a Workspace in its member/key scope, so the
creator can always GET what it just created. Two more read-back
shapes are refused the same way (review round): the route
passes the creator's assigned project and a mismatch answers
the detail route's `403 out_of_scope` before the INSERT
(membership in another Project's Workspace does not widen the
assignment), and a degraded scoped key's project/Workspace
pairing is validated against the Workspace row — or, when the
Workspace tables are missing in the migration window, against
the assigned project — failing closed with the 404 when
unverifiable, so a foreign Project cannot land in the key
Workspace. The guard applies
to every `createTicket` caller — the only production caller is
the authenticated route, which always passes an actor; there
is no silent internal bypass.

### Client and helper rules

The web client (`src/api.ts`) refuses to post a create with
neither `project_id` nor `workspace_id`. Create-ticket helpers
must require `project_id` and `workflow_id` and refuse to send
without them, check the target is in scope before creating,
read the ticket back after creating (project/workflow/status),
and escalate immediately if the read-back fails instead of
re-creating blindly. That rule text ships where agents read
it: the partner operating guide in `server/onboarding.js`
(prompt bundle and provisioning package) and the README API
section; duty helpers live outside the repo and are updated by
their owners. The bundled `relay-helper.sh` generated by
`server/onboarding.js` enforces the rule in the script itself
(review round): its `create` parses the JSON and refuses
missing `project_id`/`workflow_id` before sending, then reads
the created ticket back and verifies project/workflow/status,
escalating instead of blind-recreating on failure.

### Tests

Negative first (`tickets.test.js`): scoped key with neither id
(the 5caaea10 shape) is 400; scoped key into another Project's
Workspace, session non-member, and non-member admin session
are the identical 404; unknown Project 400 and archived 409
unchanged — every rejection leaves the ticket count unchanged.
Positive shapes read back through `getTicketDetail` as the
creator: `workspace_id`-only resolving its Project, normal
project create in two Projects, scoped key into its own
Workspace. Review-round shapes: assigned-project mismatch
(by project and by Workspace) is 403 with count unchanged and
the matching assignment reads back route-shaped; a degraded
scoped key minting a foreign Project into its Workspace (with
or without explicit `workspace_id`, and unverifiable in the
migration window) is 404 with count unchanged, while its own
Project still creates and reads back. `workspaces.test.js`
pins `requireProject` at the resolution layer, including the
degraded-actor shapes; `onboarding.test.js` pins the helper
script's create enforcement.
