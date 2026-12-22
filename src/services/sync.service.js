import { connectDB } from "../config/db.js";
import { SOURCES } from "../config/sources.js";
import {
  getSourceStatus,
  replaceSourceData,
} from "../repositories/source.repository.js";
import { readSource } from "./excel.service.js";
import { revalidateReviewHU } from "./huRevalidation.service.js";

let syncing = false;

function syncError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

async function revalidatePendingHUs() {
  const summary = {
    checked: 0,
    activated: 0,
    stillInReview: 0,
    skippedOrBlocked: 0,
    failed: 0,
  };

  const pool = await connectDB();
  const result = await pool.request().query(`
    SELECT handling_unit_id
    FROM dbo.hu_stock
    WHERE status = 'PENDING_REVIEW'
    ORDER BY id;
  `);

  // Each HU uses the same transaction and checks as the manual button.
  // Process them sequentially to limit database load.
  for (const row of result.recordset) {
    const hu = row.handling_unit_id;
    summary.checked += 1;

    try {
      const outcome = await revalidateReviewHU(hu);

      if (outcome.activated) {
        summary.activated += 1;
      } else {
        summary.stillInReview += 1;
      }
    } catch (error) {
      // Existing service responses include missing MES data, a status
      // change, prior mixing, and contents requiring manual review.
      if (error.statusCode === 404 || error.statusCode === 409) {
        summary.skippedOrBlocked += 1;
        console.warn(`[AutoRevalidate] ${hu}: ${error.message}`);
      } else {
        summary.failed += 1;
        console.error(`[AutoRevalidate] ${hu}: ${error.message}`);
      }
    }
  }

  return summary;
}

export async function syncSources(sourceKey = "all", beforeSave) {
  if (syncing) {
    throw syncError(409, "Synchronization is already running");
  }

  const keys =
    sourceKey === "all"
      ? Object.keys(SOURCES)
      : Array.isArray(sourceKey)
        ? [...new Set(sourceKey)]
        : [sourceKey];

  if (keys.length === 0 || keys.some((key) => !Object.hasOwn(SOURCES, key))) {
    throw syncError(400, "Invalid source");
  }

  syncing = true;

  try {
    const datasets = [];

    for (const key of keys) {
      console.log(`Reading ${SOURCES[key].fileName}...`);
      const records = await readSource(key);
      datasets.push({ sourceKey: key, records });
    }

    // The scheduled job checks that the workbooks stayed stable
    // while they were being read.
    if (beforeSave) {
      await beforeSave();
    }

    // This repository function commits all selected sources together.
    // If it throws, execution never reaches HU revalidation.
    await replaceSourceData(datasets);

    const sources = datasets.map(({ sourceKey: key, records }) => ({
      source: key,
      fileName: SOURCES[key].fileName,
      importedRows: records.length,
    }));

    console.table(sources);

    let revalidation;

    try {
      const summary = await revalidatePendingHUs();

      revalidation = {
        status: summary.failed > 0 ? "partial" : "completed",
        ...summary,
      };

      console.log("[AutoRevalidate]", revalidation);
    } catch (error) {
      // The source transaction already committed. Report the
      // revalidation failure separately from the successful import.
      console.error("[AutoRevalidate] Could not complete:", error.message);

      revalidation = {
        status: "failed",
        message: "Sources imported, but automatic HU revalidation failed.",
      };
    }

    return {
      status: "success",
      totalImported: sources.reduce(
        (total, source) => total + source.importedRows,
        0,
      ),
      sources,
      revalidation,
      completedAt: new Date().toISOString(),
    };
  } finally {
    syncing = false;
  }
}

export async function getSyncStatus() {
  return {
    syncing,
    sources: await getSourceStatus(),
  };
}
