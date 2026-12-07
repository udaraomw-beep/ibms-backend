
import {
  sql,
  connectDB,
} from "../config/db.js";

const CARTON_CAPACITY = 32490;

// =========================================
// ALLOWED FILTER COLUMNS
// =========================================

const FILTER_COLUMNS = {
  brand: "brand",
  segment: "stock_segment",
  shipping: "shipping_method",
  gsp: "gsp",
  tpp: "tpp",
  sku: "sku",
  desk: "desk_location_name",
  status: "status",
};

// =========================================
// BUILD PARAMETERIZED FILTERS
// =========================================

function buildFilters(request, filters) {
  const conditions = [
    "status IN ('ACTIVE', 'PENDING_REVIEW')",
  ];

  // Advanced multi-select filters
  for (const [key, column] of Object.entries(
    FILTER_COLUMNS
  )) {
    const values = filters[key] || [];

    if (values.length === 0) continue;

    const parameters = values.map(
      (value, index) => {
        const name = `${key}_${index}`;

        request.input(
          name,
          sql.NVarChar(200),
          value
        );

        return `@${name}`;
      }
    );

    conditions.push(
      `${column} IN (${parameters.join(", ")})`
    );
  }

  // Search HU, PO, SKU or description
  if (filters.search) {
    request.input(
      "search",
      sql.NVarChar(200),
      filters.search
    );

    conditions.push(`
      (
        CHARINDEX(@search, handling_unit_id) > 0
        OR CHARINDEX(@search, production_order) > 0
        OR CHARINDEX(@search, sku) > 0
        OR CHARINDEX(@search, description) > 0
      )
    `);
  }

  // Minimum quantity
  if (filters.minQty !== null) {
    request.input(
      "minQty",
      sql.Int,
      filters.minQty
    );

    conditions.push(
      "current_quantity >= @minQty"
    );
  }

  // Maximum quantity
  if (filters.maxQty !== null) {
    request.input(
      "maxQty",
      sql.Int,
      filters.maxQty
    );

    conditions.push(
      "current_quantity <= @maxQty"
    );
  }

  // Stock fill filters
  if (filters.fillStatus === "INCOMPLETE") {
    conditions.push(`
      current_quantity > 0
      AND current_quantity < full_quantity
    `);
  }

  if (filters.fillStatus === "FULL") {
    conditions.push(`
      current_quantity >= full_quantity
    `);
  }

  if (filters.fillStatus === "EMPTY") {
    conditions.push(
      "current_quantity = 0"
    );
  }

  return conditions.join(" AND ");
}

// =========================================
// 1. RETRIEVE FILTERED STOCK
// =========================================

export async function findStock(filters) {
  const pool = await connectDB();

  const request = pool.request();

  const where = buildFilters(
    request,
    filters
  );

  const offset =
    (filters.page - 1) * filters.limit;

  request.input(
    "offset",
    sql.Int,
    offset
  );

  request.input(
    "limit",
    sql.Int,
    filters.limit
  );

  request.input(
    "cartonCapacity",
    sql.Int,
    CARTON_CAPACITY
  );

  // Only approved sorting columns
  const sortColumns = {
    hu: "handling_unit_id",
    brand: "brand",
    sku: "sku",
    quantity: "current_quantity",
    registeredAt: "registered_at",
    fillPercentage: "fill_percentage",
  };

  const sortColumn =
    sortColumns[filters.sortBy] ||
    "registered_at";

  const sortDirection =
    filters.sortOrder === "asc"
      ? "ASC"
      : "DESC";

  const result = await request.query(`
    SET NOCOUNT ON;

    -- Capture the filtered records once
    SELECT
      id,
      handling_unit_id,
      production_order,
      sku,
      description,

      brand,
      stock_segment,

      material_number,
      batch_number,

      gsp,
      tpp,
      shipping_method,

      source_quantity,
      current_quantity,
      full_quantity,

      desk_location_id,
      desk_location_name,

      mes_location,
      status,

      registered_at,
      updated_at,

      CAST(
        current_quantity * 100.0 /
        NULLIF(full_quantity, 0)
        AS DECIMAL(18, 2)
      ) AS fill_percentage,

      CAST(
        CAST(current_quantity AS DECIMAL(18, 4))
        * @cartonCapacity /
        NULLIF(full_quantity, 0)
        AS DECIMAL(18, 2)
      ) AS fill_cm3

    INTO #FilteredStock

    FROM dbo.hu_stock

    WHERE ${where};

    -- Paginated records
    SELECT *
    FROM #FilteredStock

    ORDER BY ${sortColumn} ${sortDirection},
             id DESC

    OFFSET @offset ROWS
    FETCH NEXT @limit ROWS ONLY;

    -- Filtered statistics
    SELECT
      COUNT(*) AS total_hus,

      COALESCE(SUM(
        CAST(current_quantity AS BIGINT)
      ), 0) AS total_quantity,

      COUNT(
        CASE
          WHEN status = 'ACTIVE'
          THEN 1
        END
      ) AS active_hus,

      COUNT(
        CASE
          WHEN status = 'PENDING_REVIEW'
          THEN 1
        END
      ) AS review_hus,

      COUNT(
        CASE
          WHEN current_quantity > 0
          AND current_quantity < full_quantity
          THEN 1
        END
      ) AS incomplete_hus,

      COUNT(
        CASE
          WHEN current_quantity >= full_quantity
          THEN 1
        END
      ) AS full_hus,

      COUNT(
        CASE
          WHEN current_quantity = 0
          THEN 1
        END
      ) AS empty_hus

    FROM #FilteredStock;

    DROP TABLE #FilteredStock;
  `);

  const records = result.recordsets[0];

  const summary = result.recordsets[1][0];

  return {
    records,
    summary,

    pagination: {
      page: filters.page,
      limit: filters.limit,
      total: summary.total_hus,

      totalPages: Math.ceil(
        summary.total_hus / filters.limit
      ),
    },
  };
}

// =========================================
// 2. AVAILABLE FILTER OPTIONS
// =========================================

export async function findFilterOptions() {
  const pool = await connectDB();

  const queries = Object.entries(
    FILTER_COLUMNS
  ).map(([key, column]) => `
    SELECT DISTINCT
      ${column} AS value

    FROM dbo.hu_stock

    WHERE status IN (
      'ACTIVE',
      'PENDING_REVIEW'
    )

    AND ${column} IS NOT NULL
    AND LTRIM(RTRIM(${column})) <> ''

    ORDER BY ${column};
  `);

  const result = await pool
    .request()
    .query(queries.join("\n"));

  const options = {};

  Object.keys(FILTER_COLUMNS).forEach(
    (key, index) => {
      options[key] =
        result.recordsets[index].map(
          (record) => record.value
        );
    }
  );

  return options;
}

// =========================================
// 3. OVERALL STOCK SUMMARY
// =========================================

export async function findStockSummary() {
  const pool = await connectDB();

  const result = await pool.request().query(`
    SELECT
      COUNT(*) AS total_hus,

      COALESCE(SUM(
        CAST(current_quantity AS BIGINT)
      ), 0) AS total_quantity,

      COUNT(
        CASE
          WHEN status = 'ACTIVE'
          THEN 1
        END
      ) AS active_hus,

      COUNT(
        CASE
          WHEN status = 'PENDING_REVIEW'
          THEN 1
        END
      ) AS review_hus,

      COUNT(
        CASE
          WHEN current_quantity > 0
          AND current_quantity < full_quantity
          THEN 1
        END
      ) AS incomplete_hus,

      COUNT(
        CASE
          WHEN current_quantity >= full_quantity
          THEN 1
        END
      ) AS full_hus,

      COUNT(
        CASE
          WHEN current_quantity = 0
          THEN 1
        END
      ) AS empty_hus

    FROM dbo.hu_stock

    WHERE status IN (
      'ACTIVE',
      'PENDING_REVIEW'
    );
  `);

  return result.recordset[0];
}
