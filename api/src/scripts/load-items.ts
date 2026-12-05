import { loadEnv } from "../config/env.js";
import { createRedis } from "../lib/redis.js";
import { loadItemFileAndWait, storeUpload } from "../modules/loader/job.js";

// Copies the item file into the upload folder, queues one load, and prints the result
// once the worker finishes. Usage: npm run load:items -w api -- /path/to/item-file.xlsx
const [fileArg] = process.argv.slice(2);
if (!fileArg) {
  console.error("Usage: npm run load:items -w api -- <file.xlsx>");
  process.exit(1);
}

const env = loadEnv();
const fileName = await storeUpload(fileArg, env.UPLOAD_DIR);
try {
  const result = await loadItemFileAndWait(() => createRedis(env.REDIS_URL, "bullmq"), { fileName });
  console.log(JSON.stringify(result, null, 2));
} catch (err) {
  console.error(`Load failed: ${(err as Error).message}`);
  process.exitCode = 1;
}
