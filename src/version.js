/** App name and version from ../version.json, reported by routes/health.js and publicApi.js. */

import info from '../version.json';

export const APP_NAME = info.name;
export const APP_VERSION = info.version;
