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
// the dotfile regex block so renewal keeps working.
//
// Ticket ad5e67f9 (2026-12-13): after every agent helper moved to
// https, port 80 became a redirect server — acme-challenge served
// on 80, everything else 301 to https; the full site lives on the
// 443 server only. No HSTS (short-lived IP certificate).
//
// Ticket ff355427 (2026-12-16): every externally open non-standard
// port moved behind an nginx path on 443 and the direct ports were
// closed (firewalld / localhost docker binds). 443 is the single
// external entry; SSH :22 is the documented exception.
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
    // Search from the 443 server: the port-80 server's location /
    // is the https redirect (ticket ad5e67f9).
    const block = blockAfter(text.slice(text.indexOf('listen 443')), 'location / {');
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

  await ok('port 80 redirects to 443 and the full site listens on 443 with TLS', async () => {
    assert.ok(text.includes('listen 80 default_server;'), 'port 80 listener missing');
    assert.ok(text.includes('return 301 https://$host$request_uri;'), 'port 80 must 301-redirect to https');
    assert.ok(text.includes('listen 443 ssl http2;'), '443 ssl listener missing');
    assert.ok(text.includes('listen [::]:443 ssl http2;'), 'IPv6 443 ssl listener missing');
    assert.ok(text.includes('ssl_protocols TLSv1.2 TLSv1.3;'), 'ssl_protocols must pin TLSv1.2/TLSv1.3');
    assert.ok(!text.includes('Strict-Transport-Security'), 'no HSTS with the short-lived IP certificate');
    // The redirect server must not serve the site: exactly one dist
    // root and one /api/ proxy, both on the 443 server.
    assert.equal(text.split('root /home/opc/relay/dist;').length - 1, 1, 'dist root must appear once (443 server only)');
    assert.equal(text.split('location /api/ {').length - 1, 1, '/api/ location must appear once (443 server only)');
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
    // Served on both servers: port 80 for HTTP-01 renewal (never
    // redirected), 443 for parity.
    assert.equal(text.split('location ^~ /.well-known/acme-challenge/ {').length - 1, 2, 'acme-challenge location must exist on the 80 and 443 servers');
  });

  await ok('non-standard services live behind nginx paths on 443 (ticket ff355427)', async () => {
    const moved = [
      ['/webtracker/', 'http://127.0.0.1:8080/'],
      ['/pgadmin/', 'http://127.0.0.1:5050/'],
      ['/drydock/', 'http://127.0.0.1:3001/'],
      ['/dashboard/', 'http://127.0.0.1:3002/'],
      ['/atlas/', 'http://127.0.0.1:3003/'],
    ];
    for (const [prefix, upstream] of moved) {
      const bare = prefix.slice(0, -1);
      assert.ok(text.includes(`location = ${bare} { return 301 ${prefix}; }`), `bare ${bare} must redirect to ${prefix}`);
      const block = blockAfter(text, `location ${prefix} {`);
      assert.ok(block.includes(`proxy_pass ${upstream};`), `${prefix} must proxy to ${upstream} (prefix stripped)`);
    }
    // pgAdmin builds URLs from X-Script-Name; Drydock needs the
    // websocket upgrade for its /ws/ proxying.
    assert.ok(blockAfter(text, 'location /pgadmin/ {').includes('proxy_set_header X-Script-Name /pgadmin;'),
      'pgAdmin location must set X-Script-Name');
    assert.ok(blockAfter(text, 'location /drydock/ {').includes('proxy_set_header Upgrade $http_upgrade;'),
      'Drydock location must pass websocket upgrades');
    // Absolute /api/... calls from the moved frontends are rewritten
    // under their prefix so they cannot hit Relay's /api/.
    for (const prefix of ['/webtracker/', '/drydock/', '/dashboard/', '/atlas/']) {
      assert.ok(blockAfter(text, `location ${prefix} {`).includes(`${prefix}api/'`),
        `${prefix} must sub_filter absolute /api/ paths under its prefix`);
    }
  });

  console.log(`\n${passed} nginx allowlist tests passed.`);
}

main();
