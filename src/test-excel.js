import {
  inspectAllSources
} from "./services/excel.service.js";

async function test() {
  try {
    const results = await inspectAllSources();

    console.table(
      results.map((item) => ({
        File: item.fileName,
        Sheet: item.sheetName,
        Rows: item.rowCount,
        Columns: item.headers.length,
      }))
    );

    for (const result of results) {
      console.log(`\n${result.fileName} columns:`);

      console.table(result.headers);
    }

    console.log("\nAll five Excel files read successfully.");
  } catch (error) {
    console.error("Excel reading failed:", error.message);
    process.exitCode = 1;
  }
}

test();