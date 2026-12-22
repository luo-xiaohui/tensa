// macOS 原生目录选择回归测试（src/native/launcher.m 的 --pick-directory 模式）。
// 做法：在临时目录生成 ObjC 测试替身，#include 原样的 launcher.m（同一段 pickDirectory 业务逻辑），
// 仅在该测试进程内用 class_replaceMethod 替换 -[NSSavePanel runModal]/-URL 和
// -[NSApplication activateIgnoringOtherApps:]/setActivationPolicy:。
// 面板由真实 AppKit 的 +[NSOpenPanel openPanel] 创建；不显示模态窗口、不激活应用、
// 不使用辅助功能/系统事件/键鼠模拟。替身未生效时进程在调用业务逻辑前自行退出（退出码 3）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync, execFile} from 'node:child_process';
import {mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = join(ROOT, 'src/native/launcher.m');
const skip = process.platform !== 'darwin' || !existsSync('/usr/bin/cc') ? '仅 macOS 且需 /usr/bin/cc' : false;

const HARNESS = `
#define main subagents_launcher_main
#include ${JSON.stringify(SRC)}
#undef main
#import <objc/runtime.h>

static NSMutableDictionary *probe;
static NSURL *stubURL;
static void flush(void) {
    NSData *d = [NSJSONSerialization dataWithJSONObject:probe options:0 error:nil];
    [d writeToFile:NSProcessInfo.processInfo.environment[@"PICK_PROBE"] atomically:YES];
}
static NSModalResponse fakeRunModal(NSSavePanel *self, SEL _cmd) {
    NSOpenPanel *p = (NSOpenPanel *)self;
    NSUInteger visible = 0;
    for (NSWindow *w in NSApp.windows) if (w.isVisible) visible++;
    [probe addEntriesFromDictionary:@{
        @"runModalCalls": @([probe[@"runModalCalls"] intValue] + 1),
        @"panelClass": NSStringFromClass(p.class),
        @"isOpenPanel": @([p isKindOfClass:NSOpenPanel.class]),
        @"title": p.title ?: NSNull.null, @"message": p.message ?: NSNull.null,
        @"prompt": p.prompt ?: NSNull.null,
        @"canChooseDirectories": @(p.canChooseDirectories), @"canChooseFiles": @(p.canChooseFiles),
        @"allowsMultipleSelection": @(p.allowsMultipleSelection),
        @"canCreateDirectories": @(p.canCreateDirectories),
        @"panelVisible": @(p.isVisible), @"visibleWindows": @(visible)}];
    flush();
    return [NSProcessInfo.processInfo.environment[@"PICK_RESPONSE"] isEqualToString:@"ok"]
        ? NSModalResponseOK : NSModalResponseCancel;
}
static NSURL *fakeURL(id self, SEL _cmd) { return stubURL; }
static void fakeActivate(id self, SEL _cmd, BOOL flag) { probe[@"activateCalled"] = @YES; }
static BOOL fakePolicy(id self, SEL _cmd, NSApplicationActivationPolicy pol) {
    probe[@"activationPolicy"] = @(pol); return YES;
}

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        probe = [NSMutableDictionary dictionaryWithDictionary:@{@"runModalCalls": @0}];
        NSString *u = NSProcessInfo.processInfo.environment[@"PICK_URL"];
        stubURL = u.length ? [NSURL URLWithString:u] : nil;
        class_replaceMethod(NSSavePanel.class, @selector(runModal), (IMP)fakeRunModal, "q@:");
        class_replaceMethod(NSOpenPanel.class, @selector(runModal), (IMP)fakeRunModal, "q@:");
        class_replaceMethod(NSSavePanel.class, @selector(URL), (IMP)fakeURL, "@@:");
        class_replaceMethod(NSOpenPanel.class, @selector(URL), (IMP)fakeURL, "@@:");
        class_replaceMethod(NSApplication.class, @selector(activateIgnoringOtherApps:), (IMP)fakeActivate, "v@:c");
        class_replaceMethod(NSApplication.class, @selector(setActivationPolicy:), (IMP)fakePolicy, "c@:q");
        // 安全闸：真实工厂返回的面板实例若绕过替身（如远程面板子类覆写），绝不进入真实模态。
        NSOpenPanel *check = [NSOpenPanel openPanel];
        if ([check methodForSelector:@selector(runModal)] != (IMP)fakeRunModal ||
            [check methodForSelector:@selector(URL)] != (IMP)fakeURL) {
            fprintf(stderr, "stub not installed on %s\\n", class_getName(check.class));
            return 3;
        }
        check = nil;
        int rc = subagents_launcher_main(argc, argv);
        flush();
        return rc;
    }
}
`;

let work, bin;
test.before(() => {
  if (skip) return;
  work = mkdtempSync(join(tmpdir(), 'pick-dir-test-'));
  writeFileSync(join(work, 'harness.m'), HARNESS);
  bin = join(work, 'harness');
  // 与 scripts/build.mjs 相同的编译参数，额外开启告警检查。
  execFileSync('/usr/bin/cc', ['-fobjc-arc', '-O2', '-Wall', join(work, 'harness.m'),
    '-framework', 'Cocoa', '-framework', 'UserNotifications', '-o', bin], {stdio: 'pipe'});
});
test.after(() => { if (work) rmSync(work, {recursive: true, force: true}); });

function pick({response, url}) {
  const probeFile = join(work, `probe-${response}-${Math.random().toString(36).slice(2)}.json`);
  return new Promise((res, rej) => {
    execFile(bin, ['--pick-directory'], {
      timeout: 20000, encoding: 'buffer',
      env: {...process.env, PICK_PROBE: probeFile, PICK_RESPONSE: response, PICK_URL: url ?? ''}
    }, (err, stdout, stderr) => {
      if (err) return rej(Object.assign(err, {stderr: stderr.toString()}));
      res({stdout, probe: JSON.parse(readFileSync(probeFile, 'utf8'))});
    });
  });
}

const EXPECTED_PANEL = {
  isOpenPanel: true, title: 'Tensa', message: '选择 Tensa 使用的文件夹', prompt: '选择文件夹',
  canChooseDirectories: true, canChooseFiles: false, allowsMultipleSelection: false,
  canCreateDirectories: true, panelVisible: false, visibleWindows: 0, runModalCalls: 1
};
function assertPanel(probe) {
  for (const [k, v] of Object.entries(EXPECTED_PANEL)) assert.equal(probe[k], v, `panel.${k}`);
  assert.equal(probe.activationPolicy, 1, '应为 NSApplicationActivationPolicyAccessory');
  assert.equal(probe.activateCalled, true);
}

test('NSOpenPanel 关键属性，选择含中文与空格的目录后 stdout 为原样 UTF-8 路径', {skip}, async () => {
  const dir = join(work, '工作 目录', '子智能体 项目 二');
  mkdirSync(dir, {recursive: true});
  const {stdout, probe} = await pick({response: 'ok', url: new URL('file://' + dir + '/').href});
  assertPanel(probe);
  assert.deepEqual(stdout, Buffer.from(dir, 'utf8'));
  assert.equal(stdout.toString('utf8'), dir);          // 无换行、无百分号编码、无尾斜杠
  assert.ok(!stdout.includes('%'));
});

test('取消时 stdout 为空且退出码 0（即便面板残留 URL）', {skip}, async () => {
  const {stdout, probe} = await pick({response: 'cancel', url: 'file:///tmp/'});
  assertPanel(probe);
  assert.equal(stdout.length, 0);
});

test('非 file URL 不输出', {skip}, async () => {
  const {stdout, probe} = await pick({response: 'ok', url: 'https://example.invalid/x'});
  assertPanel(probe);
  assert.equal(stdout.length, 0);
});
