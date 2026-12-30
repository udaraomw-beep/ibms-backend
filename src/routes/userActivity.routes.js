import express from "express";
import { connectDB, sql } from "../config/db.js";

const router = express.Router();

function positiveInteger(value, maximum) {
  if (typeof value !== "string" || !/^[1-9]\d*$/.test(value)) {
    return null;
  }

  const number = Number(value);
  return Number.isSafeInteger(number) && number <= maximum ? number : null;
}

function validCursor(value) {
  return (
    typeof value === "string" &&
    /^[1-9]\d{0,18}$/.test(value) &&
    BigInt(value) <= 9223372036854775807n
  );
}

// GET /api/users/activity?userId=2&limit=25
router.get("/activity", async (req, res, next) => {
  res.set("Cache-Control", "no-store");

  if (!req.user?.id) {
    return res.status(401).json({
      status: "error",
      message: "Please sign in.",
    });
  }

  if (req.user.role !== "ADMIN") {
    return res.status(403).json({
      status: "error",
      message: "Admin access is required to view user activity.",
    });
  }

  const limit =
    req.query.limit === undefined ? 25 : positiveInteger(req.query.limit, 100);

  const userId =
    req.query.userId === undefined
      ? null
      : positiveInteger(req.query.userId, 2147483647);

  const before = req.query.before;

  if (req.query.userId !== undefined && userId === null) {
    return res.status(400).json({
      status: "error",
      message: "Invalid account ID.",
    });
  }

  if (limit === null || (before !== undefined && !validCursor(before))) {
    return res.status(400).json({
      status: "error",
      message: "Invalid activity history page.",
    });
  }

  try {
    const pool = await connectDB();

    const result = await pool
      .request()
      .input("viewerId", sql.Int, req.user.id)
      .input("userId", sql.Int, userId)
      .input("limit", sql.Int, limit)
      .input("before", sql.VarChar(19), before ?? null).query(`
        SET NOCOUNT ON;

        IF NOT EXISTS (
          SELECT 1
          FROM dbo.ibms_users
          WHERE user_id = @viewerId
            AND is_active = 1
            AND role_code = 'ADMIN'
        )
        BEGIN
          THROW 51001, 'Admin access is required to view user activity.', 1;
        END;

        DECLARE @page TABLE (
          activity_id bigint PRIMARY KEY
        );

        INSERT INTO @page (activity_id)
        SELECT TOP (@limit + 1) a.activity_id
        FROM dbo.ibms_activity_history AS a
        WHERE (
            @userId IS NULL
            OR a.actor_user_id = @userId
            OR a.target_user_id = @userId
          )
          AND (
            @before IS NULL
            OR a.activity_id < CONVERT(bigint, @before)
          )
        ORDER BY a.activity_id DESC;

        SELECT
          CONVERT(varchar(20), a.activity_id) AS id,
          CONVERT(varchar(27), CAST(a.occurred_at_utc AS datetime2(3)), 126)
            + 'Z' AS occurredAt,

          a.action_code AS actionCode,
          a.actor_user_id AS actorId,
          actor.username AS actorUsername,
          a.target_user_id AS targetId,
          target.username AS targetUsername,

          CONVERT(char(36), a.sent_batch_id) AS sentBatchId,
          a.sent_cartons AS sentCartons,
          CONVERT(varchar(20), a.sent_pieces) AS sentPieces,

          CONVERT(char(36), a.hu_in_registration_batch_id)
            AS huInRegistrationBatchId,

          CONVERT(char(36), a.hu_out_queue_entry_id) AS huOutQueueEntryId,
          CONVERT(char(36), a.hu_out_queue_batch_id) AS huOutQueueBatchId,
          a.hu_out_carton_hu AS huOutCartonHU,
          a.hu_out_desk_id AS huOutDeskId,
          a.hu_out_desk_name AS huOutDeskName,

          a.mix_source_hu AS mixSourceHU,
          a.mix_destination_hu AS mixDestinationHU,
          a.mix_pieces_moved AS mixPiecesMoved

        FROM @page AS p
        JOIN dbo.ibms_activity_history AS a
          ON a.activity_id = p.activity_id
        LEFT JOIN dbo.ibms_users AS actor
          ON actor.user_id = a.actor_user_id
        LEFT JOIN dbo.ibms_users AS target
          ON target.user_id = a.target_user_id
        ORDER BY p.activity_id DESC;

        -- Fetch every successful HU for the displayed registrations.
        -- The extra activity used to detect the next page needs no details.
        SELECT
          CONVERT(varchar(20), h.registration_activity_id) AS activityId,
          h.handling_unit_id AS hu,
          h.desk_location_name AS deskLocation,
          CONVERT(varchar(27), CAST(h.registered_at AS datetime2(3)), 126)
            + 'Z' AS registeredAt
        FROM (
          SELECT TOP (@limit) activity_id
          FROM @page
          ORDER BY activity_id DESC
        ) AS displayed
        JOIN dbo.hu_in_history AS h
          ON h.registration_activity_id = displayed.activity_id
        ORDER BY displayed.activity_id DESC, h.id;
      `);

    const [activityRows, huRows] = result.recordsets;
    const activities = activityRows.slice(0, limit);
    const registrations = new Map();

    for (const activity of activities) {
      if (activity.actionCode === "HU_IN_REGISTERED") {
        activity.registeredHUs = [];
        registrations.set(activity.id, activity);
      }
    }

    for (const { activityId, hu, deskLocation, registeredAt } of huRows) {
      const registration = registrations.get(activityId);

      if (registration) {
        registration.registeredHUs.push({ hu, deskLocation, registeredAt });
      }
    }

    for (const registration of registrations.values()) {
      registration.registeredHUCount = registration.registeredHUs.length;
      registration.deskLocations = [
        ...new Set(
          registration.registeredHUs
            .map((item) => item.deskLocation)
            .filter((name) => name != null && name !== ""),
        ),
      ];
    }

    const nextCursor =
      activityRows.length > limit ? activities[activities.length - 1].id : null;

    return res.json({ status: "success", activities, nextCursor });
  } catch (error) {
    const code = Number(error.number ?? error.originalError?.info?.number);

    if (code === 51001) {
      return res.status(403).json({
        status: "error",
        message: "Admin access is required to view user activity.",
      });
    }

    return next(error);
  }
});

export default router;
