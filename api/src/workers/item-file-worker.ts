import { loadEnv } from "../config/env.js";
import { createAdminPrisma } from "../lib/prisma.js";
import { createRedis } from "../lib/redis.js";
import { createItemFileWorker } from "../modules/loader/job.js";

// Runs item file loads in the background (design section 6). Start with `npm run worker -w api`.
const env = loadEnv();
const connection = createRedis(env.REDIS_URL, "bullmq");
// The owner connection: units are shared by every company, and the loader names the company on every write.
const prisma = createAdminPrisma(env.DATABASE_URL);
const worker = createItemFileWorker(connection, { uploadDir: env.UPLOAD_DIR, reportDir: env.REPORT_DIR, prisma });

worker.on("ready", () => console.log(`Item file worker ready (uploads: ${env.UPLOAD_DIR}, reports: ${env.REPORT_DIR})`));
worker.on("completed", (job, result) => {
  console.log(`Job ${job.id} done: ${JSON.stringify(result.summary)} saved ${result.saved.itemsCreated} new items -> ${result.reportPath}`);
});
worker.on("failed", (job, err) => {
  console.error(`Job ${job?.id ?? "?"} failed: ${err.message}`);
});

let shuttingDown = false;
async function shutdown(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    await worker.close();
  } finally {
    await connection.quit().catch(() => undefined);
    await prisma.$disconnect().catch(() => undefined);
    process.exit(0);
  }
}
process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());
