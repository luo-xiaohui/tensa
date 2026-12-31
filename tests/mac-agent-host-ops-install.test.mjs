import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, copyFileSync, existsSync as exists, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ensureBuilt, manage, stableNodePath } from '../scripts/universal.mjs';
import { getDataPaths } from '../src/shared/constants.mjs';
import { kernelProcessInfo } from '../src/shared/peer-auth.mjs';
import { publishEndpoint } from '../src/mac-agent-host/discovery.mjs';

const root=fileURLToPath(new URL('../',import.meta.url));
const text=p=>readFileSync(p,'utf8');
const save=(p,value)=>writeFileSync(p,JSON.stringify(value));
const mode=p=>statSync(p).mode&0o777;

function setup(t){
  const home=mkdtempSync(join(tmpdir(),"agy 'ops $-"));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const paths=getDataPaths(join(home,'custom data'));
  const pluginRoot=join(home,'plugin');
  const dist=join(pluginRoot,'dist');
  const build=join(dist,'build-manifest.json');
  const source=join(dist,'mac-agent-bridge.mjs');
  mkdirSync(join(pluginRoot, 'bin'), { recursive: true });
  writeFileSync(join(pluginRoot, 'bin/tensa.mjs'), 'export {};');
  mkdirSync(dist,{recursive:true});
  mkdirSync(join(pluginRoot,'sidecars/core'),{recursive:true});
  mkdirSync(join(pluginRoot,'assets'));
  writeFileSync(join(pluginRoot,'assets/Subagents.icns'),'test icon');
  for(const path of ['sidecars/core/main.mjs','dist/mcp-server.mjs','dist/db-worker.mjs','dist/peercred.node','dist/subagents-launcher','dist/gemini-native-driver'])
    writeFileSync(join(pluginRoot,path),'export {};');
  chmodSync(join(pluginRoot,'dist/subagents-launcher'),0o755);
  save(build,{bridgeProtocol:1,buildId:'new'});
  writeFileSync(source,'// version 1\n');
  const dir=join(paths.runtimeDir,'mac-agent-bridge');
  const bridge=join(dir,'bridge.mjs');
  const plist=join(home,'Library/LaunchAgents/io.tensa.daemon.plist');
  const manifest=join(paths.stateDir,'universal-install.json');
  const calls=[];
  let loaded=false;
  const opt={home,paths,pluginRoot,platform:'darwin',verifyHelper:()=>({ok:true}),probeAbi:()=>1,readyTimeout:250,drainTimeout:500,
    ctl(action){
      calls.push(action);
      if(action==='print'&&!loaded)throw Error('not loaded');
      if(action==='bootstrap')loaded=true;
      if(action==='bootout')loaded=false;
      return '';
    }};
  return {home,paths,dist,source,build,dir,bridge,plist,manifest,calls,opt,run:(...args)=>manage(args,opt)};
}

test('print is independent of launchctl, settings, manifest, and build. Quotes shell metacharacters and one read-only directory',async t=>{
  const {home,paths,bridge,dir,calls,run}=setup(t);
  const cfg=await run('--print-gemini-mcp');
  assert.equal(cfg.command,stableNodePath());
  assert.equal(cfg.serverId,'tensa-host');
  assert.equal(cfg.name,cfg.serverId);
  assert.deepEqual(cfg.args,[bridge]);
  assert.equal(cfg.form['Allow Network'],'ON');
  assert.deepEqual(cfg.form['Read-only Paths'],[dir]);
  assert.deepEqual(cfg.form['Write Paths'],[]);
  assert.equal(cfg.env.TENSA_BRIDGE_DIR,dir);
  assert.deepEqual(execFileSync('/bin/sh',['-c','set -- '+cfg.commandLine+'; printf "%s\\n" "$@"'],{encoding:'utf8'})
    .trim().split('\n'),['TENSA_BRIDGE_DIR='+dir,stableNodePath(),bridge]);
  assert.equal(exists(paths.root),false);
  mkdirSync(join(home,'.mac-agent-mcp'));
  const legacy=await run('--print-gemini-mcp');
  assert.equal(legacy.serverId,'mac-agent-host-next');
  assert.match(legacy.migration,/@mac-agent-host-next/);
  assert.deepEqual(calls,[]);
  const cli=JSON.parse(execFileSync(process.execPath,[join(root,'scripts/universal.mjs'),'--print-gemini-mcp'],
    {env:{...process.env,HOME:home,AGY_SUBAGENTS_DATA_DIR:paths.root},encoding:'utf8'}));
  assert.deepEqual(cli,legacy);
  assert.equal(exists(paths.root),false);
});

test('ensureBuilt rejects incomplete bridge builds, invalid protocol and unloadable native ABI',t=>{
  const {opt,build,source,dist}=setup(t);
  const linuxOpt={...opt,platform:'linux',probeAbi:undefined};
  assert.equal(ensureBuilt(linuxOpt),true);
  rmSync(source);
  assert.throws(()=>ensureBuilt(linuxOpt),/mac-agent-bridge\.mjs/);
  writeFileSync(source,'export {};');
  rmSync(build);
  assert.throws(()=>ensureBuilt(linuxOpt),/build-manifest/);
  for(const bridgeProtocol of [null,0,'1',1.25]){
    save(build,{bridgeProtocol,buildId:'new'});
    assert.throws(()=>ensureBuilt(linuxOpt),/bridgeProtocol/);
  }
  save(build,{bridgeProtocol:2,buildId:'new',hostsysAbi:1});
  const addon=join(dist,'peercred.node');
  rmSync(addon,{force:true});
  const mac={...opt,platform:'darwin',probeAbi:undefined,verifyHelper:()=>({ok:true})};
  assert.throws(()=>ensureBuilt(mac),/peercred\.node/);
  writeFileSync(addon,'invalid binary');
  assert.throws(()=>ensureBuilt(mac),/hostsysAbi/);
  if(process.platform==='darwin'){
    copyFileSync(join(root,'dist/peercred.node'),addon);
    assert.equal(ensureBuilt(mac),true);
  }
});

test('Gemini installs atomically with a private directory, separate from managed clients',async t=>{
  const {home,paths,dir,bridge,source,plist,manifest,run,opt}=setup(t);
  // An installed Codex CLI creates .codex/tmp even for "login status".
  // This fixture measures only files created by the Gemini installer.
  opt.detectBin=()=>'';
  const preview=await run('--dry-run','--gemini-host');
  assert.deepEqual(preview.clients,[]);
  assert.ok(preview.changes.includes(bridge));
  assert.equal(exists(paths.root),false);
  const installed=await run('--install','--gemini-host');
  assert.deepEqual(installed.clients,[]);
  assert.deepEqual(JSON.parse(text(manifest)).clients,[]);
  assert.deepEqual(installed.geminiMcp,await run('--print-gemini-mcp'));
  assert.equal(exists(join(home,'.claude.json')),false);
  assert.equal(exists(join(home,'.codex')),false);
  assert.equal(exists(join(home,'Applications')),false);
  assert.equal(mode(dir),0o700);
  assert.equal(mode(bridge),0o755);
  assert.equal(text(bridge),text(source));
  assert.match(text(plist),/<key>RunAtLoad<\/key><true\/><key>KeepAlive<\/key><true\/>/);
  assert.deepEqual((await run('--install','--gemini-host')).changes,[]);
  await run('--uninstall');
  assert.equal(exists(bridge),false);
});

test('ordinary and external installs stay on demand. Builtin settings opt into residency without client flags',async t=>{
  for(const hostMode of ['auto','external','builtin']){
    const {paths,run,plist,bridge}=setup(t);
    mkdirSync(paths.stateDir,{recursive:true});
    save(paths.settingsJson,{platforms:{'gemini-desktop':{hostMode}}});
    const before=text(paths.settingsJson);
    const {clients}=await run('--install','--claude-desktop');
    assert.deepEqual(clients,['claude-desktop']);
    const flag=hostMode==='builtin';
    for(const name of ['RunAtLoad','KeepAlive'])assert.ok(text(plist).includes('<key>'+name+'</key><'+flag+'/>'));
    assert.equal(text(paths.settingsJson),before);
    assert.equal(exists(bridge),flag);
  }
});

test('opt-in upgrade keeps existing clients and adopts a matching bridge published by the daemon',async t=>{
  const {run,dir,bridge,source,manifest,plist}=setup(t);
  await run('--install','--claude-desktop');
  mkdirSync(dir,{recursive:true});
  copyFileSync(source,bridge);
  chmodSync(bridge,0o700);
  const report=await run('--upgrade','--gemini-host');
  assert.deepEqual(report.clients,['claude-desktop']);
  assert.deepEqual(JSON.parse(text(manifest)).clients,report.clients);
  assert.equal(mode(bridge),0o755);
  assert.match(text(plist),/<key>KeepAlive<\/key><true\/>/);
});

test('an upgrade keeps a service that was set up to stay on, unless the settings say otherwise',async t=>{
  for(const [first,hostMode,flag] of [['--gemini-host','auto',true],['--gemini-host','external',false],[null,'auto',false]]){
    const {paths,run,plist,opt}=setup(t),ctl=opt.ctl;
    await run('--install',...(first?[first]:['--claude-desktop']));
    mkdirSync(paths.stateDir,{recursive:true});
    save(paths.settingsJson,{platforms:{'gemini-desktop':{hostMode}}});
    // No real service answers here, so the upgrade is undone. What it handed to launchd is what counts.
    let handed='';
    opt.ctl=(action,...rest)=>{if(action==='bootstrap')handed||=text(plist);return ctl(action,...rest);};
    await run('--upgrade').catch(error=>assert.match(error.message,/New owner not ready/));
    handed||=text(plist);
    for(const name of ['RunAtLoad','KeepAlive'])assert.ok(handed.includes('<key>'+name+'</key><'+flag+'/>'),`${first} ${hostMode} ${name}`);
  }
});

test('bridge directory symlinks are rejected before any installation writes',async t=>{
  const {paths,home,dir,manifest,run}=setup(t);
  mkdirSync(paths.runtimeDir,{recursive:true});
  symlinkSync(home,dir);
  await assert.rejects(run('--install','--gemini-host'),/Unsafe bridge directory/);
  assert.equal(exists(manifest),false);
  assert.equal(exists(join(home,'bridge.mjs')),false);
});

test('doctor is passive by default and reports coexistence, invalid endpoints and offline without activation',async t=>{
  const {paths,home,dir,bridge,run,calls}=setup(t);
  mkdirSync(join(home,'.mac-agent-mcp'));
  let host=(await run('--doctor')).macAgentHost;
  assert.equal(host.legacyDetected,true);
  assert.equal(host.deployed,false);
  assert.equal(host.bridgePath,bridge);
  assert.equal(host.build.bridge,true);
  assert.equal(host.build.bridgeProtocol,1);
  assert.equal(host.probe.status,'passive');
  assert.equal((await run('--doctor','--gemini-host')).macAgentHost.probe.status,'offline');
  assert.equal(exists(paths.root),false);
  assert.deepEqual(calls,['print','print']);
  await run('--install','--gemini-host');
  writeFileSync(join(dir,'endpoint.json'),'{}',{mode:0o600});
  calls.length=0;
  host=(await run('--doctor','--gemini-host')).macAgentHost;
  assert.deepEqual(host.launchAgent,{runAtLoad:true,keepAlive:true});
  assert.equal(host.endpoint,'invalid');
  assert.equal(host.probe.status,'offline');
  assert.deepEqual(calls,['print']);
});

// Exercise the built bridge and host HTTP parsers without opening a TCP listener
// or contacting a real Gemini installation. Only the loopback socket is replaced.
test('explicit doctor initializes, checks every tool, calls only host_info, and waits for DELETE',async t=>{
  const {source,dir,home,run,calls}=setup(t);
  const token='x'.repeat(43);
  const ep=publishEndpoint(dir,{port:32123,token,ownerEpoch:7,instanceId:'test',buildId:'new'});
  const trace=join(home,'trace');
  const spec=path=>JSON.stringify(pathToFileURL(join(root,path)).href);
  const entry=`
    import { syncBuiltinESMExports } from 'node:module';
    import net from 'node:net';
    import { duplexPair } from 'node:stream';
    import { appendFileSync } from 'node:fs';
    import { createHttpTransport } from ${spec('src/mac-agent-host/http-transport.mjs')};
    import { TOOLS } from ${spec('src/mac-agent-host/schemas.mjs')};
    import { runBridge } from ${spec('dist/mac-agent-bridge.mjs')};
    const endpoint=${JSON.stringify(ep)};
    const log=s=>appendFileSync(${JSON.stringify(trace)},s+'\\n');
    const host=createHttpTransport({...endpoint,dispatch(method,params,{session}){
      if(!session.initialized)throw Error('missing initialized notification');
      log(method+' '+(params.name||''));
      if(method==='tools/list')return {tools:TOOLS};
      if(method==='tools/call'&&params.name==='host_info')return {
        content:[{type:'text',text:JSON.stringify({hostsys_abi:1})}],isError:false};
    }});
    host.server.address=()=>({port:endpoint.port});
    host.server.on('request',req=>{if(req.method==='DELETE')log('DELETE');});
    net.createConnection=()=>{
      const [client,peer]=duplexPair();
      for(const stream of [client,peer]){
        for(const k of ['setTimeout','setNoDelay','setKeepAlive','ref','unref'])stream[k]=()=>stream;
        stream.destroySoon=()=>stream.end();
      }
      client.on('close',()=>peer.destroy());
      peer.on('close',()=>client.destroy());
      host.server.emit('connection',peer);
      queueMicrotask(()=>client.emit('connect'));
      return client;
    };
    syncBuiltinESMExports();
    await runBridge({bridgeDir:process.env.AGY_MAC_AGENT_BRIDGE_DIR});
    log('sessions='+host.sessions.size);
  `;
  writeFileSync(source,entry);
  assert.equal((await run('--doctor')).macAgentHost.endpoint,'present');
  assert.equal(exists(trace),false);
  const report=await run('--doctor','--gemini-host');
  assert.deepEqual(report.macAgentHost.probe,{status:'ok',toolCount:18,hostInfo:true});
  assert.equal(JSON.stringify(report).includes(token),false);
  assert.deepEqual(text(trace).trim().split('\n'),['tools/list ','tools/call host_info','DELETE','sessions=0']);
  rmSync(trace);
  writeFileSync(source,entry.replace('tools:TOOLS','tools:TOOLS.slice(1)'));
  assert.equal((await run('--doctor','--gemini-host')).macAgentHost.probe.status,'failed');
  assert.doesNotMatch(text(trace),/tools\/call/);
  assert.match(text(trace),/DELETE\nsessions=0/);
  assert.deepEqual(calls,['print','print','print']);
});

async function resident(t,{busy=false,badBuild=false}={}){
  const f=setup(t);
  const {paths,bridge,source,run,opt}=f;
  await run('--install','--gemini-host');
  const epoch=join(paths.runtimeDir,'owner.epoch');
  const events=[],healthChecks=[];
  const replacement=spawn(process.execPath,['-e','setTimeout(()=>{},10000)']);
  t.after(()=>replacement.kill());
  // Independent lock holder models standalone SIGINFO: while busy there is no
  // acknowledgement. Otherwise unlink discovery before releasing the lock.
  const child=spawn(process.execPath,['--input-type=module','-e',`
    import { DatabaseSync } from 'node:sqlite';
    import { unlinkSync } from 'node:fs';
    const db=new DatabaseSync(process.argv[1]);
    db.exec('BEGIN EXCLUSIVE');
    process.on('SIGINFO',()=>{
      if(${busy})return;
      unlinkSync(process.argv[2]);
      db.close();
      process.exit(0);
    });
    console.log('ready');
    setTimeout(()=>process.exit(1),10000);
  `,paths.ownerLockDb,paths.daemonJson]);
  t.after(()=>{if(child.exitCode===null)child.kill();});
  await once(child.stdout,'data');
  let pid=child.pid;
  const publish=ownerEpoch=>{
    writeFileSync(epoch,String(ownerEpoch));
    save(paths.daemonJson,{pid,ownerEpoch,standalone:true,startUs:kernelProcessInfo(pid).startUs,webPort:12345});
  };
  publish(1);
  const before=text(bridge);
  writeFileSync(source,'// version 2\n');
  const originalPlist=text(f.plist);
  if(badBuild)save(paths.settingsJson,{global:{serviceProxyEnv:{HTTP_PROXY:'http://127.0.0.1:11111'}}});
  let attempt=0;
  opt.ctl=action=>{
    if(action==='print')return ' pid = '+pid+'\n';
    events.push(action);
    if(action==='bootout'&&!attempt){
      assert.equal(exists(paths.daemonJson),false);
      assert.equal(text(bridge),before);
      const contender=new DatabaseSync(paths.ownerLockDb);
      try{assert.throws(()=>contender.exec('BEGIN EXCLUSIVE'),/locked/);}finally{contender.close();}
    }else if(action==='bootstrap'){
      attempt++;
      assert.equal(text(bridge),attempt===1?text(source):before);
      if(badBuild&&attempt===1)assert.notEqual(text(f.plist),originalPlist);
      else assert.equal(text(f.plist),originalPlist);
      if(attempt===1)chmodSync(bridge,0o700);
      pid=attempt===1?replacement.pid:process.pid;
      publish(attempt+1);
    }
  };
  t.mock.method(globalThis,'fetch',async url=>{
    assert.equal(url,'http://127.0.0.1:12345/health');
    healthChecks.push(attempt);
    return Response.json({status:'ok',isOwner:true,pid,ownerEpoch:attempt+1,buildId:badBuild?'old':'new'});
  });
  return {...f,before,events,healthChecks,upgrade:()=>run('--upgrade','--gemini-host')};
}

const macTest=process.platform==='darwin'?test:test.skip;
macTest('hot upgrade fences KeepAlive until bootout and checks a new owner and build, even with unchanged plist',async t=>{
  const {events,upgrade,bridge,source}=await resident(t);
  const inode=statSync(bridge).ino;
  const result=await upgrade();
  assert.deepEqual(events,['bootout','bootstrap']);
  assert.deepEqual(result.runtime,{ownerEpoch:2,buildId:'new'});
  assert.notEqual(statSync(bridge).ino,inode);
  assert.equal(mode(bridge),0o755);
  assert.equal(text(bridge),text(source));
});

macTest('busy resident times out before bootout or any live change',async t=>{
  const {events,upgrade,bridge,before,manifest,opt}=await resident(t,{busy:true});
  opt.drainTimeout=50;
  const old=text(manifest);
  await assert.rejects(upgrade(),/busy.*timed out/);
  assert.deepEqual(events,[]);
  assert.equal(text(bridge),before);
  assert.equal(text(manifest),old);
});

macTest('failed owner readiness restores old bridge, manifest, plist and service registration',async t=>{
  const {events,upgrade,bridge,before,manifest,plist,healthChecks}=await resident(t,{badBuild:true});
  const old=text(manifest),original=text(plist);
  await assert.rejects(upgrade(),error=>/not ready/.test(error.message)&&!error.message.includes('Rollback'));
  assert.equal(healthChecks.at(-1),2);
  assert.deepEqual(events,['bootout','bootstrap','bootout','bootstrap']);
  assert.equal(text(bridge),before);
  assert.equal(mode(bridge),0o755);
  assert.equal(text(manifest),old);
  assert.equal(text(plist),original);
});

macTest('hot upgrade tolerates slow launchctl bootout teardown across >5 bootstrap retries',async t=>{
  const {events,upgrade,opt}=await resident(t);
  opt.bootstrapRetryDelayMs=10;
  let bootstrapFails=8;
  const baseCtl=opt.ctl;
  opt.ctl=(action,...args)=>{
    if(action==='bootstrap'&&bootstrapFails>0){
      bootstrapFails--;
      throw Error('Bootstrap failed: 5: Input/output error');
    }
    return baseCtl(action,...args);
  };
  const result=await upgrade();
  assert.equal(bootstrapFails,0);
  assert.deepEqual(result.runtime,{ownerEpoch:2,buildId:'new'});
  assert.deepEqual(events,['bootout','bootstrap']);
});

test('published host guide and skill are portable',()=>{
  for(const path of ['skills/tensa/SKILL.md']){
    const doc=text(join(root,path));
    assert.doesNotMatch(doc,/\/Users\/[^/]+\/|Custom Gemini\.app|198\.18\.0\.1|~\/\.config\/ai-tz/);
    assert.match(doc,/mac-agent-host-next/);
  }
});
