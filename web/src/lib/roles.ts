import type { UserRole } from "./api";

export const ROLE_LABELS: Record<UserRole, string> = {
  ADMINISTRATOR: "Administrator",
  YARD_SUPERVISOR: "Yard Supervisor",
  PURCHASE: "Purchase",
  SHOWROOM_MANAGER: "Showroom Manager",
  SHOWROOM_STAFF: "Showroom Staff",
  VIEWER: "Viewer",
};
