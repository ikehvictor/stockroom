// In development this is empty and Vite proxies /api to the API.
// In production set VITE_API_URL to the API's public address.
const API_BASE = (import.meta.env.VITE_API_URL ?? "").replace(/\/+$/, "");

/** Ordinary reads give up after this long; uploads set their own limit. */
const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * Every failed call becomes an ApiError, so screens handle one kind of error:
 * - status: the HTTP status, or 0 when the server could not be reached
 * - code: the API's error code (e.g. invalid_credentials), or network_error / timeout
 * - requestId: the server's reference for this request, to quote when reporting a problem
 */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId?: string;
  readonly details?: unknown;
  constructor(status: number, code: string, message: string, requestId?: string, details?: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.requestId = requestId;
    this.details = details;
  }
}



async function readError(res: Response): Promise<ApiError> {
  let code = "http_error";
  let message = `Request failed with HTTP ${res.status}`;
  let requestId = res.headers.get("X-Request-Id") ?? undefined;
  let details: unknown;

  try {
    const body = (await res.json()) as {
      error?: string | { code?: string; message?: string };
      message?: string;
      requestId?: string;
      details?: unknown;
    };

    if (typeof body.error === "string") {
      code = body.error;
    } else if (body.error && typeof body.error === "object") {
      code = body.error.code ?? code;
      message = body.error.message ?? message;
    }

    if (body.message) message = body.message;
    if (body.requestId) requestId = body.requestId;
    details = body.details;
  } catch {
    // Keep the generic message for non-JSON responses.
  }

  return new ApiError(res.status, code, message, requestId, details);
}



interface RequestOptions {
  method?: string;
  token?: string;
  body?: BodyInit;
  contentType?: string;
  /** Sent as Idempotency-Key: the API saves the request once, however often it is sent. */
  idempotencyKey?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** Sends one request; resolves with the response when it is 2xx, else throws ApiError. */
async function send(path: string, options: RequestOptions = {}): Promise<Response> {
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const onAbort = () => timeout.abort();
  if (options.signal?.aborted) timeout.abort();
  else options.signal?.addEventListener("abort", onAbort);
  const headers: Record<string, string> = {};
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  if (options.contentType) headers["Content-Type"] = options.contentType;
  if (options.idempotencyKey) headers["Idempotency-Key"] = options.idempotencyKey;
  try {
    const res = await fetch(`${API_BASE}${path}`, {
      method: options.method ?? "GET",
      headers,
      body: options.body,
      signal: timeout.signal,
    });
    if (!res.ok) throw await readError(res);
    return res;
  } catch (err) {
    if (err instanceof ApiError) throw err;
    // The caller cancelled: pass the abort on unchanged, so screens can ignore it.
    if (options.signal?.aborted) throw err;
    if (timeout.signal.aborted) throw new ApiError(0, "timeout", "The server took too long to answer.");
    throw new ApiError(0, "network_error", "Can't reach StockRoom. Check your connection.");
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
  }
}

async function getJson<T>(path: string, token: string | undefined, signal?: AbortSignal): Promise<T> {
  const res = await send(path, { token, signal });
  return (await res.json()) as T;
}

export interface Health {
  status: "ok" | "degraded";
  database: "up" | "down";
  redis: "up" | "down";
  time: string;
}

export async function fetchHealth(signal?: AbortSignal): Promise<Health> {
  let res: Response;
  try {
    res = await fetch(`${API_BASE}/api/v1/health`, { signal });
  } catch (err) {
    if (signal?.aborted) throw err;
    throw new ApiError(0, "network_error", "Can't reach StockRoom. Check your connection.");
  }
  // 503 still carries a useful body naming what is down.
  if (res.status !== 200 && res.status !== 503) throw await readError(res);
  return (await res.json()) as Health;
}

export type UserRole =
  | "ADMINISTRATOR"
  | "YARD_SUPERVISOR"
  | "PURCHASE"
  | "SHOWROOM_MANAGER"
  | "SHOWROOM_STAFF"
  | "VIEWER";

export interface SessionUser {
  id: string;
  companyId: string;
  name: string;
  login: string;
  role: UserRole;
  siteIds: string[];
  sites: SessionSite[];
}

export interface Session {
  token: string;
  user: SessionUser;
}
export interface SessionSite {
  id: string;
  code: string;
  name: string;
  kind: "YARD" | "SHOWROOM" | "TRANSIT";
  hasWeighbridge: boolean;
}

export async function login(loginName: string, password: string, signal?: AbortSignal): Promise<Session> {
  const res = await send("/api/v1/auth/login", {
    method: "POST",
    contentType: "application/json",
    body: JSON.stringify({ login: loginName, password }),
    signal,
  });
  const body = (await res.json()) as { token: string; user: SessionUser };
  return { token: body.token, user: body.user };
}

export interface ItemSummary {
  id: string;
  code: string;
  name: string;
  category: string;
  brand: string;
  sizeGrade: string | null;
  baseUnit: string;
  lengthMm: number | null;
  tracksPieces: boolean;
  active: boolean;
}

export interface ItemPage {
  items: ItemSummary[];
  total: number;
  limit: number;
  offset: number;
}

export interface ItemQuery {
  search?: string;
  categoryId?: string;
  brandId?: string;
  /** Only these items (at most 100). */
  ids?: string[];
  limit?: number;
  offset?: number;
}

export async function fetchItems(token: string, query: ItemQuery = {}, signal?: AbortSignal): Promise<ItemPage> {
  const params = new URLSearchParams();
  if (query.search) params.set("search", query.search);
  if (query.categoryId) params.set("categoryId", query.categoryId);
  if (query.brandId) params.set("brandId", query.brandId);
  if (query.ids?.length) params.set("ids", query.ids.join(","));
  if (query.limit !== undefined) params.set("limit", String(query.limit));
  if (query.offset !== undefined) params.set("offset", String(query.offset));
  const qs = params.toString();
  return getJson<ItemPage>(`/api/v1/items${qs ? `?${qs}` : ""}`, token, signal);
}
/** Every active site of the signed-in user's company. */
export async function fetchSites(token: string, signal?: AbortSignal): Promise<SessionSite[]> {
  const result = await getJson<{ sites: SessionSite[] }>("/api/v1/sites", token, signal);
  return result.sites;
}

export interface StockLocation {
  id: string;
  code: string;
  siteId: string;
}

export async function fetchLocations(
  token: string,
  siteId: string,
  signal?: AbortSignal,
): Promise<StockLocation[]> {
  const params = new URLSearchParams({ siteId });

  const result = await getJson<{ locations: StockLocation[] }>(
    `/api/v1/locations?${params.toString()}`,
    token,
    signal,
  );

  return result.locations;
}
export interface NamedCount {
  id: string;
  name: string;
  items: number;
}

export interface ItemFacets {
  total: number;
  inactive: number;
  categories: NamedCount[];
  brands: NamedCount[];
  units: Array<{ code: string; items: number }>;
}

export async function fetchFacets(token: string, signal?: AbortSignal): Promise<ItemFacets> {
  return getJson<ItemFacets>("/api/v1/items/facets", token, signal);
}

export interface LoadSummary {
  rows: number;
  loaded: number;
  corrected: number;
  skipped: number;
  items: number;
  quantitiesLoaded: number;
  quantitiesHeld: number;
}

export interface SavedItems {
  itemsCreated: number;
  itemsAlreadyThere: number;
  categoriesCreated: number;
  brandsCreated: number;
  suppliersCreated: number;
  unitsCreated: number;
  conversionsSaved: number;
  conversionsSkipped: string[];
  openingStock: "held";
}

export interface ItemFileLoadResult {
  fileSha256: string;
  summary: LoadSummary;
  saved: SavedItems;
  /** API path of the row report (CSV). Needs the token to download. */
  report: string;
}

/** Sends the client's item file (.xlsx) to be loaded. Administrators only. Waits until the load is done. */
export async function uploadItemFile(token: string, file: Blob, signal?: AbortSignal): Promise<ItemFileLoadResult> {
  const res = await send("/api/v1/imports/item-file", {
    method: "POST",
    token,
    contentType: "application/octet-stream",
    body: file,
    signal,
    // The API waits up to 10 minutes for the load.
    timeoutMs: 11 * 60_000,
  });
  return (await res.json()) as ItemFileLoadResult;
}

/** Downloads a load's row report. `reportPath` is the `report` field of the load result. */
export async function fetchReport(token: string, reportPath: string, signal?: AbortSignal): Promise<Blob> {
  if (!/^\/api\/v1\/imports\/item-file\/[a-f0-9]{64}\/report$/.test(reportPath)) throw new Error("Not a report address");
  const res = await send(reportPath, { token, signal, timeoutMs: 60_000 });
  return res.blob();
}


export interface ReservationLine {
  id: number;
  itemId: string;
  fromLocationId: string;
  grade: StockGrade;
  lengthMm: number;
  qty: string | number;
  reservedQty: string | number;
  pieces: number | null;
}

export interface Reservation {
  id: number;
  projectId: string;
  fromSiteId: string;
  status: string;
  reservationExpiresAt: string | null;
  active: boolean;
  /** When the reservation was made (reservations are stored with the transfers). */
  dispatchedAt: string;
  reservedBy: string | null;
  releasedBy: string | null;
  releasedAt: string | null;
  lines: ReservationLine[];
}

export interface CreateReservationInput {
  projectId: string;
  fromSiteId: string;
  lines: Array<{
    itemId: string;
    fromLocationId: string;
    lengthMm?: number | null;
    qty: number;
    pieces?: number | null;
  }>;
}

export type ReservationState = "active" | "expired" | "all";

export async function fetchReservations(
  token: string,
  state: ReservationState = "active",
  signal?: AbortSignal,
): Promise<Reservation[]> {
  const params = new URLSearchParams({ state });

  return getJson<Reservation[]>(
    `/api/v1/reservations?${params.toString()}`,
    token,
    signal,
  );
}

export async function fetchReservation(
  token: string,
  id: number,
  signal?: AbortSignal,
): Promise<Reservation> {
  return getJson<Reservation>(
    `/api/v1/reservations/${id}`,
    token,
    signal,
  );
}

export async function createReservation(
  token: string,
  input: CreateReservationInput,
): Promise<Reservation> {
  const res = await send("/api/v1/reservations", {
    method: "POST",
    token,
    contentType: "application/json",
    body: JSON.stringify(input),
  });

  return (await res.json()) as Reservation;
}

export async function releaseReservation(
  token: string,
  id: number,
): Promise<Reservation> {
  const res = await send(`/api/v1/reservations/${id}/release`, {
    method: "POST",
    token,
    contentType: "application/json",
    body: JSON.stringify({}),
  });

  return (await res.json()) as Reservation;
}

export type TransferStatus = "IN_TRANSIT" | "SHORT_OPEN" | "CLOSED";

export type StockGrade = "GOOD" | "SECONDS" | "SCRAP";

export interface TransferLine {
  id: number;
  itemId: string;
  fromLocationId: string | null;
  grade: StockGrade;
  lengthMm: number | null;
  qty: string | number;
  pieces: number | null;
  receivedQty: string | number | null;
  receivedPieces: number | null;
  shortfallQty: string | number | null;
  shortReason: string | null;
  reservedQty: string | number | null;
  reservationLineId: number | null;
  inTransitQty: string | number;
  inTransitPieces: number | null;
}

export interface Transfer {
  id: number;
  number: string;
  fromSiteId: string;
  toSiteId: string | null;
  transitLocationId: string | null;
  truckNo: string | null;
  driver: string | null;
  loadedBy: string | null;
  slipNo: string | null;
  status: TransferStatus;
  weightOutKg: string | number | null;
  weightInKg: string | number | null;
  supervisorNote: string | null;
  dispatchedAt: string;
  projectId: string | null;
  reservationExpiresAt: string | null;
  lines: TransferLine[];
}

export interface DispatchTransferInput {
  fromSiteId: string;
  toSiteId: string;
  truckNo: string;
  driver: string;
  slipNo?: string;
  weightOutKg?: number;
  /** Set when the load is taken from a reservation; every line then names its reservation line. */
  reservationId?: number;
  lines: Array<{
    itemId: string;
    unit: string;
    qty: number;
    pieces?: number;
    grade?: StockGrade;
    lengthMm?: number;
    locationId?: string;
    reservationLineId?: number;
  }>;
}

export interface ReceiveTransferInput {
  weightInKg?: number;
  lines: Array<{
    lineId: number;
    receivedQty: number;
    receivedPieces?: number;
    locationId?: string;
    reasonCode?: string;
    note?: string;
  }>;
}

export interface CloseTransferInput {
  reasonCode?: string;
  note?: string;
}

export interface TransferQuery {
  status?: TransferStatus;
  siteId?: string;
  limit?: number;
}

export async function fetchTransfers(
  token: string,
  query: TransferQuery = {},
  signal?: AbortSignal,
): Promise<Transfer[]> {
  const params = new URLSearchParams();

  if (query.status) params.set("status", query.status);
  if (query.siteId) params.set("siteId", query.siteId);
  if (query.limit !== undefined) params.set("limit", String(query.limit));

  const qs = params.toString();

  return getJson<Transfer[]>(
    `/api/v1/transfers${qs ? `?${qs}` : ""}`,
    token,
    signal,
  );
}

export async function fetchTransfer(
  token: string,
  id: number,
  signal?: AbortSignal,
): Promise<Transfer> {
  return getJson<Transfer>(
    `/api/v1/transfers/${id}`,
    token,
    signal,
  );
}

export async function fetchInTransitTransfers(
  token: string,
  signal?: AbortSignal,
): Promise<Transfer[]> {
  return getJson<Transfer[]>(
    "/api/v1/transfers/in-transit",
    token,
    signal,
  );
}

export async function fetchOpenShortfalls(
  token: string,
  signal?: AbortSignal,
): Promise<Transfer[]> {
  return getJson<Transfer[]>(
    "/api/v1/transfers/shortfalls",
    token,
    signal,
  );
}

export async function dispatchTransfer(
  token: string,
  input: DispatchTransferInput,
): Promise<Transfer> {
  const res = await send("/api/v1/transfers", {
    method: "POST",
    token,
    contentType: "application/json",
    body: JSON.stringify(input),
  });

  return (await res.json()) as Transfer;
}

export async function receiveTransfer(
  token: string,
  id: number,
  input: ReceiveTransferInput,
): Promise<Transfer> {
  const res = await send(`/api/v1/transfers/${id}/receive`, {
    method: "POST",
    token,
    contentType: "application/json",
    body: JSON.stringify(input),
  });

  return (await res.json()) as Transfer;
}

export async function closeTransfer(
  token: string,
  id: number,
  input: CloseTransferInput,
): Promise<Transfer> {
  const res = await send(`/api/v1/transfers/${id}/close`, {
    method: "POST",
    token,
    contentType: "application/json",
    body: JSON.stringify(input),
  });

  return (await res.json()) as Transfer;
}
export type CountScope = "LOCATION" | "CATEGORY";

export type CountStatus =
  | "OPEN"
  | "SUBMITTED"
  | "APPROVED"
  | "REJECTED"
  | "POSTED";

export interface CountSummary {
  id: string;
  siteId: string;
  scope: CountScope;
  locationId: string | null;
  categoryId: string | null;
  status: CountStatus;
  countedBy: string;
  approvedBy: string | null;
  rejectedBy: string | null;
  rejectionReason: string | null;
  createdAt: string;
  submittedAt: string | null;
  approvedAt: string | null;
  rejectedAt: string | null;
  postedAt: string | null;
}

export interface CountLine {
  id: string;
  countId: string;
  itemId: string;
  locationId: string;
  grade: StockGrade;
  lengthMm: number | null;
  countedQty: string | number;
  countedPieces: number | null;
  countedAt: string;
}

export interface CountLineInput {
  itemId: string;
  locationId: string;
  grade?: StockGrade;
  lengthMm?: number;
  countedQty: number;
  countedPieces?: number;
}

export interface CreateCountInput {
  siteId: string;
  scope: CountScope;
  locationId?: string;
  categoryId?: string;
}

export interface CounterCountDetail {
  view: "counter";
  count: CountSummary;
  lines: CountLine[];
}

export interface CountReviewLine extends CountLine {
  expectedQty: string | number;
  expectedPieces: number | null;
  varianceQty: string | number;
  variancePieces: number | null;
}

export interface ReviewCountDetail {
  view: "review";
  count: CountSummary;
  lines: CountReviewLine[];
  totals: {
    lines: number;
    linesWithVariance: number;
  };
}

export type CountDetail = CounterCountDetail | ReviewCountDetail;
export async function fetchCounts(
  token: string,
  signal?: AbortSignal,
): Promise<CountSummary[]> {
  const result = await getJson<{ counts: CountSummary[] }>(
    "/api/v1/counts",
    token,
    signal,
  );

  return result.counts;
}

export async function fetchCount(
  token: string,
  countId: string,
  signal?: AbortSignal,
): Promise<CountDetail> {
  return getJson<CountDetail>(
    `/api/v1/counts/${encodeURIComponent(countId)}`,
    token,
    signal,
  );
}

export async function createCount(
  token: string,
  input: CreateCountInput,
): Promise<CountSummary> {
  const res = await send("/api/v1/counts", {
    method: "POST",
    token,
    contentType: "application/json",
    body: JSON.stringify(input),
  });

  return (await res.json()) as CountSummary;
}

export async function addCountLines(
  token: string,
  countId: string,
  lines: CountLineInput[],
): Promise<{ lines: CountLine[] }> {
  const res = await send(
    `/api/v1/counts/${encodeURIComponent(countId)}/lines`,
    {
      method: "POST",
      token,
      contentType: "application/json",
      body: JSON.stringify({ lines }),
    },
  );

  return (await res.json()) as { lines: CountLine[] };
}

export async function submitCount(
  token: string,
  countId: string,
): Promise<CountSummary> {
  const res = await send(
    `/api/v1/counts/${encodeURIComponent(countId)}/submit`,
    {
      method: "POST",
      token,
      contentType: "application/json",
      body: JSON.stringify({}),
    },
  );

  return (await res.json()) as CountSummary;
}

export async function approveCount(
  token: string,
  countId: string,
): Promise<CountSummary> {
  const res = await send(
    `/api/v1/counts/${encodeURIComponent(countId)}/approve`,
    {
      method: "POST",
      token,
      contentType: "application/json",
      body: JSON.stringify({}),
    },
  );

  return (await res.json()) as CountSummary;
}

export async function rejectCount(
  token: string,
  countId: string,
  reason: string,
): Promise<CountSummary> {
  const res = await send(
    `/api/v1/counts/${encodeURIComponent(countId)}/reject`,
    {
      method: "POST",
      token,
      contentType: "application/json",
      body: JSON.stringify({ reason }),
    },
  );

  return (await res.json()) as CountSummary;
}

export async function postCount(
  token: string,
  countId: string,
): Promise<CountSummary> {
  const res = await send(
    `/api/v1/counts/${encodeURIComponent(countId)}/post`,
    {
      method: "POST",
      token,
      contentType: "application/json",
      body: JSON.stringify({}),
    },
  );

  return (await res.json()) as CountSummary;
}
/* Stock on hand */

export interface SiteStock {
  siteId: string;
  siteCode: string;
  siteName: string;
  siteKind: SessionSite["kind"];
  available: string;
  good: string;
  seconds: string;
  scrap: string;
}

export interface StockBucket {
  siteId: string;
  siteName: string;
  locationId: string;
  locationCode: string;
  grade: StockGrade;
  lengthMm: number;
  qty: string;
  pieces: number;
}

export interface StockOnHand {
  productId: string;
  item: { id: string; code: string; name: string; baseUnit: string; tracksPieces: boolean };
  available: string;
  seconds: string;
  scrap: string;
  inTransit: string;
  bySite: SiteStock[];
  buckets: StockBucket[];
  /** Places left out because the signed-in person is counting them (blind count). */
  hiddenBuckets: number;
}

export function fetchStock(token: string, itemId: string, signal?: AbortSignal): Promise<StockOnHand> {
  return getJson<StockOnHand>(`/api/v1/stock?productId=${encodeURIComponent(itemId)}`, token, signal);
}

/* Purchase orders and receiving */

export interface Supplier {
  id: string;
  name: string;
}

export async function fetchSuppliers(token: string, signal?: AbortSignal): Promise<Supplier[]> {
  return (await getJson<{ suppliers: Supplier[] }>("/api/v1/suppliers", token, signal)).suppliers;
}

export interface PurchaseOrderLine {
  id: string;
  itemId: string;
  itemCode: string;
  itemName: string;
  baseUnit: string;
  tracksPieces: boolean;
  orderedQty: string;
  receivedQty: string;
  openQty: string;
}

export interface PurchaseOrder {
  id: string;
  number: string;
  status: "OPEN" | "CLOSED";
  supplier: Supplier;
  site: { id: string; name: string };
  createdAt: string;
  lines: PurchaseOrderLine[];
}

export async function fetchPurchaseOrders(token: string, signal?: AbortSignal): Promise<PurchaseOrder[]> {
  return (await getJson<{ purchaseOrders: PurchaseOrder[] }>("/api/v1/purchase-orders", token, signal)).purchaseOrders;
}

export interface CreatePurchaseOrderInput {
  number: string;
  supplierId: string;
  siteId: string;
  lines: Array<{ itemId: string; orderedQty: string }>;
}

export async function createPurchaseOrder(token: string, input: CreatePurchaseOrderInput): Promise<PurchaseOrder> {
  const res = await send("/api/v1/purchase-orders", {
    method: "POST",
    token,
    contentType: "application/json",
    body: JSON.stringify(input),
  });
  return (await res.json()) as PurchaseOrder;
}

export interface CreateReceiptInput {
  purchaseOrderId: string;
  slipNo?: string;
  grossKg?: string;
  tareKg?: string;
  invoiceKg?: string;
  lines: Array<{ poLineId: string; qty: string; pieces?: number }>;
}

export interface ReceiptResult {
  receipt: { id: string; netKg: string | null; invoiceKg: string | null; weightFlag: boolean };
  purchaseOrder: PurchaseOrder;
}

/** `key` stays the same when a receipt is sent again, so a lost answer never receives twice. */
export async function createReceipt(token: string, input: CreateReceiptInput, key: string): Promise<ReceiptResult> {
  const res = await send("/api/v1/receipts", {
    method: "POST",
    token,
    contentType: "application/json",
    idempotencyKey: key,
    body: JSON.stringify(input),
  });
  return (await res.json()) as ReceiptResult;
}

/* Regrade requests and approval (BRD R36, rule 7) */

export type RegradeStatus = "PENDING" | "APPROVED" | "REJECTED";
export type RegradeTargetGrade = "SECONDS" | "SCRAP";
export type RegradeReasonCode =
  | "BREAKAGE"
  | "WASTAGE_IN_CUTTING"
  | "MISCOUNT"
  | "FOUND"
  | "SAMPLE"
  | "THEFT_SUSPECTED"
  | "OTHER";

export interface RegradeRequest {
  id: string;
  companyId: string;
  siteId: string;
  siteCode: string;
  siteName: string;
  locationId: string;
  locationCode: string;
  itemId: string;
  itemCode: string;
  itemName: string;
  baseUnit: string;
  tracksPieces: boolean;
  fromGrade: "GOOD";
  toGrade: RegradeTargetGrade;
  lengthMm: number;
  qty: string;
  pieces: number | null;
  reasonCode: string;
  note: string | null;
  boxQty: string | null;
  kgQty: string | null;
  costValue: string;
  requiresAdminApproval: boolean;
  status: RegradeStatus;
  requestedBy: string;
  requestedByName: string;
  approvedBy: string | null;
  approvedByName: string | null;
  rejectedBy: string | null;
  rejectedByName: string | null;
  approvedAt: string | null;
  rejectedAt: string | null;
  rejectionReason: string | null;
  movementId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RegradeMovementSummary {
  id: string;
  seq: string;
  type: string;
  reference: string | null;
  createdAt: string;
}

export interface CreateRegradeInput {
  itemId: string;
  siteId: string;
  locationId?: string;
  toGrade: RegradeTargetGrade;
  lengthMm?: number;
  unit?: string;
  qty: string;
  pieces?: number;
  reasonCode: RegradeReasonCode;
  note?: string;
}

export interface CreateRegradeResult {
  regrade: RegradeRequest;
  movement: RegradeMovementSummary | null;
}

export interface ApproveRegradeResult {
  regrade: RegradeRequest;
  movement: RegradeMovementSummary;
}

export interface RegradeQuery {
  status?: RegradeStatus;
  siteId?: string;
  itemId?: string;
  limit?: number;
}

export async function fetchRegrades(
  token: string,
  query: RegradeQuery = {},
  signal?: AbortSignal,
): Promise<RegradeRequest[]> {
  const params = new URLSearchParams();
  if (query.status) params.set("status", query.status);
  if (query.siteId) params.set("siteId", query.siteId);
  if (query.itemId) params.set("itemId", query.itemId);
  if (query.limit !== undefined) params.set("limit", String(query.limit));
  const qs = params.toString();
  const res = await getJson<{ regrades: RegradeRequest[] }>(`/api/v1/regrades${qs ? `?${qs}` : ""}`, token, signal);
  return res.regrades;
}

export async function fetchRegrade(
  token: string,
  regradeId: string,
  signal?: AbortSignal,
): Promise<RegradeRequest> {
  const res = await getJson<{ regrade: RegradeRequest }>(
    `/api/v1/regrades/${encodeURIComponent(regradeId)}`,
    token,
    signal,
  );
  return res.regrade;
}

export async function createRegrade(
  token: string,
  input: CreateRegradeInput,
  key: string,
): Promise<CreateRegradeResult> {
  const res = await send("/api/v1/regrades", {
    method: "POST",
    token,
    contentType: "application/json",
    idempotencyKey: key,
    body: JSON.stringify(input),
  });
  return (await res.json()) as CreateRegradeResult;
}

export async function approveRegradeRequest(token: string, regradeId: string): Promise<ApproveRegradeResult> {
  const res = await send(`/api/v1/regrades/${encodeURIComponent(regradeId)}/approve`, {
    method: "POST",
    token,
    contentType: "application/json",
    body: JSON.stringify({}),
  });
  return (await res.json()) as ApproveRegradeResult;
}

export async function rejectRegradeRequest(
  token: string,
  regradeId: string,
  reason: string,
): Promise<RegradeRequest> {
  const res = await send(`/api/v1/regrades/${encodeURIComponent(regradeId)}/reject`, {
    method: "POST",
    token,
    contentType: "application/json",
    body: JSON.stringify({ reason }),
  });
  const body = (await res.json()) as { regrade: RegradeRequest };
  return body.regrade;
}
