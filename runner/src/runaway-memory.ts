import os from 'node:os';
import { execFile } from 'node:child_process';
import type { Clock, TimerHandle } from './clock.ts';
import type { Logger } from './log.ts';

// Programs that run away with a Mac's memory (docs/protocol/updates.md,
// "Runaway memory").

const SWEEP_MS = 15_000;
// top takes a second of CPU, so only a program with this much in RAM is
// measured with it. RAM alone says too little: macOS had squeezed all but
// 9 GB of a 135 GB test (25 Dec 2026).
const WORTH_MEASURING = 1024 ** 3;

export type Proc = { pid: number; ppid: number; rss: number; command: string };

export interface MemoryProbe {
  processes(): Promise<Proc[]>;
  // What each has asked for in bytes, squeezed and swapped memory included.
  footprints(pids: number[]): Promise<Map<number, number>>;
  kill(pid: number): void;
}

type Host = {
  send(threadId: string, text: string, images: never[], opts: { origin: 'runner'; wakeReason: string }): unknown;
};

type Deps = {
  host: Host;
  clis(): { pid: number; threadId?: string; exited?: boolean }[];
  clock: Clock;
  log: Logger;
  limit?: number;
  probe?: MemoryProbe;
};

export class RunawayMemory {
  private deps: Deps;
  private probe: MemoryProbe;
  private limit: number;
  private timer?: TimerHandle;

  constructor(deps: Deps) {
    this.deps = deps;
    this.probe = deps.probe ?? realProbe();
    this.limit = deps.limit ?? os.totalmem();
  }

  // Linux ends such a program itself, and Windows refuses it the memory.
  start(): void {
    if (process.platform === 'darwin') this.arm();
  }

  stop(): void {
    this.timer?.cancel();
    this.timer = undefined;
  }

  private arm(): void {
    this.timer = this.deps.clock.setTimeout(() => {
      void this.sweep().finally(() => this.timer && this.arm());
    }, SWEEP_MS);
  }

  async sweep(): Promise<void> {
    try {
      await this.look();
    } catch (e) {
      this.deps.log.warn('runaway memory check failed', { error: (e as Error).message });
    }
  }

  private async look(): Promise<void> {
    const { host, clis, log } = this.deps;
    const roots = clis().filter((c) => c.threadId && !c.exited);
    if (!roots.length) return;
    const kids = new Map<number, Proc[]>();
    for (const p of await this.probe.processes()) kids.set(p.ppid, [...(kids.get(p.ppid) ?? []), p]);
    const big = new Map<number, { proc: Proc; threadId: string }>();
    for (const { pid, threadId } of roots) {
      const stack = [...(kids.get(pid) ?? [])];
      while (stack.length) {
        const proc = stack.pop()!;
        if (proc.rss >= WORTH_MEASURING) big.set(proc.pid, { proc, threadId: threadId! });
        stack.push(...(kids.get(proc.pid) ?? []));
      }
    }
    if (!big.size) return;
    const used = await this.probe.footprints([...big.keys()]);
    for (const [pid, { proc, threadId }] of big) {
      const bytes = used.get(pid) ?? 0;
      if (bytes <= this.limit) continue;
      this.probe.kill(pid);
      log.warn('stopped a program that ran away with memory', { threadId, pid, gb: gb(bytes) });
      host.send(threadId, message(proc, bytes, this.limit), [], { origin: 'runner', wakeReason: 'A program used too much memory' });
    }
  }
}

const gb = (bytes: number): number => Math.round(bytes / 1024 ** 3);

function message(proc: Proc, bytes: number, limit: number): string {
  return [
    `Threadbear stopped a program this thread or one of its sub-agents started: it was using ${gb(bytes)} GB of memory and this computer has ${gb(limit)} GB. Nothing else was stopped.`,
    '',
    `- process ${proc.pid}: ${proc.command.slice(0, 300)}`,
    '',
    "Find what made it grow before running it again. In a Node test the usual cause is a failed assert.equal or assert.deepEqual on a page element or another very large value: Node's description of the difference needs memory by the square of its length. Compare something small instead, such as assert.ok(!element) or the element's text.",
  ].join('\n');
}

export function parseTop(text: string): Map<number, number> {
  const units = { B: 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 };
  const out = new Map<number, number>();
  for (const m of text.matchAll(/^\s*(\d+)\s+(\d+)([BKMGT])[+-]?\s*$/gm)) out.set(Number(m[1]), Number(m[2]) * units[m[3] as keyof typeof units]);
  return out;
}

export function realProbe(): MemoryProbe {
  return {
    async processes() {
      const text = await run('/bin/ps', ['-axo', 'pid=,ppid=,rss=,command=']);
      return [...text.matchAll(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/gm)].map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), rss: Number(m[3]) * 1024, command: m[4] }));
    },
    async footprints(pids) {
      return parseTop(await run('/usr/bin/top', ['-l', '1', ...pids.flatMap((p) => ['-pid', String(p)]), '-stats', 'pid,mem']));
    },
    kill(pid) {
      process.kill(pid, 'SIGKILL');
    },
  };
}

function run(cmd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { maxBuffer: 32 * 1024 * 1024, timeout: 30_000 }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });
}
