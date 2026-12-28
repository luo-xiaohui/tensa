import { DaemonUdsClient } from '../shared/service-client.mjs';
import { BUILD_ID } from '../shared/release.mjs';
import { CdpHostBridge } from './cdp-bridge.mjs';
import { spaceRpcTimeout } from './ui-router.mjs';
import { WakeupManager } from './wakeup.mjs';

const fault = (code, message) => Object.assign(new Error(message), {code});
const uncertain = () => fault('delivery-unknown','Wake acknowledgement lost. Check task results.');
const keyOf = batch => JSON.stringify([batch.batchId, batch.generation]);

// A single registered sidecar holds the UI lease for this owner epoch.
// Only authenticated sidecar sockets enter this registry.
export class HostRegistry {
  constructor(daemon) {
    this.daemon = daemon;
    this.pending = new Map();
  }
  attached() {
    return !!this.leader && Date.now() - this.leader.seen <= 16000 && !this.leader.socket.destroyed;
  }
  available() { return this.attached() && this.leader.wake === true; }
  readiness() {
    const attached = this.attached();
    return {
      sidecar: attached,
      nativePanel: attached && this.leader.cdp?.attachedTargets > 0,
      nativeWake: this.available()
    };
  }
  release(socket) {
    if (this.leader?.socket !== socket) return;
    this.leader = null;
    for (const { finish } of [...this.pending.values()]) finish(uncertain());
  }
  register(ctx, params) {
    if (this.leader && Date.now() - this.leader.seen > 16000) {
      const old = this.leader.socket;
      this.release(old);
      old.destroy();
    }
    if (!this.leader) {
      this.leader = {socket:ctx.socket, send:ctx.sendLine};
      ctx.socket.once('close', () => this.release(ctx.socket));
    }
    const leader = this.leader.socket === ctx.socket;
    if (leader) Object.assign(this.leader, { wake: params.wake === true, seen: Date.now(), cdp: params.cdp, buildId: typeof params.buildId === 'string' ? params.buildId : '' });
    return { leader, epoch: this.daemon.ownerEpoch, buildId: BUILD_ID };
  }
  ack(ctx, params) {
    const entry = this.pending.get(keyOf(params));
    if (!entry || this.leader?.socket !== ctx.socket || params.epoch !== this.daemon.ownerEpoch) return {accepted:false};
    entry.finish(params.status === 'ok' ? null : params.status === 'not-sent'
      ? fault('wake-not-sent','Sidecar could not start delivery') : uncertain());
    return {accepted:true};
  }
  dispatch(batch, ready, pendingCount) {
    // No message has crossed the socket. A brief restart may end before the retry budget expires.
    if (!this.available()) throw fault('wake-not-sent','No active sidecar');
    const {batchId,generation,mode,ownerConversationId} = batch;
    const key = keyOf(batch);
    if (this.pending.has(key)) throw uncertain();
    return new Promise((resolve,reject) => {
      const finish = err => {
        clearTimeout(timer);
        this.pending.delete(key);
        if (err) reject(err); else resolve();
      };
      const timer = setTimeout(() => finish(uncertain()), 18_000);
      this.pending.set(key,{finish});
      this.leader.send({type:'host_push',method:'wake.dispatch',epoch:this.daemon.ownerEpoch,
        batch:{batchId,generation,mode,ownerConversationId},ready,pendingCount});
    });
  }
}

// This process alone has access to the Antigravity control environment.
export class SidecarLink {
  constructor(d) {
    this.d = d;
    this.localWake = new WakeupManager({paths:d.paths});
    this.receipts = new Map();
    this.client = new DaemonUdsClient(d.paths,{
      onPush: (m,state) => void this.push(m,state).catch(() => state.sock.destroy()),
      onClose: () => { void this.detach(); }
    });
  }
  start() {
    this.timer = setInterval(() => void this.tick(), 3000);
    void this.tick();
  }
  async detach() {
    const bridge = this.d.cdpBridge;
    this.d.cdpBridge = null;
    this.current = null;
    if (!bridge) return;
    await bridge._evalOnAll(JSON.stringify({kind:'connection',ready:false})).catch(() => {});
    await bridge.stop();
  }
  async tick() {
    if (this.running || this.d.stopping) return;
    this.running = true;
    try {
      const state = await this.client._ensureConnected();
      const res = await this.client.request(state, this.current ? 'host.heartbeat':'host.register',
        {wake:this.localWake.isPushCapable(),cdp:this.d.cdpBridge?.getStatusSummary(),buildId:BUILD_ID}, {timeout:5500});
      if (this.d.stopping || state !== this.client.conn || state.epoch !== res.epoch) return;
      this.d.ownerEpoch = res.epoch;
      if (!res.leader) return await this.detach();
      if (this.current === state) return;
      this.current = state;
      if (this.d.enableCdpBridge) {
        const remote = (method,p) => {
          const timeout = method === 'ui.rpc' && (spaceRpcTimeout(p) ??
            (p?.method === 'gemini.space.status' ? 10_000 :
              p?.method === 'workspaces.pickDirectory' ? 305000 :
              p?.method?.startsWith?.('storage.') ? 180000 : undefined));
          return this.client.request(state, method, p, timeout ? { timeout } : undefined);
        };
        const bridge = new CdpHostBridge({remote, dataDir:this.d.paths.root, excludePort:this.d.boundPort,
          issueEmbedTicket: opts => this.d._issueConsoleTicket({path:'/embed',...opts}),
          navigateNativeUi: nav => this.d.navigateNativeUi(nav),
          orchestrator:{activeRuns:{size:0}, list:params=>remote('ui.rpc',{method:'sessions.list',params})}});
        this.d.cdpBridge = bridge;
        await this.client.request(state,'ui.subscribe',{});
        if (state === this.current && !this.d.stopping) bridge.start();
      }
    } catch {
      this.client.conn?.sock.destroy();
      await this.detach();
    } finally { this.running = false; }
  }
  async push(msg,state) {
    if (this.client.conn !== state || msg.epoch !== state.epoch) return;
    if (msg.method === 'ui.events') {
      for (const ev of msg.items) this.d.cdpBridge?._onBusMessage(ev);
      return;
    }
    if (msg.method === 'ui.refresh') { this.d.cdpBridge?.scheduleSnapshotPush(); return; }
    if (msg.method !== 'wake.dispatch') return;
    const key = keyOf(msg.batch);
    if (!this.receipts.has(key)) {
      const delivery = this.localWake._dispatchPush(msg.batch,msg.ready,msg.pendingCount)
        .then(() => 'ok', e => ['ENOENT','EACCES','native-push-unavailable'].includes(e.code) ? 'not-sent' : 'unknown');
      this.receipts.set(key,delivery);
      if (this.receipts.size > 512) this.receipts.delete(this.receipts.keys().next().value);
    }
    const status = await this.receipts.get(key);
    if (status === 'not-sent') this.receipts.delete(key);
    await this.client.request(state,'wake.ack',{epoch:state.epoch,batchId:msg.batch.batchId,generation:msg.batch.generation,status});
  }
  async stop() {
    clearInterval(this.timer);
    await this.detach();
    this.client.close();
  }
}
