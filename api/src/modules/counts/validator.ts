import { CountScope } from "../../generated/prisma/client.js";
import { CountError, type CreateCountInput } from "./service.js";

const VALID_SCOPES: ReadonlySet<string> = new Set(Object.values(CountScope));

/**
 * Whitelists the only two client-supplied fields. Anything else in the body
 * (countedBy, companyId, status, approvedBy, expected quantities) is never read.
 */
export function parseCreateCountBody(body: unknown): CreateCountInput {
  const raw = (body ?? {}) as Record<string, unknown>;
  const { siteId, scope } = raw;

  if (typeof siteId !== "string" || siteId.trim().length === 0) {
    throw new CountError(400, "invalid_site_id", "siteId is required");
  }
  if (typeof scope !== "string" || !VALID_SCOPES.has(scope)) {
    throw new CountError(400, "invalid_scope", "scope is invalid");
  }
  return { siteId, scope: scope as CountScope };
}