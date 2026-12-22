// Relay document service unit tests (no live database needed).
// Run: node server/documents.test.js
// Same pattern as workflows.test.js: an in-memory FakeDb implementing
// the { query, withTransaction } interface, understanding exactly the
// SQL the document service issues.
const assert = require('node:assert/strict');
const documents = require('./documents.js');

let passed = 0;
function ok(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { passed++; console.log(`  ✓ ${name}`); })
    .catch((err) => { console.error(`  ✗ ${name}\n    ${err.message}`); process.exitCode = 1; });
}

// In-memory stand-in for the pg pool: understands exactly the SQL
// statements the document service issues, nothing else.
class FakeDb {
  constructor() {
    this.categories = [
      { id: 'cat-proto', name: 'Prototype', created_by: 'system', created_at: '2026-11-12T00:00:00.000Z' },
      { id: 'cat-undef', name: 'Undefined', created_by: 'system', created_at: '2026-11-12T00:00:01.000Z' },
    ];
    this.documents = [];
    this.tickets = [];
    this.workflows = [];
    this.workflowVersions = [];
    this.projects = [
      { id: 'proj-1', name: 'Relay', description: '' },
      { id: 'proj-2', name: 'WebTracker', description: '' },
    ];
    this.workspaces = [];
    this.seq = 0;
  }

  // Seed a Workspace (ticket fdc8d948, S2).
  seedWorkspace({ id, project_id = 'proj-1', is_default = true, name = 'Default' } = {}) {
    const row = {
      id: id || `ws-${++this.seq}`, project_id, name, is_default,
      created_by: 'system', created_at: this._now(), updated_at: this._now(),
    };
    this.workspaces.push(row);
    return row;
  }

  _norm(sql) {
    return sql.replace(/\s+/g, ' ').trim();
  }

  _now() {
    // Monotonic timestamps so ORDER BY created_at matches insertion order.
    return new Date(Date.now() + this.seq * 1000).toISOString();
  }

  seedDocument({ id, project_id = 'proj-1', category_id = 'cat-proto', title = 'Seed doc', content = '', source = 'manual', implementation_ticket_id = null, parent_document_id = null, workspace_id = null }) {
    const row = {
      id: id || `doc-${++this.seq}`,
      project_id,
      category_id,
      title,
      content,
      source,
      implementation_ticket_id,
      parent_document_id,
      workspace_id,
      created_by: 'pm-1',
      created_at: this._now(),
      updated_at: this._now(),
    };
    this.documents.push(row);
    return row;
  }

  // Seed a ticket for the implementation-badge attach (only id and
  // status matter) and for the agent upload rule (assignee_id,
  // project_id, status and workflow_id decide whether the holder may
  // upload; a ticket with no workflow_id follows the built-in flow).
  seedTicket({ id, status = 'requirement', assignee_id = null, project_id = null, workflow_id = null, workflow_version_id = null, workspace_id = null }) {
    const row = { id: id || `ticket-${++this.seq}`, status, assignee_id, project_id, workflow_id, workflow_version_id, workspace_id };
    this.tickets.push(row);
    return row;
  }

  // Seed a workflow version snapshot row (ticket 0dec4b81, S3): the
  // upload anchor judges a snapshot ticket by this definition, not
  // the workflow row's live one.
  seedWorkflowVersion({ id, workflow_id, version = 1, definition }) {
    const row = { id: id || `wfver-${++this.seq}`, workflow_id, version, definition };
    this.workflowVersions.push(row);
    return row;
  }

  // Seed a workflow row (states/transitions/roles as stored JSONB) for
  // the agent upload rule: a ticket's in-progress status is judged
  // against its own workflow definition.
  seedWorkflow({ id, name = 'Seed workflow', project_id = null, states = [], transitions = [], roles = {} }) {
    const row = { id: id || `wf-${++this.seq}`, name, project_id, states, transitions, roles };
    this.workflows.push(row);
    return row;
  }

  async query(text, params = []) {
    const sql = this._norm(text);

    if (/^SELECT \* FROM projects WHERE id = \$1/.test(sql)) {
      const p = this.projects.find((x) => x.id === params[0]);
      return { rows: p ? [{ ...p }] : [] };
    }
    if (sql === 'SELECT id, status, workspace_id, workflow_id, workflow_version_id FROM tickets WHERE id = ANY($1)') {
      return { rows: this.tickets.filter((t) => params[0].includes(t.id)).map((t) => ({ id: t.id, status: t.status, workspace_id: t.workspace_id || null, workflow_id: t.workflow_id || null, workflow_version_id: t.workflow_version_id || null })) };
    }
    if (sql === 'SELECT status, workflow_id, workflow_version_id, assignee_id, workspace_id FROM tickets WHERE project_id = $1') {
      return {
        rows: this.tickets
          .filter((t) => t.project_id === params[0])
          .map((t) => ({ status: t.status, workflow_id: t.workflow_id || null, workflow_version_id: t.workflow_version_id || null, assignee_id: t.assignee_id || null, workspace_id: t.workspace_id || null })),
      };
    }
    if (sql === 'SELECT * FROM workflow_versions WHERE id = $1') {
      const v = this.workflowVersions.find((x) => x.id === params[0]);
      return { rows: v ? [{ ...v }] : [] };
    }
    if (sql.startsWith('SELECT * FROM workspaces WHERE project_id = $1 AND is_default')) {
      const w = this.workspaces.find((x) => x.project_id === params[0] && x.is_default);
      return { rows: w ? [{ ...w }] : [] };
    }
    if (sql.startsWith('SELECT * FROM workspaces WHERE id = $1')) {
      const w = this.workspaces.find((x) => x.id === params[0]);
      return { rows: w ? [{ ...w }] : [] };
    }
    if (sql === 'SELECT * FROM workflows WHERE id = $1') {
      const w = this.workflows.find((x) => x.id === params[0]);
      return { rows: w ? [{ ...w }] : [] };
    }
    if (sql === 'SELECT * FROM documents WHERE id = $1') {
      const d = this.documents.find((x) => x.id === params[0]);
      return { rows: d ? [{ ...d }] : [] };
    }
    if (sql === 'SELECT * FROM document_categories WHERE id = $1') {
      const c = this.categories.find((x) => x.id === params[0]);
      return { rows: c ? [{ ...c }] : [] };
    }
    if (sql === 'SELECT * FROM document_categories ORDER BY name ASC, id ASC') {
      return { rows: [...this.categories].sort((a, b) => a.name.localeCompare(b.name)).map((c) => ({ ...c })) };
    }
    if (sql === 'INSERT INTO document_categories (name, created_by) VALUES ($1, $2) RETURNING *') {
      if (this.categories.some((c) => c.name === params[0])) {
        const err = new Error('duplicate key value violates unique constraint "idx_document_categories_name"');
        err.code = '23505';
        throw err;
      }
      const row = { id: `cat-${++this.seq}`, name: params[0], created_by: params[1], created_at: this._now() };
      this.categories.push(row);
      return { rows: [{ ...row }] };
    }
    if (sql === 'SELECT id, parent_document_id, title, workspace_id FROM documents WHERE parent_document_id = ANY($1) ORDER BY created_at ASC, id ASC') {
      const rows = this.documents
        .filter((d) => params[0].includes(d.parent_document_id))
        .sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : a.id < b.id ? -1 : 1))
        .map((d) => ({ id: d.id, parent_document_id: d.parent_document_id, title: d.title, workspace_id: d.workspace_id || null }));
      return { rows };
    }
    if (sql === 'SELECT * FROM documents WHERE category_id = $1 AND project_id = $2 AND parent_document_id IS NULL ORDER BY created_at ASC, id ASC') {
      return { rows: this.documents.filter((d) => d.category_id === params[0] && d.project_id === params[1] && !d.parent_document_id).map((d) => ({ ...d })) };
    }
    if (sql === 'SELECT * FROM documents WHERE category_id = $1 AND project_id IS NULL AND parent_document_id IS NULL ORDER BY created_at ASC, id ASC') {
      return { rows: this.documents.filter((d) => d.category_id === params[0] && !d.project_id && !d.parent_document_id).map((d) => ({ ...d })) };
    }
    if (sql === 'SELECT * FROM documents WHERE category_id = $1 AND parent_document_id IS NULL ORDER BY created_at ASC, id ASC') {
      return { rows: this.documents.filter((d) => d.category_id === params[0] && !d.parent_document_id).map((d) => ({ ...d })) };
    }
    if (sql === 'SELECT * FROM documents WHERE project_id = $1 AND parent_document_id IS NULL ORDER BY created_at ASC, id ASC') {
      return { rows: this.documents.filter((d) => d.project_id === params[0] && !d.parent_document_id).map((d) => ({ ...d })) };
    }
    if (sql === 'SELECT * FROM documents WHERE project_id IS NULL AND parent_document_id IS NULL ORDER BY created_at ASC, id ASC') {
      return { rows: this.documents.filter((d) => !d.project_id && !d.parent_document_id).map((d) => ({ ...d })) };
    }
    if (sql === 'SELECT * FROM documents WHERE parent_document_id IS NULL ORDER BY created_at ASC, id ASC') {
      return { rows: this.documents.filter((d) => !d.parent_document_id).map((d) => ({ ...d })) };
    }
    if (sql === 'INSERT INTO documents (title, category_id, project_id, content, source, created_by, parent_document_id, workspace_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *') {
      const row = {
        id: `doc-${++this.seq}`,
        title: params[0],
        category_id: params[1],
        project_id: params[2],
        content: params[3],
        source: params[4],
        implementation_ticket_id: null,
        parent_document_id: params[6] || null,
        workspace_id: params[7] || null,
        created_by: params[5],
        created_at: this._now(),
        updated_at: this._now(),
      };
      this.documents.push(row);
      return { rows: [{ ...row }] };
    }
    if (sql === 'DELETE FROM documents WHERE id = $1 RETURNING *') {
      const i = this.documents.findIndex((d) => d.id === params[0]);
      if (i < 0) return { rows: [] };
      const [row] = this.documents.splice(i, 1);
      return { rows: [{ ...row }] };
    }
    throw new Error(`FakeDb does not understand: ${sql}`);
  }

  async withTransaction(fn) {
    return fn(this);
  }
}

const PM = ['pm'];
const ADMIN = ['admin'];
const ENGINEER = ['engineer'];

async function main() {
  await ok('slugifyTitle: ascii titles become kebab-case filenames', () => {
    assert.equal(documents.slugifyTitle('My Spec v2'), 'my-spec-v2');
    assert.equal(documents.slugifyTitle('  Prototype: login flow! '), 'prototype-login-flow');
  });

  await ok('slugifyTitle: unicode letters survive, unusable titles fall back', () => {
    assert.equal(documents.slugifyTitle('規格書 v1'), '規格書-v1');
    assert.equal(documents.slugifyTitle('!!!'), 'document');
    assert.equal(documents.slugifyTitle('   '), 'document');
  });

  await ok('slugifyTitle: long titles are capped at 80 characters', () => {
    const slug = documents.slugifyTitle('a'.repeat(100));
    assert.equal(slug.length, 80);
    assert.equal(slug, 'a'.repeat(80));
  });

  await ok('listDocumentCategories returns the two seeded defaults, Prototype first', async () => {
    const db = new FakeDb();
    const rows = await documents.listDocumentCategories(db);
    assert.deepEqual(rows.map((r) => r.name), ['Prototype', 'Undefined']);
  });

  await ok('createDocumentCategory: PM creates one, duplicate name is 409', async () => {
    const db = new FakeDb();
    const created = await documents.createDocumentCategory(db, { actorId: 'pm-1', actorRoles: PM, name: 'Design' });
    assert.equal(created.ok, true);
    assert.equal(created.status, 201);
    assert.equal(created.category.name, 'Design');
    const dup = await documents.createDocumentCategory(db, { actorId: 'pm-1', actorRoles: PM, name: 'Design' });
    assert.equal(dup.ok, false);
    assert.equal(dup.status, 409);
    assert.equal(dup.error, 'category_name_taken');
  });

  await ok('createDocumentCategory: engineer is refused, missing name is 400', async () => {
    const db = new FakeDb();
    const refused = await documents.createDocumentCategory(db, { actorId: 'eng-1', actorRoles: ENGINEER, name: 'Design' });
    assert.equal(refused.ok, false);
    assert.equal(refused.status, 403);
    assert.equal(refused.error, 'wrong_role');
    const missing = await documents.createDocumentCategory(db, { actorId: 'pm-1', actorRoles: PM, name: '  ' });
    assert.equal(missing.ok, false);
    assert.equal(missing.status, 400);
  });

  await ok('createDocument: PM files one with project and category', async () => {
    const db = new FakeDb();
    const created = await documents.createDocument(db, {
      actorId: 'pm-1', actorRoles: PM,
      title: '  Login prototype  ', categoryId: 'cat-proto', projectId: 'proj-1',
      content: '# Login\nA prototype spec.',
    });
    assert.equal(created.ok, true);
    assert.equal(created.status, 201);
    assert.equal(created.document.title, 'Login prototype');
    assert.equal(created.document.category_id, 'cat-proto');
    assert.equal(created.document.project_id, 'proj-1');
    assert.equal(created.document.content, '# Login\nA prototype spec.');
    assert.equal(created.document.source, 'manual');
  });

  await ok('createDocument: admin may file, engineer may not', async () => {
    const db = new FakeDb();
    const byAdmin = await documents.createDocument(db, {
      actorId: 'adm-1', actorRoles: ADMIN,
      title: 'Admin doc', categoryId: 'cat-undef', projectId: null, content: '',
    });
    assert.equal(byAdmin.ok, true);
    assert.equal(byAdmin.document.project_id, null);
    const byEngineer = await documents.createDocument(db, {
      actorId: 'eng-1', actorRoles: ENGINEER,
      title: 'Eng doc', categoryId: 'cat-undef', projectId: null, content: '',
    });
    assert.equal(byEngineer.ok, false);
    assert.equal(byEngineer.status, 403);
    assert.equal(byEngineer.error, 'wrong_role');
  });

  await ok('createDocument: missing title/category and unknown category/project are 400', async () => {
    const db = new FakeDb();
    const noTitle = await documents.createDocument(db, { actorId: 'pm-1', actorRoles: PM, title: ' ', categoryId: 'cat-proto', projectId: null });
    assert.equal(noTitle.status, 400);
    const noCategory = await documents.createDocument(db, { actorId: 'pm-1', actorRoles: PM, title: 'T', categoryId: null, projectId: null });
    assert.equal(noCategory.status, 400);
    const badCategory = await documents.createDocument(db, { actorId: 'pm-1', actorRoles: PM, title: 'T', categoryId: 'cat-nope', projectId: null });
    assert.equal(badCategory.status, 400);
    assert.equal(badCategory.error, 'unknown_category');
    const badProject = await documents.createDocument(db, { actorId: 'pm-1', actorRoles: PM, title: 'T', categoryId: 'cat-proto', projectId: 'proj-nope' });
    assert.equal(badProject.status, 400);
    assert.equal(badProject.error, 'unknown_project');
  });

  await ok('uploadDocument: engineer uploads base64 content, source is agent', async () => {
    const db = new FakeDb();
    db.seedTicket({ assignee_id: 'eng-1', project_id: 'proj-1', status: 'in_dev' });
    const content = '# 規格書\nLogin flow — step 1.\n';
    const uploaded = await documents.uploadDocument(db, {
      actorId: 'eng-1', actorRoles: ENGINEER,
      title: '  Agent spec  ', categoryId: 'cat-proto', projectId: 'proj-1',
      contentBase64: Buffer.from(content, 'utf8').toString('base64'),
    });
    assert.equal(uploaded.ok, true);
    assert.equal(uploaded.status, 201);
    assert.equal(uploaded.document.title, 'Agent spec');
    assert.equal(uploaded.document.category_id, 'cat-proto');
    assert.equal(uploaded.document.project_id, 'proj-1');
    assert.equal(uploaded.document.content, content);
    assert.equal(uploaded.document.source, 'agent');
  });

  await ok('uploadDocument: uploaded document is listed and downloads byte-identical', async () => {
    const db = new FakeDb();
    db.seedTicket({ assignee_id: 'eng-1', project_id: 'proj-2', status: 'in_dev' });
    const content = '# A\nUnicode: 規格書 ✓\n';
    const uploaded = await documents.uploadDocument(db, {
      actorId: 'eng-1', actorRoles: ENGINEER,
      title: 'Round trip', categoryId: 'cat-proto', projectId: 'proj-2',
      contentBase64: Buffer.from(content, 'utf8').toString('base64'),
    });
    assert.equal(uploaded.ok, true);
    const listed = await documents.listDocuments(db, { projectId: 'proj-2' });
    assert.deepEqual(listed.map((d) => d.title), ['Round trip']);
    assert.equal(listed[0].content, content);
    const dl = await documents.downloadDocument(db, uploaded.document.id, {});
    assert.equal(dl.ok, true);
    assert.equal(dl.document.content, content);
    assert.equal(dl.filename, 'round-trip.md');
  });

  await ok('uploadDocument: the upload rule admits agents with an in-progress ticket; PM/Admin file via POST /api/documents, guest is refused', async () => {
    const db = new FakeDb();
    const b64 = Buffer.from('x', 'utf8').toString('base64');
    // PM and Admin hold no in-progress ticket: the upload path is the
    // agent path, and they file through POST /api/documents instead.
    for (const [name, roles] of [['pm', PM], ['admin', ADMIN]]) {
      const refused = await documents.uploadDocument(db, {
        actorId: `${name}-1`, actorRoles: roles,
        title: `By ${name}`, categoryId: 'cat-proto', projectId: 'proj-1', contentBase64: b64,
      });
      assert.equal(refused.ok, false, `${name} should not upload without an in-progress ticket`);
      assert.equal(refused.status, 403);
      assert.equal(refused.error, 'no_in_progress_ticket');
    }
    // Agent roles with an in-progress ticket in the project may upload.
    for (const [name, roles] of [['engineer', ENGINEER], ['tester', ['tester']], ['reviewer', ['reviewer']]]) {
      db.seedTicket({ assignee_id: `${name}-1`, project_id: 'proj-1', status: 'in_dev' });
      const uploaded = await documents.uploadDocument(db, {
        actorId: `${name}-1`, actorRoles: roles,
        title: `By ${name}`, categoryId: 'cat-proto', projectId: 'proj-1', contentBase64: b64,
      });
      assert.equal(uploaded.ok, true, `${name} should be able to upload`);
      assert.equal(uploaded.status, 201);
    }
    const refused = await documents.uploadDocument(db, {
      actorId: 'guest-1', actorRoles: ['guest'],
      title: 'By guest', categoryId: 'cat-proto', projectId: 'proj-1', contentBase64: b64,
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.status, 403);
    assert.equal(refused.error, 'wrong_role');
  });

  await ok('uploadDocument: missing title/category/content and unknown category/project are 400', async () => {
    const db = new FakeDb();
    db.seedTicket({ assignee_id: 'eng-1', project_id: 'proj-1', status: 'in_dev' });
    const b64 = Buffer.from('x', 'utf8').toString('base64');
    const base = { actorId: 'eng-1', actorRoles: ENGINEER, title: 'T', categoryId: 'cat-proto', projectId: 'proj-1', contentBase64: b64 };
    const noTitle = await documents.uploadDocument(db, { ...base, title: ' ' });
    assert.equal(noTitle.status, 400);
    const noCategory = await documents.uploadDocument(db, { ...base, categoryId: null });
    assert.equal(noCategory.status, 400);
    const badCategory = await documents.uploadDocument(db, { ...base, categoryId: 'cat-nope' });
    assert.equal(badCategory.status, 400);
    assert.equal(badCategory.error, 'unknown_category');
    const badProject = await documents.uploadDocument(db, { ...base, projectId: 'proj-nope' });
    assert.equal(badProject.status, 400);
    assert.equal(badProject.error, 'unknown_project');
    const noContent = await documents.uploadDocument(db, { ...base, contentBase64: undefined });
    assert.equal(noContent.status, 400);
    const nonString = await documents.uploadDocument(db, { ...base, contentBase64: 123 });
    assert.equal(nonString.status, 400);
  });

  await ok('uploadDocument: project_id is required — an upload without one is 403 (ticket d8fced2a)', async () => {
    const db = new FakeDb();
    db.seedTicket({ assignee_id: 'eng-1', project_id: 'proj-2', status: 'in_dev' });
    const b64 = Buffer.from('x', 'utf8').toString('base64');
    // With a project: stored and returned, listed under that project.
    const withProject = await documents.uploadDocument(db, {
      actorId: 'eng-1', actorRoles: ENGINEER,
      title: 'With project', categoryId: 'cat-proto', projectId: 'proj-2', contentBase64: b64,
    });
    assert.equal(withProject.ok, true);
    assert.equal(withProject.document.project_id, 'proj-2');
    assert.deepEqual((await documents.listDocuments(db, { projectId: 'proj-2' })).map((d) => d.title), ['With project']);
    // Without a project: no ticket can anchor the upload, so it is
    // refused — the old "filed as Unassigned" behaviour is gone from
    // this path (ticket d8fced2a); unassigned filing stays available
    // to PM/Admin through POST /api/documents.
    const noProject = await documents.uploadDocument(db, {
      actorId: 'eng-1', actorRoles: ENGINEER,
      title: 'No project', categoryId: 'cat-proto', projectId: undefined, contentBase64: b64,
    });
    assert.equal(noProject.ok, false);
    assert.equal(noProject.status, 403);
    assert.equal(noProject.error, 'no_in_progress_ticket');
    // Unknown project is still 400 when one is given.
    const badProject = await documents.uploadDocument(db, {
      actorId: 'eng-1', actorRoles: ENGINEER,
      title: 'Bad project', categoryId: 'cat-proto', projectId: 'proj-nope', contentBase64: b64,
    });
    assert.equal(badProject.status, 400);
    assert.equal(badProject.error, 'unknown_project');
  });

  await ok('uploadDocument: malformed base64 and non-UTF8 bytes are 400 invalid_content', async () => {
    const db = new FakeDb();
    db.seedTicket({ assignee_id: 'eng-1', project_id: 'proj-1', status: 'in_dev' });
    const base = { actorId: 'eng-1', actorRoles: ENGINEER, title: 'T', categoryId: 'cat-proto', projectId: 'proj-1' };
    const garbage = await documents.uploadDocument(db, { ...base, contentBase64: 'not base64!!!' });
    assert.equal(garbage.status, 400);
    assert.equal(garbage.error, 'invalid_content');
    // Valid alphabet but missing padding: canonical base64 only.
    const unpadded = await documents.uploadDocument(db, { ...base, contentBase64: 'SGVsbG8' });
    assert.equal(unpadded.status, 400);
    assert.equal(unpadded.error, 'invalid_content');
    // Valid base64, but the bytes are not UTF-8 text.
    const binary = await documents.uploadDocument(db, { ...base, contentBase64: Buffer.from([0xff, 0xfe]).toString('base64') });
    assert.equal(binary.status, 400);
    assert.equal(binary.error, 'invalid_content');
    // Empty content is a valid (zero-byte) file.
    const empty = await documents.uploadDocument(db, { ...base, contentBase64: '' });
    assert.equal(empty.ok, true);
    assert.equal(empty.document.content, '');
  });

  await ok('uploadDocument: content over 1 MiB is 413, exactly 1 MiB is 201', async () => {
    const db = new FakeDb();
    db.seedTicket({ assignee_id: 'eng-1', project_id: 'proj-1', status: 'in_dev' });
    const limit = documents.MAX_AGENT_UPLOAD_BYTES;
    assert.equal(limit, 1024 * 1024);
    const over = await documents.uploadDocument(db, {
      actorId: 'eng-1', actorRoles: ENGINEER,
      title: 'Too big', categoryId: 'cat-proto', projectId: 'proj-1',
      contentBase64: Buffer.from('a'.repeat(limit + 1), 'utf8').toString('base64'),
    });
    assert.equal(over.status, 413);
    assert.equal(over.error, 'content_too_large');
    const exact = await documents.uploadDocument(db, {
      actorId: 'eng-1', actorRoles: ENGINEER,
      title: 'Exactly at the cap', categoryId: 'cat-proto', projectId: 'proj-1',
      contentBase64: Buffer.from('a'.repeat(limit), 'utf8').toString('base64'),
    });
    assert.equal(exact.ok, true);
    assert.equal(exact.status, 201);
  });

  await ok('uploadDocument: the upload follows the ticket project, not the assigned project (ticket d8fced2a)', async () => {
    const db = new FakeDb();
    const b64 = Buffer.from('x', 'utf8').toString('base64');
    // eng-1 is assigned to proj-1 but holds an in-progress ticket in
    // proj-2: uploading a prototype to proj-2 succeeds. The service
    // no longer receives the caller's assignment at all — the upload
    // follows the ticket.
    db.seedTicket({ assignee_id: 'eng-1', project_id: 'proj-2', status: 'in_dev' });
    const crossProject = await documents.uploadDocument(db, {
      actorId: 'eng-1', actorRoles: ENGINEER,
      title: 'Cross project', categoryId: 'cat-proto', projectId: 'proj-2', contentBase64: b64,
    });
    assert.equal(crossProject.ok, true);
    assert.equal(crossProject.status, 201);
    assert.equal(crossProject.document.project_id, 'proj-2');
    // The same caller has no in-progress ticket in proj-1, so
    // uploading there is refused.
    const home = await documents.uploadDocument(db, {
      actorId: 'eng-1', actorRoles: ENGINEER,
      title: 'Home', categoryId: 'cat-proto', projectId: 'proj-1', contentBase64: b64,
    });
    assert.equal(home.status, 403);
    assert.equal(home.error, 'no_in_progress_ticket');
    // An unassigned caller with no in-progress ticket anywhere is
    // refused even for the Prototype category.
    const global = await documents.uploadDocument(db, {
      actorId: 'rev-1', actorRoles: ['reviewer'],
      title: 'Global', categoryId: 'cat-proto', projectId: 'proj-2', contentBase64: b64,
    });
    assert.equal(global.status, 403);
    assert.equal(global.error, 'no_in_progress_ticket');
  });

  await ok('uploadDocument: a non-Prototype category is 403 even with an in-progress ticket', async () => {
    const db = new FakeDb();
    db.seedTicket({ assignee_id: 'eng-1', project_id: 'proj-1', status: 'in_dev' });
    const b64 = Buffer.from('x', 'utf8').toString('base64');
    const refused = await documents.uploadDocument(db, {
      actorId: 'eng-1', actorRoles: ENGINEER,
      title: 'Not a prototype', categoryId: 'cat-undef', projectId: 'proj-1', contentBase64: b64,
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.status, 403);
    assert.equal(refused.error, 'wrong_category');
  });

  await ok('uploadDocument: an agent with no in-progress ticket in the project is 403', async () => {
    const db = new FakeDb();
    db.seedTicket({ assignee_id: 'eng-1', project_id: 'proj-2', status: 'in_dev' });
    const b64 = Buffer.from('x', 'utf8').toString('base64');
    // A ticket in another project does not help.
    const foreign = await documents.uploadDocument(db, {
      actorId: 'eng-1', actorRoles: ENGINEER,
      title: 'Foreign', categoryId: 'cat-proto', projectId: 'proj-1', contentBase64: b64,
    });
    assert.equal(foreign.status, 403);
    assert.equal(foreign.error, 'no_in_progress_ticket');
    // No ticket at all.
    const none = await documents.uploadDocument(db, {
      actorId: 'eng-2', actorRoles: ENGINEER,
      title: 'None', categoryId: 'cat-proto', projectId: 'proj-1', contentBase64: b64,
    });
    assert.equal(none.status, 403);
    assert.equal(none.error, 'no_in_progress_ticket');
  });

  await ok('uploadDocument: only in-progress statuses count — terminal, requirement and clarification do not', async () => {
    const b64 = Buffer.from('x', 'utf8').toString('base64');
    const upload = (db, actorId, actorRoles, title) => documents.uploadDocument(db, {
      actorId, actorRoles, title, categoryId: 'cat-proto', projectId: 'proj-1', contentBase64: b64,
    });
    // Every working state of the built-in flow admits the upload (a
    // ticket with no workflow follows the built-in definition). Each
    // trial is seeded the way the state exists live: pickup states
    // carry the assignee who claimed them; forward-entered states
    // have assignee NULL (forward moves clear it — nextOwnership in
    // tickets.js) and admit through the responsible role instead.
    const working = [
      // [status, assignee, callerId, callerRoles]
      ['decomposing', null, 'leader-1', ['leader']],
      ['in_dev', 'eng-1', 'eng-1', ENGINEER],
      ['pending_review', null, 'rev-1', ['reviewer']],
      ['in_review', 'rev-1', 'rev-1', ['reviewer']],
      ['pending_test', null, 'tester-1', ['tester']],
      ['in_test', 'tester-1', 'tester-1', ['tester']],
      ['pending_deploy', null, 'dep-1', ['deployer']],
      ['deploying', 'dep-1', 'dep-1', ['deployer']],
    ];
    for (const [status, assignee, callerId, callerRoles] of working) {
      const trial = new FakeDb();
      trial.seedTicket({ assignee_id: assignee, project_id: 'proj-1', status });
      const uploaded = await upload(trial, callerId, callerRoles, `In ${status}`);
      assert.equal(uploaded.ok, true, `${status} should count as in progress`);
      assert.equal(uploaded.status, 201);
    }
    // Waiting on the PM, delivered, cancelled: refused even for the
    // responsible role — these states are terminal or clarification
    // targets in the ticket's own workflow definition, so the status
    // fails first. Each trial is seeded the live way (assignee NULL:
    // clarification and terminal states are forward-entered).
    const refusedStates = [
      // [status, callerId, callerRoles]
      ['needs_clarification', 'pm-1', PM],
      ['needs_acceptance_clarification', 'pm-1', PM],
      ['delivered', 'eng-1', ENGINEER],
      ['cancelled', 'pm-1', PM],
    ];
    for (const [status, callerId, callerRoles] of refusedStates) {
      const trial = new FakeDb();
      trial.seedTicket({ assignee_id: null, project_id: 'proj-1', status });
      const refused = await upload(trial, callerId, callerRoles, `In ${status}`);
      assert.equal(refused.ok, false, `${status} should not count as in progress`);
      assert.equal(refused.status, 403);
      assert.equal(refused.error, 'no_in_progress_ticket');
    }
    // The start state and the unclaimed queue state count at the
    // status level; the anchor decides them. A leader may upload on
    // a 'requirement' ticket and an engineer on a 'pending_dev'
    // ticket (the responsible role), symmetric with the Prototype
    // flow's user_requirement; a caller holding neither the assignee
    // nor the responsible role may not.
    const start = new FakeDb();
    start.seedTicket({ assignee_id: null, project_id: 'proj-1', status: 'requirement' });
    const startOk = await upload(start, 'leader-1', ['leader'], 'Requirement as leader');
    assert.equal(startOk.ok, true, 'requirement should admit the responsible role (leader)');
    assert.equal(startOk.status, 201);
    const startRefused = await upload(start, 'eng-1', ENGINEER, 'Requirement as engineer');
    assert.equal(startRefused.status, 403);
    assert.equal(startRefused.error, 'no_in_progress_ticket');
    const queue = new FakeDb();
    queue.seedTicket({ assignee_id: null, project_id: 'proj-1', status: 'pending_dev' });
    const queueOk = await upload(queue, 'eng-1', ENGINEER, 'Pending dev as engineer');
    assert.equal(queueOk.ok, true, 'pending_dev should admit the responsible role (engineer)');
    assert.equal(queueOk.status, 201);
    const queueRefused = await upload(queue, 'rev-1', ['reviewer'], 'Pending dev as reviewer');
    assert.equal(queueRefused.status, 403);
    assert.equal(queueRefused.error, 'no_in_progress_ticket');
    // A ticket assigned to someone else does not help a caller who
    // holds neither the assignee nor the responsible role.
    const others = new FakeDb();
    others.seedTicket({ assignee_id: 'eng-9', project_id: 'proj-1', status: 'in_dev' });
    const refused = await upload(others, 'rev-1', ['reviewer'], 'Someone else');
    assert.equal(refused.status, 403);
    assert.equal(refused.error, 'no_in_progress_ticket');
  });

  await ok('uploadDocument: a Prototype flow ticket counts by its own workflow definition — spec_generation admits via the ui_ux role with assignee NULL (ticket d8fced2a second review return)', async () => {
    const b64 = Buffer.from('x', 'utf8').toString('base64');
    const upload = (db, actorId, actorRoles, title) => documents.uploadDocument(db, {
      actorId, actorRoles, title, categoryId: 'cat-proto', projectId: 'proj-1', contentBase64: b64,
    });
    // The live Prototype flow (705f225f): user_requirement ->
    // feature_planning -> spec_generation -> delivered, with a
    // clarification round-trip feature_planning -> require_clarify ->
    // feature_planning. The old hardcoded eight-state set had an empty
    // intersection with it, so no Prototype flow ticket could ever
    // upload — the very case this ticket was opened for.
    const prototypeFlow = {
      states: [
        { code: 'user_requirement', label: 'User requirement', sort_order: 0, is_start: true, is_terminal: false },
        { code: 'feature_planning', label: 'Feature planning', sort_order: 1, is_start: false, is_terminal: false },
        { code: 'spec_generation', label: 'Spec generation', sort_order: 2, is_start: false, is_terminal: false },
        { code: 'delivered', label: 'Delivered', sort_order: 3, is_start: false, is_terminal: true },
        { code: 'require_clarify', label: 'Require clarification', sort_order: 4, is_start: false, is_terminal: false },
      ],
      transitions: [
        { from: 'user_requirement', to: 'feature_planning', role: 'leader', kind: 'pickup', requiresReason: false, requiresHandoff: true, selfCheck: false },
        { from: 'feature_planning', to: 'spec_generation', role: 'leader', kind: 'forward', requiresReason: false, requiresHandoff: false, selfCheck: false },
        { from: 'spec_generation', to: 'delivered', role: 'ui_ux', kind: 'forward', requiresReason: false, requiresHandoff: false, selfCheck: false },
        { from: 'feature_planning', to: 'require_clarify', role: 'leader', kind: 'clarify', requiresReason: true, requiresHandoff: false, selfCheck: false },
        { from: 'require_clarify', to: 'feature_planning', role: 'leader', kind: 'forward', requiresReason: false, requiresHandoff: true, selfCheck: false },
      ],
      roles: {
        user_requirement: { role: 'leader', responsibilities: 'Pick up the requirement and start planning it.' },
        feature_planning: { role: 'leader', responsibilities: 'Plan the prototype.' },
        spec_generation: { role: 'ui_ux', responsibilities: 'Build the prototype.' },
        delivered: { role: null, responsibilities: '' },
        require_clarify: { role: 'leader', responsibilities: 'Answer the clarification.' },
      },
    };
    // Each trial is seeded the way the state exists live (forward
    // moves clear assignee_id to NULL — nextOwnership in tickets.js
    // — so only pickup-entered states ever carry an assignee).
    // Working states admit — spec_generation is the pinned case: the
    // UI&UX holder delivering a prototype from it must be able to
    // upload with assignee NULL, through the ui_ux role (live ticket
    // 8941c042 went user_requirement -> feature_planning ->
    // spec_generation -> delivered).
    const admitted = [
      // [status, assignee, callerId, callerRoles]
      ['user_requirement', null, 'leader-1', ['leader']],
      ['feature_planning', 'leader-1', 'leader-1', ['leader']],
      ['spec_generation', null, 'uiux-1', ['ui_ux']],
    ];
    for (const [status, assignee, callerId, callerRoles] of admitted) {
      const trial = new FakeDb();
      trial.seedWorkflow({ id: 'wf-proto', name: 'Prototype flow', ...prototypeFlow });
      trial.seedTicket({ assignee_id: assignee, project_id: 'proj-1', status, workflow_id: 'wf-proto' });
      const uploaded = await upload(trial, callerId, callerRoles, `Prototype ${status}`);
      assert.equal(uploaded.ok, true, `Prototype flow ${status} should count as in progress`);
      assert.equal(uploaded.status, 201);
    }
    // A caller holding neither the assignee nor the responsible role
    // may not upload on a working ticket: spec_generation admits
    // ui_ux only, feature_planning admits its leader assignee only.
    const wrongRole = new FakeDb();
    wrongRole.seedWorkflow({ id: 'wf-proto', name: 'Prototype flow', ...prototypeFlow });
    wrongRole.seedTicket({ assignee_id: null, project_id: 'proj-1', status: 'spec_generation', workflow_id: 'wf-proto' });
    const specRefused = await upload(wrongRole, 'eng-1', ENGINEER, 'Spec generation as engineer');
    assert.equal(specRefused.status, 403);
    assert.equal(specRefused.error, 'no_in_progress_ticket');
    const wrongHolder = new FakeDb();
    wrongHolder.seedWorkflow({ id: 'wf-proto', name: 'Prototype flow', ...prototypeFlow });
    wrongHolder.seedTicket({ assignee_id: 'leader-1', project_id: 'proj-1', status: 'feature_planning', workflow_id: 'wf-proto' });
    const planRefused = await upload(wrongHolder, 'uiux-1', ['ui_ux'], 'Feature planning as ui_ux');
    assert.equal(planRefused.status, 403);
    assert.equal(planRefused.error, 'no_in_progress_ticket');
    // Waiting on clarification, and delivered: refused — even for
    // the responsible role (require_clarify -> leader).
    for (const [status, callerId, callerRoles] of [['require_clarify', 'leader-1', ['leader']], ['delivered', 'uiux-1', ['ui_ux']]]) {
      const trial = new FakeDb();
      trial.seedWorkflow({ id: 'wf-proto', name: 'Prototype flow', ...prototypeFlow });
      trial.seedTicket({ assignee_id: null, project_id: 'proj-1', status, workflow_id: 'wf-proto' });
      const refused = await upload(trial, callerId, callerRoles, `Prototype ${status}`);
      assert.equal(refused.ok, false, `Prototype flow ${status} should not count as in progress`);
      assert.equal(refused.status, 403);
      assert.equal(refused.error, 'no_in_progress_ticket');
    }
    // A ticket naming a workflow that no longer exists never counts.
    const missing = new FakeDb();
    missing.seedTicket({ assignee_id: 'uiux-1', project_id: 'proj-1', status: 'spec_generation', workflow_id: 'wf-gone' });
    const refused = await upload(missing, 'uiux-1', ['ui_ux'], 'Missing workflow');
    assert.equal(refused.ok, false);
    assert.equal(refused.status, 403);
    assert.equal(refused.error, 'no_in_progress_ticket');
  });

  await ok('uploadDocument: the holding anchor is the assignee or the responsible role for the state (ticket d8fced2a second review return)', async () => {
    const b64 = Buffer.from('x', 'utf8').toString('base64');
    const upload = (db, actorId, actorRoles) => documents.uploadDocument(db, {
      actorId, actorRoles, title: 'T', categoryId: 'cat-proto', projectId: 'proj-1', contentBase64: b64,
    });
    // Forward moves clear assignee_id to NULL (nextOwnership in
    // tickets.js), so a ticket in a forward-entered state has no
    // assignee in live practice — the role is the only anchor that
    // can match. decomposing is entered via forward; its
    // responsible role is leader.
    const forward = new FakeDb();
    forward.seedTicket({ assignee_id: null, project_id: 'proj-1', status: 'decomposing' });
    const byRole = await upload(forward, 'leader-1', ['leader']);
    assert.equal(byRole.ok, true, 'decomposing should admit the responsible role (leader) with assignee NULL');
    assert.equal(byRole.status, 201);
    const wrongRole = await upload(forward, 'eng-1', ENGINEER);
    assert.equal(wrongRole.status, 403);
    assert.equal(wrongRole.error, 'no_in_progress_ticket');
    // Pickup states keep assignee admission: in_dev carries the
    // engineer who claimed it.
    const pickup = new FakeDb();
    pickup.seedTicket({ assignee_id: 'eng-1', project_id: 'proj-1', status: 'in_dev' });
    const byAssignee = await upload(pickup, 'eng-1', ENGINEER);
    assert.equal(byAssignee.ok, true, 'in_dev should admit its assignee');
    assert.equal(byAssignee.status, 201);
    // Neither anchor: a ticket assigned to someone else, in a state
    // whose responsible role the caller does not hold.
    const neither = await upload(pickup, 'rev-1', ['reviewer']);
    assert.equal(neither.status, 403);
    assert.equal(neither.error, 'no_in_progress_ticket');
  });

  await ok('listDocuments: all, by project, by category, combined, unassigned', async () => {
    const db = new FakeDb();
    db.seedDocument({ title: 'A', project_id: 'proj-1', category_id: 'cat-proto' });
    db.seedDocument({ title: 'B', project_id: 'proj-2', category_id: 'cat-proto' });
    db.seedDocument({ title: 'C', project_id: 'proj-1', category_id: 'cat-undef' });
    db.seedDocument({ title: 'D', project_id: null, category_id: 'cat-undef' });
    assert.deepEqual((await documents.listDocuments(db, {})).map((d) => d.title), ['A', 'B', 'C', 'D']);
    assert.deepEqual((await documents.listDocuments(db, { projectId: 'proj-1' })).map((d) => d.title), ['A', 'C']);
    assert.deepEqual((await documents.listDocuments(db, { categoryId: 'cat-proto' })).map((d) => d.title), ['A', 'B']);
    assert.deepEqual((await documents.listDocuments(db, { projectId: 'proj-1', categoryId: 'cat-undef' })).map((d) => d.title), ['C']);
    assert.deepEqual((await documents.listDocuments(db, { projectId: 'none' })).map((d) => d.title), ['D']);
    assert.deepEqual((await documents.listDocuments(db, { projectId: 'none', categoryId: 'cat-undef' })).map((d) => d.title), ['D']);
  });

  await ok('listDocuments: returned rows carry project_id, including null for unassigned (ticket 8f52044c)', async () => {
    const db = new FakeDb();
    db.seedDocument({ title: 'A', project_id: 'proj-1', category_id: 'cat-proto' });
    db.seedDocument({ title: 'B', project_id: 'proj-2', category_id: 'cat-proto' });
    db.seedDocument({ title: 'D', project_id: null, category_id: 'cat-undef' });
    const all = await documents.listDocuments(db, {});
    assert.deepEqual(all.map((d) => [d.title, d.project_id]), [['A', 'proj-1'], ['B', 'proj-2'], ['D', null]]);
    assert.deepEqual((await documents.listDocuments(db, { projectId: 'proj-1' })).map((d) => d.project_id), ['proj-1']);
    assert.deepEqual((await documents.listDocuments(db, { projectId: 'none' })).map((d) => [d.title, d.project_id]), [['D', null]]);
  });

  await ok('listDocuments: attached build plans never appear as their own row; the prototype carries the plan title only (ticket 6df4ba74)', async () => {
    const db = new FakeDb();
    const proto = db.seedDocument({ title: 'Dashboard redesign — interactive prototype', project_id: 'proj-1', category_id: 'cat-proto', content: '<html>prototype</html>' });
    const plan = db.seedDocument({ title: 'Dashboard redesign — recommendations', project_id: 'proj-1', category_id: 'cat-proto', content: '# Plan\nBuild it.', parent_document_id: proto.id });
    const other = db.seedDocument({ title: 'Gantt redesign — interactive prototype', project_id: 'proj-1', category_id: 'cat-proto', content: '<html>gantt</html>' });
    // One row per delivery, in every filter shape: the plan is hidden,
    // the prototype carries it as { id, title } — title only, never
    // content (the plan's content is handed out inside the ticket).
    for (const filter of [{}, { projectId: 'proj-1' }, { categoryId: 'cat-proto' }, { projectId: 'proj-1', categoryId: 'cat-proto' }]) {
      const listed = await documents.listDocuments(db, filter);
      assert.deepEqual(listed.map((d) => d.title), ['Dashboard redesign — interactive prototype', 'Gantt redesign — interactive prototype']);
      assert.deepEqual(listed[0].attached_plan, { id: plan.id, title: 'Dashboard redesign — recommendations' });
      assert.equal('content' in listed[0].attached_plan, false);
      assert.equal(listed[1].attached_plan, null);
    }
    // The plan itself is still readable by id (the panel fetches its
    // content at Implement time) — it is hidden from the list, not
    // deleted.
    const fetched = await documents.getDocument(db, plan.id, {});
    assert.equal(fetched.ok, true);
    assert.equal(fetched.document.content, '# Plan\nBuild it.');
    assert.equal(fetched.document.attached_plan, null);
    // And the prototype read carries the plan too.
    const protoRead = await documents.getDocument(db, proto.id, {});
    assert.deepEqual(protoRead.document.attached_plan, { id: plan.id, title: 'Dashboard redesign — recommendations' });
    // An unpaired plan (no parent, no matching prototype) stays
    // visible: the list never hides a plan that has nowhere to attach.
    db.seedDocument({ title: 'Orphan — recommendations', project_id: 'proj-1', category_id: 'cat-proto', content: '# Orphan plan.' });
    assert.deepEqual((await documents.listDocuments(db, {})).map((d) => d.title), [
      'Dashboard redesign — interactive prototype',
      'Gantt redesign — interactive prototype',
      'Orphan — recommendations',
    ]);
  });

  await ok('createDocument: a plan filed with its prototype id is attached to it (ticket 6df4ba74)', async () => {
    const db = new FakeDb();
    const proto = db.seedDocument({ title: 'Dashboard redesign — interactive prototype', project_id: 'proj-1', category_id: 'cat-proto' });
    const filed = await documents.createDocument(db, {
      actorId: 'pm-1', actorRoles: PM,
      title: 'Dashboard redesign — recommendations', categoryId: 'cat-proto', projectId: 'proj-1',
      content: '# Plan', parentDocumentId: proto.id,
    });
    assert.equal(filed.ok, true);
    assert.equal(filed.status, 201);
    assert.equal(filed.document.parent_document_id, proto.id);
    assert.deepEqual((await documents.listDocuments(db, {})).map((d) => d.title), ['Dashboard redesign — interactive prototype']);
    const listed = await documents.listDocuments(db, {});
    assert.deepEqual(listed[0].attached_plan, { id: filed.document.id, title: 'Dashboard redesign — recommendations' });
    // Without a parent the document files as a standalone row, as before.
    const standalone = await documents.createDocument(db, {
      actorId: 'pm-1', actorRoles: PM,
      title: 'Standalone', categoryId: 'cat-proto', projectId: 'proj-1', content: '',
    });
    assert.equal(standalone.ok, true);
    assert.equal(standalone.document.parent_document_id, null);
  });

  await ok('createDocument: an invalid parent is 400 — unknown, other project, not a Prototype, itself attached (ticket 6df4ba74)', async () => {
    const db = new FakeDb();
    const proto = db.seedDocument({ title: 'Dashboard redesign — interactive prototype', project_id: 'proj-1', category_id: 'cat-proto' });
    const otherProject = db.seedDocument({ title: 'Other — interactive prototype', project_id: 'proj-2', category_id: 'cat-proto' });
    const note = db.seedDocument({ title: 'A note', project_id: 'proj-1', category_id: 'cat-undef' });
    const plan = db.seedDocument({ title: 'Dashboard redesign — recommendations', project_id: 'proj-1', category_id: 'cat-proto', parent_document_id: proto.id });
    const base = { actorId: 'pm-1', actorRoles: PM, title: 'T', categoryId: 'cat-proto', projectId: 'proj-1', content: '' };
    const unknown = await documents.createDocument(db, { ...base, parentDocumentId: 'doc-nope' });
    assert.equal(unknown.status, 400);
    assert.equal(unknown.error, 'unknown_parent_document');
    const foreign = await documents.createDocument(db, { ...base, parentDocumentId: otherProject.id });
    assert.equal(foreign.status, 400);
    assert.equal(foreign.error, 'parent_project_mismatch');
    const notProto = await documents.createDocument(db, { ...base, parentDocumentId: note.id });
    assert.equal(notProto.status, 400);
    assert.equal(notProto.error, 'parent_not_prototype');
    const chained = await documents.createDocument(db, { ...base, parentDocumentId: plan.id });
    assert.equal(chained.status, 400);
    assert.equal(chained.error, 'parent_is_attached');
  });

  await ok('uploadDocument: a plan uploaded with its prototype id is attached to it; an invalid parent is 400 (ticket 6df4ba74)', async () => {
    const db = new FakeDb();
    db.seedTicket({ assignee_id: 'uiux-1', project_id: 'proj-1', status: 'spec_generation', workflow_id: 'wf-proto' });
    db.seedWorkflow({
      id: 'wf-proto',
      states: [
        { code: 'user_requirement', label: 'User requirement', sort_order: 0, is_start: true, is_terminal: false },
        { code: 'feature_planning', label: 'Feature planning', sort_order: 1, is_start: false, is_terminal: false },
        { code: 'spec_generation', label: 'Spec generation', sort_order: 2, is_start: false, is_terminal: false },
        { code: 'delivered', label: 'Delivered', sort_order: 3, is_start: false, is_terminal: true },
        { code: 'require_clarify', label: 'Require clarification', sort_order: 4, is_start: false, is_terminal: false },
      ],
      transitions: [
        { from: 'user_requirement', to: 'feature_planning', kind: 'pickup', role: 'leader' },
        { from: 'feature_planning', to: 'spec_generation', kind: 'forward', role: 'leader' },
        { from: 'spec_generation', to: 'delivered', kind: 'forward', role: 'ui_ux' },
        { from: 'feature_planning', to: 'require_clarify', kind: 'clarify', role: 'leader' },
        { from: 'require_clarify', to: 'feature_planning', kind: 'forward', role: 'leader' },
      ],
    });
    const proto = db.seedDocument({ title: 'Dashboard redesign — interactive prototype', project_id: 'proj-1', category_id: 'cat-proto' });
    const b64 = Buffer.from('# Plan', 'utf8').toString('base64');
    const base = { actorId: 'uiux-1', actorRoles: ['ui_ux'], title: 'Dashboard redesign — recommendations', categoryId: 'cat-proto', projectId: 'proj-1', contentBase64: b64 };
    const uploaded = await documents.uploadDocument(db, { ...base, parentDocumentId: proto.id });
    assert.equal(uploaded.ok, true);
    assert.equal(uploaded.status, 201);
    assert.equal(uploaded.document.parent_document_id, proto.id);
    assert.equal(uploaded.document.source, 'agent');
    assert.deepEqual((await documents.listDocuments(db, {})).map((d) => d.title), ['Dashboard redesign — interactive prototype']);
    // An unknown parent is 400, before the upload rule is judged.
    const unknown = await documents.uploadDocument(db, { ...base, parentDocumentId: 'doc-nope' });
    assert.equal(unknown.status, 400);
    assert.equal(unknown.error, 'unknown_parent_document');
  });

  await ok('listDocuments: an assigned caller only ever sees their own project', async () => {
    const db = new FakeDb();
    db.seedDocument({ title: 'A', project_id: 'proj-1', category_id: 'cat-proto' });
    db.seedDocument({ title: 'B', project_id: 'proj-2', category_id: 'cat-proto' });
    db.seedDocument({ title: 'D', project_id: null, category_id: 'cat-undef' });
    assert.deepEqual((await documents.listDocuments(db, { assignedProjectId: 'proj-1' })).map((d) => d.title), ['A']);
    // Asking for another project (or 'none') from an assigned account
    // returns nothing — the assignment overrides the filter.
    assert.deepEqual(await documents.listDocuments(db, { projectId: 'proj-2', assignedProjectId: 'proj-1' }), []);
    assert.deepEqual(await documents.listDocuments(db, { projectId: 'none', assignedProjectId: 'proj-1' }), []);
  });

  await ok('getDocument: found, missing is 404, out-of-scope is 403', async () => {
    const db = new FakeDb();
    const seeded = db.seedDocument({ title: 'A', project_id: 'proj-1' });
    const found = await documents.getDocument(db, seeded.id, {});
    assert.equal(found.ok, true);
    assert.equal(found.document.title, 'A');
    const missing = await documents.getDocument(db, 'doc-nope', {});
    assert.equal(missing.status, 404);
    assert.equal(missing.error, 'document_not_found');
    const foreign = await documents.getDocument(db, seeded.id, { assignedProjectId: 'proj-2' });
    assert.equal(foreign.status, 403);
    assert.equal(foreign.error, 'out_of_scope');
    const uncat = db.seedDocument({ title: 'D', project_id: null });
    const uncatForAssigned = await documents.getDocument(db, uncat.id, { assignedProjectId: 'proj-1' });
    assert.equal(uncatForAssigned.status, 403);
  });

  await ok('deleteDocument: PM deletes, engineer refused, missing 404, out-of-scope 403', async () => {
    const db = new FakeDb();
    const seeded = db.seedDocument({ title: 'A', project_id: 'proj-1' });
    const refused = await documents.deleteDocument(db, seeded.id, { actorId: 'eng-1', actorRoles: ENGINEER });
    assert.equal(refused.status, 403);
    const foreign = await documents.deleteDocument(db, seeded.id, { actorId: 'pm-1', actorRoles: PM, assignedProjectId: 'proj-2' });
    assert.equal(foreign.status, 403);
    const done = await documents.deleteDocument(db, seeded.id, { actorId: 'pm-1', actorRoles: PM });
    assert.equal(done.ok, true);
    assert.equal(done.document.id, seeded.id);
    const gone = await documents.getDocument(db, seeded.id, {});
    assert.equal(gone.status, 404);
    const missing = await documents.deleteDocument(db, 'doc-nope', { actorId: 'pm-1', actorRoles: PM });
    assert.equal(missing.status, 404);
  });

  await ok('guest may not file or delete documents (read-only)', async () => {
    const db = new FakeDb();
    const refused = await documents.createDocument(db, {
      actorId: 'guest-1', actorRoles: ['guest'],
      title: 'T', categoryId: 'cat-proto', projectId: 'proj-1', content: 'x',
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.status, 403);
    assert.equal(refused.error, 'wrong_role');
    const seeded = db.seedDocument({ title: 'A', project_id: 'proj-1' });
    const noDelete = await documents.deleteDocument(db, seeded.id, { actorId: 'guest-1', actorRoles: ['guest'] });
    assert.equal(noDelete.ok, false);
    assert.equal(noDelete.status, 403);
    assert.equal(noDelete.error, 'wrong_role');
    const stillThere = await documents.getDocument(db, seeded.id, {});
    assert.equal(stillThere.document.id, seeded.id);
  });

  await ok('implementationStatusFor: delivered is implemented, cancelled is no status, the rest is in progress (ticket b14207c5)', () => {
    assert.equal(documents.implementationStatusFor('delivered'), 'implemented');
    assert.equal(documents.implementationStatusFor('cancelled'), null);
    assert.equal(documents.implementationStatusFor('requirement'), 'in_progress');
    assert.equal(documents.implementationStatusFor('in_dev'), 'in_progress');
    assert.equal(documents.implementationStatusFor('pending_review'), 'in_progress');
    assert.equal(documents.implementationStatusFor(null), null);
    assert.equal(documents.implementationStatusFor(undefined), null);
  });

  await ok('listDocuments attaches the implementation badge: delivered, in progress, cancelled link is dead (ticket b14207c5)', async () => {
    const db = new FakeDb();
    const done = db.seedTicket({ status: 'delivered' });
    const doing = db.seedTicket({ status: 'in_dev' });
    const dead = db.seedTicket({ status: 'cancelled' });
    const a = db.seedDocument({ title: 'A', implementation_ticket_id: done.id });
    const b = db.seedDocument({ title: 'B', implementation_ticket_id: doing.id });
    const c = db.seedDocument({ title: 'C', implementation_ticket_id: dead.id });
    const d = db.seedDocument({ title: 'D' });
    const listed = await documents.listDocuments(db, {});
    const byTitle = new Map(listed.map((x) => [x.title, x]));
    assert.equal(byTitle.get('A').implementation_status, 'implemented');
    assert.equal(byTitle.get('A').implementation_ticket_id, done.id);
    assert.equal(byTitle.get('B').implementation_status, 'in_progress');
    assert.equal(byTitle.get('C').implementation_status, null);
    assert.equal(byTitle.get('C').implementation_ticket_id, dead.id);
    assert.equal(byTitle.get('D').implementation_status, null);
    assert.equal(byTitle.get('D').implementation_ticket_id, null);
  });

  await ok('getDocument attaches the implementation badge for one document (ticket b14207c5)', async () => {
    const db = new FakeDb();
    const done = db.seedTicket({ status: 'delivered' });
    const seeded = db.seedDocument({ title: 'A', implementation_ticket_id: done.id });
    const found = await documents.getDocument(db, seeded.id, {});
    assert.equal(found.ok, true);
    assert.equal(found.document.implementation_status, 'implemented');
    assert.equal(found.document.implementation_ticket_id, done.id);
    const plain = db.seedDocument({ title: 'B' });
    const foundPlain = await documents.getDocument(db, plain.id, {});
    assert.equal(foundPlain.document.implementation_status, null);
  });

  await ok('downloadDocument: filename comes from the title, missing is 404', async () => {
    const db = new FakeDb();
    const seeded = db.seedDocument({ title: 'Login Prototype v2', project_id: 'proj-1', content: '# Login' });
    const dl = await documents.downloadDocument(db, seeded.id, {});
    assert.equal(dl.ok, true);
    assert.equal(dl.filename, 'login-prototype-v2.md');
    assert.equal(dl.document.content, '# Login');
    const missing = await documents.downloadDocument(db, 'doc-nope', {});
    assert.equal(missing.status, 404);
  });


  // ---- S2 Workspace enforcement (ticket fdc8d948) ----------------
  const s2Actor = ({ userId = 'user-1', memberOf = [], keyWorkspaceId = null, authType = 'session', adminSession = false, allWorkspaces = [] } = {}) => ({
    user_id: userId,
    memberships: memberOf.map((id) => ({ workspace_id: id, project_id: 'proj-1', name: 'Default', is_default: true })),
    role_assignments: [],
    key_workspace_id: keyWorkspaceId,
    auth_type: authType,
    admin_session: adminSession,
    all_workspaces: allWorkspaces,
  });
  const s2Docs = () => {
    const db = new FakeDb();
    db.seedWorkspace({ id: 'ws-a', project_id: 'proj-1' });
    db.seedWorkspace({ id: 'ws-b', project_id: 'proj-2' });
    const inA = db.seedDocument({ id: 'doc-a', project_id: 'proj-1', workspace_id: 'ws-a', title: 'A doc' });
    const inB = db.seedDocument({ id: 'doc-b', project_id: 'proj-2', workspace_id: 'ws-b', title: 'B doc' });
    const legacy = db.seedDocument({ id: 'doc-legacy', project_id: null, workspace_id: null, title: 'Legacy doc' });
    return { db, inA, inB, legacy };
  };

  await ok('S2: document isolation — list/detail/download/delete exclude the other Workspace, both directions', async () => {
    const { db, inA, inB } = s2Docs();
    const memberA = s2Actor({ userId: 'pm-a', memberOf: ['ws-a'] });
    const memberB = s2Actor({ userId: 'pm-b', memberOf: ['ws-b'] });
    const ids = (rows) => rows.map((r) => r.id).sort();
    assert.deepEqual(ids(await documents.listDocuments(db, { actor: memberA })), ['doc-a', 'doc-legacy']);
    assert.deepEqual(ids(await documents.listDocuments(db, { actor: memberB })), ['doc-b', 'doc-legacy']);
    for (const [actor, foreign, own] of [[memberA, inB, inA], [memberB, inA, inB]]) {
      const denied = await documents.getDocument(db, foreign.id, { actor });
      assert.deepEqual([denied.ok, denied.status, denied.error], [false, 404, 'document_not_found']);
      const missing = await documents.getDocument(db, 'doc-missing', { actor });
      assert.deepEqual([missing.status, missing.error], [denied.status, denied.error]);
      assert.equal((await documents.downloadDocument(db, foreign.id, { actor })).status, 404);
      const del = await documents.deleteDocument(db, foreign.id, { actorId: actor.user_id, actorRoles: PM, actor });
      assert.equal(del.status, 404);
      assert.ok(db.documents.some((d) => d.id === foreign.id), 'foreign document not deleted');
      assert.equal((await documents.getDocument(db, own.id, { actor })).ok, true);
    }
    // Non-member maintainer/admin: same 404, no break-glass.
    const maintainer = s2Actor({ userId: 'maintainer-1', memberOf: [] });
    assert.equal((await documents.getDocument(db, inA.id, { actor: maintainer })).status, 404);
    assert.deepEqual(ids(await documents.listDocuments(db, { actor: maintainer })), ['doc-legacy']);
  });

  await ok('26fed9ef: admin session reads partner documents; delete/create/parent/upload refusals unchanged', async () => {
    const { db, inB } = s2Docs();
    const admin = s2Actor({
      userId: 'dylan', memberOf: ['ws-a'], adminSession: true,
      allWorkspaces: [
        { workspace_id: 'ws-a', project_id: 'proj-1', name: 'Default', is_default: true },
        { workspace_id: 'ws-b', project_id: 'proj-2', name: 'youtube-james', is_default: false },
      ],
    });
    const ids = (rows) => rows.map((r) => r.id).sort();
    assert.deepEqual(ids(await documents.listDocuments(db, { actor: admin })), ['doc-a', 'doc-b', 'doc-legacy']);
    assert.equal((await documents.getDocument(db, inB.id, { actor: admin })).ok, true);
    assert.equal((await documents.downloadDocument(db, inB.id, { actor: admin })).ok, true);
    // Writes stay member-gated with today's refusals.
    const del = await documents.deleteDocument(db, inB.id, { actorId: 'dylan', actorRoles: PM, actor: admin });
    assert.deepEqual([del.ok, del.status, del.error], [false, 404, 'document_not_found']);
    assert.ok(db.documents.some((d) => d.id === inB.id), 'partner document not deleted');
    const created = await documents.createDocument(db, {
      actorId: 'dylan', actorRoles: PM, title: 'Nope', categoryId: 'cat-proto',
      projectId: 'proj-2', content: 'body', actor: admin,
    });
    assert.deepEqual([created.ok, created.status, created.error], [false, 404, 'workspace_not_found']);
    const orphan = await documents.createDocument(db, {
      actorId: 'dylan', actorRoles: PM, title: 'Child', categoryId: 'cat-proto',
      projectId: 'proj-1', content: 'body', parentDocumentId: 'doc-b', actor: admin,
    });
    assert.equal(orphan.ok, false);
    assert.equal(orphan.error, 'unknown_parent_document');
    // Upload anchor: an in-progress partner ticket does not anchor
    // an oversight upload.
    db.seedTicket({ id: 't-b-dev', status: 'in_dev', assignee_id: 'dylan', project_id: 'proj-2', workspace_id: 'ws-b' });
    const upload = await documents.uploadDocument(db, {
      actorId: 'dylan', actorRoles: ENGINEER, title: 'Upload', categoryId: 'cat-proto',
      projectId: 'proj-2',
      contentBase64: Buffer.from('spec body', 'utf8').toString('base64'),
      actor: admin,
    });
    assert.equal(upload.ok, false);
  });

  await ok('S2: document creation resolves the Workspace; foreign or missing Workspace is the same 404', async () => {
    const { db } = s2Docs();
    const memberA = s2Actor({ userId: 'pm-a', memberOf: ['ws-a'] });
    const filed = await documents.createDocument(db, {
      actorId: 'pm-a', actorRoles: PM, title: 'New A', categoryId: 'cat-proto',
      projectId: 'proj-1', content: 'body', actor: memberA,
    });
    assert.equal(filed.ok, true, JSON.stringify(filed));
    assert.equal(filed.document.workspace_id, 'ws-a');
    for (const extra of [{ projectId: 'proj-2' }, { workspaceId: 'ws-b' }, { workspaceId: 'ws-missing' }]) {
      const denied = await documents.createDocument(db, {
        actorId: 'pm-a', actorRoles: PM, title: 'Nope', categoryId: 'cat-proto',
        content: 'body', actor: memberA, ...extra,
      });
      assert.deepEqual([denied.ok, denied.status, denied.error], [false, 404, 'workspace_not_found'], JSON.stringify(extra));
    }
    // A parent document in another Workspace reads as unknown.
    const orphan = await documents.createDocument(db, {
      actorId: 'pm-a', actorRoles: PM, title: 'Child', categoryId: 'cat-proto',
      projectId: 'proj-1', content: 'body', parentDocumentId: 'doc-b', actor: memberA,
    });
    assert.equal(orphan.ok, false);
    assert.equal(orphan.error, 'unknown_parent_document');
  });

  await ok('S2: agent upload anchors on a visible in-progress ticket and lands in its Workspace', async () => {
    const { db } = s2Docs();
    // Engineer holds an in-progress ticket in ws-b only.
    db.seedTicket({ id: 't-b-dev', status: 'in_dev', assignee_id: 'eng-1', project_id: 'proj-2', workspace_id: 'ws-b' });
    const contentBase64 = Buffer.from('spec body', 'utf8').toString('base64');
    // Scoped to ws-a: the ws-b anchor ticket is invisible, so the
    // upload is refused exactly as if no anchor existed.
    const scopedA = s2Actor({ userId: 'eng-1', memberOf: ['ws-a', 'ws-b'], keyWorkspaceId: 'ws-a', authType: 'api_key' });
    const denied = await documents.uploadDocument(db, {
      actorId: 'eng-1', actorRoles: ENGINEER, title: 'Upload', categoryId: 'cat-proto',
      projectId: 'proj-2', contentBase64, actor: scopedA,
    });
    assert.equal(denied.ok, false);
    // Member of ws-b: upload succeeds and the document is filed in
    // the anchor ticket's Workspace.
    const memberB = s2Actor({ userId: 'eng-1', memberOf: ['ws-b'] });
    const filed = await documents.uploadDocument(db, {
      actorId: 'eng-1', actorRoles: ENGINEER, title: 'Upload', categoryId: 'cat-proto',
      projectId: 'proj-2', contentBase64, actor: memberB,
    });
    assert.equal(filed.ok, true, JSON.stringify(filed));
    assert.equal(filed.document.workspace_id, 'ws-b');
  });

  await ok('S2: document extras never leak across Workspaces — attached plan and implementation badge filter by actor', async () => {
    const db = new FakeDb();
    // Two Workspaces under one Project: a parent prototype in ws-a
    // with a child plan explicitly filed into ws-b, and a linked
    // implementation ticket sitting in ws-b.
    db.seedWorkspace({ id: 'ws-a', project_id: 'proj-1' });
    db.seedWorkspace({ id: 'ws-b', project_id: 'proj-1', is_default: false });
    db.seedTicket({ id: 't-b-done', status: 'delivered', project_id: 'proj-1', workspace_id: 'ws-b' });
    db.seedTicket({ id: 't-a-done', status: 'delivered', project_id: 'proj-1', workspace_id: 'ws-a' });
    const parent = db.seedDocument({
      id: 'doc-parent', project_id: 'proj-1', workspace_id: 'ws-a', title: 'Parent proto',
      implementation_ticket_id: 't-b-done',
    });
    // The ws-b plan is the earliest child; a ws-a plan follows.
    db.seedDocument({ id: 'doc-plan-1', project_id: 'proj-1', workspace_id: 'ws-b', title: 'Secret B plan', parent_document_id: parent.id });
    db.seedDocument({ id: 'doc-plan-2', project_id: 'proj-1', workspace_id: 'ws-a', title: 'A plan', parent_document_id: parent.id });
    const ownLinked = db.seedDocument({
      id: 'doc-own', project_id: 'proj-1', workspace_id: 'ws-a', title: 'Own proto',
      implementation_ticket_id: 't-a-done',
    });
    const memberA = s2Actor({ userId: 'pm-a', memberOf: ['ws-a'] });
    const memberB = s2Actor({ userId: 'pm-b', memberOf: ['ws-b'] });

    // Member of ws-a, list and detail: the ws-b plan's id/title and
    // the ws-b ticket's badge never appear; the earliest VISIBLE
    // plan attaches instead.
    for (const row of [
      (await documents.listDocuments(db, { actor: memberA })).find((d) => d.id === parent.id),
      (await documents.getDocument(db, parent.id, { actor: memberA })).document,
    ]) {
      assert.deepEqual(row.attached_plan, { id: 'doc-plan-2', title: 'A plan' });
      assert.equal(row.implementation_status, null, 'badge from another Workspace is null');
    }
    // A linked ticket in the actor's own Workspace still badges.
    const own = await documents.getDocument(db, ownLinked.id, { actor: memberA });
    assert.equal(own.document.implementation_status, 'implemented');
    // Member of ws-b: the parent itself is invisible (404), and the
    // list carries neither parent nor plans.
    assert.equal((await documents.getDocument(db, parent.id, { actor: memberB })).status, 404);
    const listedB = await documents.listDocuments(db, { actor: memberB });
    assert.ok(!listedB.some((d) => d.id === parent.id || d.id === 'doc-plan-1' || d.id === 'doc-plan-2'));
    // No actor (internal caller): extras attach unfiltered, as before.
    const internal = await documents.getDocument(db, parent.id, {});
    assert.deepEqual(internal.document.attached_plan, { id: 'doc-plan-1', title: 'Secret B plan' });
    assert.equal(internal.document.implementation_status, 'implemented');
  });

  await ok('S3 fix: the upload anchor judges a snapshot ticket by its version definition, not the live one (ticket 0dec4b81)', async () => {
    const b64 = Buffer.from('x', 'utf8').toString('base64');
    const upload = (db, actorId, actorRoles) => documents.uploadDocument(db, {
      actorId, actorRoles, title: 'Snapshot proto', categoryId: 'cat-proto',
      projectId: 'proj-1', contentBase64: b64,
    });
    // v1: spec_generation is a working state owned by ui_ux. The
    // live workflow row (v2) removed the state entirely — judging
    // by the live definition would refuse the in-flight ticket.
    const v1 = {
      states: [
        { code: 'feature_planning', label: 'Feature planning', is_start: true, is_terminal: false },
        { code: 'spec_generation', label: 'Spec generation', is_start: false, is_terminal: false },
        { code: 'delivered', label: 'Delivered', is_start: false, is_terminal: true },
      ],
      transitions: [
        { from: 'feature_planning', to: 'spec_generation', role: 'leader', kind: 'forward' },
        { from: 'spec_generation', to: 'delivered', role: 'ui_ux', kind: 'forward' },
      ],
      roles: {
        feature_planning: { role: 'leader', responsibilities: '' },
        spec_generation: { role: 'ui_ux', responsibilities: '' },
        delivered: { role: null, responsibilities: '' },
      },
    };
    const db = new FakeDb();
    const live = db.seedWorkflow({
      id: 'wf-snap', name: 'Snapshot flow', project_id: 'proj-1',
      states: [
        { code: 'feature_planning', label: 'Feature planning', is_start: true, is_terminal: false },
        { code: 'delivered', label: 'Delivered', is_start: false, is_terminal: true },
      ],
      transitions: [{ from: 'feature_planning', to: 'delivered', role: 'leader', kind: 'forward' }],
      roles: {
        feature_planning: { role: 'leader', responsibilities: '' },
        delivered: { role: null, responsibilities: '' },
      },
    });
    const version = db.seedWorkflowVersion({ id: 'wv-snap-1', workflow_id: live.id, version: 1, definition: v1 });
    db.seedTicket({
      status: 'spec_generation', assignee_id: null, project_id: 'proj-1',
      workflow_id: live.id, workflow_version_id: version.id,
    });
    const admitted = await upload(db, 'uiux-1', ['ui_ux']);
    assert.equal(admitted.ok, true, JSON.stringify(admitted));
    assert.equal(admitted.status, 201);
    // The same ticket without the snapshot follows the live
    // definition, where the state no longer exists: refused.
    const dbLive = new FakeDb();
    dbLive.workflows.push({ ...live });
    dbLive.seedTicket({
      status: 'spec_generation', assignee_id: null, project_id: 'proj-1', workflow_id: live.id,
    });
    const refusedLive = await upload(dbLive, 'uiux-1', ['ui_ux']);
    assert.equal(refusedLive.status, 403);
    assert.equal(refusedLive.error, 'no_in_progress_ticket');
    // Reverse: v1 made 'review' terminal, the live definition
    // re-opened it as a working reviewer state. A snapshot ticket
    // sitting in review is done under its own definition and must
    // not anchor an upload.
    const dbRev = new FakeDb();
    const liveRev = dbRev.seedWorkflow({
      id: 'wf-rev', name: 'Review flow', project_id: 'proj-1',
      states: [
        { code: 'draft', label: 'Draft', is_start: true, is_terminal: false },
        { code: 'review', label: 'Review', is_start: false, is_terminal: false },
        { code: 'delivered', label: 'Delivered', is_start: false, is_terminal: true },
      ],
      transitions: [
        { from: 'draft', to: 'review', role: 'engineer', kind: 'forward' },
        { from: 'review', to: 'delivered', role: 'reviewer', kind: 'forward' },
      ],
      roles: {
        draft: { role: 'engineer', responsibilities: '' },
        review: { role: 'reviewer', responsibilities: '' },
        delivered: { role: null, responsibilities: '' },
      },
    });
    const v1Rev = {
      states: [
        { code: 'draft', label: 'Draft', is_start: true, is_terminal: false },
        { code: 'review', label: 'Review', is_start: false, is_terminal: true },
      ],
      transitions: [{ from: 'draft', to: 'review', role: 'engineer', kind: 'forward' }],
      roles: {
        draft: { role: 'engineer', responsibilities: '' },
        review: { role: null, responsibilities: '' },
      },
    };
    const versionRev = dbRev.seedWorkflowVersion({ id: 'wv-rev-1', workflow_id: liveRev.id, version: 1, definition: v1Rev });
    dbRev.seedTicket({
      status: 'review', assignee_id: null, project_id: 'proj-1',
      workflow_id: liveRev.id, workflow_version_id: versionRev.id,
    });
    const refusedSnap = await upload(dbRev, 'rev-1', ['reviewer']);
    assert.equal(refusedSnap.status, 403);
    assert.equal(refusedSnap.error, 'no_in_progress_ticket');
  });


  await ok('9d47da27: any non-cancelled terminal state is implemented; cancelled stays null', async () => {
    const definition = {
      states: [
        { code: 'producing', is_start: true, is_terminal: false },
        { code: 'published', is_start: false, is_terminal: true },
        { code: 'feedback', is_start: false, is_terminal: true },
      ],
      transitions: [],
      roles: {},
    };
    assert.equal(documents.implementationStatusFor('published', definition), 'implemented');
    assert.equal(documents.implementationStatusFor('feedback', definition), 'implemented');
    assert.equal(documents.implementationStatusFor('cancelled', definition), null);
    assert.equal(documents.implementationStatusFor('producing', definition), 'in_progress');
    // Through the list attach, judged by the linked ticket's workflow.
    const db = new FakeDb();
    const wf = db.seedWorkflow({
      name: 'Publish flow', states: definition.states, transitions: [], roles: {},
    });
    const pub = db.seedTicket({ status: 'published', workflow_id: wf.id });
    const doing = db.seedTicket({ status: 'producing', workflow_id: wf.id });
    db.seedDocument({ title: 'A', implementation_ticket_id: pub.id });
    db.seedDocument({ title: 'B', implementation_ticket_id: doing.id });
    const listed = await documents.listDocuments(db, {});
    const byTitle = new Map(listed.map((x) => [x.title, x]));
    assert.equal(byTitle.get('A').implementation_status, 'implemented');
    assert.equal(byTitle.get('B').implementation_status, 'in_progress');
  });

  console.log(`\n${passed} document service tests passed.`);
}

main();
