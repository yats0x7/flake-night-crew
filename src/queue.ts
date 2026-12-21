import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { readJson, writeJson } from './files.ts';

export type Outcome = { verdict: 'proved' | 'needs_human' | 'stopped'; reason?: string; url?: string };
export type QueuedFlake = { commit: string; testId: string; attempts: number;
  status: 'open' | 'working' | Outcome['verdict']; batch?: number; runId?: string; outcome?: Outcome };
export type ActiveFlake = QueuedFlake & { status: 'working'; batch: number; runId: string };
export const readQueue = (dir: string) => readJson<QueuedFlake[]>(join(dir, 'queue.json')) ?? [];
export const saveQueue = (dir: string, queue: QueuedFlake[]) => writeJson(join(dir, 'queue.json'), queue);
export const activeFlake = (queue: QueuedFlake[]) => queue.find((entry): entry is ActiveFlake => entry.status === 'working');

export function claimFlake(dir: string, queue: QueuedFlake[], batch: number): ActiveFlake | undefined {
  const running = activeFlake(queue);
  if (running) return running;
  if (queue.some((entry) => entry.batch === batch)) return;
  const index = queue.findIndex(({ status }) => status === 'open');
  if (index < 0) return;
  const flake: ActiveFlake = { ...queue[index], status: 'working', batch, attempts: queue[index].attempts + 1, runId: randomUUID() };
  queue[index] = flake;
  saveQueue(dir, queue);
  return flake;
}

export function finishFlake(dir: string, flake: ActiveFlake, outcome: Outcome) {
  const queue = readQueue(dir);
  const entry = activeFlake(queue);
  if (entry?.runId !== flake.runId) throw new Error('Queue no longer owns the active work-flake');
  Object.assign(entry, { status: outcome.verdict, outcome });
  saveQueue(dir, queue);
}
