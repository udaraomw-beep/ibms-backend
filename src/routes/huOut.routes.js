import express from "express";
import { connectDB, sql } from "../config/db.js";

const router = express.Router();

const huPattern = /^\d{20}$/;
const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function validHU(value) {
  return typeof value === "string" && huPattern.test(value);
}

function validId(value) {
  return typeof value === "string" && uuidPattern.test(value);
}

function deskError(message) {
  return Object.assign(new Error(message), { deskConflict: true });
}

function sendError(res, error) {
  if (error.deskConflict) {
    return res.status(409).json({
      status: "error",
      code: "DESK_SCAN_REQUIRED",
      message: error.message,
    });
  }

  const code = Number(error.number ?? error.originalError?.info?.number);

  if (code === 51712 || code === 51715) {
    return res.status(403).json({
      status: "error",
      code,
      message: error.message,
    });
  }

  if (code === 54401) {
    return res.status(409).json({
      status: "error",
      code,
      message:
        "Carton contents do not match the queued pieces. Refresh the queue and review the carton.",
    });
  }

  const known =
    (code >= 54000 && code <= 54011) ||
    (code >= 54100 && code <= 54108) ||
    (code >= 54200 && code <= 54204) ||
    (code >= 54300 && code <= 54303);

  if (!known) {
    console.error("HU-Out failed:", error);
    return res.status(500).json({
      status: "error",
      message: "HU-Out could not verify the operation. Refresh the queue.",
    });
  }

  let status = 409;

  if ([54000, 54100, 54200, 54300].includes(code)) status = 403;
  if ([54003, 54102, 54201, 54301].includes(code)) status = 400;
  if ([54004, 54007].includes(code)) status = 404;
  if ([54002, 54103].includes(code)) status = 503;

  return res.status(status).json({
    status: "error",
    code,
    message: error.message,
  });
}

function firstRow(result) {
  const row = result.recordset?.[0];

  if (!row) {
    throw new Error("HU-Out procedure returned no result.");
  }

  return row;
}

// Verify the active connection against the database selected in .env.
router.use(async (_req, res, next) => {
  res.set("Cache-Control", "no-store");

  const expectedDatabase = process.env.DB_DATABASE?.trim();

  if (!expectedDatabase || expectedDatabase.length > 128) {
    return res.status(503).json({
      status: "error",
      message:
        "Set DB_DATABASE to the IBMS database name in backend/.env and restart the backend.",
    });
  }

  try {
    const pool = await connectDB();

    const result = await pool
      .request()
      .input("expectedDatabase", sql.NVarChar(128), expectedDatabase).query(`
        SELECT
          DB_NAME() AS actual_database,
          CASE WHEN DB_NAME() = @expectedDatabase THEN 1 ELSE 0 END AS matches;
      `);

    const connection = firstRow(result);

    if (connection.matches !== 1) {
      console.error("HU-Out database mismatch:", {
        configured: expectedDatabase,
        connected: connection.actual_database,
      });

      return res.status(503).json({
        status: "error",
        message:
          "The connected database differs from DB_DATABASE. Check backend/.env and restart the backend.",
      });
    }

    res.locals.huOutPool = pool;
  } catch (error) {
    console.error("HU-Out database check failed:", error);

    return res.status(503).json({
      status: "error",
      message:
        "HU-Out could not connect to the configured database. Check the backend connection settings.",
    });
  }

  return next();
});

// requireAuth in index.js supplies req.user from the signed-in session.
function requireActor(req, res, next) {
  const id = Number(req.user?.id);

  if (!Number.isInteger(id) || id < 1 || id > 2147483647) {
    return res.status(401).json({
      status: "error",
      message: "Please sign in before using HU-Out.",
    });
  }

  return next();
}

async function inTransaction(pool, action) {
  const transaction = pool.transaction();
  let rolledBack = false;

  transaction.on("rollback", () => {
    rolledBack = true;
  });

  await transaction.begin();

  try {
    const result = await action(transaction);
    await transaction.commit();
    return result;
  } catch (error) {
    if (!rolledBack) {
      try {
        await transaction.rollback();
      } catch (rollbackError) {
        console.error("HU-Out rollback:", rollbackError);
      }
    }

    throw error;
  }
}

// HU-In and HU-Out use the same working-day desk resolver.
async function readDesk(transaction) {
  const result = await transaction.request().query(`
    DECLARE @desk TABLE (
      id int,
      location_name nvarchar(100),
      qr_value nvarchar(200),
      is_active bit
    );

    INSERT INTO @desk
    EXEC dbo.resolve_hu_in_desk @qrValue = N'DESK-01';

    SELECT
      d.id,
      d.qr_value AS qrValue,
      d.location_name AS locationName,
      CONVERT(char(10), n.last_work_date, 23) AS workDate
    FROM @desk AS d
    JOIN dbo.desk_workday_number AS n ON n.desk_id = d.id
    WHERE d.is_active = 1
      AND n.last_work_date IS NOT NULL;
  `);

  const desk = result.recordset?.[0];

  if (!desk) {
    throw deskError(
      "DESK-01 is inactive or its working-day numbering is missing.",
    );
  }

  return desk;
}

router.get("/queue", async (_req, res) => {
  try {
    const result = await res.locals.huOutPool.request().query(`
      SELECT
        b.batch_id,
        i.queue_entry_id,
        i.handling_unit_id,
        i.pieces,
        i.fill_percentage,
        i.desk_location_name,
        i.hu_out_desk_location_id,
        i.hu_out_desk_location_name,
        i.scanned_at
      FROM dbo.hu_out_batches AS b
      JOIN dbo.hu_out_items AS i ON i.batch_id = b.batch_id
      WHERE b.batch_status = 'OPEN'
      ORDER BY i.scanned_at DESC, i.hu_stock_id DESC;
    `);

    return res.json({ status: "success", data: result.recordset });
  } catch (error) {
    return sendError(res, error);
  }
});

router.post("/desk", async (req, res) => {
  const qrValue = req.body?.qrValue;

  if (typeof qrValue !== "string" || qrValue.trim() !== "DESK-01") {
    return res.status(400).json({
      status: "error",
      message: "Scan the DESK-01 QR.",
    });
  }

  try {
    const desk = await inTransaction(res.locals.huOutPool, readDesk);
    return res.json({ status: "success", data: desk });
  } catch (error) {
    return sendError(res, error);
  }
});

async function scanAtDesk(pool, deskSelection, actorId, executeScan) {
  if (
    deskSelection?.qrValue !== "DESK-01" ||
    typeof deskSelection.workDate !== "string" ||
    typeof deskSelection.locationName !== "string"
  ) {
    throw deskError("Scan DESK-01 before scanning a carton.");
  }

  return inTransaction(pool, async (transaction) => {
    const desk = await readDesk(transaction);

    if (
      desk.workDate !== deskSelection.workDate ||
      desk.locationName !== deskSelection.locationName
    ) {
      throw deskError("The working-day location changed. Scan DESK-01 again.");
    }

    // A mixed-carton scan can resolve to a different destination HU from
    // the first sticker. Identify the actual new entry under the queue lock.
    const before = await transaction.request().query(`
      DECLARE @lockResult int;

      EXEC @lockResult = sys.sp_getapplock
        @Resource = N'IBMS_MIXING_OPERATION',
        @LockMode = 'Shared',
        @LockOwner = 'Transaction',
        @LockTimeout = 10000;

      IF @lockResult < 0
        THROW 54002, 'Mixing is busy. Retry the scan.', 1;

      EXEC @lockResult = sys.sp_getapplock
        @Resource = N'IBMS_HU_OUT_QUEUE',
        @LockMode = 'Exclusive',
        @LockOwner = 'Transaction',
        @LockTimeout = 10000;

      IF @lockResult < 0
        THROW 54002, 'The outgoing queue is busy. Retry the scan.', 1;

      SELECT i.queue_entry_id
      FROM dbo.hu_out_items AS i
      JOIN dbo.hu_out_batches AS b ON b.batch_id = i.batch_id
      WHERE b.batch_status = 'OPEN';
    `);

    const row = firstRow(await executeScan(transaction.request()));

    if (row.scan_result === "ADDED") {
      const existingEntries = before.recordset.map(
        (item) => item.queue_entry_id,
      );

      await transaction
        .request()
        .input("actorId", sql.Int, actorId)
        .input("batch", sql.UniqueIdentifier, row.batch_id)
        .input(
          "existingEntries",
          sql.NVarChar(sql.MAX),
          JSON.stringify(existingEntries),
        )
        .input("deskId", sql.Int, desk.id)
        .input("deskName", sql.NVarChar(100), desk.locationName).query(`
          DECLARE @added TABLE (entry_id uniqueidentifier NOT NULL);

          UPDATE i
          SET
            hu_out_desk_location_id = @deskId,
            hu_out_desk_location_name = @deskName
          OUTPUT inserted.queue_entry_id INTO @added (entry_id)
          FROM dbo.hu_out_items AS i
          WHERE i.batch_id = @batch
            AND NOT EXISTS (
              SELECT 1
              FROM OPENJSON(@existingEntries) AS previous
              WHERE CONVERT(uniqueidentifier, previous.value) = i.queue_entry_id
            );

          IF (SELECT COUNT(*) FROM @added) <> 1
            THROW 54501, 'Could not identify one newly queued carton.', 1;

          DECLARE @entry uniqueidentifier = (SELECT entry_id FROM @added);

          EXEC dbo.usp_ibms_record_hu_out_queued
            @actor_user_id = @actorId,
            @batch_id = @batch,
            @queue_entry_id = @entry;
        `);

      row.hu_out_desk_location_id = desk.id;
      row.hu_out_desk_location_name = desk.locationName;
    }

    return row;
  });
}

router.post("/resolve", requireActor, async (req, res) => {
  const { labels, chosenHU = null, desk } = req.body ?? {};

  if (
    !Array.isArray(labels) ||
    labels.length === 0 ||
    !labels.every(validHU) ||
    (chosenHU !== null && !validHU(chosenHU))
  ) {
    return res.status(400).json({
      status: "error",
      message: "Scan a complete 20-digit HU label.",
    });
  }

  try {
    const row = await scanAtDesk(
      res.locals.huOutPool,
      desk,
      req.user.id,
      (request) =>
        request
          .input(
            "labels",
            sql.NVarChar(sql.MAX),
            JSON.stringify([...new Set(labels)]),
          )
          .input("chosen_hu", sql.VarChar(30), chosenHU)
          .execute("dbo.usp_hu_out_resolve_labels"),
    );

    if (row.scan_result === "WAITING") {
      const options = JSON.parse(row.complete_options || "[]");

      return res.json({
        status: "success",
        data: {
          scan_result: "WAITING",
          message: row.message,
          completeOptions: options.map((option) => option.hu),
        },
      });
    }

    return res.json({ status: "success", data: row });
  } catch (error) {
    return sendError(res, error);
  }
});

router.post("/scan", requireActor, async (req, res) => {
  const { labels, desk } = req.body ?? {};
  const hu = typeof req.body?.hu === "string" ? req.body.hu.trim() : "";

  if (!validHU(hu)) {
    return res.status(400).json({
      status: "error",
      code: 54003,
      message: "Scan the complete 20-digit HU number.",
    });
  }

  if (
    labels !== undefined &&
    (!Array.isArray(labels) || labels[0] !== hu || !labels.every(validHU))
  ) {
    return res.status(400).json({
      status: "error",
      code: 54201,
      message: "Scan the destination HU first when using this endpoint.",
    });
  }

  try {
    const row = await scanAtDesk(
      res.locals.huOutPool,
      desk,
      req.user.id,
      (request) =>
        request
          .input("hu", sql.VarChar(30), hu)
          .input(
            "labels",
            sql.NVarChar(sql.MAX),
            labels === undefined ? null : JSON.stringify([...new Set(labels)]),
          )
          .execute("dbo.usp_hu_out_scan_carton"),
    );

    return res.json({ status: "success", data: row });
  } catch (error) {
    return sendError(res, error);
  }
});

router.post("/return", requireActor, async (req, res) => {
  const { hu, batchId, queueEntryId } = req.body ?? {};

  if (!validHU(hu) || !validId(batchId) || !validId(queueEntryId)) {
    return res.status(400).json({
      status: "error",
      message: "Refresh the queue and select the carton to return.",
    });
  }

  try {
    const result = await res.locals.huOutPool
      .request()
      .input("hu", sql.VarChar(30), hu)
      .input("batch_id", sql.UniqueIdentifier, batchId)
      .input("queue_entry_id", sql.UniqueIdentifier, queueEntryId)
      .input("actor_user_id", sql.Int, req.user.id)
      .execute("dbo.usp_ibms_return_queued_hu_with_activity");

    return res.json({ status: "success", data: firstRow(result) });
  } catch (error) {
    return sendError(res, error);
  }
});

router.post("/send", async (req, res) => {
  const { batchId, expectedCount } = req.body ?? {};
  const actorId = Number(req.user?.id);

  if (!Number.isInteger(actorId) || actorId < 1 || actorId > 2147483647) {
    return res.status(401).json({
      status: "error",
      message: "Please sign in before sending stock.",
    });
  }

  if (
    !validId(batchId) ||
    !Number.isInteger(expectedCount) ||
    expectedCount < 1 ||
    expectedCount > 2147483647
  ) {
    return res.status(400).json({
      status: "error",
      message: "Refresh and review the batch before sending.",
    });
  }

  try {
    const result = await res.locals.huOutPool
      .request()
      .input("batch_id", sql.UniqueIdentifier, batchId)
      .input("expected_count", sql.Int, expectedCount)
      .input("actor_user_id", sql.Int, actorId)
      .execute("dbo.usp_ibms_send_stock_with_activity");

    return res.json({ status: "success", data: firstRow(result) });
  } catch (error) {
    const code = Number(error.number ?? error.originalError?.info?.number);

    if (code === 51505) {
      return res.status(403).json({
        status: "error",
        code,
        message: "An active account is required to send stock.",
      });
    }

    return sendError(res, error);
  }
});

router.get("/sent-carton-contents", async (req, res) => {
  const batchId = String(req.query.batchId ?? "").trim();
  const hu = String(req.query.hu ?? "").trim();

  if (!validId(batchId) || !validHU(hu)) {
    return res.status(400).json({
      status: "error",
      message: "Select a sent carton from Stock Sent History.",
    });
  }

  try {
    const result = await res.locals.huOutPool
      .request()
      .input("batch_id", sql.UniqueIdentifier, batchId)
      .input("hu", sql.VarChar(30), hu).query(`
        SELECT
          item.handling_unit_id AS carton_hu,
          item.batch_id,
          item.pieces AS carton_pieces,
          item.desk_location_name,
          item.hu_out_desk_location_name,
          saved.origin_hu,
          saved.production_order,
          saved.sku,
          saved.pieces AS line_pieces
        FROM dbo.hu_out_items AS item
        JOIN dbo.hu_out_batches AS batch
          ON batch.batch_id = item.batch_id
        LEFT JOIN dbo.hu_out_sent_contents AS saved
          ON saved.batch_id = item.batch_id
         AND saved.carton_stock_id = item.hu_stock_id
        WHERE item.batch_id = @batch_id
          AND item.handling_unit_id = @hu
          AND batch.batch_status = 'SENT'
        ORDER BY
          CASE WHEN saved.origin_hu = item.handling_unit_id THEN 0 ELSE 1 END,
          saved.origin_hu;
      `);

    const rows = result.recordset;

    if (!rows.length) {
      return res.status(404).json({
        status: "error",
        message: "This carton was not found in the selected sent batch.",
      });
    }

    const first = rows[0];

    return res.json({
      status: "success",
      data: {
        cartonHU: first.carton_hu,
        batchId: first.batch_id,
        pieces: first.carton_pieces,
        huInLocation: first.desk_location_name,
        huOutLocation: first.hu_out_desk_location_name,
        lines: rows
          .filter((row) => row.origin_hu !== null)
          .map((row) => ({
            originHU: row.origin_hu,
            po: row.production_order,
            sku: row.sku,
            pieces: row.line_pieces,
          })),
      },
    });
  } catch (error) {
    return sendError(res, error);
  }
});

router.get("/daily-report", async (req, res) => {
  const day = String(req.query.date ?? "").trim();

  if (!/^20\d{2}-\d{2}-\d{2}$/.test(day)) {
    return res.status(400).json({
      status: "error",
      message: "Select a valid report date.",
    });
  }

  const parsed = new Date(`${day}T00:00:00Z`);

  if (
    Number.isNaN(parsed.getTime()) ||
    parsed.toISOString().slice(0, 10) !== day
  ) {
    return res.status(400).json({
      status: "error",
      message: "Select a valid calendar date.",
    });
  }

  try {
    const result = await res.locals.huOutPool
      .request()
      .input("day", sql.VarChar(10), day).query(`
        DECLARE @local_day date = CONVERT(date, @day, 23);
        DECLARE @start_utc datetime2(3) =
          DATEADD(minute, -330, CONVERT(datetime2(3), @local_day));
        DECLARE @end_utc datetime2(3) = DATEADD(day, 1, @start_utc);

        SELECT
          b.batch_id,
          CONVERT(char(8), DATEADD(minute, 330, b.sent_at), 108) AS sent_time,
          i.handling_unit_id AS carton_hu,
          i.pieces AS carton_pieces,
          i.desk_location_name,
          i.hu_out_desk_location_name,
          i.fill_percentage,
          stock.stock_segment AS report_segment,
          stock.gsp AS report_gsp,
          stock.tpp AS report_tpp,
          stock.shipping_method AS report_shipping,
          d.origin_hu,
          d.production_order,
          d.sku,
          d.pieces AS line_pieces
        FROM dbo.hu_out_batches AS b
        JOIN dbo.hu_out_items AS i ON i.batch_id = b.batch_id
        LEFT JOIN dbo.hu_stock AS stock ON stock.id = i.hu_stock_id
        LEFT JOIN dbo.hu_out_sent_contents AS d
          ON d.batch_id = i.batch_id
         AND d.carton_stock_id = i.hu_stock_id
        WHERE b.batch_status = 'SENT'
          AND b.sent_at >= @start_utc
          AND b.sent_at < @end_utc
        ORDER BY
          b.sent_at,
          b.batch_id,
          i.handling_unit_id,
          CASE WHEN d.origin_hu = i.handling_unit_id THEN 0 ELSE 1 END,
          d.origin_hu;
      `);

    const byCarton = new Map();
    const batches = new Set();
    let totalPieces = 0;
    let contentLines = 0;

    for (const row of result.recordset) {
      const key = `${row.batch_id}/${row.carton_hu}`;
      let carton = byCarton.get(key);

      if (!carton) {
        carton = {
          batchId: row.batch_id,
          sentTime: row.sent_time,
          hu: row.carton_hu,
          pieces: Number(row.carton_pieces),
          huInLocation: row.desk_location_name,
          huOutLocation: row.hu_out_desk_location_name,
          fill: Number(row.fill_percentage),
          segment: row.report_segment,
          gsp: row.report_gsp,
          tpp: row.report_tpp,
          shipping: row.report_shipping,
          lines: [],
        };

        byCarton.set(key, carton);
        batches.add(carton.batchId);
        totalPieces += carton.pieces;
      }

      if (row.origin_hu !== null) {
        carton.lines.push({
          hu: row.origin_hu,
          po: row.production_order,
          sku: row.sku,
          pieces: Number(row.line_pieces),
        });

        contentLines += 1;
      }
    }

    return res.json({
      status: "success",
      date: day,
      summary: {
        cartons: byCarton.size,
        batches: batches.size,
        pieces: totalPieces,
        contentLines,
      },
      cartons: [...byCarton.values()],
    });
  } catch (error) {
    return sendError(res, error);
  }
});

export default router;
