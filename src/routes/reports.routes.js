import express from "express";
import { connectDB, sql } from "../config/db.js";
import dailyReportsRoutes from "./dailyReports.routes.js";

const router = express.Router();

router.use(dailyReportsRoutes);

const analysisQuery = `
  SET NOCOUNT ON;

  IF DB_NAME() <> N'IBMS_TEST_DB'
    THROW 54201, 'Shipment reports require IBMS_TEST_DB.', 1;

  DECLARE @local_start date = CONVERT(date, @start_date, 23);
  DECLARE @utc_start datetime2(3) =
    DATEADD(minute, -330, CONVERT(datetime2(3), @local_start));
  DECLARE @utc_end datetime2(3) =
    DATEADD(month, @month_count, @utc_start);

  -- Build one row per dispatched carton before calculating either report.
  SELECT
    LEFT(
      CONVERT(char(10), DATEADD(minute, 330, b.sent_at), 23),
      CASE WHEN @month_count = 1 THEN 10 ELSE 7 END
    ) AS period_label,
    COALESCE(
      NULLIF(UPPER(LTRIM(RTRIM(s.shipping_method))), ''),
      'Unknown'
    ) AS shipping_mode,
    i.pieces,
    i.fill_percentage,
    CASE
      WHEN details.known_sku_pieces = i.pieces THEN details.sku_count
      ELSE NULL
    END AS sku_count
  INTO #report_cartons
  FROM dbo.hu_out_batches AS b
  JOIN dbo.hu_out_items AS i
    ON i.batch_id = b.batch_id
  LEFT JOIN dbo.hu_stock AS s
    ON s.id = i.hu_stock_id
  OUTER APPLY (
    SELECT
      COUNT(DISTINCT NULLIF(LTRIM(RTRIM(c.sku)), '')) AS sku_count,
      SUM(
        CASE WHEN NULLIF(LTRIM(RTRIM(c.sku)), '') IS NOT NULL
             THEN CONVERT(bigint, c.pieces)
             ELSE CONVERT(bigint, 0)
        END
      ) AS known_sku_pieces
    FROM dbo.hu_out_sent_contents AS c
    WHERE c.batch_id = i.batch_id
      AND c.carton_stock_id = i.hu_stock_id
  ) AS details
  WHERE b.batch_status = 'SENT'
    AND b.sent_at >= @utc_start
    AND b.sent_at < @utc_end;

  SELECT
    period_label,
    shipping_mode,
    COUNT(*) AS cartons,
    SUM(CONVERT(bigint, pieces)) AS pieces,
    AVG(fill_percentage) AS average_fill
  FROM #report_cartons
  GROUP BY period_label, shipping_mode
  ORDER BY period_label, shipping_mode;

  SELECT
    shipping_mode,
    CASE WHEN sku_count >= 5 THEN 5 ELSE sku_count END AS sku_group,
    COUNT(*) AS cartons
  FROM #report_cartons
  GROUP BY
    shipping_mode,
    CASE WHEN sku_count >= 5 THEN 5 ELSE sku_count END
  ORDER BY shipping_mode, sku_group;
`;

router.get("/shipment-analysis", async (req, res) => {
  res.set("Cache-Control", "no-store");

  if (process.env.DB_DATABASE?.trim().toUpperCase() !== "IBMS_TEST_DB") {
    return res.status(403).json({
      status: "error",
      message: "Shipment reports are enabled only for IBMS_TEST_DB.",
    });
  }

  const period = req.query.period;

  if (
    typeof period !== "string" ||
    !/^20\d{2}(?:-(?:0[1-9]|1[0-2]))?$/.test(period)
  ) {
    return res.status(400).json({
      status: "error",
      message: "Choose a year or month between 2000 and 2099.",
    });
  }

  const monthly = period.length === 7;

  try {
    const pool = await connectDB();
    const result = await pool
      .request()
      .input(
        "start_date",
        sql.Char(10),
        monthly ? `${period}-01` : `${period}-01-01`,
      )
      .input("month_count", sql.Int, monthly ? 1 : 12)
      .query(analysisQuery);

    const [dispatchRows, mixingRows] = result.recordsets;

    return res.json({
      status: "success",
      period,
      dispatch: dispatchRows.map((row) => ({
        period: row.period_label,
        mode: row.shipping_mode,
        cartons: Number(row.cartons),
        pieces: Number(row.pieces),
        averageFill: Number(row.average_fill),
      })),
      mixing: mixingRows.map((row) => ({
        mode: row.shipping_mode,
        skuGroup: row.sku_group,
        cartons: Number(row.cartons),
      })),
    });
  } catch (error) {
    console.error("Shipment analysis failed:", error.message);

    return res.status(500).json({
      status: "error",
      message: "Could not load shipment analysis. Check the backend terminal.",
    });
  }
});

export default router;
