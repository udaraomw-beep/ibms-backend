import express from "express";
import bcrypt from "bcryptjs";
import { connectDB, sql } from "../config/db.js";
import userActivityRoutes from "./userActivity.routes.js";

const router = express.Router();

const userColumns = `
  user_id AS id,
  username,
  role_code AS role,
  is_main_admin AS isMainAdmin,
  is_active AS isActive,
  must_change_password AS mustChangePassword,
  created_at_utc AS createdAt
`;

function fail(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

function endpoint(handler) {
  return (req, res, next) => {
    Promise.resolve(handler(req, res)).catch(next);
  };
}

function targetId(req) {
  const raw = req.params.id;
  const id = Number(raw);

  if (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(id) || id > 2147483647) {
    throw fail(400, "Invalid user ID.");
  }

  return id;
}

function validatePassword(password) {
  if (
    typeof password !== "string" ||
    password.length < 12 ||
    Buffer.byteLength(password, "utf8") > 72 ||
    !password.trim()
  ) {
    throw fail(
      400,
      "Use a password of at least 12 characters and at most 72 UTF-8 bytes.",
    );
  }
}

function validateUsername(value) {
  const username = typeof value === "string" ? value.trim() : "";

  if (!/^[A-Za-z0-9._-]{3,50}$/.test(username)) {
    throw fail(
      400,
      "Use 3–50 letters, numbers, dots, underscores or hyphens for the username.",
    );
  }

  return username;
}

// index.js runs requireAuth before mounting this router.
router.use((req, res, next) => {
  res.set("Cache-Control", "no-store");

  if (!req.user) {
    return res.status(401).json({
      status: "error",
      message: "Please log in.",
    });
  }

  if (req.user.role !== "ADMIN") {
    return res.status(403).json({
      status: "error",
      message: "Admin access required.",
    });
  }

  next();
});

// userActivity.routes.js defines GET /activity.
// Full endpoint: GET /api/users/activity
router.use(userActivityRoutes);

async function asAdmin(actorId, work) {
  const pool = await connectDB();
  const tx = pool.transaction();
  let rolledBack = false;

  tx.on("rollback", () => {
    rolledBack = true;
  });

  await tx.begin();

  try {
    // Hold the actor's role and active status stable until commit.
    const { recordset } = await tx.request().input("actor", sql.Int, actorId)
      .query(`
        SELECT user_id AS id, is_main_admin AS isMainAdmin
        FROM dbo.ibms_users WITH (UPDLOCK, HOLDLOCK)
        WHERE user_id = @actor
          AND is_active = 1
          AND role_code = 'ADMIN';
      `);

    if (!recordset.length) {
      throw fail(403, "Active Admin access required.");
    }

    const result = await work(tx, recordset[0]);
    await tx.commit();
    return result;
  } catch (error) {
    if (!rolledBack) {
      try {
        await tx.rollback();
      } catch (rollbackError) {
        console.error(
          "User management rollback failed:",
          rollbackError.message,
        );
      }
    }

    if ([2601, 2627].includes(error.number)) {
      throw fail(409, "That username already exists.");
    }

    if (error.number === 1205) {
      throw fail(409, "Another account update was running. Please retry.");
    }

    throw error;
  }
}

async function editableUser(tx, actor, id) {
  const { recordset } = await tx.request().input("id", sql.Int, id).query(`
      SELECT ${userColumns}
      FROM dbo.ibms_users WITH (UPDLOCK, HOLDLOCK)
      WHERE user_id = @id;
    `);

  const user = recordset[0];

  if (!user) {
    throw fail(404, "User not found.");
  }

  if (user.isMainAdmin || Number(actor.id) === id) {
    throw fail(403, "This account is protected from management changes.");
  }

  if (user.role !== "USER" && !actor.isMainAdmin) {
    throw fail(403, "Only the Main Admin can manage an Admin account.");
  }

  return user;
}

async function revokeSessions(tx, id) {
  await tx.request().input("id", sql.Int, id).query(`
      UPDATE dbo.ibms_sessions
      SET revoked_at_utc = SYSUTCDATETIME()
      WHERE user_id = @id
        AND revoked_at_utc IS NULL;
    `);
}

async function audit(tx, actor, target, action) {
  await tx
    .request()
    .input("actor", sql.Int, actor.id)
    .input("target", sql.Int, target)
    .input("action", sql.NVarChar(50), action).query(`
      INSERT INTO dbo.ibms_activity_history
        (actor_user_id, target_user_id, action_code)
      VALUES (@actor, @target, @action);
    `);
}

// GET /api/users
router.get(
  "/",
  endpoint(async (req, res) => {
    const users = await asAdmin(req.user.id, async (tx) => {
      const result = await tx.request().query(`
        SELECT ${userColumns}
        FROM dbo.ibms_users
        ORDER BY username, user_id;
      `);

      return result.recordset;
    });

    res.json({ status: "success", users });
  }),
);

// POST /api/users
router.post(
  "/",
  endpoint(async (req, res) => {
    const {
      username: rawUsername,
      password,
      role,
      isMainAdmin,
    } = req.body || {};

    const username = validateUsername(rawUsername);
    validatePassword(password);

    if ((role !== undefined && role !== "USER") || isMainAdmin !== undefined) {
      throw fail(
        400,
        "Create a User first. Use the role endpoint for promotion.",
      );
    }

    const hash = await bcrypt.hash(password, 12);

    const user = await asAdmin(req.user.id, async (tx, actor) => {
      const result = await tx
        .request()
        .input("username", sql.NVarChar(50), username)
        .input("hash", sql.NVarChar(255), hash).query(`
          INSERT INTO dbo.ibms_users
            (username, password_hash, role_code, is_main_admin,
             is_active, must_change_password)
          OUTPUT
            inserted.user_id AS id,
            inserted.username,
            inserted.role_code AS role
          VALUES (@username, @hash, 'USER', 0, 1, 0);
        `);

      const created = result.recordset[0];
      await audit(tx, actor, created.id, "USER_CREATED");
      return created;
    });

    res.status(201).json({ status: "success", user });
  }),
);

// PATCH /api/users/:id/status
router.patch(
  "/:id/status",
  endpoint(async (req, res) => {
    const id = targetId(req);
    const isActive = req.body?.isActive;

    if (typeof isActive !== "boolean") {
      throw fail(400, "isActive must be true or false.");
    }

    await asAdmin(req.user.id, async (tx, actor) => {
      const user = await editableUser(tx, actor, id);

      if (Boolean(user.isActive) === isActive) return;

      await tx
        .request()
        .input("id", sql.Int, id)
        .input("active", sql.Bit, isActive).query(`
          UPDATE dbo.ibms_users
          SET is_active = @active
          WHERE user_id = @id;
        `);

      if (!isActive) await revokeSessions(tx, id);

      await audit(tx, actor, id, isActive ? "USER_ENABLED" : "USER_DISABLED");
    });

    res.json({ status: "success", id, isActive });
  }),
);

// POST /api/users/:id/reset-password
router.post(
  "/:id/reset-password",
  endpoint(async (req, res) => {
    const id = targetId(req);
    const password = req.body?.password;

    validatePassword(password);
    const hash = await bcrypt.hash(password, 12);

    await asAdmin(req.user.id, async (tx, actor) => {
      await editableUser(tx, actor, id);

      await tx
        .request()
        .input("id", sql.Int, id)
        .input("hash", sql.NVarChar(255), hash).query(`
          UPDATE dbo.ibms_users
          SET password_hash = @hash
          WHERE user_id = @id;
        `);

      await revokeSessions(tx, id);
      await audit(tx, actor, id, "PASSWORD_RESET");
    });

    res.json({
      status: "success",
      message: "Password reset. Existing sessions revoked.",
    });
  }),
);

// PATCH /api/users/:id/role
router.patch(
  "/:id/role",
  endpoint(async (req, res) => {
    const id = targetId(req);
    const role = req.body?.role;

    if (!["ADMIN", "USER"].includes(role)) {
      throw fail(400, "role must be ADMIN or USER.");
    }

    await asAdmin(req.user.id, async (tx, actor) => {
      if (!actor.isMainAdmin) {
        throw fail(403, "Only the Main Admin can change roles.");
      }

      const user = await editableUser(tx, actor, id);
      if (user.role === role) return;

      await tx
        .request()
        .input("id", sql.Int, id)
        .input("role", sql.VarChar(10), role).query(`
          UPDATE dbo.ibms_users
          SET role_code = @role
          WHERE user_id = @id;
        `);

      await revokeSessions(tx, id);
      await audit(
        tx,
        actor,
        id,
        role === "ADMIN" ? "ADMIN_GRANTED" : "ADMIN_REMOVED",
      );
    });

    res.json({ status: "success", id, role });
  }),
);

export default router;
