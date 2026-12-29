import express from "express";
import { connectDB, sql } from "../config/db.js";

const router = express.Router();
const DESK_QR = "DESK-01";
const MAX_SQL_INT = 2147483647;

router.use((req, res, next) => {
  res.set("Cache-Control", "no-store");

  if (process.env.DB_DATABASE?.trim().toUpperCase() !== "IBMS_TEST_DB") {
    return res.status(403).json({
      status: "error",
      message: "Desk numbering settings require IBMS_TEST_DB.",
    });
  }

  next();
});

function isCalendarDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }

  const date = new Date(`${value}T00:00:00.000Z`);

  return (
    Number.isFinite(date.getTime()) &&
    date.toISOString().slice(0, 10) === value &&
    !value.startsWith("0000")
  );
}

function parseSettings(body) {
  const prefix = typeof body?.prefix === "string" ? body.prefix.trim() : "";

  if (!prefix || prefix.length > 80 || /[\u0000-\u001f\u007f]/.test(prefix)) {
    return {
      error: "Enter a single-line location prefix of 1 to 80 characters.",
    };
  }

  const raw = body?.startingNumber;
  const startingNumber =
    typeof raw === "string" && /^\d+$/.test(raw.trim())
      ? Number(raw.trim())
      : raw;

  if (
    !Number.isInteger(startingNumber) ||
    startingNumber < 1 ||
    startingNumber > MAX_SQL_INT
  ) {
    return {
      error: "Enter a whole starting number between 1 and 2147483647.",
    };
  }

  if (!isCalendarDate(body?.startDate)) {
    return { error: "Enter a valid start date in YYYY-MM-DD format." };
  }

  return { prefix, startingNumber, startDate: body.startDate };
}

function formatSettings(row) {
  return {
    deskId: row.desk_id,
    qrValue: row.qr_value,
    currentLocationName: row.current_location_name,
    current: {
      prefix: row.location_prefix,
      startingNumber: row.starting_number,
      startDate: row.effective_from,
      lastWorkDate: row.last_work_date,
      lastNumber: row.last_number,
    },
    pending:
      row.pending_effective_from == null
        ? null
        : {
            prefix: row.pending_prefix,
            startingNumber: row.pending_starting_number,
            startDate: row.pending_effective_from,
          },
  };
}

function sendError(res, error) {
  const code = Number(error.number ?? error.originalError?.info?.number);

  const statusByCode = {
    51403: 400,
    51404: 400,
    51405: 400,
    51406: 404,
    51407: 400,
    51408: 409,
    51410: 409,
  };

  if (statusByCode[code]) {
    return res.status(statusByCode[code]).json({
      status: "error",
      code,
      message: error.originalError?.info?.message || error.message,
    });
  }

  console.error("Desk numbering settings failed:", error);

  return res.status(500).json({
    status: "error",
    message:
      "Could not complete the desk settings request. Refresh and try again.",
  });
}

router.get("/desk-numbering", async (req, res) => {
  try {
    const pool = await connectDB();
    const result = await pool
      .request()
      .input("qr_value", sql.NVarChar(200), DESK_QR)
      .execute("dbo.get_desk_numbering_settings");

    const row = result.recordset?.[0];

    if (!row) {
      return res.status(404).json({
        status: "error",
        message: "Working-day numbering is unavailable for DESK-01.",
      });
    }

    return res.json({ status: "success", data: formatSettings(row) });
  } catch (error) {
    return sendError(res, error);
  }
});

router.put("/desk-numbering", async (req, res) => {
  const settings = parseSettings(req.body);

  if (settings.error) {
    return res.status(400).json({ status: "error", message: settings.error });
  }

  try {
    const pool = await connectDB();

    await pool
      .request()
      .input("qr", sql.NVarChar(200), DESK_QR)
      .input("prefix", sql.NVarChar(80), settings.prefix)
      .input("number", sql.Int, settings.startingNumber)
      .input("dateText", sql.VarChar(10), settings.startDate).query(`
        DECLARE @startDate date = CONVERT(date, @dateText, 23);

        EXEC dbo.save_desk_numbering_settings
          @qr_value = @qr,
          @location_prefix = @prefix,
          @starting_number = @number,
          @effective_from = @startDate;
      `);

    return res.json({
      status: "success",
      message: `Settings saved for the first desk scan on or after ${settings.startDate}.`,
      data: { qrValue: DESK_QR, pending: settings },
    });
  } catch (error) {
    return sendError(res, error);
  }
});

// Receives the saved pending values that the operator saw on screen.
router.post("/desk-numbering/cancel", async (req, res) => {
  const expected = parseSettings(req.body);

  if (expected.error) {
    return res.status(400).json({
      status: "error",
      message: "Refresh Settings and select the scheduled change again.",
    });
  }

  try {
    const pool = await connectDB();

    await pool
      .request()
      .input("qr", sql.NVarChar(200), DESK_QR)
      .input("prefix", sql.NVarChar(80), expected.prefix)
      .input("number", sql.Int, expected.startingNumber)
      .input("dateText", sql.VarChar(10), expected.startDate).query(`
        SET NOCOUNT ON;
        SET XACT_ABORT ON;

        BEGIN TRY
          BEGIN TRANSACTION;

          DECLARE @deskId int;

          -- Use the same desk lock as saving settings and scanning the QR.
          SELECT @deskId = id
          FROM dbo.desk_locations WITH (UPDLOCK, HOLDLOCK)
          WHERE qr_value = @qr AND is_active = 1;

          IF @deskId IS NULL
            THROW 51406, 'DESK-01 is missing or inactive.', 1;

          DELETE FROM dbo.desk_numbering_pending
          WHERE desk_id = @deskId
            AND location_prefix COLLATE Latin1_General_100_BIN2 = @prefix
            AND starting_number = @number
            AND effective_from = CONVERT(date, @dateText, 23);

          IF @@ROWCOUNT <> 1
            THROW 51410, 'This schedule has changed, was cancelled, or is already active. Refresh Settings to see the current values.', 1;

          COMMIT TRANSACTION;
        END TRY
        BEGIN CATCH
          IF XACT_STATE() <> 0 ROLLBACK TRANSACTION;
          THROW;
        END CATCH;
      `);

    return res.json({
      status: "success",
      message: "Scheduled change cancelled. Current desk numbering continues.",
      data: { qrValue: DESK_QR, pending: null },
    });
  } catch (error) {
    return sendError(res, error);
  }
});

export default router;
