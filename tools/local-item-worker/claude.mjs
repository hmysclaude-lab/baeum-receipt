/**
 * Hardened `claude -p` invocation using this Mac's subscription login (no API key).
 *
 * Security flags applied on every call:
 *   --tools "" | "Read"         no tools except Read when inspecting a source/review image in cwd
 *   --restricted                confines file tools to cwd, removes shell/web tools, ignores settings
 *   --safe-mode                 disables user CLAUDE.md, memory, skills, plugins, hooks and MCP
 *   --strict-mcp-config         no MCP servers
 *   --permission-prompts none   auto-denies anything requiring interactive approval
 *   --no-session-persistence    nothing about problems/students is written to session logs
 *   --system-prompt             replaces default system prompt with role instructions
 *   --json-schema               enforces structured output so LaTeX backslashes survive cleanly
 * Untrusted input is passed strictly via stdin into an isolated 0700 workDir.
 */
export class ClaudeError extends Error {
  /** code: timeout | aborted | spawn | exit | parse | api | auth | limit | empty — fixed strings, safe to log. */
  constructor(code, { retryable = false } = {}) { super(code); this.name = 'ClaudeError'; this.code = code; this.retryable = retryable; }
}

const LIMIT_TEXT = /usage limit|rate limit|rate_limit|too many requests|overloaded|quota|credit balance|limit reached|429|529/i;
const AUTH_TEXT = /failed to authenticate|oauth (?:session|token)|not logged in|please run \/login|invalid api key|authentication_error|invalid_grant|could not be refreshed/i;
const classify = text => (AUTH_TEXT.test(text) ? new ClaudeError('auth') : LIMIT_TEXT.test(text) ? new ClaudeError('limit', { retryable: true }) : null);

const LATEX_N_COMMANDS = new Set(('ne neq nu nabla not notin ni nmid nleq ngeq nleqq ngeqq nleqslant ngeqslant nless ngtr nlessdot ' +
  'nsubseteq nsupseteq nsubseteqq nsupseteqq nsubset nsupset newline natural nearrow nwarrow neg nexists nolimits nonumber notag ' +
  'nparallel nrightarrow nleftarrow nleftrightarrow nLeftarrow nRightarrow nLeftrightarrow ncong nsim nprec nsucc npreceq nsucceq ' +
  'nshortmid nshortparallel ntriangleleft ntriangleright ntrianglelefteq ntrianglerighteq nvdash nvDash nVdash nVDash normalsize ' +
  'nobreak nobreakspace negthinspace negmedspace negthickspace').split(' '));
const LATEX_T_REST = Object.freeze(new Set([
  'imes', 'frac', 'binom', 'ext', 'extbf', 'extit', 'extrm', 'extsf', 'exttt', 'extnormal', 'extstyle', 'extcolor',
  'heta', 'au', 'an', 'anh', 'riangle', 'riangleleft', 'riangleright', 'riangledown', 'riangleq',
  'o', 'op', 'ilde', 'herefore', 'iny', 'hickapprox', 'hicksim',
]));
const MATH_ONLY_T_REST = Object.freeze(new Set(['o', 'an', 'op']));
const LATEX_F_REST = Object.freeze(new Set(['rac', 'orall', 'lat', 'rown', 'ootnotesize', 'box']));
const LATEX_B_REST = Object.freeze(new Set([
  'inom', 'eta', 'ar', 'oxed', 'egin',
  'ig', 'igl', 'igr', 'igg', 'iggl', 'iggr',
  'igcap', 'igcup', 'igominus', 'igoplus', 'igotimes', 'igodot',
  'igvee', 'igwedge', 'igsqcup', 'iguplus', 'igcirc', 'igstar',
  'lacksquare', 'oxtimes',
  'ullet', 'ackslash', 'ot', 'owtie', 'ecause', 'oldsymbol', 'mod', 'old',
]));
const LATEX_R_REST = Object.freeze(new Set([
  'ight', 'ightarrow', 'ightleftharpoons', 'ho', 'angle', 'ceil', 'floor', 'brace', 'brack', 'vert', 'Vert', 'times', 'm',
]));

const isAsciiLetter = ch => {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
};
const readAsciiLetters = (text, start) => {
  let i = start;
  while (i < text.length && isAsciiLetter(text[i])) i++;
  return i;
};
const isRmFollow = ch => ch === '' || ch === '{' || ch === ' ' || ch === '\t' || ch === '}' || ch === '$';

function hasRawJsonLatexRowBreakBefore(rawJson, i, bsCount) {
  const leadingBs = bsCount - 1;
  if (leadingBs > 0) return leadingBs >= 4 && leadingBs % 4 === 0;
  let k = i - 1;
  while (k >= 0 && (rawJson[k] === ' ' || rawJson[k] === '\t')) k--;
  if (k >= 0 && rawJson[k] === ']') {
    let open = k - 1;
    while (open >= 0 && k - open <= 16 && rawJson[open] !== '[' && rawJson[open] !== '\n' && rawJson[open] !== '\r' && rawJson[open] !== '"') open--;
    if (open >= 0 && rawJson[open] === '[') {
      k = open - 1;
      if (k >= 0 && rawJson[k] === '*') k--;
      while (k >= 0 && (rawJson[k] === ' ' || rawJson[k] === '\t')) k--;
    }
  }
  let prevBs = 0;
  while (k >= 0 && rawJson[k] === '\\') { prevBs++; k--; }
  return prevBs >= 4 && prevBs % 4 === 0;
}

function rawJsonStringHasHangul(rawJson, strStart) {
  let p = strStart;
  while (p < rawJson.length) {
    const ch = rawJson[p];
    if (ch === '"') return false;
    if (ch === '\\') { p += p + 1 < rawJson.length ? 2 : 1; continue; }
    const code = ch.charCodeAt(0);
    if ((code >= 0xac00 && code <= 0xd7a3) || (code >= 0x3131 && code <= 0x318e)) return true;
    p++;
  }
  return false;
}

function hasClosingDoubleDollarInJsonString(rawJson, start) {
  let p = start;
  while (p < rawJson.length) {
    const ch = rawJson[p];
    if (ch === '"') return false;
    if (ch === '\\') {
      let j = p;
      while (j < rawJson.length && rawJson[j] === '\\') j++;
      const bsCount = j - p;
      if (bsCount % 2 === 0) p = (((bsCount / 2) % 2 === 1) && rawJson[j] === '$') ? j + 1 : j;
      else p = j < rawJson.length ? j + 1 : j;
      continue;
    }
    if (ch === '$' && rawJson[p + 1] === '$') return true;
    p++;
  }
  return false;
}

function rawJsonContinuationClosesMath(rawJson, start, delim) {
  let p = start;
  while (p < rawJson.length) {
    const ch = rawJson[p];
    if (ch === '"' || ch === '\n' || ch === '\r') return false;
    if (ch === '$') {
      if (delim === '$$') {
        if (rawJson[p + 1] === '$') return true;
        p++;
        continue;
      }
      return true;
    }
    if (ch === '\\') {
      let j = p;
      while (j < rawJson.length && rawJson[j] === '\\') j++;
      const bsCount = j - p;
      if (bsCount % 2 === 0) {
        p = (((bsCount / 2) % 2 === 1) && rawJson[j] === '$') ? j + 1 : j;
        continue;
      }
      const esc = j < rawJson.length ? rawJson[j] : '';
      if (esc === 'n') {
        const end = readAsciiLetters(rawJson, j + 1);
        const rest = rawJson.slice(j + 1, end);
        if (!hasRawJsonLatexRowBreakBefore(rawJson, p, bsCount) && rest.length > 0 && LATEX_N_COMMANDS.has('n' + rest)) {
          p = end;
          continue;
        }
        return false;
      }
      if (esc === 'r') {
        const end = readAsciiLetters(rawJson, j + 1);
        const rest = rawJson.slice(j + 1, end);
        if (rest.length > 0 && LATEX_R_REST.has(rest) && (rest !== 'm' || isRmFollow(end < rawJson.length ? rawJson[end] : ''))) {
          p = end;
          continue;
        }
        return false;
      }
      p = j < rawJson.length ? j + 1 : j;
      continue;
    }
    p++;
  }
  return false;
}

export function repairRawJsonLatexEscapes(rawJson) {
  if (typeof rawJson !== 'string' || !rawJson.includes('\\')) return rawJson;
  let out = '';
  let inString = false;
  let strStart = 0;
  let mathDelim = '';
  let i = 0;
  while (i < rawJson.length) {
    const ch = rawJson[i];
    if (!inString) {
      if (ch === '"') { inString = true; strStart = i + 1; mathDelim = ''; }
      out += ch;
      i++;
      continue;
    }
    if (ch === '"') { inString = false; mathDelim = ''; out += ch; i++; continue; }
    if (ch === '\n' || ch === '\r') {
      if (mathDelim === '$' || (mathDelim === '$$' && !hasClosingDoubleDollarInJsonString(rawJson, i + 1))) mathDelim = '';
      out += ch;
      i++;
      continue;
    }
    if (ch === '$') {
      if (mathDelim === '') {
        if (rawJson[i + 1] === '$') { mathDelim = '$$'; out += '$$'; i += 2; }
        else { mathDelim = '$'; out += '$'; i++; }
      } else if (mathDelim === '$$') {
        if (rawJson[i + 1] === '$') { mathDelim = ''; out += '$$'; i += 2; }
        else { out += '$'; i++; }
      } else {
        mathDelim = '';
        out += '$';
        i++;
      }
      continue;
    }
    if (ch === '\\') {
      let j = i;
      while (j < rawJson.length && rawJson[j] === '\\') j++;
      const bsCount = j - i;
      if (bsCount % 2 === 0) {
        out += rawJson.slice(i, j);
        if (((bsCount / 2) % 2 === 1) && rawJson[j] === '$') { out += '$'; i = j + 1; }
        else i = j;
        continue;
      }
      const esc = j < rawJson.length ? rawJson[j] : '';
      if (esc === 't' || esc === 'f' || esc === 'b' || esc === 'r' || esc === 'n') {
        const end = readAsciiLetters(rawJson, j + 1);
        const rest = rawJson.slice(j + 1, end);
        const nextChar = end < rawJson.length ? rawJson[end] : '';
        const closesCurrentMath = () =>
          mathDelim === '$$'
            ? hasClosingDoubleDollarInJsonString(rawJson, end)
            : mathDelim === '$' && rawJsonContinuationClosesMath(rawJson, end, '$');
        let isCollidingLatex = false;
        if (esc === 't' && LATEX_T_REST.has(rest)) isCollidingLatex = !MATH_ONLY_T_REST.has(rest) || closesCurrentMath();
        else if (esc === 'f' && LATEX_F_REST.has(rest)) isCollidingLatex = true;
        else if (esc === 'b' && LATEX_B_REST.has(rest)) isCollidingLatex = true;
        else if (esc === 'r' && LATEX_R_REST.has(rest)) {
          if (rest === 'm') isCollidingLatex = isRmFollow(nextChar) && closesCurrentMath();
          else if (mathDelim !== '') isCollidingLatex = closesCurrentMath();
          else isCollidingLatex = !rawJsonStringHasHangul(rawJson, strStart);
        } else if (esc === 'n' && rest.length > 0 && LATEX_N_COMMANDS.has('n' + rest)) {
          isCollidingLatex = mathDelim !== '' && !hasRawJsonLatexRowBreakBefore(rawJson, i, bsCount) && rawJsonContinuationClosesMath(rawJson, end, mathDelim);
        }
        if (isCollidingLatex) {
          out += rawJson.slice(i, j) + '\\' + esc + rest;
          i = end;
          continue;
        }
        if (esc === 'n' || esc === 'r') {
          if (mathDelim === '$' || (mathDelim === '$$' && !hasClosingDoubleDollarInJsonString(rawJson, j + 1))) mathDelim = '';
        }
      }
      out += rawJson.slice(i, j);
      if (j < rawJson.length) { out += esc; i = j + 1; }
      else i = j;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

export function extractJsonObject(text) {
  if (typeof text !== 'string') return null;
  const candidates = [text.trim()];
  const fenced = /```(?:json)?\s*\n([\s\S]*?)\n```/i.exec(text);
  if (fenced) candidates.push(fenced[1].trim());
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first >= 0 && last > first) candidates.push(text.slice(first, last + 1));
  for (const candidate of candidates) {
    const repaired = repairRawJsonLatexEscapes(candidate);
    try {
      const value = JSON.parse(repaired);
      if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    } catch {
      if (repaired !== candidate) {
        try {
          const value = JSON.parse(candidate);
          if (value && typeof value === 'object' && !Array.isArray(value)) return value;
        } catch { /* next candidate */ }
      }
    }
  }
  return null;
}

export function answeringModel(envelope, requested) {
  const usage = envelope?.modelUsage;
  if (!usage || typeof usage !== 'object') return requested;
  let best = requested;
  let bestTokens = -1;
  for (const [name, stats] of Object.entries(usage)) {
    const tokens = Number(stats?.outputTokens ?? 0);
    if (tokens > bestTokens && /^claude-[a-z0-9.-]+$/.test(name)) {
      best = name;
      bestTokens = tokens;
    }
  }
  return best;
}

export function claudeArgs({ model, fallbackModel, effort, system, schema, allowRead }) {
  const args = [
    '-p', '--output-format', 'json', '--model', model,
    '--tools', allowRead ? 'Read' : '',
    '--restricted', '--safe-mode', '--strict-mcp-config', '--permission-prompts', 'none', '--no-session-persistence',
    '--system-prompt', system,
    '--json-schema', JSON.stringify(schema),
  ];
  if (effort) args.push('--effort', effort);
  if (fallbackModel && fallbackModel !== model) args.push('--fallback-model', fallbackModel);
  return args;
}

export async function callClaude(run, cfg, request) {
  const { model, effort, system, prompt, schema, cwd, allowRead = false, timeoutMs } = request;
  const args = claudeArgs({ model, fallbackModel: cfg.models.fallback, effort, system, schema, allowRead });
  let result;
  try {
    result = await run(cfg.claudeBin, args, {
      cwd,
      env: cfg.claudeEnv ?? cfg.childEnv,
      input: prompt,
      timeoutMs,
      maxOutputBytes: 4 * 1024 * 1024,
      signal: cfg.signal,
    });
  } catch {
    throw new ClaudeError('spawn');
  }
  if (result.aborted) throw new ClaudeError('aborted');
  if (result.timedOut) throw new ClaudeError('timeout');
  if (result.truncated) throw new ClaudeError('parse');
  let envelope = null;
  try { envelope = JSON.parse(result.stdout); } catch { /* handled below */ }
  if (Array.isArray(envelope)) envelope = envelope.findLast?.(item => item?.type === 'result') ?? null;
  if (!envelope || typeof envelope !== 'object') {
    const known = classify(`${result.stdout}\n${result.stderr}`.slice(0, 4000));
    if (known) throw known;
    throw new ClaudeError(result.code === 0 ? 'parse' : 'exit', { retryable: result.code !== 0 });
  }
  if (envelope.is_error || result.code !== 0) {
    const text = `${envelope.result ?? ''} ${envelope.api_error_status ?? ''} ${envelope.subtype ?? ''}`;
    throw classify(text) ?? new ClaudeError('api', { retryable: true });
  }
  const data = envelope.structured_output && typeof envelope.structured_output === 'object' && !Array.isArray(envelope.structured_output)
    ? envelope.structured_output
    : extractJsonObject(envelope.result);
  if (!data) throw new ClaudeError('empty');
  return { data, model: answeringModel(envelope, model), durationMs: result.durationMs ?? 0, turns: Number(envelope.num_turns ?? 0) };
}

export async function probeClaudeLogin(run, cfg) {
  try {
    const { data } = await callClaude(run, cfg, {
      model: cfg.models.fallback || cfg.models.verify,
      system: 'Reply with the JSON object {"ok": true}.',
      prompt: 'ok?',
      schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false },
      cwd: cfg.probeDir,
      timeoutMs: 60_000,
    });
    return data?.ok === true ? { ok: true, code: 'ok' } : { ok: false, code: 'empty' };
  } catch (error) {
    return { ok: false, code: error instanceof ClaudeError ? error.code : 'spawn' };
  }
}
