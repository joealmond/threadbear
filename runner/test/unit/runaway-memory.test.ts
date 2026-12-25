import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { makeHarness } from '../helpers/fakes.ts';
import { nullLogger } from '../../src/log.ts';
import { RunawayMemory, parseTop, realProbe, type MemoryProbe, type Proc } from '../../src/runaway-memory.ts';

const GB = 1024 ** 3;

class FakeProbe implements MemoryProbe {
  procs: Proc[] = [];
  used = new Map<number, number>();
  asked: number[][] = [];
  killed: number[] = [];
  async processes() {
    return this.procs;
  }
  async footprints(pids: number[]) {
    this.asked.push(pids);
    return this.used;
  }
  kill(pid: number) {
    this.killed.push(pid);
  }
}

function setUp() {
  const h = makeHarness();
  const probe = new FakeProbe();
  const { thread } = h.runner.create({ text: 'Run the tests', accountId: 'claude-3' });
  h.adapter.last.init();
  const clis = [{ pid: 100, threadId: thread.id }];
  const check = new RunawayMemory({ host: h.runner, clis: () => clis, clock: h.clock, log: nullLogger, limit: 48 * GB, probe });
  // A thread's CLI, its shell and the test under it, as on 25 Dec 2026.
  probe.procs = [
    { pid: 100, ppid: 1, rss: 0.25 * GB, command: 'claude' },
    { pid: 101, ppid: 100, rss: 0.01 * GB, command: '/bin/zsh -c npm test' },
    { pid: 102, ppid: 101, rss: 8.5 * GB, command: 'node --test notes.test.ts' },
    { pid: 200, ppid: 1, rss: 9 * GB, command: 'a program of the user' },
  ];
  const told = () => h.events(thread.id).filter((e) => e.type === 'user.message' && e.origin === 'runner').map((e) => String(e.text));
  return { probe, check, told };
}

test('a program using more memory than the computer has is stopped by itself, and its thread told', async () => {
  const { probe, check, told } = setUp();
  probe.used = new Map([[102, 187 * GB]]);
  await check.sweep();
  assert.deepEqual(probe.killed, [102]);
  assert.equal(told().length, 1);
  assert.match(told()[0], /187 GB/);
  assert.match(told()[0], /node --test notes\.test\.ts/);
});

test('a program the threads did not start is never measured or stopped', async () => {
  const { probe, check, told } = setUp();
  probe.used = new Map([[200, 187 * GB]]);
  await check.sweep();
  assert.deepEqual(probe.asked, [[102]]);
  assert.deepEqual(probe.killed, []);
  assert.deepEqual(told(), []);
});

test('a big program that fits in the computer is left alone', async () => {
  const { probe, check, told } = setUp();
  probe.used = new Map([[102, 48 * GB]]);
  await check.sweep();
  assert.deepEqual(probe.killed, []);
  assert.deepEqual(told(), []);
});

test("a thread's own CLI is not stopped", async () => {
  const { probe, check } = setUp();
  probe.procs[0].rss = 9 * GB;
  probe.used = new Map([[100, 187 * GB]]);
  await check.sweep();
  assert.deepEqual(probe.killed, []);
});

test('nothing is measured while every program is small', async () => {
  const { probe, check } = setUp();
  probe.procs[2].rss = 0.5 * GB;
  await check.sweep();
  assert.deepEqual(probe.asked, []);
});

test("top's sizes are read in every unit it prints, with its marks for growing and shrinking", () => {
  const text = 'Processes: 1110 total\nPhysMem: 27G used\n\nPID    MEM\n88730  187G+\n25940  2407M\n14875  2752K-\n9      512B\n';
  assert.deepEqual([...parseTop(text)], [[88730, 187 * GB], [25940, 2407 * 1024 ** 2], [14875, 2752 * 1024], [9, 512]]);
});

test('on a real Mac a program is listed with its parent, measured and stopped', { skip: process.platform !== 'darwin' }, async () => {
  const child = spawn(process.execPath, ['-e', 'globalThis.kept = Buffer.alloc(200 * 1024 ** 2, 1); console.log("ready"); setInterval(() => {}, 1000)'], { stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    await once(child.stdout, 'data');
    const probe = realProbe();
    const row = (await probe.processes()).find((p) => p.pid === child.pid);
    assert.equal(row?.ppid, process.pid);
    assert.ok(row!.rss > 100 * 1024 ** 2, `rss ${row!.rss}`);
    const used = (await probe.footprints([child.pid!])).get(child.pid!)!;
    assert.ok(used > 200 * 1024 ** 2 && used < 1024 ** 3, `footprint ${used}`);
    const gone = once(child, 'exit');
    probe.kill(child.pid!);
    assert.equal((await gone)[1], 'SIGKILL');
  } finally {
    child.kill('SIGKILL');
  }
});
