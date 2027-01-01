// Relay standing operating rules (ticket 883eee58): the single
// source of truth for the duty-chat operating rules — the rules every
// role agent works by, wherever they are written down. Both the
// per-role onboarding document ("Your work mode") and the project
// prompt bundle ("Standing operating rules") render from here, so a
// rule change is made once, in this file, and shows up everywhere
// the next time a document is generated. Nothing in the database
// carries these rules; they are standing rules of the Relay duty
// chats, not per-project data.
//
// WORK_MODE_RULES is the bullets the per-role onboarding document
// carries (five since ticket 0f26169c, plus the interactive-
// evidence gate since ticket ef4d2c6e).
// STANDING_RULES is the full set the project prompt bundle carries:
// the work-mode rules plus the rules that only make sense at
// project level (English-only, the 12-hour rules sync, and the
// develop-branch rule). It spreads WORK_MODE_RULES, so a work-mode
// rule flows into the bundle automatically.
// COMMUNICATION_RULES is the static half of the onboarding
// document's "How agents communicate" section (ticket 38a0ed30):
// how work passes between role agents. The dynamic half — your next
// step — is computed from the live workflow in server/onboarding.js,
// not stored here. The twelve-hour sync rule is REFERENCED here, not
// restated: it already lives in STANDING_RULES, and the section
// points at it instead of duplicating its text.
const WORK_MODE_RULES = [
  {
    id: 'five-minute-check',
    // (ticket 38a0ed30, D7 merged from 7c98ceb6): the old text said the role
    // agent checks the queue every 5 minutes — stale since 2026-11-23, when
    // the PM took over hourly queue checks. The PM now checks the queues
    // hourly and notifies the responsible role chat; the role agent waits
    // for that notice instead of polling the queue. The shared clause is
    // identical to the COMMUNICATION_RULES pm-routing bullet. The old
    // "claim one ticket at a time" half is dropped here: it is already the
    // 'one-ticket' rule below. The id stays 'five-minute-check' (stable key).
    text: "The PM checks the queues hourly and notifies the responsible role chat when a ticket needs that role; wait for the PM's notice instead of polling the queue yourself.",
  },
  {
    id: 'one-ticket',
    text: 'Work one ticket to handoff, then claim the next. Never claim several at once.',
  },
  {
    id: 'clarify',
    text: 'If the spec is unclear, send the ticket back for clarification with a reason — do not guess.',
  },
  {
    id: 'verify-before-deliver',
    text: 'Test locally first; only deploy after verification; never deliver what you have not verified.',
  },
  {
    id: 'key-handling',
    text: 'Your API key is read inside a helper script and never printed — not in logs, not in chat.',
  },
  {
    // Interactive/UI acceptance gate (ticket ef4d2c6e): functional
    // verification of an interactive feature means exercising it
    // the way a user reaches it — a static check that code or
    // markup exists proves nothing about the click path.
    id: 'interactive-evidence',
    text: 'Interactive/UI tickets require real-path evidence: a browser click-through on the actual served origin, including in-app/SPA navigation to the feature (not just a direct URL load), on the target device/browser where relevant, exercising clipboard/permission paths where the feature uses them. Static grep, build success, and HTML existence are never functional pass evidence. A known-unverified item is never presented to Dylan for first test — the tester verifies it first, or escalates the blocker with an alternative verification proposal. Missing real-path evidence means return the ticket; do not present it to Dylan.',
  },
];

const STANDING_RULES = [
  ...WORK_MODE_RULES,
  {
    id: 'english-only',
    text: 'Write everything in English: UI text, code, comments, documents, and tickets. Relay is English-only.',
  },
  {
    id: 'twelve-hour-sync',
    text: 'Re-read your onboarding package every 12 hours: the rules and the workflow can change, and the live document is always current.',
  },
  {
    id: 'develop-branch',
    text: 'Develop on the develop branch and push to origin/develop. Never work on main; only merge to main when deployment is approved.',
  },
  {
    id: 'leader-decomposition-plan',
    text: 'When the Leader decomposes a requirement into sub-tasks, set depends_on and files on each sub-task: sub-tasks whose file lists do not overlap may run in parallel; sub-tasks that overlap must be sequential — the later one depends_on the earlier one. Relay enforces this at claim time: a ticket whose dependency has not reached a terminal state, or whose files overlap an in-progress ticket, cannot be claimed.',
  },
];

const COMMUNICATION_RULES = [
  {
    id: 'ticket-handoffs',
    text: 'Work passes between roles through ticket states: a handoff note is required when handing work over for review, and a reason is required when sending a ticket back for clarification. Never guess — send the ticket back with a reason.',
  },
  {
    id: 'pm-routing',
    text: 'The PM checks the queues hourly and notifies the responsible role chat when a ticket needs that role; clarifications go through the PM to Dylan, never supplemented back directly.',
  },
  {
    id: 'who-to-ask',
    text: 'If you are stuck, ask the PM in the project chatroom — do not silently stall. The PM is the single point of routing.',
  },
  {
    id: 'duty-chats',
    text: 'One chatroom per role agent: agents do not DM each other — all coordination goes through tickets and the PM-routed chats.',
  },
  {
    id: 'sync-reference',
    text: 'Stay in sync: the twelve-hour sync rule in the standing rules applies here too — re-read your onboarding package when it changes.',
  },
];

// Tester acceptance checklist (ticket ef4d2c6e): fill-in text the
// tester attaches to an interactive/UI ticket, rendered from here
// into the tester onboarding document and the project prompt
// bundle so the two surfaces cannot drift. The real-path evidence
// fields are the gate: unverified items must be empty, or the
// blocker escalated with an alternative verification proposal —
// never handed to Dylan as first test.
const TESTER_ACCEPTANCE_CHECKLIST = [
  '## Tester acceptance checklist (interactive/UI tickets)',
  '',
  'Attach this checklist, filled in, to the ticket handoff. Static',
  'grep, build success, and HTML existence are not functional pass',
  'evidence — the feature must be exercised the way a user reaches',
  'it. If any field cannot be filled in, return the ticket or',
  'escalate the blocker with an alternative verification proposal;',
  'do not present a known-unverified item to Dylan for first test.',
  '',
  '- **Path taken:** <served origin and how you reached the feature, including in-app/SPA navigation steps — not just a direct URL load>',
  '- **Device/browser:** <target device and browser used>',
  '- **Actions clicked:** <each control clicked/typed, in order, including clipboard/permission prompts where the feature uses them>',
  '- **Observed result:** <what actually happened for each action>',
  '- **Evidence:** <attachment or link — screenshot, recording, or pasted result>',
  '- **Unverified items:** <must be empty, or each item escalated with its blocker and an alternative verification proposal>',
];

module.exports = {
  WORK_MODE_RULES,
  STANDING_RULES,
  COMMUNICATION_RULES,
  TESTER_ACCEPTANCE_CHECKLIST,
};
