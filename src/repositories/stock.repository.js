import { sql, connectDB } from "../config/db.js";

// =========================================
// OMEGALINE IBMS
// MIXED CARTON ACTIVE STOCK REPOSITORY
// =========================================

// =========================================
// SUPPORTED SORT COLUMNS
// =========================================

// Only these predefined SQL identifiers
// may be used in ORDER BY clauses.

const SORT_COLUMNS = Object.freeze({
  hu: "handling_unit_id",
  brand: "brand",
  sku: "sku",
  quantity: "current_quantity",
  registeredAt: "registered_at",
  fillPercentage: "fill_percentage",
});

// =========================================
// EXISTING MULTI-VALUE FILTERS
// =========================================

const FILTER_COLUMNS = Object.freeze({
  brand: "v.brand",
  segment: "v.stock_segment",
  shipping: "v.shipping_method",
  gsp: "v.gsp",
  tpp: "v.tpp",
  desk: "v.desk_location_name",
  status: "v.status",
});

// =========================================
// ACTIVE STOCK BASE CONDITION
// =========================================

const ACTIVE_STOCK_CONDITION = `
  v.status IN (
    'ACTIVE',
    'PENDING_REVIEW'
  )
`;

// =========================================
// FILL CLASSIFICATION CONDITIONS
// =========================================

const INCOMPLETE_CONDITION = `
  v.current_quantity > 0

  AND v.contents_status = 'READY'

  AND v.fill_percentage IS NOT NULL

  AND v.fill_percentage < 100
`;

const FULL_CONDITION = `
  v.current_quantity > 0

  AND v.contents_status = 'READY'

  AND v.fill_percentage IS NOT NULL

  AND v.fill_percentage >= 100
`;

const EMPTY_CONDITION = `
  v.current_quantity = 0

  AND v.contents_status = 'EMPTY'
`;

// =========================================
// PARAMETERIZED MULTI-VALUE FILTER
// =========================================

function addListParameters(request, prefix, values) {
  return values
    .map((value, index) => {
      const parameterName = `${prefix}_${index}`;

      request.input(parameterName, sql.NVarChar(200), value);

      return `@${parameterName}`;
    })
    .join(", ");
}

// =========================================
// BUILD FILTER CONDITIONS
// =========================================

function buildStockConditions(request, filters) {
  const conditions = [ACTIVE_STOCK_CONDITION];

  // =======================================
  // 1. LIVE SEARCH
  // =======================================

  if (filters.search) {
    request.input("search", sql.NVarChar(200), filters.search);

    conditions.push(`
      (
        CHARINDEX(
          @search,
          v.handling_unit_id
        ) > 0

        OR CHARINDEX(
          @search,
          COALESCE(v.current_sku, '')
        ) > 0

        OR CHARINDEX(
          @search,
          COALESCE(
            v.current_production_order,
            ''
          )
        ) > 0

        OR EXISTS (

          SELECT 1

          FROM dbo.hu_contents AS c

          WHERE c.hu_stock_id = v.id

          AND (

            CHARINDEX(
              @search,
              COALESCE(c.sku, '')
            ) > 0

            OR CHARINDEX(
              @search,
              COALESCE(
                c.production_order,
                ''
              )
            ) > 0

            OR CHARINDEX(
              @search,
              COALESCE(c.description, '')
            ) > 0

          )
        )

        -- Keep original identifiers searchable
        -- when contents have not been initialized.

        OR (

          v.contents_status =
            'NOT_INITIALIZED'

          AND (

            CHARINDEX(
              @search,
              COALESCE(v.sku, '')
            ) > 0

            OR CHARINDEX(
              @search,
              COALESCE(
                v.production_order,
                ''
              )
            ) > 0

            OR CHARINDEX(
              @search,
              COALESCE(v.description, '')
            ) > 0

          )
        )
      )
    `);
  }

  // =======================================
  // 2. EXISTING CARTON-LEVEL FILTERS
  // =======================================

  for (const [filterKey, column] of Object.entries(FILTER_COLUMNS)) {
    const values = filters[filterKey];

    if (!Array.isArray(values) || values.length === 0) {
      continue;
    }

    const parameters = addListParameters(request, filterKey, values);

    conditions.push(`
      ${column} IN (${parameters})
    `);
  }

  // =======================================
  // 3. MIXED-CONTENT SKU FILTER
  // =======================================

  if (Array.isArray(filters.sku) && filters.sku.length > 0) {
    const parameters = addListParameters(request, "sku", filters.sku);

    conditions.push(`
      (

        -- Match displayed SKU,
        -- including the MIXED indicator.

        v.current_sku IN (${parameters})

        OR EXISTS (

          SELECT 1

          FROM dbo.hu_contents AS c

          WHERE c.hu_stock_id = v.id

          AND c.sku IN (${parameters})

        )

        -- Preserve visibility of
        -- uninitialized stock.

        OR (

          v.contents_status =
            'NOT_INITIALIZED'

          AND v.sku IN (${parameters})

        )

      )
    `);
  }

  // =======================================
  // 4. MINIMUM QUANTITY
  // =======================================

  if (filters.minQty !== null && filters.minQty !== undefined) {
    request.input("minQty", sql.Int, filters.minQty);

    conditions.push(`
      v.current_quantity >= @minQty
    `);
  }

  // =======================================
  // 5. MAXIMUM QUANTITY
  // =======================================

  if (filters.maxQty !== null && filters.maxQty !== undefined) {
    request.input("maxQty", sql.Int, filters.maxQty);

    conditions.push(`
      v.current_quantity <= @maxQty
    `);
  }

  // =======================================
  // 6. CONTENT-BASED FILL STATUS
  // =======================================

  switch (filters.fillStatus) {
    case "INCOMPLETE":
      conditions.push(`
        (${INCOMPLETE_CONDITION})
      `);

      break;

    case "FULL":
      conditions.push(`
        (${FULL_CONDITION})
      `);

      break;

    case "EMPTY":
      conditions.push(`
        (${EMPTY_CONDITION})
      `);

      break;

    case "ALL":
    default:
      break;
  }

  return conditions.join("\n AND ");
}

// =========================================
// STOCK SELECT COLUMNS
// =========================================

// Preserve the existing frontend field names.
//
// sku              -> current SKU
// production_order -> current PO
// full_quantity    -> current common FULL
//
// Original values remain available
// under explicitly named fields.

const STOCK_SELECT_COLUMNS = `

  CAST(v.id AS VARCHAR(20)) AS id,

  v.handling_unit_id,

  -- =======================================
  -- ACTUAL DISPLAY INFORMATION
  -- =======================================

  CASE

    WHEN v.contents_status =
      'NOT_INITIALIZED'

      THEN v.production_order

    ELSE v.current_production_order

  END AS production_order,

  CASE

    WHEN v.contents_status =
      'NOT_INITIALIZED'

      THEN v.sku

    ELSE v.current_sku

  END AS sku,

  CASE

    WHEN v.contents_status =
      'NOT_INITIALIZED'

      THEN v.description

    WHEN v.contents_status = 'EMPTY'

      THEN NULL

    WHEN v.sku_count > 1

      THEN N'Mixed SKU carton'

    ELSE actual_content.description

  END AS description,

  -- =======================================
  -- ORIGINAL HU INFORMATION
  -- =======================================

  v.production_order
    AS original_production_order,

  v.sku AS original_sku,

  v.description AS original_description,

  v.full_quantity
    AS original_full_quantity,

  -- =======================================
  -- EXISTING COMPATIBILITY FIELDS
  -- =======================================

  v.brand,

  v.stock_segment,

  v.material_number,

  v.batch_number,

  v.gsp,

  v.tpp,

  v.shipping_method,

  -- Material and batch above belong to
  -- the original registered HU.

  -- =======================================
  -- QUANTITY INFORMATION
  -- =======================================

  v.source_quantity,

  v.current_quantity,

  v.current_full_quantity
    AS full_quantity,

  v.contents_quantity,

  -- =======================================
  -- ACTUAL CONTENT INFORMATION
  -- =======================================

  v.current_sku,

  v.current_production_order,

  v.current_full_quantity,

  v.content_count,

  v.sku_count,

  v.po_count,

  v.is_mixed,

  v.contents_status,

  -- =======================================
  -- LOCATION INFORMATION
  -- =======================================

  v.desk_location_id,

  v.desk_location_name,

  v.mes_location,

  v.physical_location,

  -- =======================================
  -- FILL INFORMATION
  -- =======================================

  v.fill_percentage,

  v.fill_cm3,

  CASE

    WHEN ${EMPTY_CONDITION}

      THEN 'EMPTY'

    WHEN ${INCOMPLETE_CONDITION}

      THEN 'INCOMPLETE'

    WHEN ${FULL_CONDITION}

      THEN 'FULL'

    ELSE 'REVIEW'

  END AS fill_status,

  -- =======================================
  -- REGISTRATION INFORMATION
  -- =======================================

  v.status,

  v.registered_at,

  v.updated_at

`;

// =========================================
// STOCK SUMMARY SQL
// =========================================

const SUMMARY_SELECT = `

  COUNT(*) AS total_hus,

  COALESCE(

    SUM(
      CAST(current_quantity AS BIGINT)
    ),

    0

  ) AS total_quantity,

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
      WHEN fill_status = 'INCOMPLETE'
      THEN 1
    END
  ) AS incomplete_hus,

  COUNT(
    CASE
      WHEN fill_status = 'FULL'
      THEN 1
    END
  ) AS full_hus,

  COUNT(
    CASE
      WHEN fill_status = 'EMPTY'
      THEN 1
    END
  ) AS empty_hus,

  COUNT(
    CASE
      WHEN is_mixed = 1
      THEN 1
    END
  ) AS mixed_hus,

  COUNT(
    CASE
      WHEN fill_status = 'REVIEW'
      THEN 1
    END
  ) AS contents_review_hus,

  COALESCE(

    SUM(
      CAST(contents_quantity AS BIGINT)
    ),

    0

  ) AS total_contents_quantity

`;

// =========================================
// CONSISTENT READ TRANSACTION
// =========================================

async function withStockReadTransaction(operation) {
  const pool = await connectDB();

  const transaction = new sql.Transaction(pool);

  let started = false;

  try {
    await transaction.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);

    started = true;

    const result = await operation(transaction);

    await transaction.commit();

    started = false;

    return result;
  } catch (error) {
    if (started) {
      try {
        await transaction.rollback();
      } catch (rollbackError) {
        console.error("Stock read rollback error:", rollbackError.message);
      }
    }

    throw error;
  }
}

// =========================================
// GET ACTIVE STOCK
// =========================================

export async function findStock(filters) {
  const { page, limit, sortBy, sortOrder } = filters;

  const sortColumn = SORT_COLUMNS[sortBy] || SORT_COLUMNS.registeredAt;

  const direction = sortOrder === "asc" ? "ASC" : "DESC";

  const offset = (page - 1) * limit;

  return withStockReadTransaction(async (transaction) => {
    const request = transaction.request();

    request.input("offset", sql.Int, offset);

    request.input("limit", sql.Int, limit);

    const whereClause = buildStockConditions(request, filters);

    const result = await request.query(`

          SET NOCOUNT ON;

          -- =================================
          -- CREATE ONE FILTERED STOCK SNAPSHOT
          -- =================================

          SELECT

            ${STOCK_SELECT_COLUMNS}

          INTO #FilteredStock

          FROM dbo.v_operational_stock AS v

          OUTER APPLY (

            SELECT

              MAX(c.description)
                AS description

            FROM dbo.hu_contents AS c

            WHERE c.hu_stock_id = v.id

          ) AS actual_content

          WHERE ${whereClause};

          -- =================================
          -- RESULT SET 1: PAGINATED STOCK
          -- =================================

          SELECT *

          FROM #FilteredStock

          ORDER BY

            CASE

              WHEN ${sortColumn} IS NULL

                THEN 1

              ELSE 0

            END ASC,

            ${sortColumn} ${direction},

            CONVERT(BIGINT, id) ASC

          OFFSET @offset ROWS

          FETCH NEXT @limit ROWS ONLY;

          -- =================================
          -- RESULT SET 2: FILTERED SUMMARY
          -- =================================

          SELECT

            ${SUMMARY_SELECT}

          FROM #FilteredStock;

          DROP TABLE #FilteredStock;

        `);

    const records = result.recordsets[0] || [];

    const summary = result.recordsets[1]?.[0];

    if (!summary) {
      throw new Error("Stock summary was not returned.");
    }

    return {
      records,

      summary,

      total: Number(summary.total_hus),

      page,

      limit,
    };
  });
}

// =========================================
// GET AVAILABLE FILTER OPTIONS
// =========================================

export async function findStockFilters() {
  return withStockReadTransaction(async (transaction) => {
    const result = await transaction.request().query(`

          SET NOCOUNT ON;

          -- =================================
          -- CARTON-LEVEL FILTER OPTIONS
          -- =================================

          SELECT

            options.filter_key,

            options.filter_value

          FROM dbo.v_operational_stock AS v

          CROSS APPLY (

            VALUES

              (
                'brand',
                CONVERT(
                  NVARCHAR(200), v.brand
                )
              ),

              (
                'segment',
                CONVERT(
                  NVARCHAR(200),
                  v.stock_segment
                )
              ),

              (
                'shipping',
                CONVERT(
                  NVARCHAR(200),
                  v.shipping_method
                )
              ),

              (
                'gsp',
                CONVERT(
                  NVARCHAR(200), v.gsp
                )
              ),

              (
                'tpp',
                CONVERT(
                  NVARCHAR(200), v.tpp
                )
              ),

              (
                'desk',
                CONVERT(
                  NVARCHAR(200),
                  v.desk_location_name
                )
              ),

              (
                'status',
                CONVERT(
                  NVARCHAR(200), v.status
                )
              )

          ) AS options (
            filter_key,
            filter_value
          )

          WHERE ${ACTIVE_STOCK_CONDITION}

            AND NULLIF(
              LTRIM(RTRIM(
                options.filter_value
              )),
              ''
            ) IS NOT NULL

          GROUP BY

            options.filter_key,

            options.filter_value

          ORDER BY

            options.filter_key,

            options.filter_value;

          -- =================================
          -- ACTUAL CONTENT SKU OPTIONS
          -- =================================

          SELECT DISTINCT

            sku_options.sku

          FROM (

            -- Include individual actual SKUs.

            SELECT

              c.sku

            FROM dbo.hu_contents AS c

            INNER JOIN
              dbo.v_operational_stock AS v

              ON v.id = c.hu_stock_id

            WHERE ${ACTIVE_STOCK_CONDITION}

            UNION

            -- Include displayed SKU / MIXED.

            SELECT

              v.current_sku AS sku

            FROM dbo.v_operational_stock AS v

            WHERE ${ACTIVE_STOCK_CONDITION}

            UNION

            -- Preserve SKU options for
            -- uninitialized review records.

            SELECT

              v.sku

            FROM dbo.v_operational_stock AS v

            WHERE ${ACTIVE_STOCK_CONDITION}

              AND v.contents_status =
                'NOT_INITIALIZED'

          ) AS sku_options

          WHERE NULLIF(
            LTRIM(RTRIM(sku_options.sku)),
            ''
          ) IS NOT NULL

          ORDER BY sku_options.sku;

        `);

    const options = {
      brand: [],

      segment: [],

      shipping: [],

      gsp: [],

      tpp: [],

      sku: [],

      desk: [],

      status: [],
    };

    for (const row of result.recordsets[0] || []) {
      if (Object.hasOwn(options, row.filter_key)) {
        options[row.filter_key].push(String(row.filter_value));
      }
    }

    options.sku = (result.recordsets[1] || []).map((row) => String(row.sku));

    return options;
  });
}

// =========================================
// GET OVERALL STOCK SUMMARY
// =========================================

export async function findStockSummary() {
  return withStockReadTransaction(async (transaction) => {
    const result = await transaction.request().query(`

          SET NOCOUNT ON;

          WITH SummaryStock AS (

            SELECT

              v.current_quantity,

              v.contents_quantity,

              v.status,

              v.is_mixed,

              CASE

                WHEN ${EMPTY_CONDITION}

                  THEN 'EMPTY'

                WHEN ${INCOMPLETE_CONDITION}

                  THEN 'INCOMPLETE'

                WHEN ${FULL_CONDITION}

                  THEN 'FULL'

                ELSE 'REVIEW'

              END AS fill_status

            FROM dbo.v_operational_stock AS v

            WHERE ${ACTIVE_STOCK_CONDITION}

          )

          SELECT

            ${SUMMARY_SELECT}

          FROM SummaryStock;

        `);

    const summary = result.recordset?.[0];

    if (!summary) {
      throw new Error("Overall stock summary was not returned.");
    }

    return summary;
  });
}
