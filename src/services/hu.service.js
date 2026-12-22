import {
  findMesHU,
  findMesBrand,
  findProductionOrder,
  findBatchDetails,
  findSTORecords,
} from "../repositories/hu.repository.js";

const CARTON_CAPACITY = 32490;

function createError(message, statusCode) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function normalizeText(value) {
  if (value === null || value === undefined) {
    return null;
  }

  return String(value).trim().replace(/\s+/g, " ").toUpperCase() || null;
}

function getAgreedValue(records, field) {
  if (!records.length) return null;

  const values = records.map((record) => normalizeText(record[field]));

  if (values.some((value) => value === null)) {
    return null;
  }

  const unique = [...new Set(values)];
  return unique.length === 1 ? unique[0] : null;
}

function getShippingMethod(route) {
  const code = normalizeText(route);

  if (code === "A00010") return "AIR";
  if (code === "A00011") return "SEA";

  return null;
}

export async function lookupHU(input, transaction) {
  const hu = typeof input === "string" ? input.trim() : "";

  if (!/^\d{20}$/.test(hu)) {
    throw createError("Enter a valid 20-digit HU number.", 400);
  }

  const warnings = [];

  // MES supplies the HU's SKU, production order and carton quantities.
  const mes = await findMesHU(hu, transaction);

  if (!mes) {
    throw createError("HU not found in MES source data.", 404);
  }

  // Accept the MESB brand when both SKU and production order match MES.
  const mesb = await findMesBrand(hu, transaction);
  let brand = null;

  if (
    mesb &&
    normalizeText(mesb.sku) &&
    normalizeText(mesb.sku) === normalizeText(mes.sku) &&
    normalizeText(mesb.production_order) &&
    normalizeText(mesb.production_order) === normalizeText(mes.production_order)
  ) {
    brand = normalizeText(mesb.brand);
  }

  if (!brand) {
    warnings.push("Brand could not be verified from MESB.");
  }

  // Verify material and stock segment before using the COS batch.
  const cos = await findProductionOrder(mes.production_order, transaction);

  if (!cos) {
    warnings.push("Production order not found in COS.");
  }

  const materialMatches =
    Boolean(normalizeText(mes.sku)) &&
    normalizeText(mes.sku) === normalizeText(cos?.material_number);

  const stockSegment = normalizeText(mes.stock_segment);
  const segmentMatches =
    Boolean(stockSegment) && stockSegment === normalizeText(cos?.stock_segment);

  const productionVerified = Boolean(cos) && materialMatches && segmentMatches;

  if (cos && !productionVerified) {
    warnings.push("MES and COS material or segment mismatch.");
  }

  const material = productionVerified ? cos.material_number : null;
  const batch = productionVerified ? cos.batch_number : null;

  // Determine GSP and TPP from the verified material and batch.
  const batches = await findBatchDetails(material, batch, transaction);
  const gsp = getAgreedValue(batches, "gsp");
  const tpp = getAgreedValue(batches, "tpp");

  if (!gsp) {
    warnings.push("GSP could not be determined reliably.");
  }

  // Check STO candidates for shipping method and outstanding quantity.
  const stoRecords = await findSTORecords(material, stockSegment, transaction);
  const shippingCandidates = stoRecords.map((record) =>
    getShippingMethod(record.route),
  );

  const uniqueMethods = [...new Set(shippingCandidates)];
  const shippingMethod = uniqueMethods.length === 1 ? uniqueMethods[0] : null;

  let stoStatus = "SINGLE_MATCH";

  if (stoRecords.length === 0) {
    stoStatus = "NO_MATCH";
    warnings.push("No matching STO record found.");
  }

  if (stoRecords.length > 1) {
    stoStatus = "MULTIPLE_MATCHES";
    warnings.push("Multiple STO candidates require review.");
  }

  if (stoRecords.length > 0 && !shippingMethod) {
    warnings.push("Shipping method is unknown or conflicting.");
  }

  if (
    stoRecords.length > 0 &&
    stoRecords.every((record) => record.outstanding_quantity === 0)
  ) {
    warnings.push("No outstanding quantity in matching STO records.");
  }

  // These are source quantities. Revalidation uses them for checks.
  const quantity = mes.quantity == null ? null : Number(mes.quantity);
  const fullQuantity =
    mes.maximum_quantity == null ? null : Number(mes.maximum_quantity);

  const validQuantity = Number.isSafeInteger(quantity) && quantity > 0;
  const validFullQuantity =
    Number.isSafeInteger(fullQuantity) && fullQuantity > 0;

  if (!validQuantity) {
    warnings.push("Source quantity must be positive.");
  }

  if (!validFullQuantity) {
    warnings.push("Invalid standard FULL quantity.");
  }

  let fillPercentage = null;
  let fillCm3 = null;

  if (validQuantity && validFullQuantity) {
    const fillRatio = quantity / fullQuantity;
    fillPercentage = Number((fillRatio * 100).toFixed(2));
    fillCm3 = Number((fillRatio * CARTON_CAPACITY).toFixed(2));
  }

  const compatibilityFieldsAvailable = Boolean(
    brand && stockSegment && shippingMethod && gsp,
  );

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
    mesLocationDescription: mes.location_description,
    fillPercentage,
    fillCm3,

    sto: {
      matchCount: stoRecords.length,
      candidates: stoRecords,
      status: stoStatus,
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
