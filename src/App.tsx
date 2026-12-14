import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { PrRef } from '../shared/gateway/types';
import { SignIn } from './auth/SignIn';
import { readConfig, signinNotice, stripSigninParam } from './auth/session';
import { VAULT_ORIGIN } from './config';
import { AUTHORIZATIONS_URL, RENEW_INTERRUPTED_MESSAGE, TAKEN_OVER_MESSAGE } from './gateway/worker-gateway';
import { isWebKitBrowser, OWN_KEY_WEBKIT_NOTE } from '../shared/webkit';
import { openKeysWindow } from './gateway/vault-client';
import { useGateway, type Notice } from './gateway/use-gateway';
import { PrPage } from './pr/PrPage';
import { hashForPr, parsePrInput, routeFromHash, type Route } from './routes';
import { RecentPrs } from './storage/recent-prs';
import { applyTheme, loadTheme, saveTheme, type Theme } from './theme/theme';

const vaultHost = (() => {
  try { return new URL(VAULT_ORIGIN).host; } catch { return VAULT_ORIGIN; }
})();

const hhmm = (ms: number) => {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

/** Shown when GitHub did not confirm that "Sign out everywhere" removed Review-MD's access (F-7). Ends with the address. */
const NOT_REVOKED_MESSAGE =
  `You're signed out on this device, but GitHub didn't confirm that Review-MD's access to your account was removed everywhere. To be sure, remove it at ${AUTHORIZATIONS_URL}`;

/** A sentence that ends with GitHub's authorizations address, with that address shown as a real link. */
function EndsWithAuthorizationsLink({ text }: { text: string }) {
  return <>{text.slice(0, text.indexOf(AUTHORIZATIONS_URL))}<a href={AUTHORIZATIONS_URL} target="_blank" rel="noopener noreferrer">{AUTHORIZATIONS_URL}</a></>;
}

function NoticeText({ notice }: { notice: Notice }) {
  switch (notice) {
    case 'taken-over': return <EndsWithAuthorizationsLink text={TAKEN_OVER_MESSAGE} />;
    case 'renew-interrupted': return <EndsWithAuthorizationsLink text={RENEW_INTERRUPTED_MESSAGE} />;
    case 'not-revoked': return <EndsWithAuthorizationsLink text={NOT_REVOKED_MESSAGE} />;
    case 'expired': return <>Your GitHub sign-in ended. Please sign in again.</>;
    case 'account-changed': return <>Another Review-MD tab signed in with a different GitHub account, so this tab stopped before doing anything under the wrong name. Reload this page to continue as that account.</>;
    case 'signed-out-elsewhere': return <>You signed out of Review-MD in another tab.</>;
    case 'vault-keys-remain': return <>You're signed out and your keys are locked. To also erase the keys saved on this device, answer Yes in the Keys window.</>;
    case 'vault-erased': return <>Your keys were erased from this device, so you're signed out.</>;
    case 'server-unreachable': return <>You're signed out here, but Review-MD couldn't reach the server to end the sign-in. Try signing out again later.</>;
  }
}

export function App() {
  const gw = useGateway();
  const [route, setRoute] = useState<Route>(() => routeFromHash(location.hash));
  const [theme, setTheme] = useState<Theme>(() => loadTheme());
  const [signinCode] = useState(() => signinNotice(stripSigninParam()));
  const [prText, setPrText] = useState('');
  const [prError, setPrError] = useState<string | null>(null);

  useEffect(() => {
    const on = () => setRoute(routeFromHash(location.hash));
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);

  const openPr = route.kind === 'pr' ? route.pr : null;
  const { phase, userKey } = gw;
  // A PR is remembered once it has loaded, not merely because its address was visited.
  const remember = useCallback((pr: PrRef) => { if (userKey) RecentPrs.add(userKey, pr); }, [userKey]);
  // The GitHub App's name, for the install page. Only the GitHub sign-in needs it.
  const [appSlug, setAppSlug] = useState<string | null>(null);
  const signedInWithGithub = phase === 'ready' && gw.mode === 'worker';
  useEffect(() => {
    if (!signedInWithGithub) return;
    let live = true;
    void readConfig().then((c) => { if (live) setAppSlug(c.appSlug); });
    return () => { live = false; };
  }, [signedInWithGithub]);

  const pickTheme = (t: Theme) => { setTheme(t); saveTheme(t); applyTheme(t); };
  const keysFor = () => (openPr ? { owner: openPr.owner, pr: openPr } : {});
  const returnTo = route.kind === 'pr' ? `/${hashForPr(route.pr, route.file)}` : '/';

  function submitPr(e: FormEvent) {
    e.preventDefault();
    const pr = parsePrInput(prText);
    if (!pr) { setPrError('That doesn\u2019t look like a pull request link. Try https://github.com/owner/repo/pull/12 or owner/repo#12.'); return; }
    setPrError(null);
    setPrText('');
    location.hash = hashForPr(pr);
  }

  const vaultSignedIn = !!gw.vault && gw.vault.configured && !gw.vault.locked && gw.vault.owners.length > 0;
  const notice = gw.notice ? <p className="notice" role="alert"><NoticeText notice={gw.notice} /></p> : null;

  let body;
  if (phase === 'checking') body = <p className="muted" role="status">Checking your sign-in…</p>;
  else if (phase === 'check-failed') {
    body = (
      <div className="panel">
        <p role="alert">Couldn't check your sign-in. Your saved data is untouched.</p>
        <button type="button" onClick={gw.retry}>Try again</button>
      </div>
    );
  } else if (phase === 'vault-unavailable') {
    body = (
      <div className="panel">
        <p role="alert">The key vault isn't responding. Try again, and if it still doesn't answer, reload this page.</p>
        <button type="button" onClick={gw.retry}>Try again</button>
      </div>
    );
  } else if (phase === 'signed-out') {
    body = (
      <>
        {notice}
        <SignIn
          vaultHost={vaultHost}
          returnTo={returnTo}
          notice={signinCode}
          onOwnKey={() => { openKeysWindow(VAULT_ORIGIN, keysFor()); gw.chooseVault(); }}
        />
      </>
    );
  } else {
    body = (
      <>
        {notice}
        {gw.mode === 'vault' && !vaultSignedIn ? (
          <div className="panel">
            <p>{gw.vault?.locked ? 'Your keys are locked.' : 'Add a key to start reviewing.'}</p>
            {isWebKitBrowser(navigator.userAgent) ? <p className="notice" data-role="webkit-note">{OWN_KEY_WEBKIT_NOTE}.</p> : null}
            <button type="button" className="primary" onClick={() => openKeysWindow(VAULT_ORIGIN, keysFor())}>
              {gw.vault?.locked ? 'Unlock your keys' : 'Add a key'}
            </button>
          </div>
        ) : null}
        {route.kind === 'pr' && gw.gateway && gw.mode && (gw.mode === 'worker' || vaultSignedIn) ? (
          <PrPage
            gateway={gw.gateway}
            userKey={userKey}
            mode={gw.mode}
            pr={route.pr}
            file={route.file}
            vault={gw.vault}
            appSlug={appSlug}
            onOpenKeys={(o) => openKeysWindow(VAULT_ORIGIN, o)}
            onLoaded={remember}
          />
        ) : route.kind === 'pr' ? null : (
          <Home
            recent={userKey ? RecentPrs.list(userKey) : []}
            text={prText}
            error={prError}
            onText={setPrText}
            onSubmit={submitPr}
          />
        )}
      </>
    );
  }

  const signedIn = phase === 'ready' && (gw.mode === 'worker' || vaultSignedIn);
  return (
    <div className="app">
      <header className="app-header">
        <a className="brand" href="#/">Review-MD</a>
        <div className="spacer" />
        {signedIn ? (
          <span className="who" data-role="who">
            {gw.mode === 'worker' ? <>Signed in as {gw.login}</> : <>Signed in with your own key{gw.vault && gw.vault.owners.length ? ` (${gw.vault.owners.map((o) => o.login).join(', ')})` : ''}</>}
          </span>
        ) : null}
        <label className="theme">
          <span>Theme</span>
          <select value={theme} onChange={(e) => pickTheme(e.target.value as Theme)}>
            <option value="system">Match my device</option>
            <option value="light">Light</option>
            <option value="dark">Dark</option>
          </select>
        </label>
        {phase === 'ready' && gw.mode === 'vault' ? (
          <button type="button" onClick={() => openKeysWindow(VAULT_ORIGIN, keysFor())}>Keys</button>
        ) : null}
        {phase === 'ready' ? (
          <button
            type="button"
            onClick={() => {
              // Opened here, in the click, so the Keys window is a popup from a user action. Signing out locks the keys;
              // the app cannot erase them, so the Keys window asks about that, and erases nothing without a yes.
              if (gw.mode === 'vault') openKeysWindow(VAULT_ORIGIN, { signOut: true });
              void gw.signOut();
            }}
          >Sign out</button>
        ) : null}
        {phase === 'ready' && gw.mode === 'worker' ? (
          <button type="button" title="Removes Review-MD's access on GitHub for every device you used" onClick={() => void gw.signOutEverywhere()}>Sign out everywhere</button>
        ) : null}
      </header>
      {gw.slowDownUntil !== null ? (
        <p className="banner" role="status">GitHub asked Review-MD to slow down; retrying at {hhmm(gw.slowDownUntil)}</p>
      ) : null}
      <main>{body}</main>
      {phase === 'ready' && gw.mode === 'worker' ? (
        <footer className="app-footer">
          "Sign out everywhere" also removes Review-MD's access to your GitHub account on every device. You can sign in again any time.
        </footer>
      ) : null}
    </div>
  );
}

function Home(p: { recent: PrRef[]; text: string; error: string | null; onText(s: string): void; onSubmit(e: FormEvent): void }) {
  return (
    <section className="home">
      <h1>Open a pull request</h1>
      <form onSubmit={p.onSubmit}>
        <label htmlFor="pr-input">Paste a pull request link</label>
        <div className="row">
          <input id="pr-input" type="text" value={p.text} onChange={(e) => p.onText(e.target.value)} placeholder="https://github.com/owner/repo/pull/12" autoComplete="off" spellCheck={false} />
          <button type="submit" className="primary">Open</button>
        </div>
        {p.error ? <p className="notice" role="alert">{p.error}</p> : null}
      </form>
      {p.recent.length ? (
        <>
          <h2>Recent</h2>
          <ul className="recent">
            {p.recent.map((r) => (
              <li key={`${r.owner}/${r.repo}#${r.number}`}><a href={hashForPr(r)}>{r.owner}/{r.repo}#{r.number}</a></li>
            ))}
          </ul>
        </>
      ) : null}
    </section>
  );
}

