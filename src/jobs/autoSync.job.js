import "dotenv/config";
import fs from "node:fs/promises";
import path from "node:path";

import { SOURCES } from "../config/sources.js";
import { syncSources } from "../services/sync.service.js";

const sourceFolder = path.resolve(
  process.env.SOURCE_FOLDER || "../source-files",
);

const configuredInterval = Number(process.env.SYNC_INTERVAL_MS || 60000);

const interval =
  Number.isSafeInteger(configuredInterval) && configuredInterval >= 5000
    ? configuredInterval
    : 60000;

const observedFiles = new Map();
const importedFiles = new Map();

let timer = null;
let activeCheck = null;
let running = false;

async function getFileVersion(key) {
  const filePath = path.join(sourceFolder, SOURCES[key].fileName);
  const stats = await fs.stat(filePath);

  if (!stats.isFile()) {
    throw new Error(`${SOURCES[key].fileName} is not a file`);
  }

  return `${stats.size}:${stats.mtimeMs}`;
}

async function checkSourceFiles() {
  const versions = new Map();
  const changedKeys = [];
  let waitingForStability = false;

  for (const key of Object.keys(SOURCES)) {
    if (!running) return;

    try {
      const version = await getFileVersion(key);
      const previousVersion = observedFiles.get(key);

      versions.set(key, version);
      observedFiles.set(key, version);

      if (importedFiles.get(key) === version) continue;

      changedKeys.push(key);

      if (previousVersion !== version) {
        waitingForStability = true;
        console.log(
          `[AutoSync] Waiting for ${SOURCES[key].fileName} to settle.`,
        );
      }
    } catch (error) {
      if (error.code === "ENOENT") {
        // An established source may be getting replaced. Wait until
        // it returns before importing another changed source.
        if (importedFiles.has(key) || observedFiles.has(key)) {
          waitingForStability = true;
        }
        continue;
      }

      throw error;
    }
  }

  if (!running || waitingForStability || changedKeys.length === 0) return;

  async function verifyVersions() {
    for (const key of Object.keys(SOURCES)) {
      let currentVersion;

      try {
        currentVersion = await getFileVersion(key);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }

      if (currentVersion !== versions.get(key)) {
        throw new Error(
          `${SOURCES[key].fileName} changed during reading. Retrying next cycle.`,
        );
      }
    }
  }

  try {
    const result = await syncSources(changedKeys, verifyVersions);

    for (const key of changedKeys) {
      importedFiles.set(key, versions.get(key));
    }

    console.log(
      `[AutoSync] Imported ${result.totalImported} rows from ` +
        `${changedKeys.length} source file(s).`,
    );
  } catch (error) {
    if (error.statusCode === 409) {
      console.log("[AutoSync] Another sync is running. Retrying next cycle.");
      return;
    }

    throw error;
  }
}

function runCheck() {
  if (!running) return;

  activeCheck = checkSourceFiles()
    .catch((error) => {
      console.error("[AutoSync] Check failed:", error.message);
    })
    .finally(() => {
      activeCheck = null;

      if (running) {
        timer = setTimeout(runCheck, interval);
      }
    });
}

export function startAutoSync() {
  if (process.env.AUTO_SYNC_ENABLED !== "true") {
    console.log("[AutoSync] Automatic file synchronization disabled.");
    return;
  }

  if (running) return;

  running = true;
  console.log(`[AutoSync] Watching ${sourceFolder} every ${interval / 1000}s.`);
  runCheck();
}

export async function stopAutoSync() {
  running = false;

  if (timer) {
    clearTimeout(timer);
    timer = null;
  }

  if (activeCheck) {
    await activeCheck;
  }

  console.log("[AutoSync] Stopped.");
}
