import assert from 'node:assert/strict';
import test from 'node:test';
import { redactObject, redactText } from '../src/shared/redact.mjs';
import { buildSanitizedChildEnv } from '../src/shared/env.mjs';

const join = (...parts) => parts.join('');

const FIX = {
  ghp: join('gh', 'p_', 'A1b2C3d4E5f6G7h8I9j0K1l2'),
  gho: join('gh', 'o_', 'B2c3D4e5F6g7H8i9J0k1L2m3'),
  ghu: join('gh', 'u_', 'C3d4E5f6G7h8I9j0K1l2M3n4'),
  ghs: join('gh', 's_', 'D4e5F6g7H8i9J0k1L2m3N4o5'),
  ghr: join('gh', 'r_', 'E5f6G7h8I9j0K1l2M3n4O5p6'),
  ghPat: join('github', '_pat_', '11ABCDEF0123456789_xyz987654321'),
  gitlab: join('gl', 'pat-', 'AbCdEf123456_ghij-7890'),
  gitlabTrailingDash: join('gl', 'pat-', 'AbCdEf123456_ghij-789-'),
  hf: join('h', 'f_', 'AbCdEfGhIjKlMnOpQrStUvWxYz'),
  awsAkia: join('AK', 'IA', '0123456789ABCDEF'),
  awsAsia: join('AS', 'IA', '0123456789ABCDEF'),
  awsSecret: join('sampleVal', '/PartA/', 'PartB', '0123456789'),
  azureKey: join('AbCdEfGh', 'IjKlMnOp', 'QrStUvWx', '0123456789+/==')
};

const AWS_SECRET_KEY = join('aws', '_secret_', 'access_key');
const AZURE_KEY = join('Account', 'Key');

test('K1-B: redactText redacts all GitHub prefixes, GitLab PAT, HuggingFace token, and AWS AKIA/ASIA', () => {
  for (const tok of [FIX.ghp, FIX.gho, FIX.ghu, FIX.ghs, FIX.ghr, FIX.ghPat]) {
    assert.equal(redactText(`val=${tok} done`), 'val=<redacted-gh-token> done', tok.slice(0, 6));
  }
  assert.equal(redactText(`gl ${FIX.gitlab};`), 'gl <redacted-gitlab-token>;');
  assert.equal(redactText(`gl ${FIX.gitlabTrailingDash} done`), 'gl <redacted-gitlab-token> done');
  assert.equal(redactText(`gl ${FIX.gitlabTrailingDash}`), 'gl <redacted-gitlab-token>');
  assert.equal(redactText(`hf ${FIX.hf} ok`), 'hf <redacted-hf-token> ok');
  assert.equal(redactText(`key ${FIX.awsAkia} and ${FIX.awsAsia}`), 'key <redacted-aws-key> and <redacted-aws-key>');
});

test('K1-B: redactText redacts passwords/secrets containing semicolons completely', () => {
  assert.equal(redactText('password="abc;def"'), 'password="<redacted>"');
  assert.equal(redactText('secret="ab;cd;ef"'), 'secret="<redacted>"');
  assert.equal(redactText('password=abc;def next=1'), 'password=<redacted> next=1');
});

test('K1-B: redactText redacts aws_secret_access_key and Azure AccountKey without eating trailing segments', () => {
  assert.equal(
    redactText(`${AWS_SECRET_KEY}=${FIX.awsSecret} region=us-east-1`),
    `${AWS_SECRET_KEY}=<redacted> region=us-east-1`
  );
  assert.equal(
    redactText(`${AWS_SECRET_KEY.toUpperCase()}: "${FIX.awsSecret}"`),
    `${AWS_SECRET_KEY.toUpperCase()}: "<redacted>"`
  );
  const conn = `DefaultEndpointsProtocol=https;AccountName=demo;${AZURE_KEY}=${FIX.azureKey};EndpointSuffix=core.windows.net`;
  const redacted = redactText(conn);
  assert.equal(
    redacted,
    `DefaultEndpointsProtocol=https;AccountName=demo;${AZURE_KEY}=<redacted>;EndpointSuffix=core.windows.net`
  );
  assert.equal(redacted.includes(FIX.azureKey), false);
});

test('K1-B: redactObject masks sensitive keys including aws_secret_access_key and AccountKey case-insensitively', () => {
  const input = {
    [AWS_SECRET_KEY]: FIX.awsSecret,
    [AWS_SECRET_KEY.toUpperCase()]: FIX.awsSecret,
    [AZURE_KEY]: FIX.azureKey,
    [AZURE_KEY.toLowerCase()]: FIX.azureKey,
    nested: {
      gh: `use ${FIX.ghs}`,
      gl: FIX.gitlab,
      hf: FIX.hf,
      sts: FIX.awsAsia,
      safe: 'normal-value'
    }
  };
  const out = redactObject(input);
  assert.equal(out[AWS_SECRET_KEY], '<redacted>');
  assert.equal(out[AWS_SECRET_KEY.toUpperCase()], '<redacted>');
  assert.equal(out[AZURE_KEY], '<redacted>');
  assert.equal(out[AZURE_KEY.toLowerCase()], '<redacted>');
  assert.equal(out.nested.gh, 'use <redacted-gh-token>');
  assert.equal(out.nested.gl, '<redacted-gitlab-token>');
  assert.equal(out.nested.hf, '<redacted-hf-token>');
  assert.equal(out.nested.sts, '<redacted-aws-key>');
  assert.equal(out.nested.safe, 'normal-value');
});

test('K1-B: redactText stays linear (< 100ms) on 50KB adversarial inputs and avoids false positives', () => {
  const N = 50 * 1024;
  const fill = (unit, n = N) => unit.repeat(Math.ceil(n / unit.length)).slice(0, n);
  const adversarial = [
    join('gh', 'o_') + fill('A') + '!',
    fill(join('gh', 's_')),
    join('gl', 'pat-') + fill('-') + '!',
    join('gl', 'pat-') + fill('a-') + '!',
    fill(join('gl', 'pat-')),
    join('h', 'f_') + fill('Z') + '!',
    fill(join('AS', 'IA')),
    `${AZURE_KEY}=` + fill('A+/=') + ';EndpointSuffix=core.windows.net',
    `${AZURE_KEY}=` + fill(' ') + 'x',
    fill(`${AZURE_KEY}=`),
    `${AWS_SECRET_KEY}=` + fill('k') + ' ',
    fill(`${AWS_SECRET_KEY}:`)
  ];
  for (const text of adversarial) {
    redactText(text);
    let best = Infinity;
    for (let i = 0; i < 3; i++) {
      const started = process.hrtime.bigint();
      redactText(text);
      best = Math.min(best, Number(process.hrtime.bigint() - started) / 1e6);
    }
    assert.ok(best < 100, `redactText took ${best.toFixed(1)}ms on ${JSON.stringify(text.slice(0, 32))}...`);
  }

  const benign = [
    join('gh', 'o_short123'),
    join('gh', 'x_') + 'A'.repeat(30),
    join('gl', 'pat-short123'),
    join('h', 'f_short123'),
    join('AS', 'IA12345'),
    join('AS', 'IA') + 'a'.repeat(16),
    'AccountName=myaccount;EndpointSuffix=core.windows.net',
    'defaultAccountKey = options.accountId',
    'default_aws_secret_access_key = options.placeholderValue',
    '/src/glpat-integration-test-helpers.ts',
    'C:\\src\\glpat-integration-test-helpers.ts',
    'hf_transformersconfiguration.json',
    'regular prose mentioning GitHub, GitLab, HuggingFace, AWS STS and Azure Storage'
  ];
  for (const text of benign) {
    assert.equal(redactText(text), text, text);
  }
});

test('K1-B: buildSanitizedChildEnv strips host vars while keeping CLI essentials and overrides', () => {
  const baseEnv = {
    PATH: '/usr/local/bin:/usr/bin:/bin',
    HOME: '/Users/tester',
    USER: 'tester',
    SHELL: '/bin/zsh',
    LANG: 'en_US.UTF-8',
    LC_ALL: 'en_US.UTF-8',
    CODEX_HOME: '/Users/tester/.codex',
    HTTP_PROXY: 'http://proxy.example:8080',
    HTTPS_PROXY: 'http://proxy.example:8080',
    ALL_PROXY: 'http://proxy.example:8081',
    NO_PROXY: 'localhost',
    OPENAI_BASE_URL: 'https://api.example/v1',
    ANTHROPIC_BASE_URL: 'https://api.example/v2',
    VSCODE_PID: '12345',
    VSCODE_CWD: '/Users/tester/proj',
    ELECTRON_RUN_AS_NODE: '1',
    ELECTRON_NO_ATTACH_CONSOLE: '1',
    GIT_ASKPASS: 'helper-a',
    SSH_ASKPASS: 'helper-b',
    NODE_OPTIONS: '--dns-result-order=ipv4first',
    CLAUDECODE: '1'
  };

  const out = buildSanitizedChildEnv(
    { CUSTOM_FLAG: 'yes', HTTPS_PROXY: 'http://override.example:9999', NODE_OPTIONS: '--max-old-space-size=4096' },
    baseEnv
  );

  for (const blocked of [
    'VSCODE_PID',
    'VSCODE_CWD',
    'ELECTRON_RUN_AS_NODE',
    'ELECTRON_NO_ATTACH_CONSOLE',
    'GIT_ASKPASS',
    'SSH_ASKPASS',
    'CLAUDECODE'
  ]) {
    assert.equal(Object.hasOwn(out, blocked), false, `${blocked} should be stripped`);
  }

  for (const kept of [
    'PATH',
    'HOME',
    'USER',
    'SHELL',
    'LANG',
    'LC_ALL',
    'CODEX_HOME',
    'HTTP_PROXY',
    'ALL_PROXY',
    'NO_PROXY',
    'OPENAI_BASE_URL',
    'ANTHROPIC_BASE_URL'
  ]) {
    assert.equal(out[kept], baseEnv[kept], `${kept} should be kept`);
  }

  assert.equal(out.CUSTOM_FLAG, 'yes');
  assert.equal(out.HTTPS_PROXY, 'http://override.example:9999');
  assert.equal(out.NODE_OPTIONS, '--max-old-space-size=4096');

  const withoutOverride = buildSanitizedChildEnv({}, baseEnv);
  assert.equal(Object.hasOwn(withoutOverride, 'NODE_OPTIONS'), false);
});

test('token headers with different prefixes are covered as text and structured fields', () => {
  for (const name of ['X-Sidecar-Token','X-Auth-Token','X-Session-Token','X-Custom-Session-Token']) {
    for (const value of ['credential_123','"credential_123"',"'credential_123'"]) {
      assert.doesNotMatch(redactText(name+': '+value),/credential_123/);
    }
    assert.doesNotMatch(JSON.stringify(redactObject({[name]:'credential_123'})),/credential_123/);
  }
});

test('short and multi-part token headers are masked without consuming signed URL suffixes', () => {
  for (const [name,value] of [['X-Sidecar-Token','abc'],['X-Sidecar-Token','1234'],
    ['X-Auth-Token','Bearer abcdef123'],['X-Auth-Token','Basic dTpw']]) {
    assert.equal(redactText(name+': '+value),name+': <redacted>');
    for (const q of ["'",'"']) {
      const prefix = q+name+q+': '+q;
      assert.equal(redactText(prefix+value+q),prefix+'<redacted>'+q);
    }
  }
  assert.equal(redactText('X-Auth-Token: Bearer "abc"'),'X-Auth-Token: "<redacted>"');
  assert.equal(redactText('X-Sidecar-Token: a\'SECRET'),'X-Sidecar-Token: <redacted>');
  assert.equal(redactText(JSON.stringify({'X-Auth-Token':'aa"secret'})),'{"X-Auth-Token":"<redacted>"}');
  const doubleEscaped = JSON.stringify(JSON.stringify({'X-Sidecar-Token':'a"SECRET'}));
  assert.doesNotMatch(redactText(doubleEscaped),/SECRET/);
  assert.equal(redactText(doubleEscaped),JSON.stringify(JSON.stringify({'X-Sidecar-Token':'<redacted>'})));
  const tripleEscaped = JSON.stringify(doubleEscaped);
  assert.doesNotMatch(redactText(tripleEscaped),/SECRET/);
  const url = 'https://example.com/a?b=1&X-Amz-Security-Token=SECRET&keep=ok#part';
  assert.equal(redactText(url),url.replace('SECRET','<redacted>'));
});
