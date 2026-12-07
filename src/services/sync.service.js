import { SOURCES } from "../config/sources.js";
import { readSource } from "./excel.service.js";

import {
  replaceSourceData,
  getSourceStatus,
} from "../repositories/source.repository.js";

let syncing = false;

export async function syncSources(sourceKey = "all") {
  if (syncing) {
    const error = new Error(
      "Synchronization is already running"
    );

    error.statusCode = 409;
    throw error;
  }

  if (
    sourceKey !== "all" &&
    !Object.hasOwn(SOURCES, sourceKey)
  ) {
    const error = new Error("Invalid source");

    error.statusCode = 400;
    throw error;
  }

  syncing = true;

  try {
    const keys =
      sourceKey === "all"
        ? Object.keys(SOURCES)
        : [sourceKey];

    const datasets = [];

    // Read and validate all selected files first
    for (const key of keys) {
      console.log(`Reading ${SOURCES[key].fileName}...`);

      const records = await readSource(key);

      datasets.push({
        sourceKey: key,
        records,
      });
    }

    // Save validated records in one transaction
    await replaceSourceData(datasets);

    const results = datasets.map(
      ({ sourceKey, records }) => ({
        source: sourceKey,
        fileName: SOURCES[sourceKey].fileName,
        importedRows: records.length,
      })
    );

    console.table(results);

    return {
      status: "success",
      totalImported: results.reduce(
        (total, item) => total + item.importedRows,
        0
      ),
      sources: results,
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