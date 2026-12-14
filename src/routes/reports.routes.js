import express from "express";
import { connectDB, sql } from "../config/db.js";

const router = express.Router();

router.get("/daily-sent", async (req, res) => {
  res.set("Cache-Control", "no-store");

  if (process.env.DB_DATABASE?.trim().toUpperCase() !== "IBMS_TEST_DB") {
    return res.status(403).json({
      status: "error",
      message: "Reports are enabled only for IBMS_TEST_DB.",
    });
  }

  const month = req.query.month;

  // Accept calendar months from 2000-01 through 2099-12.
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
      .input("month_start", sql.Char(10), `${month}-01`).query(`
        SET NOCOUNT ON;

        IF DB_NAME() <> N'IBMS_TEST_DB'
          THROW 54201, 'Daily reports require IBMS_TEST_DB.', 1;

        DECLARE @first_day date = CONVERT(date, @month_start, 23);
        DECLARE @next_month date = DATEADD(month, 1, @first_day);

        -- HU-Out stores sent_at in UTC. Convert Sri Lanka midnight
        -- to UTC before filtering so late-evening shipments land correctly.
        DECLARE @utc_start datetime2(3) =
          DATEADD(minute, -330, CONVERT(datetime2(3), @first_day));

        DECLARE @utc_end datetime2(3) =
          DATEADD(minute, -330, CONVERT(datetime2(3), @next_month));

        ;WITH CalendarDays AS (
          SELECT @first_day AS report_day

          UNION ALL

          SELECT DATEADD(day, 1, report_day)
          FROM CalendarDays
          WHERE DATEADD(day, 1, report_day) < @next_month
        ),
        DailySent AS (
          SELECT
            CONVERT(date, DATEADD(minute, 330, b.sent_at)) AS report_day,
            COUNT_BIG(*) AS cartons,
            COUNT(DISTINCT b.batch_id) AS batches,
            SUM(CONVERT(bigint, i.pieces)) AS pieces
          FROM dbo.hu_out_batches AS b
          INNER JOIN dbo.hu_out_items AS i
            ON i.batch_id = b.batch_id
          WHERE b.batch_status = 'SENT'
            AND b.sent_at >= @utc_start
            AND b.sent_at < @utc_end
          GROUP BY CONVERT(date, DATEADD(minute, 330, b.sent_at))
        )
        SELECT
          CONVERT(char(10), d.report_day, 23) AS sent_date,
          COALESCE(s.cartons, 0) AS cartons,
          COALESCE(s.batches, 0) AS batches,
          COALESCE(s.pieces, 0) AS pieces
        FROM CalendarDays AS d
        LEFT JOIN DailySent AS s ON s.report_day = d.report_day
        ORDER BY d.report_day
        OPTION (MAXRECURSION 31);
      `);

    const days = result.recordset.map((row) => ({
      date: row.sent_date,
      cartons: Number(row.cartons),
      batches: Number(row.batches),
      pieces: Number(row.pieces),
    }));

    const totals = { cartons: 0, batches: 0, pieces: 0 };

    for (const day of days) {
      totals.cartons += day.cartons;
      totals.batches += day.batches;
      totals.pieces += day.pieces;
    }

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
