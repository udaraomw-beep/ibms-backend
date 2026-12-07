import express from "express";

import {
  validateLocation,
  getLocations,
} from "../controllers/location.controller.js";

const router = express.Router();

router.get("/", getLocations);

router.post("/validate", validateLocation);

export default router;