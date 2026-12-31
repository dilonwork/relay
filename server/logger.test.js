// Relay structured logging tests (ticket a61209b4, P1; no live
// database needed — the middleware is mounted on a bare express
// app, and the log sink is captured in memory).
// Run: node server/logger.test.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const {
  createLogger,
  errorFields,
  sanitizeRequestId,
  requestContextMiddleware,
  errorHandlerMiddleware,
  runWithRequestId,
  setLogSink,
} = require('./logger');

let passed = 0;
function ok(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { passed++; console.log(`  ✓ ${name}`); })
    .catch((err) => { console.error(`  ✗ ${name}\n    ${err.message}`); process.exitCode = 1; });
}

// Capture log lines through the sink seam; returns parsed objects
// plus the raw text for leak assertions.
function capture() {
  const raw = [];
  setLogSink((text) => raw.push(text));
  return {
    raw,
    lines: () => raw.map((text) => JSON.parse(text)),
    text: () => raw.join(''),
    stop: () => setLogSink(null),
  };
}

async function main() {
  console.log('Relay structured logging tests:');

  await ok('a log line is one JSON object with ts/level/source/service/request_id/msg', async () => {
    const cap = capture();
    try {
      createLogger('auth').warn('something happened', { error: 'wrong_role' });
    } finally {
      cap.stop();
    }
    assert.equal(cap.raw.length, 1);
    assert.ok(cap.raw[0].endsWith('\n') && !cap.raw[0].slice(0, -1).includes('\n'));
    const line = cap.lines()[0];
    assert.match(line.ts, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    assert.equal(line.level, 'warn');
    assert.equal(line.source, 'auth');
    assert.equal(line.service, 'relay-api');
    assert.equal(line.request_id, null, 'outside a request the id is null');
    assert.equal(line.msg, 'something happened');
    assert.equal(line.error, 'wrong_role');
  });

  await ok('only allowlisted primitive fields survive; secret-pattern keys are dropped', async () => {
    const cap = capture();
    try {
      createLogger('index').info('fields', {
        status: 200,
        api_key: 'sk-live-should-never-appear',
        token: 'bearer-should-never-appear',
        password: 'hunter2-should-never-appear',
        authorization: 'Basic should-never-appear',
        cookie: 'session=should-never-appear',
        not_allowlisted: 'dropped',
        path: { nested: 'object values are dropped, never dumped' },
      });
    } finally {
      cap.stop();
    }
    const line = cap.lines()[0];
    assert.equal(line.status, 200);
    for (const key of ['api_key', 'token', 'password', 'authorization', 'cookie', 'not_allowlisted', 'path']) {
      assert.ok(!(key in line), `${key} must not be in the log line`);
    }
    assert.ok(!cap.text().includes('should-never-appear'), 'no secret value anywhere in the line');
  });

  await ok('request_id comes from AsyncLocalStorage inside a request context', async () => {
    const cap = capture();
    try {
      const log = createLogger('tickets');
      log.info('outside');
      runWithRequestId('req-12345678', () => log.info('inside'));
      log.info('outside again');
    } finally {
      cap.stop();
    }
    const [a, b, c] = cap.lines();
    assert.equal(a.request_id, null);
    assert.equal(b.request_id, 'req-12345678');
    assert.equal(c.request_id, null);
  });

  await ok('sanitizeRequestId honors nginx/UUID-shaped ids and rejects malformed ones', async () => {
    // nginx $request_id: 32 hex chars.
    assert.equal(
      sanitizeRequestId('0123456789abcdef0123456789abcdef'),
      '0123456789abcdef0123456789abcdef'
    );
    assert.equal(
      sanitizeRequestId('550e8400-e29b-41d4-a716-446655440000'),
      '550e8400-e29b-41d4-a716-446655440000'
    );
    for (const bad of [
      '',
      'short',
      'has spaces in it ok',
      'line\nbreak-injection',
      'x'.repeat(129),
      '-leading-dash-not-allowed',
      'semi;colon-not-allowed',
      undefined,
      null,
      42,
      ['array-header'],
    ]) {
      assert.equal(sanitizeRequestId(bad), null, `must reject ${JSON.stringify(bad)}`);
    }
  });

  await ok('errorFields: coded (pg) errors log name+code only, never the message/detail', async () => {
    const pgErr = new Error('duplicate key value violates unique constraint "users_username_key"');
    pgErr.code = '23505';
    pgErr.detail = 'Key (username)=(dylan) already exists.';
    const fields = errorFields(pgErr);
    assert.deepEqual(fields, { error: 'Error', error_code: '23505' });
    assert.ok(!JSON.stringify(fields).includes('dylan'), 'row values never reach the log');

    const plain = errorFields(new TypeError('boom'));
    assert.deepEqual(plain, { error: 'TypeError', error_message: 'boom' });
  });

  await ok('middleware honors incoming id, echoes it, access line has path without query', async () => {
    const cap = capture();
    const app = express();
    app.use(requestContextMiddleware);
    app.get('/api/tickets', (req, res) => {
      createLogger('tickets').info('handler line');
      res.json({ ok: true });
    });
    const server = app.listen(0);
    try {
      const { port } = server.address();
      const incoming = '0123456789abcdef0123456789abcdef';
      const res = await fetch(
        `http://127.0.0.1:${port}/api/tickets?token=query-secret&status=pending_dev`,
        { headers: { 'X-Request-Id': incoming } }
      );
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('x-request-id'), incoming, 'response echoes the id');
      await res.text();
      // The access line is written on response finish; give it a tick.
      await new Promise((resolve) => setTimeout(resolve, 25));
    } finally {
      server.close();
      cap.stop();
    }
    const lines = cap.lines();
    const handler = lines.find((l) => l.msg === 'handler line');
    assert.ok(handler, 'handler line logged');
    assert.equal(handler.request_id, '0123456789abcdef0123456789abcdef',
      'ALS carries the id into handler code without threading');
    const access = lines.find((l) => l.msg === 'request');
    assert.ok(access, 'one access line');
    assert.equal(access.source, 'http');
    assert.equal(access.method, 'GET');
    assert.equal(access.path, '/api/tickets', 'path only, query string cut');
    assert.equal(access.status, 200);
    assert.equal(typeof access.duration_ms, 'number');
    assert.equal(access.request_id, '0123456789abcdef0123456789abcdef');
    assert.ok(!cap.text().includes('query-secret'), 'query values never logged');
    assert.ok(!cap.text().includes('pending_dev'), 'query string never logged');
  });

  await ok('middleware replaces a malformed id with a UUID and echoes that', async () => {
    const cap = capture();
    const app = express();
    app.use(requestContextMiddleware);
    app.get('/api/health', (req, res) => res.json({ status: 'ok' }));
    const server = app.listen(0);
    let echoed;
    try {
      const { port } = server.address();
      const res = await fetch(`http://127.0.0.1:${port}/api/health`, {
        headers: { 'X-Request-Id': 'bad id with spaces and ;injection' },
      });
      echoed = res.headers.get('x-request-id');
      await res.text();
      await new Promise((resolve) => setTimeout(resolve, 25));
    } finally {
      server.close();
      cap.stop();
    }
    assert.match(
      echoed,
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
      'malformed incoming id is replaced by a generated UUID'
    );
    const access = cap.lines().find((l) => l.msg === 'request');
    assert.equal(access.request_id, echoed, 'access line and response header agree');
    assert.ok(!cap.text().includes('injection'), 'the malformed id never reaches the log');
  });

  await ok('error handler: malformed JSON 400 / oversized 413 / route throw 500, JSON only, no stack or body in log', async () => {
    const cap = capture();
    const app = express();
    app.use(requestContextMiddleware);
    app.use(express.json({ limit: '1kb' }));
    app.use(errorHandlerMiddleware);
    app.post('/api/echo', (req, res) => res.json({ ok: true }));
    app.get('/api/boom', () => { throw new Error('kaboom-internal-detail'); });
    app.use(errorHandlerMiddleware);
    const server = app.listen(0);
    try {
      const { port } = server.address();
      const bad = await fetch(`http://127.0.0.1:${port}/api/echo`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{"title": "body-secret-value", broken',
      });
      assert.equal(bad.status, 400, 'malformed JSON keeps 400');
      const badBody = await bad.json();
      assert.equal(badBody.error, 'invalid_request');
      assert.ok(!JSON.stringify(badBody).includes('body-secret-value'),
        'error response never echoes the body');
      assert.ok(!JSON.stringify(badBody).includes('SyntaxError'),
        'error response carries no stack or error internals');

      const big = await fetch(`http://127.0.0.1:${port}/api/echo`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'x'.repeat(4096) }),
      });
      assert.equal(big.status, 413, 'oversized body keeps 413');
      assert.equal((await big.json()).error, 'payload_too_large');

      const boom = await fetch(`http://127.0.0.1:${port}/api/boom`);
      assert.equal(boom.status, 500, 'route throw is 500');
      assert.equal((await boom.json()).error, 'internal_error');
      await new Promise((resolve) => setTimeout(resolve, 25));
    } finally {
      server.close();
      cap.stop();
    }
    const failures = cap.lines().filter((l) => l.msg === 'request failed');
    assert.deepEqual(failures.map((l) => l.status), [400, 413, 500],
      'one JSON error line per failure with its status');
    assert.ok(failures.every((l) => l.level === 'error' && l.request_id),
      'error lines carry level and request_id');
    assert.ok(!cap.text().includes('body-secret-value'), 'request body never logged');
    assert.ok(!/\n\s+at /.test(cap.text()), 'no stack trace lines in the log');
    // Every captured line parsed as JSON above (cap.lines throws
    // otherwise) — the one-object-per-line contract holds on errors.
  });

  await ok('access line: client abort still logs exactly one line; normal request also exactly one', async () => {
    const cap = capture();
    const http = require('node:http');
    const app = express();
    app.use(requestContextMiddleware);
    app.get('/api/slow', () => { /* never responds; client aborts */ });
    app.get('/api/health', (req, res) => res.json({ status: 'ok' }));
    const server = app.listen(0);
    try {
      const { port } = server.address();
      await new Promise((resolve) => {
        const req = http.get(`http://127.0.0.1:${port}/api/slow`, () => {});
        req.on('error', () => {});
        setTimeout(() => { req.destroy(); resolve(); }, 50);
      });
      const res = await fetch(`http://127.0.0.1:${port}/api/health`);
      await res.text();
      await new Promise((resolve) => setTimeout(resolve, 100));
    } finally {
      server.close();
      cap.stop();
    }
    const access = cap.lines().filter((l) => l.msg === 'request');
    assert.equal(access.filter((l) => l.path === '/api/slow').length, 1,
      'aborted request gets exactly one access line (close event)');
    assert.equal(access.filter((l) => l.path === '/api/health').length, 1,
      'completed request gets exactly one access line (finish+close once guard)');
  });

  await ok('zero console.* in server code outside logger.js and tests', async () => {
    const dir = __dirname;
    const offenders = [];
    for (const file of fs.readdirSync(dir)) {
      if (!file.endsWith('.js') || file.endsWith('.test.js') || file === 'logger.js') continue;
      const text = fs.readFileSync(path.join(dir, file), 'utf8');
      if (/console\./.test(text)) offenders.push(file);
    }
    assert.deepEqual(offenders, [], `console.* must go through server/logger.js: ${offenders}`);
  });

  await ok('nginx conf: request_id format + header on /api/ only; DB application_name set', async () => {
    const conf = fs.readFileSync(
      path.join(__dirname, '..', 'deploy', 'nginx', 'relay.conf'),
      'utf8'
    );
    assert.match(conf, /log_format relay_api_combined[^;]*request_id=\$request_id/s,
      'log_format carries $request_id');
    assert.equal(
      (conf.match(/proxy_set_header X-Request-Id \$request_id;/g) || []).length,
      1,
      'X-Request-Id is set on exactly one location (the API); other services unchanged'
    );
    const apiLocation = conf.slice(conf.indexOf('location /api/'));
    assert.ok(
      apiLocation.slice(0, apiLocation.indexOf('\n    }')).includes('X-Request-Id'),
      'the X-Request-Id header is on the /api/ location'
    );
    assert.match(conf, /access_log \/var\/log\/nginx\/relay-api\.access\.log relay_api_combined;/);

    const database = fs.readFileSync(path.join(__dirname, 'database.js'), 'utf8');
    assert.match(database, /application_name: 'relay-api'/);
  });

  console.log(`\n${passed} logger tests passed.`);
}

main();
