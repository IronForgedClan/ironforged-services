/**
 * App name and version from ../version.json, reported by routes/health.js, publicApi.js,
 * internal.js.
 */

import info from '../version.json';

export const APP_NAME = info.name;
export const APP_VERSION = info.version;
