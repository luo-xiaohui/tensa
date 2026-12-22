// Tool schemas, MCP annotations, and strict argument validation for all 18 host tools.
// Consumes the unified tool catalog and capabilities from ../shared/host-contract.mjs.

import { ALL_HOST_TOOL_NAMES, HOST_TOOL_CATALOG } from '../shared/host-contract.mjs';
import { ToolError } from './errors.mjs';

export const READ_ONLY = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false
});

export const SAFE_ACTION = Object.freeze({
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false
});

export const SAFE_IDEMPOTENT = Object.freeze({
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false
});

export const DESTRUCTIVE_LOCAL = Object.freeze({
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: false
});

export const DESTRUCTIVE_OPEN = Object.freeze({
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true
});

export const ANNOTATION_SETS = Object.freeze({
  READ_ONLY,
  SAFE_ACTION,
  SAFE_IDEMPOTENT,
  DESTRUCTIVE_LOCAL,
  DESTRUCTIVE_OPEN
});

function stringSchema(defaultValue = undefined, { enumValues = undefined } = {}) {
  const schema = { type: 'string' };
  if (defaultValue !== undefined) schema.default = defaultValue;
  if (enumValues !== undefined) schema.enum = Object.freeze([...enumValues]);
  return Object.freeze(schema);
}

function integerSchema(defaultValue = undefined, { minimum = 1, maximum = undefined } = {}) {
  const schema = { type: 'integer', minimum };
  if (defaultValue !== undefined) schema.default = defaultValue;
  if (maximum !== undefined) schema.maximum = maximum;
  return Object.freeze(schema);
}

function booleanSchema(defaultValue) {
  return Object.freeze({ type: 'boolean', default: defaultValue });
}

const RUN_TOKEN_SCHEMA = Object.freeze({
  type: 'string',
  description:
    'Authorized subagent run token from TASK.md Metadata. MUST be passed on every tool call ' +
    'during a subagent task for authorization and run attribution; omit for interactive sessions.'
});

function defineTool(name, description, properties, required = [], annotations = READ_ONLY) {
  if (!Object.hasOwn(HOST_TOOL_CATALOG, name)) {
    throw new Error(`Tool "${name}" is not declared in HOST_TOOL_CATALOG.`);
  }
  const mergedProperties = Object.freeze({
    ...properties,
    _run_token: { ...RUN_TOKEN_SCHEMA }
  });
  return Object.freeze({
    name,
    description,
    inputSchema: Object.freeze({
      type: 'object',
      properties: mergedProperties,
      required: Object.freeze([...required]),
      additionalProperties: false
    }),
    annotations
  });
}

const SHELL_ARGS = {
  command: stringSchema(),
  cwd: stringSchema(),
  use_proxy: booleanSchema(false),
  env: Object.freeze({ type: 'object', additionalProperties: stringSchema() })
};

const DELIVERY_SHARED = {
  handoff_nonce: stringSchema()
};

const RAW_TOOLS = [
  defineTool(
    'run_shell',
    'Run a zsh command as the logged-in Mac user outside the Gemini subprocess sandbox. Use job_start for long commands.',
    { ...SHELL_ARGS, timeout_sec: integerSchema(60, { maximum: 300 }) },
    ['command'],
    SAFE_ACTION
  ),
  defineTool(
    'job_start',
    'Start a zsh command in the background on the Mac.',
    { ...SHELL_ARGS, label: stringSchema('') },
    ['command'],
    SAFE_ACTION
  ),
  defineTool(
    'job_status',
    "Read a background job's state and recent output.",
    { job_id: stringSchema(), tail_lines: integerSchema(80) },
    ['job_id'],
    READ_ONLY
  ),
  defineTool(
    'job_kill',
    "Terminate a tracked background job's process group.",
    { job_id: stringSchema() },
    ['job_id'],
    DESTRUCTIVE_LOCAL
  ),
  defineTool(
    'job_list',
    'List the most recent background jobs.',
    { limit: integerSchema(20) },
    [],
    READ_ONLY
  ),
  defineTool(
    'fs_read',
    'Read UTF-8 text and return numbered lines. Lines are one-based and inclusive. .png/.jpg/.jpeg/.webp/.gif files return MCP image content plus metadata.',
    { path: stringSchema(), start_line: integerSchema(1), end_line: integerSchema() },
    ['path'],
    READ_ONLY
  ),
  defineTool(
    'fs_write',
    'Write UTF-8 text atomically on the Mac, replacing the destination by default.',
    {
      path: stringSchema(),
      content: stringSchema(),
      overwrite: booleanSchema(true),
      create_dirs: booleanSchema(true)
    },
    ['path', 'content'],
    SAFE_IDEMPOTENT
  ),
  defineTool(
    'fs_edit',
    'Atomically replace exact text in a UTF-8 file.',
    {
      path: stringSchema(),
      old_text: stringSchema(),
      new_text: stringSchema(),
      replace_all: booleanSchema(false)
    },
    ['path', 'old_text', 'new_text'],
    SAFE_ACTION
  ),
  defineTool(
    'fs_list',
    'List directory entries with file types, sizes and modification times.',
    { path: stringSchema(), max_entries: integerSchema(200), include_hidden: booleanSchema(true) },
    ['path'],
    READ_ONLY
  ),
  defineTool(
    'fs_search',
    'Search literal fixed-string text within a file or directory (read-only, no symlinks, exit 1 normalized to ok with empty matches).',
    {
      path: stringSchema(),
      query: stringSchema(),
      case_sensitive: booleanSchema(false),
      glob: stringSchema(),
      max_results: integerSchema(100, { maximum: 500 }),
      max_per_file: integerSchema(20, { maximum: 100 })
    },
    ['path', 'query'],
    READ_ONLY
  ),
  defineTool(
    'mac_applescript',
    'Run AppleScript or JavaScript for Automation in the macOS login session.',
    {
      script: stringSchema(),
      language: stringSchema('AppleScript', { enumValues: ['AppleScript', 'JavaScript'] }),
      timeout_sec: integerSchema(30, { maximum: 300 })
    },
    ['script'],
    DESTRUCTIVE_OPEN
  ),
  defineTool(
    'mac_open',
    'Open a file, folder, URL or app on the Mac.',
    { target: stringSchema(), app: stringSchema() },
    [],
    SAFE_IDEMPOTENT
  ),
  defineTool(
    'mac_clipboard',
    "Read or replace the Mac's clipboard text.",
    { action: stringSchema(undefined, { enumValues: ['get', 'set'] }), text: stringSchema() },
    ['action'],
    SAFE_IDEMPOTENT
  ),
  defineTool(
    'mac_notify',
    'Send a native macOS notification.',
    { title: stringSchema('Mac Agent'), message: stringSchema(), subtitle: stringSchema('') },
    ['message'],
    SAFE_ACTION
  ),
  defineTool(
    'host_info',
    'Report host runtime, available tools, and proxy status.',
    {},
    [],
    READ_ONLY
  ),
  defineTool(
    'subagent_progress',
    'Update progress for the current authorized Gemini task only. Pass _run_token and handoff_nonce from TASK.md.',
    { ...DELIVERY_SHARED, message: stringSchema() },
    ['handoff_nonce', 'message'],
    SAFE_IDEMPOTENT
  ),
  defineTool(
    'subagent_request_images',
    'Request up to eight relative image names, one per line. Pass _run_token and handoff_nonce from TASK.md.',
    { ...DELIVERY_SHARED, paths: stringSchema(), question: stringSchema() },
    ['handoff_nonce', 'paths'],
    SAFE_IDEMPOTENT
  ),
  defineTool(
    'subagent_complete',
    'Deliver this authorized Gemini task once. List artifacts one per line. Pass _run_token and handoff_nonce from TASK.md.',
    {
      ...DELIVERY_SHARED,
      result: stringSchema(),
      artifacts: stringSchema(),
      status: stringSchema(undefined, { enumValues: ['completed', 'failed'] })
    },
    ['handoff_nonce', 'result'],
    SAFE_IDEMPOTENT
  )
];

// Verify 1:1 coverage with HOST_TOOL_CATALOG (all 18 tools).
{
  const definedNames = new Set(RAW_TOOLS.map(t => t.name));
  if (definedNames.size !== ALL_HOST_TOOL_NAMES.length) {
    throw new Error(
      `Schema count mismatch: defined ${definedNames.size}, expected ${ALL_HOST_TOOL_NAMES.length}.`
    );
  }
  for (const name of ALL_HOST_TOOL_NAMES) {
    if (!definedNames.has(name)) {
      throw new Error(`Missing tool schema for "${name}".`);
    }
  }
}

export const TOOLS = Object.freeze(RAW_TOOLS);

export const TOOL_SCHEMAS = Object.freeze(
  Object.fromEntries(TOOLS.map(entry => [entry.name, entry.inputSchema]))
);

export const TOOL_CAPABILITIES = Object.freeze(
  Object.fromEntries(ALL_HOST_TOOL_NAMES.map(name => [name, HOST_TOOL_CATALOG[name].capability]))
);

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function isValidText(value) {
  return !value.includes('\0') && value.isWellFormed();
}

export function validateArguments(schema, args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    throw new ToolError('Tool arguments must be an object.');
  }

  const properties = schema.properties || {};
  const required = new Set(schema.required || []);

  for (const key of Object.keys(args)) {
    if (!Object.hasOwn(properties, key)) {
      throw new ToolError('Unexpected tool arguments.');
    }
  }

  const checked = {};
  for (const [name, field] of Object.entries(properties)) {
    if (!Object.hasOwn(args, name) || args[name] === undefined) {
      if (required.has(name)) {
        throw new ToolError(`Missing argument ${name}.`);
      }
      if (Object.hasOwn(field, 'default')) {
        checked[name] = field.default;
      }
      continue;
    }

    const value = args[name];
    const kind = field.type;

    if (kind === 'string') {
      if (typeof value !== 'string') {
        throw new ToolError(`${name} must be a string.`);
      }
      if (!isValidText(value)) {
        throw new ToolError(`${name} contains invalid text.`);
      }
    } else if (kind === 'boolean') {
      if (typeof value !== 'boolean') {
        throw new ToolError(`${name} must be a boolean.`);
      }
    } else if (kind === 'integer') {
      if (typeof value !== 'number' || !Number.isInteger(value)) {
        throw new ToolError(`${name} must be an integer.`);
      }
      if (field.minimum !== undefined && value < field.minimum) {
        throw new ToolError(`${name} is outside its allowed range.`);
      }
      if (field.maximum !== undefined && value > field.maximum) {
        throw new ToolError(`${name} is outside its allowed range.`);
      }
    } else if (kind === 'object') {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new ToolError(`${name} must be an object.`);
      }
      const cleanMap = {};
      for (const [k, v] of Object.entries(value)) {
        if (!ENV_KEY_RE.test(k) || typeof v !== 'string') {
          throw new ToolError('env must map environment variable names to strings.');
        }
        if (!isValidText(v)) {
          throw new ToolError('env contains invalid text.');
        }
        cleanMap[k] = v;
      }
      checked[name] = cleanMap;
      continue;
    } else {
      throw new ToolError(`Unsupported schema type for ${name}.`);
    }

    if (field.enum && !field.enum.includes(value)) {
      throw new ToolError(`Unsupported ${name}.`);
    }

    checked[name] = value;
  }

  return checked;
}
