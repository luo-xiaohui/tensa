export const LEGACY = '2024-11-05';
export const MARCH = '2025-03-26';
export const HTTP_VERSIONS = Object.freeze([MARCH, '2025-06-18', '2025-11-25']);
export const MAX_REQUEST = 8 * 1024 * 1024;
export const MAX_RESPONSE = 24 * 1024 * 1024;

export function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

export function isRequest(value) {
  return value?.jsonrpc === '2.0' && typeof value.method === 'string' &&
    (value.id === undefined || typeof value.id === 'string' || Number.isSafeInteger(value.id)) &&
    (value.params === undefined || (value.params !== null && typeof value.params === 'object'));
}

export function initializeResult(protocolVersion, serverInfo, capabilities) {
  return {
    protocolVersion,
    serverInfo: serverInfo ?? { name: 'mac-agent-host', version: '1' },
    capabilities: capabilities ?? { tools: {} }
  };
}

// The host supplies dispatch(method, params, context) and returns the MCP result.
export async function handleMessage(message, dispatch, context) {
  if (!isRequest(message)) return rpcError(null, -32600, 'Invalid Request');
  const { id, method, params = {} } = message;
  const notification = id === undefined;
  try {
    if (method === 'initialize') return rpcError(id, -32600, 'Expected a standalone initialize');
    if (method === 'notifications/initialized') {
      context.session.initialized = true;
      return null;
    }
    let result;
    if (method === 'ping') result = {};
    else if (dispatch) result = await dispatch(method, params, { ...context, id });
    else if (method === 'tools/list') result = { tools: [] };
    if (notification) return null;
    if (result === undefined) return rpcError(id, -32601, 'Method not found');
    return { jsonrpc: '2.0', id, result };
  } catch (error) {
    if (notification) return null;
    return Number.isInteger(error?.code)
      ? rpcError(id, error.code, error.message) : rpcError(id, -32603, 'Internal error');
  }
}
