import { sql, connectDB } from "../config/db.js";

// =========================================
// CONSISTENT CARTON SNAPSHOTS
// =========================================

export async function findCartons(hus) {
  const pool = await connectDB();

  const transaction = new sql.Transaction(pool);

  let started = false;

  try {
    await transaction.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);

    started = true;

    const result = await transaction
      .request()
      .input("hus", sql.NVarChar(sql.MAX), JSON.stringify(hus)).query(`
        DECLARE @requested TABLE (
          hu VARCHAR(30) PRIMARY KEY
        );

        INSERT INTO @requested (hu)
        SELECT value
        FROM OPENJSON(@hus);

        -- Lock requested physical stock records.

        DECLARE @locked TABLE (
          id BIGINT PRIMARY KEY
        );

        INSERT INTO @locked (id)
        SELECT s.id

        FROM dbo.hu_stock AS s
          WITH (HOLDLOCK)

        INNER JOIN @requested AS r
          ON r.hu = s.handling_unit_id;

        -- Carton headers

        SELECT
          CAST(v.id AS VARCHAR(20)) AS id,

          v.handling_unit_id,

          v.brand,
          v.stock_segment,
          v.shipping_method,
          v.gsp,
          v.tpp,

          v.production_order AS original_po,
          v.sku AS original_sku,

          v.current_production_order,
          v.current_sku,

          v.source_quantity,
          v.current_quantity,
          v.full_quantity,
          v.current_full_quantity,

          v.contents_quantity,
          v.content_count,
          v.sku_count,
          v.po_count,
          v.is_mixed,

          v.fill_percentage,
          v.fill_cm3,

          v.status,
          v.contents_status,

          v.desk_location_name,
          v.registered_at,
          v.updated_at

        FROM dbo.v_operational_stock AS v

        INNER JOIN @locked AS l
          ON l.id = v.id;

        -- Actual carton contents

        SELECT
          CAST(c.id AS VARCHAR(20))
            AS content_id,

          CAST(c.hu_stock_id AS VARCHAR(20))
            AS hu_stock_id,

          CAST(c.origin_stock_id AS VARCHAR(20))
            AS origin_stock_id,

          s.handling_unit_id,

          origin.handling_unit_id AS origin_hu,

          c.production_order,
          c.sku,
          c.description,

          c.quantity,
          c.standard_full_quantity,

          CAST(
            c.quantity * 100.0
            / c.standard_full_quantity
            AS DECIMAL(18,4)
          ) AS fill_percentage,

          CAST(
            c.quantity * 32490.0
            / c.standard_full_quantity
            AS DECIMAL(18,2)
          ) AS fill_cm3,

CAST(
  '0x' + CONVERT(
    VARCHAR(16),
    CONVERT(BINARY(8), c.content_version),
    2
  )
  AS VARCHAR(18)
) AS content_version,

          c.created_at,
          c.updated_at

        FROM dbo.hu_contents AS c

        INNER JOIN @locked AS l
          ON l.id = c.hu_stock_id

        INNER JOIN dbo.hu_stock AS s
          ON s.id = c.hu_stock_id

        INNER JOIN dbo.hu_stock AS origin
          ON origin.id = c.origin_stock_id

        ORDER BY c.hu_stock_id, c.id;
      `);

    await transaction.commit();

    started = false;

    const cartons = result.recordsets[0];
    const contents = result.recordsets[1];

    return cartons.map((carton) => ({
      carton,

      contents: contents.filter((line) => line.hu_stock_id === carton.id),
    }));
  } catch (error) {
    if (started) {
      try {
        await transaction.rollback();
      } catch (rollbackError) {
        console.error("Carton snapshot rollback:", rollbackError.message);
      }
    }

    throw error;
  }
}

// =========================================
// SINGLE CARTON CONTENTS
// =========================================

export async function findHUContents(hu) {
  const result = await findCartons([hu]);

  return result[0] || null;
}

// =========================================
// EXECUTE MIXING STORED PROCEDURE
// =========================================

export async function executeMixingTransfer(input) {
  const pool = await connectDB();

  const tx = new sql.Transaction(pool);
  let rolledBack = false;
  tx.on("rollback", () => {
    rolledBack = true;
  });

  await tx.begin();
  try {
    const result = await tx
      .request()
      .input("request_id", sql.UniqueIdentifier, input.requestId)
      .input("source_hu", sql.NVarChar(30), input.sourceHU)
      .input("destination_hu", sql.NVarChar(30), input.destinationHU)
      .input("expected_source_qty", sql.Int, input.expectedSourceQty)
      .input("expected_destination_qty", sql.Int, input.expectedDestinationQty)
      .input(
        "expected_contents",
        sql.NVarChar(sql.MAX),
        JSON.stringify(input.expectedContents),
      )
      .input("lines", sql.NVarChar(sql.MAX), JSON.stringify(input.lines))
      .input("comments", sql.NVarChar(500), input.comments || null)
      .execute("dbo.usp_transfer_hu_contents");

    const operation = result.recordset?.[0];
    if (!operation) throw new Error("Mixing procedure returned no result.");

    await tx
      .request()
      .input("actor", sql.Int, input.actorId)
      .input("source", sql.VarChar(20), operation.source_hu)
      .input("destination", sql.VarChar(20), operation.destination_hu)
      .input("pieces", sql.Int, Number(operation.transferred_quantity)).query(`
        INSERT INTO dbo.ibms_activity_history
          (actor_user_id, occurred_at_utc, action_code,
           mix_source_hu, mix_destination_hu, mix_pieces_moved)
        VALUES
          (@actor, SYSUTCDATETIME(), 'MANUAL_MIX',
           @source, @destination, @pieces);
      `);

    await tx.commit();
    return operation;
  } catch (error) {
    if (!rolledBack) {
      try {
        await tx.rollback();
      } catch (rollbackError) {
        console.error("Mixing rollback failed:", rollbackError.message);
      }
    }
    throw error;
  }
}

// =========================================
// PAGINATED MIXING HISTORY
// =========================================

export async function findMixingHistory({ page, limit, search }) {
  const pool = await connectDB();

  const result = await pool
    .request()

    .input("offset", sql.Int, (page - 1) * limit)

    .input("limit", sql.Int, limit)

    .input("search", sql.NVarChar(200), search).query(`
      SELECT

        t.id,
        t.request_id,
        t.operation_type,
        t.comments,
        t.performed_by,
        t.created_at,

        MIN(d.source_hu) AS source_hu,

        MIN(d.destination_hu)
          AS destination_hu,

        COUNT(d.id) AS content_lines,

        SUM(
          CAST(d.quantity_transferred AS BIGINT)
        ) AS transferred_quantity

      INTO #FilteredMixingHistory

      FROM dbo.mixing_transactions AS t

      INNER JOIN dbo.mixing_transaction_details AS d
        ON d.transaction_id = t.id

      WHERE
        @search = ''

        OR CHARINDEX(
          @search,
          COALESCE(t.comments, '')
        ) > 0

        OR CHARINDEX(
          @search,
          CONVERT(VARCHAR(20), t.id)
        ) > 0

        OR CHARINDEX(
          @search,
          CONVERT(VARCHAR(36), t.request_id)
        ) > 0

        OR EXISTS (
          SELECT 1

          FROM dbo.mixing_transaction_details AS x

          WHERE x.transaction_id = t.id

          AND (
            CHARINDEX(
              @search,
              x.source_hu
            ) > 0

            OR CHARINDEX(
              @search,
              x.destination_hu
            ) > 0

            OR CHARINDEX(
              @search,
              x.sku
            ) > 0

            OR CHARINDEX(
              @search,
              COALESCE(
                x.production_order,
                ''
              )
            ) > 0
          )
        )

      GROUP BY

        t.id,
        t.request_id,
        t.operation_type,
        t.comments,
        t.performed_by,
        t.created_at;

      SELECT
        CAST(id AS VARCHAR(20)) AS id,

        request_id,
        operation_type,
        comments,
        performed_by,
        created_at,

        source_hu,
        destination_hu,

        content_lines,
        transferred_quantity

      FROM #FilteredMixingHistory

      ORDER BY created_at DESC, id DESC

      OFFSET @offset ROWS

      FETCH NEXT @limit ROWS ONLY;

      SELECT
        COUNT(*) AS total

      FROM #FilteredMixingHistory;

      DROP TABLE #FilteredMixingHistory;
    `);

  return {
    records: result.recordsets[0],

    total: Number(result.recordsets[1][0].total),

    page,
    limit,
  };
}

// =========================================
// SINGLE TRANSACTION DETAILS
// =========================================

export async function findMixingDetails(id) {
  const pool = await connectDB();

  const result = await pool
    .request()

    .input("id", sql.VarChar(20), id).query(`
      SELECT
        CAST(id AS VARCHAR(20)) AS id,

        request_id,
        operation_type,
        comments,
        performed_by,
        created_at

      FROM dbo.mixing_transactions

      WHERE id = CONVERT(BIGINT, @id);

      SELECT
        CAST(d.id AS VARCHAR(20)) AS id,

        CAST(
          d.transaction_id AS VARCHAR(20)
        ) AS transaction_id,

        d.source_hu,
        d.destination_hu,

        CAST(
          d.origin_stock_id AS VARCHAR(20)
        ) AS origin_stock_id,

        origin.handling_unit_id AS origin_hu,

        d.production_order,
        d.sku,

        d.standard_full_quantity,
        d.quantity_transferred,

        d.source_qty_before,
        d.source_qty_after,

        d.destination_qty_before,
        d.destination_qty_after

      FROM dbo.mixing_transaction_details AS d

      LEFT JOIN dbo.hu_stock AS origin
        ON origin.id = d.origin_stock_id

      WHERE d.transaction_id =
        CONVERT(BIGINT, @id)

      ORDER BY d.id;
    `);

  const transaction = result.recordsets[0][0];

  if (!transaction) {
    return null;
  }

  return {
    transaction,
    details: result.recordsets[1],
  };
}

// =========================================
// CHECK REQUEST STATUS
// =========================================

export async function findMixingRequest(requestId) {
  const pool = await connectDB();

  const result = await pool
    .request()

    .input("request_id", sql.UniqueIdentifier, requestId).query(`
      SELECT
        CAST(id AS VARCHAR(20)) AS id,

        request_id,
        operation_type,
        comments,
        performed_by,
        created_at

      FROM dbo.mixing_transactions

      WHERE request_id = @request_id;
    `);

  const transaction = result.recordset[0];

  if (!transaction) {
    return null;
  }

  return findMixingDetails(transaction.id);
}
