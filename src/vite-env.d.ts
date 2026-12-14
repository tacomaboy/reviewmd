/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** The key vault's address. Set at build time from REVIEWMD_VAULT_ORIGIN (see vite.config.ts). */
  readonly REVIEWMD_VAULT_ORIGIN: string;
  readonly REVIEWMD_APP_ORIGIN: string;
}
