import express from "express";
import { connectDB, sql } from "../config/db.js";

const router = express.Router();

const dailySentQuery = `
  SET NOCOUNT ON;

  IF DB_NAME() <> N'IBMS_TEST_DB'
    THROW 54201, 'Daily reports require IBMS_TEST_DB.', 1;

  DECLARE @first_day date = CONVERT(date, @month_start, 23);
  DECLARE @next_month date = DATEADD(month, 1, @first_day);

  -- sent_at is stored in UTC. Both boundaries represent Sri Lanka midnight.
  DECLARE @utc_start datetime2(3) =
    DATEADD(minute, -330, CONVERT(datetime2(3), @first_day));

  DECLARE @utc_end datetime2(3) =
    DATEADD(minute, -330, CONVERT(datetime2(3), @next_month));

  -- One row per dispatched box, across all shipping modes.
  SELECT
    CONVERT(date, DATEADD(minute, 330, b.sent_at)) AS report_day,
    i.batch_id,
    i.hu_stock_id AS carton_stock_id,
    CONVERT(bigint, i.pieces) AS box_pieces
  INTO #sent_boxes
  FROM dbo.hu_out_batches AS b
  JOIN dbo.hu_out_items AS i
    ON i.batch_id = b.batch_id
  WHERE b.batch_status = 'SENT'
    AND b.sent_at >= @utc_start
    AND b.sent_at < @utc_end;

  -- Original HU numbers are identifiers. Keep them as text.
  SELECT
    b.report_day,
    b.batch_id,
    b.carton_stock_id,
    NULLIF(LTRIM(RTRIM(c.origin_hu)), '') AS origin_hu,
    CONVERT(bigint, c.pieces) AS line_pieces
  INTO #sent_lines
  FROM #sent_boxes AS b
  JOIN dbo.hu_out_sent_contents AS c
    ON c.batch_id = b.batch_id
   AND c.carton_stock_id = b.carton_stock_id;

  ;WITH CalendarDays AS (
    SELECT @first_day AS report_day

    UNION ALL

    SELECT DATEADD(day, 1, report_day)
    FROM CalendarDays
    WHERE DATEADD(day, 1, report_day) < @next_month
  ),
  BoxDetails AS (
    SELECT
      batch_id,
      carton_stock_id,
      COUNT_BIG(*) AS line_count,
      COUNT_BIG(origin_hu) AS lines_with_hu,
      COUNT_BIG(line_pieces) AS lines_with_pieces,
      SUM(line_pieces) AS saved_pieces
    FROM #sent_lines
    GROUP BY batch_id, carton_stock_id
  ),
  DailyBoxes AS (
    SELECT
      b.report_day,
      COUNT_BIG(*) AS cartons,
      COUNT(DISTINCT b.batch_id) AS batches,
      SUM(b.box_pieces) AS pieces,
      SUM(CASE
        WHEN d.line_count IS NULL THEN 1
        WHEN d.lines_with_hu < d.line_count THEN 1
        WHEN d.lines_with_pieces < d.line_count THEN 1
        WHEN d.saved_pieces <> b.box_pieces THEN 1
        ELSE 0
      END) AS boxes_missing_hu_details
    FROM #sent_boxes AS b
    LEFT JOIN BoxDetails AS d
      ON d.batch_id = b.batch_id
     AND d.carton_stock_id = b.carton_stock_id
    GROUP BY b.report_day
  ),
  DailyHus AS (
    SELECT
      report_day,
      COUNT(DISTINCT origin_hu) AS total_hus
    FROM #sent_lines
    GROUP BY report_day
  )
  SELECT
    CONVERT(char(10), cal.report_day, 23) AS sent_date,
    COALESCE(b.cartons, 0) AS cartons,
    COALESCE(b.batches, 0) AS batches,
    COALESCE(b.pieces, 0) AS pieces,
    COALESCE(h.total_hus, 0) AS total_hus,
    COALESCE(b.boxes_missing_hu_details, 0) AS boxes_missing_hu_details
  FROM CalendarDays AS cal
  LEFT JOIN DailyBoxes AS b ON b.report_day = cal.report_day
  LEFT JOIN DailyHus AS h ON h.report_day = cal.report_day
  ORDER BY cal.report_day
  OPTION (MAXRECURSION 31);

  -- An original HU can appear on multiple days.
  -- Compute the distinct monthly count from the saved contents.
  SELECT COUNT(DISTINCT origin_hu) AS total_hus
  FROM #sent_lines;
`;

router.get("/daily-sent", async (req, res) => {
  res.set("Cache-Control", "no-store");

  if (process.env.DB_DATABASE?.trim().toUpperCase() !== "IBMS_TEST_DB") {
    return res.status(403).json({
      status: "error",
      message: "Reports are enabled only for IBMS_TEST_DB.",
    });
  }

  const month = req.query.month;

  if (typeof month !== "string" || !/^20\d{2}-(0[1-9]|1[0-2])$/.test(month)) {
    return res.status(400).json({
      status: "error",
      message: "Enter a month in YYYY-MM format, for example 2026-12.",
    });
  }

  try {
    const pool = await connectDB();

    const result = await pool
      .request()
      .input("month_start", sql.Char(10), `${month}-01`)
      .query(dailySentQuery);

    const [dayRows, monthRows] = result.recordsets;

    const days = dayRows.map((row) => {
      const boxesSent = Number(row.cartons);

      return {
        date: row.sent_date,
        cartons: boxesSent,
        batches: Number(row.batches),
        pieces: Number(row.pieces),
        totalHus: Number(row.total_hus),
        nestedHus: boxesSent,
        boxesMissingHuDetails: Number(row.boxes_missing_hu_details),
      };
    });

    const totals = {
      cartons: 0,
      batches: 0,
      pieces: 0,
      totalHus: Number(monthRows[0].total_hus),
      nestedHus: 0,
      boxesMissingHuDetails: 0,
    };

    for (const day of days) {
      totals.cartons += day.cartons;
      totals.batches += day.batches;
      totals.pieces += day.pieces;
      totals.boxesMissingHuDetails += day.boxesMissingHuDetails;
    }

    totals.nestedHus = totals.cartons;

    return res.json({
      status: "success",
      month,
      timeZone: "Asia/Colombo",
      totals,
      days,
    });
  } catch (error) {
    console.error("Daily sent report failed:", error.message);

    return res.status(500).json({
      status: "error",
      message:
        "Could not load the daily sent report. Check the backend terminal.",
    });
  }
});

export default router;
