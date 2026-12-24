export class CalcError extends Error {}

const UNARY_FUNCS = {
  sin: Math.sin,
  cos: Math.cos,
  tan: Math.tan,
  asin: Math.asin,
  acos: Math.acos,
  atan: Math.atan,
  sinh: Math.sinh,
  cosh: Math.cosh,
  tanh: Math.tanh,
  asinh: Math.asinh,
  acosh: Math.acosh,
  atanh: Math.atanh,
  sqrt: Math.sqrt,
  cbrt: Math.cbrt,
  ln: Math.log,
  log: Math.log10,
  log2: Math.log2,
  exp: Math.exp,
  abs: Math.abs,
};

export function evaluate(expression, { angle = 'DEG', ans = 0 } = {}) {
  const tokens = tokenize(expression);
  if (!tokens.length) return 0;
  let pos = 0;
  const peek = () => tokens[pos];
  const take = () => tokens[pos++];
  // Whole turns go first: they are exact in degrees, but not as a multiple of pi.
  const radians = n => (angle === 'DEG' ? ((n % 360) * Math.PI) / 180 : angle === 'GRAD' ? ((n % 400) * Math.PI) / 200 : n);
  const degrees = n => (angle === 'DEG' ? (n * 180) / Math.PI : angle === 'GRAD' ? (n * 200) / Math.PI : n);

  function primary() {
    const token = take();
    if (token === undefined) throw new CalcError('Invalid input');
    if (token === '(') {
      const value = add();
      if (take() !== ')') throw new CalcError('Missing )');
      return value;
    }
    if (token === 'pi') return Math.PI;
    if (token === 'e') return Math.E;
    if (token === 'ans') return ans;
    if (isNumber(token)) return Number(token);

    if (token in UNARY_FUNCS) {
      let value;
      if (peek() === '(') {
        take();
        value = add();
        if (take() !== ')') throw new CalcError('Missing )');
      } else {
        value = val(primary());
      }
      const ofAngle = ['sin', 'cos', 'tan'].includes(token);
      if (ofAngle) value = radians(value);
      if (token === 'tan' && Math.abs(Math.cos(value)) < 1e-12) {
        throw new CalcError('Undefined');
      }
      const result = UNARY_FUNCS[token](value);
      if (!Number.isFinite(result)) {
        throw new CalcError(token === 'tan' ? 'Undefined' : 'Invalid input');
      }
      if (['asin', 'acos', 'atan'].includes(token)) {
        return degrees(result);
      }
      // sin(180) is a tiny number instead of 0, because pi is not exact.
      return ofAngle && Math.abs(result) < Math.abs(value) * 1e-15 ? 0 : result;
    }

    if (token === 'npr' || token === 'ncr' || token === 'root') {
      if (take() !== '(') throw new CalcError('Invalid input');
      const a = val(add());
      if (take() !== ',') throw new CalcError('Invalid input');
      const b = val(add());
      if (take() !== ')') throw new CalcError('Missing )');
      if (token === 'root') return nthRoot(a, b);
      return combinations(token, a, b);
    }

    throw new CalcError('Invalid input');
  }

  function postfix() {
    let value = primary();
    while (peek() === '!' || peek() === '%') {
      const op = take();
      if (op === '!') value = factorial(val(value));
      else value = { value: val(value) / 100, percent: true };
    }
    return value;
  }

  function power() {
    let left = postfix();
    if (peek() === '^') {
      take();
      left = Math.pow(val(left), val(unary()));
    }
    return left;
  }

  function unary() {
    if (peek() === '-') {
      take();
      return -val(unary());
    }
    if (peek() === '+') {
      take();
      return val(unary());
    }
    return power();
  }

  function multiply() {
    let left = unary();
    while (['*', '/', 'mod'].includes(peek())) {
      const op = take();
      const right = val(unary());
      if ((op === '/' || op === 'mod') && right === 0) {
        throw new CalcError('Cannot divide by zero');
      }
      left = op === '*' ? val(left) * right : op === '/' ? val(left) / right : remainder(val(left), right);
    }
    return left;
  }

  function add() {
    let left = multiply();
    let largest = 0;
    while (['+', '-'].includes(peek())) {
      const op = take();
      const right = multiply();
      const r = val(right);
      const delta = right?.percent ? val(left) * r : r;
      largest = Math.max(largest, Math.abs(val(left)), Math.abs(delta));
      left = op === '+' ? val(left) + delta : val(left) - delta;
    }
    return largest ? trimNoise(left, largest) : left;
  }

  const result = val(add());
  if (pos !== tokens.length) throw new CalcError('Invalid input');
  if (!Number.isFinite(result)) throw new CalcError('Invalid input');
  return round(result);
}

const BASE_RADIX = { BIN: 2, OCT: 8, DEC: 10, HEX: 16 };

export function evaluateProgrammer(expression, base = 'DEC') {
  const radix = BASE_RADIX[base] || 10;
  const raw = String(expression).trim().toUpperCase().replace(/×/g, '*').replace(/÷/g, '/').replace(/−/g, '-');
  if (!raw) return 0;
  const pattern = /(?:0X[0-9A-F]+|\b(?:AND|XOR|OR|NOT)\b|[0-9A-F]+|<<|>>|[()+\-*/%])/g;
  const matched = raw.match(pattern) || [];
  if (matched.join('') !== raw.replace(/\s+/g, '')) {
    throw new CalcError('Invalid input');
  }
  let pos = 0;
  const peek = () => matched[pos];
  const take = () => matched[pos++];

  const parseIntToken = tok => {
    const clean = tok.startsWith('0X') ? tok.slice(2) : tok;
    const validRe = radix === 2 ? /^[01]+$/ : radix === 8 ? /^[0-7]+$/ : radix === 10 ? /^\d+$/ : /^[0-9A-F]+$/;
    if (!validRe.test(clean)) throw new CalcError('Invalid input');
    return parseInt(clean, radix) | 0;
  };

  function prim() {
    const t = take();
    if (t === undefined) throw new CalcError('Invalid input');
    if (t === '(') {
      const v = bitOr();
      if (take() !== ')') throw new CalcError('Missing )');
      return v;
    }
    if (t === 'NOT') return ~prim();
    if (t === '-') return -prim();
    if (t === '+') return prim();
    return parseIntToken(t);
  }

  function mul() {
    let v = prim();
    while (['*', '/', '%'].includes(peek())) {
      const op = take();
      const r = prim();
      if ((op === '/' || op === '%') && r === 0) throw new CalcError('Cannot divide by zero');
      v = op === '*' ? Math.imul(v, r) : op === '/' ? Math.trunc(v / r) : v % r;
    }
    return v | 0;
  }

  function sum() {
    let v = mul();
    while (['+', '-'].includes(peek())) {
      const op = take();
      const r = mul();
      v = (op === '+' ? v + r : v - r) | 0;
    }
    return v;
  }

  function shift() {
    let v = sum();
    while (['<<', '>>'].includes(peek())) {
      const op = take();
      const r = sum();
      v = op === '<<' ? v << r : v >> r;
    }
    return v;
  }

  function bitAnd() {
    let v = shift();
    while (peek() === 'AND') {
      take();
      v = v & shift();
    }
    return v;
  }

  function bitXor() {
    let v = bitAnd();
    while (peek() === 'XOR') {
      take();
      v = v ^ bitAnd();
    }
    return v;
  }

  function bitOr() {
    let v = bitXor();
    while (peek() === 'OR') {
      take();
      v = v | bitXor();
    }
    return v;
  }

  const out = bitOr();
  if (pos !== matched.length) throw new CalcError('Invalid input');
  return out;
}

export function formatProgrammerValue(num, base) {
  const n = Math.trunc(num) >>> 0;
  if (base === 'BIN') return n.toString(2);
  if (base === 'OCT') return n.toString(8);
  if (base === 'HEX') return n.toString(16).toUpperCase();
  return String(Math.trunc(num));
}

function val(x) {
  return typeof x === 'object' ? x.value : x;
}

/** `e` is always the number 2.718…; a capital E means "times ten to the power", as in 1E+21. */
function tokenize(raw) {
  const input = String(raw)
    .replaceAll('π', 'pi')
    .replace(/×/g, '*')
    .replace(/÷/g, '/')
    .replace(/−/g, '-')
    .replace(/\s+/g, '');

  const found =
    input.match(
      /(?:\d+(?:\.\d*)?|\.\d+)(?:E[+-]?\d+)?|asinh|acosh|atanh|asin|acos|atan|sinh|cosh|tanh|sqrt|cbrt|root|log2|sin|cos|tan|log|ln|exp|abs|npr|ncr|ans|pi|mod|e|[()+\-*/^%!,]/g
    ) || [];

  if (found.join('') !== input) throw new CalcError('Invalid input');
  const out = [];
  for (const token of found) {
    const prev = out[out.length - 1];
    if (prev && isEnd(prev) && isStart(token)) out.push('*');
    out.push(token);
  }
  return out;
}

function isNumber(value) {
  return /^\d|^\.\d/.test(value);
}

function isEnd(token) {
  return isNumber(token) || ['pi', 'e', 'ans', ')', '!', '%'].includes(token);
}

function isStart(token) {
  return (
    isNumber(token) ||
    [
      'pi', 'e', 'ans', '(', 'sin', 'cos', 'tan', 'asin', 'acos', 'atan',
      'sinh', 'cosh', 'tanh', 'asinh', 'acosh', 'atanh', 'sqrt', 'cbrt',
      'root', 'log', 'log2', 'ln', 'exp', 'abs', 'npr', 'ncr',
    ].includes(token)
  );
}

function nthRoot(n, x) {
  if (!Number.isFinite(n) || !Number.isFinite(x) || n === 0) throw new CalcError('Invalid input');
  if (x < 0) {
    if (Number.isInteger(n) && Math.abs(n % 2) === 1) {
      return -Math.pow(-x, 1 / n);
    }
    throw new CalcError('Invalid input');
  }
  return Math.pow(x, 1 / n);
}

function factorial(n) {
  if (!Number.isInteger(n) || n < 0 || n > 170) throw new CalcError('Invalid input');
  let result = 1;
  for (let i = 2; i <= n; i++) result *= i;
  return result;
}

function combinations(kind, n, r) {
  if (!Number.isInteger(n) || !Number.isInteger(r) || n < 0 || r < 0 || r > n) {
    throw new CalcError('Invalid input');
  }
  // Multiply step by step: 200! is too big for a number, but nCr(200, 2) is just 19900.
  const steps = kind === 'npr' ? r : Math.min(r, n - r);
  let result = 1;
  for (let i = 1; i <= steps && Number.isFinite(result); i++) {
    result = kind === 'npr' ? result * (n - i + 1) : (result * (n - steps + i)) / i;
  }
  if (!Number.isFinite(result)) throw new CalcError('Invalid input');
  return result;
}

/** Hides noise such as 0.30000000000000004. Whole numbers have none. */
function round(value) {
  return Number.isSafeInteger(value) ? value : Number(value.toPrecision(14));
}

/** A sum or a remainder is only exact to 15 digits of its largest part: 1000.1 - 1000 is 0.1, not 0.1000000000000227. */
function trimNoise(value, largest) {
  const decimals = 14 - Math.floor(Math.log10(Math.abs(largest)));
  return decimals >= 0 && decimals <= 100 ? Number(value.toFixed(decimals)) : value;
}

/** 1 mod 0.1 is 0. Plain % leaves almost another 0.1, because 0.1 is not exact. */
function remainder(a, b) {
  const rest = trimNoise(a % b, a);
  return Math.abs(rest) === Math.abs(trimNoise(b, a)) ? 0 : rest;
}

const BMI_CATEGORIES = [
  [18.5, 'Underweight'],
  [25, 'Healthy weight'],
  [30, 'Overweight'],
  [Infinity, 'Obesity'],
];

/** Adult BMI (WHO ranges), or null when the height or weight is not plausible. */
export function bmi(heightCm, weightKg) {
  if (!(heightCm >= 50 && heightCm <= 300 && weightKg >= 10 && weightKg <= 700)) return null;
  const m2 = (heightCm / 100) ** 2;
  // Categorise the rounded value, so the label always agrees with the number shown.
  const value = Math.round((weightKg / m2) * 10) / 10;
  return {
    value,
    category: BMI_CATEGORIES.find(([limit]) => value < limit)[1],
    healthyKg: [18.5 * m2, 24.9 * m2],
  };
}
