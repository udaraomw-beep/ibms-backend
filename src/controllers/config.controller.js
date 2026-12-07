import { FEATURES } from "../config/features.js";

export function getFeatures(req, res) {
  res.json({
    status: "success",
    data: FEATURES,
  });
}