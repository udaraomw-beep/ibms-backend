
import "dotenv/config";
import ExcelJS from "exceljs";
import path from "node:path";

import { SOURCES } from "../config/sources.js";
import { normalizeValue } from "../utils/normalize.js";

export async function readSource(sourceKey) {
  if (!Object.hasOwn(SOURCES, sourceKey)) {
    throw new Error(`Invalid source: ${sourceKey}`);
  }

  const source = SOURCES[sourceKey];

  const sourceFolder = path.resolve(
    process.env.SOURCE_FOLDER || "../source-files"
  );

  const filePath = path.join(
    sourceFolder,
    source.fileName
  );

  const workbook = new ExcelJS.Workbook();

  await workbook.xlsx.readFile(filePath);

  const worksheet = workbook.getWorksheet(
    source.sheetName
  );

  if (!worksheet) {
    throw new Error(
      `Worksheet not found: ${source.sheetName}`
    );
  }

  // Validate headers
  source.columns.forEach(([header], index) => {
    const actual = worksheet
      .getRow(1)
      .getCell(index + 1)
      .text.trim();

    if (actual !== header) {
      throw new Error(
        `${source.fileName}: Invalid header at column ${
          index + 1
        }. Expected "${header}", received "${actual}"`
      );
    }
  });

  const records = [];
  const uniqueKeys = new Set();

  let negativeQuantityCount = 0;

  worksheet.eachRow((row, rowNumber) => {
    if (rowNumber === 1 || !row.hasValues) {
      return;
    }

    const record = {};

    try {
      source.columns.forEach(
        ([header, field, type], index) => {
          try {
            record[field] = normalizeValue(
              row.getCell(index + 1),
              type
            );
          } catch (error) {
            throw new Error(
              `Column "${header}": ${error.message}`
            );
          }
        }
      );

      // Skip blank records
      if (
        Object.values(record).every(
          (value) => value === null
        )
      ) {
        return;
      }

      // Validate primary keys
      for (const key of source.keys) {
        if (record[key] === null) {
          throw new Error(
            `Missing required field: ${key}`
          );
        }
      }

      // MES requires quantity information
      if (sourceKey === "mes") {
        if (
          record.quantity === null ||
          record.maximum_quantity === null
        ) {
          throw new Error(
            "Missing MES quantity information"
          );
        }
      }

      // Keep negative source quantities but report them
      if (
        typeof record.quantity === "number" &&
        record.quantity < 0
      ) {
        negativeQuantityCount++;
      }

      // Check duplicate primary keys
      const uniqueKey = JSON.stringify(
        source.keys.map((key) => record[key])
      );

      if (uniqueKeys.has(uniqueKey)) {
        throw new Error("Duplicate primary key");
      }

      uniqueKeys.add(uniqueKey);
      records.push(record);
    } catch (error) {
      throw new Error(
        `${source.fileName}, row ${rowNumber}: ${error.message}`
      );
    }
  });

  // Prevent accidental empty imports
  if (records.length === 0) {
    throw new Error(
      `${source.fileName} contains no data records`
    );
  }

  // Warn without changing original source information
  if (negativeQuantityCount > 0) {
    console.warn(
      `${source.fileName}: ${negativeQuantityCount} negative quantity records preserved for review.`
    );
  }

  return records;
}

export async function inspectSource(sourceKey) {
  const records = await readSource(sourceKey);
  const source = SOURCES[sourceKey];

  return {
    source: sourceKey,
    fileName: source.fileName,
    sheetName: source.sheetName,
    rowCount: records.length,

    headers: source.columns.map(
      ([name], index) => ({
        position: index + 1,
        name,
      })
    ),
  };
}

export async function inspectAllSources() {
  const results = [];

  for (const key of Object.keys(SOURCES)) {
    results.push(await inspectSource(key));
  }

  return results;
}
