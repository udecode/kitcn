// Installed by the sync-pstack skill. Shared plan status and Markdown line helpers.

const LANDED = ['done', 'complete', 'completed', 'shipped', 'executed', 'implemented', 'fixed', 'released', 'merged', 'verified', 'landed'];

export const STATES = {
  done: [...LANDED, 'superseded', 'replaced', 'closed', 'cancelled', 'canceled', 'abandoned', 'retired', 'terminated'],
  active: ['building', 'executing', 'in', 'active', 'resumed', 'reopened', 'rework', 'review', 'reviewing', 'awaiting', 'waiting'],
  held: ['blocked', 'paused'],
  planning: ['planning', 'planned', 'draft', 'proposed', 'ready', 'pending', 'scoped', 'partial', 'approved', 'accepted', 'open'],
};

function words(status) {
  return status
    .trim()
    .replace(/^[^a-z]+/i, '')
    .toLowerCase()
    .split(/[^a-z-]+/)
    .map((word) => word.replaceAll('-', ''))
    .filter(Boolean);
}

export function stateOf(status) {
  const [first, second] = words(status);
  if (first === 'in' && ['planning', 'draft'].includes(second)) return 'planning';
  return Object.keys(STATES).find((state) => STATES[state].includes(first)) ?? null;
}

const WAIT_WORD = /\b(?:wait(?:s|ing)?|awaiting|blocked|needs?|hold|held|until)\b/iu;
const OWNER_WORD = /\b(?:you|your|owner)\b/iu;
export const waitsOnOwner = (status) =>
  /^\W*paused\b/iu.test(status) ||
  status.split(/[.;]/u).some((clause) => {
    const at = clause.search(WAIT_WORD);
    return at >= 0 && OWNER_WORD.test(clause.slice(at));
  });

export const landed = (status) => LANDED.includes(words(status)[0]);

export const OPEN_BOX = /^\s*(?:(?:[-*+]|\d+\.)\s+)+\[ \]/u;
export const CLOSED_BOX = /^\s*(?:(?:[-*+]|\d+\.)\s+)+\[[xX]\]/u;

function codeSpanEnd(raw, at) {
  const ticks = raw.slice(at).match(/^`+/u)[0].length;
  const start = at + ticks;
  const close = [...raw.slice(start).matchAll(/`+/gu)].find((run) => run[0].length === ticks);
  return close ? start + close.index + ticks : start;
}

function uncomment(raw, commented) {
  let line = '';
  let at = 0;
  while (at < raw.length) {
    if (commented) {
      const end = raw.indexOf('-->', at);
      if (end === -1) break;
      commented = false;
      at = end + 3;
    } else if (raw.startsWith('<!--', at)) {
      commented = true;
      at += 4;
    } else if (raw[at] === '`') {
      const end = codeSpanEnd(raw, at);
      line += raw.slice(at, end);
      at = end;
    } else {
      line += raw[at];
      at += 1;
    }
  }
  return { line, commented };
}

export function markdownLines(markdown) {
  const lines = [];
  let fenced = false;
  let commented = false;
  for (const [index, raw] of markdown.split('\n').entries()) {
    if (!commented && /^\s*(?:```|~~~)/u.test(raw)) {
      fenced = !fenced;
      lines.push({ fence: true, index, line: '', raw });
      continue;
    }
    if (fenced) {
      lines.push({ hidden: true, index, line: '', raw });
      continue;
    }
    const next = uncomment(raw, commented);
    lines.push(commented && next.commented ? { hidden: true, index, line: '', raw } : { index, line: next.line, raw });
    commented = next.commented;
  }
  return lines;
}
