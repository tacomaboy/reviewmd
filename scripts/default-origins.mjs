// The one place the local-development origins are defined. Used by write-headers, deploy and the vault's build config.
export const DEFAULT_ORIGINS = {
  APP_ORIGIN: 'http://localhost:5173',
  VAULT_ORIGIN: 'http://localhost:5174',
};

/** Origins from the environment, falling back to the local dev values (an empty variable counts as unset). */
export function resolveOrigins(env = process.env) {
  return {
    APP_ORIGIN: env.REVIEWMD_APP_ORIGIN || DEFAULT_ORIGINS.APP_ORIGIN,
    VAULT_ORIGIN: env.REVIEWMD_VAULT_ORIGIN || DEFAULT_ORIGINS.VAULT_ORIGIN,
  };
}
