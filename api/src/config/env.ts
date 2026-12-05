import "dotenv/config";
import { z } from "zod";

const EnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(4000),
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  REDIS_URL: z.string().min(1, "REDIS_URL is required"),
  CORS_ORIGIN: z.string().default("http://localhost:5173"),
  WEB_DIST_DIR: z.string().min(1).optional(),
  /** Folder for uploaded item files and folder for row reports (git-ignored). */
  UPLOAD_DIR: z.string().min(1).default("uploads"),
  REPORT_DIR: z.string().min(1).default("reports"),
});

export type Env = z.infer<typeof EnvSchema>;

/** Reads and validates environment variables once, failing fast with a clear message. */
export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = EnvSchema.safeParse(source);
  if (!parsed.success) {
    const problems = parsed.error.issues
      .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid environment: ${problems}`);
  }
  return parsed.data;
}
