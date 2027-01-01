import { managedNodePath, readRuntimeRecord, serviceNodePath } from '../shared/managed-runtime.mjs';
import { createServiceControl } from '../shared/service-control.mjs';
import { detectToolBin } from '../shared/executable.mjs';
import { CliError } from './errors.mjs';
import { createCliTranslator } from '../i18n/cli.mjs';
import { validateIntegrations, inspectPluginOwnership, changePluginLink, hookCommand, hookStatus, mergeClaudeHooks, codexHookStatus, mergeCodexHook, suspendedCodexFile, suspendedCodexHook } from './integrations.mjs';
import { openSync, closeSync, fchmodSync, fstatSync, fsyncSync, accessSync, chmodSync, constants as fsConstants, existsSync, lstatSync, readdirSync, readlinkSync, realpathSync, rmdirSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createDirectFetch } from '../shared/network-transport.mjs';
import { checkLogins } from './login-check.mjs';
import { recentOutcomes } from './failure-stats.mjs';
import { GEMINI_VERSION_FILE, parseVersionCheck, versionCheckText } from '../shared/gemini-version.mjs';
import { execFileSync, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { homedir, userInfo } from 'node:os';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { inspectCliPath, ownsCliLink, pendingDryRun, resolveInstallLayout } from './install-layout.mjs';
import { atomicJson, acquireUpgradeLock, replaceLink, syncDirectory, writeTransaction } from './transaction.mjs';
import { parse } from 'smol-toml';
import {
  LEGACY_PLUGIN_ID,
  PLUGIN_ID,
  PLUGIN_VERSION,
  getDataPaths,
  getDefaultPluginDataDir,
  getLegacyPluginDataDir,
  getPluginRoot, getTensaHomeDir
} from '../shared/constants.mjs';
import { acquireIdleOwnerLock, finalizeLegacyMigration, planLegacyMigration, migrateLegacyToTensa } from '../core/migration.mjs';
import { kernelProcessInfo } from '../shared/peer-auth.mjs';
import { buildTrustedDesktopLaunchEnv } from '../shared/env.mjs';
import { resolveGeminiLaunchGuards } from '../shared/profiles.mjs';
import { verifyNativeHelper } from '../backends/gemini-desktop/native-helper.mjs';
import { ALL_HOST_TOOL_NAMES, DEFAULT_HOST_CONNECTOR_ID } from '../shared/host-contract.mjs';
import { readEndpoint } from '../mac-agent-host/discovery.mjs';
import { MARCH } from '../mac-agent-host/protocol.mjs';
import {
  SELECTION_REQUIRED_EXIT_CODE,
  UNSUPPORTED_PLATFORM_EXIT_CODE,
  UNSUPPORTED_PLATFORM_MESSAGE,
  assertSupportedAction,
  detectClientCandidates,
  isExecutableFile,
  isReadableFile as policyIsReadableFile,
  probeHostsysAbi,
  resolveBuildRequirements,
  resolveLaunchDomain,
  resolvePlatformCapabilities,
  verifyLayer1CoreJs,
  verifyLayer2MacNative,
  verifyLayer3GeminiDriver
} from '../../scripts/install-policy.mjs';

export { resolveLaunchDomain };

/**
 * `process.execPath` of a Homebrew Node is the versioned Cellar path, which `brew upgrade`/`brew cleanup`
 * deletes. Prefer the stable Homebrew symlink when it currently resolves to the very same binary, so the
 * LaunchAgent and the Claude/Codex MCP entries keep working across upgrades. nvm and other paths are kept.
 */
export const STABLE_NODE_LINKS=Object.freeze(['/opt/homebrew/bin/node','/usr/local/bin/node']);
export function stableNodePath(execPath=process.execPath,{candidates=STABLE_NODE_LINKS,realpath=realpathSync}={}) {
  let real;
  try{real=realpath(execPath);}catch{return execPath;}
  for(const link of candidates){
    if(link===execPath)return link;
    try{if(realpath(link)===real)return link;}catch{}
  }
  return execPath;
}
export function isExecutable(path) {
  try{
    if(typeof path!=='string'||!path.startsWith('/')||!statSync(path).isFile())return false;
    accessSync(path,fsConstants.X_OK);return true;
  }catch{return false;}
}
export function isReadableFile(path) {
  try{
    if(typeof path!=='string'||!path.startsWith('/')||!statSync(path).isFile())return false;
    accessSync(path,fsConstants.R_OK);return true;
  }catch{return false;}
}
const key=PLUGIN_ID, legacyKey=LEGACY_PLUGIN_ID, DEFAULT_LABEL='io.tensa.daemon', LEGACY_LABEL='local.agy-subagents';
const defaultNode=stableNodePath(), root=getPluginRoot();
const hash=text=>createHash('sha256').update(text).digest('hex');
const json=x=>JSON.stringify(x,null,2)+'\n';
function read(path, binary=false) {
  const s=lstatSync(path,{throwIfNoEntry:false});
  if(!s)return null;
  if(!s.isFile() || (typeof process.getuid==='function' && s.uid!==process.getuid()))throw Error('Unsafe file '+path);
  return readFileSync(path, binary || path.endsWith('.icns') || path.endsWith('/MacOS/Tensa') || path.endsWith('/MacOS/Subagents') ? null : 'utf8');
}
function write(path,text,mode=0o600,check) {
  if(text===null){if(existsSync(path))unlinkSync(path);return;}
  mkdirSync(dirname(path),{recursive:true,mode:0o700});
  const temp=path+'.'+randomUUID();
  try {
    writeFileSync(temp,text,{flag:'wx',mode});
    chmodSync(temp,mode);
    check?.(temp);
    renameSync(temp,path);
  } catch(error) {
    try{unlinkSync(temp);}catch{}
    throw error;
  }
}
function launch(...args){return execFileSync('/bin/launchctl',args,{stdio:'pipe',timeout:12000});}
const PROXY_ENV_KEYS=['HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','NO_PROXY','http_proxy','https_proxy','all_proxy','no_proxy'];
function isSafeProxyEnv(k,v){
  return typeof v==='string'&&Boolean(v)&&!v.includes('@')&&(/^no_proxy$/i.test(k)||/^(?:https?|socks5h?):\/\/(?:127\.0\.0\.1|localhost):\d+\/?$/.test(v));
}
function extractPlistEnv(text){
  const m=/<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/.exec(text||'');
  if(!m)return {};
  const un=v=>v.replaceAll('&lt;','<').replaceAll('&gt;','>').replaceAll('&amp;','&');
  const out={};
  for(const pair of m[1].matchAll(/<key>([^<]+)<\/key>\s*<string>([\s\S]*?)<\/string>/g))out[pair[1]]=un(pair[2]);
  return out;
}
// Root of the installation the registered service still runs from, or '' when it no longer exists.
function registeredServiceRoot(plist){
  const m=/<string>([^<]*)\/sidecars\/core\/main\.mjs<\/string>/.exec(plist||'');
  if(!m)return '';
  const path=m[1].replaceAll('&lt;','<').replaceAll('&gt;','>').replaceAll('&amp;','&');
  return existsSync(join(path,'sidecars/core/main.mjs'))?realpathSync(path):'';
}
function readOptionalJson(path){
  try{
    return path ? JSON.parse(read(path)||'null') : null;
  }catch{return null;}
}
function hostMode(settings) {
  return settings?.platforms?.['gemini-desktop']?.hostMode ?? 'auto';
}
function serviceEnvironment({home,dataDir,existingPlist,settings,node=defaultNode}) {
  const env={HOME:home,PATH:[dirname(node),join(home,'.local/bin'),'/opt/homebrew/bin','/usr/local/bin','/usr/bin','/bin','/usr/sbin','/sbin'].join(':'),
    LANG:'en_US.UTF-8',TENSA_DATA_DIR:dataDir};
  const cfg=settings?.global?.serviceProxyEnv;
  const configuredProxy=cfg&&typeof cfg==='object'&&!Array.isArray(cfg)?cfg:null;
  // The running service keeps its own rules. The shell only seeds a service that has none.
  const existingProxy=extractPlistEnv(existingPlist);
  const serviceHasProxy=PROXY_ENV_KEYS.some(k=>isSafeProxyEnv(k,existingProxy?.[k]));
  const proxySource=configuredProxy??(serviceHasProxy?existingProxy:process.env);
  for(const k of PROXY_ENV_KEYS){
    const v=proxySource?.[k];
    if(isSafeProxyEnv(k,v))env[k]=v;
  }
  return env;
}
export function servicePlist({label,home,dataDir,existingPlist='',settingsPath='',settings=readOptionalJson(settingsPath),geminiHost=false,pluginRoot=root,keepAlive,node=defaultNode}) {
  const esc=s=>s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
  const resident=(keepAlive??(geminiHost||hostMode(settings)==='builtin')) ? '<true/>' : '<false/>';
  const env=serviceEnvironment({home,dataDir,existingPlist,settings,node});
  return '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict>\n'+
    '<key>Label</key><string>'+esc(label)+'</string>\n<key>ProgramArguments</key><array>'+
    [node,join(pluginRoot,'sidecars/core/main.mjs'),'--standalone'].map(v=>'<string>'+esc(v)+'</string>').join('')+
    '</array>\n<key>EnvironmentVariables</key><dict>'+Object.entries(env).map(([k,v])=>'<key>'+k+'</key><string>'+esc(v)+'</string>').join('')+
    '</dict>\n<key>ThrottleInterval</key><integer>2</integer><key>RunAtLoad</key>'+resident+'<key>KeepAlive</key>'+resident+'\n</dict></plist>\n';
}

// Keep legacy apps only as migration targets, never create them again.
const launchers=[
  {name:'Tensa', id:'Tensa'},
  {name:'Subagents', id:'Subagents', legacy:true},
  {name:'子智能体设置', id:'settings', legacy:true},
  {name:'子智能体工作台', id:'workbench', legacy:true}
];
function resolveLauncherBinaryPath(pluginRoot){
  const primary=join(pluginRoot,'dist/tensa-launcher');
  return existsSync(primary)?primary:join(pluginRoot,'dist/subagents-launcher');
}
function resolveLauncherIconPath(pluginRoot){
  const primary=join(pluginRoot,'assets/Tensa.icns');
  return existsSync(primary)?primary:join(pluginRoot,'assets/Subagents.icns');
}
function launcherPlist(pluginRoot,node){
  const esc=s=>s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
  return `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleName</key><string>Tensa</string>
<key>CFBundleDisplayName</key><string>Tensa</string>
<key>CFBundleIdentifier</key><string>io.tensa.launcher</string>
<key>CFBundleExecutable</key><string>Tensa</string>
<key>CFBundleIconFile</key><string>Tensa.icns</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>${PLUGIN_VERSION}</string>
<key>CFBundleVersion</key><string>${PLUGIN_VERSION}</string>
<key>LSUIElement</key><true/>
<key>TensaNode</key><string>${esc(node)}</string>
<key>TensaManager</key><string>${esc(join(pluginRoot,'scripts/universal.mjs'))}</string>
<key>CFBundleURLTypes</key><array><dict><key>CFBundleURLSchemes</key><array><string>tensa</string></array></dict></array>
</dict></plist>
`;
}

function stripLegacyTomlEntries(src) {
  let out = String(src || '');
  out = out.replace(/\n?# BEGIN agy-subagents managed[\s\S]*?# END agy-subagents managed\n?/g, '\n');
  // Also strip any bare [mcp_servers.agy-subagents] section if present without markers.
  out = out.replace(/(?:^|\n)\[mcp_servers\.agy-subagents\][^\[]*/g, '\n');
  return out.replace(/^\n+/, '').replace(/\n{3,}/g, '\n\n');
}

function decodeConfig(src,client,configPath,t) {
  if(!(src instanceof Uint8Array))return src;
  try {
    // Preserve the BOM for byte-exact comparisons and restoration.
    return new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(src);
  } catch {
    t ??= createCliTranslator();
    // Use lossy decoding for error coordinates only, never for a merge.
    const prefix=new TextDecoder().decode(src).split('\uFFFD',1)[0];
    const lines=prefix.split(/\r\n?|\n/);
    const line=lines.length,column=lines.at(-1).length+1;
    throw new CliError('config-json-invalid',
      t`JSON 配置文件 UTF-8 无效（第 ${line} 行，第 ${column} 列）。`,
      {client,configPath,line,column});
  }
}

export function parseClientConfig(src, toml=false, client='claude', configPath='', t) {
  const raw=(decodeConfig(src,client,configPath,t)??'').replace(/^\uFEFF/,'');
  const text=raw.trim();
  try {
    return toml ? parse(raw) : JSON.parse(text || '{}');
  } catch (err) {
    t ??= createCliTranslator();
    if(toml){
      throw Error(Number.isSafeInteger(err.line)
        ? t`TOML 配置文件格式无效（第 ${err.line} 行，第 ${err.column} 列），请检查语法。`
        : t('TOML 配置文件格式无效，请检查语法。'));
    }
    // Derive coordinates only. Never propagate parser excerpts.
    const offset=Number(/position (\d+)/.exec(err.message)?.[1]??text.length);
    const lines=raw.slice(0,raw.length-raw.trimStart().length+offset).split(/\r\n?|\n/);
    const line=lines.length, column=lines.at(-1).length+1;
    throw new CliError('config-json-invalid',
      t`JSON 配置文件格式无效（第 ${line} 行，第 ${column} 列），请检查语法。`,
      {client,configPath,line,column});
  }
}

function configSnapshot(path) {
  const {O_RDONLY,O_NOFOLLOW,O_NONBLOCK}=fsConstants;
  const fd=openSync(path,O_RDONLY|O_NOFOLLOW|O_NONBLOCK);
  try {
    const stat=fstatSync(fd);
    const {dev,ino,uid}=stat;
    if(!stat.isFile()||uid!==process.getuid())throw Error('Unsafe file '+path);
    const bytes=readFileSync(fd);
    return {dev,ino,mode:stat.mode&0o777,bytes,sha256:hash(bytes)};
  } finally { closeSync(fd); }
}

function backupCorrupted(path,{bytes}) {
  const {O_WRONLY,O_CREAT,O_EXCL,O_NOFOLLOW}=fsConstants;
  const backupPath=path+'.corrupted.'+Date.now()+'-'+randomBytes(4).toString('hex')+'.bak';
  const out=openSync(backupPath,O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW,0o600);
  try {
    fchmodSync(out,0o600);
    writeFileSync(out,bytes);
    fsyncSync(out);
  } finally { closeSync(out); }
  syncDirectory(dirname(path));
  return backupPath;
}

function checkSnapshot(path,snapshot) {
  const {dev,ino,sha256}=configSnapshot(path);
  const latest=lstatSync(path);
  if(!latest.isFile()||latest.dev!==dev||latest.ino!==ino||
     dev!==snapshot.dev||ino!==snapshot.ino||sha256!==snapshot.sha256)
    throw Error('Configuration changed during install');
}

function merge(text,kind,prior,remove,pluginRoot,force,t,node) {
  const toml=kind==='codex', field=toml?'mcp_servers':'mcpServers';
  const parseConfig=src=>parseClientConfig(src,toml,kind,'',t);
  const doc=parseConfig(text);
  if(!doc||typeof doc!=='object'||Array.isArray(doc)) throw Error('Invalid '+kind+' config');
  const existing=doc[field]?.[key];
  const existingLegacy=doc[field]?.[legacyKey];
  const entry={command:node,args:[join(pluginRoot,'dist/mcp-server.mjs')],...(toml?{tool_timeout_sec:300}:{})};
  const isLegacyMigration=!remove && existing===undefined && Boolean(prior?.entry) && isDeepStrictEqual(existingLegacy,prior.entry,true);
  const repair=force&&Boolean(prior?.entry);
  if(!repair && !isLegacyMigration && !isDeepStrictEqual(existing,prior?.entry,true))throw new CliError('unmanaged-client-entry','Unmanaged or modified '+kind+' entry. No changes made.',{client:kind});
  const had=prior?.had??Object.hasOwn(doc,field);
  let result;
  if(toml){
    const block='\n# BEGIN tensa managed\n[mcp_servers.tensa]\ncommand = '+JSON.stringify(node)+'\nargs = '+JSON.stringify(entry.args)+'\ntool_timeout_sec = 300\n# END tensa managed\n';
    let managedBlock=prior?.block;
    if(prior && !text?.includes(managedBlock)){
      // Only replace an unambiguous managed block. The parsed comparison
      // below also rejects removing unrelated keys added inside it.
      const blocks=repair&&text?.match(/\n# BEGIN tensa managed\n[\s\S]*?\n# END tensa managed\n/g);
      if(blocks?.length!==1)throw Error('Modified managed TOML block');
      managedBlock=blocks[0];
    }
    let rest=prior?text.replace(managedBlock,''):text||'';
    if(!remove){
      rest=stripLegacyTomlEntries(rest);
      delete doc[field]?.[legacyKey];
    }
    result=remove?rest:rest+block;
    delete doc[field]?.[key];
    if(!had && !Object.keys(doc[field]||{}).length)delete doc[field];
    const check=parseConfig(result);
    if(!remove){
      if(!isDeepStrictEqual(check[field]?.[key],entry,true))throw Error('Invalid generated TOML');
      delete check[field][key];
      if(!had && !Object.keys(check[field]).length)delete check[field];
    }
    if(!isDeepStrictEqual(doc,check))throw Error('Unexpected TOML change');
    return {result,entry,block,had,migrated:isLegacyMigration};
  }
  if(!remove){
    doc[field]??={};
    if(typeof doc[field]!=='object'||Array.isArray(doc[field]))throw Error('Invalid MCP configuration');
    delete doc[field][legacyKey];
    doc[field][key]=entry;
  }else{
    delete doc[field]?.[key];
    if(!had&&!Object.keys(doc[field] ?? {}).length)delete doc[field];
  }
  result=json(doc);
  return {result,entry,had,migrated:isLegacyMigration};
}

/** Commands and scripts our managed registrations point at, so --doctor can flag a dangling Node/MCP path. */
function registeredExecutables({agent,configs,home,t}) {
  const out=[];
  const add=(source,role,path,exec=true)=>{
    const clean=typeof path==='string'?path.trim():'';
    out.push({source,role,path:source.endsWith(' MCP')&&!isAbsolute(clean)?'[redacted]':clean,ok:Boolean(clean)&&(exec?isExecutable(clean):isReadableFile(clean))});
  };
  const safe=fn=>{try{return fn();}catch{return null;}};
  const plistStrings=(text,k)=>{
    const m=new RegExp('<key>'+k+'</key>\\s*(<array>[\\s\\S]*?</array>|<string>[\\s\\S]*?</string>)').exec(text||'');
    const un=v=>v.replaceAll('&lt;','<').replaceAll('&gt;','>').replaceAll('&amp;','&');
    return m?[...m[1].matchAll(/<string>([\s\S]*?)<\/string>/g)].map(x=>un(x[1])):[];
  };
  const agentText=safe(()=>read(agent));
  if(agentText){
    const [cmd,script]=plistStrings(agentText,'ProgramArguments');
    add('LaunchAgent','node',cmd);add('LaunchAgent','sidecar',script,false);
  }
  for(const [kind,path] of Object.entries(configs)){
    const text=safe(()=>read(path,kind!=='codex'));
    if(text===null||text===undefined)continue;
    const entry=safe(()=>parseClientConfig(text,kind==='codex',kind,path,t)?.[kind==='codex'?'mcp_servers':'mcpServers']?.[key]);
    if(!entry||typeof entry!=='object')continue;
    add(kind+' MCP','command',entry.command);
    add(kind+' MCP','server',Array.isArray(entry.args)?entry.args[0]:'',false);
  }
  const info=safe(()=>read(join(home,'Applications','Tensa.app','Contents','Info.plist')));
  if(info){
    add('Tensa.app','node',plistStrings(info,'TensaNode')[0]||plistStrings(info,'SubagentsNode')[0]);
    add('Tensa.app','manager',plistStrings(info,'TensaManager')[0]||plistStrings(info,'SubagentsManager')[0],false);
  }
  return out;
}

function geminiConfig(home,paths,{settings=null,node=defaultNode}={}) {
  const useLegacy=Boolean(settings?.platforms?.['gemini-desktop']?.useLegacyBridgeDir);
  const endpointDir=useLegacy&&paths.legacyBridgeDir?paths.legacyBridgeDir:join(paths.runtimeDir,'mac-agent-bridge');
  const bridgePath=join(endpointDir,'bridge.mjs');
  const legacyDetected=(()=>{
    try{if(lstatSync(join(home,'.mac-agent-mcp'),{throwIfNoEntry:false}))return true;}catch{return true;}
    try{
      const agentsDir=join(home,'Library','LaunchAgents');
      if(lstatSync(agentsDir,{throwIfNoEntry:false})?.isDirectory()){
        return readdirSync(agentsDir).some(name=>/\.mac-agent-mcp\.plist$/i.test(name));
      }
    }catch{return true;}
    return false;
  })();
  const name=legacyDetected?'mac-agent-host-next':DEFAULT_HOST_CONNECTOR_ID;
  const quote=s=>"'"+s.replaceAll("'","'\\''")+"'";
  const custom=!useLegacy&&paths.root!==getDefaultPluginDataDir(home);
  const env=custom?{TENSA_BRIDGE_DIR:endpointDir}:{};
  return {
    target:'Gemini.app → Custom Local MCP',legacyDetected,useLegacyBridgeDir:useLegacy,
    ...(legacyDetected?{migration:'Keep the legacy host online. Use @mac-agent-host-next with hostMode=builtin and hostConnectorId=mac-agent-host-next for parallel verification before cutover.'}:{}),
    commandLine:(custom?'TENSA_BRIDGE_DIR='+quote(endpointDir)+' ':'')+quote(node)+' '+quote(bridgePath),
    serverId:name,name,command:node,args:[bridgePath],env,allowNetwork:true,readOnlyPaths:[endpointDir],writePaths:[],
    form:{'Server ID':name,Name:name,Command:node,Arguments:[bridgePath],Environment:env,
      'Allow Network':'ON','Read-only Paths':[endpointDir],'Write Paths':[]}
  };
}

function hostBuild(pluginRoot,platform,{probeAbi=probeHostsysAbi}={}) {
  const l1=verifyLayer1CoreJs({pluginRoot,requireHost:true});
  const l2=verifyLayer2MacNative({pluginRoot,platform,requireHost:true,probeAbi});
  const problems=[...l1.problems,...l2.problems];
  return {bridge:l1.bridge,bridgeProtocol:l1.bridgeProtocol,hostsysAbi:l2.hostsysAbi,buildId:l1.buildId,problems};
}

// Pre-B3 binary-only layouts have neither host artifacts nor package metadata.
// Preserve the standalone legacy driver check. Installation always requires B3.
function legacyLayout(pluginRoot){
  return !['package.json','src/mac-agent-host','dist/build-manifest.json','dist/mac-agent-bridge.mjs']
    .some(p=>existsSync(join(pluginRoot,p)));
}

export function ensureBuilt({ pluginRoot = root, platform = process.platform, verifyHelper = verifyNativeHelper,
  requireHost = !legacyLayout(pluginRoot), requirements = undefined, skipAbiProbe = false, probeAbi = probeHostsysAbi } = {}) {
  const l1 = verifyLayer1CoreJs({ pluginRoot, requireHost });
  const l2 = verifyLayer2MacNative({ pluginRoot, platform, requireHost, probeAbi, skipAbiProbe });
  const isLegacyCall = requirements === undefined;
  const l3 = verifyLayer3GeminiDriver({
    pluginRoot,
    platform,
    verifyHelper,
    required: isLegacyCall ? true : Boolean(requirements?.l3),
    legacyStrict: isLegacyCall
  });

  const missing = [...l1.missing, ...l2.missing, ...l3.missing];
  if (missing.length) {
    throw new CliError('build-missing',`Build the plugin first (missing: ${missing.join(', ')}).`);
  }
  const problems = [...l1.problems, ...l2.problems, ...l3.problems];
  if (problems.length) {
    throw new CliError('build-missing',`Build the plugin first (${problems.join(', ')}).`);
  }
  if (isLegacyCall) return true;
  return { ok: true, l1, l2, l3, warnings: [...l3.warnings] };
}

/** Whether `install --gemini-host` is what keeps the installed service running. Version 1.0 has to be told again on the way back. */
export function staysResident({home,settingsPath}){
  return hostMode(readOptionalJson(settingsPath))==='auto'&&plistPolicy(read(join(home,'Library/LaunchAgents/'+DEFAULT_LABEL+'.plist'))||'').keepAlive;
}

function plistPolicy(plist){
  return {runAtLoad:/<key>RunAtLoad<\/key>\s*<true\s*\/>/.test(plist),
    keepAlive:/<key>KeepAlive<\/key>\s*<true\s*\/>/.test(plist)};
}

async function probeBridge(pluginRoot,endpointDir) {
  const child=spawn(defaultNode,[join(pluginRoot,'dist/mac-agent-bridge.mjs')],{
    env:buildTrustedDesktopLaunchEnv(process.env,{overrides:{TENSA_BRIDGE_DIR:endpointDir,AGY_MAC_AGENT_BRIDGE_DIR:endpointDir}}),stdio:['pipe','pipe','ignore'],
    timeout:8000,killSignal:'SIGKILL'
  });
  const closed=new Promise(resolve=>{
    child.on('error',()=>resolve(false));
    child.on('close',code=>resolve(code===0));
  });
  child.stdin.on('error',()=>{}); // A failed startup also closes stdout.
  const lines=createInterface({input:child.stdout,crlfDelay:Infinity})[Symbol.asyncIterator]();
  let stage='initialize';
  async function send(id,method,params={}){
    stage=method;
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');
    if(id===undefined)return;
    const {value}=await lines.next();
    const msg=JSON.parse(value);
    if(msg?.jsonrpc!=='2.0'||msg.id!==id||msg.error||!msg.result)throw Error();
    return msg.result;
  }
  try {
    const init=await send(1,'initialize',{protocolVersion:MARCH,capabilities:{},clientInfo:{name:'tensa-doctor',version:PLUGIN_VERSION}});
    if(init.protocolVersion!==MARCH)throw Error();
    await send(undefined,'notifications/initialized');
    const {tools}=await send(2,'tools/list');
    const names=new Set(tools.map(t=>t.name));
    if(tools.length!==18||!ALL_HOST_TOOL_NAMES.every(name=>names.has(name)))throw Error();
    const result=await send(3,'tools/call',{name:'host_info',arguments:{}});
    const info=JSON.parse(result.content.find(c=>c.type==='text').text);
    if(result.isError||info?.hostsys_abi!==1)throw Error();
    stage='DELETE';
    // EOF makes runBridge await its session DELETE before exiting.
    child.stdin.end();
    if(!await closed)throw Error();
    return {status:'ok',toolCount:tools.length,hostInfo:true};
  } catch {
    // Never echo MCP content, credentials, or stderr from the host.
    return {status:stage==='initialize'?'offline':'failed',stage};
  } finally {
    if(!child.stdin.writableEnded)child.stdin.end();
    await closed;
  }
}

async function diagnoseHost({config,agent,pluginRoot,platform,mode,probe,probeAbi=probeHostsysAbi}) {
  const [bridgePath]=config.args, [endpointDir]=config.readOnlyPaths;
  const build=hostBuild(pluginRoot,platform,{probeAbi});
  const launchAgent=plistPolicy(read(agent));
  let endpoint='offline';
  try { readEndpoint(endpointDir); endpoint='present'; }
  catch(error){if(error.code!=='ENOENT')endpoint='invalid';}
  const deployed=isReadableFile(bridgePath);
  const result={build,bridgePath,endpointDir,deployed,launchAgent,hostMode:mode,
    legacyDetected:config.legacyDetected,endpoint,probe:{status:'passive'}};
  if(probe){
    result.probe=endpoint!=='present'?{status:'offline'}:!build.bridge?{status:'failed',stage:'build'}:
      await probeBridge(pluginRoot,endpointDir);
  }
  return result;
}

const parseLaunchPid=text=>Number(/^[ \t]*pid = (\d+)/m.exec(String(text||''))?.[1])||0;
const launchPid=(ctl,service)=>parseLaunchPid(ctl('print',service));
function matchesOwner(owner,pid,pidInfo=kernelProcessInfo){
  return pid>1 && owner?.standalone===true && owner.pid===pid && owner.startUs>0 &&
    pidInfo(pid)?.startUs===owner.startUs;
}

const NATIVE_FETCH = globalThis.fetch;
const defaultOwnerFetch = () => (globalThis.fetch !== NATIVE_FETCH ? globalThis.fetch : createDirectFetch({ resource: 'owner-health' }));

export async function ownerHealth(owner,timeout=2000,fetchImpl=defaultOwnerFetch()){
  if(!Number.isSafeInteger(owner.webPort)||owner.webPort<1||owner.webPort>65535)return null;
  const response=await fetchImpl('http://127.0.0.1:'+owner.webPort+'/health',
    {redirect:'error',signal:AbortSignal.timeout(timeout)});
  const h=await response.json();
  return response.ok && h.status==='ok' && h.pid===owner.pid && h.isOwner===true && h.ownerEpoch===owner.ownerEpoch ? h : null;
}

export async function probeOwnerHealth({
  installed = false,
  serviceLoaded = false,
  launchState = '',
  keepAlive = false,
  ctl = null,
  service = '',
  daemonJsonPath = '',
  expectedBuildId = null,
  owner = undefined,
  pidInfo = kernelProcessInfo,
  fetchImpl = defaultOwnerFetch(),
  timeout = 2000
} = {}) {
  if (!installed && !serviceLoaded) {
    return { status: 'not-installed', pid: 0, detail: 'Service is not installed.' };
  }
  if (!serviceLoaded) {
    return { status: 'unloaded', pid: 0, detail: 'LaunchAgent is installed but not loaded in launchd.' };
  }

  let stateText = launchState;
  if (!stateText && ctl && service) {
    try {
      stateText = String(ctl('print', service) || '');
    } catch (err) {
      return { status: 'inspection-failed', pid: 0, detail: err?.message || 'Failed to inspect LaunchAgent.' };
    }
  }
  const pid = parseLaunchPid(stateText);

  let resolvedOwner = owner;
  if (resolvedOwner === undefined) {
    if (daemonJsonPath && existsSync(daemonJsonPath)) {
      try {
        const raw = read(daemonJsonPath);
        resolvedOwner = raw ? JSON.parse(raw) : null;
      } catch (err) {
        return { status: 'inspection-failed', pid, detail: err?.message || 'Failed to read or parse daemon.json.' };
      }
    } else {
      resolvedOwner = null;
    }
  }

  if (pid <= 0) {
    if (resolvedOwner?.standalone) {
      return {
        status: 'identity-mismatch',
        pid: 0,
        ownerPid: resolvedOwner.pid ?? 0,
        detail: 'daemon.json reports a standalone owner but LaunchAgent has no active PID.'
      };
    }
    if (!keepAlive) {
      return { status: 'sleeping', pid: 0, detail: 'On-demand LaunchAgent is loaded and sleeping.' };
    }
    return { status: 'unreachable', pid: 0, detail: 'Resident LaunchAgent is loaded but not running.' };
  }

  let procInfo;
  try {
    procInfo = pidInfo(pid);
  } catch (err) {
    return { status: 'inspection-failed', pid, detail: err?.message || 'Failed to inspect owner process.' };
  }
  if (!resolvedOwner || resolvedOwner.standalone !== true || resolvedOwner.pid !== pid ||
      !(resolvedOwner.startUs > 0) || procInfo?.startUs !== resolvedOwner.startUs) {
    return {
      status: 'identity-mismatch',
      pid,
      ownerPid: resolvedOwner?.pid ?? 0,
      detail: 'Running LaunchAgent PID does not match daemon.json identity.'
    };
  }

  if (!Number.isSafeInteger(resolvedOwner.webPort) || resolvedOwner.webPort < 1 || resolvedOwner.webPort > 65535) {
    return {
      status: 'unreachable',
      pid,
      ownerEpoch: resolvedOwner.ownerEpoch ?? 0,
      detail: 'Owner webPort is missing or invalid.'
    };
  }

  let response;
  try {
    response = await fetchImpl('http://127.0.0.1:' + resolvedOwner.webPort + '/health', {
      redirect: 'error',
      signal: AbortSignal.timeout(timeout)
    });
  } catch (err) {
    return {
      status: 'unreachable',
      pid,
      ownerEpoch: resolvedOwner.ownerEpoch ?? 0,
      detail: err?.message || 'Owner /health endpoint is unreachable.'
    };
  }

  if (!response?.ok) {
    await response?.body?.cancel?.().catch(() => {});
    return {
      status: 'invalid-response',
      pid,
      ownerEpoch: resolvedOwner.ownerEpoch ?? 0,
      httpStatus: response?.status ?? 0,
      detail: `Owner /health returned HTTP ${response?.status ?? 'unknown'}.`
    };
  }

  let h;
  try {
    const limit = 64 * 1024;
    if (Number(response.headers?.get?.('content-length')) > limit) {
      await response.body?.cancel?.().catch(() => {});
      throw Error('Oversized health response');
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      // Exiting the async iterator cancels the fetch body.
      if (size > limit) throw Error('Oversized health response');
      chunks.push(chunk);
    }
    h = JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
  } catch {
    return {
      status: 'invalid-response',
      pid,
      ownerEpoch: resolvedOwner.ownerEpoch ?? 0,
      detail: 'Owner /health returned malformed JSON.'
    };
  }

  if (!h || typeof h !== 'object' || Array.isArray(h) || h.status !== 'ok') {
    return {
      status: 'invalid-response',
      pid,
      ownerEpoch: resolvedOwner.ownerEpoch ?? 0,
      detail: 'Owner /health returned an invalid status payload.'
    };
  }

  if (h.pid !== resolvedOwner.pid || h.isOwner !== true || h.ownerEpoch !== resolvedOwner.ownerEpoch) {
    return {
      status: 'identity-mismatch',
      pid,
      ownerEpoch: resolvedOwner.ownerEpoch ?? 0,
      reportedPid: h.pid,
      reportedEpoch: h.ownerEpoch,
      detail: 'Owner /health identity does not match daemon.json.'
    };
  }

  if (expectedBuildId && h.buildId !== expectedBuildId) {
    return {
      status: 'build-mismatch',
      pid,
      ownerEpoch: h.ownerEpoch,
      buildId: h.buildId,
      expectedBuildId,
      health: h,
      detail: `Running buildId (${h.buildId}) differs from expected (${expectedBuildId}).`
    };
  }

  return {
    status: 'healthy',
    pid,
    ownerEpoch: h.ownerEpoch,
    buildId: h.buildId,
    expectedBuildId,
    health: h,
    detail: 'Owner is running and healthy.'
  };
}

async function waitForOwner({paths,ctl,service,previous,buildId,timeout}){
  const deadline=Date.now()+timeout;
  do {
    try{
      const owner=JSON.parse(read(paths.daemonJson)||'{}');
      if(Number.isSafeInteger(owner.ownerEpoch)&&owner.ownerEpoch>(previous.ownerEpoch||0) && matchesOwner(owner,launchPid(ctl,service)) &&
          (owner.pid!==previous.pid || owner.startUs!==previous.startUs)){
        const health=await ownerHealth(owner,Math.max(1,Math.min(1500,deadline-Date.now())));
        if(health&&(!buildId||health.buildId===buildId))return health;
      }
    }catch{} // launchd and the discovery file may appear at different times.
    await delay(100);
  }while(Date.now()<deadline);
  throw Error('New owner not ready. Check launchd and the installed build.');
}

// Rebuild the entire plan on a new snapshot. Never reuse a stale backup or
// repeat a service transition if rollback did not complete.
export async function manage(args, options={}) {
  const installing=args[0]==='--install'&&!options.dryRun;
  const retryable=installing||['--hook-install','--hook-uninstall'].includes(args[0]);
  const home=options.home??homedir();
  const base=getTensaHomeDir(home);
  const intentPath=join(base,'first-setup.json');
  const pending=installing&&existsSync(intentPath);
  const unlock=pending?acquireUpgradeLock(base):null;
  try {
    for(let attempt=0;;attempt++){
      try{
        const result=await manageOnce(args,options);
        if(!options.dryRun && ((installing&&result.installed&&!result.selectionRequired)||args[0]==='--uninstall') &&
            lstatSync(intentPath,{throwIfNoEntry:false})?.isFile())unlinkSync(intentPath);
        return result;
      }catch(error){
        if(!retryable||attempt>=2||error.code!=='config-changed'||options.transactional||
           (error.rollback&&!error.rollback.restored))throw error;
      }
    }
  }finally{unlock?.();}
}

async function manageOnce(args,{home=homedir(),paths=getDataPaths(home===homedir()?undefined:getDefaultPluginDataDir(home),{home}),label=DEFAULT_LABEL,ctl=launch,
  pluginRoot=root,platform=process.platform,verifyHelper=verifyNativeHelper,skillSource,env=process.env,dryRun=false,loginDetails=true,transactional=false,integrationsPlanned=false,
  drainTimeout=5000,readyTimeout=12000,bootstrapRetryDelayMs=400,getuid=process.getuid,
  probeAbi=probeHostsysAbi,systemApplications='/Applications',detectBin=detectToolBin,pidInfo=kernelProcessInfo,fetchImpl,
  legacyDataDir=getLegacyPluginDataDir(home),canStop=undefined,stopLegacyService=undefined,beforeServiceStart=undefined,
  t=createCliTranslator({env,home,platform})}={}) {
  const [action,...flags]=args;
  const recorded=readRuntimeRecord({home,dataDir:paths.root});
  const serviceNode=serviceNodePath(home,label)??serviceNodePath(home,LEGACY_LABEL);
  const serviceFallback=recorded?.kind==='external'&&isExecutable(serviceNode)&&
    (!isExecutable(recorded.node)||realpathSync(serviceNode)===realpathSync(recorded.node));
  const selectedNode=env.NODE_BIN||(serviceFallback?serviceNode:recorded?.node)||serviceNode||defaultNode;
  const realNode=isExecutable(selectedNode)?realpathSync(selectedNode):selectedNode;
  // The record holds the real path of our own Node. Any other spelling would rewrite every app's settings on the next install.
  const ownNode=realNode===managedNodePath(existsSync(home)?realpathSync(home):home);
  const node=ownNode?realNode:stableNodePath(isAbsolute(selectedNode)&&basename(selectedNode)==='node'?selectedNode:realNode);

  const control=createServiceControl({platform,inspect:pidInfo});
  const drainOwner=(paths,owner,ctl,service,timeout)=>control.drainOwner({
    paths,owner,launchPid:()=>launchPid(ctl,service),timeout
  }).catch(error=>{
    if(/busy/i.test(error.message))error.code='service-busy';
    throw error;
  });
  dryRun ||= action==='--dry-run';
  const tensaHome=getTensaHomeDir(home);
  const layout=resolveInstallLayout({home,pluginRoot,env,t});
  pluginRoot=layout.registrationRoot;
  skillSource??=join(pluginRoot,'skills/universal.md');
  const cli=inspectCliPath({home,env});
  const geminiHost=flags.includes('--gemini-host');
  const noGeminiHost=flags.includes('--no-gemini-host');
  const force=flags.includes('--force');
  // Install --force repairs selected JSON only. Other file overrides belong to upgrade/uninstall.
  const overrideManaged=force&&(action==='--upgrade'||action==='--uninstall');
  const serviceOnly=flags.includes('--service-only');
  const strict=flags.includes('--strict');
  const auto=flags.includes('--auto');
  const enableHook=flags.includes('--claude-hook')||flags.includes('--claude-stop-hook');
  const disableHook=flags.includes('--no-claude-hook');
  const hookAction=action?.startsWith('--hook-')?action.slice(7):null;
  const clientFlags=flags.filter(f=>!['--force','--gemini-host','--no-gemini-host','--service-only','--strict','--auto',
    '--claude-hook','--claude-stop-hook','--no-claude-hook','--debug'].includes(f));
  if((geminiHost&&noGeminiHost)||(auto&&(serviceOnly||clientFlags.length||geminiHost))||(enableHook&&disableHook)||
     (serviceOnly&&enableHook))throw new CliError('invalid-arguments',t('安装选项互斥，请运行 tensa help。'),{exitCode:2});
  const validActions=['--hook-install','--hook-status','--hook-uninstall','--print-gemini-mcp','--install','--upgrade','--dry-run','--doctor','--uninstall','--open','--settings','--open-session'];
  if(!validActions.includes(action)||
    (auto&&!['--install','--dry-run'].includes(action))||
    ((enableHook||disableHook)&&!hookAction&&!['--install','--dry-run'].includes(action))||
    (action==='--print-gemini-mcp'&&flags.length>0)||
    (force&&!['--install','--dry-run','--upgrade','--uninstall'].includes(action))||
    (strict&&action!=='--doctor')||
    (serviceOnly&&(!['--install','--upgrade','--dry-run'].includes(action)||clientFlags.length>0))||
    (noGeminiHost&&!['--install','--dry-run'].includes(action))||
    (geminiHost&&!['--install','--upgrade','--dry-run','--doctor'].includes(action))||
    (action!=='--open-session' && clientFlags.some(f=>!['--codex','--claude','--claude-desktop','--antigravity'].includes(f)))) {
    throw Error('Use --print-gemini-mcp | --dry-run|--install [--service-only]|--upgrade [--force] [--service-only]|--doctor [--gemini-host] [--strict] | --uninstall [--force]|--open|--settings|--open-session <id> [--claude] [--codex] [--claude-desktop]');
  }
  const capabilities=resolvePlatformCapabilities(platform);
  assertSupportedAction(action,capabilities);
  if(dryRun){
    const pending=pendingDryRun(tensaHome,action.slice(2),{t});
    if(pending)return pending;
  }
  if(action==='--doctor'&&!capabilities.platformSupported){
    return {
      ...cli,...layout,node,
      version:process.version,
      platform,
      platformSupported:false,
      loginChecks:{},
      supportedScope:capabilities.supportedScope,
      message:UNSUPPORTED_PLATFORM_MESSAGE,
      installed:false,
      clients:[],
      paths:{},
      configs:{},
      serviceLoaded:false,
      serviceState:{status:'unsupported-platform',detail:UNSUPPORTED_PLATFORM_MESSAGE},
      changes:[],
      problems:[],
      warnings:[UNSUPPORTED_PLATFORM_MESSAGE],
      checks:[{id:'platform',layer:'platform',required:true,status:'unsupported',detail:UNSUPPORTED_PLATFORM_MESSAGE}],
      exitCode:strict?UNSUPPORTED_PLATFORM_EXIT_CODE:0
    };
  }
  const statePath=join(paths.stateDir,'install-integrations-v1.json');
  // As with the other client files, a symlink stays and the file it points to is edited.
  let settingsPath=join(home,'.claude/settings.json');
  try{settingsPath=realpathSync(settingsPath);}catch{}
  const pluginLink=join(home,'.gemini/config/plugins/tensa');
  let oldState=null, state={version:1}, stateError;
  try{
    oldState=read(statePath);
    if(oldState!==null)state=JSON.parse(oldState);
    validateIntegrations(state);
  }catch{
    stateError=new CliError('invalid-manifest','Invalid integrations manifest',{path:statePath});
    if(action!=='--doctor')throw stateError;
    state={version:1};
  }
  const priorHook=state.claudeHook, priorRewake=state.claudeRewake;
  const suspendedPath=join(paths.stateDir,suspendedCodexFile);
  const suspended=read(suspendedPath);
  const priorCodex=state.codexHook??suspendedCodexHook(suspended);
  const codexHome=priorCodex?.codexHome??resolve(env.CODEX_HOME||join(home,'.codex'));
  let codexPath=join(codexHome,'hooks.json');
  try{codexPath=realpathSync(codexPath);}catch{}
  const codexStatus=()=>codexHookStatus(parseClientConfig(read(codexPath,true),false,'codexHook',codexPath,t),priorCodex);
  const previousPlugin=state.antigravity;
  const readHooks=()=>parseClientConfig(read(settingsPath,true),false,'claudeHook',settingsPath,t);
  function planHooks(batch,backup,remove,stopHook,wakes=!stopHook){
    if(remove&&!priorHook)return;
    if(!remove&&!isReadableFile(join(pluginRoot,'dist/claude-hook.mjs')))
      throw new CliError('build-missing','Missing dist/claude-hook.mjs',{path:join(pluginRoot,'dist/claude-hook.mjs')});
    const before=decodeConfig(read(settingsPath,true),'claudeHook',settingsPath,t);
    const doc=parseClientConfig(before,false,'claudeHook',settingsPath,t);
    const command=hookCommand(node,pluginRoot);
    const merged=mergeClaudeHooks(doc,{prior:priorHook,priorRewake,command,stopHook,wakes,remove});
    if(merged.rewake)state.claudeRewake=merged.rewake;else delete state.claudeRewake;
    delete state.claudeRewakeSuspended;
    planHookFile(batch,backup,{key:'claudeHook',path:settingsPath,backupName:'claude-settings',before,doc,merged,status:hookStatus});
  }
  function planCodexHook(batch,backup,remove){
    if(remove&&!priorCodex)return;
    if(suspended!==null){
      if(state.codexHook)throw new CliError('file-conflict','Conflicting Codex hook records');
      state.codexHook=priorCodex;
      batch.push({path:suspendedPath,before:suspended,next:null,copy:join(backup,'codex-suspended')});
    }
    const script=join(pluginRoot,'dist/codex-hook.mjs');
    if(!remove&&!isReadableFile(script))throw new CliError('build-missing','Missing dist/codex-hook.mjs',{path:script});
    const before=decodeConfig(read(codexPath,true),'codexHook',codexPath,t);
    const doc=parseClientConfig(before,false,'codexHook',codexPath,t);
    const merged=mergeCodexHook(doc,{prior:priorCodex,command:hookCommand(node,pluginRoot,'codex'),codexHome,remove});
    planHookFile(batch,backup,{key:'codexHook',path:codexPath,backupName:'codex-hooks',before,doc,merged,status:codexHookStatus});
  }
  function planHookFile(batch,backup,{key,path,backupName,before,doc,merged,status}){
    const prior=state[key];
    let next=isDeepStrictEqual(doc,merged.settings)?before:json(merged.settings);
    // Restore byte-for-byte only if no unrelated edits have occurred.
    const unchanged=prior&&prior.digest===hash(before??'');
    const copy=join(backup,backupName);
    if(!merged.state){
      if(unchanged){
        if(prior.original===null&&before!==null&&isDeepStrictEqual(merged.settings,{})&&
           (prior.suspendedForRollback||status(doc,prior).registered))next=null;
        if(prior.original){
          if(!/^install-[a-f0-9-]+$/.test(prior.original))throw Error('Invalid hook backup');
          next=read(join(paths.backupsDir,prior.original,backupName));
          if(next===null||hash(next)!==prior.originalHash)throw Error('Backup missing or changed');
        }
      }
      delete state[key];
    }else{
      state[key]={...merged.state,...(!prior?{
        original:before===null?null:basename(backup),originalHash:hash(before??''),digest:hash(next)
      }:unchanged?{original:prior.original,originalHash:prior.originalHash,digest:hash(next)}:{})};
    }
    if(before!==next)batch.push({path,before,next,copy});
  }
  function planState(batch,backup){
    const next=state.claudeHook||state.codexHook||state.antigravity?json(state):null;
    if(next!==oldState)batch.push({path:statePath,before:oldState,next,copy:join(backup,'integrations')});
  }
  const remove=action==='--uninstall';
  const manifest=join(paths.stateDir,'universal-install.json');
  const intentPath=join(tensaHome,'first-setup.json');
  const intent=action==='--install'&&layout.source==='managed'&&!dryRun?readOptionalJson(intentPath):null;
  const setup=(intent?.auto===false||(intent?.auto===true&&auto))&&typeof intent.id==='string'&&/^[a-f0-9-]{36}$/i.test(intent.id)&&
    readOptionalJson(join(pluginRoot,'.tensa-release.json'))?.setupId===intent.id ? intent : null;

  const cliLink=cli.cliPath;
  const ownsCli=()=>ownsCliLink(cliLink,tensaHome,pluginRoot);
  if(hookAction||(remove&&!lstatSync(manifest,{throwIfNoEntry:false})&&!previousPlugin)){
    const batch=[], backup=join(paths.backupsDir,'install-'+randomUUID());
    let unlinked=false;
    const codex=flags.includes('--codex');
    if(hookAction!=='status'){
      if(!codex||remove)planHooks(batch,backup,hookAction!=='install',flags.includes('--claude-stop-hook'));
      if(codex||remove)planCodexHook(batch,backup,hookAction!=='install');
      planState(batch,backup);
      if(hookAction&&batch.some(item=>item.path===(codex?codexPath:settingsPath))){
        const before=read(manifest);
        if(before!==null){
          const record=readOptionalJson(manifest);
          if(record?.label!==label)throw new CliError('invalid-manifest','Invalid manifest',{path:manifest});
          record.clientsChangedAt={...record.clientsChangedAt,[codex?'codex':'claude']:Date.now()};
          batch.push({path:manifest,before,next:json(record),copy:join(backup,'manifest')});
        }
      }
      if(!dryRun){
        const applied=[];
        try{
          for(const item of batch){
            const check=()=>{
              if(read(item.path)!==item.before)throw new CliError('config-changed','Configuration changed during install',{path:item.path});
            };
            check();
            if(item.before!==null)write(item.copy,item.before);
            write(item.path,item.next,0o600,check);
            applied.push(item);
          }
          if(remove&&ownsCli()){unlinkSync(cliLink);unlinked=true;}
        }catch(error){
          for(const item of applied.reverse()){
            if(read(item.path)===item.next)write(item.path,item.before);
            else throw new CliError('file-conflict','File changed during rollback',{path:item.path});
          }
          throw error;
        }
      }
    }
    if(remove)return {installed:false,changes:[...batch.map(x=>x.path),...(unlinked?[cliLink]:[])]};
    const status=codex?(hookAction==='status'?codexStatus():{registered:!!state.codexHook}):
      hookAction==='status'?hookStatus(readHooks(),priorHook,priorRewake):
      {registered:!!state.claudeHook,stopHook:!!state.claudeHook?.stopHook,wakes:!!state.claudeRewake};
    return {action:hookAction,enabled:status.registered,...status,dryRun,changes:batch.map(x=>x.path)};
  }
  let savedSettings=readOptionalJson(paths.settingsJson);
  let config=geminiConfig(home,paths,{settings:savedSettings,node});
  if(action==='--print-gemini-mcp')return config;
  const domain=resolveLaunchDomain({platform,getuid});
  if(!domain)throw Object.assign(new Error(UNSUPPORTED_PLATFORM_MESSAGE),{code:'unsupported-platform',exitCode:UNSUPPORTED_PLATFORM_EXIT_CODE});
  const service=domain+'/'+label;
  const marker=join(paths.stateDir,'service.json');
  const legacyAgent=label!==LEGACY_LABEL?join(home,'Library/LaunchAgents',LEGACY_LABEL+'.plist'):'';
  const legacyService=label!==LEGACY_LABEL?domain+'/'+LEGACY_LABEL:'';
  function reconcileMigratedPrior(rawPrior) {
    if (!rawPrior || rawPrior.label !== LEGACY_LABEL || label === LEGACY_LABEL) return rawPrior;
    const legacyMarkerPath = join(legacyDataDir, 'state', 'service.json');
    const reconciledFiles = {};
    for (const [p, meta] of Object.entries(rawPrior.files || {})) {
      if (p === legacyAgent || p === legacyMarkerPath) continue;
      reconciledFiles[p] = meta;
    }
    const migratedMarkerText = read(marker);
    if (migratedMarkerText !== null) {
      reconciledFiles[marker] = {
        edited: false,
        digest: hash(migratedMarkerText),
        original: null,
        originalHash: hash('')
      };
    }
    return {
      ...rawPrior,
      label,
      clients: Array.isArray(rawPrior.clients) ? rawPrior.clients : [],
      files: reconciledFiles
    };
  }
  let old,prior,manifestError;
  try{
    old=read(manifest);
    prior=old===null?{files:{},clients:[]}:JSON.parse(old);
    if(!Array.isArray(prior?.clients)||prior.clients.some(k=>!['claude','codex','claude-desktop'].includes(k))||!prior.files||typeof prior.files!=='object'||Array.isArray(prior.files)||
       Object.values(prior.files).some(item=>!item||typeof item.digest!=='string'))throw Error('Invalid manifest');
  }catch(error){
    if(action!=='--doctor')throw new CliError('invalid-manifest','Invalid manifest',{path:manifest});
    manifestError=t('universal-install.json 损坏或无法读取');
    prior={files:{},clients:[],label};
  }
  const needsMigration=planLegacyMigration(action,{newPaths:paths,legacyDataDir});
  if(old&&prior.label!==label){
    if(['--install','--upgrade','--dry-run'].includes(action)&&prior.label===LEGACY_LABEL&&(existsSync(paths.migrationSentinel)||needsMigration)){
      prior=reconcileMigratedPrior(prior);
    }else if(action==='--doctor'){
      manifestError=t('universal-install.json 服务标识不匹配');
      prior={files:{},clients:[],label};
    }else{
      throw Error('Another service owns the manifest.');
    }
  }
  let clients=[...prior.clients];
  const agent=join(home,'Library/LaunchAgents',label+'.plist');
  if(layout.source==='development'&&!transactional&&['--install','--upgrade','--dry-run'].includes(action)){
    const registered=registeredServiceRoot(read(agent));
    if(registered&&registered!==realpathSync(pluginRoot)){
      throw Object.assign(Error(t`服务由另一个目录提供：${registered}。开发目录不能接管它。请用 npm run deploy:local 部署。`),{code:'service-registered-elsewhere'});
    }
  }
  const report={...layout,...cli,action:action.slice(2),dryRun,node,version:process.version,platform,platformSupported:true,installed:!!old,clients,paths:{},
    serviceLoaded:false,changes:[],warnings:[]};
  if(layout.installHint&&action==='--install')report.warnings.push(layout.installHint);
  if(needsMigration&&dryRun)report.migration={needed:true,legacyDataDir,newDataDir:paths.root};
  for(const name of ['claude','codex','agy'])report.paths[name]=detectBin(name,{home,path:env.PATH||'',execPath:node,env})||null;
  for(const name of ['Antigravity','Claude','ChatGPT','Codex','Gemini']){
    report.paths[name]=[systemApplications,join(home,'Applications')].map(p=>join(p,name+'.app')).find(existsSync)||null;
  }
  let mode=hostMode(savedSettings);
  // `install --gemini-host` is remembered in the LaunchAgent only. Keep it across incremental installs and upgrades.
  let keepResident=!noGeminiHost&&!!old&&mode==='auto'&&plistPolicy(read(agent)||'').keepAlive;
  let resident=!noGeminiHost&&(geminiHost||mode==='builtin'||keepResident);
  const residentBuildRequirements=()=>resolveBuildRequirements({
    geminiHost:resident,settings:noGeminiHost?null:savedSettings,platform
  });
  let buildReqs=residentBuildRequirements();
  const resolvedGuards=resolveGeminiLaunchGuards(savedSettings,{home});
  if(resolvedGuards.customLauncher&&existsSync(resolvedGuards.launcherAppPath)){
    report.paths.geminiLauncher=resolvedGuards.launcherAppPath;
  }
  const configs={claude:join(home,'.claude.json'),codex:join(home,'.codex/config.toml'),
    'claude-desktop':join(home,'Library/Application Support/Claude/claude_desktop_config.json')};
  const originalConfigs={...configs};
  // Dotfile managers keep these as symlinks. Edit the real file and leave the link alone. read() still
  // requires a regular file owned by this user.
  for(const [k,path] of Object.entries(configs)){
    if(!lstatSync(path,{throwIfNoEntry:false})?.isSymbolicLink())continue;
    let target;
    try{target=realpathSync(path);}catch{continue;}
    configs[k]=target;
    if(prior.files[path]&&!prior.files[target]){
      prior.files[target]=prior.files[path];
      delete prior.files[path];
    }
  }
  const configSnapshots=new Map();
  report.configs=Object.fromEntries(Object.entries(configs).map(([k,p])=>{
    let text;
    try{
      if(force&&!remove&&k!=='codex'&&lstatSync(p,{throwIfNoEntry:false})){
        const snapshot=configSnapshot(p);
        configSnapshots.set(p,snapshot);
        text=snapshot.bytes;
      }else text=read(p,k!=='codex');
    }catch(err){
      return [k,{exists:true,registered:false,corrupted:true,error:err?.message||String(err)}];
    }
    if(text===null)return [k,{exists:false,registered:false}];
    try{
      const toml=k==='codex';
      const config=parseClientConfig(text,toml,k,p,t);
      return [k,{exists:true,registered:!!config?.[toml?'mcp_servers':'mcpServers']?.[key]}];
    }catch(err){
      return [k,{exists:true,registered:false,corrupted:true,error:err.message}];
    }
  }));
  const plugin=inspectPluginOwnership(pluginLink,tensaHome,pluginRoot,previousPlugin??setup?.pluginCreated);
  const validPlugin=['created','borrowed'].includes(plugin.ownership);
  report.configs.antigravity={exists:plugin.ownership!=='missing',registered:validPlugin,...plugin};
  try{
    report.configs.claudeHook={exists:existsSync(settingsPath),...hookStatus(readHooks(),priorHook,priorRewake)};
  }catch(error){
    report.configs.claudeHook={exists:true,registered:false,corrupted:true,error:error.message};
  }
  try{
    report.configs.codexHook={exists:existsSync(codexPath),...codexStatus()};
  }catch(error){
    report.configs.codexHook={exists:true,registered:false,corrupted:true,error:error.message};
  }
  const {detectedClients,candidates,recommendedCommands}=detectClientCandidates({paths:report.paths,configs:report.configs});
  const selected=auto?(setup?.selected??detectedClients):clientFlags.map(f=>f.slice(2));
  if(!Array.isArray(selected)||selected.some(k=>!['codex','claude','claude-desktop','antigravity'].includes(k)))
    throw new CliError('invalid-manifest','Invalid setup intent',{path:intentPath});
  const wantPlugin=selected.includes('antigravity')||!!previousPlugin?.enabled;
  const refreshClients=()=>{
    clients=[...new Set([...prior.clients,...selected.filter(k=>k!=='antigravity')])];
    report.clients=wantPlugin?[...clients,'antigravity']:clients;
  };
  refreshClients();
  if(auto)report.detectedClients=detectedClients;
  async function addLoginChecks(plist){
    const registered=extractPlistEnv(plist);
    const serviceEnv=registered.PATH ? {...registered,HOME:home} :
      serviceEnvironment({home,dataDir:paths.root,settings:savedSettings,node});
    const serviceNode=report.executables?.find(x=>x.source==='LaunchAgent'&&x.role==='node'&&x.ok);
    let execPath=process.execPath;
    if(serviceNode)try{execPath=realpathSync(serviceNode.path);}catch{}
    // launchd adds these to a service. Claude Code needs USER to find its login in the keychain.
    let account={};
    try{const {username}=userInfo();account={USER:username,LOGNAME:username};}catch{}
    report.loginChecks=await checkLogins({
      env:{...account,...serviceEnv},settings:savedSettings,paths:report.paths,clients:report.clients,configs:report.configs,
      geminiHost:resident,detectBin,execPath
    });
  }
  const selectionRequired=!auto&&((action==='--install'||action==='--dry-run')&&!old&&prior.clients.length===0&&
    selected.length===0&&!geminiHost&&!serviceOnly);
  if(selectionRequired){
    if(!dryRun)await addLoginChecks(old?read(agent):'');
    return {
      ...report,
      selectionRequired:true,
      detectedClients,
      candidates,
      recommendedCommands,
      message:t('运行 tensa install --auto 接入已检测到的客户端，或用 --service-only 仅安装服务。'),
      ...(!dryRun?{exitCode:SELECTION_REQUIRED_EXIT_CODE}:{})
    };
  }
  let launchState='';
  try{launchState=String(ctl('print',service));report.serviceLoaded=true;}catch{}
  if(action==='--doctor'){
    // Never start a dormant service during diagnostics. Only contact the registered, live owner.
    const existingPlistText=read(agent)||'';
    const plistPol=plistPolicy(existingPlistText);
    const isLegacy=legacyLayout(pluginRoot);
    const l1=verifyLayer1CoreJs({pluginRoot,requireHost:!isLegacy});
    const l2=verifyLayer2MacNative({pluginRoot,platform,requireHost:!isLegacy,probeAbi});
    const l3=verifyLayer3GeminiDriver({
      pluginRoot,
      platform,
      verifyHelper,
      required:buildReqs.l3,
      legacyStrict:false
    });
    const expectedBuildId=l1.buildId||null;
    const serviceState=await probeOwnerHealth({
      installed:!!old||Boolean(existingPlistText),
      serviceLoaded:report.serviceLoaded,
      launchState,
      keepAlive:plistPol.keepAlive,
      daemonJsonPath:paths.daemonJson,
      expectedBuildId,
      pidInfo,
      fetchImpl
    });
    report.serviceState=serviceState;
    if(serviceState.health){
      const h=serviceState.health;
      report.runtime={pluginVersion:h.version,buildId:h.buildId,ownerEpoch:h.ownerEpoch,sidecar:h.readiness?.sidecar??null,
        nativePanel:h.readiness?.nativePanel??null,nativeWake:h.readiness?.nativeWake??null};
    }else if(serviceState.status==='unreachable'){
      report.runtime={unreachable:true};
    }
    report.recentOutcomes=recentOutcomes(paths.stateDb);
    try{report.geminiVersion=versionCheckText(parseVersionCheck(read(join(paths.stateDir,GEMINI_VERSION_FILE))),t);}catch{}
    report.executables=registeredExecutables({agent,configs,home,t});
    const missingExecs=report.executables.filter(x=>!x.ok);
    report.problems=missingExecs.map(x=>`${x.source}: ${x.role} ${x.path} is missing or not executable. Run --upgrade to re-register the current Node and plugin paths.`);
    report.warnings=[...l3.warnings];
    if(priorCodex&&!priorCodex.suspendedForRollback){
      if(!isReadableFile(join(pluginRoot,'dist/codex-hook.mjs')))
        report.problems.push(t('缺少 dist/codex-hook.mjs，请重新安装完整发布包。'));
      if(!report.configs.codexHook.registered)
        report.problems.push(t('Codex 钩子配置异常，请运行 tensa hook status --codex'));
    }
    if(priorHook&&!priorHook.suspendedForRollback&&!isReadableFile(join(pluginRoot,'dist/claude-hook.mjs')))
      report.problems.push(t('缺少 dist/claude-hook.mjs，请重新安装完整发布包。'));
    const host=report.macAgentHost=await diagnoseHost({config,agent,pluginRoot,platform,mode,probe:geminiHost,probeAbi});
    host.useLegacyBridgeDir=Boolean(savedSettings?.platforms?.['gemini-desktop']?.useLegacyBridgeDir);
    if(geminiHost&&host.useLegacyBridgeDir){
      report.warnings.push('Gemini host is using the legacy bridge directory (useLegacyBridgeDir=true). Note: removing or renaming the old agy-subagents plugin causes Antigravity to clean up its legacy plugin_data directory; switch to the default Tensa bridge path when convenient.');
    }
    if(stateError)report.problems.push(t`扩展安装清单损坏，请检查 ${statePath}`);
    if(wantPlugin&&!validPlugin)report.problems.push(t`Antigravity 插件缺失或冲突，请检查 ${pluginLink}`);
    if(priorHook&&!priorHook.suspendedForRollback&&(!report.configs.claudeHook.registered||priorHook.stopHook!==report.configs.claudeHook.stopHook||
        !!priorRewake!==report.configs.claudeHook.wakes))
      report.problems.push(t('Claude Hook 配置异常，请运行 tensa hook status --claude'));
    if(manifestError){
      report.manifestError=manifestError;
      report.problems.push(manifestError);
    }
    if(geminiHost||!isLegacy)report.problems.push(...host.build.problems);
    if(geminiHost&&host.probe.status!=='ok')report.problems.push('mac-agent-host probe: '+host.probe.status);
    for(const [k,info] of Object.entries(report.configs)){
      if(info.corrupted&&clients.includes(k)){
        const errText=info.error||'invalid syntax';
        report.problems.push(k==='codex'
          ? t`${k} config is corrupted: ${errText} 请检查 TOML 语法。`
          : t`${k} config is corrupted: ${errText} 可备份并重建，运行 tensa install --${k} --force`);
      }
    }
    if(platform==='darwin'){
      report.nativeHelper=l3.nativeHelper;
      if(l3.problems.length)report.problems.push(...l3.problems);
    }
    if(resolvedGuards.customLauncher&&!existsSync(resolvedGuards.launcherAppPath)){
      report.problems.push(`gemini-desktop launchGuards.launcherAppPath does not exist: ${resolvedGuards.launcherAppPath}`);
    }
    const latestSkill = read(skillSource);
    const managedSkills = new Set(prior.clients.filter(c => c !== 'claude-desktop')
      .map(c => join(home, c === 'codex' ? '.agents' : '.claude', 'skills', key, 'SKILL.md')));
    report.outdated = [];
    report.missing = [];
    report.modified = Object.keys(prior.files).filter(p => {
      const prev = prior.files[p];
      let before;
      try{before=read(p);}
      catch(error){
        report.problems.push(error.message);
        return true;
      }
      if (before === null) {
        report.missing.push(p);
        return true;
      }
      if (hash(before) === prev.digest) {
        if (managedSkills.has(p) && latestSkill && hash(before) !== hash(latestSkill)) {
          report.outdated.push(p);
        }
        return false;
      }
      // The running service republishes the bridge from its own build, which the manifest does not record.
      if (p === config.args[0] && before === read(join(pluginRoot, 'dist/mac-agent-bridge.mjs'))) return false;
      const kind = Object.keys(configs).find(k => configs[k] === p);
      if (!kind || !prev.entry) return true;
      // Host-owned settings and session activity change between invocations.
      // Validate only our entry (including the exact managed TOML block).
      try { merge(before, kind, prev, false, pluginRoot, false, t,node); return false; } catch { return true; }
    });
    const serviceOk=['healthy','sleeping'].includes(serviceState.status);
    report.checks=[
      {id:'platform',layer:'platform',required:true,status:'ok',detail:`macOS (${platform})`},
      {id:'l1-core-js',layer:'L1',required:true,status:l1.ok?'ok':'fail',detail:l1.ok?'Core JS artifacts verified':l1.problems.concat(l1.missing).join('; ')},
      {id:'l2-macos-native',layer:'L2',required:platform==='darwin',status:l2.ok?'ok':'fail',detail:l2.ok?'macOS native artifacts verified':l2.problems.concat(l2.missing).join('; ')},
      {id:'l3-gemini-driver',layer:'L3',required:buildReqs.l3,status:l3.ok?(l3.warnings.length?'warn':'ok'):'fail',detail:l3.ok?(l3.warnings[0]||'Gemini desktop driver ready'):l3.problems.concat(l3.missing).join('; ')},
      {id:'service-health',layer:'runtime',required:true,status:serviceOk?'ok':'fail',detail:serviceState.detail||serviceState.status},
      {id:'executables',layer:'install',required:true,status:missingExecs.length?'fail':'ok',detail:missingExecs.length?`${missingExecs.length} registered path(s) invalid`:'All registered paths valid'},
      {id:'managed-files',layer:'install',required:true,status:(report.missing.length||report.modified.length)?'fail':(report.outdated.length?'warn':'ok'),detail:`missing=${report.missing.length}, modified=${report.modified.length}, outdated=${report.outdated.length}`}
    ];
    if(strict){
      const requiredCheckFailed=report.checks.some(c=>c.required&&c.status==='fail');
      const strictFail=requiredCheckFailed||report.problems.length>0||report.missing.length>0||report.modified.length>0||!serviceOk;
      report.exitCode=strictFail?1:0;
    }
    await addLoginChecks(existingPlistText);
    return report;
  }
  if(action==='--open'||action==='--settings'||action==='--open-session'){
    if(!old||!report.serviceLoaded)throw new CliError(old?'service-unloaded':'service-not-installed','Service unavailable.');
    let openSessionId='';
    if(action==='--open-session'){
      const cand=String(flags[0]||'').trim();
      if(cand && /^[A-Za-z0-9._:-]{1,128}$/.test(cand)) openSessionId=cand;
    }
    ctl('kickstart',service);
    for(let i=0;i<50;i++){
      // A service that already runs is ready right away.
      if(i)await new Promise(r=>setTimeout(r,200));
      const d=JSON.parse(read(paths.daemonJson)||'{}');
      if(d.standalone && d.pid>1 && d.startUs && d.startUs===kernelProcessInfo(d.pid)?.startUs
        && new RegExp('pid = '+d.pid+'\\b').test(ctl('print',service).toString())){
        if(openSessionId){
          try{write(join(paths.runtimeDir,'open-target.json'),JSON.stringify({sessionId:openSessionId,ts:Date.now()}),0o600);}catch{}
        }
        process.kill(d.pid,action==='--settings'?'SIGURG':'SIGUSR2');return {requested:true};
      }
    }
    throw Error('Standalone service not ready.');
  }
  if(!transactional&&!remove&&wantPlugin&&plugin.ownership==='conflict')throw new CliError('plugin-conflict','Plugin conflict',{path:pluginLink});
  if(!old&&report.serviceLoaded)throw Error('LaunchAgent label in use');
  if(!remove){
    const buildCheck=ensureBuilt({pluginRoot,platform,verifyHelper,requireHost:true,requirements:buildReqs,skipAbiProbe:dryRun,probeAbi});
    if(buildCheck?.warnings?.length)report.warnings.push(...buildCheck.warnings);
  }
  let stoppedLegacyService=false;
  let wasLegacyResident=false;
  let nextPlist;
  try{
    await applyChanges();
  }catch(error){
    // Never restart the legacy writer alongside a replacement we failed to unload.
    if(error.rollback?.status==='blocked')throw error;
    if(report.migration?.migrated||existsSync(paths.migrationSentinel)){
      // Ensure migration.done is never left committed if we are about to restore 7.25.
      // With deferFinalize: true, .migration-tx.json is already on disk and sentinel was not yet written.
      const txPath=join(paths.root,'.migration-tx.json');
      try{
        if(existsSync(paths.migrationSentinel)&&report.migration?.migrated){
          renameSync(paths.migrationSentinel,txPath);
        }else if(report.migration?.migrated&&!existsSync(txPath)){
          writeFileSync(txPath,JSON.stringify({v:1,legacyDataDir:resolve(legacyDataDir)})+'\n',{mode:0o600});
        }
      }catch(cause){
        throw Object.assign(new AggregateError([error,cause],'Cannot re-arm legacy migration. Legacy service kept stopped.'),
          {rollback:{status:'blocked',restored:false,failures:['re-arm migration']}});
      }
    }
    if(stoppedLegacyService&&legacyAgent){
      if(!existsSync(legacyAgent)){
        error.rollback={attempted:true,status:'incomplete',restored:false,
          failures:[...(error.rollback?.failures||[]),'legacy plist missing']};
      }else{
        try{ctl('bootstrap',domain,legacyAgent);}
        catch{
          error.rollback={attempted:true,status:'incomplete',restored:false,
            failures:[...(error.rollback?.failures||[]),'restore legacy service']};
        }
      }
    }
    throw error;
  }

  // Informational checks run outside the installation and its rollback.
  if(action==='--install'&&!dryRun&&loginDetails&&env.TENSA_OFFLINE_INSTALL!=='1')await addLoginChecks(nextPlist);
  return report;

  async function applyChanges(){
    if(!dryRun&&needsMigration){
      const legacyPaths=getDataPaths(legacyDataDir,{home});
      const legacyExistingPlist=legacyAgent?read(legacyAgent)||'':'';
      wasLegacyResident=plistPolicy(legacyExistingPlist).keepAlive||
        readOptionalJson(join(legacyDataDir,'state','service.json'))?.keepAlive===true;
      const defaultStopLegacy=async ()=>{
        if(!legacyService)return;
        let legacyLoaded=false;
        try{ctl('print',legacyService);legacyLoaded=true;}catch{}
        if(!legacyLoaded)return;
        const legacyPid=launchPid(ctl,legacyService);
        let legacyFence;
        if(legacyPid){
          const legacyOwner=readOptionalJson(legacyPaths.daemonJson)||{};
          if(!matchesOwner(legacyOwner,legacyPid))throw Error('Cannot verify running legacy owner.');
          legacyFence=await drainOwner(legacyPaths,legacyOwner,ctl,legacyService,drainTimeout);
        }
        try{
          ctl('bootout',legacyService);
          stoppedLegacyService=true;
        }finally{legacyFence?.close();}
      };
      report.migration=await migrateLegacyToTensa({
        legacyDataDir,
        newDataDir:paths.root,
        canStop,
        stopLegacyService:stopLegacyService ? async ()=>{
          await stopLegacyService();
          stoppedLegacyService=true;
        } : defaultStopLegacy,
        home,
        deferFinalize:true
      });
      savedSettings=readOptionalJson(paths.settingsJson);
      config=geminiConfig(home,paths,{settings:savedSettings,node});
      const migratedManifestText=read(manifest);
      if(migratedManifestText!==null){
        old=migratedManifestText;
        const migratedPrior=JSON.parse(migratedManifestText);
        if(![label,LEGACY_LABEL].includes(migratedPrior.label))throw Error('Another service owns the manifest.');
        prior=reconcileMigratedPrior(migratedPrior);
      }else if(existsSync(marker)){
        const migratedMarkerText=read(marker);
        if(migratedMarkerText!==null){
          prior.files[marker]={edited:false,digest:hash(migratedMarkerText),original:null,originalHash:hash('')};
        }
      }
      const migratedBridgePath=config.args[0];
      if(migratedBridgePath&&!prior.files[migratedBridgePath]&&existsSync(migratedBridgePath)){
        const existingBridgeText=read(migratedBridgePath);
        if(typeof existingBridgeText==='string'&&/(?:mac-agent-host|AGY_SUBAGENTS|TENSA)/.test(existingBridgeText)){
          prior.files[migratedBridgePath]={edited:false,digest:hash(existingBridgeText),original:null,originalHash:hash('')};
        }
      }
      refreshClients();
      report.installed=!!old;
      mode=hostMode(savedSettings);
      keepResident=!noGeminiHost&&!!old&&mode==='auto'&&plistPolicy(read(agent)||'').keepAlive;
      resident=!noGeminiHost&&(geminiHost||mode==='builtin'||wasLegacyResident||keepResident);
      const previousL3=buildReqs.l3;
      buildReqs=residentBuildRequirements();
      if(!previousL3&&buildReqs.l3){
        ensureBuilt({pluginRoot,platform,verifyHelper,requireHost:true,requirements:buildReqs,skipAbiProbe:dryRun,probeAbi});
      }
    }
    // A matching string in someone else's config is insufficient proof.
    // Only adopt the exact file staged by this setup, including its inode,
    // contents and original backup. Keep the normal merge checks in force.
    const recovered=new Set();
    if(setup&&!old&&!needsMigration){
      for(const [path,item] of Object.entries(setup.written??{})){
        const st=lstatSync(path,{throwIfNoEntry:false});
        if(!st?.isFile()||st.dev!==item.dev||st.ino!==item.ino||st.nlink!==1||
           hash(read(path,true))!==item.meta?.digest)continue;
        const original=item.meta.original;
        if(original!==null&&(!isAbsolute(original)||dirname(dirname(original))!==paths.backupsDir||
            !/^install-[a-f0-9-]+$/.test(basename(dirname(original)))||!/^\d+$/.test(basename(original))||
            hash(read(original,true))!==item.meta.originalHash))throw new CliError('file-conflict','Backup changed',{path});
        prior.files[path]=item.meta;
        recovered.add(path);
      }
    }
    const files={}, batch=[], backup=join(paths.backupsDir,'install-'+randomUUID());
    let pluginChange;
    // Release transactions own the plugin snapshot and its rollback. A service
    // restart must leave a concurrently replaced plugin alone.
    if(wantPlugin&&!transactional){
      if(remove){
        if(plugin.ownership==='created')
          pluginChange={before:previousPlugin.target,next:null};
        delete state.antigravity;
      }else{
        const missing=plugin.ownership==='missing';
        if(missing)pluginChange={before:null,next:pluginRoot};
        state.antigravity=missing?{enabled:true,ownership:'created',target:pluginRoot}:{enabled:true,...plugin};
        report.configs.antigravity={...state.antigravity,exists:true,registered:true};
      }
    }
    // Current releases reconcile hooks in planIntegrations. Legacy upgraders call this manager instead.
    const resume=action==='--upgrade'&&!integrationsPlanned;
    const resumeHook=resume&&(priorHook?.suspendedForRollback||(priorHook&&state.claudeRewakeSuspended))&&isReadableFile(join(pluginRoot,'dist/claude-hook.mjs'));
    if(enableHook||disableHook||resumeHook||(remove&&priorHook)){
      if(resumeHook)planHooks(batch,backup,false,priorHook.stopHook,!priorHook.stopHook&&!!(priorRewake||state.claudeRewakeSuspended));
      else planHooks(batch,backup,remove||disableHook,flags.includes('--claude-stop-hook'));
      report.configs.claudeHook={registered:!!state.claudeHook,stopHook:!!state.claudeHook?.stopHook,wakes:!!state.claudeRewake};
    }
    const resumeCodex=resume&&priorCodex?.suspendedForRollback&&isReadableFile(join(pluginRoot,'dist/codex-hook.mjs'));
    if((remove&&priorCodex)||resumeCodex){
      planCodexHook(batch,backup,remove);
      report.configs.codexHook={registered:!!state.codexHook};
    }
    if(!integrationsPlanned)planState(batch,backup);
    const legacyHooks=transactional&&(resumeHook||resumeCodex)?batch.slice():[];
    if(pluginChange?.next&&!batch.some(item=>item.path===statePath))
      batch.push({path:statePath,before:oldState,copy:join(backup,'integrations')});
    const [bridgePath]=config.args, [endpointDir]=config.readOnlyPaths;
    const existingPlist=read(agent)||'';
    const owner=readOptionalJson(paths.daemonJson)||{};
    const wasResident=plistPolicy(existingPlist).keepAlive||readOptionalJson(marker)?.keepAlive===true||
      /^[ \t]*properties = .*\bkeepalive\b/im.test(launchState)||
      (owner.standalone&&existsSync(join(endpointDir,'endpoint.json')));
    const runningPid=report.serviceLoaded?parseLaunchPid(launchState):0;
    const wasRunning=runningPid>0;
    keepResident=!noGeminiHost&&!!old&&mode==='auto'&&plistPolicy(existingPlist).keepAlive;
    resident=!noGeminiHost&&(resident||keepResident);
    const hotUpgrade=action==='--upgrade' && wasResident && !!old;
    const verifyActiveUpgrade=transactional || (action==='--upgrade' && !!old && (wasResident || wasRunning));
    const deploy=(!remove&&resident)||hotUpgrade||!!prior.files[bridgePath];
    function checkBridgeDirs(){
      for(const dir of [paths.runtimeDir,endpointDir]){
        const st=lstatSync(dir,{throwIfNoEntry:false});
        if(st&&(!st.isDirectory()||(typeof process.getuid==='function'&&st.uid!==process.getuid())))throw Error('Unsafe bridge directory '+dir);
      }
    }
    function stage(path,next,kind,retire=remove){
      const snapshot=kind&&configSnapshots.get(path);
      let before=snapshot?.bytes??read(path,!!kind&&kind!=='codex');
      const prev=prior.files[path];
      let info={};
      if(kind && remove && force && before===null)return;
      if(kind){
        if(!overrideManaged&&force&&!selected.includes(kind)&&prev){
          files[path]=prev;
          return;
        }
        if(kind!=='codex'){
          try{
            before=decodeConfig(before,kind,path,t);
            parseClientConfig(before,false,kind,path,t);
          }
          catch(error){
            if(remove||!force||!selected.includes(kind)||error.code!=='config-json-invalid')throw error;
            if(!snapshot)throw Error('Configuration changed during install');
            if(originalConfigs[kind]!==path)throw new CliError('file-conflict','Unsafe symlink',{path:originalConfigs[kind]});
            const {result,...meta}=merge(null,kind,null,false,pluginRoot,false,t,node);
            files[path]={...meta,edited:false,digest:hash(result),original:null,originalHash:hash('')};
            batch.push({path,before,next:result,repair:kind,snapshot});
            return;
          }
        }
        const {result,migrated,...meta}=merge(before,kind,prev,remove,pluginRoot,overrideManaged,t,node);
        // Preserve unrelated edits byte-for-byte. Keep the old digest so that
        // uninstall still detects the edit and only removes our managed entry.
        if(!overrideManaged && !remove && !migrated && prev && isDeepStrictEqual(meta.entry,prev.entry,true) && meta.block===prev.block){
          files[path]=prev;
          return;
        }
        info=meta;next=result;
      }else if(path===bridgePath&&!retire&&before===next){
        // The built-in host also publishes this exact artifact on startup.
        files[path]={edited:false,digest:hash(next),original:null,originalHash:hash('')};
        if((statSync(path).mode&0o777)!==0o755)
          batch.push({path,before,next,copy:join(backup,String(batch.length))});
        return;
      }else if(path===bridgePath&&!retire&&before===null){
        // Recreate derived bridge artifact if the directory was externally pruned (e.g. legacy plugin_data cleanup).
      }else if(prev?before===null||hash(before)!==prev.digest:before!==null){
        if(!(overrideManaged&&prev))throw new CliError('file-conflict','File conflict '+path,{path});
      }
      // Never restore a whole original config after an upgrade has seen
      // unrelated edits, even if the upgraded file has not changed since.
      const edited=!!(kind && prev && (prev.edited || before===null || hash(before)!==prev.digest));
      if(retire && !edited) {
        // Nothing recorded and nothing on disk: a damaged installation still has to uninstall.
        next=prev?.original?read(prev.original):null;
        if(prev?.original && (next===null || hash(next)!==prev.originalHash))throw Error('Backup missing or changed');
      }
      const copy=join(backup,String(batch.length));
      if(!retire)files[path]={...info,edited,digest:hash(next),original:prev?prev.original:before===null?null:copy,originalHash:prev?prev.originalHash:hash(before||'')};
      if(!isDeepStrictEqual(next,before))batch.push({path,before,next,copy});
    }
    const skillClients = clients.filter(c => c !== 'claude-desktop');
    const universalSkillText = skillClients.length ? read(skillSource) : '';
    if (!remove && skillClients.length && (!universalSkillText || !universalSkillText.trim())) {
      throw Error(`Missing or empty universal skill source: ${skillSource}`);
    }
    nextPlist=servicePlist({home,label,dataDir:paths.root,existingPlist,settings:savedSettings,keepAlive:resident,pluginRoot,node});
    stage(agent,nextPlist);
    if(deploy){
      checkBridgeDirs();
      stage(bridgePath,remove?null:readFileSync(join(pluginRoot,'dist/mac-agent-bridge.mjs'),'utf8'));
      if(!remove)report.geminiMcp=config;
    }
    for(const c of clients){
      stage(configs[c],null,c);
      if(c!=='claude-desktop'){
        const legacySkillPath=join(home,c==='codex'?'.agents':'.claude','skills',legacyKey,'SKILL.md');
        if(!remove && prior.files[legacySkillPath])stage(legacySkillPath,null,null,true);
        stage(join(home,c==='codex'?'.agents':'.claude','skills',key,'SKILL.md'),remove?null:universalSkillText);
      }
    }
    const bundles=[], executables=new Set(), retiredAppFiles=new Set();
    for(const launcher of launchers){
      const app=join(home,'Applications',launcher.name+'.app');
      const executable=join(app,'Contents/MacOS',launcher.id);
      const plist=join(app,'Contents/Info.plist');
      const ownsLauncher=!!prior.files[executable];
      const retire=remove || launcher.legacy===true;
      if(!ownsLauncher && (retire || (!report.clients.length&&!auto)))continue;
      const resources=join(app,'Contents/Resources');
      bundles.push({app,executable,plist,ownsLauncher,retire,resources});
      executables.add(executable);
      for(const dir of [app,dirname(plist),dirname(executable),resources]){
        const st=lstatSync(dir,{throwIfNoEntry:false});
        if(st&&(!st.isDirectory()||(typeof process.getuid==='function'&&st.uid!==process.getuid())))throw Error('Unsafe launcher directory '+dir);
      }
      if(!ownsLauncher&&!recovered.has(plist)&&existsSync(app)){
        const contents=dirname(plist);
        const safeTemp=name=>{
          if(!/^Info\.plist\.[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(name))return false;
          const path=join(contents,name), st=lstatSync(path);
          return st.isFile()&&st.nlink===1&&st.uid===process.getuid()&&st.size<=65536&&
            launcherPlist(pluginRoot,node).startsWith(read(path));
        };
        if(setup?.phase!=='writing'||old||needsMigration||retire||
          readdirSync(app).some(name=>name!=='Contents')||
          (existsSync(contents)&&readdirSync(contents).some(name=>
            ['MacOS','Resources'].includes(name)?readdirSync(join(contents,name)).length:!safeTemp(name))))
          throw Error('Unmanaged launcher '+app);
      }
      stage(plist,retire?null:launcherPlist(pluginRoot,node),null,retire);
      stage(executable,retire?null:readFileSync(resolveLauncherBinaryPath(pluginRoot)),null,retire);
      if(launcher.legacy){
        const legacyIcon=join(resources,'Subagents.icns');
        if(prior.files[legacyIcon])stage(legacyIcon,null,null,true);
        if(!remove)for(const path of [plist,executable,legacyIcon])retiredAppFiles.add(path);
      }else{
        stage(join(resources,'Tensa.icns'),remove?null:readFileSync(resolveLauncherIconPath(pluginRoot)));
      }
    }
    stage(marker,json(resident?{label,keepAlive:true}:{label}));
    const changedAt={...prior.clientsChangedAt};
    const now=Date.now();
    const changed=path=>recovered.has(path)||batch.some(item=>item.path===path);
    for(const client of clients)if(changed(configs[client]))changedAt[client]=now;
    if(changed(settingsPath))changedAt.claude=now;
    if(changed(codexPath))changedAt.codex=now;
    if(pluginChange||(!old&&setup?.pluginCreated&&plugin.ownership==='created'))changedAt.antigravity=now;
    const firstInstalledAt=prior.firstInstalledAt??(setup&&!old&&!needsMigration?now:undefined);
    let runtime;
    if(!remove){
      let real;
      try{real=realpathSync(node);}catch{throw new CliError('runtime-missing','Missing runtime',{path:node});}
      const managed=real===managedNodePath(existsSync(home)?realpathSync(home):home);
      if(basename(real)!=='node'||!isExecutable(real))throw new CliError('runtime-missing','Missing runtime',{path:node});
      const version=real===realpathSync(process.execPath)?process.versions.node:
        execFileSync(real,['-p','process.versions.node'],{encoding:'utf8',timeout:5000}).trim();
      runtime={kind:managed?'managed':'external',node:managed?real:node,version};
    }
    const record=remove?null:json({label,clients,files,runtime,firstInstalledAt,clientsChangedAt:changedAt});
    if(record!==old)batch.push({path:manifest,before:old,next:record,copy:join(backup,'manifest')});
    const legacySubagentsApp=join(home,'Applications','Subagents.app');
    const legacySubagentsPlist=join(legacySubagentsApp,'Contents/Info.plist');
    const legacySubagentsExec=join(legacySubagentsApp,'Contents/MacOS/Subagents');
    const legacySubagentsIcon=join(legacySubagentsApp,'Contents/Resources/Subagents.icns');
    const hasUnmanagedLegacySubagentsApp=!remove && !prior.files[legacySubagentsExec] && existsSync(legacySubagentsPlist) &&
      (() => { try { return String(read(legacySubagentsPlist)||'').includes('local.agy-subagents.launcher'); } catch { return false; } })();
    const cliSource=join(pluginRoot,'bin','tensa.mjs');
    const cliLinkStat=lstatSync(cliLink,{throwIfNoEntry:false});
    const cliConflict=cliLinkStat&&!ownsCli();
    const cliNeedsLink=!transactional&&!remove&&existsSync(cliSource)&&
      (!cliLinkStat||(!cliConflict&&readlinkSync(cliLink)!==cliSource));
    if(cliConflict)report.warnings.push(t`已保留外部命令 ${cliLink}`);
    report.changes=batch.map(x=>x.path);
    if(pluginChange)report.changes.push(pluginLink);
    if(!remove&&legacyAgent&&existsSync(legacyAgent))report.changes.push(legacyAgent);
    if(hasUnmanagedLegacySubagentsApp)report.changes.push(legacySubagentsApp);
    if(cliNeedsLink||(remove&&ownsCli()))report.changes.push(cliLink);
    if(dryRun)return;
    if(action==='--install'){
      report.restartApps=clients.filter(c=>changed(configs[c]));
      if(report.changes.includes(settingsPath)&&!report.restartApps.includes('claude'))report.restartApps.push('claude');
      if(pluginChange)report.restartApps.push('antigravity');
      report.geminiAccessibility=Boolean((resident&&!wasResident)||(!old&&(report.paths.Gemini||report.paths.geminiLauncher)));
    }
    const hasTransition=typeof beforeServiceStart==='function';
    const reload=transactional||hasTransition||remove||hotUpgrade||batch.some(x=>x.path===agent);
    const buildId=!remove&&(verifyActiveUpgrade||resident)?(readOptionalJson(join(pluginRoot,'dist/build-manifest.json'))?.buildId??null):null;
    function verifyBridge(){
      checkBridgeDirs();
      const content=read(bridgePath);
      if(content===null||hash(content)!==files[bridgePath].digest)
        throw Error('Stable bridge changed during startup.');
      if((statSync(bridgePath).mode&0o777)!==0o755)chmodSync(bridgePath,0o755);
    }
    const fileMode=path=>path===bridgePath?0o755:executables.has(path)?0o700:0o600;
    let stoppedRunning=false;
    async function bootstrap(retry){
      for(let n=0;;n++){
        try{ctl('bootstrap',domain,agent);return;}
        catch(err){
          if(!retry||n>=15)throw err;
          await delay(bootstrapRetryDelayMs);
        }
      }
    }
    function tidyLauncher({app,plist,executable,resources}){
      for(const dir of [dirname(executable),resources,dirname(plist),app].filter(Boolean)){
        try{rmdirSync(dir);}catch{} // never remove user additions
      }
    }
    const applied=[];
    let pluginApplied=false,pluginIdentity;
    let unloaded=false,loaded=false,fence,linked=false;
    const oldCli=cliNeedsLink&&cliLinkStat&&!cliConflict?readlinkSync(cliLink):null;
    try{
      for(const item of batch)if(item.before!==null){
        item.mode=item.snapshot?.mode??(statSync(item.path).mode&0o777);
        if(!item.repair)write(item.copy,item.before);
      }
      if((transactional||hotUpgrade)&&!report.serviceLoaded&&matchesOwner(owner,owner.pid))
        throw Error('Cannot verify running LaunchAgent. Retry after startup.');
      if((reload||action==='--upgrade')&&report.serviceLoaded){
        const pid=launchPid(ctl,service);
        if((pid&&!matchesOwner(owner,pid)) || (!pid&&matchesOwner(owner,owner.pid)))
          throw Error('Cannot verify running owner. Retry after startup.');
        if(pid){
          fence=await drainOwner(paths,owner,ctl,service,drainTimeout);
          stoppedRunning=true;
        }
      }
      if(hasTransition)fence??=acquireIdleOwnerLock(paths);
      if(reload&&report.serviceLoaded){ctl('bootout',service);unloaded=true;}
      if(deploy&&!remove){
        checkBridgeDirs();
        mkdirSync(endpointDir,{recursive:true,mode:0o700});
        chmodSync(endpointDir,0o700);
      }
      if(setup&&!old){
        setup.phase='writing';
        setup.selected=selected;
        setup.written??={};
        atomicJson(intentPath,setup);
      }
      function applyItem(item){
        function checkUnchanged(){
          if(item.repair)return checkSnapshot(item.path,item.snapshot);
          if(isDeepStrictEqual(read(item.path),item.before))return;
          const client=Object.values(configs).includes(item.path)||item.path===settingsPath||item.path===codexPath;
          if(client)throw new CliError('config-changed','Configuration changed during install',{path:item.path});
          throw new CliError('file-conflict','File changed during install',{path:item.path});
        }
        checkUnchanged();
        if(item.repair){
          const backupPath=backupCorrupted(item.path,item.snapshot);
          item.originalBytes=item.snapshot.bytes;
          (report.repairedConfigs??=[]).push({client:item.repair,path:item.path,backupPath});
          report.warnings.push(t`${item.repair} 损坏配置已备份至 ${backupPath}`);
        }
        write(item.path,item.next,fileMode(item.path),temp=>{
          if(setup&&!old&&files[item.path]){
            const {dev,ino}=lstatSync(temp);
            setup.written[item.path]={dev,ino,meta:files[item.path]};
            atomicJson(intentPath,setup);
          }
          checkUnchanged();
        });
        applied.push(item);
      }
      if(pluginChange){
        changePluginLink(pluginLink,pluginChange.before,pluginChange.next,plugin);
        pluginApplied=true;
        if(pluginChange.next){
          pluginIdentity=lstatSync(pluginLink);
          if(setup&&!old){
            setup.pluginCreated={dev:pluginIdentity.dev,ino:pluginIdentity.ino,target:pluginRoot,enabled:true,ownership:'created'};
            atomicJson(intentPath,setup);
          }
          state.antigravity.dev=pluginIdentity.dev;
          state.antigravity.ino=pluginIdentity.ino;
          batch.find(item=>item.path===statePath).next=json(state);
        }
      }
      for(const item of batch)if(!retiredAppFiles.has(item.path)&&!legacyHooks.includes(item))applyItem(item);
      if(hasTransition)await beforeServiceStart();
      if(legacyHooks.length){
        // The legacy updater just wrote db-applied. Journal our additions after that write, before changing any hook.
        const tx=JSON.parse(read(join(tensaHome,'transaction.json')));
        if(tx?.phase!=='db-applied')throw Error('Missing upgrade journal for hook restoration');
        tx.integrationFiles??=[];
        for(const {path,before,next} of legacyHooks)tx.integrationFiles.push({path,before,next});
        writeTransaction(tensaHome,tx);
        for(const item of legacyHooks)applyItem(item);
      }
      fence?.close(); fence=null;
      if(!remove&&(!report.serviceLoaded||reload)){
        await bootstrap(unloaded);
        loaded=true;
        // On a fresh install launchd may still be scheduling the first spawn.
        // Wait when it reports a start, and always require health for active upgrades.
        if(verifyActiveUpgrade || (resident && /^[ \t]*(?:pid|state) = /m.test(String(ctl('print',service))))){
          if(!resident)ctl('kickstart',service);
          const h=await waitForOwner({paths,ctl,service,previous:owner,buildId,timeout:readyTimeout});
          report.runtime={ownerEpoch:h.ownerEpoch,buildId:h.buildId};
        }
      }else if(!remove&&report.serviceLoaded&&stoppedRunning){
        ctl('kickstart',service);
        if(verifyActiveUpgrade){
          const h=await waitForOwner({paths,ctl,service,previous:owner,buildId,timeout:readyTimeout});
          report.runtime={ownerEpoch:h.ownerEpoch,buildId:h.buildId};
        }
      }
      if(deploy&&!remove)verifyBridge();
      if(cliNeedsLink){
        mkdirSync(dirname(cliLink),{recursive:true,mode:0o755});
        const latest=lstatSync(cliLink,{throwIfNoEntry:false});
        if(latest?.ino!==cliLinkStat?.ino||latest?.dev!==cliLinkStat?.dev)throw Error('CLI changed during install');
        replaceLink(cliLink,cliSource);
        linked=true;
      }else if(remove&&ownsCli())unlinkSync(cliLink);
      if(!remove&&legacyService&&legacyAgent&&existsSync(legacyAgent)){
        let legacyLoaded=false;
        try{ctl('print',legacyService);legacyLoaded=true;}catch{}
        if(legacyLoaded){
          ctl('bootout',legacyService);
          stoppedLegacyService=true;
        }
        if(!stoppedLegacyService)report.warnings.push(t`未确认旧服务已卸载，保留 ${legacyAgent}`);
      }
      if(report.migration?.pendingFinalize){
        finalizeLegacyMigration(report.migration.pendingFinalize);
        delete report.migration.pendingFinalize;
      }
      for(const item of batch)if(retiredAppFiles.has(item.path))applyItem(item);
      if(stoppedLegacyService&&legacyAgent&&existsSync(legacyAgent)){
        try{
          if(lstatSync(legacyAgent).isFile())unlinkSync(legacyAgent);
        }catch{report.warnings.push(t`保留旧服务清单 ${legacyAgent}`);}
      }
      for(const bundle of bundles)if(bundle.retire)tidyLauncher(bundle);
      if(hasUnmanagedLegacySubagentsApp){
        for(const f of [legacySubagentsPlist,legacySubagentsExec,legacySubagentsIcon]){
          try{
            const st=lstatSync(f,{throwIfNoEntry:false});
            if(st&&st.isFile()&&!st.isSymbolicLink())unlinkSync(f);
          }catch{}
        }
        tidyLauncher({
          app:legacySubagentsApp,
          plist:legacySubagentsPlist,
          executable:legacySubagentsExec,
          resources:join(legacySubagentsApp,'Contents/Resources')
        });
      }
      if(overrideManaged&&batch.some(item=>item.before!==null))report.backupDir=backup;
      report.installed=!remove;report.serviceLoaded=!remove;
    }catch(e){
      const failures=[];
      if(linked){
        try{
          if(readlinkSync(cliLink)!==cliSource)throw Error();
          replaceLink(cliLink,oldCli);
        }catch{failures.push(cliLink);}
      }
      if(overrideManaged&&batch.some(item=>item.before!==null))e.backupDir=backup;
      const failedOwner=loaded||stoppedRunning?readOptionalJson(paths.daemonJson):null;
      if(loaded){
        try{ctl('bootout',service);}
        catch{
          const blocked=Error(e.message+' Rollback blocked: could not unload the new service.',{cause:e});
          blocked.rollback={attempted:true,status:'blocked',restored:false,failures:['unload new service']};
          throw blocked;
        }
      }else if(stoppedRunning&&report.serviceLoaded){
        const runningPid=launchPid(ctl,service);
        if(runningPid&&failedOwner&&matchesOwner(failedOwner,runningPid)){
          try{
            const stopFence=await drainOwner(paths,failedOwner,ctl,service,drainTimeout);
            stopFence?.close();
          }catch{
            try{
              process.kill(runningPid,'SIGTERM');
              for(let i=0;i<50&&launchPid(ctl,service)===runningPid;i++)await delay(100);
            }catch{}
            if(launchPid(ctl,service)===runningPid){
              const blocked=Error(e.message+' Rollback blocked: could not stop the failed replacement service.',{cause:e});
              blocked.rollback={attempted:true,status:'blocked',restored:false,failures:['stop failed replacement service']};
              throw blocked;
            }
          }
        }
      }
      if(pluginApplied){
        try{changePluginLink(pluginLink,pluginChange.next,pluginChange.before,pluginIdentity);}
        catch{failures.push(pluginLink);}
      }
      for(const x of applied.reverse()){
        try{
          if(!isDeepStrictEqual(read(x.path),x.next))throw Error();
          write(x.path,x.originalBytes??x.before,x.mode??fileMode(x.path));
        }catch{failures.push(x.path);}
      }
      for(const bundle of bundles){
        if(!bundle.ownsLauncher&&applied.some(x=>x.path===bundle.plist))tidyLauncher(bundle);
      }
      fence?.close();
      if(!transactional&&unloaded){
        try{
          await bootstrap(true);
          if(stoppedRunning&&!plistPolicy(existingPlist).keepAlive)ctl('kickstart',service);
          if(stoppedRunning&&verifyActiveUpgrade){
            await waitForOwner({paths,ctl,service,previous:failedOwner||owner,buildId:owner.buildId,timeout:readyTimeout});
          }
        }catch{failures.push('restore service');}
      }else if(!transactional&&stoppedRunning&&report.serviceLoaded){
        try{
          ctl('kickstart',service);
          if(verifyActiveUpgrade){
            await waitForOwner({paths,ctl,service,previous:failedOwner||owner,buildId:owner.buildId,timeout:readyTimeout});
          }
        }catch{failures.push('restart service');}
      }
      if(failures.length){
        const inc=Error(e.message+' Rollback incomplete: '+failures.join(', '),{cause:e});
        inc.rollback={attempted:true,status:'incomplete',restored:false,failures};
        throw inc;
      }
      e.rollback={attempted:true,status:'rolled-back',restored:true,failures:[]};
      throw e;
    }
  }
}
