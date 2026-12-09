// Run with: npm test  (Node's built-in test runner with type stripping)
//
// Expected results follow NGINX's documented behaviour (server_name, location, rewrite,
// proxy_pass docs) and ngx_http_core_find_location.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { parseConfigs } from './parser.ts';
import { simulateRequest, normalizeUri } from './simulator.ts';
import type { SimulatorRequest, SimulatorResult } from './types.ts';

function sim(config: string, req: Partial<SimulatorRequest> = {}): SimulatorResult {
  const ast = parseConfigs([{ id: 'f0', filename: 'nginx.conf', content: config }]);
  return simulateRequest(ast, { scheme: 'http', host: 'example.com', path: '/', method: 'GET', ...req });
}

function locLabel(r: SimulatorResult): string | undefined {
  return r.matchedLocation?.contextLabel;
}

// ─── location search ─────────────────────────────────────────────────────────

test('longest prefix wins over a shorter ^~ prefix', () => {
  const r = sim(`server { listen 80;
    location ^~ /a { return 200 a; }
    location /abc/def { return 200 def; }
  }`, { path: '/abc/def/x' });
  assert.equal(locLabel(r), 'location /abc/def');
});

test('^~ on the longest prefix stops the regex search', () => {
  const r = sim(`server { listen 80;
    location ^~ /static/ { root /srv; }
    location ~ \\.png$ { return 200 regex; }
  }`, { path: '/static/a.png' });
  assert.equal(locLabel(r), 'location ^~ /static/');
});

test('regex beats a plain prefix of any length', () => {
  const long = '/' + 'x'.repeat(120);
  const r = sim(`server { listen 80;
    location ${long} { return 200 prefix; }
    location ~ \\.png$ { return 200 regex; }
  }`, { path: `${long}/a.png` });
  assert.equal(locLabel(r), 'location ~ \\.png$');
});

test('first regex in file order wins, not the most specific one', () => {
  const r = sim(`server { listen 80;
    location ~ \\.(png|jpg)$ { return 200 first; }
    location ~ ^/img/.*\\.png$ { return 200 second; }
  }`, { path: '/img/a.png' });
  assert.equal(locLabel(r), 'location ~ \\.(png|jpg)$');
});

test('~* is case-insensitive, ~ is not', () => {
  const conf = `server { listen 80;
    location ~ \\.PNG$ { return 200 cs; }
    location ~* \\.png$ { return 200 ci; }
  }`;
  assert.equal(locLabel(sim(conf, { path: '/A.png' })), 'location ~* \\.png$');
  assert.equal(locLabel(sim(conf, { path: '/A.PNG' })), 'location ~ \\.PNG$');
});

test('= exact match beats everything', () => {
  const r = sim(`server { listen 80;
    location = / { return 200 exact; }
    location / { return 200 prefix; }
    location ~ / { return 200 regex; }
  }`, { path: '/' });
  assert.equal(locLabel(r), 'location = /');
});

test('nested locations are searched inside the matched prefix', () => {
  const r = sim(`server { listen 80;
    location /api/ {
      location /api/admin/ { return 403; }
      proxy_pass http://app;
    }
  }`, { path: '/api/admin/users' });
  assert.equal(locLabel(r), 'location /api/admin/');
  assert.equal(r.status, 403);
});

test('nested regex inside a prefix location is checked before outer regexes', () => {
  const r = sim(`server { listen 80;
    location /app/ {
      location ~ \\.php$ { return 200 inner; }
    }
    location ~ \\.php$ { return 200 outer; }
  }`, { path: '/app/index.php' });
  assert.equal(r.outcome, '200 "inner"');
});

test('location with a *_pass redirects the URI without its trailing slash', () => {
  const r = sim(`server { listen 80; server_name example.com;
    location /app/ { proxy_pass http://127.0.0.1:3000; }
  }`, { path: '/app?x=1' });
  assert.equal(r.status, 301);
  assert.equal(r.redirect, 'http://example.com/app/?x=1');
});

test('path is normalized before matching', () => {
  assert.equal(normalizeUri('/a//b/./c/../d%20e'), '/a/b/d e');
  assert.equal(normalizeUri('/../etc/passwd'), null);
  const r = sim(`server { listen 80; location /admin/ { return 403; } location / { return 200 ok; } }`, { path: '/public/../admin/' });
  assert.equal(r.status, 403);
});

// ─── server selection ────────────────────────────────────────────────────────

test('an HTTPS request does not match a server that only listens on 80', () => {
  const r = sim(`server { listen 80; server_name example.com; return 200 plain; }`, { scheme: 'https' });
  assert.equal(r.matched, false);
});

test('server_name _ is not a catch-all; default_server is', () => {
  const r = sim(`
    server { listen 80; server_name _; return 200 underscore; }
    server { listen 80 default_server; server_name fallback.local; return 200 default; }
    server { listen 80; server_name example.com; return 200 site; }
  `, { host: 'other.com' });
  assert.equal(r.outcome, '200 "default"');
  assert.equal(sim(`server { listen 80; server_name _; return 200 u; } server { listen 80; server_name example.com; return 200 site; }`).outcome, '200 "site"');
});

test('without default_server the first server on the port answers unknown hosts', () => {
  const r = sim(`
    server { listen 80; server_name a.com; return 200 a; }
    server { listen 80; server_name b.com; return 200 b; }
  `, { host: 'zzz.com' });
  assert.equal(r.outcome, '200 "a"');
});

test('server_name priority: exact, leading wildcard, trailing wildcard, regex', () => {
  const conf = `
    server { listen 80; server_name ~^(?<sub>.+)\\.example\\.com$; return 200 regex-$sub; }
    server { listen 80; server_name www.*; return 200 trailing; }
    server { listen 80; server_name *.example.com; return 200 leading; }
    server { listen 80; server_name www.example.com; return 200 exact; }
  `;
  assert.equal(sim(conf, { host: 'www.example.com' }).outcome, '200 "exact"');
  assert.equal(sim(conf, { host: 'api.example.com' }).outcome, '200 "leading"');
  assert.equal(sim(conf, { host: 'www.other.org' }).outcome, '200 "trailing"');
  assert.equal(sim(`server { listen 80; server_name ~^(?<sub>.+)\\.example\\.com$; return 200 $sub; }`, { host: 'API.example.com' }).outcome, '200 "api"');
});

test('.example.com matches the bare domain and subdomains', () => {
  const conf = `server { listen 80; server_name .example.com; return 200 dot; } server { listen 80 default_server; return 200 def; }`;
  assert.equal(sim(conf, { host: 'example.com' }).outcome, '200 "dot"');
  assert.equal(sim(conf, { host: 'a.b.example.com' }).outcome, '200 "dot"');
});

test('host:port selects a non-default listener', () => {
  const conf = `server { listen 80; return 200 eighty; } server { listen 8080; return 200 alt; }`;
  assert.equal(sim(conf, { host: 'example.com:8080' }).outcome, '200 "alt"');
  assert.equal(sim(conf, { host: 'example.com:9999' }).matched, false);
});

test('plain HTTP to an ssl port gets 400', () => {
  const r = sim(`server { listen 443 ssl; server_name example.com; }`, { host: 'example.com:443' });
  assert.equal(r.status, 400);
});

// ─── rewrite module ──────────────────────────────────────────────────────────

test('server-level if ($scheme = http) redirect fires for http only', () => {
  const conf = `server { listen 80; listen 443 ssl; server_name example.com;
    if ($scheme = http) { return 301 https://$host$request_uri; }
    location / { return 200 ok; }
  }`;
  const http = sim(conf, { path: '/a?b=1' });
  assert.equal(http.status, 301);
  assert.equal(http.redirect, 'https://example.com/a?b=1');
  assert.equal(sim(conf, { scheme: 'https' }).outcome, '200 "ok"');
});

test('return 308 and 444 are handled, not only 301/302', () => {
  assert.equal(sim(`server { listen 80; return 308 https://x.com$request_uri; }`, { path: '/p' }).redirect, 'https://x.com/p');
  assert.equal(sim(`server { listen 80; return 444; }`).status, 444);
});

test('return inside a location is applied', () => {
  const r = sim(`server { listen 80; location /old { return 301 /new; } }`, { path: '/old' });
  assert.equal(r.redirect, 'http://example.com/new');
});

test('rewrite ... last restarts the location search with the new URI', () => {
  const r = sim(`server { listen 80;
    location /v1/ { rewrite ^/v1/(.*)$ /v2/$1 last; }
    location /v2/ { proxy_pass http://api; }
  }`, { path: '/v1/users?id=7' });
  assert.equal(locLabel(r), 'location /v2/');
  assert.equal(r.finalUri, '/v2/users');
  assert.equal(r.upstreamUri, '/v2/users?id=7');
});

test('rewrite ... break keeps the location and ignores the proxy_pass URI part', () => {
  const r = sim(`server { listen 80;
    location /api/ { rewrite ^/api/(.*)$ /$1 break; proxy_pass http://app/ignored/; }
  }`, { path: '/api/x' });
  assert.equal(r.upstreamUri, '/x');
});

test('rewrite with permanent flag or absolute URL redirects', () => {
  assert.equal(sim(`server { listen 80; rewrite ^/a$ /b permanent; }`, { path: '/a' }).status, 301);
  const r = sim(`server { listen 80; rewrite ^ https://example.com$uri; }`, { path: '/x?q=1' });
  assert.equal(r.status, 302);
  assert.equal(r.redirect, 'https://example.com/x?q=1');
});

test('rewrite loop ends with 500 after 10 cycles', () => {
  const r = sim(`server { listen 80; location / { rewrite ^(.*)$ /loop$1 last; } }`, { path: '/a' });
  assert.equal(r.status, 500);
});

test('an if condition on a header it cannot see lowers confidence', () => {
  const r = sim(`server { listen 80; location / { if ($http_user_agent ~ bot) { return 403; } return 200 ok; } }`);
  assert.equal(r.outcome, '200 "ok"');
  assert.notEqual(r.confidence, 'definite');
});

// ─── proxy_pass URI ──────────────────────────────────────────────────────────

test('proxy_pass with a URI part replaces the matched prefix', () => {
  const r = sim(`server { listen 80; location /api/ { proxy_pass http://backend/v1/; } }
    upstream backend { server 10.0.0.1:8080; server 10.0.0.2:8080; }`, { path: '/api/users?x=1' });
  assert.equal(r.upstreamUri, '/v1/users?x=1');
  assert.deepEqual(r.upstreamServers, ['10.0.0.1:8080', '10.0.0.2:8080']);
});

test('proxy_pass without a URI part sends the original request URI', () => {
  const r = sim(`server { listen 80; location /api/ { proxy_pass http://127.0.0.1:3000; } }`, { path: '/api//a%20b?x=1' });
  assert.equal(r.upstreamUri, '/api//a%20b?x=1');
});

test('proxy_pass with variables is uncertain', () => {
  const r = sim(`server { listen 80; location / { proxy_pass http://$host; } }`);
  assert.equal(r.confidence, 'uncertain');
});

// ─── access and content ──────────────────────────────────────────────────────

test('deny all gives 403; IP rules lower confidence', () => {
  assert.equal(sim(`server { listen 80; location / { deny all; } }`).status, 403);
  const r = sim(`server { listen 80; location / { allow 10.0.0.0/8; deny all; root /srv; } }`);
  assert.equal(r.status, undefined);
  assert.equal(r.confidence, 'probable');
});

test('limit_except denies other methods', () => {
  const conf = `server { listen 80; location /api/ { limit_except GET { deny all; } proxy_pass http://app; } }`;
  assert.equal(sim(conf, { path: '/api/x', method: 'POST' }).status, 403);
  assert.equal(sim(conf, { path: '/api/x', method: 'HEAD' }).status, undefined);
});

test('internal locations answer 404 to clients', () => {
  assert.equal(sim(`server { listen 80; location /protected/ { internal; root /srv; } }`, { path: '/protected/a' }).status, 404);
});

test('try_files falls back to a named location', () => {
  const r = sim(`server { listen 80; root /var/www;
    location / { try_files $uri $uri/ @app; }
    location @app { proxy_pass http://127.0.0.1:3000; }
  }`, { path: '/dashboard' });
  assert.equal(r.staticPath, '/var/www/dashboard');
  assert.equal(r.proxyPass, 'http://127.0.0.1:3000');
  assert.equal(r.confidence, 'probable');
});

test('try_files falls back to a URI and searches locations again', () => {
  const r = sim(`server { listen 80; root /var/www;
    location / { try_files $uri /index.php?$args; }
    location ~ \\.php$ { fastcgi_pass unix:/run/php.sock; }
  }`, { path: '/blog/post' });
  assert.match(r.outcome, /fastcgi_pass/);
});

test('try_files URI fallback runs the new location\'s return', () => {
  const r = sim(`server { listen 80; root /var/www;
    location / { try_files $uri /index.php?$args; }
    location ~ \\.php$ { return 200 "php $uri $args"; }
  }`, { path: '/blog/post?p=3' });
  assert.match(r.outcome, /otherwise 200 "php \/index\.php p=3"$/);
  assert.equal(r.status, 200);
});

test('try_files named fallback runs the named location\'s return', () => {
  const r = sim(`server { listen 80; root /var/www;
    location / { try_files $uri @maint; }
    location @maint { return 503; }
  }`, { path: '/x' });
  assert.equal(r.status, 503);
});

test('alias replaces the location prefix; root appends the URI', () => {
  assert.equal(sim(`server { listen 80; location /img/ { alias /data/pics/; } }`, { path: '/img/a.png' }).staticPath, '/data/pics/a.png');
  assert.equal(sim(`server { listen 80; root /srv/www; location /img/ { } }`, { path: '/img/a.png' }).staticPath, '/srv/www/img/a.png');
});

test('add_header without always is dropped on error responses', () => {
  const r = sim(`server { listen 80;
    add_header X-A 1;
    add_header X-B 2 always;
    location / { deny all; }
  }`);
  assert.deepEqual(r.appliedHeaders, ['add_header X-B 2 always']);
});
