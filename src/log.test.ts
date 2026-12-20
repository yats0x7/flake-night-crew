import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createNightLog, localTimestamp, startHeartbeat } from './log.ts';

it('appends matching one-line text and JSON events and prints the text', () => {
  const dir = mkdtempSync(join(tmpdir(), 'night-log-'));
  try {
    const now = new Date('2026-12-22T18:10:03.123Z');
    vi.spyOn(now, 'getTimezoneOffset').mockReturnValue(-330);
    const print = vi.fn();
    const log = createNightLog(dir, () => now, print);
    log('scout', 'batch 1');
    log('night', 'line one\r\nline two');
    const first = '2026-12-22T23:40:03+05:30 scout       batch 1';
    const second = '2026-12-22T23:40:03+05:30 night       line one\\r\\nline two';
    expect(readFileSync(join(dir, 'night.log'), 'utf8')).toBe(`${first}\n${second}\n`);
    expect(print.mock.calls).toEqual([[first], [second]]);
    expect(readFileSync(join(dir, 'events.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line))).toEqual([
      { time: '2026-12-22T23:40:03+05:30', agent: 'scout', message: 'batch 1' },
      { time: '2026-12-22T23:40:03+05:30', agent: 'night', message: 'line one\\r\\nline two' },
    ]);
    vi.spyOn(now, 'getTimezoneOffset').mockReturnValue(240);
    expect(localTimestamp(now)).toBe('2026-12-22T14:10:03-04:00');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('emits a heartbeat every five minutes until stopped', () => {
  vi.useFakeTimers();
  try {
    const log = vi.fn();
    const stop = startHeartbeat(log);
    vi.advanceTimersByTime(299_999);
    expect(log).not.toHaveBeenCalled();
    vi.advanceTimersByTime(300_001);
    expect(log.mock.calls).toEqual([['night', 'heartbeat'], ['night', 'heartbeat']]);
    stop();
    vi.advanceTimersByTime(300_000);
    expect(log).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});
