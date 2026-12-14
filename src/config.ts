// Build-time addresses (vite.config.ts `define`). Never read from the page or a message.
export const VAULT_ORIGIN: string = import.meta.env.REVIEWMD_VAULT_ORIGIN;
export const APP_ORIGIN: string = import.meta.env.REVIEWMD_APP_ORIGIN;
