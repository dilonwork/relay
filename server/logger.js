// Relay structured logging (ticket a61209b4, P1).
//
// One JSON object per line to stdout (info) / stderr (warn, error);
// journald stays the sink, no new infrastructure. Every line carries
// ts (ISO 8601 UTC), level, source (module name), service
// ("relay-api"), request_id (the current request's id, or null
// outside a request) and msg, plus allowlisted extras only.
//
// Callers pass explicit fields — there is no free-form object
// dumping. Extra fields survive only when the key is on the
// allowlist below and the value is a string/number/boolean/null;
// keys matching secret patterns (key, token, password,
// authorization, cookie, secret) are dropped even if allowlisted
// later, as defense in depth. Never log query strings, headers,
// request bodies, SQL text or parameters, row data, API keys or
// passwords — see errorFields for the pg-error rule.
//
// Request id: nginx generates $request_id and passes it as
// X-Request-Id on the /api/ location (deploy/nginx/relay.conf);
// the middleware below honors a well-formed incoming id, generates
// a UUID otherwise (direct-to-API requests included), echoes it in
// the X-Request-Id response header, and carries it in
// AsyncLocalStorage so every log line in the request includes it
// without threading parameters. One access line per request:
// method, path only (never the query string), status, duration_ms.

const { AsyncLocalStorage } = require('node:async_hooks');
const { randomUUID } = require('node:crypto');

const SERVICE = 'relay-api';

// The only extra field names a caller may attach to a log line.
// Adding a field means adding it here deliberately.
const ALLOWED_FIELDS = new Set([
  'method',
  'path',
  'status',
  'duration_ms',
  'error',
  'error_code',
  'error_message',
  'actor_id',
  'port',
]);

const SECRET_KEY_PATTERN = /key|token|password|authorization|cookie|secret/i;

const storage = new AsyncLocalStorage();

// Test seam: replace the line sink (null restores stdout/stderr).
let sink = null;
function setLogSink(fn) {
  sink = typeof fn === 'function' ? fn : null;
}

function currentRequestId() {
  const store = storage.getStore();
  return store && store.requestId ? store.requestId : null;
}

function runWithRequestId(requestId, fn) {
  return storage.run({ requestId }, fn);
}

function cleanFields(fields) {
  const clean = {};
  if (!fields || typeof fields !== 'object') return clean;
  for (const [key, value] of Object.entries(fields)) {
    if (!ALLOWED_FIELDS.has(key)) continue;
    if (SECRET_KEY_PATTERN.test(key)) continue;
    if (
      value === null ||
      typeof value === 'string' ||
      typeof value === 'boolean' ||
      (typeof value === 'number' && Number.isFinite(value))
    ) {
      clean[key] = value;
    }
  }
  return clean;
}

function writeLine(level, source, msg, fields, requestIdOverride) {
  const line = {
    ts: new Date().toISOString(),
    level,
    source,
    service: SERVICE,
    request_id:
      requestIdOverride !== undefined ? requestIdOverride : currentRequestId(),
    msg: String(msg),
    ...cleanFields(fields),
  };
  const text = `${JSON.stringify(line)}\n`;
  if (sink) {
    sink(text, level);
  } else if (level === 'info') {
    process.stdout.write(text);
  } else {
    process.stderr.write(text);
  }
  return line;
}

// createLogger('auth') -> { info, warn, error }, each
// (msg, fields?) with fields filtered by cleanFields.
function createLogger(source) {
  return {
    info: (msg, fields) => writeLine('info', source, msg, fields),
    warn: (msg, fields) => writeLine('warn', source, msg, fields),
    error: (msg, fields) => writeLine('error', source, msg, fields),
  };
}

// Fields for an error line: name and code, plus the message only
// when it cannot embed values. pg errors carry a SQLSTATE code and
// their message/detail can embed row values (duplicate-key detail,
// constraint values), so for coded errors the message is dropped
// and the caller supplies a generic msg. Stack traces are never
// logged.
function errorFields(err) {
  if (!err || typeof err !== 'object') {
    return { error: 'Error', error_message: String(err) };
  }
  const fields = { error: err.name || 'Error' };
  if (err.code !== undefined && err.code !== null && err.code !== '') {
    fields.error_code = String(err.code);
  } else if (err.message) {
    fields.error_message = String(err.message);
  }
  return fields;
}

// A well-formed incoming request id: bounded length and a charset
// that is safe to echo in a header and a log line (nginx
// $request_id is 32 hex chars; a UUID is 36). Anything else —
// empty, oversized, whitespace/control characters — is replaced
// with a generated UUID so a caller cannot inject log lines or
// split headers through this field.
const REQUEST_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{7,127}$/;

function sanitizeRequestId(value) {
  if (typeof value !== 'string') return null;
  return REQUEST_ID_PATTERN.test(value) ? value : null;
}

// Express middleware: honor/generate the request id, echo it, run
// the rest of the request inside AsyncLocalStorage, and emit one
// access line when the response finishes. The path comes from
// originalUrl with the query string cut off — query strings can
// carry tokens and are never logged.
function requestContextMiddleware(req, res, next) {
  const requestId =
    sanitizeRequestId(req.headers && req.headers['x-request-id']) ||
    randomUUID();
  req.requestId = requestId;
  res.setHeader('X-Request-Id', requestId);
  const startedAt = Date.now();
  const path = String(req.originalUrl || req.url || '').split('?')[0];
  res.on('finish', () => {
    writeLine(
      'info',
      'http',
      'request',
      {
        method: req.method,
        path,
        status: res.statusCode,
        duration_ms: Date.now() - startedAt,
      },
      requestId
    );
  });
  return runWithRequestId(requestId, () => next());
}

module.exports = {
  createLogger,
  errorFields,
  sanitizeRequestId,
  requestContextMiddleware,
  runWithRequestId,
  currentRequestId,
  setLogSink,
  // Exported for tests / future P2 field-name sharing.
  SERVICE,
  ALLOWED_FIELDS,
};
