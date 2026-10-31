import { test, expect } from '@playwright/test';
import { PlaybackAccounting, type MediaSample } from '../demos/frontend/src/services/telemetryMedia';

const point = (at: number, position: number, extra: Partial<MediaSample> = {}): MediaSample => ({
  at: at * 1000, position, duration: 100, rate: 1, running: true, seeking: false, ...extra,
});

test('playback accounting distinguishes time, speed, pauses and distinct coverage', () => {
  const p = new PlaybackAccounting();
  p.sample(point(0, 0));
  p.sample(point(10, 10));
  p.sample(point(10, 10, { running: false }));
  p.sample(point(110, 10, { running: true, rate: 2 }));
  p.sample(point(120, 30, { rate: 2 }));
  expect(p.activeSeconds).toBe(20);
  expect(p.coverage).toBeCloseTo(0.3);
  p.sample(point(120, 0, { seeking: true }));
  p.resetSample();
  p.sample(point(121, 0));
  p.sample(point(131, 10));
  expect(p.activeSeconds).toBe(30);
  expect(p.coverage).toBeCloseTo(0.3);
});

test('bookmarks, seek-to-end, malformed jumps and unknown duration do not imply completion', () => {
  const p = new PlaybackAccounting();
  p.sample(point(0, 90));
  p.sample(point(1, 91));
  p.sample(point(1.1, 99, { seeking: true }));
  p.resetSample();
  p.sample(point(2, 99));
  p.sample(point(3, 100, { running: false }));
  expect(p.activeSeconds).toBe(2);
  expect(p.coverage).toBeCloseTo(0.02);
  const bad = new PlaybackAccounting();
  bad.sample(point(0, 0, { duration: Infinity }));
  bad.sample(point(1, 100, { duration: Infinity }));
  expect(bad.activeSeconds).toBe(0);
  expect(bad.coverage).toBe(0);
});

test('source recovery retains coverage but not recovery wait or reset position', () => {
  const p = new PlaybackAccounting();
  p.sample(point(0, 0));
  p.sample(point(50, 50));
  p.resetSample();
  p.sample(point(100, 50));
  p.sample(point(140, 90));
  expect(p.activeSeconds).toBe(90);
  expect(p.coverage).toBe(0.9);
});

test('stalled, muted and suspended intervals do not invent progress', () => {
  const p = new PlaybackAccounting();
  p.sample(point(0, 0));
  p.sample(point(10, 0));
  p.sample(point(10, 0, { running: false }));
  p.sample(point(30, 20, { running: false }));
  expect(p.activeSeconds).toBe(0);
  p.sample(point(30, 20));
  p.sample(point(90, 80));
  expect(p.activeSeconds).toBe(60);
  expect(p.coverage).toBe(0.6);
});
