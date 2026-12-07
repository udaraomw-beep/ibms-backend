import { sql, connectDB } from "../config/db.js";
import { SOURCES } from "../config/sources.js";

export async function replaceSourceData(
  datasets
) {
  const pool = await connectDB();
  const transaction = new sql.Transaction(pool);

  let transactionStarted = false;

  try {
    await transaction.begin();
    transactionStarted = true;

    for (const { sourceKey, records } of datasets) {
      if (!Object.hasOwn(SOURCES, sourceKey)) {
        throw new Error("Invalid source");
      }

      if (!records.length) {
        throw new Error("Empty source import rejected");
      }

      const source = SOURCES[sourceKey];

      // Delete only the selected source table's old records
      await new sql.Request(transaction).query(
        `DELETE FROM ${source.tableName}`
      );

      const columns = source.columns.map(
        ([header, field, type]) => ({
          field,
          type: type || "text",
        })
      );

      // Insert in batches to respect SQL Server limits
      const batchSize = 50;

      for (
        let offset = 0;
        offset < records.length;
        offset += batchSize
      ) {
        const batch = records.slice(
          offset,
          offset + batchSize
        );

        const request = new sql.Request(transaction);

        const values = batch.map((record, rowIndex) => {
          const parameters = columns.map(
            ({ field, type }, colIndex) => {
              const name = `p${rowIndex}_${colIndex}`;
              const value = record[field];

              if (type === "int" || type === "signed_int") {
                request.input(name, sql.Int, value);
              } else if (type === "decimal") {
                request.input(
                  name,
                  sql.Decimal(18, 3),
                  value
                );
              } else if (type === "date") {
                request.input(name, sql.Date, value);
              } else {
                request.input(
                  name,
                  sql.NVarChar(4000),
                  value
                );
              }

              return `@${name}`;
            }
          );

          return `(${parameters.join(", ")})`;
        });

        const columnNames = columns
          .map(({ field }) => `[${field}]`)
          .join(", ");

        await request.query(`
          INSERT INTO ${source.tableName}
          (${columnNames})
          VALUES ${values.join(", ")}
        `);
      }
    }

    await transaction.commit();
    transactionStarted = false;

  } catch (error) {
    if (transactionStarted) {
      try {
        await transaction.rollback();
      } catch (rollbackError) {
        console.error("Rollback:", rollbackError.message);
      }
    }

    throw error;
  }
}

export async function getSourceStatus() {
  const pool = await connectDB();
  const results = [];

  for (const [sourceKey, source] of Object.entries(SOURCES)) {
    const result = await pool.request().query(`
      SELECT
        COUNT(*) AS record_count,
        MAX(imported_at) AS last_imported_at
      FROM ${source.tableName}
    `);

    results.push({
      source: sourceKey,
      fileName: source.fileName,
      ...result.recordset[0],
    });
  }

  return results;
}