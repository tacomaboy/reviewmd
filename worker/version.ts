import { version } from '../package.json';

/** The User-Agent for every outbound GitHub call from the Worker. Built from package.json, never hardcoded. */
export const USER_AGENT = `Review-MD/${version}`;
