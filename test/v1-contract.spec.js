/**
 * Worker test: the entry point registers every /v1 route (its side-effect imports), and the set
 * matches the committed OpenAPI document. Response shapes are checked in src/routes/v1/contract.test.js.
 */
import { describe, expect, it } from 'vitest';
import '../src/index.js';
import spec from '../src/generated/openapi.json';
import { V1_ROUTES } from '../src/routes/v1/index.js';

describe('/v1 registry through src/index.js', () => {
  it('registers one route per spec operation, with its scope', () => {
    const fromSpec = Object.entries(spec.paths).map(([path, p]) => [
      path.replace('{rsn}', 'x').replace('{slot}', '1').replace('{id}', 't1'),
      p.get.security[0].bearerAuth[0],
    ]);
    expect(V1_ROUTES).toHaveLength(fromSpec.length);
    for (const [path, scope] of fromSpec) {
      const hits = V1_ROUTES.filter((r) => r.path.test(path));
      expect(hits, path).toHaveLength(1);
      expect(hits[0].scope).toBe(scope);
    }
  });
});
