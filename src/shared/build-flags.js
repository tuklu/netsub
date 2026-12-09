// Set by the build: `bun run build` (release) defines __DEV_BUILD__ as false, `bun run build:dev`
// as true. Unset (tests, plain imports) counts as release.
/* global __DEV_BUILD__ */
export const IS_DEV_BUILD = typeof __DEV_BUILD__ !== 'undefined' && __DEV_BUILD__ === true;
