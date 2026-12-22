export function createSearchController({ inputEl, clearBtn, onResults }) {
  let timer = null;
  let requestToken = 0;

  const runSearch = async query => {
    clearTimeout(timer); // clearing the box must also cancel the search it replaces
    const token = ++requestToken;
    clearBtn.hidden = !query.trim();
    await onResults(query.trim(), () => token === requestToken);
  };

  inputEl.addEventListener('input', () => {
    const q = inputEl.value;
    clearBtn.hidden = !q.trim();
    clearTimeout(timer);
    timer = setTimeout(() => {
      runSearch(q);
    }, 180);
  });

  inputEl.addEventListener('keydown', e => {
    if (e.key === 'Escape' && inputEl.value) {
      e.stopPropagation();
      inputEl.value = '';
      runSearch('');
    }
  });

  clearBtn.addEventListener('click', () => {
    inputEl.value = '';
    runSearch('');
    inputEl.focus();
  });

  return {
    getQuery: () => inputEl.value.trim(),
    setQuery: q => {
      inputEl.value = q;
      runSearch(q);
    },
    nextToken: () => ++requestToken,
    isCurrentToken: t => t === requestToken,
  };
}
