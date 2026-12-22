// Structured error type for actionable mac-agent-host tool errors.

export class ToolError extends Error {
  constructor(message, options = {}) {
    super(String(message), options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'ToolError';
    if (options.code !== undefined) {
      this.code = options.code;
    }
  }
}

export function isToolError(value) {
  return value instanceof ToolError || value?.name === 'ToolError';
}
