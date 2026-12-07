
import {
  findLocationByQR,
  findActiveLocations,
} from "../repositories/location.repository.js";

import { FEATURES } from "../config/features.js";

export async function validateDeskLocation(input) {
  if (!FEATURES.deskLocation) {
    return null;
  }

  const qrValue =
    typeof input === "string"
      ? input.trim()
      : "";

  if (!qrValue || qrValue.length > 200) {
    const error = new Error(
      "Enter a valid desk location QR value."
    );

    error.statusCode = 400;
    throw error;
  }

  const location = await findLocationByQR(qrValue);

  if (!location || !location.is_active) {
    const error = new Error(
      "Unknown or inactive desk location."
    );

    error.statusCode = 404;
    throw error;
  }

  return {
    id: location.id,
    locationName: location.location_name,
    qrValue: location.qr_value,
  };
}

export async function getActiveLocations() {
  return findActiveLocations();
}
