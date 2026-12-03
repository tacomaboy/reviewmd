// Trusted Types: the page's policy (report-only now, enforced before launch) names `reviewmd-html` as one of the three
// policies it allows. Creating a Worker from a URL string is a script sink, so the address goes through this policy,
// which only hands out same-origin /assets/ files (and, in the dev server, /src/ files).
type Policy = { createScriptURL(input: string): string };
type TrustedTypesApi = { createPolicy(name: string, rules: { createScriptURL(input: string): string }): Policy };

let policy: Policy | null | undefined;

export function workerScriptUrl(path: string): string {
  const api = (globalThis as { trustedTypes?: TrustedTypesApi }).trustedTypes;
  if (api === undefined) return path;
  policy ??= api.createPolicy('reviewmd-html', {
    createScriptURL: (input) => {
      const u = new URL(input, location.href);
      if (u.origin !== location.origin || !/^\/(assets|src)\//.test(u.pathname)) throw new TypeError('Refused script address');
      return input;
    },
  });
  return policy.createScriptURL(path);
}
