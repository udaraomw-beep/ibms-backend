import express from "express";
import { connectDB, sql } from "../config/db.js";

const router = express.Router();

router.get("/", async (req, res) => {
  res.set("Cache-Control", "no-store");

  if (process.env.DB_DATABASE?.trim().toUpperCase() !== "IBMS_TEST_DB") {
    return res.status(403).json({
      status: "error",
      message: "Stock Sent History is enabled only for IBMS_TEST_DB.",
    });
  }

  const search = req.query.search ?? "";
  const rawPage = req.query.page ?? "1";
  const rawLimit = req.query.limit ?? "25";

  if (typeof search !== "string" || search.length > 100) {
    return res.status(400).json({
      status: "error",
      message: "Search must be text of 100 characters or fewer.",
    });
  }

  if (
    typeof rawPage !== "string" ||
    !/^[1-9]\d{0,8}$/.test(rawPage) ||
    typeof rawLimit !== "string" ||
    !["10", "25", "50", "100"].includes(rawLimit)
  ) {
    return res.status(400).json({
      status: "error",
      message: "Use a positive page number and a limit of 10, 25, 50 or 100.",
    });
  }

  const page = Number(rawPage);
  const limit = Number(rawLimit);

  try {
    const pool = await connectDB();

    const result = await pool
      .request()
      .input("search", sql.NVarChar(100), search.trim())
      .input("page", sql.Int, page)
      .input("limit", sql.Int, limit).query(`
        SET NOCOUNT ON;

        IF DB_NAME() <> N'IBMS_TEST_DB'
          THROW 54200, 'Stock Sent History requires IBMS_TEST_DB.', 1;

        -- Capture the matching rows once so totals and page rows agree.
        SELECT
            i.hu_stock_id,
            i.handling_unit_id,
            b.batch_id,
            i.pieces,
            b.sent_at
        INTO #sent_history
        FROM dbo.hu_out_batches AS b
        INNER JOIN dbo.hu_out_items AS i
            ON i.batch_id = b.batch_id
        WHERE b.batch_status = 'SENT'
          AND b.sent_at IS NOT NULL
          AND (
              @search = N''
              OR CHARINDEX(@search, i.handling_unit_id) > 0
              OR CHARINDEX(
                  UPPER(@search),
                  UPPER(CONVERT(varchar(36), b.batch_id))
              ) > 0
          );

        DECLARE @total bigint = (SELECT COUNT_BIG(*) FROM #sent_history);
        DECLARE @last_page bigint =
            CASE WHEN @total = 0 THEN 1
                 ELSE ((@total - 1) / @limit) + 1 END;

        DECLARE @actual_page bigint =
            CASE WHEN @page > @last_page THEN @last_page ELSE @page END;

        SELECT
            @actual_page AS page,
            @total AS total_hus,
            COUNT(DISTINCT batch_id) AS total_batches,
            COALESCE(SUM(CONVERT(bigint, pieces)), 0) AS total_pieces
        FROM #sent_history;

        SELECT
            handling_unit_id,
            CONVERT(varchar(36), batch_id) AS batch_id,
            pieces,
            -- Migration 010 writes UTC using SYSUTCDATETIME().
            -- Include Z so the browser knows this timestamp is UTC.
            CONVERT(varchar(23), sent_at, 126) + 'Z' AS sent_at
        FROM #sent_history
        ORDER BY sent_at DESC, batch_id DESC, hu_stock_id ASC
        OFFSET ((@actual_page - 1) * @limit) ROWS
        FETCH NEXT @limit ROWS ONLY;
      `);

    const totals = result.recordsets[0][0];
    const rows = result.recordsets[1];

    return res.json({
      status: "success",
      data: rows,
      summary: {
        totalHUs: Number(totals.total_hus),
        totalBatches: Number(totals.total_batches),
        totalPieces: Number(totals.total_pieces),
      },
      pagination: {
        page: Number(totals.page),
        limit,
        total: Number(totals.total_hus),
      },
    });
  } catch (error) {
    console.error("Stock Sent History failed:", error.message);

    return res.status(500).json({
      status: "error",
      message: "Could not load Stock Sent History. Check the backend terminal.",
    });
  }
});

export default router;
