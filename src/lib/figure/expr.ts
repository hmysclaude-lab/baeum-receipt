/**
 * A small, safe function-of-x language for figure graphs and label checks. No eval: the text is parsed into a tree and
 * evaluated by a closure. Grammar: numbers, x, pi/π, e, + − * / ^, parentheses, unary minus, implicit products
 * (2x, 3(x+1), (x−1)(x+2), 2sin(x)), and sin cos tan sqrt abs exp ln log (base 10). Angles are radians.
 * Same code runs in the browser and in the Edge route (Deno): data-only, no DOM.
 */
export const EXPR_MAX_CHARS = 120;
const MAX_NODES = 200;
type Node = { op: 'num'; value: number } | { op: 'x' } | { op: 'neg'; a: Node } | { op: '+' | '-' | '*' | '/' | '^'; a: Node; b: Node }
  | { op: 'fn'; name: FnName; a: Node };
const FNS = { sin: Math.sin, cos: Math.cos, tan: Math.tan, sqrt: Math.sqrt, abs: Math.abs, exp: Math.exp, ln: Math.log, log: Math.log10 } as const;
type FnName = keyof typeof FNS;
type Token = { t: 'num'; v: number } | { t: 'id'; v: string } | { t: 'op'; v: string };

function tokenize(source: string): Token[] {
  const text = source.replace(/π/g, 'pi').replace(/[−–]/g, '-').replace(/[×·]/g, '*').replace(/÷/g, '/').replace(/\s+/g, '');
  const out: Token[] = [];
  for (let i = 0; i < text.length;) {
    const rest = text.slice(i);
    const num = /^(?:\d+\.?\d*|\.\d+)/.exec(rest);
    if (num) { out.push({ t: 'num', v: Number(num[0]) }); i += num[0].length; continue; }
    const id = /^[a-z]+/.exec(rest);
    if (id) {
      // Split a run of letters into known words: "2xsin" never happens, but "xpi" / "pix" may.
      let word = id[0];
      while (word) {
        const known = ['sqrt', 'sin', 'cos', 'tan', 'abs', 'exp', 'log', 'ln', 'pi', 'x', 'e'].find(name => word.startsWith(name));
        if (!known) throw new Error(`식에 알 수 없는 이름이 있습니다: ${word}`);
        out.push({ t: 'id', v: known }); word = word.slice(known.length);
      }
      i += id[0].length; continue;
    }
    if ('+-*/^()'.includes(text[i])) { out.push({ t: 'op', v: text[i] }); i++; continue; }
    throw new Error(`식에 쓸 수 없는 글자가 있습니다: ${text[i]}`);
  }
  return out;
}

/** Parse; throws a Korean sentence on anything outside the grammar. */
export function parseExpr(source: string): Node {
  if (typeof source !== 'string' || !source.trim() || source.length > EXPR_MAX_CHARS) throw new Error(`식은 1~${EXPR_MAX_CHARS}자여야 합니다.`);
  const tokens = tokenize(source);
  let at = 0, nodes = 0;
  const node = <T extends Node>(value: T): T => { if (++nodes > MAX_NODES) throw new Error('식이 너무 깁니다.'); return value; };
  const peek = () => tokens[at];
  const isOp = (v: string) => peek()?.t === 'op' && peek()!.v === v;
  const startsFactor = () => { const k = peek(); return !!k && (k.t === 'num' || k.t === 'id' || (k.t === 'op' && k.v === '(')); };
  function sum(): Node {
    let left = product();
    while (isOp('+') || isOp('-')) { const op = (tokens[at++] as { v: '+' | '-' }).v; left = node({ op, a: left, b: product() }); }
    return left;
  }
  function product(): Node {
    let left = unary();
    for (;;) {
      if (isOp('*') || isOp('/')) { const op = (tokens[at++] as { v: '*' | '/' }).v; left = node({ op, a: left, b: unary() }); }
      else if (startsFactor()) left = node({ op: '*', a: left, b: power() });
      else return left;
    }
  }
  function unary(): Node {
    if (isOp('-')) { at++; return node({ op: 'neg', a: unary() }); }
    if (isOp('+')) { at++; return unary(); }
    return power();
  }
  function power(): Node {
    const base = atom();
    if (isOp('^')) { at++; return node({ op: '^', a: base, b: unary() }); }
    return base;
  }
  function atom(): Node {
    const k = tokens[at++];
    if (!k) throw new Error('식이 끝까지 완성되지 않았습니다.');
    if (k.t === 'num') return node({ op: 'num', value: k.v });
    if (k.t === 'op' && k.v === '(') { const inner = sum(); if (!isOp(')')) throw new Error('괄호가 닫히지 않았습니다.'); at++; return inner; }
    if (k.t === 'id') {
      if (k.v === 'x') return node({ op: 'x' });
      if (k.v === 'pi') return node({ op: 'num', value: Math.PI });
      if (k.v === 'e') return node({ op: 'num', value: Math.E });
      if (!isOp('(')) throw new Error(`${k.v} 뒤에는 괄호가 와야 합니다.`);
      at++; const inner = sum(); if (!isOp(')')) throw new Error('괄호가 닫히지 않았습니다.'); at++;
      return node({ op: 'fn', name: k.v as FnName, a: inner });
    }
    throw new Error('식의 형식을 확인하세요.');
  }
  const tree = sum();
  if (at !== tokens.length) throw new Error('식의 형식을 확인하세요.');
  return tree;
}

function run(n: Node, x: number): number {
  switch (n.op) {
    case 'num': return n.value;
    case 'x': return x;
    case 'neg': return -run(n.a, x);
    case '+': return run(n.a, x) + run(n.b, x);
    case '-': return run(n.a, x) - run(n.b, x);
    case '*': return run(n.a, x) * run(n.b, x);
    case '/': return run(n.a, x) / run(n.b, x);
    case '^': return Math.pow(run(n.a, x), run(n.b, x));
    case 'fn': return FNS[n.name](run(n.a, x));
  }
}

export type Fn = (x: number) => number;
/** A callable f(x). Non-finite results (outside the domain, division by zero) come back as NaN. */
export function compileExpr(source: string): Fn {
  const tree = parseExpr(source);
  return x => { const y = run(tree, x); return Number.isFinite(y) ? y : NaN; };
}
/** A constant expression ("3", "2pi/3", "sqrt(2)") as a number, or null when it uses x or is not finite. */
export function constantValue(source: string): number | null {
  try {
    const tree = parseExpr(source);
    const uses = (n: Node): boolean => n.op === 'x' || ('a' in n && uses(n.a)) || ('b' in n && uses((n as { b: Node }).b));
    if (uses(tree)) return null;
    const value = run(tree, 0);
    return Number.isFinite(value) ? value : null;
  } catch { return null; }
}
