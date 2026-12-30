import "dotenv/config";
import bcrypt from "bcryptjs";
import { connectDB, sql } from "../config/db.js";

const ALLOWED_DATABASES = new Set(["IBMS_DB_VAVUNIYA", "IBMS_TEST_DB"]);

const PASSWORD_HASH_ROUNDS = 12;

async function createMainAdmin() {
  const configuredDatabase = process.env.DB_DATABASE?.trim();
  const username = process.env.IBMS_ADMIN_USERNAME?.trim();
  const password = process.env.IBMS_ADMIN_PASSWORD;

  if (
    !configuredDatabase ||
    !ALLOWED_DATABASES.has(configuredDatabase.toUpperCase())
  ) {
    throw new Error(
      "Set DB_DATABASE to IBMS_DB_VAVUNIYA or IBMS_TEST_DB in backend/.env.",
    );
  }

  if (!username || username.length > 64) {
    throw new Error("IBMS_ADMIN_USERNAME must contain 1 to 64 characters.");
  }

  if (!password || password.trim().length < 12) {
    throw new Error(
      "Set IBMS_ADMIN_PASSWORD to a password with at least 12 characters.",
    );
  }

  if (Buffer.byteLength(password, "utf8") > 72) {
    throw new Error("IBMS_ADMIN_PASSWORD must be 72 UTF-8 bytes or fewer.");
  }

  const passwordHash = await bcrypt.hash(password, PASSWORD_HASH_ROUNDS);
  const pool = await connectDB();

  try {
    const result = await pool
      .request()
      .input("expectedDatabase", sql.NVarChar(128), configuredDatabase)
      .input("username", sql.NVarChar(64), username)
      .input("passwordHash", sql.VarChar(255), passwordHash).query(`
        SET NOCOUNT ON;
        SET XACT_ABORT ON;
        SET ANSI_NULLS ON;
        SET ANSI_PADDING ON;
        SET ANSI_WARNINGS ON;
        SET ARITHABORT ON;
        SET CONCAT_NULL_YIELDS_NULL ON;
        SET QUOTED_IDENTIFIER ON;
        SET NUMERIC_ROUNDABORT OFF;

        IF DB_NAME() <> @expectedDatabase
          THROW 51810, 'The connected database does not match DB_DATABASE. Setup stopped.', 1;

        IF OBJECT_ID(N'dbo.ibms_users', N'U') IS NULL
           OR OBJECT_ID(N'dbo.ibms_sessions', N'U') IS NULL
           OR OBJECT_ID(N'dbo.ibms_activity_history', N'U') IS NULL
          THROW 51811, 'The IBMS authentication tables are missing. Check the database setup.', 1;

        BEGIN TRY
          BEGIN TRANSACTION;

          DECLARE @lockResult int;

          EXEC @lockResult = sys.sp_getapplock
            @Resource = N'IBMS_CREATE_FIRST_MAIN_ADMIN',
            @LockMode = 'Exclusive',
            @LockOwner = 'Transaction',
            @LockTimeout = 10000;

          IF @lockResult < 0
            THROW 51812, 'Another admin setup is running. Try again shortly.', 1;

          IF EXISTS (
            SELECT 1
            FROM dbo.ibms_users WITH (UPDLOCK, HOLDLOCK)
            WHERE is_main_admin = 1
          )
            THROW 51813, 'A Main Admin already exists in this database. No account was changed.', 1;

          IF EXISTS (
            SELECT 1
            FROM dbo.ibms_users WITH (UPDLOCK, HOLDLOCK)
            WHERE username = @username
          )
            THROW 51814, 'This username already exists. Choose a different username.', 1;

          INSERT INTO dbo.ibms_users (
            username,
            password_hash,
            role_code,
            is_main_admin,
            is_active,
            must_change_password
          )
          VALUES (
            @username,
            @passwordHash,
            'ADMIN',
            1,
            1,
            0
          );

          DECLARE @userId int = CONVERT(int, SCOPE_IDENTITY());

          INSERT INTO dbo.ibms_activity_history (
            actor_user_id,
            action_code,
            target_user_id,
            details
          )
          VALUES (
            NULL,
            'MAIN_ADMIN_CREATED',
            @userId,
            N'First Main Admin created by the setup script.'
          );

          COMMIT TRANSACTION;

          SELECT
            DB_NAME() AS database_name,
            @userId AS user_id,
            @username AS username;
        END TRY
        BEGIN CATCH
          IF XACT_STATE() <> 0
            ROLLBACK TRANSACTION;

          THROW;
        END CATCH;
      `);

    const admin = result.recordset[0];
    console.log(`Main Admin created in ${admin.database_name}.`);
    console.log(`Username: ${admin.username}`);
    console.log(`User ID: ${admin.user_id}`);
  } finally {
    await pool.close();
  }
}

createMainAdmin().catch((error) => {
  console.error(`Main Admin setup stopped: ${error.message}`);
  process.exitCode = 1;
});
