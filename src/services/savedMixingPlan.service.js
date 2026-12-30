import {
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";

import { connectDB, sql } from "../config/db.js";

// Restarting the backend invalidates unsaved preview tickets.
// Plans already saved in SQL Server can still be opened by Plan ID.
const previewKey = randomBytes(32);

const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// connectDB() selects the database configured by DB_DATABASE.
// This check runs inside that database for both save and open.
// Fresh installations have the marker created by Setup_IBMS_Vavuniya.sql.
const checkPlanDatabaseSql = `
  IF DB_NAME() NOT IN (N'IBMS_TEST_DB', N'IBMS_TEST_DB_2')
     AND NOT EXISTS (
       SELECT 1
       FROM sys.extended_properties
       WHERE class = 0
         AND name = N'IBMS.Installation'
         AND CONVERT(nvarchar(32), value) = N'IBMS'
     )
  BEGIN
    THROW 51000, 'An installed IBMS database is required.', 1;
  END;
`;

function planError(message, statusCode) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function signature(payload) {
  return createHmac("sha256", previewKey).update(payload).digest("base64url");
}

export function makePlanPreview(rows, transfers, baseline) {
  const planId = randomUUID();
  const generatedAt = new Date().toISOString();

  const snapshot = {
    formatVersion: 2,
    baseline,
    planId,
    generatedAt,
    data: rows,
    transfers,
  };

  const payload = Buffer.from(JSON.stringify(snapshot)).toString("base64url");

  return {
    status: "success",
    planId,
    generatedAt,
    data: rows,
    previewTicket: `${payload}.${signature(payload)}`,
  };
}

function readTicket(ticket) {
  if (typeof ticket !== "string") {
    throw planError("Preview the selected moves before saving.", 400);
  }

  const parts = ticket.split(".");

  if (parts.length !== 2) {
    throw planError("Invalid preview. Preview the moves again.", 400);
  }

  const [payload, suppliedSignature] = parts;
  const expected = Buffer.from(signature(payload));
  const supplied = Buffer.from(suppliedSignature);

  if (
    supplied.length !== expected.length ||
    !timingSafeEqual(supplied, expected)
  ) {
    throw planError(
      "The preview is no longer valid. Preview the selected moves again.",
      409,
    );
  }

  return Buffer.from(payload, "base64url").toString("utf8");
}

function presentPlan(record) {
  const snapshot = JSON.parse(record.snapshot_json);

  return {
    status: "success",
    planId: snapshot.planId,
    planStatus: record.plan_status,
    savedAt: record.saved_at,
    completedAt: record.completed_at,
    generatedAt: snapshot.generatedAt,
    data: snapshot.data,
  };
}

export async function savePlan(ticket) {
  const json = readTicket(ticket);
  const snapshot = JSON.parse(json);
  const pool = await connectDB();

  // Repeated or concurrent saves of the same preview use the same Plan ID.
  const result = await pool
    .request()
    .input("plan_id", sql.UniqueIdentifier, snapshot.planId)
    .input("snapshot", sql.NVarChar(sql.MAX), json).query(`
      SET XACT_ABORT ON;

      ${checkPlanDatabaseSql}

      BEGIN TRY
        BEGIN TRANSACTION;

        IF NOT EXISTS (
          SELECT 1
          FROM dbo.mixing_plans WITH (UPDLOCK, HOLDLOCK)
          WHERE plan_id = @plan_id
        )
        BEGIN
          INSERT INTO dbo.mixing_plans (
            plan_id,
            snapshot_json
          )
          VALUES (
            @plan_id,
            @snapshot
          );
        END;

        COMMIT TRANSACTION;
      END TRY
      BEGIN CATCH
        IF XACT_STATE() <> 0
          ROLLBACK TRANSACTION;

        THROW;
      END CATCH;

      SELECT
        saved_at,
        completed_at,
        plan_status,
        snapshot_json
      FROM dbo.mixing_plans
      WHERE plan_id = @plan_id;
    `);

  return presentPlan(result.recordset[0]);
}

export async function openPlan(value) {
  const planId = String(value ?? "").trim();

  if (!uuidPattern.test(planId)) {
    throw planError("Enter the complete Plan ID printed on the sheet.", 400);
  }

  const pool = await connectDB();

  const result = await pool
    .request()
    .input("plan_id", sql.UniqueIdentifier, planId).query(`
      ${checkPlanDatabaseSql}

      SELECT
        saved_at,
        completed_at,
        plan_status,
        snapshot_json
      FROM dbo.mixing_plans
      WHERE plan_id = @plan_id;
    `);

  if (!result.recordset.length) {
    throw planError("No saved mixing plan was found with that Plan ID.", 404);
  }

  return presentPlan(result.recordset[0]);
}
