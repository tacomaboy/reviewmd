// The one place the local-development origins are defined. Used by write-headers, deploy and the vault's build config.
export const DEFAULT_ORIGINS = {
  APP_ORIGIN: 'http://localhost:5173',
  VAULT_ORIGIN: 'http://localhost:5174',
};

/**
 * An http(s) address reduced to its origin ("https://Example.com/" becomes "https://example.com"), so the build, the
 * headers and the deployed Worker all compare against the same text. Anything else is returned as given.
 */
function bareOrigin(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.origin : value;
  } catch {
    return value;
  }
}

/** Origins from the environment, falling back to the local dev values (an empty variable counts as unset). */
export function resolveOrigins(env = process.env) {
  return {
    APP_ORIGIN: bareOrigin(env.REVIEWMD_APP_ORIGIN || DEFAULT_ORIGINS.APP_ORIGIN),
    VAULT_ORIGIN: bareOrigin(env.REVIEWMD_VAULT_ORIGIN || DEFAULT_ORIGINS.VAULT_ORIGIN),
  };
}
