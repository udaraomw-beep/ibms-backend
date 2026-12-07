
import "dotenv/config";

// Maximum HU-In batch size
const configuredBatchSize = Number(
  process.env.HU_IN_MAX_BATCH_SIZE || 500
);

const maxBatchSize =
  Number.isSafeInteger(configuredBatchSize) &&
  configuredBatchSize >= 1 &&
  configuredBatchSize <= 1000
    ? configuredBatchSize
    : 500;

// Application feature configuration
export const FEATURES = Object.freeze({
  deskLocation:
    process.env.FEATURE_DESK_LOCATION !== "false",

  // Reserved for future implementation
  nsLc: false,

  // HU-In bulk registration
  huInMaxBatchSize: maxBatchSize,
});
