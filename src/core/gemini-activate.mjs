import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

// NSRunningApplication operates on an existing process handle. Even if it exits
// during activation, macOS never receives a request to launch an application.
export async function activateRunningGemini(execute = promisify(execFile)) {
  const script = `ObjC.import('AppKit');
    const apps = $.NSRunningApplication.runningApplicationsWithBundleIdentifier('com.google.GeminiMacOS');
    Number(apps.count) === 0 ? 'missing' : (apps.objectAtIndex(0).activateWithOptions(3) ? 'activated' : 'failed');`;
  const { stdout } = await execute('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script], { timeout: 5000 });
  if (stdout.trim() === 'missing') return { ok: false, code: 'gemini-not-running', message: 'Gemini 未运行，请先手动打开。' };
  if (stdout.trim() !== 'activated') return { ok: false, code: 'activation-failed', message: '未能激活 Gemini 窗口。' };
  return { ok: true, mode: 'gemini-desktop' };
}
