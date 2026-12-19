// Chart.js is ~200 KB of script that only the Analytics, Habits and Cycle views use.
// It is loaded the first time one of them draws a chart, not on every start.
const CHART_SRC = new URL('../vendor/chart/chart.umd.min.js', import.meta.url).href;
let chartPromise = null;

/**
 * True when Chart.js is ready. Otherwise starts loading it, calls `retry` once it
 * has loaded, and returns false so the caller can stop for now.
 */
export function chartReady(retry) {
  if (typeof window.Chart === 'function') return true;
  if (!chartPromise) {
    chartPromise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = CHART_SRC;
      script.async = true;
      script.onload = resolve;
      script.onerror = () => {
        chartPromise = null;
        script.remove();
        reject(new Error('Chart.js failed to load'));
      };
      document.head.appendChild(script);
    });
  }
  chartPromise.then(() => retry?.(), () => {});
  return false;
}
