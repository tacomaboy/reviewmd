/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** The app's origin, baked in at build time. Empty means the gateway frame refuses to start. */
  readonly REVIEWMD_APP_ORIGIN: string;
}
