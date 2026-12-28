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
  DECLARE @local_end date = DATEADD(month, @month_count, @local_start);

  DECLARE @utc_start datetime2(3) =
    DATEADD(minute, -330, CONVERT(datetime2(3), @local_start));

  DECLARE @utc_end datetime2(3) =
    DATEADD(minute, -330, CONVERT(datetime2(3), @local_end));

  -- Monthly view groups by Sri Lanka dispatch day.
  -- Annual view groups by Sri Lanka dispatch month.
  SELECT
    i.batch_id,
    i.hu_stock_id AS carton_stock_id,
    LEFT(
      CONVERT(char(10), DATEADD(minute, 330, b.sent_at), 23),
      CASE WHEN @month_count = 1 THEN 10 ELSE 7 END
    ) AS period_label,
    COALESCE(
      NULLIF(UPPER(LTRIM(RTRIM(s.shipping_method))), ''),
      'Unknown'
    ) AS shipping_mode,
    i.pieces,
    i.fill_percentage
  INTO #sent_boxes
  FROM dbo.hu_out_batches AS b
  JOIN dbo.hu_out_items AS i
    ON i.batch_id = b.batch_id
  LEFT JOIN dbo.hu_stock AS s
    ON s.id = i.hu_stock_id
  WHERE b.batch_status = 'SENT'
    AND b.sent_at >= @utc_start
    AND b.sent_at < @utc_end;

  -- Keep original HU numbers as text, including any leading zeros.
  SELECT
    b.batch_id,
    b.carton_stock_id,
    b.period_label,
    b.shipping_mode,
    NULLIF(LTRIM(RTRIM(c.origin_hu)), '') AS origin_hu,
    NULLIF(LTRIM(RTRIM(c.sku)), '') AS sku,
    CONVERT(bigint, c.pieces) AS line_pieces
  INTO #sent_lines
  FROM #sent_boxes AS b
  JOIN dbo.hu_out_sent_contents AS c
    ON c.batch_id = b.batch_id
   AND c.carton_stock_id = b.carton_stock_id;

  -- Check completeness once per physical box.
  ;WITH box_details AS (
    SELECT
      batch_id,
      carton_stock_id,
      COUNT_BIG(*) AS line_count,
      COUNT_BIG(origin_hu) AS lines_with_hu,
      COUNT_BIG(line_pieces) AS lines_with_pieces,
      SUM(line_pieces) AS saved_pieces,
      COUNT(DISTINCT sku) AS sku_count,
      SUM(
        CASE
          WHEN sku IS NOT NULL THEN line_pieces
          ELSE CONVERT(bigint, 0)
        END
      ) AS known_sku_pieces
    FROM #sent_lines
    GROUP BY batch_id, carton_stock_id
  )
  SELECT
    b.period_label,
    b.shipping_mode,
    b.pieces,
    b.fill_percentage,
    CASE
      WHEN d.known_sku_pieces = b.pieces THEN d.sku_count
      ELSE NULL
    END AS sku_count,
    CASE
      WHEN d.line_count IS NULL THEN 1
      WHEN d.lines_with_hu < d.line_count THEN 1
      WHEN d.lines_with_pieces < d.line_count THEN 1
      WHEN d.saved_pieces <> b.pieces THEN 1
      ELSE 0
    END AS missing_hu_details
  INTO #report_cartons
  FROM #sent_boxes AS b
  LEFT JOIN box_details AS d
    ON d.batch_id = b.batch_id
   AND d.carton_stock_id = b.carton_stock_id;

  -- Result 1: dispatch table and chart data.
  -- Calculate distinct HU counts at both levels:
  --   period + shipping mode for the table
  --   period across all modes for the paired chart
  ;WITH dispatch_by_mode AS (
    SELECT
      period_label,
      shipping_mode,
      COUNT_BIG(*) AS cartons,
      SUM(CONVERT(bigint, pieces)) AS pieces,
      AVG(fill_percentage) AS average_fill,
      SUM(missing_hu_details) AS boxes_missing_hu_details
    FROM #report_cartons
    GROUP BY period_label, shipping_mode
  ),
  hus_by_mode AS (
    SELECT
      period_label,
      shipping_mode,
      COUNT(DISTINCT origin_hu) AS total_hus
    FROM #sent_lines
    GROUP BY period_label, shipping_mode
  ),
  hus_by_period AS (
    SELECT
      period_label,
      COUNT(DISTINCT origin_hu) AS total_hus
    FROM #sent_lines
    GROUP BY period_label
  )
  SELECT
    d.period_label,
    d.shipping_mode,
    d.cartons,
    d.pieces,
    d.average_fill,
    COALESCE(m.total_hus, 0) AS total_hus,
    d.boxes_missing_hu_details,

    COALESCE(p.total_hus, 0) AS period_total_hus,
    SUM(d.cartons) OVER (
      PARTITION BY d.period_label
    ) AS period_nested_hus,
    SUM(d.boxes_missing_hu_details) OVER (
      PARTITION BY d.period_label
    ) AS period_boxes_missing_hu_details

  FROM dispatch_by_mode AS d
  LEFT JOIN hus_by_mode AS m
    ON m.period_label = d.period_label
   AND m.shipping_mode = d.shipping_mode
  LEFT JOIN hus_by_period AS p
    ON p.period_label = d.period_label
  ORDER BY d.period_label, d.shipping_mode;

  -- Result 2: SKU mixing.
  SELECT
    shipping_mode,
    CASE WHEN sku_count >= 5 THEN 5 ELSE sku_count END AS sku_group,
    COUNT_BIG(*) AS cartons
  FROM #report_cartons
  GROUP BY
    shipping_mode,
    CASE WHEN sku_count >= 5 THEN 5 ELSE sku_count END
  ORDER BY shipping_mode, sku_group;

  -- Result 3: headline totals for the whole selected month or year.
  SELECT
    (SELECT COUNT(DISTINCT origin_hu) FROM #sent_lines) AS total_hus,
    COUNT_BIG(*) AS nested_hus,
    COALESCE(SUM(missing_hu_details), 0) AS boxes_missing_hu_details
  FROM #report_cartons;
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

    const [dispatchRows, mixingRows, summaryRows] = result.recordsets;
    const summary = summaryRows[0];

    return res.json({
      status: "success",
      period,

      huSummary: {
        totalHus: Number(summary.total_hus),
        nestedHus: Number(summary.nested_hus),
        boxesMissingHuDetails: Number(summary.boxes_missing_hu_details),
      },

      dispatch: dispatchRows.map((row) => {
        const boxesSent = Number(row.cartons);

        return {
          period: row.period_label,
          mode: row.shipping_mode,

          // Per shipping mode: existing table and AIR/SEA fill chart.
          cartons: boxesSent,
          pieces: Number(row.pieces),
          averageFill: Number(row.average_fill),
          totalHus: Number(row.total_hus),
          nestedHus: boxesSent,
          boxesMissingHuDetails: Number(row.boxes_missing_hu_details),

          // Across all modes: same values on every row for this period.
          // The HU comparison chart reads these once per distinct period.
          periodTotalHus: Number(row.period_total_hus),
          periodNestedHus: Number(row.period_nested_hus),
          periodBoxesMissingHuDetails: Number(
            row.period_boxes_missing_hu_details,
          ),
        };
      }),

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
