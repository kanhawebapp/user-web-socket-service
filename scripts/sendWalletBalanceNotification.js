import OneSignal from "@onesignal/node-onesignal";
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

// =============================================
// CONFIGURATION
// =============================================

const OFFER_AMOUNT = 25;
const OFFER_DESCRIPTION = "Christmas Offer";
const BATCH_SIZE = 200;

// Your account for notification-only testing
const TEST_MOBILE = "8307708102";
const TEST_DATABASE = "astro_prod_test";

const APP_ID = process.env.ONESIGNAL_APP_ID_TEST;
const REST_API_KEY = process.env.ONESIGNAL_REST_API_KEY_TEST;

const IS_SEND = process.argv.includes("--send");
const NO_NOTIFY = process.argv.includes("--no-notify");
const IS_TEST_NOTIFICATION = process.argv.includes("--test-notification");

const LIMIT_ARG = process.argv.find((arg) => arg.startsWith("--limit="));

const TEST_LIMIT = LIMIT_ARG ? Number(LIMIT_ARG.split("=")[1]) : null;

const CONFIRM_DB_ARG = process.argv.find((arg) =>
  arg.startsWith("--confirm-db="),
);

const CONFIRM_DB = CONFIRM_DB_ARG ? CONFIRM_DB_ARG.split("=")[1] : null;

let oneSignalClient = null;

// =============================================
// DATABASE HELPERS
// =============================================

function getDatabaseName() {
  if (!process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL is missing");
  }

  const databaseUrl = new URL(process.env.DATABASE_URL);
  return decodeURIComponent(databaseUrl.pathname.replace(/^\//, ""));
}

function validateDatabaseConfirmation(expectedDatabase) {
  const databaseName = getDatabaseName();

  if (databaseName !== expectedDatabase || CONFIRM_DB !== expectedDatabase) {
    throw new Error(
      `Database confirmation failed. Expected database: ${expectedDatabase}. ` +
        `Actual database: ${databaseName}. ` +
        `Pass --confirm-db=${expectedDatabase}`,
    );
  }
}

// =============================================
// VALIDATION
// =============================================

function validateConfiguration() {
  if (TEST_LIMIT !== null) {
    if (!Number.isSafeInteger(TEST_LIMIT) || TEST_LIMIT <= 0) {
      throw new Error("--limit must be a positive integer");
    }
  }

  if (IS_TEST_NOTIFICATION) {
    if (IS_SEND || NO_NOTIFY || TEST_LIMIT !== null) {
      throw new Error(
        "Do not combine --test-notification with --send, " +
          "--no-notify or --limit",
      );
    }

    validateDatabaseConfirmation(TEST_DATABASE);

    if (!APP_ID || !REST_API_KEY) {
      throw new Error("ONESIGNAL_APP_ID or ONESIGNAL_REST_API_KEY missing");
    }

    return;
  }

  if (IS_SEND) {
    validateDatabaseConfirmation(getDatabaseName());

    if (!NO_NOTIFY && (!APP_ID || !REST_API_KEY)) {
      throw new Error("ONESIGNAL_APP_ID or ONESIGNAL_REST_API_KEY missing");
    }
  }
}

// =============================================
// ONESIGNAL CLIENT
// =============================================

function getOneSignalClient() {
  if (!APP_ID || !REST_API_KEY) {
    throw new Error("OneSignal credentials missing");
  }

  if (!oneSignalClient) {
    oneSignalClient = new OneSignal.DefaultApi(
      OneSignal.createConfiguration({
        restApiKey: REST_API_KEY,
      }),
    );
  }

  return oneSignalClient;
}

// =============================================
// ONESIGNAL ERROR LOGGING
// =============================================

function logOneSignalError(error) {
  console.error("[OneSignal] Error message:", error?.message || error);

  const status = error?.status || error?.statusCode || error?.response?.status;

  const responseBody =
    error?.body || error?.response?.body || error?.response?.data;

  if (status) {
    console.error("[OneSignal] HTTP status:", status);
  }

  if (responseBody) {
    console.error(
      "[OneSignal] Response body:",
      typeof responseBody === "string"
        ? responseBody
        : JSON.stringify(responseBody, null, 2),
    );
  }
}

// =============================================
// TEST NOTIFICATION ONLY
// =============================================

async function sendTestNotification() {
  console.log("\n=================================");
  console.log(" ONESIGNAL NOTIFICATION TEST");
  console.log("=================================\n");

  console.log("Database:", getDatabaseName());
  console.log("Test mobile:", TEST_MOBILE);

  // Find exactly one active user
  const users = await prisma.user.findMany({
    where: {
      mobile: TEST_MOBILE,
      isActive: true,
      isDeleted: false,
    },
    take: 2,
    select: {
      id: true,
      name: true,
      mobile: true,
      countryCode: true,
      playerId: true,
    },
  });

  if (users.length === 0) {
    throw new Error(`No active user found for mobile ${TEST_MOBILE}`);
  }

  if (users.length > 1) {
    throw new Error(
      `Multiple active users found for mobile ${TEST_MOBILE}. ` +
        "Please identify the correct account before sending.",
    );
  }

  const user = users[0];

  if (typeof user.playerId !== "string" || !user.playerId.trim()) {
    throw new Error(`OneSignal Player ID is missing for ${TEST_MOBILE}`);
  }

  const playerId = user.playerId.trim();

  console.log("\nTest user details:");
  console.log("Name:", user.name);
  console.log("Mobile:", user.countryCode, user.mobile);
  console.log("Player ID:", playerId);

  console.log("\nSending notification to ONE subscription...");

  const client = getOneSignalClient();

  try {
    const response = await client.createNotification({
      app_id: APP_ID,

      // Send ONLY to this user's subscription ID
      include_subscription_ids: [playerId],

      headings: {
        en: "Santa Just Dropped a Christmas Gift For You 🎁",
      },

      contents: {
        en: "₹25 has been added to your wallet for your next consultation. Tap to start chatting!",
      },

      data: {
        type: "christmas_wallet_offer",
        screen: "wallet",
        amount: OFFER_AMOUNT,
        test: true,
      },
    });

    console.log("\n=================================");
    console.log(" ONESIGNAL API RESPONSE");
    console.log("=================================\n");

    console.log("Notification ID:", response?.id || "Not returned");

    console.log("Recipients:", response?.recipients ?? "Not returned");

    console.log("Full response:", JSON.stringify(response, null, 2));

    if (response?.recipients !== undefined && response.recipients === 0) {
      console.log(
        "\nWARNING: OneSignal accepted the request, " +
          "but reports zero recipients.",
      );
    } else {
      console.log("\nNotification request submitted to OneSignal.");
      console.log("Check OneSignal delivery status and your mobile device.");
    }
  } catch (error) {
    logOneSignalError(error);
    throw error;
  }

  console.log("\n=================================");
  console.log(" TEST COMPLETED");
  console.log("=================================");
  console.log("Wallet balance was NOT modified.");
  console.log("No other users were notified.");
}

// =============================================
// FETCH ELIGIBLE USERS IN BATCHES
// =============================================

async function getEligibleUsers(skip, take) {
  return prisma.user.findMany({
    where: {
      isActive: true,
      isDeleted: false,

      wallet: {
        is: {
          balanceCoins: {
            gt: 0,
          },
        },
      },
    },

    orderBy: {
      id: "asc",
    },

    skip,
    take,

    select: {
      id: true,
      name: true,
      playerId: true,

      wallet: {
        select: {
          id: true,
          balanceCoins: true,
        },
      },
    },
  });
}

// =============================================
// CHECK EXISTING CHRISTMAS CREDIT
// =============================================

async function isAlreadyCredited(walletId) {
  return prisma.walletTransaction.findFirst({
    where: {
      userWalletId: walletId,
      type: "CREDIT",
      description: OFFER_DESCRIPTION,
    },

    select: {
      id: true,
    },
  });
}

// =============================================
// CREDIT CHRISTMAS OFFER
// =============================================

async function creditChristmasOffer(user) {
  try {
    return await prisma.$transaction(async (tx) => {
      // Lock wallet row to prevent concurrent
      // credits from multiple instances of this script.

      const lockedWallet = await tx.$queryRaw`
        SELECT "id"
        FROM "UserWallet"
        WHERE "userId" = ${user.id}
        FOR UPDATE
      `;

      if (!lockedWallet.length) {
        return {
          success: false,
          reason: "WALLET_NOT_FOUND",
        };
      }

      // Fetch latest wallet balance after acquiring lock
      const wallet = await tx.userWallet.findUnique({
        where: {
          userId: user.id,
        },
      });

      if (!wallet || wallet.balanceCoins <= 0) {
        return {
          success: false,
          reason: "WALLET_BALANCE_NOT_ELIGIBLE",
        };
      }

      // Check duplicate transaction inside transaction
      const existingTransaction = await tx.walletTransaction.findFirst({
        where: {
          userWalletId: wallet.id,
          type: "CREDIT",
          description: OFFER_DESCRIPTION,
        },

        select: {
          id: true,
        },
      });

      if (existingTransaction) {
        return {
          success: false,
          reason: "ALREADY_CREDITED",
        };
      }

      const newBalance = wallet.balanceCoins + OFFER_AMOUNT;

      // Update wallet balance
      await tx.userWallet.update({
        where: {
          id: wallet.id,
        },

        data: {
          balanceCoins: {
            increment: OFFER_AMOUNT,
          },
        },
      });

      // Create wallet transaction history
      await tx.walletTransaction.create({
        data: {
          userWalletId: wallet.id,
          type: "CREDIT",
          coins: OFFER_AMOUNT,
          amount: OFFER_AMOUNT,
          description: OFFER_DESCRIPTION,
          updatedBalance: newBalance,
        },
      });

      return {
        success: true,
        userId: user.id,
        playerId: user.playerId,
        oldBalance: wallet.balanceCoins,
        newBalance,
      };
    });
  } catch (error) {
    console.error(
      `[Christmas Offer] Credit failed for ${user.id}:`,
      error.message,
    );

    return {
      success: false,
      reason: "CREDIT_FAILED",
    };
  }
}

// =============================================
// SEND ONESIGNAL CAMPAIGN NOTIFICATIONS
// =============================================

async function sendNotifications(playerIds) {
  const uniquePlayerIds = [
    ...new Set(
      playerIds
        .filter((id) => typeof id === "string")
        .map((id) => id.trim())
        .filter(Boolean),
    ),
  ];

  let submitted = 0;
  let failed = 0;

  if (!uniquePlayerIds.length) {
    return { submitted, failed };
  }

  const client = getOneSignalClient();

  for (let i = 0; i < uniquePlayerIds.length; i += BATCH_SIZE) {
    const batch = uniquePlayerIds.slice(i, i + BATCH_SIZE);

    try {
      const response = await client.createNotification({
        app_id: APP_ID,

        include_subscription_ids: batch,

        // UPDATED CHRISTMAS NOTIFICATION TITLE
        headings: {
          en: "Santa Just Dropped a Christmas Gift For You 🎁",
        },

        // UPDATED CHRISTMAS NOTIFICATION MESSAGE
        contents: {
          en: "₹25 has been added to your wallet for your next consultation. Tap to start chatting!",
        },

        data: {
          type: "christmas_wallet_offer",
          screen: "wallet",
          amount: OFFER_AMOUNT,
        },
      });

      submitted += batch.length;

      console.log(
        `[OneSignal] Submitted: ${batch.length}`,
        "Notification ID:",
        response?.id || "Not returned",
        "Recipients:",
        response?.recipients ?? "Not returned",
      );
    } catch (error) {
      failed += batch.length;
      logOneSignalError(error);
    }
  }

  return { submitted, failed };
}

// =============================================
// MAIN
// =============================================

async function main() {
  try {
    validateConfiguration();

    // =========================================
    // NOTIFICATION-ONLY TEST MODE
    // This runs BEFORE the campaign.
    // It does not credit any wallet.
    // =========================================

    if (IS_TEST_NOTIFICATION) {
      await sendTestNotification();
      return;
    }

    // =========================================
    // NORMAL CHRISTMAS CAMPAIGN
    // =========================================

    console.log("\n=================================");
    console.log(" CHRISTMAS WALLET OFFER");
    console.log("=================================\n");

    console.log("Offer amount:", OFFER_AMOUNT);
    console.log("Description:", OFFER_DESCRIPTION);
    console.log("Batch size:", BATCH_SIZE);
    console.log("Mode:", IS_SEND ? "SEND" : "DRY RUN");
    console.log("Notifications:", NO_NOTIFY ? "DISABLED" : "ENABLED");
    console.log("Testing limit:", TEST_LIMIT ?? "NONE");

    if (process.env.DATABASE_URL) {
      const db = new URL(process.env.DATABASE_URL);
      console.log("Database:", getDatabaseName());
      console.log("Database host:", db.hostname);
    }

    let skip = 0;
    let processed = 0;

    let alreadyCredited = 0;
    let creditCount = 0;
    let creditFailed = 0;
    let notEligible = 0;

    let notificationSubmitted = 0;
    let notificationFailed = 0;

    let alreadyCreditedDryRun = 0;

    const maxUsers = TEST_LIMIT ?? Infinity;

    // =========================================
    // PROCESS USERS IN BATCHES
    // =========================================

    while (processed < maxUsers) {
      const remaining = maxUsers - processed;
      const take = Math.min(BATCH_SIZE, remaining);

      const users = await getEligibleUsers(skip, take);

      if (!users.length) {
        break;
      }

      console.log(`\nProcessing batch: ${Math.floor(skip / BATCH_SIZE) + 1}`);

      const notificationPlayerIds = [];

      for (const user of users) {
        processed++;

        // =====================================
        // DRY RUN
        // =====================================

        if (!IS_SEND) {
          const existing = await isAlreadyCredited(user.wallet.id);

          if (existing) {
            alreadyCreditedDryRun++;
          }

          continue;
        }

        // =====================================
        // ACTUAL WALLET CREDIT
        // =====================================

        const result = await creditChristmasOffer(user);

        if (result.success) {
          creditCount++;

          console.log(
            `[CREDITED] ${user.name || user.id}: ` +
              `${result.oldBalance} -> ${result.newBalance}`,
          );

          if (!NO_NOTIFY && result.playerId?.trim()) {
            notificationPlayerIds.push(result.playerId.trim());
          }
        } else if (result.reason === "ALREADY_CREDITED") {
          alreadyCredited++;

          console.log(`[ALREADY CREDITED] ${user.name || user.id}`);

          // Send notification to previously credited users also
          if (
            !NO_NOTIFY &&
            typeof user.playerId === "string" &&
            user.playerId.trim()
          ) {
            notificationPlayerIds.push(user.playerId.trim());
          }
        } else if (
          result.reason === "WALLET_BALANCE_NOT_ELIGIBLE" ||
          result.reason === "WALLET_NOT_FOUND"
        ) {
          notEligible++;
        } else {
          creditFailed++;

          console.log(`[FAILED] ${user.id}: ${result.reason}`);
        }
      }

      // =======================================
      // SEND NOTIFICATIONS FOR THIS BATCH
      // =======================================

      if (IS_SEND && !NO_NOTIFY) {
        const notificationResult = await sendNotifications(
          notificationPlayerIds,
        );

        notificationSubmitted += notificationResult.submitted;
        notificationFailed += notificationResult.failed;
      }

      console.log(`Processed so far: ${processed}`);

      skip += users.length;

      if (users.length < take) {
        break;
      }
    }

    // =========================================
    // FINAL SUMMARY
    // =========================================

    console.log("\n=================================");
    console.log(" CHRISTMAS OFFER SUMMARY");
    console.log("=================================\n");

    console.log("Users processed:", processed);

    if (!IS_SEND) {
      const pendingUsers = Math.max(0, processed - alreadyCreditedDryRun);

      console.log("Already credited:", alreadyCreditedDryRun);
      console.log("Users pending credit:", pendingUsers);

      console.log("Expected total bonus:", pendingUsers * OFFER_AMOUNT);

      console.log("\nDRY RUN COMPLETED");
      console.log("No wallet changes or notifications made.");
    } else {
      console.log("Successfully credited:", creditCount);
      console.log("Already credited:", alreadyCredited);
      console.log("Not eligible during processing:", notEligible);
      console.log("Credit failures:", creditFailed);

      console.log("Total bonus coins added:", creditCount * OFFER_AMOUNT);

      console.log("Notifications submitted:", notificationSubmitted);
      console.log("Notification failures:", notificationFailed);

      console.log("\nCHRISTMAS OFFER COMPLETED");
    }

    if (NO_NOTIFY) {
      console.log("\nOneSignal notifications were disabled.");
    }
  } catch (error) {
    console.error("\n[Christmas Offer] Main error:", error.message || error);

    process.exitCode = 1;
  } finally {
    await prisma.$disconnect();
  }
}

main();
