import { createHash, randomUUID } from "node:crypto";
import { copyFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { type Job, Queue, QueueEvents, Worker } from "bullmq";
import type { Redis } from "ioredis";
import { readItemFile } from "./item-file.js";
import { toReportCsv } from "./report.js";
import { applyRules, summarise, type LoadSummary } from "./rules.js";

/** The BullMQ queue that loads the client's item file (design section 6). */
export const ITEM_FILE_QUEUE = "item-file";

/** Where uploaded item files are kept, and where row reports are written. Set by the worker, never by a job. */
export interface LoaderFolders {
  uploadDir: string;
  reportDir: string;
}

export interface ItemFileJobData {
  /** Name of a file in the upload folder: its SHA-256 plus ".xlsx". Nothing else is accepted. */
  fileName: string;
}

export interface ItemFileJobResult {
  fileSha256: string;
  reportPath: string;
  summary: LoadSummary;
}

const UPLOAD_NAME = /^([a-f0-9]{64})\.xlsx$/;

export class ItemFileJobError extends Error {}

/**
 * Reads an uploaded file, applies the load rules and writes the row report.
 * It changes nothing else, so running it twice on the same file gives the same
 * report at the same path (BRD R40). Saving items and opening stock is added
 * once the item and ledger tables exist.
 */
export async function runItemFileLoad(data: ItemFileJobData, folders: LoaderFolders): Promise<ItemFileJobResult> {
  // A job only names a file; the worker decides the folder, so a job can't point it anywhere else.
  const match = UPLOAD_NAME.exec(data.fileName);
  if (!match) throw new ItemFileJobError(`Not an uploaded item file name: "${data.fileName}"`);
  const file = await readFile(path.join(folders.uploadDir, data.fileName));
  const fileSha256 = createHash("sha256").update(file).digest("hex");
  if (fileSha256 !== match[1]) throw new ItemFileJobError("The uploaded file has changed since it was uploaded");

  const rows = await readItemFile(file);
  const results = applyRules(rows);
  const summary = summarise(results);
  const expectedRowNos = rows.map((r) => r.rowNo).sort((a, b) => a - b);
  const reportedRowNos = results.map((r) => r.rowNo);
  if (
    reportedRowNos.length !== expectedRowNos.length ||
    reportedRowNos.some((rowNo, i) => rowNo !== expectedRowNos[i]) ||
    summary.loaded + summary.corrected + summary.skipped !== rows.length
  ) {
    throw new ItemFileJobError(`Row report does not account for every row exactly once: ${JSON.stringify(summary)}`);
  }

  await mkdir(folders.reportDir, { recursive: true });
  const reportPath = path.join(folders.reportDir, `item-file-${fileSha256.slice(0, 12)}.csv`);
  // Write to a temporary file and rename it, so a reader never sees half a report.
  const temporary = `${reportPath}.${randomUUID()}.tmp`;
  await writeFile(temporary, toReportCsv(results, summary));
  await rename(temporary, reportPath);
  return { fileSha256, reportPath, summary };
}

/** Copies a file into the upload folder under its SHA-256 name and returns that name. */
export async function storeUpload(sourcePath: string, uploadDir: string): Promise<string> {
  const file = await readFile(sourcePath);
  const fileName = `${createHash("sha256").update(file).digest("hex")}.xlsx`;
  await mkdir(uploadDir, { recursive: true });
  await copyFile(sourcePath, path.join(uploadDir, fileName));
  return fileName;
}

function logErrors(source: string) {
  let lastLogged = 0;
  return (err: Error) => {
    const now = Date.now();
    if (now - lastLogged > 30_000) {
      lastLogged = now;
      console.error(`[${source}] ${err.message}`);
    }
  };
}

export function createItemFileQueue(connection: Redis): Queue<ItemFileJobData, ItemFileJobResult> {
  const queue = new Queue<ItemFileJobData, ItemFileJobResult>(ITEM_FILE_QUEUE, { connection });
  // Without a listener, a dropped Redis connection would crash the process.
  queue.on("error", logErrors("item-file queue"));
  return queue;
}

export function createItemFileWorker(
  connection: Redis,
  folders: LoaderFolders,
): Worker<ItemFileJobData, ItemFileJobResult> {
  // One load at a time, so two runs never write the same items at once.
  const worker = new Worker<ItemFileJobData, ItemFileJobResult>(
    ITEM_FILE_QUEUE,
    (job: Job<ItemFileJobData, ItemFileJobResult>) => runItemFileLoad(job.data, folders),
    { connection, concurrency: 1 },
  );
  worker.on("error", logErrors("item-file worker"));
  return worker;
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ItemFileJobError(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Each BullMQ queue, worker and listener needs its own connection (see lib/redis.ts). */
export type ConnectionFactory = () => Redis;

/**
 * Adds a load to the queue and waits for the worker to finish it. Gives up after
 * `timeoutMs` in total, including waiting for Redis, and then removes the job if
 * it has not started, so nothing runs later with nobody waiting for it.
 */
export async function loadItemFileAndWait(
  connect: ConnectionFactory,
  data: ItemFileJobData,
  timeoutMs = 10 * 60_000,
): Promise<ItemFileJobResult> {
  const queueConnection = connect();
  const eventsConnection = connect();
  const queue = createItemFileQueue(queueConnection);
  const events = new QueueEvents(ITEM_FILE_QUEUE, { connection: eventsConnection });
  events.on("error", logErrors("item-file events"));
  const deadline = Date.now() + timeoutMs;
  const remaining = () => Math.max(deadline - Date.now(), 1);
  let job: Job<ItemFileJobData, ItemFileJobResult> | undefined;
  try {
    await withTimeout(events.waitUntilReady(), remaining(), "Could not reach Redis in time");
    job = await withTimeout(
      queue.add("load", data, { removeOnComplete: { count: 50 }, removeOnFail: { count: 50 } }),
      remaining(),
      "Could not add the load to the queue in time",
    );
    return await job.waitUntilFinished(events, remaining());
  } catch (err) {
    if (job && (await job.isWaiting().catch(() => false))) {
      await job.remove().catch(() => undefined);
      throw new ItemFileJobError(`${(err as Error).message}. No worker picked the load up, so it was removed.`);
    }
    throw err;
  } finally {
    await Promise.allSettled([events.close(), queue.close()]);
    await Promise.allSettled([queueConnection.quit(), eventsConnection.quit()]);
  }
}
