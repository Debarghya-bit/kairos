import { CalcError, evaluate, evaluateProgrammer, formatProgrammerValue } from './calc-engine.js';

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

const KEYPAD = [
  'AC', 'DEL', '()', '/',
  '7', '8', '9', '*',
  '4', '5', '6', '-',
  '1', '2', '3', '+',
  '0', '.', ',', '=',
];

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
            <option value="programmer">Programmer</option>
          </select>
          <select data-angle aria-label="Angle unit">
            <option value="DEG">DEG</option>
            <option value="RAD">RAD</option>
            <option value="GRAD">GRAD</option>
          </select>
          <button type="button" class="keycap" data-calc-copy>Copy</button>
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
    displayEl.textContent = errorMsg || expression || '0';
    baseReadout.hidden = mode !== 'programmer';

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
        .map((item, idx) => `<button type="button" data-history="${idx}">${escapeHtml(item.input)} = ${item.output}</button>`)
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
      expression = expression.slice(0, -1);
      afterAnswer = false;
      return updateView();
    }
    if (value === '=') {
      if (!expression.trim()) return;
      try {
        const output =
          mode === 'programmer'
            ? formatProgrammerValue(evaluateProgrammer(expression, base), base)
            : evaluate(expression, { angle, ans });
        if (mode !== 'programmer') ans = Number(output);
        history.unshift({ input: expression, output });
        history = history.slice(0, 50);
        expression = String(output);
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
    if (value === 'mr' || /^(?:1\/\(|10\^|2\^)$/.test(value)) {
      if (value === 'mr') value = String(memory);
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
    if (afterAnswer && (/^[0-9.A-F]$/.test(token) || token === '(' || /^[a-z]+\($/.test(token))) {
      expression = '';
    }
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
      expression = history[Number(histBtn.dataset.history)].input;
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
      await navigator.clipboard?.writeText(expression || '0').catch(() => {});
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
    }
  });

  document.addEventListener('keydown', event => {
    if (!modal?.open || event.repeat || event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.target?.closest?.('select, input, textarea, [data-action="close-modal"], [data-resize-folder], [data-resize-reset]')) {
      return;
    }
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

function escapeHtml(value) {
  const span = document.createElement('span');
  span.textContent = value;
  return span.innerHTML;
}
