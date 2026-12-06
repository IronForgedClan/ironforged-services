import { describe, expect, it } from 'vitest';
import {
  isSafeObjectKey,
  listBoundBuckets,
  resolveBucket,
  resolveSubmissionsBucket,
} from './adminR2.js';

describe('adminR2 catalog', () => {
  it('lists submissions + event-submissions with availability', () => {
    const env = {
      SUBMISSIONS_BUCKET: { name: 'submissions' },
      R2_PUBLIC_URL: 'https://imgs.example.com/',
      R2_EVENT_PUBLIC_URL: 'https://imgs-events.example.com/',
    };
    const buckets = listBoundBuckets(env);
    expect(buckets.map((b) => b.id)).toEqual(['submissions', 'event-submissions']);
    expect(buckets[0].available).toBe(true);
    expect(buckets[0].publicBase).toBe('https://imgs.example.com');
    expect(buckets[1].available).toBe(false);
  });

  it('resolves bucket by id and defaults to submissions', () => {
    const env = {
      SUBMISSIONS_BUCKET: { name: 'submissions' },
      EVENT_SUBMISSIONS_BUCKET: { name: 'events' },
      R2_PUBLIC_URL: 'https://imgs.example.com',
      R2_EVENT_PUBLIC_URL: 'https://imgs-events.example.com',
    };
    expect(resolveBucket(env, 'event-submissions')?.id).toBe('event-submissions');
    expect(resolveBucket(env, null)?.id).toBe('submissions');
    expect(resolveSubmissionsBucket(env)?.bucket).toBe(env.SUBMISSIONS_BUCKET);
  });

  it('rejects unsafe object keys', () => {
    expect(isSafeObjectKey('seasonal-drops/ok.png')).toBe(true);
    expect(isSafeObjectKey('../escape')).toBe(false);
    expect(isSafeObjectKey('/absolute')).toBe(false);
    expect(isSafeObjectKey('')).toBe(false);
  });
});
