
import {
  getCartonContents,
  previewMixing,
  saveMixingTransfer,
  getMixingHistory,
  getMixingDetails,
  getMixingRequestStatus,
} from "../services/mixing.service.js";

// =========================================
// ERROR RESPONSE
// =========================================

function handleError(
  res,
  error,
  options = {}
) {
  console.error(
    "Mixing API error:",
    {
      message: error.message,
      code: error.code,
      number: error.number,
      requestId: options.requestId,
    }
  );

  const statusCode =
    Number.isInteger(error.statusCode) &&
    error.statusCode >= 400 &&
    error.statusCode <= 599

      ? error.statusCode

      : 500;

  // Unknown transfer failures may have occurred
  // after SQL Server committed the operation.

  if (
    options.isTransfer &&
    statusCode === 500
  ) {
    return res.status(500).json({
      status: "unconfirmed",

      code: "TRANSFER_RESULT_UNCONFIRMED",

      message:
        "The transfer result could not be confirmed. " +
        "Check the request status before repeating " +
        "the operation.",

      requestId:
        options.requestId || null,
    });
  }

  return res.status(statusCode).json({
    status: "error",

    code:
      statusCode === 500
        ? "INTERNAL_ERROR"
        : error.code || "REQUEST_ERROR",

    message:
      statusCode === 500

        ? "Unable to complete mixing request."

        : error.message,
  });
}

// =========================================
// GET CARTON CONTENTS
// =========================================

export async function getContents(req, res) {
  try {
    const data = await getCartonContents(
      req.params.hu
    );

    return res.json({
      status: "success",
      data,
    });

  } catch (error) {
    return handleError(res, error);
  }
}

// =========================================
// PREVIEW MIXING
// =========================================

export async function previewTransfer(req, res) {
  try {
    const data = await previewMixing(
      req.body
    );

    return res.json({
      status: "success",

      message: data.valid

        ? "Transfer preview is valid."

        : "Transfer preview contains validation errors.",

      data,
    });

  } catch (error) {
    return handleError(res, error);
  }
}

// =========================================
// SAVE MIXING TRANSFER
// =========================================

export async function createTransfer(req, res) {
  try {
    const data = await saveMixingTransfer(
      req.body
    );

    return res.status(201).json({
      status: "success",

      message:
        "Mixing operation saved successfully.",

      data,
    });

  } catch (error) {
    return handleError(
      res,
      error,
      {
        isTransfer: true,

        requestId:
          req.body?.requestId,
      }
    );
  }
}

// =========================================
// GET MIXING HISTORY
// =========================================

export async function getHistory(req, res) {
  try {
    const result = await getMixingHistory(
      req.query
    );

    return res.json({
      status: "success",

      data: result.records,

      pagination: {
        page: result.page,
        limit: result.limit,
        total: result.total,

        totalPages: Math.ceil(
          result.total / result.limit
        ),
      },
    });

  } catch (error) {
    return handleError(res, error);
  }
}

// =========================================
// GET TRANSACTION DETAILS
// =========================================

export async function getHistoryDetails(
  req,
  res
) {
  try {
    const data = await getMixingDetails(
      req.params.id
    );

    return res.json({
      status: "success",
      data,
    });

  } catch (error) {
    return handleError(res, error);
  }
}

// =========================================
// GET REQUEST STATUS
// =========================================

export async function getRequestStatus(
  req,
  res
) {
  try {
    const data =
      await getMixingRequestStatus(
        req.params.requestId
      );

    return res.json({
      status: "success",
      data,
    });

  } catch (error) {
    return handleError(res, error);
  }
}
