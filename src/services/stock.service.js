import {
  findStock,
  findStockFilters,
  findStockSummary,
} from "../repositories/stock.repository.js";

const MAX_INT = 2147483647;
const MAX_PAGE = 1000000;
const MAX_LIMIT = 100;
const DEFAULT_PAGE = 1;
const DEFAULT_LIMIT = 50;
const MAX_SEARCH_LENGTH = 200;
const MAX_FILTER_VALUES = 100;
const MAX_FILTER_LENGTH = 200;

const MULTI_VALUE_FILTERS = [
  "brand",
  "segment",
  "shipping",
  "gsp",
  "tpp",
  "sku",
  "desk",
  "status",
];

const FILL_STATUSES = new Set(["ALL", "INCOMPLETE", "FULL", "EMPTY"]);

const SORT_FIELDS = new Set([
  "hu",
  "brand",
  "sku",
  "quantity",
  "registeredAt",
  "fillPercentage",
]);

const STOCK_STATUSES = new Set(["ACTIVE", "PENDING_REVIEW"]);

function createValidationError(message) {
  const error = new Error(message);
  error.statusCode = 400;
  error.code = "VALIDATION_ERROR";
  return error;
}

function readString(value, label, defaultValue = "") {
  if (value === undefined || value === null) {
    return defaultValue;
  }

  if (typeof value !== "string") {
    throw createValidationError(`${label} must be a single value.`);
  }

  return value.trim();
}

function parseSearch(value) {
  const search = readString(value, "Search");

  if (search.length > MAX_SEARCH_LENGTH) {
    throw createValidationError(
      `Search cannot exceed ${MAX_SEARCH_LENGTH} characters.`,
    );
  }

  return search;
}

function parseMultiValue(value, label) {
  if (value === undefined || value === null || value === "") {
    return [];
  }

  // Express can receive one value or repeated parameters, e.g. ?brand=TE&brand=IN.
  const values = Array.isArray(value) ? value : [value];

  if (values.length > MAX_FILTER_VALUES) {
    throw createValidationError(
      `${label} accepts a maximum of ${MAX_FILTER_VALUES} values.`,
    );
  }

  const normalized = [];

  for (const item of values) {
    if (typeof item !== "string") {
      throw createValidationError(`Invalid ${label} filter value.`);
    }

    const cleaned = item.trim();
    if (!cleaned) continue;

    if (cleaned.length > MAX_FILTER_LENGTH) {
      throw createValidationError(
        `${label} filter values cannot exceed ${MAX_FILTER_LENGTH} characters.`,
      );
    }

    normalized.push(cleaned);
  }

  return [...new Set(normalized)];
}

function parseInteger(
  value,
  label,
  { defaultValue = null, min = 0, max = MAX_INT } = {},
) {
  if (value === undefined || value === null || value === "") {
    return defaultValue;
  }

  if (typeof value !== "string" || !/^\d+$/.test(value)) {
    throw createValidationError(`${label} must be a whole number.`);
  }

  const number = Number(value);

  if (!Number.isSafeInteger(number) || number < min || number > max) {
    throw createValidationError(`${label} must be between ${min} and ${max}.`);
  }

  return number;
}

function parseFillStatus(value) {
  const fillStatus = readString(value, "Fill status", "ALL").toUpperCase();

  if (!FILL_STATUSES.has(fillStatus)) {
    throw createValidationError(
      "Invalid fill status. Use ALL, INCOMPLETE, FULL or EMPTY.",
    );
  }

  return fillStatus;
}

function parseSortBy(value) {
  const sortBy = readString(value, "Sort field", "registeredAt");

  if (!SORT_FIELDS.has(sortBy)) {
    throw createValidationError("Invalid stock sorting field.");
  }

  return sortBy;
}

function parseSortOrder(value) {
  const sortOrder = readString(value, "Sort order", "desc").toLowerCase();

  if (!["asc", "desc"].includes(sortOrder)) {
    throw createValidationError("Sort order must be asc or desc.");
  }

  return sortOrder;
}

export function parseStockFilters(query = {}) {
  const filters = {
    noSto: query.noSto === "1",
    search: parseSearch(query.search),

    page: parseInteger(query.page, "Page", {
      defaultValue: DEFAULT_PAGE,
      min: 1,
      max: MAX_PAGE,
    }),

    limit: parseInteger(query.limit, "Limit", {
      defaultValue: DEFAULT_LIMIT,
      min: 1,
      max: MAX_LIMIT,
    }),

    minQty: parseInteger(query.minQty, "Minimum quantity"),
    maxQty: parseInteger(query.maxQty, "Maximum quantity"),
    fillStatus: parseFillStatus(query.fillStatus),
    sortBy: parseSortBy(query.sortBy),
    sortOrder: parseSortOrder(query.sortOrder),
  };

  for (const key of MULTI_VALUE_FILTERS) {
    filters[key] = parseMultiValue(query[key], key);
  }

  if (
    filters.minQty !== null &&
    filters.maxQty !== null &&
    filters.minQty > filters.maxQty
  ) {
    throw createValidationError(
      "Minimum quantity cannot exceed maximum quantity.",
    );
  }

  filters.status = filters.status.map((status) => status.toUpperCase());
  filters.status = [...new Set(filters.status)];

  for (const status of filters.status) {
    if (!STOCK_STATUSES.has(status)) {
      throw createValidationError(
        "Invalid stock status. Use ACTIVE or PENDING_REVIEW.",
      );
    }
  }

  return filters;
}

function normalizeNumber(
  value,
  field,
  { nullable = false, integer = false } = {},
) {
  if (value === null || value === undefined) {
    if (nullable) return null;
    throw new Error(`Missing database value: ${field}.`);
  }

  if (
    typeof value !== "number" &&
    typeof value !== "string" &&
    typeof value !== "bigint"
  ) {
    throw new Error(`Invalid database number: ${field}.`);
  }

  if (typeof value === "string" && value.trim() === "") {
    throw new Error(`Empty database number: ${field}.`);
  }

  const number = Number(value);

  if (!Number.isFinite(number)) {
    throw new Error(`Invalid database number: ${field}.`);
  }

  if (integer && !Number.isSafeInteger(number)) {
    throw new Error(`Unsafe integer value: ${field}.`);
  }

  return number;
}

function normalizeBoolean(value) {
  return value === true || value === 1 || value === "1" || value === "true";
}

function normalizeStockRecord(record) {
  const integerFields = [
    "source_quantity",
    "current_quantity",
    "contents_quantity",
    "content_count",
    "sku_count",
    "po_count",
    "original_full_quantity",
  ];

  const nullableIntegerFields = [
    "full_quantity",
    "current_full_quantity",
    "desk_location_id",
  ];

  const nullableDecimalFields = ["fill_percentage", "fill_cm3"];

  const normalized = {
    ...record,
    // HU numbers can exceed JavaScript's safe integer range.
    id: String(record.id),
    handling_unit_id: String(record.handling_unit_id),
    is_mixed: normalizeBoolean(record.is_mixed),
  };

  for (const field of integerFields) {
    normalized[field] = normalizeNumber(record[field], field, {
      integer: true,
    });
  }

  for (const field of nullableIntegerFields) {
    normalized[field] = normalizeNumber(record[field], field, {
      integer: true,
      nullable: true,
    });
  }

  for (const field of nullableDecimalFields) {
    normalized[field] = normalizeNumber(record[field], field, {
      nullable: true,
    });
  }

  return normalized;
}

function normalizeSummary(summary) {
  const fields = [
    "total_hus",
    "total_quantity",
    "active_hus",
    "review_hus",
    "incomplete_hus",
    "full_hus",
    "empty_hus",
    "mixed_hus",
    "contents_review_hus",
    "total_contents_quantity",
  ];

  const normalized = {};

  for (const field of fields) {
    normalized[field] = normalizeNumber(summary[field], field, {
      integer: true,
    });
  }

  return normalized;
}

export async function getStock(query = {}) {
  const filters = parseStockFilters(query);
  const result = await findStock(filters);

  return {
    records: result.records.map(normalizeStockRecord),
    summary: normalizeSummary(result.summary),
    pagination: {
      page: result.page,
      limit: result.limit,
      total: result.total,
      totalPages: Math.ceil(result.total / result.limit),
    },
  };
}

export async function getStockFilters() {
  return findStockFilters();
}

export async function getStockSummary() {
  const summary = await findStockSummary();
  return normalizeSummary(summary);
}
