import { t } from '../../i18n/ui.mjs';

/**
 * Strict text-only Markdown-to-DOM renderer for untrusted subagent outputs.
 * - ZERO raw HTML parsing or insertion.
 * - Remote images NEVER load (no <img> tags); rendered as inert clickable placeholders.
 * - Links allow ONLY http:, https:, mailto: and always route through onExternalLink confirmation.
 * - Guaranteed linear progress (immune to empty heading / empty list infinite loops).
 */

const ALLOWED_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);

function safeUrl(raw) {
  try {
    const parsed = new URL(String(raw || '').trim());
    if (ALLOWED_PROTOCOLS.has(parsed.protocol)) return parsed.href;
  } catch {}
  return '';
}

function appendInline(parent, text, onExternalLink) {
  const tokenRe = /`([^`\n]+)`|!\[([^\]]*)\]\(([^)\s]+)\)|\[([^\]]+)\]\(([^)\s]+)\)|\*\*([^*\n]+)\*\*|\*([^*\n]+)\*/g;
  let last = 0;
  let m;
  while ((m = tokenRe.exec(text)) !== null) {
    if (m.index > last) {
      parent.appendChild(document.createTextNode(text.slice(last, m.index)));
    }
    if (m[1] !== undefined) {
      const code = document.createElement('code');
      code.className = 'md-inline-code';
      code.textContent = m[1];
      parent.appendChild(code);
    } else if (m[2] !== undefined && m[3] !== undefined) {
      const url = safeUrl(m[3]);
      if (url) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'md-link';
        btn.textContent = t`[外部图片: ${m[2] || url}]`;
        btn.addEventListener('click', () => onExternalLink(url));
        parent.appendChild(btn);
      } else {
        parent.appendChild(document.createTextNode(t`[图片: ${m[2] || t('已拦截')}]`));
      }
    } else if (m[4] !== undefined && m[5] !== undefined) {
      const url = safeUrl(m[5]);
      if (url) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'md-link';
        btn.textContent = m[4];
        btn.title = url;
        btn.addEventListener('click', () => onExternalLink(url));
        parent.appendChild(btn);
      } else {
        parent.appendChild(document.createTextNode(m[4]));
      }
    } else if (m[6] !== undefined) {
      const strong = document.createElement('strong');
      strong.textContent = m[6];
      parent.appendChild(strong);
    } else if (m[7] !== undefined) {
      const em = document.createElement('em');
      em.textContent = m[7];
      parent.appendChild(em);
    }
    last = tokenRe.lastIndex;
  }
  if (last < text.length) {
    parent.appendChild(document.createTextNode(text.slice(last)));
  }
}

const HEADING_RE = /^(#{1,6})\s+(\S.*)$/;
const FENCE_OPEN_RE = /^(`{3,}|~{3,})([A-Za-z0-9_+#.-]*)/;
const UL_RE = /^\s*[-*+]\s+(\S.*)$/;
const OL_RE = /^\s*\d+\.\s+(\S.*)$/;
const TABLE_SEP_RE = /^\s*\|?[\s:-]+\|[\s|:-]*$/;
const CJK_RE = /[\u3000-\u303f\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af\uff00-\uffef]/;

function joinParagraphLines(lines) {
  let out = '';
  for (const raw of lines) {
    const part = String(raw || '').trim();
    if (!part) continue;
    if (!out) { out = part; continue; }
    const lastCh = out[out.length - 1];
    const nextCh = part[0];
    out += (CJK_RE.test(lastCh) && CJK_RE.test(nextCh)) ? part : ` ${part}`;
  }
  return out;
}

function parseTableRow(row) {
  let s = String(row || '').trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  const cells = [];
  let cur = '';
  let inCode = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\' && s[i + 1] === '|') {
      cur += '|';
      i += 1;
      continue;
    }
    if (ch === '`') {
      inCode = !inCode;
      cur += ch;
      continue;
    }
    if (ch === '|' && !inCode) {
      cells.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

function isTableStart(lines, idx) {
  return idx + 1 < lines.length
    && lines[idx].includes('|')
    && TABLE_SEP_RE.test(lines[idx + 1]);
}

function isBlockStarter(lines, idx) {
  const line = lines[idx];
  if (!line || !line.trim()) return true;
  if (FENCE_OPEN_RE.test(line.trim())) return true;
  if (HEADING_RE.test(line)) return true;
  if (line.trim().startsWith('>')) return true;
  if (isTableStart(lines, idx)) return true;
  if (UL_RE.test(line) || OL_RE.test(line)) return true;
  return false;
}

export function renderSafeMarkdown(rawText, { onExternalLink = () => {}, onCopy = null } = {}) {
  const root = document.createElement('div');
  root.className = 'md-output';
  const lines = String(rawText || '').replace(/\r\n?/g, '\n').split('\n');
  let i = 0;

  while (i < lines.length) {
    const startIdx = i;
    const line = lines[i];

    // Fenced code block (supports ```, 4+ backticks, and ~~~)
    const fenceOpen = FENCE_OPEN_RE.exec(line.trim());
    if (fenceOpen) {
      const fenceChar = fenceOpen[1][0];
      const fenceLen = fenceOpen[1].length;
      const closeRe = new RegExp(`^\\${fenceChar}{${fenceLen},}$`);
      const codeLines = [];
      i += 1;
      while (i < lines.length && !closeRe.test(lines[i].trim())) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      const wrap = document.createElement('div');
      wrap.className = 'md-code-wrap';
      const pre = document.createElement('pre');
      pre.className = 'code-pre mono';
      const code = document.createElement('code');
      const codeText = codeLines.join('\n');
      code.textContent = codeText;
      pre.appendChild(code);

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'btn btn-ghost btn-sm md-copy-btn';
      copyBtn.textContent = t('复制');
      copyBtn.addEventListener('click', () => {
        const promise = typeof onCopy === 'function'
          ? Promise.resolve(onCopy(codeText))
          : Promise.resolve(navigator.clipboard?.writeText(codeText));
        promise.then(res => {
          if (res === false) return;
          copyBtn.textContent = t('已复制');
          setTimeout(() => { copyBtn.textContent = t('复制'); }, 1200);
        }).catch(() => {});
      });

      wrap.append(pre, copyBtn);
      root.appendChild(wrap);
      continue;
    }

    // Blank line
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // Heading
    const hm = HEADING_RE.exec(line);
    if (hm) {
      const level = Math.min(6, hm[1].length);
      const h = document.createElement(`h${level}`);
      appendInline(h, hm[2].trim(), onExternalLink);
      root.appendChild(h);
      i += 1;
      continue;
    }

    // Blockquote
    if (line.trim().startsWith('>')) {
      const bq = document.createElement('blockquote');
      bq.style.whiteSpace = 'pre-wrap';
      const qLines = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        qLines.push(lines[i].replace(/^\s*>\s?/, ''));
        i += 1;
      }
      appendInline(bq, qLines.join('\n'), onExternalLink);
      root.appendChild(bq);
      continue;
    }

    // Pipe table
    if (isTableStart(lines, i)) {
      const headers = parseTableRow(line);
      i += 2;
      const table = document.createElement('table');
      table.className = 'md-table';
      const thead = document.createElement('thead');
      const htr = document.createElement('tr');
      for (const cell of headers) {
        const th = document.createElement('th');
        appendInline(th, cell, onExternalLink);
        htr.appendChild(th);
      }
      thead.appendChild(htr);
      table.appendChild(thead);

      const tbody = document.createElement('tbody');
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
        const cols = parseTableRow(lines[i]);
        const tr = document.createElement('tr');
        for (const col of cols) {
          const td = document.createElement('td');
          appendInline(td, col, onExternalLink);
          tr.appendChild(td);
        }
        tbody.appendChild(tr);
        i += 1;
      }
      table.appendChild(tbody);
      const wrap = document.createElement('div');
      wrap.className = 'md-table-wrap';
      wrap.appendChild(table);
      root.appendChild(wrap);
      continue;
    }

    // Unordered or ordered list
    const ulMatch = UL_RE.exec(line);
    const olMatch = OL_RE.exec(line);
    if (ulMatch || olMatch) {
      const isOrdered = Boolean(olMatch);
      const list = document.createElement(isOrdered ? 'ol' : 'ul');
      while (i < lines.length) {
        const m = isOrdered ? OL_RE.exec(lines[i]) : UL_RE.exec(lines[i]);
        if (!m) break;
        const li = document.createElement('li');
        appendInline(li, m[1], onExternalLink);
        list.appendChild(li);
        i += 1;
      }
      root.appendChild(list);
      continue;
    }

    // Paragraph (reuses exact isBlockStarter so empty headings/lists NEVER stall the cursor!)
    const pLines = [];
    while (i < lines.length && !isBlockStarter(lines, i)) {
      pLines.push(lines[i]);
      i += 1;
    }
    if (pLines.length === 0) {
      // Safety net: guarantee forward progress on any exotic line
      pLines.push(lines[i]);
      i += 1;
    }
    const p = document.createElement('p');
    appendInline(p, joinParagraphLines(pLines), onExternalLink);
    root.appendChild(p);

    if (i <= startIdx) i = startIdx + 1;
  }

  return root;
}
