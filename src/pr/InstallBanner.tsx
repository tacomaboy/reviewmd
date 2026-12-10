const SLUG = /^[A-Za-z0-9][A-Za-z0-9-]{0,99}$/;

/** GitHub's install page for the app, or null when the app's name is missing or does not look like a GitHub app name. */
export function installUrl(appSlug: string | null): string | null {
  return appSlug !== null && SLUG.test(appSlug) ? `https://github.com/apps/${appSlug}/installations/new` : null;
}

/** Install and Request go to the same page: GitHub shows owners an install button and everyone else a request button. */
export function InstallLinks({ appSlug }: { appSlug: string | null }) {
  const href = installUrl(appSlug);
  if (!href) return null;
  return (
    <p className="row">
      <a className="button primary" href={href} target="_blank" rel="noopener noreferrer">Install Review-MD</a>
      <a className="button" href={href} target="_blank" rel="noopener noreferrer">Request install</a>
    </p>
  );
}

/** A public PR opens read-only when the app is not installed on its owner. */
export function InstallBanner({ owner, appSlug }: { owner: string; appSlug: string | null }) {
  return (
    <div className="notice" role="status" data-role="install-banner">
      <p><strong>Review-MD isn't installed on {owner} yet.</strong></p>
      <p>You can read this pull request here, but you can't comment on it or change it until Review-MD is installed.</p>
      <InstallLinks appSlug={appSlug} />
    </div>
  );
}
