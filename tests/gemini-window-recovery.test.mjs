import test from 'node:test';
import assert from 'node:assert/strict';
import { createNativeDriver, selectNativeMainWindow } from '../src/backends/gemini-desktop/native-driver.mjs';
import { DesktopRuntime } from '../src/backends/gemini-desktop/desktop-runtime.mjs';

const main = {pid:42,windowId:10,title:'Gemini — Task',width:900,height:720,hasComposer:true};
for (const title of ['Settings','Preferences','Usage limits','设置','偏好设置','使用限制']) {
  test('rejects non-main Gemini window ' + title, () => {
    for (const name of [title, 'Gemini — '+title]) assert.equal(selectNativeMainWindow([{...main,title:name}]).win,null);
  });
}
test('auth and connector windows are refused, an interactive main window wins', () => {
  const auth={...main,windowId:11,hasComposer:false,authSeen:true};
  const connector={...auth,windowId:12,authSeen:false,connectorPageSeen:true};
  assert.equal(selectNativeMainWindow([connector]).connectorPageSeen,true);
  assert.equal(selectNativeMainWindow([connector,auth]).authSeen,true);
  assert.equal(selectNativeMainWindow([auth,connector,main]).win.windowId,main.windowId);
});
for (const [label, candidate, code] of [
  ['thumbnail',{width:93,height:120,title:''},'window-thumbnail'],
  ['minimized',{minimized:true},'window-thumbnail'],
  ['connector',{hasComposer:false,connectorPageSeen:true},'gemini-not-on-chat-page'],
  ['auth',{hasComposer:false,authSeen:true},'gemini-auth-required']
]) test('refuse '+label+' before writing or launching', async () => {
  const rt = new DesktopRuntime({checkPreflight:async()=>({ok:true,checkedAt:Date.now()})});
  const calls=[];
  const driver=createNativeDriver(rt,{launchApp:assert.fail,runHelper:async cmd=>{
    calls.push(cmd);
    return {ok:true,candidates:[{...main,...candidate}]};
  }});
  await assert.rejects(driver.dispatchNewTask({text:'blocked'}),{code});
  assert.deepEqual(calls,['discover']);
});
