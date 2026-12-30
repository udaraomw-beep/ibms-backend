import { randomUUID } from "node:crypto";
import {
  registerHU,
  registerBulkHUs,
  getHUInHistory,
} from "../services/huIn.service.js";

function registrationContext(req) {
  const actorUserId = Number(req.user?.id);

  if (
    !Number.isInteger(actorUserId) ||
    actorUserId < 1 ||
    actorUserId > 2147483647
  ) {
    throw Object.assign(new Error("Please sign in before registering HUs."), {
      statusCode: 401,
    });
  }

  return {
    actorUserId,
    registrationBatchId: randomUUID(),
  };
}

export async function createHUIn(req, res) {
  try {
    const context = registrationContext(req);
    const result = await registerHU(req.body || {}, context);

    return res.status(201).json({
      status: "success",
      message: result.message,
      data: result.stock,
      warnings: result.warnings,
    });
  } catch (error) {
    console.error("HU-In registration failed:", error.message);

    return res.status(error.statusCode || 500).json({
      status: "error",
      message: error.statusCode ? error.message : "Unable to register HU.",
    });
  }
}

export async function createBulkHUIn(req, res) {
  try {
    const context = registrationContext(req);
    const result = await registerBulkHUs(req.body || {}, context);
    return res.status(200).json(result);
  } catch (error) {
    console.error("Bulk HU-In registration failed:", error.message);

    return res.status(error.statusCode || 500).json({
      status: "error",
      message: error.statusCode
        ? error.message
        : "Unable to process HU registration batch.",
    });
  }
}

export async function getHistory(req, res) {
  try {
    const result = await getHUInHistory(req.query);

    return res.json({
      status: "success",
      data: result.records,
      pagination: {
        page: result.page,
        limit: result.limit,
        total: result.total,
        totalPages: Math.ceil(result.total / result.limit),
      },
    });
  } catch (error) {
    console.error("HU-In history failed:", error.message);

    return res.status(error.statusCode || 500).json({
      status: "error",
      message: error.statusCode
        ? error.message
        : "Unable to retrieve HU-In history.",
    });
  }
}
