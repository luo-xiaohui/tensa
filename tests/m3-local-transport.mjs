// Keep real listeners where available. On restricted runners, attach the same
// HTTP and proxy handlers to paired streams, replacing only the peer handshake.
import http from 'node:http';
import net from 'node:net';
import { duplexPair } from 'node:stream';
import { writeFileSync } from 'node:fs';

export function localTransport(t) {
  const servers = new Map();
  async function start(daemon) {
    const httpStart = daemon._startHttpServer.bind(daemon);
    const udsStart = daemon._startUdsServer.bind(daemon);
    daemon._startHttpServer = async () => {
      try { await httpStart(); } catch (err) {
        if (err.code !== 'EPERM') throw err;
        t.diagnostic('Loopback unavailable: using paired HTTP streams');
        daemon.boundPort = 41700 + servers.size;
        servers.set(daemon.boundPort, daemon.httpServer);
      }
    };
    daemon._startUdsServer = async () => {
      try { await udsStart(); } catch (err) {
        if (err.code !== 'EPERM') throw err;
        t.diagnostic('Unix listener unavailable: using paired proxy streams with test peer');
        const path = daemon.paths.daemonSock;
        writeFileSync(path,'',{flag:'wx'});
        const processMessage = daemon._processUdsMessage.bind(daemon);
        t.mock.method(daemon,'_processUdsMessage',async (msg,ctx) => {
          if (msg.type !== 'hello') return processMessage(msg,ctx);
          ctx.setAuthenticated({role:'sidecar-proxy',hostKind:'antigravity',ownerKey:''});
          ctx.sendLine({type:'hello_ack',ok:true,capabilities:{memoryIsolationV1:true,handoffV1:true,verificationV1:true}});
        });
        const connect = net.createConnection;
        t.mock.method(net,'createConnection',(...args) => {
          if (args[0] !== path) return connect(...args);
          const [client,server] = duplexPair();
          client.setTimeout = (ms,fn) => {
            const timer = setTimeout(fn,ms);
            client.once('close',() => clearTimeout(timer));
          };
          server.on('end',() => server.end());
          daemon.udsServer.emit('connection',server);
          queueMicrotask(() => client.emit('connect'));
          return client;
        });
      }
    };
    return daemon.start();
  }
  function request(options,callback) {
    const listener = servers.get(options.port);
    if (!listener) return http.request(options,callback);
    const [client,server] = duplexPair();
    listener.emit('connection',server);
    return http.request({...options, createConnection:() => client},callback);
  }
  function fetch(url,options = {}) {
    const { port,pathname } = new URL(url);
    if (!servers.has(Number(port))) return globalThis.fetch(url,options);
    return new Promise((resolve,reject) => {
      const req = request({...options,hostname:'127.0.0.1',port:Number(port),path:pathname},res => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data',chunk => { body += chunk; });
        res.on('end',() => resolve(new Response(body,{status:res.statusCode})));
      });
      req.on('error',reject);
      req.end(options.body);
    });
  }
  return { start,request,fetch };
}
