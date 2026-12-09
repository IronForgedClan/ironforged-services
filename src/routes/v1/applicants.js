/** GET /v1/applicants: recruitment applicants parsed from the sheet (60 s isolate cache). */

import { loadApplicants } from '../../lib/applicantsSheet.js';
import { pagedList } from '../../lib/v1.js';
import { registerV1Route } from './index.js';

registerV1Route({
  path: /^\/v1\/applicants$/,
  scope: 'applicants:read',
  // loadApplicants throws on a missing or unreadable sheet; the gate turns that into a 502 envelope.
  handler: async ({ env, url }) =>
    pagedList((await loadApplicants(env)).applicants, url, 'applicants'),
});
