const HIDDEN_DISPATCH_TOOLS = new Set([
  'gemini_desktop_dispatch',
  'gemini_desktop_resume',
]);

const DISPATCH_ITEM_ID_RE = /^dispatch:\d+$/;

const NOISE_TOOL_NAMES = new Set([
  'fs read', 'fs write', 'fs edit', 'fs list', 'fs search',
  'run shell', 'host info',
  'job start', 'job kill', 'job status', 'job list',
  'subagent progress', 'subagent complete', 'subagent request images',
]);

const PATH_OR_ERROR_RE =
  /(?:\/|\\|[a-z0-9_-]+\.(?:[cm]?js|ts|tsx|jsx|json|md|py|sh|yml|yaml|txt|log)\b|\berror\b|\bfail(?:ed)?\b|\bexception\b|\bdenied\b|\bblocked\b|\benoent\b|\beacces\b|错误|失败|异常|报错)/i;

const EMPTY_TALK_RE =
  /^(?:(?:正在|先|开始)?(?:阅读|读取|查看|浏览|检查|分析|理解|解析|确认)(?:当前|本轮)?(?:任务书|任务简介|任务说明|任务要求|任务描述|指令|上下文)|(?:已完成|完成)(?:阅读|读取|查看|检查|分析|理解)|(?:正在|先|开始)?(?:查看文件|读取文件|浏览文件|生成报告|整理报告|撰写报告|汇总结果|整理结果)|(?:正在)?(?:思考中?|处理中|执行中|准备中)|(?:reading|checking|reviewing|analyzing|loading)\s+(?:the\s+)?(?:task\s+brief|task\s+instructions?|instructions?)|(?:thinking|working|processing))[。…\.!！]*$/i;

function isPureToolName(line) {
  const withoutHost = line
    .replace(/^(?:调用|执行|运行)\s*/i, '')
    .replace(/^@?mac[\s-]+agent[\s-]+host\s*[:：]\s*/i, '')
    .replace(/^(?:调用|执行|运行)\s*/i, '');
  const normalized = withoutHost.toLowerCase().replace(/[_\s]+/g, ' ').trim();
  return NOISE_TOOL_NAMES.has(normalized);
}

export function isGeminiNoiseStep(text) {
  if (typeof text !== 'string') return true;
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (/^(?:检测到键鼠活跃|正在重新检查 Gemini 窗口和输入框|暂时未能完整读取 Gemini 界面)/.test(trimmed)) return false;
  if (PATH_OR_ERROR_RE.test(trimmed)) return false;
  return isPureToolName(trimmed) || EMPTY_TALK_RE.test(trimmed);
}

function isHiddenDispatchUpdate(event) {
  if (event?.type !== 'tool_call_update') return false;
  if (typeof event.itemId !== 'string' || !DISPATCH_ITEM_ID_RE.test(event.itemId)) {
    return false;
  }
  const payload = event.payload;
  if (!payload || !HIDDEN_DISPATCH_TOOLS.has(payload.name)) return false;
  if (
    event.isError || event.error != null || event.ok === false ||
    payload.isError || payload.error != null || payload.ok === false
  ) {
    return false;
  }
  if (event.status != null && event.status !== 'ok') return false;
  if (payload.status != null && payload.status !== 'ok') return false;
  return (
    event.status === 'ok' ||
    payload.status === 'ok' ||
    event.ok === true ||
    payload.ok === true
  );
}

function stepText(steps) {
  return steps.length === 1 ? steps[0] : steps.map(s => '- ' + s.replaceAll('\n', '\n  ')).join('\n');
}

function cleanAxThinkingEvent(event) {
  const payload = event?.payload;
  if (
    (event?.type !== 'thinking_delta' && event?.type !== 'thinking_done') ||
    payload?.source !== 'gemini-desktop-ax' ||
    !Array.isArray(payload.steps) || !payload.steps.every(step => typeof step === 'string') ||
    (payload.text && payload.text !== stepText(payload.steps))
  ) {
    return event;
  }

  const steps = [];
  for (const raw of payload.steps) {
    const step = raw.trim();
    if (!step || isGeminiNoiseStep(step)) continue;
    if (steps[steps.length - 1] === step) continue;
    steps.push(step);
  }

  if (steps.length === 0) return null;

  const latestStep = steps[steps.length - 1];
  const text = stepText(steps);
  const summaryText = steps.length === 1 ? steps[0] : steps.join(' · ');

  return {
    ...event,
    payload: {
      ...payload,
      steps,
      stepCount: steps.length,
      text,
      summaryText,
      latestStep,
    },
  };
}

export function geminiDisplayEvents(events) {
  if (!Array.isArray(events)) return [];
  const out = [];
  for (const event of events) {
    if (isHiddenDispatchUpdate(event)) continue;
    const next = cleanAxThinkingEvent(event);
    if (next !== null) out.push(next);
  }
  return out;
}

// Workspace banner visibility uses this normalized text. Translate only after that decision.
export function geminiStatusText(text) {
  if (/^Gemini Desktop 审批弹窗已关闭，继续(?:执行|监听)…$/.test(text)) return '正在继续任务…';
  if (isGeminiNoiseStep(text) || /^Gemini Desktop 已获批准，正在执行 /.test(text)) return '正在执行任务…';
  if (/^Gemini Desktop AX 巡检连续失败/.test(text)) return '暂时无法读取桌面状态，正在等待结果…';
  if (/^Gemini.app 窗口已隐藏或最小化/.test(text)) return '窗口已隐藏，正在等待结果…';
  if (/^屏幕已锁定，仅监听本地 outbox/.test(text)) return '屏幕已锁定，正在等待结果…';
  if (/^Gemini.app 已空闲且尚未交付，自动轻催促/.test(text)) return '正在请求补交结果…';
  if (/^Gemini.app 已空闲，等待交付文件/.test(text)) return '正在等待结果…';
  return text;
}

export function formatRelativeTarget(target, cwd = '') {
  const raw = String(target ?? '').trim();
  if (!raw) return '';
  const base = String(cwd ?? '').trim().replace(/[\\/]+$/, '');
  let rel = raw;
  if (base) {
    if (raw === base) rel = '.';
    else if (raw.startsWith(`${base}/`) || raw.startsWith(`${base}\\`)) {
      rel = raw.slice(base.length + 1);
    }
  }
  if (rel.length > 44 && rel.includes('/')) {
    const leadingSlash = rel.startsWith('/') ? '/' : '';
    const parts = rel.split('/').filter(Boolean);
    if (parts.length >= 4) {
      const candidate = `${leadingSlash}${parts[0]}/…/${parts.slice(-2).join('/')}`;
      if (candidate.length < rel.length) return candidate;
    } else if (parts.length === 3) {
      const candidate = `…/${parts.slice(-2).join('/')}`;
      if (candidate.length < rel.length) return candidate;
    }
  }
  return rel;
}

import { buildActivityTrace } from './activity-trace.mjs';

export { buildActivityTrace };

export function mergeGeminiTraceSegments(segments, opts = {}) {
  return buildActivityTrace(segments, opts);
}
