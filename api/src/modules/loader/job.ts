import { createHash, randomUUID } from "node:crypto";
import { copyFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { type Job, Queue, QueueEvents, Worker } from "bullmq";
import type { Redis } from "ioredis";
import type { PrismaClient } from "../../generated/prisma/client.js";
import { ItemFileError, readItemFile } from "./item-file.js";
import { toReportCsv } from "./report.js";
import { applyRules, summarise, type LoadSummary } from "./rules.js";
import { SaveItemsError, saveItems, type SaveItemsResult } from "./save.js";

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
  /** The company the items are saved for. */
  companyId: string;
}

/** What the worker needs besides the job: where files live and the owner database connection. */
export interface LoaderDeps extends LoaderFolders {
  prisma: PrismaClient;
  /** BullMQ key prefix. Tests use their own, so a running API's worker never takes their jobs. */
  queuePrefix?: string;
}

export interface ItemFileJobResult {
  fileSha256: string;
  reportPath: string;
  summary: LoadSummary;
  saved: SaveItemsResult;
}

const UPLOAD_NAME = /^([a-f0-9]{64})\.xlsx$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class ItemFileJobError extends Error {}

/**
 * Reads an uploaded file, applies the load rules, saves the items (see save.ts) and
 * writes the row report. Running it twice on the same file gives the same report at
 * the same path and creates no second copy of any item (BRD R40). Opening stock is
 * held until the marked yard file arrives (D-009).
 */
export async function runItemFileLoad(data: ItemFileJobData, deps: LoaderDeps): Promise<ItemFileJobResult> {
  // A job only names a file; the worker decides the folder, so a job can't point it anywhere else.
  const match = UPLOAD_NAME.exec(data.fileName);
  if (!match) throw new ItemFileJobError(`Not an uploaded item file name: "${data.fileName}"`);
  if (typeof data.companyId !== "string" || !UUID.test(data.companyId)) {
    throw new ItemFileJobError("The load does not name a company");
  }
  const file = await readFile(path.join(deps.uploadDir, data.fileName));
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

  const reportPath = reportPathFor(fileSha256, deps.reportDir, data.companyId);
  // Saved first, in one transaction, so a report only ever exists for a load that was saved.
  const saved = await saveItems(deps.prisma, data.companyId, results);
  await mkdir(path.dirname(reportPath), { recursive: true });
  // Write to a temporary file and rename it, so a reader never sees half a report.
  const temporary = `${reportPath}.${randomUUID()}.tmp`;
  await writeFile(temporary, toReportCsv(results, summary));
  await rename(temporary, reportPath);
  return { fileSha256, reportPath, summary, saved };
}

/** Copies a file into the upload folder under its SHA-256 name and returns that name. */
export async function storeUpload(sourcePath: string, uploadDir: string): Promise<string> {
  const file = await readFile(sourcePath);
  const fileName = `${createHash("sha256").update(file).digest("hex")}.xlsx`;
  await mkdir(uploadDir, { recursive: true });
  await copyFile(sourcePath, path.join(uploadDir, fileName));
  return fileName;
}

/** Writes uploaded bytes into the upload folder under their SHA-256 name and returns that name. */
export async function storeUploadBytes(file: Buffer, uploadDir: string): Promise<string> {
  const fileName = `${createHash("sha256").update(file).digest("hex")}.xlsx`;
  await mkdir(uploadDir, { recursive: true });
  const target = path.join(uploadDir, fileName);
  const temporary = `${target}.${randomUUID()}.tmp`;
  await writeFile(temporary, file);
  await rename(temporary, target);
  return fileName;
}

/** The row report's path for a company's load of a file. Each company has its own folder. */
export function reportPathFor(fileSha256: string, reportDir: string, companyId: string): string {
  return path.join(reportDir, companyId, `item-file-${fileSha256.slice(0, 12)}.csv`);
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

export function createItemFileQueue(connection: Redis, prefix?: string): Queue<ItemFileJobData, ItemFileJobResult> {
  const queue = new Queue<ItemFileJobData, ItemFileJobResult>(ITEM_FILE_QUEUE, { connection, prefix });
  // Without a listener, a dropped Redis connection would crash the process.
  queue.on("error", logErrors("item-file queue"));
  return queue;
}

export function createItemFileWorker(
  connection: Redis,
  deps: LoaderDeps,
): Worker<ItemFileJobData, ItemFileJobResult> {
  // One load at a time, so two runs never write the same items at once.
  const worker = new Worker<ItemFileJobData, ItemFileJobResult>(
    ITEM_FILE_QUEUE,
    (job: Job<ItemFileJobData, ItemFileJobResult>) => runItemFileLoad(job.data, deps).catch(explainFailure),
    { connection, concurrency: 1, prefix: deps.queuePrefix },
  );
  worker.on("error", logErrors("item-file worker"));
  return worker;
}

/**
 * A failed job's message reaches whoever started the load (the upload route shows it to the
 * Administrator), so only our own file errors pass through. Anything else, such as a database
 * error, is logged here and replaced with a plain message.
 */
function explainFailure(err: unknown): never {
  if (err instanceof ItemFileError || err instanceof ItemFileJobError || err instanceof SaveItemsError) throw err;
  console.error(`[item-file worker] load failed: ${err instanceof Error ? err.message : String(err)}`);
  throw new Error("The load failed on the server; see the server log. Loading the file again is safe.");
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
  queuePrefix?: string,
): Promise<ItemFileJobResult> {
  const queueConnection = connect();
  const eventsConnection = connect();
  const queue = createItemFileQueue(queueConnection, queuePrefix);
  const events = new QueueEvents(ITEM_FILE_QUEUE, { connection: eventsConnection, prefix: queuePrefix });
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
