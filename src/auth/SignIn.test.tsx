// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { SignIn } from './SignIn';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLElement;
let root: Root;
beforeEach(() => { host = document.createElement('div'); document.body.append(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); });

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
async function render(fetchImpl: typeof fetch, extra: Partial<Parameters<typeof SignIn>[0]> = {}) {
  const props = { vaultHost: 'vault.example.org', returnTo: '/', onOwnKey: vi.fn(), fetch: fetchImpl, ...extra };
  await act(async () => { root.render(<SignIn {...props} />); });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  return props;
}
const githubLink = () => [...host.querySelectorAll('a')].find((a) => /Sign in with GitHub/.test(a.textContent ?? ''));

describe('SignIn', () => {
  test('shows both choices when /api/config says githubApp true; the link is a plain top-level link with a safe returnTo', async () => {
    await render((async () => json(200, { githubApp: true, appSlug: 'x', vaultOrigin: 'v' })) as typeof fetch, { returnTo: '/#/a/b/pull/12' });
    const a = githubLink()!;
    expect(a).toBeTruthy();
    expect(a.getAttribute('href')).toBe('/api/auth/login?returnTo=%2F%23%2Fa%2Fb%2Fpull%2F12');
    expect(a.getAttribute('target')).toBeNull();
    expect(host.textContent).toContain('Your own key');
  });

  test('hides "Sign in with GitHub" when /api/config says githubApp false', async () => {
    await render((async () => json(200, { githubApp: false, appSlug: null, vaultOrigin: 'v' })) as typeof fetch);
    expect(githubLink()).toBeUndefined();
    expect(host.textContent).not.toContain('Sign in with GitHub');
    expect(host.textContent).toContain('Your own key');
  });

  test.each([
    ['network error', (async () => { throw new TypeError('x'); }) as typeof fetch],
    ['500', (async () => json(500, {})) as typeof fetch],
    ['not JSON', (async () => new Response('<html>')) as typeof fetch],
  ])('hides "Sign in with GitHub" when /api/config fails (%s)', async (_n, f) => {
    await render(f);
    expect(githubLink()).toBeUndefined();
    expect(host.textContent).toContain('Your own key');
  });

  test('shows the vault host as text, with one plain sentence per choice and no jargon', async () => {
    await render((async () => json(200, { githubApp: true })) as typeof fetch);
    expect(host.textContent).toContain('vault.example.org');
    expect(host.textContent).not.toMatch(/PAT|OAuth|hunk/);
    expect(host.querySelector('a[href*="vault.example.org"]')).toBeNull();
  });

  test('"Your own key" is a button that calls onOwnKey from the click', async () => {
    const props = await render((async () => json(200, { githubApp: false })) as typeof fetch);
    const b = [...host.querySelectorAll('button')].find((x) => /Your own key/.test(x.textContent ?? ''))!;
    await act(async () => { b.click(); });
    expect(props.onOwnKey).toHaveBeenCalledTimes(1);
  });

  describe('F-23: Safari, iPhone and iPad', () => {
    const SAFARI = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
    const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
    const note = () => host.querySelector('[data-role="webkit-note"]');
    afterEach(() => { vi.restoreAllMocks(); });

    test('says at the "Your own key" choice that it does not work there yet, and points to GitHub sign-in when it is offered', async () => {
      vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(SAFARI);
      await render((async () => json(200, { githubApp: true })) as typeof fetch);
      expect(note()!.textContent).toBe('"Your own key" does not work in Safari, or in any browser on iPhone and iPad, yet. Use Chrome, Edge or Firefox on a computer instead, or choose "Sign in with GitHub".');
      // it belongs to the own-key choice, not the GitHub one
      expect(note()!.closest('.choice')!.querySelector('button')!.textContent).toBe('Your own key');
    });

    test('without GitHub sign-in the note only names the browsers to use', async () => {
      vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(SAFARI);
      await render((async () => json(200, { githubApp: false })) as typeof fetch);
      expect(note()!.textContent).toBe('"Your own key" does not work in Safari, or in any browser on iPhone and iPad, yet. Use Chrome, Edge or Firefox on a computer instead.');
    });

    test('no note in other browsers', async () => {
      vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(CHROME);
      await render((async () => json(200, { githubApp: true })) as typeof fetch);
      expect(note()).toBeNull();
    });
  });

  test('a notice is shown as text, not markup', async () => {
    await render((async () => json(200, { githubApp: false })) as typeof fetch, { notice: '<img src=x onerror=alert(1)>' });
    expect(host.querySelector('img')).toBeNull();
    expect(host.textContent).toContain('<img src=x');
  });
});
