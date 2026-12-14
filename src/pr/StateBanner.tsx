import type { StateReason } from './states';

// Plain-language copy for each stable reason code. `app_not_installed` has its own banner.
const COPY: Record<Exclude<StateReason, 'app_not_installed'>, string> = {
  merged: "This pull request is merged. You can still comment, but changes can't be committed.",
  closed: "This pull request is closed. You can still comment, but changes can't be committed.",
  archived: "This repository is archived, so it's read-only.",
  head_deleted: "This pull request's branch was deleted, so changes can't be committed.",
  locked: 'The conversation is locked, so only people with write access can comment.',
  fine_grained_not_member: "Your key can read this repository, but it may not be allowed to change it or comment on it. You can still try to comment, and Review-MD will tell you if GitHub says no.",
  no_edit_access: "You can read and comment, but you don't have permission to change files here.",
  access_unknown: "Review-MD couldn't check what you're allowed to do here, so changing files is off for now.",
};

/** Read-only states, shown with their reason (§7.16). Nothing is rendered when there is nothing to say. */
export function StateBanner({ reasons }: { reasons: StateReason[] }) {
  const lines = reasons.filter((r): r is Exclude<StateReason, 'app_not_installed'> => r !== 'app_not_installed');
  if (lines.length === 0) return null;
  return (
    <div className="notice" role="status" data-role="state-banner">
      {lines.map((r) => <p key={r}>{COPY[r]}</p>)}
    </div>
  );
}
