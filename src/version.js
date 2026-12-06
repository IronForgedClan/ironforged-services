/**
 * App identity for /health and /.
 * Source of truth: ../version.json — bump MAJOR / MINOR / PATCH there.
 */
import info from '../version.json';

export const APP_NAME = info.name;
export const APP_VERSION = info.version;
