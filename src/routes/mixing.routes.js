
import express from "express";

import {
  getContents,
  previewTransfer,
  createTransfer,
  getHistory,
  getHistoryDetails,
  getRequestStatus,
} from "../controllers/mixing.controller.js";

const router = express.Router();

// =========================================
// DISABLE CACHING OF OPERATIONAL STOCK
// =========================================

router.use((req, res, next) => {
  res.set("Cache-Control", "no-store");

  next();
});

// =========================================
// CARTON CONTENTS
// =========================================

router.get(
  "/contents/:hu",
  getContents
);

// =========================================
// PREVIEW TRANSFER
// =========================================

router.post(
  "/preview",
  previewTransfer
);

// =========================================
// EXECUTE TRANSFER
// =========================================

router.post(
  "/transfer",
  createTransfer
);

// =========================================
// TRANSACTION HISTORY
// =========================================

router.get(
  "/history",
  getHistory
);

router.get(
  "/history/:id",
  getHistoryDetails
);

// =========================================
// VERIFY REQUEST STATUS
// =========================================

router.get(
  "/requests/:requestId",
  getRequestStatus
);

export default router;
