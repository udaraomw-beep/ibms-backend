
export function normalizeValue(cell, type = "text") {
  let value = cell.value;

  // Empty cell
  if (value === null || value === undefined) {
    return null;
  }

  // Handle Excel formula results
  if (
    typeof value === "object" &&
    !(value instanceof Date)
  ) {
    if (
      "formula" in value ||
      "sharedFormula" in value
    ) {
      if (value.result === undefined) {
        throw new Error("Excel formula has no cached result");
      }

      value = value.result;
    } else if ("richText" in value) {
      value = value.richText
        .map((part) => part.text)
        .join("");
    }
  }

  if (value === null || value === undefined) {
    return null;
  }

  // Remove surrounding spaces
  if (typeof value === "string") {
    value = value.trim();

    if (value === "") {
      return null;
    }
  }

  // HU identifier validation
  if (type === "hu") {
    if (typeof value !== "string") {
      throw new Error(
        "HU identifier must be stored as text"
      );
    }

    if (!/^\d{20}$/.test(value)) {
      throw new Error("Invalid 20-digit HU identifier");
    }

    return value;
  }

  // Integer validation
  if (type === "int" || type === "signed_int") {
    if (
      typeof value !== "number" &&
      typeof value !== "string"
    ) {
      throw new Error("Invalid quantity data type");
    }

    if (
      typeof value === "string" &&
      !/^[+-]?\d+(?:\.0+)?$/.test(value)
    ) {
      throw new Error(`Invalid integer quantity: ${value}`);
    }

    const number = Number(value);

    if (
      !Number.isSafeInteger(number) ||
      number < -2147483648 ||
      number > 2147483647
    ) {
      throw new Error(`Invalid integer quantity: ${value}`);
    }

    // Only unsigned quantities reject negative values
    if (type === "int" && number < 0) {
      throw new Error(
        `Negative quantity not allowed: ${value}`
      );
    }

    return number;
  }

  // Decimal validation
  if (type === "decimal") {
    if (
      typeof value !== "number" &&
      typeof value !== "string"
    ) {
      throw new Error("Invalid decimal data type");
    }

    const number = Number(value);

    if (!Number.isFinite(number)) {
      throw new Error(`Invalid decimal value: ${value}`);
    }

    return number;
  }

  // Excel dates
  if (type === "date") {
    if (
      value instanceof Date &&
      !Number.isNaN(value.getTime())
    ) {
      return value;
    }

    throw new Error("Invalid Excel date");
  }

  // Text fields
  if (typeof value === "string") {
    return value;
  }

  // Safe numeric identifiers
  if (
    typeof value === "number" &&
    Number.isSafeInteger(value)
  ) {
    return String(value);
  }

  throw new Error("Unsupported Excel cell value");
}
