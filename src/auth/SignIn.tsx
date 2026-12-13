import { useEffect, useState } from 'react';
import { isWebKitBrowser, OWN_KEY_WEBKIT_NOTE } from '../../shared/webkit';
import { readConfig } from './session';

export type SignInProps = {
  /** The vault's host name, shown as text so people can see where their key is asked for. */
  vaultHost: string;
  /** Where to come back to after GitHub: a path on this site, with the open PR in the hash. */
  returnTo: string;
  /** Called from the click, so the key window can open as a popup from a user action. */
  onOwnKey(): void;
  /** A plain sentence about why sign-in is needed again, rendered as text. */
  notice?: string | null;
  fetch?: typeof fetch;
};

const safeReturnTo = (p: string) => (p.startsWith('/') && !p.startsWith('//') && !p.includes('\\') ? p : '/');

export function SignIn({ vaultHost, returnTo, onOwnKey, notice, fetch: f }: SignInProps) {
  // null while checking. Any failure leaves it false, so the GitHub choice is never offered by mistake.
  const [githubApp, setGithubApp] = useState<boolean | null>(null);
  useEffect(() => {
    let live = true;
    void readConfig(f).then((c) => { if (live) setGithubApp(c.githubApp); });
    return () => { live = false; };
  }, [f]);

  // "Your own key" does not work in Safari or on iPhone and iPad yet (R252): say so here, before anyone saves a key.
  const webkit = isWebKitBrowser(navigator.userAgent);
  const loginHref = `/api/auth/login?${new URLSearchParams({ returnTo: safeReturnTo(returnTo) }).toString()}`;

  return (
    <section className="signin" aria-labelledby="signin-title">
      <h1 id="signin-title">Review Markdown in a pull request</h1>
      <p>Choose how Review-MD talks to GitHub for you.</p>
      {notice ? <p className="notice" role="alert">{notice}</p> : null}
      <div className="choices">
        <div className="choice">
          <button type="button" className="primary" onClick={onOwnKey}>Your own key</button>
          <p>
            Your key stays in this browser, and Review-MD only ever asks for it at <strong className="host">{vaultHost}</strong>.
          </p>
          {webkit ? (
            <p className="notice" data-role="webkit-note">
              {OWN_KEY_WEBKIT_NOTE}{githubApp === true ? ', or choose "Sign in with GitHub".' : '.'}
            </p>
          ) : null}
        </div>
        {githubApp === true ? (
          <div className="choice">
            <a className="button primary" href={loginHref}>Sign in with GitHub</a>
            <p>GitHub signs you in, and this site's server keeps the sign-in for you, so the page itself never sees it.</p>
          </div>
        ) : null}
      </div>
    </section>
  );
}
