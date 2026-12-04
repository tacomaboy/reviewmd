// @vitest-environment jsdom
import { describe, expect, test, vi } from 'vitest';

// A DOMPurify that reports it cannot work here (as it does when the browser lacks the DOM features it needs).
vi.mock('dompurify', () => ({ default: () => ({ isSupported: false, sanitize: (s: string) => s }) }));

describe('sanitizeHtml when DOMPurify is not supported', () => {
  test('fails closed: the HTML comes back as text, with no elements', async () => {
    const { sanitizeHtml } = await import('./sanitize');
    const f = sanitizeHtml('<img src=x onerror=alert(1)><script>alert(1)</script>')!;
    expect(f.querySelectorAll('*')).toHaveLength(0);
    expect(f.textContent).toBe('<img src=x onerror=alert(1)><script>alert(1)</script>');
  });
});
