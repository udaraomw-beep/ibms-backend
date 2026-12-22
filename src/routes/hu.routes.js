import express from "express";

import { getHU } from "../controllers/hu.controller.js";
import { revalidateReviewHU } from "../services/huRevalidation.service.js";

const router = express.Router();

router.get("/lookup/:hu", getHU);

router.post("/revalidate/:hu", async (req, res) => {
  try {
    // Keep the 20-digit barcode as a string.
    const result = await revalidateReviewHU(req.params.hu);

    if (!result.activated) {
      return res.status(422).json({
        status: "error",
        message: "HU remains in Review. Check the validation warnings.",
        data: result,
      });
    }

    return res.status(200).json({
      status: "success",
      message: "HU revalidated and activated.",
      data: result,
    });
  } catch (error) {
    const statusCode = error.statusCode;

    if (Number.isInteger(statusCode) && statusCode >= 400 && statusCode < 500) {
      return res.status(statusCode).json({
        status: "error",
        message: error.message,
      });
    }

    console.error("HU revalidation failed:", error.message);

    return res.status(500).json({
      status: "error",
      message: "Could not complete HU revalidation.",
    });
  }
});

export default router;
