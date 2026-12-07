
import { sql } from "../config/db.js";

// =========================================
// INITIALIZE CONTENTS OF A REGISTERED HU
// =========================================

export async function initializeHUContents(
  transaction,
  stockId
) {
  if (
    !transaction ||
    typeof transaction.request !== "function"
  ) {
    throw new Error(
      "An active SQL transaction is required."
    );
  }

  const id = String(stockId ?? "");

  if (
    !/^[1-9]\d{0,18}$/.test(id) ||
    BigInt(id) > 9223372036854775807n
  ) {
    throw new Error("Invalid stock ID.");
  }

  if (
    typeof stockId === "number" &&
    !Number.isSafeInteger(stockId)
  ) {
    throw new Error("Unsafe numeric stock ID.");
  }

  const result = await transaction
    .request()
    .input("stock_id", sql.BigInt, id)
    .execute("dbo.usp_initialize_hu_contents");

  const initialized = result.recordset?.[0];

  if (!initialized) {
    throw new Error(
      "HU contents initialization could not be verified."
    );
  }

  if (
    !["INITIALIZED", "EMPTY"].includes(
      initialized.contents_status
    )
  ) {
    throw new Error(
      "Unexpected HU contents initialization status."
    );
  }

  return initialized;
}
