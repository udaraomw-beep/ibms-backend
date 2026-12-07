
import { FEATURES } from "../config/features.js";

import { lookupHU } from "./hu.service.js";

import {
  validateDeskLocation,
} from "./location.service.js";

import {
  findRegisteredHU,
  registerHURecord,
  findHUInHistory,
} from "../repositories/huIn.repository.js";

// =========================================
// HELPER: CREATE API ERROR
// =========================================

function createError(message, statusCode) {
  const error = new Error(message);

  error.statusCode = statusCode;

  return error;
}

// =========================================
// 1. SINGLE HU REGISTRATION
// =========================================

export async function registerHU(input = {}) {
  const hu =
    typeof input?.hu === "string"
      ? input.hu.trim()
      : "";

  // Validate HU barcode
  if (!/^\d{20}$/.test(hu)) {
    throw createError(
      "Enter a valid 20-digit HU number.",
      400
    );
  }

  // Validate desk location
  let desk = null;

  if (FEATURES.deskLocation) {
    if (
      typeof input.deskQR !== "string" ||
      !input.deskQR.trim()
    ) {
      throw createError(
        "Scan your desk location before registering HUs.",
        400
      );
    }

    desk = await validateDeskLocation(
      input.deskQR
    );
  }

  // Check duplicate registration
  const existing = await findRegisteredHU(hu);

  if (existing) {
    throw createError(
      "This HU has already been registered.",
      409
    );
  }

  // Retrieve combined source information
  const details = await lookupHU(hu);

  // Validate quantity
  if (
    !Number.isSafeInteger(details.quantity) ||
    details.quantity <= 0
  ) {
    throw createError(
      "HU has an invalid or non-positive source quantity.",
      422
    );
  }

  // Validate FULL quantity
  if (
    !Number.isSafeInteger(details.fullQuantity) ||
    details.fullQuantity <= 0
  ) {
    throw createError(
      "HU has an invalid FULL quantity.",
      422
    );
  }

  // Determine registration status
  const warnings =
    details.validation?.warnings || [];

  const completeInformation =
    Boolean(details.brand) &&
    Boolean(details.stockSegment) &&
    Boolean(details.shippingMethod) &&
    Boolean(details.gsp) &&
    details.validation?.productionVerified === true &&
    warnings.length === 0;

  const status = completeInformation
    ? "ACTIVE"
    : "PENDING_REVIEW";

  // Save operational stock and history
  const stock = await registerHURecord({
    hu,

    productionOrder:
      details.productionOrder ?? null,

    sku:
      details.sku ?? null,

    description:
      details.description ?? null,

    brand:
      details.brand ?? null,

    stockSegment:
      details.stockSegment ?? null,

    material:
      details.material ?? null,

    batch:
      details.batch ?? null,

    gsp:
      details.gsp ?? null,

    tpp:
      details.tpp ?? null,

    shippingMethod:
      details.shippingMethod ?? null,

    quantity:
      details.quantity,

    fullQuantity:
      details.fullQuantity,

    mesLocation:
      details.mesLocation ?? null,

    deskLocationId:
      desk?.id ?? null,

    status,
  });

  return {
    stock,
    warnings,

    message:
      status === "ACTIVE"
        ? "HU registered successfully."
        : "HU registered and marked for review.",
  };
}

// =========================================
// 2. BULK HU REGISTRATION
// =========================================

export async function registerBulkHUs(input = {}) {
  const startedAt = Date.now();

  const hus = input?.hus;

  // Validate batch structure
  if (!Array.isArray(hus)) {
    throw createError(
      "Provide an array of HU numbers.",
      400
    );
  }

  // Check empty batch
  if (hus.length === 0) {
    throw createError(
      "No HUs provided for registration.",
      400
    );
  }

  // Check maximum batch size
  if (
    hus.length >
    FEATURES.huInMaxBatchSize
  ) {
    throw createError(
      `Maximum batch size is ${FEATURES.huInMaxBatchSize} HUs.`,
      400
    );
  }

  // Validate desk before processing
  let desk = null;

  if (FEATURES.deskLocation) {
    if (
      typeof input.deskQR !== "string" ||
      !input.deskQR.trim()
    ) {
      throw createError(
        "Scan your desk location before registering HUs.",
        400
      );
    }

    desk = await validateDeskLocation(
      input.deskQR
    );
  }

  const results = [];
  const scannedHUs = new Set();

  let stopped = false;

  // Process HUs sequentially to avoid
  // overwhelming SQL Server
  for (let index = 0; index < hus.length; index++) {
    const rawHU = hus[index];

    const hu =
      typeof rawHU === "string"
        ? rawHU.trim()
        : "";

    // Remaining HUs after unexpected failure
    if (stopped) {
      results.push({
        index,
        hu,
        success: false,
        status: "NOT_PROCESSED",
        message:
          "Batch processing stopped. Retry after checking the previous error.",
      });

      continue;
    }

    // Validate HU format
    if (!/^\d{20}$/.test(hu)) {
      results.push({
        index,
        hu,
        success: false,
        status: "FAILED",
        statusCode: 400,
        message:
          "Invalid HU number. Expected 20 digits.",
      });

      continue;
    }

    // Check duplicates within the same batch
    if (scannedHUs.has(hu)) {
      results.push({
        index,
        hu,
        success: false,
        status: "FAILED",
        statusCode: 409,
        message:
          "Duplicate HU within the submitted batch.",
      });

      continue;
    }

    scannedHUs.add(hu);

    try {
      // Reuse existing single registration
      const result = await registerHU({
        hu,

        deskQR:
          FEATURES.deskLocation
            ? desk.qrValue
            : null,
      });

      results.push({
        index,
        hu,
        success: true,

        status: result.stock.status,

        message: result.message,

        data: result.stock,

        warnings: result.warnings,
      });

    } catch (error) {
      const expectedError = [
        400,
        404,
        409,
        422,
      ].includes(error.statusCode);

      if (expectedError) {
        results.push({
          index,
          hu,
          success: false,

          status:
            error.statusCode === 409
              ? "ALREADY_REGISTERED"
              : "FAILED",

          statusCode: error.statusCode,

          message: error.message,
        });

      } else {
        console.error(
          "Unexpected bulk registration error:",
          error.message
        );

        results.push({
          index,
          hu,
          success: false,
          status: "UNCONFIRMED",
          statusCode: 500,

          message:
            "Registration could not be confirmed. Check stock and history before retrying.",
        });

        // Stop instead of repeatedly hitting
        // a potentially unavailable database
        stopped = true;
      }
    }
  }

  // =====================================
  // Calculate batch summary
  // =====================================

  const active = results.filter(
    (item) =>
      item.success &&
      item.status === "ACTIVE"
  ).length;

  const pendingReview = results.filter(
    (item) =>
      item.success &&
      item.status === "PENDING_REVIEW"
  ).length;

  const registered = results.filter(
    (item) => item.success
  ).length;

  const failed = results.filter(
    (item) =>
      item.status === "FAILED" ||
      item.status === "ALREADY_REGISTERED"
  ).length;

  const unconfirmed = results.filter(
    (item) =>
      item.status === "UNCONFIRMED"
  ).length;

  const notProcessed = results.filter(
    (item) =>
      item.status === "NOT_PROCESSED"
  ).length;

  // Return the final batch result
  return {
    status:
      registered === hus.length
        ? "success"
        : registered > 0
          ? "partial_success"
          : "error",

    message:
      `${registered} of ${hus.length} HUs confirmed registered.`,

    deskLocation:
      desk?.locationName ?? null,

    summary: {
      total: hus.length,
      registered,
      active,
      pendingReview,
      failed,
      unconfirmed,
      notProcessed,
      durationMs: Date.now() - startedAt,
    },

    results,

    completedAt:
      new Date().toISOString(),
  };
}

// =========================================
// 3. HU-IN REGISTRATION HISTORY
// =========================================

export async function getHUInHistory(query = {}) {
  const page = Number(query.page ?? 1);

  const limit = Number(query.limit ?? 50);

  if (
    !Number.isSafeInteger(page) ||
    page < 1 ||
    page > 1000000
  ) {
    throw createError(
      "Invalid page number.",
      400
    );
  }

  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 100
  ) {
    throw createError(
      "Limit must be between 1 and 100.",
      400
    );
  }

  return findHUInHistory(page, limit);
}
