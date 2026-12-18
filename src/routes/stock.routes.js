import express from "express";

import { connectDB, sql } from "../config/db.js";

import {
  getActiveStock,
  getActiveStockFilters,
  getActiveStockSummary,
} from "../controllers/stock.controller.js";

const router = express.Router();

router.use((req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});

router.get("/filters", getActiveStockFilters);
router.get("/summary", getActiveStockSummary);

router.get("/no-sto-summary", async (req, res) => {
  try {
    const pool = await connectDB();

    const result = await pool.request().query(`
      SET NOCOUNT ON;

      -- An empty source table cannot establish a reliable NO-STO count.
      IF NOT EXISTS (SELECT 1 FROM dbo.source_sto)
      BEGIN
        SELECT CAST(NULL AS int) AS no_sto_hus;
        RETURN;
      END;

      ;WITH EligibleCartons AS (
        SELECT
          s.id,
          s.material_number,
          s.stock_segment,
          s.current_quantity
        FROM dbo.hu_stock AS s
        WHERE s.status IN ('ACTIVE', 'PENDING_REVIEW')
          AND s.current_quantity > 0
      ),
      CartonLines AS (
        -- For initialized cartons, look up the source HU of each
        -- content line. A mixed carton can contain several materials.
        SELECT
          carton.id AS carton_id,
          carton.current_quantity,
          content.quantity AS line_quantity,
          origin.material_number,
          origin.stock_segment
        FROM EligibleCartons AS carton
        JOIN dbo.hu_contents AS content
          ON content.hu_stock_id = carton.id
         AND content.quantity > 0
        LEFT JOIN dbo.hu_stock AS origin
          ON origin.id = content.origin_stock_id

        UNION ALL

        -- A newly registered HU may not have initialized contents yet.
        SELECT
          carton.id AS carton_id,
          carton.current_quantity,
          carton.current_quantity AS line_quantity,
          carton.material_number,
          carton.stock_segment
        FROM EligibleCartons AS carton
        WHERE NOT EXISTS (
          SELECT 1
          FROM dbo.hu_contents AS content
          WHERE content.hu_stock_id = carton.id
        )
      ),
      ClassifiedLines AS (
        SELECT
          line.carton_id,
          line.current_quantity,
          line.line_quantity,
          CASE
            WHEN NULLIF(LTRIM(RTRIM(line.material_number)), '') IS NULL
              OR NULLIF(LTRIM(RTRIM(line.stock_segment)), '') IS NULL
              THEN 0
            WHEN EXISTS (
              SELECT 1
              FROM dbo.source_sto AS sto
              WHERE sto.material_number = line.material_number
                AND sto.requirement_segment = line.stock_segment
            )
              THEN 0
            ELSE 1
          END AS is_no_sto
        FROM CartonLines AS line
      ),
      NoStoCartons AS (
        SELECT carton_id
        FROM ClassifiedLines
        GROUP BY carton_id
        HAVING MIN(is_no_sto) = 1
          AND SUM(CONVERT(bigint, line_quantity)) = MAX(current_quantity)
      )
      SELECT COUNT(*) AS no_sto_hus
      FROM NoStoCartons;
    `);

    const count = result.recordset[0].no_sto_hus;

    return res.json({
      status: "success",
      data: {
        no_sto_hus: count,
        source_available: count !== null,
      },
    });
  } catch (error) {
    console.error("NO-STO dashboard count failed:", error.message);

    return res.status(500).json({
      status: "error",
      message: "Could not load the NO-STO carton count.",
    });
  }
});

router.post("/archive-empty-hus", async (req, res) => {
  const { huNumbers, mode = "preview" } = req.body ?? {};

  if (mode !== "preview" && mode !== "archive") {
    return res.status(400).json({
      status: "error",
      message: 'Use mode "preview" or "archive".',
    });
  }

  if (!Array.isArray(huNumbers) || huNumbers.length === 0) {
    return res.status(400).json({
      status: "error",
      message: "Select at least one empty HU.",
    });
  }

  // Keep barcode values as strings so all 20 digits are preserved.
  const validHUs = huNumbers.every(
    (hu) => typeof hu === "string" && hu.length === 20 && /^\d{20}$/.test(hu),
  );

  if (!validHUs) {
    return res.status(400).json({
      status: "error",
      message: "Each HU number must be a string containing exactly 20 digits.",
    });
  }

  const selectedHUs = [...new Set(huNumbers)];
  const previewOnly = mode === "preview";

  try {
    const pool = await connectDB();

    const result = await pool
      .request()
      .input("hu_numbers", sql.NVarChar(sql.MAX), JSON.stringify(selectedHUs))
      .input("preview_only", sql.Bit, previewOnly)
      .execute("dbo.usp_archive_empty_hus");

    const rows = result.recordset;

    if (!Array.isArray(rows) || rows.length !== selectedHUs.length) {
      throw new Error("Archive procedure returned an unexpected result.");
    }

    const data = {
      mode,
      selected: selectedHUs.length,
      eligible: rows.filter((row) => row.result === "ELIGIBLE").length,
      blocked: rows.filter((row) => row.result === "BLOCKED").length,
      archived: rows.filter((row) => row.result === "ARCHIVED").length,
      rows,
    };

    if (!previewOnly && data.blocked > 0) {
      return res.status(409).json({
        status: "error",
        message: "Archive cancelled. Check the reason beside each blocked HU.",
        data,
      });
    }

    return res.json({
      status: "success",
      message: previewOnly
        ? "Preview complete. No HUs were archived."
        : `${data.archived} empty HU${data.archived === 1 ? "" : "s"} archived.`,
      data,
    });
  } catch (error) {
    console.error("Empty HU archive request failed:", error.message);

    return res.status(500).json({
      status: "error",
      message: previewOnly
        ? "Could not preview the selected HUs."
        : "Could not confirm the archive result. Refresh HU-Mixing before retrying.",
    });
  }
});

router.get("/", getActiveStock);

export default router;
