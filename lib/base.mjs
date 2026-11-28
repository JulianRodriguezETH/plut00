// Where the site lives on its host: '' at the root of a domain, '/plut00' in a folder. See next.config.mjs.
export const BASE = (process.env.NEXT_PUBLIC_BASE_PATH || '').replace(/\/$/, '');

/** The address of a file from /public. */
export const asset = (path) => `${BASE}${path}`;
