import { t } from '../../i18n/ui.mjs';
import { VERIFICATION_LIMITS } from '../../shared/verification-contract.mjs';

const L = VERIFICATION_LIMITS;
const utf8Bytes = text => new TextEncoder().encode(text).length;

function parseLine(line, lineNo) {
  const argv = [];
  let current = '';
  let hasToken = false;
  let quote = null; // null | "'" | '"'

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (quote === '"') {
      if (ch === '"') {
        quote = null;
        continue;
      }
      if (ch === '\\') {
        if (i + 1 >= line.length) {
          return { ok: false, error: t`第 ${lineNo} 行末尾有未完成的转义符，请检查引号内容。` };
        }
        const next = line[i + 1];
        if (next === '"' || next === '\\' || next === '$' || next === '`') {
          current += next;
          i++;
        } else {
          current += ch;
        }
        continue;
      }
      if (ch === '`') {
        return { ok: false, error: t`第 ${lineNo} 行包含反引号，不支持 Shell 命令替换。` };
      }
      if (ch === '$') {
        return { ok: false, error: t`第 ${lineNo} 行包含 $ 变量展开，验证命令不支持 Shell 变量或命令替换。` };
      }
      current += ch;
      continue;
    }

    // Outside quotes
    if (/\s/.test(ch)) {
      if (hasToken) {
        if (!current) {
          return { ok: false, error: t`第 ${lineNo} 行包含空参数，请检查引号内容。` };
        }
        argv.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }

    if (ch === '|') {
      return { ok: false, error: t`第 ${lineNo} 行包含管道符 |，验证命令不经过 Shell，请改写为单条直接命令。` };
    }
    if (ch === '>' || ch === '<') {
      return { ok: false, error: t`第 ${lineNo} 行包含重定向符 ${ch}，验证命令不支持 Shell 重定向。` };
    }
    if (ch === '&') {
      if (line[i + 1] === '&') {
        return { ok: false, error: t`第 ${lineNo} 行包含 &&，请拆成多行，每行写一条命令。` };
      }
      return { ok: false, error: t`第 ${lineNo} 行包含 &，验证命令不支持 Shell 控制符。` };
    }
    if (ch === ';') {
      return { ok: false, error: t`第 ${lineNo} 行包含分号 ;，请拆成多行，每行写一条命令。` };
    }
    if (ch === '`') {
      return { ok: false, error: t`第 ${lineNo} 行包含反引号，不支持 Shell 命令替换。` };
    }
    if (ch === '$') {
      return { ok: false, error: t`第 ${lineNo} 行包含 $ 变量展开，验证命令不支持 Shell 变量或命令替换。` };
    }
    if (ch === "'") {
      quote = "'";
      hasToken = true;
      continue;
    }
    if (ch === '"') {
      quote = '"';
      hasToken = true;
      continue;
    }
    if (ch === '\\') {
      if (i + 1 >= line.length) {
        return { ok: false, error: t`第 ${lineNo} 行末尾有未完成的转义符，请检查命令格式。` };
      }
      current += line[++i];
      hasToken = true;
      continue;
    }

    current += ch;
    hasToken = true;
  }

  if (quote) {
    return { ok: false, error: t`第 ${lineNo} 行引号未闭合，请补全后再派发。` };
  }

  if (hasToken) {
    if (!current) {
      return { ok: false, error: t`第 ${lineNo} 行包含空参数，请检查引号内容。` };
    }
    argv.push(current);
  }

  if (!argv.length) {
    return { ok: false, error: t`第 ${lineNo} 行没有有效命令。` };
  }
  if (argv.length > L.maxArgvItems) {
    return { ok: false, error: t`第 ${lineNo} 行参数过多，单条命令最多 ${L.maxArgvItems} 个参数。` };
  }
  let bytes = 0;
  for (const arg of argv) {
    if (arg.length > L.maxArgChars || arg.includes('\0') || !arg.isWellFormed()) {
      return { ok: false, error: t`第 ${lineNo} 行存在过长或无效的参数。` };
    }
    bytes += utf8Bytes(arg);
  }
  if (bytes > L.maxCommandArgvBytes) {
    return { ok: false, error: t`第 ${lineNo} 行命令总长度超出限制。` };
  }

  return { ok: true, argv };
}

/**
 * Parse multiline verification commands text into `{ ok, commands, error }`.
 * Pure function: splits argv by shell quoting rules, rejects shell operators/expansions,
 * and enforces 1-8 commands when non-empty.
 */
export function parseVerifyCommands(text) {
  const raw = typeof text === 'string' ? text : '';
  const lines = raw.split(/\r?\n/);
  const nonEmpty = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim()) nonEmpty.push({ text: lines[i], lineNo: i + 1 });
  }
  if (!nonEmpty.length) {
    return { ok: true, commands: [], error: '' };
  }
  if (nonEmpty.length > L.maxCommands) {
    return { ok: false, commands: [], error: t`验证命令最多填写 ${L.maxCommands} 条，当前有 ${nonEmpty.length} 条。` };
  }
  const commands = [];
  for (const item of nonEmpty) {
    const parsed = parseLine(item.text, item.lineNo);
    if (!parsed.ok) return { ok: false, commands: [], error: parsed.error };
    commands.push({ argv: parsed.argv });
  }
  return { ok: true, commands, error: '' };
}
