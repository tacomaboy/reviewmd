/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** The app's origin, baked in at build time. Defaults to the local dev origin when the build has no REVIEWMD_APP_ORIGIN. */
  readonly REVIEWMD_APP_ORIGIN: string;
}
