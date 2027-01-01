import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';
import { formatUpdateCheckResult } from '../src/cli/format.mjs';
import { redactText } from '../src/shared/redact.mjs';
import { renderReleaseInfo } from '../src/ui/shared/release-info.mjs';

// These texts are checked in Chinese, whatever language the Mac is set to.
process.env.TENSA_LANG = 'zh-CN';

test('SOCKS URLs redact passwords, including embedded @', () => {
  for (const scheme of ['socks5', 'socks5h']) {
    assert.equal(redactText(scheme + '://user:pa@ss@localhost:1080'), scheme + '://user:<redacted>@localhost:1080');
  }
});

test('manual update error renders plain text and a title, with fallback for missing summary', () => {
  function render(network) {
    let note;
    const h = (tag, props, ...children) => {
      if (props?.['data-testid'] === 'agysub-release-check-note') note = { props, children };
      return { tag, props, children };
    };
    renderReleaseInfo(h, null, [], { updateInfo: { manualChecked: true, offline: true, network } });
    return note;
  }
  const summary = '代理连接失败 <b>407</b>';
  const hint = '检查代理设置 " onclick="alert(1)';
  const note = render({ summary, hint });
  assert.deepEqual(note.children, [summary]);
  assert.equal(note.props.title, hint);
  assert.equal(note.props.dangerouslySetInnerHTML, undefined);
  assert.deepEqual(render({ summary: '  ' }).children, ['暂无法连接更新源']);
});

test('update-check distinguishes restricted releases and network causes', () => {
  const network = { summary: '代理连接失败', causeCode: 'ECONNREFUSED', hint: '检查代理端口' };
  const text = formatUpdateCheckResult({ ok: false, offline: true, network });
  for (const value of Object.values(network)) assert.ok(text.includes(value));
  assert.match(formatUpdateCheckResult({ ok: false, rateLimited: true }), /GitHub 发布资源访问受限，请稍后重试。/);
});

test('doctor bundle strips proxy secrets from both report and logs without breaking unrelated secret field redaction', async t => {
  const { createDoctorBundle } = await import('../src/cli/doctor-bundle.mjs');
  const home = mkdtempSync(join(tmpdir(), 'tensa-proxy-bundle-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const user = 'bundleUser';
  const password = 'private@value';
  const encoded = encodeURIComponent(password);
  const basic = Buffer.from(user + ':' + password).toString('base64');
  const url = 'http://' + user + ':' + encoded + '@127.0.0.1:8080';
  const secrets = [url, password, encoded, basic];
  const message = secrets.join(' | ');
  const urlWithBang = 'http://alice:hello123!a@proxy.com';
  writeFileSync(join(home, 'daemon.log'), [
    'log marker ' + message,
    'url2 ' + urlWithBang,
    'password=UNRELATED_SECRET_A token=UNRELATED_SECRET_B api_key=UNRELATED_SECRET_C'
  ].join('\n'));
  writeFileSync(join(home, 'settings.json'), JSON.stringify({
    global: { serviceProxyEnv: { NO_PROXY: 'pass,token,api', HTTPS_PROXY: urlWithBang } }
  }));
  const outputPath = join(home, 'doctor.tar.gz');
  createDoctorBundle({
    outputPath, home, pluginRoot: home,
    dataPaths: { runtimeDir: home, settingsJson: join(home, 'settings.json') },
    stderr: null,
    env: { HTTPS_PROXY: url, HTTP_PROXY: 'http://token:pass@127.0.0.1:8081' },
    platform: 'linux',
    doctorReport: { detail: 'report marker ' + message + ' ' + urlWithBang + ' password=UNRELATED_SECRET_D' }
  });
  const contents = gunzipSync(readFileSync(outputPath)).toString();
  assert.match(contents, /report marker/);
  assert.match(contents, /log marker/);
  for (const secret of [...secrets, 'hello123!a', 'hello123!', 'UNRELATED_SECRET_A', 'UNRELATED_SECRET_B', 'UNRELATED_SECRET_C', 'UNRELATED_SECRET_D']) {
    assert.ok(!contents.includes(secret), `must redact ${secret}`);
  }
});
