import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

export function localTimestamp(date: Date): string {
  const minutes = -date.getTimezoneOffset();
  const local = new Date(date.getTime() + minutes * 60_000).toISOString().slice(0, 19);
  const abs = Math.abs(minutes);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${local}${minutes < 0 ? '-' : '+'}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

export function createNightLog(dir: string, now = () => new Date(), print = console.log) {
  mkdirSync(dir, { recursive: true });
  return (agent: string, message: string) => {
    const singleLine = (value: string) => value.replace(/\b(?:gh[pousr]_\w+|github_pat_\w+|sk-[\w-]+)\b/g, '[redacted]').replaceAll('\r', '\\r').replaceAll('\n', '\\n');
    const event = { time: localTimestamp(now()), agent: singleLine(agent), message: singleLine(message) };
    const line = `${event.time} ${event.agent.padEnd(11)} ${event.message}`;
    appendFileSync(join(dir, 'night.log'), `${line}\n`);
    appendFileSync(join(dir, 'events.jsonl'), `${JSON.stringify(event)}\n`);
    print(line);
  };
}

export type NightLog = ReturnType<typeof createNightLog>;

export function startHeartbeat(log: NightLog): () => void {
  const timer = setInterval(() => log('night', 'heartbeat'), 5 * 60_000);
  return () => clearInterval(timer);
}
