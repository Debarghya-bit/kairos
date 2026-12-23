import { bmi, CalcError, evaluate, evaluateProgrammer, formatProgrammerValue } from './calc-engine.js';
import { escapeHtml } from './text.js';

const SCI_PRIMARY = [
  ['2nd', '2nd'], ['sin(', 'sin'], ['cos(', 'cos'], ['tan(', 'tan'],
  ['sinh(', 'sinh'], ['cosh(', 'cosh'], ['tanh(', 'tanh'], ['^2', 'x²'],
  ['^3', 'x³'], ['^', 'xʸ'], ['sqrt(', '√'], ['ln(', 'ln'],
  ['log(', 'log'], ['log2(', 'log₂'], ['exp(', 'eˣ'], ['abs(', '|x|'],
  ['pi', 'π'], ['e', 'e'], ['npr(', 'nPr'], ['ncr(', 'nCr'],
  ['root(', 'ⁿ√x'], ['1/(', '1/x'], ['!', 'n!'], [' mod ', 'mod'],
];

const SCI_SECONDARY = [
  ['2nd', '2nd'], ['asin(', 'sin⁻¹'], ['acos(', 'cos⁻¹'], ['atan(', 'tan⁻¹'],
  ['asinh(', 'sinh⁻¹'], ['acosh(', 'cosh⁻¹'], ['atanh(', 'tanh⁻¹'], ['sqrt(', '√'],
  ['cbrt(', '∛'], ['^', 'xʸ'], ['root(', 'ⁿ√x'], ['e^', 'eˣ'],
  ['10^', '10ˣ'], ['2^', '2ˣ'], ['exp(', 'exp'], ['abs(', '|x|'],
  ['pi', 'π'], ['e', 'e'], ['npr(', 'nPr'], ['ncr(', 'nCr'],
  [',', ','], ['1/(', '1/x'], ['!', 'n!'], [' mod ', 'mod'],
];

const PROG_KEYS = [
  ['base:HEX', 'HEX'], ['base:DEC', 'DEC'], ['base:OCT', 'OCT'], ['base:BIN', 'BIN'],
  ['A', 'A'], ['B', 'B'], ['C', 'C'], ['D', 'D'],
  ['E', 'E'], ['F', 'F'], [' AND ', 'AND'], [' OR ', 'OR'],
  [' XOR ', 'XOR'], ['NOT(', 'NOT'], ['<<', '<<'], ['>>', '>>'],
];

// Keys that type a whole word. The longest comes first, so "asin(" is found before "sin(".
const WORDS = ['ans', ...[...SCI_PRIMARY, ...SCI_SECONDARY, ...PROG_KEYS].map(([key]) => key)]
  .filter(key => /[a-z]{2}|[<>]{2}/i.test(key) && !key.startsWith('base:'))
  .sort((a, b) => b.length - a.length);

/** A result as it can be typed again: 1E+21, because a small e is the number 2.718…. */
export const asInput = value => String(value).replace('e', 'E');

/** DEL takes back one key press: all of "sin(", or one digit. */
export const deleteLast = expression => expression.slice(0, -(WORDS.find(word => expression.endsWith(word))?.length || 1));

/** What stays of an answer when `token` is typed after it: a number or function starts anew. */
export const keepAnswer = (answer, token) => {
  if (/^[0-9.A-F]$/.test(token) || token === '(' || /^[a-z]+\($/.test(token)) return '';
  return answer.startsWith('-') && /^[\^!]/.test(token) ? `(${answer})` : answer; // -5 squared is 25, but -5^2 is -25
};

const KEYPAD = [
  'AC', 'DEL', '()', '/',
  '7', '8', '9', '*',
  '4', '5', '6', '-',
  '1', '2', '3', '+',
  '0', '.', ',', '=',
];

const CM_PER_INCH = 2.54;
const KG_PER_LB = 0.45359237;
const NO_BMI = '—';
const round1 = value => Math.round(value * 10) / 10;

const KEY_LABELS = { '/': '÷', '*': '×', '-': '−' };

export function initCalculator() {
  const root = document.querySelector('#calculator-root');
  if (!root) return;
  const modal = root.closest('dialog');

  let expression = '';
  let ans = 0;
  let afterAnswer = false;
  let memory = 0;
  let history = [];
  let mode = 'standard';
  let angle = 'DEG';
  let base = 'DEC';
  let second = false;
  let errorMsg = '';

  root.innerHTML = `
    <div class="bento-grid calc-bento">
      <div class="calc-tab-card" data-resize-tab="calc-display">
        <div class="calc-display-wrap">
          <div class="calc-display" id="calc-display">0</div>
          <div class="calc-base-readout" id="calc-base-readout" hidden></div>
        </div>
      </div>
      <div class="calc-tab-card" data-resize-tab="calc-pad">
        <div class="calc-toolbar">
          <select data-calc-mode aria-label="Calculator mode">
            <option value="standard">Standard</option>
            <option value="scientific">Scientific</option>
            <option value="programmer">Programmer (32-bit)</option>
            <option value="bmi">BMI</option>
          </select>
          <select data-angle aria-label="Angle unit">
            <option value="DEG">DEG</option>
            <option value="RAD">RAD</option>
            <option value="GRAD">GRAD</option>
          </select>
          <select data-bmi-units aria-label="BMI units">
            <option value="metric">cm / kg</option>
            <option value="imperial">ft / lb</option>
          </select>
          <button type="button" class="keycap" data-calc-copy>Copy</button>
        </div>
        <div class="calc-bmi">
          <label data-bmi-metric>Height (cm)<input type="number" inputmode="decimal" min="0" step="any" data-bmi="cm"></label>
          <label data-bmi-metric>Weight (kg)<input type="number" inputmode="decimal" min="0" step="any" data-bmi="kg"></label>
          <label data-bmi-imperial hidden>Height (ft)<input type="number" inputmode="numeric" min="0" step="any" data-bmi="ft"></label>
          <label data-bmi-imperial hidden>Height (in)<input type="number" inputmode="decimal" min="0" step="any" data-bmi="in"></label>
          <label data-bmi-imperial hidden>Weight (lb)<input type="number" inputmode="decimal" min="0" step="any" data-bmi="lb"></label>
          <p>For adults 20 and over. BMI is a screening guide and doesn't account for muscle, age or build.</p>
        </div>
        <div class="calc-memory">
          <button type="button" class="keycap" data-calc="mc">MC</button>
          <button type="button" class="keycap" data-calc="mr">MR</button>
          <button type="button" class="keycap" data-calc="m+">M+</button>
          <button type="button" class="keycap" data-calc="m-">M-</button>
          <button type="button" class="keycap" data-calc="ans">Ans</button>
          <button type="button" class="keycap" data-calc="(">(</button>
          <button type="button" class="keycap" data-calc=")">)</button>
        </div>
        <div class="calc-scientific" id="calc-scientific"></div>
        <div class="calc-programmer" id="calc-programmer"></div>
        <div class="calc-keypad" id="calc-keypad"></div>
      </div>
      <div class="calc-tab-card" data-resize-tab="calc-history">
        <div class="calc-history" id="calc-history"></div>
      </div>
    </div>
  `;

  const displayEl = root.querySelector('#calc-display');
  const baseReadout = root.querySelector('#calc-base-readout');
  const sciEl = root.querySelector('#calc-scientific');
  const progEl = root.querySelector('#calc-programmer');
  const keypadEl = root.querySelector('#calc-keypad');
  const historyEl = root.querySelector('#calc-history');

  const bmiInputs = Object.fromEntries([...root.querySelectorAll('[data-bmi]')].map(el => [el.dataset.bmi, el]));
  let bmiUnits = 'metric';

  /** Height in cm and weight in kg from the visible fields (0 when empty). */
  const readBmi = () => {
    const num = key => Number(bmiInputs[key].value) || 0;
    return bmiUnits === 'metric'
      ? { cm: num('cm'), kg: num('kg') }
      : { cm: (num('ft') * 12 + num('in')) * CM_PER_INCH, kg: num('lb') * KG_PER_LB };
  };

  /** Switch units, carrying over what was typed. */
  const setBmiUnits = units => {
    const { cm, kg } = readBmi();
    bmiUnits = units;
    if (units === 'metric') {
      bmiInputs.cm.value = cm ? round1(cm) : '';
      bmiInputs.kg.value = kg ? round1(kg) : '';
    } else {
      const inches = round1(cm / CM_PER_INCH);
      bmiInputs.ft.value = cm ? Math.floor(inches / 12) : '';
      bmiInputs.in.value = cm ? round1(inches % 12) : '';
      bmiInputs.lb.value = kg ? round1(kg / KG_PER_LB) : '';
    }
    root.querySelectorAll('[data-bmi-metric]').forEach(el => { el.hidden = units !== 'metric'; });
    root.querySelectorAll('[data-bmi-imperial]').forEach(el => { el.hidden = units !== 'imperial'; });
  };

  const updateBmi = () => {
    const { cm, kg } = readBmi();
    const result = bmi(cm, kg);
    displayEl.textContent = result ? result.value.toFixed(1) : NO_BMI;
    let info = 'Enter your height and weight';
    if (result) {
      const [low, high] = result.healthyKg.map(v => round1(bmiUnits === 'metric' ? v : v / KG_PER_LB));
      info = `<strong>${result.category}</strong> · healthy range for this height: ${low}–${high} ${bmiUnits === 'metric' ? 'kg' : 'lb'}`;
    } else if (cm && kg) {
      info = 'Check your height and weight';
    }
    baseReadout.innerHTML = `<span>${info}</span>`;
  };

  const smartParen = expr => {
    const opens = (expr.match(/\(/g) || []).length;
    const closes = (expr.match(/\)/g) || []).length;
    const last = expr.trimEnd().slice(-1);
    if (opens > closes && /[0-9a-zA-Z)!%]$/.test(last)) return ')';
    return '(';
  };

  const isDigitAllowedInBase = key => {
    if (mode !== 'programmer') return true;
    if (/^[A-F]$/.test(key)) return base === 'HEX';
    if (key === '8' || key === '9') return base === 'DEC' || base === 'HEX';
    if (/^[2-7]$/.test(key)) return base !== 'BIN';
    if (key === '.') return false;
    return true;
  };

  const updateView = () => {
    modal.dataset.mode = mode;
    baseReadout.hidden = mode !== 'programmer' && mode !== 'bmi';
    if (mode === 'bmi') return updateBmi();
    displayEl.textContent = errorMsg || expression || '0';

    if (mode === 'programmer') {
      try {
        const val = evaluateProgrammer(expression || '0', base);
        baseReadout.innerHTML = ['HEX', 'DEC', 'OCT', 'BIN']
          .map(b => `<span><strong>${b}</strong> ${formatProgrammerValue(val, b)}</span>`)
          .join('');
      } catch {
        baseReadout.innerHTML = '<span>HEX —</span><span>DEC —</span><span>OCT —</span><span>BIN —</span>';
      }
    }

    const sciKeys = second ? SCI_SECONDARY : SCI_PRIMARY;
    sciEl.innerHTML = sciKeys
      .map(
        ([val, label]) =>
          `<button type="button" class="keycap ${val === '2nd' && second ? 'is-active' : ''}" data-calc="${val}">${label}</button>`
      )
      .join('');

    progEl.innerHTML = PROG_KEYS.map(([val, label]) => {
      const isBase = val.startsWith('base:');
      const active = isBase && val.slice(5) === base;
      const disabled = !isBase && !isDigitAllowedInBase(val);
      return `<button type="button" class="keycap ${active ? 'is-active' : ''}" data-calc="${val}" ${
        disabled ? 'disabled' : ''
      }>${label}</button>`;
    }).join('');

    keypadEl.innerHTML = KEYPAD.map(key => {
      const disabled = !isDigitAllowedInBase(key);
      return `<button type="button" class="keycap ${key === '=' ? 'primary' : ''}" data-calc="${key}" ${
        disabled ? 'disabled' : ''
      }>${KEY_LABELS[key] || key}</button>`;
    }).join('');

    historyEl.innerHTML =
      history
        .map((item, idx) => `<button type="button" data-history="${idx}">${escapeHtml(item.input)} = ${asInput(item.output)}</button>`)
        .join('') +
      (history.length ? '<button type="button" data-clear-history>Clear history</button>' : '');
  };

  const handleInput = value => {
    errorMsg = '';
    if (value === '2nd') {
      second = !second;
      return updateView();
    }
    if (value.startsWith('base:')) {
      const nextBase = value.slice(5);
      try {
        const currentVal = evaluateProgrammer(expression || '0', base);
        expression = expression ? formatProgrammerValue(currentVal, nextBase) : '';
      } catch {
        expression = '';
      }
      base = nextBase;
      return updateView();
    }
    if (value === 'AC') {
      expression = '';
      afterAnswer = false;
      return updateView();
    }
    if (value === 'DEL') {
      expression = deleteLast(expression);
      afterAnswer = false;
      return updateView();
    }
    if (value === '=') {
      if (!expression.trim()) return;
      try {
        ans = mode === 'programmer' ? evaluateProgrammer(expression, base) : evaluate(expression, { angle, ans });
        const output = mode === 'programmer' ? formatProgrammerValue(ans, base) : ans;
        history.unshift({ input: expression, output, mode, base, angle });
        history = history.slice(0, 50);
        expression = asInput(output);
        afterAnswer = true;
      } catch (err) {
        errorMsg = err instanceof CalcError ? err.message : 'Invalid input';
      }
      return updateView();
    }
    if (value === 'mc') {
      memory = 0;
      return;
    }
    // "8" then 1/x, 10ˣ, 2ˣ or MR means 8 × …, not the digits run together.
    const recalled = value === 'mr' ? memory : value === 'ans' && mode === 'programmer' ? ans : null;
    if (recalled !== null || /^(?:1\/\(|10\^|2\^)$/.test(value)) {
      if (recalled !== null) value = mode === 'programmer' ? formatProgrammerValue(recalled, base) : asInput(recalled);
      if (value.startsWith('-')) value = `(${value})`; // see keepAnswer
      if (afterAnswer) expression = '';
      else if (/[0-9.)!%a-z]$/i.test(expression.trimEnd()) && !/\b(?:mod|AND|OR|XOR|NOT)$/.test(expression.trimEnd())) expression += '*';
    }
    if (value === 'm+' || value === 'm-') {
      try {
        const val =
          mode === 'programmer'
            ? evaluateProgrammer(expression || '0', base)
            : evaluate(expression || '0', { angle, ans });
        memory += value === 'm+' ? val : -val;
      } catch {
        // Ignore invalid expression on memory store
      }
      return;
    }

    const token = value === '()' ? smartParen(expression) : value;
    if (afterAnswer) expression = keepAnswer(expression, token);
    afterAnswer = false;
    expression += token;
    updateView();
  };

  root.addEventListener('click', async event => {
    const calcBtn = event.target.closest('[data-calc]');
    if (calcBtn) {
      calcBtn.blur();
      handleInput(calcBtn.dataset.calc);
      return;
    }
    const histBtn = event.target.closest('[data-history]');
    if (histBtn) {
      ({ input: expression, mode, base, angle } = history[Number(histBtn.dataset.history)]);
      root.querySelector('[data-calc-mode]').value = mode;
      root.querySelector('[data-angle]').value = angle;
      afterAnswer = false;
      errorMsg = '';
      updateView();
      return;
    }
    if (event.target.closest('[data-clear-history]')) {
      history = [];
      updateView();
      return;
    }
    if (event.target.closest('[data-calc-copy]')) {
      const value = mode === 'bmi' ? displayEl.textContent : expression || '0';
      if (value !== NO_BMI) await navigator.clipboard?.writeText(value).catch(() => {});
    }
  });

  root.addEventListener('change', event => {
    if (event.target.matches('[data-calc-mode]')) {
      mode = event.target.value;
      expression = '';
      errorMsg = '';
      afterAnswer = false;
      updateView();
    } else if (event.target.matches('[data-angle]')) {
      angle = event.target.value;
    } else if (event.target.matches('[data-bmi-units]')) {
      setBmiUnits(event.target.value);
      updateView();
    }
  });

  root.addEventListener('input', event => {
    if (event.target.matches('[data-bmi]')) updateBmi();
  });

  document.addEventListener('keydown', event => {
    if (!modal?.open || mode === 'bmi' || event.repeat || event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.target?.closest?.('select, input, textarea')) return;
    // Enter presses these buttons. Digits still go to the display: the window opens with Resize focused.
    if (event.key === 'Enter' && event.target?.closest?.('[data-action="close-modal"], [data-resize-folder], [data-resize-reset]')) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      handleInput('=');
    } else if (event.key === 'Backspace') {
      event.preventDefault();
      handleInput('DEL');
    } else if (/^[0-9.+\-*/^()%!,]$/.test(event.key) || (mode === 'programmer' && /^[a-fA-F]$/.test(event.key))) {
      event.preventDefault();
      handleInput(mode === 'programmer' ? event.key.toUpperCase() : event.key);
    }
  });

  updateView();
}
