import type { INestApplicationContext } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { WorkerModule } from '../src/worker.module';

let ctx: INestApplicationContext | undefined;

/** Runs the real worker (BullMQ processors) in-process against the test Redis. */
export async function startWorker() {
  ctx ??= await NestFactory.createApplicationContext(WorkerModule, { logger: false });
  await ctx.init();
  return ctx;
}

export async function stopWorker() {
  await ctx?.close();
  ctx = undefined;
}

/** Polls until `fn` returns a truthy value (or throws after the timeout). */
export async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, timeoutMs = 15_000, label = 'condition'): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (err) {
      last = err;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting for ${label}${last ? `: ${(last as Error).message}` : ''}`);
}
