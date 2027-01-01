// Keep transport reconnects separate from the first successful subscription.
// A late "ready" must never cancel detail RPCs started during first render.
export class UiPushHub {
  constructor(store){this.store=store;}
  ready({refresh=true}={}){
    if(this.started)this.store.reconnect(crypto.randomUUID());
    else if(refresh)void this.store.refreshSessions().catch(()=>{});
    this.started=true;
    this.store.handlePush({kind:'connection',ready:true});
  }
  accept(items){
    for(const message of items)this.store.handlePush(message);
    if(items.some(x=>x.kind==='run_status'||x.kind==='sessions_changed')&&!this.timer){
      this.timer=setTimeout(()=>{
        this.timer=null;
        void this.store.refreshSessions().catch(()=>{});
      },180);
    }
  }
  disconnected(){this.store.handlePush({kind:'connection',ready:false});}
  dispose(){clearTimeout(this.timer);}
}
