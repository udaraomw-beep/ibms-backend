
import {
  findMesHU,
  findMesBrand,
  findProductionOrder,
  findBatchDetails,
  findSTORecords,
} from "../repositories/hu.repository.js";

const CARTON_CAPACITY = 32490;

// Create API error
function createError(message, statusCode) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

// Normalize values for comparison
function normalizeText(value) {
  if (value === null || value === undefined) {
    return null;
  }

  return (
    String(value)
      .trim()
      .replace(/\s+/g, " ")
      .toUpperCase() || null
  );
}

// Return a value only when all candidates agree
function getAgreedValue(records, field) {
  if (!records.length) return null;

  const values = records.map((record) =>
    normalizeText(record[field])
  );

  if (values.some((value) => value === null)) {
    return null;
  }

  const unique = [...new Set(values)];

  return unique.length === 1 ? unique[0] : null;
}

// Convert route code to shipping method
function getShippingMethod(route) {
  const code = normalizeText(route);

  if (code === "A00010") return "AIR";
  if (code === "A00011") return "SEA";

  return null;
}

// Combined HU lookup
export async function lookupHU(input) {
  const hu =
    typeof input === "string"
      ? input.trim()
      : "";

  if (!/^\d{20}$/.test(hu)) {
    throw createError(
      "Enter a valid 20-digit HU number.",
      400
    );
  }

  const warnings = [];

  // =====================================
  // 1. MES - Main HU details
  // =====================================

  const mes = await findMesHU(hu);

  if (!mes) {
    throw createError(
      "HU not found in MES source data.",
      404
    );
  }

  // =====================================
  // 2. MESB - Brand identification
  // =====================================

  const mesb = await findMesBrand(hu);

  let brand = null;

  if (
    mesb &&
    normalizeText(mesb.sku) &&
    normalizeText(mesb.sku) ===
      normalizeText(mes.sku) &&
    normalizeText(mesb.production_order) &&
    normalizeText(mesb.production_order) ===
      normalizeText(mes.production_order)
  ) {
    brand = normalizeText(mesb.brand);
  }

  if (!brand) {
    warnings.push(
      "Brand could not be verified from MESB."
    );
  }

  // =====================================
  // 3. COS - Production order
  // =====================================

  const cos = await findProductionOrder(
    mes.production_order
  );

  if (!cos) {
    warnings.push(
      "Production order not found in COS."
    );
  }

  const materialMatches =
    Boolean(normalizeText(mes.sku)) &&
    normalizeText(mes.sku) ===
      normalizeText(cos?.material_number);

  const segmentMatches =
    Boolean(normalizeText(mes.stock_segment)) &&
    normalizeText(mes.stock_segment) ===
      normalizeText(cos?.stock_segment);

  const productionVerified =
    Boolean(cos) &&
    materialMatches &&
    segmentMatches;

  if (cos && !productionVerified) {
    warnings.push(
      "MES and COS material or segment mismatch."
    );
  }

  const material = productionVerified
    ? cos.material_number
    : null;

  const batch = productionVerified
    ? cos.batch_number
    : null;

  const stockSegment = normalizeText(
    mes.stock_segment
  );

  // =====================================
  // 4. BMB - GSP and TPP
  // =====================================

  const batches = await findBatchDetails(
    material,
    batch
  );

  const gsp = getAgreedValue(batches, "gsp");
  const tpp = getAgreedValue(batches, "tpp");

  if (!gsp) {
    warnings.push(
      "GSP could not be determined reliably."
    );
  }

  // =====================================
  // 5. STO - Shipping information
  // =====================================

  const stoRecords = await findSTORecords(
    material,
    stockSegment
  );

  const shippingCandidates = stoRecords.map(
    (record) => getShippingMethod(record.route)
  );

  const uniqueMethods = [
    ...new Set(shippingCandidates),
  ];

  let shippingMethod = null;

  if (
    uniqueMethods.length === 1 &&
    uniqueMethods[0] !== null
  ) {
    shippingMethod = uniqueMethods[0];
  }

  if (stoRecords.length === 0) {
    warnings.push(
      "No matching STO record found."
    );
  }

  if (stoRecords.length > 1) {
    warnings.push(
      "Multiple STO candidates require review."
    );
  }

  if (
    stoRecords.length > 0 &&
    !shippingMethod
  ) {
    warnings.push(
      "Shipping method is unknown or conflicting."
    );
  }

  if (
    stoRecords.length > 0 &&
    stoRecords.every(
      (record) => record.outstanding_quantity === 0
    )
  ) {
    warnings.push(
      "No outstanding quantity in matching STO records."
    );
  }

  // =====================================
  // 6. Quantity validation
  // =====================================

  const quantity =
    mes.quantity == null
      ? null
      : Number(mes.quantity);

  const fullQuantity =
    mes.maximum_quantity == null
      ? null
      : Number(mes.maximum_quantity);

  const validQuantity =
    Number.isSafeInteger(quantity) &&
    quantity > 0;

  const validFullQuantity =
    Number.isSafeInteger(fullQuantity) &&
    fullQuantity > 0;

  if (!validQuantity) {
    warnings.push(
      "Source quantity must be positive."
    );
  }

  if (!validFullQuantity) {
    warnings.push(
      "Invalid standard FULL quantity."
    );
  }

  // =====================================
  // 7. Proposed carton utilization
  // =====================================

  const fillPercentage =
    validQuantity && validFullQuantity
      ? Number(
          ((quantity / fullQuantity) * 100)
            .toFixed(2)
        )
      : null;

  const fillCm3 =
    validQuantity && validFullQuantity
      ? Number(
          (
            (quantity / fullQuantity) *
            CARTON_CAPACITY
          ).toFixed(2)
        )
      : null;

  const compatibilityFieldsAvailable =
    Boolean(
      brand &&
      stockSegment &&
      shippingMethod &&
      gsp
    );

  // =====================================
  // 8. Combined response
  // =====================================

  return {
    hu,
    brand,

    productionOrder: mes.production_order,
    sku: mes.sku,
    description: mes.description,

    material,
    batch,
    stockSegment,

    quantity,
    fullQuantity,

    gsp,
    tpp,
    shippingMethod,

    mesLocation: mes.location_id,

    mesLocationDescription:
      mes.location_description,

    fillPercentage,
    fillCm3,

    sto: {
      matchCount: stoRecords.length,
      candidates: stoRecords,

      status:
        stoRecords.length === 0
          ? "NO_MATCH"
          : stoRecords.length === 1
            ? "SINGLE_MATCH"
            : "MULTIPLE_MATCHES",
    },

    validation: {
      validQuantity,
      validFullQuantity,
      productionVerified,
      compatibilityFieldsAvailable,
      requiresOperationalValidation: true,
      warnings,
    },
  };
}
