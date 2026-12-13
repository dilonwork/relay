// Relay nginx production-config tests (no live database needed).
// Run: node server/nginxAllowlist.test.js
// Ticket b5149295: the deployment switched from the Vite dev server
// (ticket d2282133's allowlist, proxying through :3000) to a
// production build (2026-12-08, Dylan's decision). nginx now serves
// the dist static files and proxies /api directly to the backend on
// :8890 — no Vite dev server runs, and :3000 no longer listens. The
// checked-in config (deploy/nginx/relay.conf, live at
// /etc/nginx/conf.d/relay.conf on dylannet-2) is the source of truth.
// These tests fail the suite if the checked-in config loses a
// production rule or reintroduces a Vite proxy, so the exposure
// cannot come back silently when the file is edited.
//
// Ticket b6e3c619 (2026-12-13): HTTPS went live on the VM (Let's
// Encrypt IP certificate via acme.sh) and the repo copy was synced
// to live. The HTTPS assertions below pin that shape — 443
// listeners, certificate path references only (never PEM material),
// and the ^~ acme-challenge location that must keep winning over
// the dotfile regex block so renewal keeps working. Port 80 stays
// dual-open until the follow-up migration.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

let passed = 0;
function ok(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { passed++; console.log(`  ✓ ${name}`); })
    .catch((err) => { console.error(`  ✗ ${name}\n    ${err.message}`); process.exitCode = 1; });
}

const CONFIG = path.join(__dirname, '..', 'deploy', 'nginx', 'relay.conf');

// The block starting at `start` (a location header), up to the next
// closing brace at the same indent. Enough to pin a proxy_pass or a
// return inside one location without matching another location's.
function blockAfter(text, start) {
  const i = text.indexOf(start);
  assert.ok(i >= 0, `missing location: ${start}`);
  const j = text.indexOf('\n    }', i);
  assert.ok(j > i, `unclosed location: ${start}`);
  return text.slice(i, j);
}

async function main() {
  await ok('the checked-in nginx config exists', async () => {
    assert.ok(fs.existsSync(CONFIG), `missing ${CONFIG}`);
  });

  const text = fs.readFileSync(CONFIG, 'utf8');

  await ok('the config serves the production build from dist', async () => {
    const block = blockAfter(text, 'location / {');
    assert.ok(block.includes('root /home/opc/relay/dist;'), 'dist root missing from location /');
    assert.ok(block.includes('try_files $uri $uri/ /index.html;'), 'SPA fallback (index.html) missing from location /');
  });

  await ok('the config proxies /api/ directly to the backend on :8890', async () => {
    const block = blockAfter(text, 'location /api/ {');
    assert.ok(block.includes('proxy_pass http://127.0.0.1:8890;'), '/api/ must proxy directly to :8890, not through Vite');
  });

  await ok('the config has no Vite proxy anywhere', async () => {
    assert.ok(!text.includes('proxy_pass http://127.0.0.1:3000'), 'a proxy to the Vite dev server (:3000) is still present');
    for (const entry of ['location = /@vite/client {', 'location = /@react-refresh {', 'location /src/ {', 'location /node_modules/.vite/deps/ {', 'location = /node_modules/vite/dist/client/env.mjs {']) {
      assert.ok(!text.includes(entry), `Vite allowlist entry still present: ${entry}`);
    }
  });

  await ok('the config blocks dotfiles and dot-directories', async () => {
    const block = blockAfter(text, 'location ~ ^/\\\\. {');
    assert.ok(block.includes('return 404;'), 'dotfile block must return 404');
  });

  await ok('the config still blocks Vite internal paths outright', async () => {
    // Defense in depth (ticket b5149295): the Vite dev server is not
    // running, but /@fs/ and /@id/ must never be served — the block
    // stays, returning 404 instead of proxying.
    const block = blockAfter(text, 'location ~ ^/@(fs|id)(/|$) {');
    assert.ok(block.includes('return 404;'), '/@fs/ and /@id/ block must return 404');
  });

  await ok('the config keeps the public zip location', async () => {
    assert.ok(text.includes('location = /relay-main-2026-11-12.zip {'), 'missing /relay-main zip location');
  });

  await ok('the config listens on 443 with TLS and keeps 80 dual-open', async () => {
    assert.ok(text.includes('listen 80 default_server;'), 'port 80 listener missing (dual-open until the follow-up migration)');
    assert.ok(text.includes('listen 443 ssl http2;'), '443 ssl listener missing');
    assert.ok(text.includes('listen [::]:443 ssl http2;'), 'IPv6 443 ssl listener missing');
    assert.ok(text.includes('ssl_protocols TLSv1.2 TLSv1.3;'), 'ssl_protocols must pin TLSv1.2/TLSv1.3');
  });

  await ok('the config references certificate paths only, never PEM material', async () => {
    assert.ok(text.includes('ssl_certificate /home/opc/ssl/129.146.97.44.fullchain.cer;'), 'ssl_certificate path missing');
    assert.ok(text.includes('ssl_certificate_key /home/opc/ssl/129.146.97.44.key;'), 'ssl_certificate_key path missing');
    assert.ok(!text.includes('BEGIN PRIVATE KEY'), 'private key material must never be checked in');
    assert.ok(!text.includes('BEGIN CERTIFICATE'), 'certificate material must never be checked in');
  });

  await ok('the acme-challenge location wins over the dotfile block', async () => {
    // ^~ prefix locations beat regex locations in nginx, so the
    // challenge path stays reachable for HTTP-01 renewal even though
    // it starts with a dot. A plain prefix here would be swallowed
    // by the dotfile regex block and renewal would break.
    const block = blockAfter(text, 'location ^~ /.well-known/acme-challenge/ {');
    assert.ok(block.includes('root /usr/share/nginx/html;'), 'acme-challenge root missing');
    assert.ok(block.includes('try_files $uri =404;'), 'acme-challenge try_files missing');
  });

  console.log(`\n${passed} nginx allowlist tests passed.`);
}

main();
