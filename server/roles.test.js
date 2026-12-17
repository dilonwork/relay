// UI&UX role lists unit tests (no live database needed).
// Run: node server/roles.test.js
// The role lists live in five places and must agree (design doc ch. 14):
// backend server/auth.js and server/stateMachine.js (server/workflows.js
// derives its list from stateMachine), frontend src/helpers.ts and
// src/workflowQuickCreate.ts (whose list is private, so it is covered
// by server/workflowQuickCreate.test.js instead). Node requires the .ts
// file directly (type stripping), so the test exercises the exact code
// the frontend runs.
const assert = require('node:assert/strict');
const auth = require('./auth.js');
const sm = require('./stateMachine.js');
const workflows = require('./workflows.js');
const helpers = require('../src/helpers.ts');

let passed = 0;
function ok(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { passed++; console.log(`  ✓ ${name}`); })
    .catch((err) => { console.error(`  ✗ ${name}\n    ${err.message}`); process.exitCode = 1; });
}

(async () => {
  console.log('roles');

  await ok('ui_ux is a workflow role everywhere, labelled UI&UX', () => {
    for (const list of [auth.WORKFLOW_ROLES, sm.ROLES, workflows.WORKFLOW_ROLES, helpers.WORKFLOW_ROLES]) {
      assert.ok(list.includes('ui_ux'), JSON.stringify(list));
    }
    assert.ok(auth.ALL_ROLES.includes('ui_ux'));
    assert.ok(helpers.ALL_ROLES.includes('ui_ux'));
    assert.equal(helpers.ROLE_LABELS.ui_ux, 'UI&UX');
  });

  await ok('video_producer is a workflow role everywhere, labelled Video Producer', () => {
    for (const list of [auth.WORKFLOW_ROLES, sm.ROLES, workflows.WORKFLOW_ROLES, helpers.WORKFLOW_ROLES]) {
      assert.ok(list.includes('video_producer'), JSON.stringify(list));
    }
    assert.ok(auth.ALL_ROLES.includes('video_producer'));
    assert.ok(helpers.ALL_ROLES.includes('video_producer'));
    assert.equal(helpers.ROLE_LABELS.video_producer, 'Video Producer');
  });

  await ok('story_editor is a workflow role everywhere, labelled Story Editor (ticket e599f389)', () => {
    for (const list of [auth.WORKFLOW_ROLES, sm.ROLES, workflows.WORKFLOW_ROLES, helpers.WORKFLOW_ROLES]) {
      assert.ok(list.includes('story_editor'), JSON.stringify(list));
    }
    assert.ok(auth.ALL_ROLES.includes('story_editor'));
    assert.ok(helpers.ALL_ROLES.includes('story_editor'));
    assert.equal(helpers.ROLE_LABELS.story_editor, 'Story Editor');
    // A typo is not a role anywhere.
    for (const list of [auth.WORKFLOW_ROLES, sm.ROLES, auth.ALL_ROLES, helpers.ALL_ROLES]) {
      assert.ok(!list.includes('storyeditor'), JSON.stringify(list));
    }
    // Distinct from pm: PM doubling is staffing, not an alias.
    assert.notEqual(auth.WORKFLOW_ROLES.indexOf('story_editor'), auth.WORKFLOW_ROLES.indexOf('pm'));
  });

  await ok('planner, worker and reporter are workflow roles everywhere, labelled', () => {
    for (const role of ['planner', 'worker', 'reporter']) {
      for (const list of [auth.WORKFLOW_ROLES, sm.ROLES, workflows.WORKFLOW_ROLES, helpers.WORKFLOW_ROLES]) {
        assert.ok(list.includes(role), `${role} missing from ${JSON.stringify(list)}`);
      }
      assert.ok(auth.ALL_ROLES.includes(role));
      assert.ok(helpers.ALL_ROLES.includes(role));
    }
    assert.equal(helpers.ROLE_LABELS.planner, 'Planner');
    assert.equal(helpers.ROLE_LABELS.worker, 'Worker');
    assert.equal(helpers.ROLE_LABELS.reporter, 'Reporter');
  });

  await ok('guest is an account role, labelled Guest, never a workflow role', () => {
    // Guest reads with PM's visibility but takes no transition, so it
    // is an account role like admin: in ALL_ROLES, never in any
    // WORKFLOW_ROLES list, and no workflow may name it as the role
    // responsible for a state.
    assert.ok(auth.ALL_ROLES.includes('guest'));
    assert.ok(helpers.ALL_ROLES.includes('guest'));
    assert.equal(helpers.ROLE_LABELS.guest, 'Guest');
    for (const list of [auth.WORKFLOW_ROLES, sm.ROLES, workflows.WORKFLOW_ROLES, helpers.WORKFLOW_ROLES]) {
      assert.ok(!list.includes('guest'), JSON.stringify(list));
    }
    for (const t of sm.BUILTIN_DEFINITION.transitions) {
      assert.notEqual(t.role, 'guest');
    }
    for (const entry of Object.values(workflows.BUILTIN_WORKFLOW_ROLES)) {
      assert.notEqual(entry.role, 'guest');
    }
    // No transition is offered to a guest, from any state.
    assert.deepEqual(sm.allowedTransitions({ status: 'pending_dev' }, 'guest'), []);
    assert.deepEqual(sm.allowedTransitions({ status: 'requirement' }, 'guest'), []);
  });

  await ok('the backend and frontend role lists agree', () => {
    assert.deepEqual([...workflows.WORKFLOW_ROLES], [...sm.ROLES]);
    assert.deepEqual([...helpers.WORKFLOW_ROLES], [...sm.ROLES]);
    assert.deepEqual([...helpers.ALL_ROLES], [...sm.ROLES, 'guest', 'admin']);
    assert.deepEqual([...auth.ALL_ROLES], [...auth.WORKFLOW_ROLES, 'guest', 'admin']);
  });

  await ok('the built-in 14-state flow is unchanged: no ui_ux, video_producer, story_editor, planner, worker or reporter anywhere', () => {
    for (const role of ['ui_ux', 'video_producer', 'story_editor', 'planner', 'worker', 'reporter']) {
      for (const entry of Object.values(workflows.BUILTIN_WORKFLOW_ROLES)) {
        assert.notEqual(entry.role, role);
      }
      for (const t of sm.BUILTIN_DEFINITION.transitions) {
        assert.notEqual(t.role, role);
      }
    }
  });

  console.log(`\n${passed} role list tests passed.`);
})();
