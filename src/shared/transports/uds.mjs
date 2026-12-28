import { DaemonUdsClient } from '../service-client.mjs';

// Pin requests to the authenticated connection. Callers own reconnects and deadlines.
export function createUdsTransport(paths, options = {}) {
  const client = new DaemonUdsClient(paths, options);
  let connection;
  return {
    async connect() {
      connection = await client.connect();
      const { role, capabilities, epoch } = connection;
      if (options.role && role !== options.role) {
        client.close();
        throw Object.assign(new Error('Unexpected daemon role.'), { code: 'peer-denied' });
      }
      return { role, capabilities, epoch };
    },
    request(method, params, opts) {
      return client.request(connection, method, params, opts);
    },
    close() { client.close(); }
  };
}
