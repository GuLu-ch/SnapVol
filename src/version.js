/** SnapVol version, read from package.json so there is one source of truth. */

import { readFileSync } from 'node:fs';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

export const APP_NAME = 'SnapVol';
export const VERSION = pkg.version;
