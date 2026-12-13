# YouTube merge runbook (ticket b7afdef4, S5)

Merge the YouTube Topic Selection Project into the canonical
YouTube Video Production Project (renamed **YouTube**), so Dylan's
default Workspace holds both workflows with nine role slots across
eight unique roles. Design: `doc/design.md` ch. 49.

| Row | ID |
| --- | --- |
| Canonical Project (Video Production, becomes YouTube) | `f4441e54-7187-476f-be66-f9c7b550417d` |
| Topic Selection Project (becomes merged/archived) | `ef9319d6-2a7a-41bc-aee3-ab6ce3b7fd83` |
| Topic Selection workflow | `60da8220-166b-49d3-a0db-b827b02cbf30` |
| Video Production workflow (stays the chosen/default) | `67ed83d2-cf67-4851-a075-0caa3086694a` |

The script is `migrate-youtube-merge.mjs` in this directory. It
moves the Topic Selection workflow, tickets, documents, agents,
scoped keys and onboarding-sync rows into the canonical Project's
default Workspace, grants the nine explicit slot assignments,
deletes cross-workflow assignments of the slot agents, pins the
Topic Selection workflow in every canonical Workspace, tombstones
the moved agents in the old default Workspace, and marks the
Topic Selection Project merged/archived. IDs, history, links and
key values never change. Output is counts, ids and usernames
only — never key material.

## Order of operations

1. **Deploy first.** The merge needs migration 039
   (`projects.archived_at`, `merged_into_project_id`,
   `tickets.handoff_from_ticket_id`) and the narrowed migration
   036 backfill (agents are no longer backfilled into every
   workflow of a multi-workflow Project — without it, the first
   restart after the merge would re-grant the Topic Selection PM
   the Video Production PM slot). Merge `develop` to `main` under
   the usual deployment approval, let the auto-update restart the
   service, and confirm the columns exist:

   ```sql
   SELECT column_name FROM information_schema.columns
   WHERE table_name = 'projects'
     AND column_name IN ('archived_at', 'merged_into_project_id');
   -- expect 2 rows
   ```

2. **Back up.** Take a database dump before applying:

   ```sh
   pg_dump "$DB_NAME" > ~/relay-before-youtube-merge.sql
   ```

   (Connection settings are in the service `.env`; do not print
   them into logs or chat.)

3. **Dry-run and review the counts.** From the repo root on the
   VM (where `node_modules` and `.env` live):

   ```sh
   node deploy/youtube-merge/migrate-youtube-merge.mjs --dry-run
   ```

   Dry-run is one `READ ONLY` transaction: counts before, the
   planned change per step, preflight conflicts, and the
   verification checks against the current state. Postgres
   rejects writes in a read-only transaction, so a dry-run
   provably writes nothing. Send the counts to PM/Dylan for
   review before applying. Exit code 2 means preflight conflicts
   — resolve them, do not force.

4. **Apply** (only after the counts are approved):

   ```sh
   node deploy/youtube-merge/migrate-youtube-merge.mjs --apply
   ```

   One transaction under an advisory lock; verification runs
   inside the transaction and any failure rolls everything back.
   Idempotent: a second `--apply` changes nothing and still
   verifies.

5. **Verify live** (parent-level acceptance):
   - Dylan's default Workspace lists both workflows' tickets;
     the Topic Selection ticket that was in `handoff` and the
     production tickets are all present with history intact.
   - Dual-PM separation: the Topic Selection PM key cannot claim
     or transition a Video Production ticket (403 `wrong_role`)
     and vice versa; unlinked cross-workflow creation is refused
     the same way.
   - Handoff: the Topic Selection PM creates the linked
     production ticket in the same Workspace with
     `handoff_from_ticket_id` set to the selection ticket; the
     production PM claims it. Feedback reads the outcome through
     the link.
   - Creating a ticket in the archived Topic Selection Project
     answers 409 `project_archived` naming the canonical Project.
   - A fresh test Workspace under YouTube is isolated from
     Dylan's (its tickets invisible both ways), then remove the
     test Workspace's members/tickets or leave it empty.
   - Restart safety: after the next service restart, re-run the
     dry-run — every planned count is 0 and slot assignments are
     still exact (the narrowed 036 backfill must not re-grant
     cross-workflow slots).

6. **Update the automation and docs** (outside the repo):
   - `~/workspace/youtube/TOPIC-SELECTION.md`: canonical
     `project_id` is the YouTube Project, Topic Selection
     `workflow_id` unchanged, handoff opens the production ticket
     in the same Workspace with `handoff_from_ticket_id`.
   - Weekly topic-selection schedule/helper configuration: point
     project references at the canonical Project; agent keys and
     helper scripts are unchanged (key values never changed, only
     their Workspace scope).
   - Notify the YouTube role chats: one Project, two workflows,
     PM slots unchanged.

## Rollback

The merge preserves every ID, so rollback is a data move back,
not a restore — but the dump from step 2 is the guaranteed path
if anything looks wrong before new work lands in the merged
Workspace. Manual reverse, in one transaction, only while no new
Topic Selection tickets have been created in the canonical
Workspace since the merge (they would move back too):

1. `UPDATE projects SET archived_at = NULL, merged_into_project_id = NULL WHERE id = '<topic project>';`
2. Move tickets/documents with `workflow_id = '<topic workflow>'`
   (documents: those moved, by `project_id` + creation time)
   back to the Topic Selection Project and its default Workspace.
3. `UPDATE workflows SET project_id = '<topic project>' WHERE id = '<topic workflow>';`
4. Move the three topic agents' `users.project_id`, memberships,
   slot assignments, key scopes and onboarding-sync rows back;
   delete their canonical memberships/assignments and the
   tombstones in the old default Workspace.
5. Rename the canonical Project back to
   `YouTube Video Production`.

Prefer restoring the dump if the service can be stopped;
otherwise rehearse the reverse on the dry-run counts first.
