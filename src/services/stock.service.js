
import {
  findStock,
  findFilterOptions,
  findStockSummary,
} from "../repositories/stock.repository.js";

// =========================================
// ERROR HELPER
// =========================================

function createError(message, statusCode = 400) {
  const error = new Error(message);

  error.statusCode = statusCode;

  return error;
}

// =========================================
// PARSE MULTI-SELECT FILTERS
// =========================================

function parseMultiFilter(value, field) {
  if (
    value === undefined ||
    value === null ||
    value === ""
  ) {
    return [];
  }

  const items = Array.isArray(value)
    ? value
    : [value];

  const values = [];

  for (const item of items) {
    if (typeof item !== "string") {
      throw createError(
        `Invalid ${field} filter.`
      );
    }

    const text = item.trim();

    if (!text) continue;

    if (text.length > 200) {
      throw createError(
        `${field} filter is too long.`
      );
    }

    values.push(text);
  }

  const unique = [...new Set(values)];

  if (unique.length > 100) {
    throw createError(
      `Too many values for ${field}.`
    );
  }

  return unique;
}

// =========================================
// PARSE INTEGER
// =========================================

function parseInteger(
  value,
  field,
  min,
  max,
  defaultValue
) {
  if (
    value === undefined ||
    value === null ||
    value === ""
  ) {
    return defaultValue;
  }

  if (
    typeof value !== "string" &&
    typeof value !== "number"
  ) {
    throw createError(
      `Invalid ${field}.`
    );
  }

  const number = Number(value);

  if (
    !Number.isSafeInteger(number) ||
    number < min ||
    number > max
  ) {
    throw createError(
      `${field} must be between ${min} and ${max}.`
    );
  }

  return number;
}

// =========================================
// 1. RETRIEVE ACTIVE STOCK
// =========================================

export async function getStock(query = {}) {
  // Search
  if (
    query.search !== undefined &&
    typeof query.search !== "string"
  ) {
    throw createError("Invalid search value.");
  }

  const search = (query.search || "").trim();

  if (search.length > 200) {
    throw createError(
      "Search must not exceed 200 characters."
    );
  }

  // Pagination
  const page = parseInteger(
    query.page,
    "Page",
    1,
    1000000,
    1
  );

  const limit = parseInteger(
    query.limit,
    "Limit",
    1,
    100,
    50
  );

  // Quantity range
  const minQty = parseInteger(
    query.minQty,
    "Minimum quantity",
    0,
    2147483647,
    null
  );

  const maxQty = parseInteger(
    query.maxQty,
    "Maximum quantity",
    0,
    2147483647,
    null
  );

  if (
    minQty !== null &&
    maxQty !== null &&
    minQty > maxQty
  ) {
    throw createError(
      "Minimum quantity cannot exceed maximum quantity."
    );
  }

  // Allowed stock statuses
  const status = parseMultiFilter(
    query.status,
    "status"
  );

  if (
    status.some(
      (value) =>
        ![
          "ACTIVE",
          "PENDING_REVIEW",
        ].includes(value)
    )
  ) {
    throw createError(
      "Invalid stock status."
    );
  }

  // Fill level
  const fillStatus =
    query.fillStatus ?? "ALL";

  if (
    ![
      "ALL",
      "INCOMPLETE",
      "FULL",
      "EMPTY",
    ].includes(fillStatus)
  ) {
    throw createError(
      "Invalid fill status."
    );
  }

  // Sorting
  const sortBy =
    query.sortBy ?? "registeredAt";

  const allowedSorts = [
    "hu",
    "brand",
    "sku",
    "quantity",
    "registeredAt",
    "fillPercentage",
  ];

  if (!allowedSorts.includes(sortBy)) {
    throw createError(
      "Invalid sorting column."
    );
  }

  const sortOrder =
    query.sortOrder ?? "desc";

  if (
    !["asc", "desc"].includes(sortOrder)
  ) {
    throw createError(
      "Invalid sorting direction."
    );
  }

  // All supported filters
  const filters = {
    search,

    brand: parseMultiFilter(
      query.brand,
      "brand"
    ),

    segment: parseMultiFilter(
      query.segment,
      "segment"
    ),

    shipping: parseMultiFilter(
      query.shipping,
      "shipping"
    ),

    gsp: parseMultiFilter(
      query.gsp,
      "GSP"
    ),

    tpp: parseMultiFilter(
      query.tpp,
      "TPP"
    ),

    sku: parseMultiFilter(
      query.sku,
      "SKU"
    ),

    desk: parseMultiFilter(
      query.desk,
      "desk"
    ),

    status,
    fillStatus,

    minQty,
    maxQty,

    page,
    limit,

    sortBy,
    sortOrder,
  };

  return findStock(filters);
}

// =========================================
// 2. RETRIEVE FILTER OPTIONS
// =========================================

export async function getFilterOptions() {
  return findFilterOptions();
}

// =========================================
// 3. RETRIEVE OVERALL SUMMARY
// =========================================

export async function getStockSummary() {
  return findStockSummary();
}
