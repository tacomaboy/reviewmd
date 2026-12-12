import { installDateBudget } from './date-budget';

const MAX_SOURCE_CHARS = 50_000;
/**
 * How much date work one diagram may do (see `sandbox/date-budget.ts`). Charged: the time inside dayjs
 * `add`/`format`/`parse` and `Date` setters and reads (`valueOf`, `getTime`, the getters, `getTimezoneOffset`), plus the
 * gaps under 5 ms between those calls. For a Gantt chart that is nearly all of its synchronous work. Never charged: waits,
 * layout passes of 5 ms or more that touch no date, and other frames' tasks; such non-date work is linear in the source,
 * and the frame manager's 10 second watchdog is the backstop. Format strings and date values over 200 characters are
 * refused, because one call on them cannot be interrupted. Up to four frames draw at once, and a browser that keeps
 * sandboxed frames in the app's process runs their work back to back; four budgets (1,000 ms) stay under the main tab's
 * 1,500 ms bar. Ordinary charts take milliseconds, but one on a very slow device can still go over; it then shows its source.
 */
const DATE_BUDGET_MS = 250;
const budget = installDateBudget(DATE_BUDGET_MS);

function connect(event: MessageEvent<unknown>): void {
  if (event.source !== window.parent || event.ports.length !== 1) return;
  const data = event.data;
  if (typeof data !== 'object' || data === null || !('type' in data) || !('v' in data)) return;
  if (data.type !== 'rmd-mermaid-port' || data.v !== 1 || Object.keys(data).length !== 2) return;

  window.removeEventListener('message', connect);
  const [port] = event.ports;
  let used = false;
  port.onmessage = async ({ data }: MessageEvent<unknown>) => {
    if (typeof data !== 'object' || data === null || !('id' in data) || typeof data.id !== 'number' || !Number.isSafeInteger(data.id)) return;
    const { id } = data;
    const fail = () => port.postMessage({ id, type: 'error', message: 'Could not draw this diagram.' });
    if (used || !('type' in data) || data.type !== 'render'
      || !('source' in data) || typeof data.source !== 'string' || data.source.length > MAX_SOURCE_CHARS
      || !('theme' in data) || (data.theme !== 'light' && data.theme !== 'dark')
      || Object.keys(data).length !== 4) {
      fail();
      return;
    }

    // The parent creates one frame for each diagram, so its validated request supplies the theme at initialization.
    used = true;
    try {
      const { default: mermaid } = await import('mermaid');
      mermaid.initialize({
        securityLevel: 'strict',
        startOnLoad: false,
        maxTextSize: MAX_SOURCE_CHARS,
        suppressErrorRendering: true,
        logLevel: 'fatal',
        htmlLabels: false,
        theme: data.theme === 'dark' ? 'dark' : 'default',
        secure: [
          ...mermaid.mermaidAPI.defaultConfig.secure!,
          'themeCSS', 'themeVariables', 'fontFamily', 'dompurifyConfig', 'htmlLabels',
        ],
      });
      document.body.style.margin = '0';
      const host = document.createElement('div');
      document.body.append(host);
      budget.arm();
      const { svg } = await mermaid.render('rmd-diagram', data.source);
      if (budget.tripped) throw new Error('date work over the budget');
      host.innerHTML = svg;
      port.postMessage({ id, type: 'rendered', height: host.getBoundingClientRect().height });
    } catch {
      document.body.replaceChildren();
      fail();
    }
  };
}

if (window.parent !== window) window.addEventListener('message', connect);
