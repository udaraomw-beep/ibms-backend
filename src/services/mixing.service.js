
import {
  findCartons,
  findHUContents,
  executeMixingTransfer,
  findMixingHistory,
  findMixingDetails,
  findMixingRequest,
} from "../repositories/mixing.repository.js";

// =========================================
// CONSTANTS
// =========================================

const MAX_INT = 2147483647;

const MAX_BIGINT =
  9223372036854775807n;

const CARTON_CAPACITY = 32490;

const MAX_FILL_PERCENTAGE = 120;

const MAX_TRANSFER_LINES = 500;

const MAX_SNAPSHOT_LINES = 5000;

const COMPATIBILITY_FIELDS = [
  "brand",
  "stock_segment",
  "shipping_method",
  "gsp",
];

// =========================================
// ERROR HELPER
// =========================================

function createError(
  message,
  statusCode = 400,
  code = "VALIDATION_ERROR"
) {
  const error = new Error(message);

  error.statusCode = statusCode;
  error.code = code;

  return error;
}

// =========================================
// INPUT VALIDATION
// =========================================

function validateObject(value) {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value)
  ) {
    throw createError(
      "A valid JSON object is required."
    );
  }
}

function validateHU(value) {
  if (
    typeof value !== "string" ||
    !/^\d{20}$/.test(value.trim())
  ) {
    throw createError(
      "HU number must contain exactly 20 digits."
    );
  }

  return value.trim();
}

function validateRequestId(value) {
  if (
    typeof value !== "string" ||

    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
      .test(value)
  ) {
    throw createError(
      "A valid request UUID is required."
    );
  }

  return value.toLowerCase();
}

function validateId(value) {
  if (
    typeof value !== "string" ||

    !/^[1-9]\d{0,18}$/.test(value) ||

    BigInt(value) > MAX_BIGINT
  ) {
    throw createError(
      "Invalid record identifier."
    );
  }

  return value;
}

function validateQuantity(
  value,
  label,
  minimum = 0
) {
  if (
    !Number.isSafeInteger(value) ||

    value < minimum ||

    value > MAX_INT
  ) {
    throw createError(
      `${label} must be a whole number between ` +
      `${minimum} and ${MAX_INT}.`
    );
  }

  return value;
}

function validateVersion(value) {
  if (
    typeof value !== "string" ||

    !/^0x[0-9a-f]{16}$/i.test(value)
  ) {
    throw createError(
      "Invalid content row version."
    );
  }

  return "0x" +
    value.slice(2).toUpperCase();
}

function validateComments(value) {
  if (
    value === undefined ||
    value === null
  ) {
    return "";
  }

  if (
    typeof value !== "string" ||
    value.length > 500
  ) {
    throw createError(
      "Comments cannot exceed 500 characters."
    );
  }

  return value.trim();
}

// =========================================
// VALIDATE SOURCE AND DESTINATION
// =========================================

function validateCartonPair(input) {
  validateObject(input);

  const sourceHU = validateHU(
    input.sourceHU
  );

  const destinationHU = validateHU(
    input.destinationHU
  );

  if (sourceHU === destinationHU) {
    throw createError(
      "Source and destination must be different.",
      422,
      "SAME_HU"
    );
  }

  return {
    sourceHU,
    destinationHU,
  };
}

// =========================================
// VALIDATE INDIVIDUAL TRANSFER LINES
// =========================================

function validateTransferLines(lines) {
  if (
    !Array.isArray(lines) ||

    lines.length === 0 ||

    lines.length > MAX_TRANSFER_LINES
  ) {
    throw createError(
      `Provide between 1 and ` +
      `${MAX_TRANSFER_LINES} transfer lines.`
    );
  }

  const seen = new Set();

  return lines.map((line) => {
    validateObject(line);

    const contentId = validateId(
      line.contentId
    );

    const quantity = validateQuantity(
      line.quantity,
      "Transfer quantity",
      1
    );

    if (seen.has(contentId)) {
      throw createError(
        "Duplicate transfer content ID."
      );
    }

    seen.add(contentId);

    return {
      contentId,
      quantity,
    };
  });
}

// =========================================
// VALIDATE CONTENT SNAPSHOTS
// =========================================

function validateExpectedContents(
  expectedContents
) {
  if (
    !Array.isArray(expectedContents) ||

    expectedContents.length === 0 ||

    expectedContents.length >
      MAX_SNAPSHOT_LINES
  ) {
    throw createError(
      "Complete content snapshots are required."
    );
  }

  const seen = new Set();

  return expectedContents.map((line) => {
    validateObject(line);

    const contentId = validateId(
      line.contentId
    );

    const version = validateVersion(
      line.version
    );

    if (seen.has(contentId)) {
      throw createError(
        "Duplicate expected content ID."
      );
    }

    seen.add(contentId);

    return {
      contentId,
      version,
    };
  });
}

// =========================================
// NUMERIC HELPERS
// =========================================

function round(value, digits = 4) {
  return Number(
    Number(value).toFixed(digits)
  );
}

function calculateFill(contents) {
  return contents.reduce(
    (sum, line) =>
      sum +

      Number(line.quantity) /

      Number(line.standard_full_quantity)

      * 100,

    0
  );
}

function hasValue(value) {
  return (
    value !== null &&
    value !== undefined &&
    String(value).trim() !== ""
  );
}

// =========================================
// CARTON CONTENTS API
// =========================================

export async function getCartonContents(hu) {
  const normalizedHU = validateHU(hu);

  const result = await findHUContents(
    normalizedHU
  );

  if (!result) {
    throw createError(
      "HU not found.",
      404,
      "HU_NOT_FOUND"
    );
  }

  return result;
}

// =========================================
// CHECK CARTON COMPATIBILITY
// =========================================

function getCompatibilityErrors(
  source,
  destination
) {
  const errors = [];

  const s = source.carton;
  const d = destination.carton;

  if (
    s.status !== "ACTIVE" ||
    d.status !== "ACTIVE"
  ) {
    errors.push(
      "Both HUs must have ACTIVE status."
    );
  }

  if (
    s.contents_status !== "READY" ||
    d.contents_status !== "READY"
  ) {
    errors.push(
      "Both HUs must have READY contents."
    );
  }

  if (Number(s.current_quantity) <= 0) {
    errors.push(
      "Source HU contains no transferable stock."
    );
  }

  if (Number(d.current_quantity) <= 0) {
    errors.push(
      "Empty destination reuse is not enabled."
    );
  }

  for (const field of COMPATIBILITY_FIELDS) {
    if (
      !hasValue(s[field]) ||
      !hasValue(d[field]) ||
      s[field] !== d[field]
    ) {
      errors.push(
        `Compatibility mismatch: ${field}.`
      );
    }
  }

  if (
    !["AIR", "SEA"].includes(
      s.shipping_method
    ) ||

    !["AIR", "SEA"].includes(
      d.shipping_method
    )
  ) {
    errors.push(
      "Unsupported shipping classification."
    );
  }

  const allContents = [
    ...source.contents,
    ...destination.contents,
  ];

  if (
    allContents.some(
      (line) =>
        !hasValue(line.sku) ||
        !hasValue(line.production_order)
    )
  ) {
    errors.push(
      "SKU or production order is missing."
    );
  }

  // Temporary Stage 2 restriction:
  // Require the same production order.

  const productionOrders = new Set(
    allContents.map(
      (line) => line.production_order
    )
  );

  if (productionOrders.size > 1) {
    errors.push(
      "Different production orders require approval."
    );
  }

  return errors;
}

// =========================================
// PREVIEW MIXING OPERATION
// =========================================

export async function previewMixing(input) {
  const {
    sourceHU,
    destinationHU,
  } = validateCartonPair(input);

  const lines = validateTransferLines(
    input.lines
  );

  const cartons = await findCartons([
    sourceHU,
    destinationHU,
  ]);

  const source = cartons.find(
    (item) =>
      item.carton.handling_unit_id ===
      sourceHU
  );

  const destination = cartons.find(
    (item) =>
      item.carton.handling_unit_id ===
      destinationHU
  );

  if (!source || !destination) {
    throw createError(
      "Source or destination HU was not found.",
      404,
      "HU_NOT_FOUND"
    );
  }

  const errors = getCompatibilityErrors(
    source,
    destination
  );

  const warnings = [];

  const sourceLines = new Map(
    source.contents.map((line) => [
      line.content_id,
      line,
    ])
  );

  let transferredQuantity = 0;

  let transferredFill = 0;

  const movements = [];

  for (const move of lines) {
    const line = sourceLines.get(
      move.contentId
    );

    if (!line) {
      errors.push(
        `Content ${move.contentId} ` +
        `does not belong to the source HU.`
      );

      continue;
    }

    if (
      move.quantity > Number(line.quantity)
    ) {
      errors.push(
        `Transfer exceeds available quantity ` +
        `for SKU ${line.sku}.`
      );

      continue;
    }

    transferredQuantity += move.quantity;

    transferredFill +=
      move.quantity /
      Number(line.standard_full_quantity)
      * 100;

    const matchingDestination =
      destination.contents.find(
        (item) =>
          item.origin_stock_id ===
          line.origin_stock_id
      );

    const destinationBefore = Number(
      matchingDestination?.quantity || 0
    );

    movements.push({
      contentId: line.content_id,

      originStockId: line.origin_stock_id,

      productionOrder:
        line.production_order,

      sku: line.sku,

      standardFullQuantity:
        Number(line.standard_full_quantity),

      transferredQuantity:
        move.quantity,

      sourceBefore:
        Number(line.quantity),

      sourceAfter:
        Number(line.quantity) -
        move.quantity,

      destinationBefore,

      destinationAfter:
        destinationBefore +
        move.quantity,
    });
  }

  const sourceBefore = Number(
    source.carton.current_quantity
  );

  const destinationBefore = Number(
    destination.carton.current_quantity
  );

  const sourceAfter =
    sourceBefore - transferredQuantity;

  const destinationAfter =
    destinationBefore + transferredQuantity;

  const sourceFillBefore =
    calculateFill(source.contents);

  const destinationFillBefore =
    calculateFill(destination.contents);

  const sourceFillAfter = Math.max(
    0,
    sourceFillBefore - transferredFill
  );

  const destinationFillAfter =
    destinationFillBefore + transferredFill;

  if (transferredQuantity <= 0) {
    errors.push(
      "No valid transfer quantities provided."
    );
  }

  if (sourceAfter < 0) {
    errors.push(
      "Source quantity cannot become negative."
    );
  }

  if (destinationAfter > MAX_INT) {
    errors.push(
      "Destination quantity exceeds supported range."
    );
  }

  if (
    destinationFillAfter >
    MAX_FILL_PERCENTAGE + 0.0000000001
  ) {
    errors.push(
      "Estimated destination fill exceeds 120%."
    );
  }

  if (destinationFillAfter < 85) {
    warnings.push(
      "Destination remains below the " +
      "85% estimated completion target."
    );
  }

  if (sourceAfter === 0) {
    warnings.push(
      "Source carton will become empty."
    );
  }

  const expectedContents = [
    ...source.contents,
    ...destination.contents,
  ].map((line) => ({
    contentId: line.content_id,

    version: validateVersion(
      line.content_version
    ),
  }));

  if (
    expectedContents.length >
    MAX_SNAPSHOT_LINES
  ) {
    errors.push(
      "Carton contents exceed supported snapshot size."
    );
  }

  const valid = errors.length === 0;

  return {
    valid,
    errors,
    warnings,

    source: {
      hu: sourceHU,

      quantityBefore: sourceBefore,
      quantityAfter: sourceAfter,

      fillBefore:
        round(sourceFillBefore),

      fillAfter:
        round(sourceFillAfter),

      volumeAfter:
        round(
          sourceFillAfter / 100 *
          CARTON_CAPACITY,
          2
        ),
    },

    destination: {
      hu: destinationHU,

      quantityBefore: destinationBefore,
      quantityAfter: destinationAfter,

      fillBefore:
        round(destinationFillBefore),

      fillAfter:
        round(destinationFillAfter),

      volumeAfter:
        round(
          destinationFillAfter / 100 *
          CARTON_CAPACITY,
          2
        ),
    },

    summary: {
      transferredQuantity,

      totalBefore:
        sourceBefore + destinationBefore,

      totalAfter:
        sourceAfter + destinationAfter,

      quantityDifference:
        sourceAfter + destinationAfter -
        sourceBefore - destinationBefore,
    },

    movements,

    // Use this snapshot when submitting
    // the actual transfer request.

    transferPayload: valid
      ? {
          sourceHU,
          destinationHU,

          expectedSourceQty: sourceBefore,

          expectedDestinationQty:
            destinationBefore,

          expectedContents,

          lines,
        }

      : null,
  };
}

// =========================================
// SQL SERVER ERROR MAPPING
// =========================================

function translateSqlError(error) {
  const candidates = [
    error.number,
    error.originalError?.number,
    error.originalError?.info?.number,
  ];

  const number = candidates
    .map(Number)
    .find((value) =>
      value >= 53001 && value <= 53029
    );

  if (number === 53008) {
    return createError(
      "Request already completed. " +
      "Check its request status.",
      409,
      "DUPLICATE_REQUEST"
    );
  }

  if (number === 53009) {
    return createError(
      "Source or destination HU was not found.",
      404,
      "HU_NOT_FOUND"
    );
  }

  if ([53010, 53019].includes(number)) {
    return createError(
      "Stock or contents have changed. " +
      "Reload both HUs.",
      409,
      "STALE_STOCK"
    );
  }

  if (number === 53007) {
    return createError(
      "Mixing system is busy.",
      503,
      "MIXING_BUSY"
    );
  }

  if (
    [53027, 53028, 53029].includes(number)
  ) {
    return createError(
      "Stock integrity validation failed. " +
      "The transaction was rejected.",
      409,
      "STOCK_INTEGRITY_ERROR"
    );
  }

  if (number === 53016) {
    return createError(
      "HU contents are not ready for mixing.",
      409,
      "CONTENTS_NOT_READY"
    );
  }

  if (number === 53026) {
    return createError(
      "Estimated destination fill exceeds 120%.",
      422,
      "CAPACITY_EXCEEDED"
    );
  }

  const messages = {
    53001: "Request ID is required.",
    53002: "Invalid HU number.",
    53003: "Source and destination must differ.",
    53004: "Invalid expected quantities.",
    53005: "Invalid transfer lines.",
    53006: "Invalid contents snapshot.",
    53011: "Source HU is empty.",
    53012: "Empty destination reuse is disabled.",
    53013: "Both HUs must be ACTIVE.",
    53014: "HU compatibility fields do not match.",
    53015: "Unsupported shipping classification.",
    53017: "Missing SKU or production order.",
    53018: "Different production orders require approval.",
    53020: "No transfer quantities provided.",
    53021: "Too many transfer lines.",
    53022: "Transfer quantity must be positive.",
    53023: "Requested source quantity is unavailable.",
    53024: "Transfer exceeds total source quantity.",
    53025: "Destination quantity exceeds supported range.",
  };

  if (messages[number]) {
    return createError(
      messages[number],
      number <= 53006 ? 400 : 422,
      `SQL_${number}`
    );
  }

  // Unknown database, timeout or driver errors
  // must not be treated as confirmed failures.

  return error;
}

// =========================================
// EXECUTE MIXING OPERATION
// =========================================

export async function saveMixingTransfer(input) {
  validateObject(input);

  const {
    sourceHU,
    destinationHU,
  } = validateCartonPair(input);

  const requestId = validateRequestId(
    input.requestId
  );

  const expectedSourceQty =
    validateQuantity(
      input.expectedSourceQty,
      "Expected source quantity"
    );

  const expectedDestinationQty =
    validateQuantity(
      input.expectedDestinationQty,
      "Expected destination quantity"
    );

  const expectedContents =
    validateExpectedContents(
      input.expectedContents
    );

  const lines = validateTransferLines(
    input.lines
  );

  const comments = validateComments(
    input.comments
  );

  const snapshotIds = new Set(
    expectedContents.map(
      (line) => line.contentId
    )
  );

  for (const line of lines) {
    if (!snapshotIds.has(line.contentId)) {
      throw createError(
        "Transfer line is missing from the " +
        "expected contents snapshot."
      );
    }
  }

  const transferTotal = lines.reduce(
    (sum, line) => sum + line.quantity,
    0
  );

  if (transferTotal > expectedSourceQty) {
    throw createError(
      "Transfer exceeds expected source quantity.",
      422,
      "INSUFFICIENT_QUANTITY"
    );
  }

  if (
    expectedDestinationQty +
    transferTotal > MAX_INT
  ) {
    throw createError(
      "Destination quantity exceeds supported range.",
      422,
      "QUANTITY_LIMIT"
    );
  }

  try {
    // Do not refresh the client's snapshot here.
    // SQL Server must validate the snapshot
    // that the employee actually reviewed.

    return await executeMixingTransfer({
      requestId,
      sourceHU,
      destinationHU,

      expectedSourceQty,
      expectedDestinationQty,

      expectedContents,
      lines,
      comments,
    });

  } catch (error) {
    throw translateSqlError(error);
  }
}

// =========================================
// MIXING HISTORY API
// =========================================

export async function getMixingHistory(
  query = {}
) {
  const rawPage = query.page ?? "1";
  const rawLimit = query.limit ?? "25";

  if (
    typeof rawPage !== "string" ||
    typeof rawLimit !== "string" ||

    !/^\d+$/.test(rawPage) ||

    !/^\d+$/.test(rawLimit)
  ) {
    throw createError(
      "Invalid pagination parameters."
    );
  }

  const page = Number(rawPage);
  const limit = Number(rawLimit);

  if (
    !Number.isSafeInteger(page) ||

    page < 1 ||

    page > 1000000 ||

    !Number.isSafeInteger(limit) ||

    limit < 1 ||

    limit > 100
  ) {
    throw createError(
      "Invalid page or limit."
    );
  }

  const search = query.search ?? "";

  if (
    typeof search !== "string" ||

    search.length > 200
  ) {
    throw createError(
      "History search cannot exceed 200 characters."
    );
  }

  return findMixingHistory({
    page,
    limit,
    search: search.trim(),
  });
}

// =========================================
// MIXING TRANSACTION DETAILS
// =========================================

export async function getMixingDetails(id) {
  const validId = validateId(id);

  const result = await findMixingDetails(
    validId
  );

  if (!result) {
    throw createError(
      "Mixing transaction not found.",
      404,
      "TRANSACTION_NOT_FOUND"
    );
  }

  return result;
}

// =========================================
// REQUEST STATUS
// =========================================

export async function getMixingRequestStatus(
  requestId
) {
  const validRequestId =
    validateRequestId(requestId);

  const result = await findMixingRequest(
    validRequestId
  );

  if (!result) {
    return {
      requestId: validRequestId,

      state: "NOT_FOUND",

      confirmed: false,

      message:
        "No committed transaction was found. " +
        "This does not confirm that an in-progress " +
        "request has failed.",
    };
  }

  return {
    requestId: validRequestId,

    state: "COMMITTED",

    confirmed: true,

    transaction: result.transaction,

    details: result.details,
  };
}
