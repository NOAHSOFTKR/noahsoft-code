import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildAgentEnv, openAgentFederation, redactSecrets, resolveAuthMode, resolveWifAuth } from '../dist/auth.js';
import { apiClient, checkKeyOnline } from '../dist/models.js';

test('WIF mode precedence and explicit credential selection', async (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), 'cvp-wif-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const tokenFile = path.join(directory, 'token');
  const jwt = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.c2ln';
  writeFileSync(tokenFile, jwt, { mode: 0o600 });
  const env = {
    CVP_AUTH_MODE: 'wif',
    CVP_WIF_PROVIDER: 'file',
    ANTHROPIC_ORGANIZATION_ID: '01234567-89ab-cdef-0123-456789abcdef',
    ANTHROPIC_FEDERATION_RULE_ID: 'fdrl_test',
    ANTHROPIC_IDENTITY_TOKEN_FILE: tokenFile,
    ANTHROPIC_API_KEY: 'sk-ant-api-test-cross-mode',
    ANTHROPIC_AUTH_TOKEN: 'sk-ant-oat-test-cross-mode',
    ANTHROPIC_BASE_URL: 'https://invalid.example',
    ANTHROPIC_CUSTOM_HEADERS: undefined,
  };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  assert.equal(resolveAuthMode('api-key', 'wif'), 'api-key');
  assert.equal(resolveAuthMode(undefined, 'api-key'), 'wif');
  assert.throws(() => resolveAuthMode('misspelled'));
  assert.equal(redactSecrets(jwt), '[REDACTED JWT]');

  const requests = [];
  let rejectAccessToken = false;
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const request = new Request(input, init);
    requests.push(url.pathname);
    assert.equal(url.origin, 'https://api.anthropic.com');
    assert.equal(request.redirect, 'error');
    assert.equal(request.headers.get('x-api-key'), null);
    if (url.pathname === '/v1/oauth/token') {
      assert.match(await request.text(), /eyJhbGciOiJSUzI1NiJ9/);
      return Response.json({ access_token: 'test-access-token', expires_in: 600, token_type: 'Bearer' });
    }
    assert.equal(request.headers.get('authorization'), 'Bearer test-access-token');
    if (rejectAccessToken) {
      return Response.json({ error: { type: 'authentication_error' } }, { status: 401 });
    }
    return Response.json({ data: [], has_more: false, first_id: null, last_id: null });
  });
  const client = apiClient(resolveWifAuth());
  assert.equal((await checkKeyOnline(client)).ok, true);
  assert.equal((await checkKeyOnline(client)).ok, true);
  assert.deepEqual(requests, ['/v1/oauth/token', '/v1/models', '/v1/models']);
  rejectAccessToken = true;
  assert.equal((await checkKeyOnline(client)).ok, false);
  assert.equal(requests.filter(route => route === '/v1/oauth/token').length, 1);
});

test('GitHub Actions WIF renews the assertion and rejects a repeated jti', async (t) => {
  const env = {
    CVP_WIF_PROVIDER: 'github-actions',
    ANTHROPIC_ORGANIZATION_ID: '01234567-89ab-cdef-0123-456789abcdef',
    ANTHROPIC_FEDERATION_RULE_ID: 'fdrl_test',
    ACTIONS_ID_TOKEN_REQUEST_URL: 'https://pipelines.actions.githubusercontent.com/test?api-version=2.0',
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'mock-runner-bearer',
  };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    process.env[key] = value;
  }
  let jti = 'first';
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url.searchParams.get('audience'), 'https://api.anthropic.com');
    assert.equal(options.headers.Authorization, 'Bearer mock-runner-bearer');
    assert.equal(options.redirect, 'error');
    const claims = {
      iss: 'https://token.actions.githubusercontent.com',
      aud: 'https://api.anthropic.com',
      exp: Date.now() / 1000 + 300,
      sub: 'repo:example/test:ref:refs/heads/main',
      jti,
    };
    return Response.json({ value: `eyJhbGciOiJSUzI1NiJ9.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.c2ln` });
  });
  const identity = resolveWifAuth().identity;
  const first = await identity.getToken();
  await assert.rejects(identity.getToken());
  jti = 'second';
  assert.notEqual(await identity.getToken(), first);
  process.env.ACTIONS_ID_TOKEN_REQUEST_URL = 'https://evil.example/token';
  assert.throws(() => resolveWifAuth());
});

test('GCP exchanges a service-account ID token using the active gcloud login', async (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), 'cvp-gcloud-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const windows = process.platform === 'win32';
  writeFileSync(path.join(directory, windows ? 'gcloud.cmd' : 'gcloud'), windows
    ? '@echo off\r\necho mock-google-access-token\r\n'
    : '#!/bin/sh\nprintf "%s\\n" mock-google-access-token\n', { mode: 0o700 });
  const account = 'cvp@example-project.iam.gserviceaccount.com';
  const pathKey = Object.keys(process.env).find(key => key.toLowerCase() === 'path') ?? 'PATH';
  const env = {
    [pathKey]: directory + path.delimiter + process.env[pathKey],
    CVP_WIF_PROVIDER: 'gcp',
    CVP_GCP_SERVICE_ACCOUNT: account,
    ANTHROPIC_ORGANIZATION_ID: '01234567-89ab-cdef-0123-456789abcdef',
    ANTHROPIC_FEDERATION_RULE_ID: 'fdrl_test',
  };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    process.env[key] = value;
  }
  const claims = {
    iss: 'https://accounts.google.com', aud: 'https://api.anthropic.com', sub: '12345',
    email: account, email_verified: true, exp: Math.floor(Date.now() / 1000) + 300,
  };
  const jwt = `eyJhbGciOiJSUzI1NiJ9.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.c2ln`;
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const request = new Request(input, init);
    const { hostname, pathname } = new URL(request.url);
    calls.push(pathname);
    if (hostname === 'iamcredentials.googleapis.com') {
      assert.equal(decodeURIComponent(pathname), `/v1/projects/-/serviceAccounts/${account}:generateIdToken`);
      assert.equal(request.headers.get('authorization'), 'Bearer mock-google-access-token');
      assert.deepEqual(await request.json(), { audience: 'https://api.anthropic.com', includeEmail: true });
      return Response.json({ token: jwt });
    }
    assert.equal(hostname, 'api.anthropic.com');
    if (pathname === '/v1/oauth/token') {
      assert.match(await request.text(), new RegExp(jwt.replaceAll('.', '\\.')));
      return Response.json({ access_token: 'mock-anthropic-access-token', expires_in: 600, token_type: 'Bearer' });
    }
    assert.equal(request.headers.get('authorization'), 'Bearer mock-anthropic-access-token');
    return Response.json({ data: [], has_more: false, first_id: null, last_id: null });
  });
  assert.equal((await checkKeyOnline(apiClient(resolveWifAuth()))).ok, true);
  assert.deepEqual(calls.slice(-2), ['/v1/oauth/token', '/v1/models']);
  assert.equal(calls.length, 3);
});

test('WIF session isolates agent credentials and removes its token file on close', async (t) => {
  const home = mkdtempSync(path.join(tmpdir(), 'cvp-agent-wif-test-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  for (const [key, value] of Object.entries({
    CVP_HOME: home,
    ANTHROPIC_API_KEY: 'blocked',
    ANTHROPIC_AUTH_TOKEN: 'blocked',
    ANTHROPIC_BASE_URL: 'https://invalid.example',
    ANTHROPIC_CUSTOM_HEADERS: 'blocked',
    CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: '3',
  })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }

  const payload = Buffer.from(JSON.stringify({ exp: Date.now() / 1000 + 3600 })).toString('base64url');
  const jwt = `eyJhbGciOiJSUzI1NiJ9.${payload}.c2ln`;
  const federation = await openAgentFederation({
    mode: 'wif',
    organizationId: '01234567-89ab-cdef-0123-456789abcdef',
    federationRuleId: 'fdrl_test',
    identity: { provider: 'gcp', getToken: async () => jwt },
  }, message => assert.fail(message));
  try {
    const env = buildAgentEnv(undefined, federation.env);
    assert.equal(env.ANTHROPIC_BASE_URL, 'https://api.anthropic.com');
    assert.equal(env.CLAUDE_CONFIG_DIR, path.join(home, 'agent-wif'));
    assert.equal(env.ANTHROPIC_API_KEY, undefined);
    assert.equal(env.ANTHROPIC_AUTH_TOKEN, undefined);
    assert.equal(env.ANTHROPIC_CUSTOM_HEADERS, undefined);
    assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR, undefined);
    assert.equal(readFileSync(env.ANTHROPIC_IDENTITY_TOKEN_FILE, 'utf8'), jwt);
    assert.equal(path.dirname(env.ANTHROPIC_CONFIG_DIR), home);
  } finally {
    await federation.close();
  }
  assert.equal(existsSync(federation.env.ANTHROPIC_CONFIG_DIR), false);
});
