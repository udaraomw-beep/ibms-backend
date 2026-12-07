
import "dotenv/config";
import fs from "node:fs/promises";
import path from "node:path";

import { SOURCES } from "../config/sources.js";
import { syncSources } from "../services/sync.service.js";

// Source folder location
const sourceFolder = path.resolve(
  process.env.SOURCE_FOLDER || "../source-files"
);

// Synchronization interval
const configuredInterval = Number(
  process.env.SYNC_INTERVAL_MS || 60000
);

const interval =
  Number.isSafeInteger(configuredInterval) &&
  configuredInterval >= 5000
    ? configuredInterval
    : 60000;

// Track observed and successfully imported file versions
const observedFiles = new Map();
const importedFiles = new Map();

let timer = null;
let activeCheck = null;
let running = false;

// Identify the current file version
async function getFileVersion(filePath) {
  const stats = await fs.stat(filePath);

  if (!stats.isFile()) {
    throw new Error("Source path is not a file");
  }

  return `${stats.size}:${stats.mtimeMs}`;
}

// Check and synchronize changed source files
async function checkSourceFiles() {
  for (const [sourceKey, source] of Object.entries(SOURCES)) {
    if (!running) break;

    const filePath = path.join(
      sourceFolder,
      source.fileName
    );

    try {
      const currentVersion =
        await getFileVersion(filePath);

      const previousVersion =
        observedFiles.get(sourceKey);

      observedFiles.set(
        sourceKey,
        currentVersion
      );

      // Require two consecutive unchanged observations
      if (previousVersion !== currentVersion) {
        console.log(
          `[AutoSync] Observed ${source.fileName}. Waiting for stability.`
        );

        continue;
      }

      // Skip files already imported by this job
      if (
        importedFiles.get(sourceKey) === currentVersion
      ) {
        continue;
      }

      console.log(
        `[AutoSync] Synchronizing ${source.fileName}...`
      );

      const result = await syncSources(sourceKey);

      // Check whether the file changed during import
      const latestVersion =
        await getFileVersion(filePath);

      if (latestVersion === currentVersion) {
        importedFiles.set(
          sourceKey,
          currentVersion
        );

        console.log(
          `[AutoSync] ${source.fileName}: ${result.totalImported} records imported.`
        );
      } else {
        observedFiles.delete(sourceKey);

        console.warn(
          `[AutoSync] ${source.fileName} changed during import. It will be checked again.`
        );
      }

    } catch (error) {
      // Manual synchronization may already be running
      if (error.statusCode === 409) {
        console.log(
          "[AutoSync] Another synchronization is running. Retrying next cycle."
        );

        break;
      }

      if (error.code === "ENOENT") {
        observedFiles.delete(sourceKey);
      }

      console.error(
        `[AutoSync] ${source.fileName}: ${error.message}`
      );
    }
  }
}

// Schedule the next check after the current one finishes
function scheduleNextCheck() {
  if (!running) return;

  timer = setTimeout(runCheck, interval);
}

function runCheck() {
  if (!running) return;

  activeCheck = checkSourceFiles()
    .catch((error) => {
      console.error(
        "[AutoSync] Check failed:",
        error.message
      );
    })
    .finally(() => {
      activeCheck = null;
      scheduleNextCheck();
    });
}

// Start automatic synchronization
export function startAutoSync() {
  if (
    process.env.AUTO_SYNC_ENABLED !== "true"
  ) {
    console.log(
      "[AutoSync] Automatic synchronization disabled."
    );

    return;
  }

  if (running) return;

  running = true;

  console.log(
    "[AutoSync] Automatic synchronization started."
  );

  console.log(
    `[AutoSync] Check interval: ${interval / 1000} seconds`
  );

  console.log(
    `[AutoSync] Source folder: ${sourceFolder}`
  );

  // Initial file observation
  runCheck();
}

// Stop automatic synchronization
export async function stopAutoSync() {
  running = false;

  if (timer) {
    clearTimeout(timer);
    timer = null;
  }

  // Allow an active import to finish before closing SQL Server
  if (activeCheck) {
    await activeCheck;
  }

  console.log(
    "[AutoSync] Automatic synchronization stopped."
  );
}
