import { randomUUID } from "node:crypto";

import {
  sendAstrologerNotification,
} from "./notificationService.js";

export const handleAcceptChat = async (roomId, prisma, redis, pubClient) => {
  const intake = await prisma.intake.findFirst({
    where: { chatId: roomId },
  });

  if (!intake) {
    throw new Error("Chat request not found");
  }

  const astrologer = await prisma.astrologer.findUnique({
    where: {
      id: intake.astrologerId,
    },
    include: {
      pricing: {
        where: {
          type: "CHAT",
          isActive: true,
        },
      },
    },
  });

  if (!astrologer) {
    throw new Error("Astrologer not found");
  }

  const chatPricing = astrologer.pricing.find((p) => p.type === "CHAT");

  if (!chatPricing) {
    throw new Error("CHAT pricing not configured");
  }

  // -----------------------------------
  // GET USER OFFER USAGE
  // -----------------------------------

  let userOfferUsage = await prisma.userOfferUsage.findUnique({
    where: {
      userId: intake.userId,
    },
  });

  if (!userOfferUsage) {
    userOfferUsage = await prisma.userOfferUsage.create({
      data: {
        userId: intake.userId,
      },
    });
  }

  // -----------------------------------
  // GET GLOBAL PRICING CONFIG
  // -----------------------------------

  const pricingConfig = await prisma.pricingConfig.findFirst();

  // -----------------------------------
  // GET ACTIVE ASTROLOGER OFFER
  // -----------------------------------

  const activeOffer = await prisma.astrologerOffer.findFirst({
    where: {
      astrologerId: intake.astrologerId,
      isActive: true,
    },
    include: {
      offer: true,
    },
    orderBy: {
      updatedAt: "desc",
    },
  });
  // -----------------------------------
  // PRICE PRIORITY LOGIC
  // -----------------------------------

  let ratePerMin = Math.round(chatPricing.price);

  let appliedOffer = "NORMAL";

  /**
   * FIRST TIME OFFER
   */
  if (pricingConfig?.isFirstOfferEnabled && !userOfferUsage.firstOfferUsedAt) {
    ratePerMin = Number(pricingConfig.firstChatPrice);

    appliedOffer = "FIRST_TIME_OFFER";
  } else if (
    /**
     * SECOND TIME OFFER
     */
    pricingConfig?.isSecondOfferEnabled &&
    !userOfferUsage.secondOfferUsedAt
  ) {
    ratePerMin = Number(pricingConfig.secondChatPrice);

    appliedOffer = "SECOND_TIME_OFFER";

    console.log("Applying SECOND_TIME_OFFER:", ratePerMin);
  } else if (pricingConfig?.isGlobalOfferEnabled) {
    /**
     * GLOBAL OFFER
     */
    ratePerMin = Number(pricingConfig.globalChatPrice);

    appliedOffer = "GLOBAL_OFFER";
  } else if (
    /**
     * ASTROLOGER SPECIAL OFFER
     * (Birthday / Diwali / New Year etc)
     */
    activeOffer?.offer &&
    activeOffer.offer.isActive &&
    Number(activeOffer.offer.price) > 0
  ) {
    ratePerMin = Number(activeOffer.offer.price);

    appliedOffer = "ASTROLOGER_SPECIAL_OFFER";
  }

  console.log("Final Rate Per Min:", ratePerMin);

  console.log("Applied Offer:", appliedOffer);

  // -----------------------------------
  // CREATE SESSION
  // -----------------------------------

  const [session] = await prisma.$transaction([
    prisma.session.create({
      data: {
        userId: intake.userId,
        astrologerId: intake.astrologerId,
        type: "CHAT",
        status: "ONGOING",
        ratePerMin,
        source: intake.source,
        roomId: roomId,
        startedAt: new Date(),
      },
    }),

    prisma.astrologer.update({
      where: {
        id: intake.astrologerId,
      },
      data: {
        isBusy: true,
      },
    }),
  ]);

  // -----------------------------------
  // RESERVE OFFER IMMEDIATELY
  // PREVENT MULTIPLE CHATS USING SAME OFFER
  // -----------------------------------

  if (appliedOffer === "FIRST_TIME_OFFER") {
    await prisma.userOfferUsage.update({
      where: {
        userId: intake.userId,
      },
      data: {
        firstOfferUsedAt: new Date(),
        usedFirst: true,
      },
    });
  }

  if (appliedOffer === "SECOND_TIME_OFFER") {
    await prisma.userOfferUsage.update({
      where: {
        userId: intake.userId,
      },
      data: {
        secondOfferUsedAt: new Date(),
        usedSecond: true,
      },
    });
  }


  //-------start user wallet--------
  // =====================================================
  // 7. GET USER WALLET
  // =====================================================

  const userWallet = await prisma.userWallet.findUnique({
    where: {
      userId: intake.userId,
    },
    select: {
      id: true,
      balanceCoins: true,
      lockedCoins: true,
    },
  });

  if (!userWallet && ratePerMin > 0) {
    throw new Error("User wallet not found");
  }

  const balanceCoins = Number(
    userWallet?.balanceCoins ?? 0,
  );

  const lockedCoins = Number(
    userWallet?.lockedCoins ?? 0,
  );

  if (
    !Number.isFinite(balanceCoins) ||
    !Number.isFinite(lockedCoins) ||
    lockedCoins < 0
  ) {
    throw new Error("Invalid user wallet balance");
  }

  // const availableBalance = Math.max(
  //   0,
  //   balanceCoins - lockedCoins,
  // );

  // =====================================================
  // 8. CALCULATE AVAILABLE CHAT MINUTES
  // =====================================================

  let minutes = 0;

  // -----------------------------------------------------
  // FREE CHAT OFFER
  // -----------------------------------------------------

  // if (ratePerMin === 0) {
  //   if (
  //     !Number.isFinite(offerMinutes) ||
  //     offerMinutes <= 0
  //   ) {
  //     throw new Error("Free chat duration is not configured");
  //   }

  //   minutes = Math.floor(offerMinutes);
  // }

  // -----------------------------------------------------
  // PAID CHAT
  // -----------------------------------------------------

 
    minutes = Math.floor(
      balanceCoins / ratePerMin,
    );
  

  // -----------------------------------------------------
  // VALIDATE AVAILABLE CHAT TIME
  // -----------------------------------------------------

  // if (minutes <= 0) {
  //   throw new Error(
  //     "Insufficient wallet balance to start chat",
  //   );
  // }
  //-----------End user wallet---

  // -----------------------------------
  // REDIS
  // -----------------------------------

  const multi = redis.multi();

  //multi.sRem(`user_in_queue:${intake.astrologerId}`, intake.userId);
  multi.sRem(`user_in_queue`, intake.userId);

  multi.set(
    `active_chat:${roomId}`,
    JSON.stringify({
      sessionId: session.id,
      userId: intake.userId,
      astrologerId: intake.astrologerId,
      startTime: Date.now(),
      appliedOffer,
      ratePerMin,
      chatTime:minutes
    }),
    { EX: 3600 },
  );

  multi.set(`current_chat:${intake.astrologerId}`, roomId, { EX: 3600 });
  multi.set(`current_user_chat:${intake.userId}`, roomId, { EX: 3600 });
  multi.set(`cleanup_:${roomId}_${intake.astrologerId}_${intake.userId}`, "1", {
    EX: 3600,
  });

  multi.del(`request_data:${roomId}`);

  await multi.exec();

  return session;
};

export const finalizeChatSession = async (roomId, prisma, redis, astroId) => {
  console.log("finalizeChatSession", roomId, astroId);
  let lockKey = null;
  let lockValue = null;

  try {
    /* =========================
       GET ACTIVE CHAT DATA
    ========================= */
    const activeChatData = await redis.get(`active_chat:${roomId}`);

    let parsedActiveChat = null;
    let activeSessionId = null;
    let userId=null;

    if (activeChatData) {
      parsedActiveChat = JSON.parse(activeChatData);
      activeSessionId = parsedActiveChat.sessionId;
      userId=parsedActiveChat.userId;
    }

    /* =========================
       GET ALL MESSAGES FROM REDIS
    ========================= */
    const messages = await redis.lRange(`chat_messages:${roomId}`, 0, -1);

    /* =========================
       ATTACH SESSION ID
    ========================= */
    const parsedMessages = messages.map((m) => {
      const parsed = JSON.parse(m);

      return {
        ...parsed,
        session_id: parsed.session_id || activeSessionId,
      };
    });

    /* =========================
       FRAUD DETECTION LOGIC
    ========================= */
    const fraudFlags = await prisma.fraudFlag.findMany({
      select: {
        keyword: true,
      },
    });

    const fraudKeywords = fraudFlags.map((f) => f.keyword.toLowerCase().trim());

    const fraudLogs = [];

    for (const msg of parsedMessages) {
      if (!msg.message) continue;

      const messageText = msg.message.toLowerCase();

      const matchedKeywords = fraudKeywords.filter((keyword) =>
        messageText.includes(keyword),
      );

      if (matchedKeywords.length > 0) {
        fraudLogs.push({
          orderId: msg.msg_id,

          sessionId: msg.session_id || null,

          senderId: msg.sender_id || null,

          senderName: msg.sender || null,

          receiverId: msg.received_id || null,

          receiverName: msg.sender == "user" ? "Astrologer" : "User",

          message: msg.message,

          matchedKeywords,

          status: "PENDING",
        });
      }
    }

    /* =========================
       SAVE MESSAGES
    ========================= */
    if (parsedMessages.length > 0) {
      await prisma.message.createMany({
        data: parsedMessages.map((msg) => ({
          msgId: msg.msg_id,

          roomId: msg.room_id,

          senderId: msg.sender_id,

          receiverId: msg.received_id,

          message: msg.message,

          image: msg.image,

          sender: msg.sender,

          replyTo: msg.replyTo,

          sessionId: msg.session_id || null,
          time: msg.time,
        })),

        skipDuplicates: true,
      });
    }

    /* =========================
       SAVE FRAUD LOGS
    ========================= */
    if (fraudLogs.length > 0) {
      await prisma.fraudLog.createMany({
        data: fraudLogs,
        skipDuplicates: true,
      });
    }

    /* =========================
       DELETE REDIS CHAT LIST
    ========================= */
    await redis.del(`chat_messages:${roomId}`);

    const currentRoom = await redis.get(`current_chat:${astroId}`);
    const current_user_chat = await redis.get(`current_user_chat:${userId}`);

    if (currentRoom) {
      await redis.del(`current_chat:${astroId}`);
    }
    if (current_user_chat) {
      await redis.del(`current_user_chat:${userId}`);
    }

    /* =========================
       COMPLETE SESSION + WALLET
    ========================= */
    if (parsedActiveChat) {
      const parsed = parsedActiveChat;

      lockKey = `finalize_lock:${parsed.sessionId}`;

      lockValue = `${Date.now()}_${Math.random()}`;

      const isLocked = await redis.set(lockKey, lockValue, "NX", "EX", 30);

      if (!isLocked) {
        return;
      }

      const existingTx = await prisma.walletTransaction.findFirst({
        where: {
          sessionId: parsed.sessionId,
        },
      });

      if (existingTx) return;

      await prisma.$transaction(async (tx) => {
        const session = await tx.session.findUnique({
          where: {
            id: parsed.sessionId,
          },
          include: {
            astrologer: {
              include: {
                pricing: {
                  where: {
                    type: "CHAT",
                    isActive: true,
                  },
                },
              },
            },
          },
        });

        if (!session) {
          throw new Error("Session not found");
        }

        if (session.status === "COMPLETED") {
          return;
        }

        /* =========================
             CALCULATE DURATION
          ========================= */

        const now = new Date();
        const startedAt = new Date(session.startedAt);

        const durationSec = Math.floor((now - startedAt) / 1000);
        const ratePerMin = session.ratePerMin || 0;

        // First 30 seconds are free
        let billableMinutes = 0;
        let coinsDeducted = 0;

        if (durationSec >= 30) {
          billableMinutes = Math.ceil((durationSec - 30) / 60);

          coinsDeducted = billableMinutes * ratePerMin;
        }

        const chatPricing = session.astrologer.pricing[0];

        if (!chatPricing) {
          throw new Error("Chat pricing not configured");
        }

        const commissionPercent = chatPricing.commissionPercent ?? 50;
        const commission = Number(
          ((coinsDeducted * commissionPercent) / 100).toFixed(2),
        );
        //const coinsEarned = coinsDeducted - commission;
        const coinsEarned = commission;
        const dhwaniEarned = coinsDeducted - commission;
        /* =========================
             USER WALLET
          ========================= */
        const userWallet = await tx.userWallet.findUnique({
          where: {
            userId: session.userId,
          },
        });
        //await redis.sRem(`user_in_queue:${astroId}`, session.userId);
        await redis.sRem(`user_in_queue`, session.userId);
        await redis.del(`cleanup_:${roomId}_${astroId}_${session.userId}`);

        // if (!userWallet) {
        //   throw new Error("User wallet not found");
        // }

        /* =========================
             ASTRO WALLET
          ========================= */
        const astroWallet = await tx.astrologerWallet.upsert({
          where: {
            astrologerId: session.astrologerId,
          },

          update: {},

          create: {
            astrologerId: session.astrologerId,

            balanceCoins: 0,

            totalEarned: 0,

            totalWithdrawn: 0,
          },
        });

        /* =========================
             BALANCE CHECK
          ========================= */
        if (coinsDeducted > 0) {
          if (!userWallet) {
            throw new Error("User wallet not found");
          }

          if (userWallet.balanceCoins < coinsDeducted) {
            throw new Error("Insufficient balance");
          }

          await tx.userWallet.update({
            where: {
              id: userWallet.id,
            },
            data: {
              balanceCoins: {
                decrement: coinsDeducted,
              },
            },
          });

          await tx.walletTransaction.create({
            data: {
              userWalletId: userWallet.id,
              sessionId: session.id,
              type: "DEBIT",
              coins: coinsDeducted,
              amount: coinsDeducted,
              description: "Chat session deduction",
            },
          });
        } else {
          console.log(
            "FREE CHAT: No user wallet debit required because coinsDeducted = 0",
          );
        }

        /* =========================
             ASTRO CREDIT
          ========================= */
        await tx.astrologerWallet.update({
          where: {
            id: astroWallet.id,
          },
          data: {
            balanceCoins: {
              increment: coinsEarned,
            },

            totalEarned: {
              increment: coinsEarned,
            },

            pendingAmount: {
              increment: coinsEarned,
            },
          },
        });

        /* =========================
             ASTRO TRANSACTION
          ========================= */
        await tx.walletTransaction.create({
          data: {
            astrologerWalletId: astroWallet.id,

            sessionId: session.id,

            type: "CREDIT",

            coins: coinsEarned,
            amount: coinsEarned,

            description: "Chat session earning",
          },
        });

        /* =========================
             UPDATE SESSION
          ========================= */
        await Promise.all([
          tx.session.update({
            where: {
              id: session.id,
            },
            data: {
              status: "COMPLETED",
              endedAt: now,
              durationSec,
              coinsDeducted,
              coinsEarned: dhwaniEarned,
              commission,
            },
          }),

          tx.astrologer.update({
            where: {
              id: session.astrologerId,
            },
            data: {
              isBusy: false,
            },
          }),
        ]);

        //update  PricingConfig usage count
      });

      /* =========================
         DELETE ACTIVE CHAT
      ========================= */
      await redis.del(`active_chat:${roomId}`);
    }

    return true;
  } catch (error) {
    console.error("finalizeChatSession error:", error);

    throw error;
  } finally {
    try {
      if (lockKey && lockValue) {
        const currentValue = await redis.get(lockKey);

        if (currentValue === lockValue) {
          await redis.del(lockKey);
        }
      }
    } catch (err) {
      console.error("Lock cleanup error:", err);
    }
  }
};

export const finalizeChatSessionByAdmin = async (
  roomId,
  prisma,
  redis,
  astroId,
  sessionId,
) => {
  let lockKey = null;
  let lockValue = null;

  try {
    /* =========================
       GET ACTIVE CHAT DATA
    ========================= */
    console.log(
      "----------finalizeChatSessionByAdmin----------",
      roomId,
      astroId,
      sessionId,
    );
    const activeChatData = await redis.get(`active_chat:${roomId}`);
    console.log("----------activeChatData----------", activeChatData);

    let parsedActiveChat = null;
    let activeSessionId = null;
     let userId = null;

    if (activeChatData) {
      parsedActiveChat = JSON.parse(activeChatData);
      activeSessionId = parsedActiveChat.sessionId;
      userId = parsedActiveChat.userId;
    }
    /* =========================
       GET ALL MESSAGES FROM REDIS
    ========================= */
    const messages = await redis.lRange(`chat_messages:${roomId}`, 0, -1);

    /* =========================
       ATTACH SESSION ID
    ========================= */
    const parsedMessages = messages.map((m) => {
      const parsed = JSON.parse(m);

      return {
        ...parsed,
        session_id: parsed.session_id || activeSessionId,
      };
    });

    /* =========================
       FRAUD DETECTION LOGIC
    ========================= */
    const fraudFlags = await prisma.fraudFlag.findMany({
      select: {
        keyword: true,
      },
    });
    const fraudKeywords = fraudFlags.map((f) => f.keyword.toLowerCase().trim());

    const fraudLogs = [];

    for (const msg of parsedMessages) {
      if (!msg.message) continue;

      const messageText = msg.message.toLowerCase();

      const matchedKeywords = fraudKeywords.filter((keyword) =>
        messageText.includes(keyword),
      );

      if (matchedKeywords.length > 0) {
        fraudLogs.push({
          orderId: msg.msg_id,

          sessionId: msg.session_id || null,

          senderId: msg.sender_id || null,

          senderName: msg.sender || null,

          receiverId: msg.received_id || null,

          receiverName: msg.sender == "user" ? "Astrologer" : "User",

          message: msg.message,

          matchedKeywords,

          status: "PENDING",
        });
      }
    }

    /* =========================
       SAVE MESSAGES
    ========================= */
    if (parsedMessages.length > 0) {
      await prisma.message.createMany({
        data: parsedMessages.map((msg) => ({
          msgId: msg.msg_id,

          roomId: msg.room_id,

          senderId: msg.sender_id,

          receiverId: msg.received_id,

          message: msg.message,

          image: msg.image,

          sender: msg.sender,

          replyTo: msg.replyTo,

          sessionId: msg.session_id || null,
          time: msg.time,
        })),

        skipDuplicates: true,
      });
    }

    /* =========================
       SAVE FRAUD LOGS
    ========================= */
    if (fraudLogs.length > 0) {
      await prisma.fraudLog.createMany({
        data: fraudLogs,
        skipDuplicates: true,
      });
    }

    /* =========================
       DELETE REDIS CHAT LIST
    ========================= */
    await redis.del(`chat_messages:${roomId}`);
    const currentRoom = await redis.get(`current_chat:${astroId}`);
    const current_user_chat = await redis.get(`current_user_chat:${userId}`);
    if (currentRoom) {
      await redis.del(`current_chat:${astroId}`);
    }
    if (current_user_chat) {
      await redis.del(`current_user_chat:${userId}`);
    }
    /* =========================
       COMPLETE SESSION + WALLET
    ========================= */
    if (parsedActiveChat) {
      const parsed = parsedActiveChat;

      lockKey = `finalize_lock:${parsed.sessionId}`;

      lockValue = `${Date.now()}_${Math.random()}`;

      const isLocked = await redis.set(lockKey, lockValue, "NX", "EX", 30);

      if (!isLocked) {
        return;
      }
      const existingTx = await prisma.walletTransaction.findFirst({
        where: {
          sessionId: parsed.sessionId,
        },
      });

      if (existingTx) return;
      await prisma.$transaction(async (tx) => {
        const session = await tx.session.findUnique({
          where: {
            id: parsed.sessionId,
          },
          include: {
            astrologer: {
              include: {
                pricing: {
                  where: {
                    type: "CHAT",
                    isActive: true,
                  },
                },
              },
            },
          },
        });
        if (!session) {
          throw new Error("Session not found");
        }

        if (session.status === "COMPLETED") {
          return;
        }

        /* =========================
             CALCULATE DURATION
          ========================= */

        const now = new Date();
        const startedAt = new Date(session.startedAt);

        const durationSec = Math.floor((now - startedAt) / 1000);
        const ratePerMin = session.ratePerMin || 1;
        console.log("durationSec---------------:", durationSec);
        console.log("ratePerMin---------------:", ratePerMin);

        // First 30 seconds are free
        let billableMinutes = 0;
        let coinsDeducted = 0;

        if (durationSec >= 30) {
          billableMinutes = Math.ceil((durationSec - 30) / 60);

          coinsDeducted = billableMinutes * ratePerMin;
        }
        const chatPricing = session.astrologer.pricing[0];

        if (!chatPricing) {
          throw new Error("Chat pricing not configured");
        }

        const commissionPercent = chatPricing.commissionPercent ?? 50;

        const commission = Math.floor(
          (coinsDeducted * commissionPercent) / 100,
        );

        const coinsEarned = coinsDeducted - commission;
        /* =========================
             USER WALLET
          ========================= */
        const userWallet = await tx.userWallet.findUnique({
          where: {
            userId: session.userId,
          },
        });

        //await redis.sRem(`user_in_queue:${astroId}`, session.userId);
        await redis.sRem(`user_in_queue`, session.userId);
        await redis.del(`cleanup_:${roomId}_${astroId}_${session.userId}`);
        if (!userWallet) {
          throw new Error("User wallet not found");
        }
        /* =========================
             UPDATE SESSION
          ========================= */

        await Promise.all([
          tx.session.update({
            where: {
              id: session.id,
            },
            data: {
              status: "COMPLETED",
              endedAt: now,
              durationSec: 0,
              coinsDeducted: 0,
              coinsEarned: 0,
              commission: 0,
              by: "chat ended by admin",
            },
          }),

          tx.astrologer.update({
            where: {
              id: session.astrologerId,
            },
            data: {
              isBusy: false,
            },
          }),
        ]);

      });

      /* =========================
         DELETE ACTIVE CHAT
      ========================= */
      await redis.del(`active_chat:${roomId}`);
    } else {
      //if chat are stuck in session and status is ongoing
      await prisma.$transaction(async (tx) => {
        const session = await tx.session.findUnique({
          where: {
            id: sessionId,
          },
          include: {
            astrologer: {
              include: {
                pricing: {
                  where: {
                    type: "CHAT",
                    isActive: true,
                  },
                },
              },
            },
          },
        });

        if (!session) {
          throw new Error("Session not found");
        }

        if (session.status === "COMPLETED") {
          return;
        }

        const now = new Date();
        await Promise.all([
          tx.session.update({
            where: {
              id: session.id,
            },
            data: {
              status: "COMPLETED",
              endedAt: now,
              durationSec: 0,
              coinsDeducted: 0,
              coinsEarned: 0,
              commission: 0,
              by: "chat ended by admin",
            },
          }),

          tx.astrologer.update({
            where: {
              id: session.astrologerId,
            },
            data: {
              isBusy: false,
            },
          }),
        ]);

        //update  PricingConfig usage count
      });
    }

    return true;
  } catch (error) {
    console.error("finalizeChatSession error:", error);

    throw error;
  } finally {
    try {
      if (lockKey && lockValue) {
        const currentValue = await redis.get(lockKey);

        if (currentValue === lockValue) {
          await redis.del(lockKey);
        }
      }
    } catch (err) {
      console.error("Lock cleanup error:", err);
    }
  }
};

export const processNextRequest = async (
  astrologerId,
  redis,
  pubClient,
) => {
  if (!astrologerId) {
    console.warn(
      "[processNextRequest] Astrologer ID missing",
    );

    return null;
  }

  const queueKey = `queue:${astrologerId}`;

  const lockKey = `process_queue_lock:${astrologerId}`;

  const lockValue = randomUUID();

  let lockAcquired = false;

  try {
    // =====================================================
    // STEP 1: ACQUIRE DISTRIBUTED LOCK
    // =====================================================

    const lock = await redis.set(lockKey, lockValue, {
      NX: true,
      EX: 30,
    });

    if (!lock) {
      console.log(
        "[processNextRequest] Already processing:",
        astrologerId,
      );

      return null;
    }

    lockAcquired = true;

    console.log(
      "[processNextRequest] Started:",
      astrologerId,
    );

    // =====================================================
    // STEP 2: CHECK CURRENT ACTIVE CHAT
    // =====================================================

    const currentChatRoom = await redis.get(
      `current_chat:${astrologerId}`,
    );

    if (currentChatRoom) {
      const activeChat = await redis.exists(
        `active_chat:${currentChatRoom}`,
      );

      if (activeChat) {
        console.log(
          "[processNextRequest] Astrologer has active chat:",
          currentChatRoom,
        );

        return null;
      }
    }

    // =====================================================
    // STEP 3: CHECK CURRENT ACTIVE CALL
    // =====================================================

    const currentCallRoom = await redis.get(
      `current_call:${astrologerId}`,
    );

    if (currentCallRoom) {
      const activeCall = await redis.exists(
        `active_call:${currentCallRoom}`,
      );

      if (activeCall) {
        console.log(
          "[processNextRequest] Astrologer has active call:",
          currentCallRoom,
        );

        return null;
      }
    }

    // =====================================================
    // STEP 4: GET FIRST QUEUE ITEM
    // =====================================================

    const queueItem = await redis.lIndex(queueKey, 0);

    if (!queueItem) {
      console.log(
        "[processNextRequest] Queue is empty:",
        astrologerId,
      );

      return null;
    }

    let parsedQueue;

    try {
      parsedQueue = JSON.parse(queueItem);
    } catch (error) {
      console.error(
        "[processNextRequest] Invalid queue JSON:",
        error,
      );

      return null;
    }

    const nextRoomId = parsedQueue.roomId;

    const type = String(
      parsedQueue.type || "",
    ).toLowerCase();

    if (!nextRoomId) {
      console.error(
        "[processNextRequest] Room ID missing",
      );

      return null;
    }

    if (!["chat", "call"].includes(type)) {
      console.error(
        "[processNextRequest] Invalid request type:",
        type,
      );

      return null;
    }

    // =====================================================
    // STEP 5: PREVENT INFINITE RECURSION
    // =====================================================

    const isActive = await redis.exists(
      `active_${type}:${nextRoomId}`,
    );

    if (isActive) {
      console.log(
        "[processNextRequest] First room already active:",
        nextRoomId,
      );

      return null;
    }

    // =====================================================
    // STEP 6: PREVENT DUPLICATE REQUEST DISPATCH
    // =====================================================

    const dispatchedKey =
      `request_dispatched:${nextRoomId}`;

    const alreadyDispatched = await redis.exists(
      dispatchedKey,
    );

    if (alreadyDispatched) {
      console.log(
        "[processNextRequest] Request already dispatched:",
        nextRoomId,
      );

      return null;
    }

    // =====================================================
    // STEP 7: GET REQUEST DATA
    // =====================================================

    const requestDataKey =
      `request_data:${nextRoomId}`;

    const data = await redis.get(requestDataKey);

    if (!data) {
      console.warn(
        "[processNextRequest] Request data missing:",
        nextRoomId,
      );

      return null;
    }

    let parsed;

    try {
      parsed = JSON.parse(data);
    } catch (error) {
      console.error(
        "[processNextRequest] Invalid request data:",
        error,
      );

      return null;
    }

    // =====================================================
    // STEP 8: CREATE REQUEST PAYLOAD
    // =====================================================

    const payload = {
      room_id: nextRoomId,

      message: `${type} request sent successfully`,

      userName: parsed.userName || "",

      gender: parsed.gender,

      dateOfBirth: parsed.dateOfBirth,

      timeOfBirth: parsed.timeOfBirth,

      placeOfBirth:
        parsed.placeOfBirth || parsed.location || "",

      occupation: parsed.occupation || "",

      location: parsed.location || "",

      astro_id: astrologerId,

      user_id:
        parsed.user_id || parsedQueue.user_id,

      is_promotional:
        parsed.is_promotional ?? true,

      maximum_time:
        parsed.maximum_time ??
        parsedQueue.maximum_time ??
        0,

      user_image: parsed.user_image || "",

      phoneNumber: parsed.phoneNumber || "",

      source: parsed.source,
    };

    // =====================================================
    // STEP 9: ATOMIC QUEUE CHECK AND DISPATCH
    // =====================================================

    const dispatchScript = `
      if redis.call("GET", KEYS[1]) ~= ARGV[1] then
        return -4
      end

      if redis.call("LINDEX", KEYS[2], 0) ~= ARGV[2] then
        return -1
      end

      if redis.call("EXISTS", KEYS[3]) == 1 then
        return -2
      end

      if redis.call("GET", KEYS[4]) ~= ARGV[3] then
        return -3
      end

      local marked = redis.call(
        "SET",
        KEYS[5],
        ARGV[1],
        "NX",
        "EX",
        120
      )

      if not marked then
        return -2
      end

      local subscribers = redis.call(
        "PUBLISH",
        ARGV[4],
        ARGV[5]
      )

      return subscribers
    `;

    const result = await redis.eval(dispatchScript, {
      keys: [
        lockKey,
        queueKey,
        `active_${type}:${nextRoomId}`,
        requestDataKey,
        dispatchedKey,
      ],

      arguments: [
        lockValue,
        queueItem,
        data,
        `${type}_requests`,
        JSON.stringify(payload),
      ],
    });

    // Negative result means validation failed.
    // Zero means no Redis subscribers.
    // Push notification may still be possible.

    if (result < 0) {
      console.warn(
        "[processNextRequest] Request not dispatched:",
        {
          roomId: nextRoomId,
          result,
        },
      );

      return null;
    }

    console.log(
      "[processNextRequest] Redis publish completed:",
      {
        astrologerId,
        roomId: nextRoomId,
        type,
        subscribers: result,
      },
    );

    // =====================================================
    // STEP 10: SEND ASTROLOGER PUSH NOTIFICATION
    // =====================================================

    let notificationResult = null;

    const notifyKey =
      `notify:${type}:${nextRoomId}`;

    try {
      // ---------------------------------------------
      // Prevent duplicate push notifications and
      // recheck that the request is still pending.
      // ---------------------------------------------

      const notificationScript = `
        if redis.call("GET", KEYS[1]) ~= ARGV[1] then
          return 0
        end

        if redis.call("LINDEX", KEYS[2], 0) ~= ARGV[2] then
          return 0
        end

        if redis.call("EXISTS", KEYS[3]) == 1 then
          return 0
        end

        if redis.call("EXISTS", KEYS[4]) == 0 then
          return 0
        end

        local marked = redis.call(
          "SET",
          KEYS[5],
          ARGV[1],
          "NX",
          "EX",
          120
        )

        if marked then
          return 1
        end

        return 0
      `;

      const shouldSendNotification =
        await redis.eval(notificationScript, {
          keys: [
            dispatchedKey,
            queueKey,
            `active_${type}:${nextRoomId}`,
            requestDataKey,
            notifyKey,
          ],

          arguments: [
            lockValue,
            queueItem,
          ],
        });

      if (shouldSendNotification) {
        // ---------------------------------------------
        // CHAT NOTIFICATION
        // ---------------------------------------------

        if (type === "chat") {
          notificationResult =
            await sendAstrologerNotification(
              redis,
              astrologerId,
              "New Chat Request",
              `${payload.userName || "A user"} wants to chat with you.`,
              {
                ...payload,

                type: "chat",

                idd: nextRoomId,
              },
            );
        }

        // ---------------------------------------------
        // CALL NOTIFICATION
        // ---------------------------------------------

        else if (type === "call") {
          notificationResult =
            await sendAstrologerNotification(
              redis,
              astrologerId,
              "Incoming Call",
              `${payload.userName || "A user"} is calling you.`,
              {
                type: "call",

                room_id: nextRoomId,

                callerId: payload.user_id,

                receiverId: astrologerId,

                callTime: payload.maximum_time,

                userName: payload.userName,

                user_image: payload.user_image,

                source: payload.source,

                idd: nextRoomId,
              },
            );
        }

        console.log(
          "[processNextRequest] Notification result:",
          {
            astrologerId,
            roomId: nextRoomId,
            type,
            notificationResult,
          },
        );

        // ---------------------------------------------
        // Allow notification retry if push was not sent
        // ---------------------------------------------

        if (!notificationResult?.success) {
          await redis.eval(
            `
            if redis.call("GET", KEYS[1]) == ARGV[1] then
              return redis.call("DEL", KEYS[1])
            end

            return 0
            `,
            {
              keys: [notifyKey],
              arguments: [lockValue],
            },
          );
        }
      } else {
        console.log(
          "[processNextRequest] Notification skipped. Duplicate or request no longer pending:",
          nextRoomId,
        );
      }

    } catch (notificationError) {
      console.error(
        "[processNextRequest] Push notification error:",
        notificationError,
      );

      // Release only our own notification marker.

      try {
        await redis.eval(
          `
          if redis.call("GET", KEYS[1]) == ARGV[1] then
            return redis.call("DEL", KEYS[1])
          end

          return 0
          `,
          {
            keys: [notifyKey],
            arguments: [lockValue],
          },
        );
      } catch (cleanupError) {
        console.error(
          "[processNextRequest] Notification cleanup error:",
          cleanupError,
        );
      }
    }

    // =====================================================
    // STEP 11: CHECK DISPATCH RESULT
    // =====================================================

    const socketPublished = result > 0;

    const pushSent =
      notificationResult?.success === true;

    if (!socketPublished && !pushSent) {
      console.warn(
        "[processNextRequest] No socket subscribers and push not confirmed:",
        {
          astrologerId,
          roomId: nextRoomId,
          type,
        },
      );

      // Allow a future invocation to retry dispatch.

      await redis.eval(
        `
        if redis.call("GET", KEYS[1]) == ARGV[1] then
          return redis.call("DEL", KEYS[1])
        end

        return 0
        `,
        {
          keys: [dispatchedKey],
          arguments: [lockValue],
        },
      );

      return null;
    }

    // =====================================================
    // STEP 12: KEEP REQUEST DATA UNTIL ACCEPT OR REJECT
    // =====================================================

    console.log(
      "[processNextRequest] Request dispatch completed:",
      {
        astrologerId,
        roomId: nextRoomId,
        type,
        subscribers: result,
        pushSent,
        notificationReason:
          notificationResult?.reason || null,
      },
    );

    return nextRoomId;

  } catch (error) {
    console.error(
      "[processNextRequest] Error:",
      error,
    );

    return null;

  } finally {
    // =====================================================
    // STEP 13: RELEASE ONLY OUR OWN LOCK
    // =====================================================

    if (lockAcquired) {
      try {
        await redis.eval(
          `
          if redis.call("GET", KEYS[1]) == ARGV[1] then
            return redis.call("DEL", KEYS[1])
          end

          return 0
          `,
          {
            keys: [lockKey],
            arguments: [lockValue],
          },
        );

      } catch (error) {
        console.error(
          "[processNextRequest] Lock release error:",
          error,
        );
      }
    }
  }
};
export const handleReject = async (roomId, prisma, redis, pubClient, by) => {
  try {
    console.log("handleReject---------:", roomId, by);
    const intake = await prisma.intake.findFirst({
      where: { chatId: roomId },
    });

    if (!intake) return null;

    const queueKey = `queue:${intake.astrologerId}`;
    // get full queue
    const queueList = await redis.lRange(queueKey, 0, -1);

    let matchedItem = null;

    //  find correct JSON string
    for (const item of queueList) {
      const parsed = JSON.parse(item);
      if (parsed.roomId === roomId) {
        matchedItem = item;
        break;
      }
    }

    const multi = redis.multi();

    // remove exact match
    if (matchedItem) {
      multi.lRem(queueKey, 0, matchedItem);
    }

    // remove user from set
    // const check = await redis.sRem(
    //   `user_in_queue:${intake.astrologerId}`,
    //   intake.userId,
    // );

    const check = await redis.sRem(`user_in_queue`, intake.userId);

    multi.del(`request_data:${roomId}`);
    multi.del(`cleanup_:${roomId}_${intake.astrologerId}_${intake.userId}`);

    await multi.exec();

    //if (check) {
    await updateQueuePositions(queueKey, redis, pubClient);
    //}
    //------for update rejected by status in db-------

    const astrologer = await prisma.astrologer.findUnique({
      where: {
        id: intake.astrologerId,
      },
      include: {
        pricing: {
          where: {
            type: "CHAT",
            isActive: true,
          },
        },
      },
    });

    await prisma.astrologer.update({
      where: {
        id: intake.astrologerId,
      },
      data: {
        isBusy: false,
      },
    });

    if (!astrologer) {
      throw new Error("Astrologer not found");
    }

    const chatPricing = astrologer.pricing.find((p) => p.type === "CHAT");

    if (!chatPricing) {
      throw new Error("CHAT pricing not configured");
    }

    // -----------------------------------
    // GET USER OFFER USAGE
    // -----------------------------------

    let userOfferUsage = await prisma.userOfferUsage.findUnique({
      where: {
        userId: intake.userId,
      },
    });

    if (!userOfferUsage) {
      userOfferUsage = await prisma.userOfferUsage.create({
        data: {
          userId: intake.userId,
        },
      });
    }

    // -----------------------------------
    // GET GLOBAL PRICING CONFIG
    // -----------------------------------

    const pricingConfig = await prisma.pricingConfig.findFirst();

    // -----------------------------------
    // GET ACTIVE ASTROLOGER OFFER
    // -----------------------------------

    const activeOffer = await prisma.astrologerOffer.findFirst({
      where: {
        astrologerId: intake.astrologerId,
        isActive: true,
      },
      include: {
        offer: true,
      },
      orderBy: {
        updatedAt: "desc",
      },
    });
    // -----------------------------------
    // PRICE PRIORITY LOGIC
    // -----------------------------------

    let ratePerMin = Math.round(chatPricing.price);

    let appliedOffer = "NORMAL";

    /**
     * FIRST TIME OFFER
     */
    if (
      pricingConfig?.isFirstOfferEnabled &&
      !userOfferUsage.firstOfferUsedAt
    ) {
      ratePerMin = Number(pricingConfig.firstChatPrice);

      appliedOffer = "FIRST_TIME_OFFER";
    } else if (
      /**
       * SECOND TIME OFFER
       */
      pricingConfig?.isSecondOfferEnabled &&
      !userOfferUsage.secondOfferUsedAt
    ) {
      ratePerMin = Number(pricingConfig.secondChatPrice);

      appliedOffer = "SECOND_TIME_OFFER";

      console.log("Applying SECOND_TIME_OFFER:", ratePerMin);
    } else if (pricingConfig?.isGlobalOfferEnabled) {
      /**
       * GLOBAL OFFER
       */
      ratePerMin = Number(pricingConfig.globalChatPrice);

      appliedOffer = "GLOBAL_OFFER";
    } else if (
      /**
       * ASTROLOGER SPECIAL OFFER
       * (Birthday / Diwali / New Year etc)
       */
      activeOffer?.offer &&
      activeOffer.offer.isActive &&
      Number(activeOffer.offer.price) > 0
    ) {
      ratePerMin = Number(activeOffer.offer.price);

      appliedOffer = "ASTROLOGER_SPECIAL_OFFER";
    } else if (chatPricing.offerPrice && Number(chatPricing.offerPrice) > 0) {
      /**
       * ASTROLOGER OFFER PRICE
       */
      //ratePerMin = Number(chatPricing.offerPrice);

      appliedOffer = "ASTROLOGER_OFFER_PRICE";
    }

    console.log("Final Rate Per Min:", ratePerMin);
    await prisma.session.create({
      data: {
        userId: intake.userId,
        astrologerId: intake.astrologerId,
        type: "CHAT",
        status: "CANCELLED",
        ratePerMin,
        source: intake.source,
        roomId: roomId,
        by: by,
        startedAt: new Date(),
      },
    });
    return intake.astrologerId;
  } catch (error) {
    console.error("handleReject error:", error);
    throw error;
  }
};

export const handleRejectByAdmin = async (
  roomId,
  prisma,
  redis,
  pubClient,
  by,
) => {
  try {
    const intake = await prisma.intake.findFirst({
      where: { chatId: roomId },
    });

    if (!intake) return null;

    const queueKey = `queue:${intake.astrologerId}`;
    // get full queue
    const queueList = await redis.lRange(queueKey, 0, -1);

    let matchedItem = null;

    //  find correct JSON string
    for (const item of queueList) {
      const parsed = JSON.parse(item);
      if (parsed.roomId === roomId) {
        matchedItem = item;
        break;
      }
    }

    const multi = redis.multi();

    // remove exact match
    if (matchedItem) {
      multi.lRem(queueKey, 0, matchedItem);
    }

    // remove user from set
    const check = await redis.sRem(`user_in_queue`, intake.userId);

    multi.del(`request_data:${roomId}`);
    multi.del(`cleanup_:${roomId}_${intake.astrologerId}_${intake.userId}`);

    await multi.exec();
    if (check) {
      await updateQueuePositions(queueKey, redis, pubClient);
    }
    //------for update rejected by status in db-------

    const astrologer = await prisma.astrologer.findUnique({
      where: {
        id: intake.astrologerId,
      },
      include: {
        pricing: {
          where: {
            type: "CHAT",
            isActive: true,
          },
        },
      },
    });

    await prisma.astrologer.update({
      where: {
        id: intake.astrologerId,
      },
      data: {
        isBusy: false,
      },
    });

    if (!astrologer) {
      throw new Error("Astrologer not found");
    }

    const chatPricing = astrologer.pricing.find((p) => p.type === "CHAT");

    if (!chatPricing) {
      throw new Error("CHAT pricing not configured");
    }

    // -----------------------------------
    // GET USER OFFER USAGE
    // -----------------------------------

    let userOfferUsage = await prisma.userOfferUsage.findUnique({
      where: {
        userId: intake.userId,
      },
    });

    if (!userOfferUsage) {
      userOfferUsage = await prisma.userOfferUsage.create({
        data: {
          userId: intake.userId,
        },
      });
    }

    // -----------------------------------
    // GET GLOBAL PRICING CONFIG
    // -----------------------------------

    const pricingConfig = await prisma.pricingConfig.findFirst();

    // -----------------------------------
    // GET ACTIVE ASTROLOGER OFFER
    // -----------------------------------

    const activeOffer = await prisma.astrologerOffer.findFirst({
      where: {
        astrologerId: intake.astrologerId,
        isActive: true,
      },
      include: {
        offer: true,
      },
      orderBy: {
        updatedAt: "desc",
      },
    });
    // -----------------------------------
    // PRICE PRIORITY LOGIC
    // -----------------------------------

    let ratePerMin = Math.round(chatPricing.price);

    let appliedOffer = "NORMAL";

    /**
     * FIRST TIME OFFER
     */
    if (
      pricingConfig?.isFirstOfferEnabled &&
      !userOfferUsage.firstOfferUsedAt
    ) {
      ratePerMin = Number(pricingConfig.firstChatPrice);

      appliedOffer = "FIRST_TIME_OFFER";
    } else if (
      /**
       * SECOND TIME OFFER
       */
      pricingConfig?.isSecondOfferEnabled &&
      !userOfferUsage.secondOfferUsedAt
    ) {
      ratePerMin = Number(pricingConfig.secondChatPrice);

      appliedOffer = "SECOND_TIME_OFFER";

      console.log("Applying SECOND_TIME_OFFER:", ratePerMin);
    } else if (pricingConfig?.isGlobalOfferEnabled) {
      /**
       * GLOBAL OFFER
       */
      ratePerMin = Number(pricingConfig.globalChatPrice);

      appliedOffer = "GLOBAL_OFFER";
    } else if (
      /**
       * ASTROLOGER SPECIAL OFFER
       * (Birthday / Diwali / New Year etc)
       */
      activeOffer?.offer &&
      activeOffer.offer.isActive &&
      Number(activeOffer.offer.price) > 0
    ) {
      ratePerMin = Number(activeOffer.offer.price);

      appliedOffer = "ASTROLOGER_SPECIAL_OFFER";
    } else if (chatPricing.offerPrice && Number(chatPricing.offerPrice) > 0) {
      /**
       * ASTROLOGER OFFER PRICE
       */
      //ratePerMin = Number(chatPricing.offerPrice);

      appliedOffer = "ASTROLOGER_OFFER_PRICE";
    }

    console.log("Final Rate Per Min:", ratePerMin);
    await prisma.session.create({
      data: {
        userId: intake.userId,
        astrologerId: intake.astrologerId,
        type: "CHAT",
        status: "CANCELLED",
        ratePerMin,
        source: intake.source,
        roomId: roomId,
        by: by,
        startedAt: new Date(),
      },
    });
    return intake.astrologerId;
  } catch (error) {
    console.error("handleReject error:", error);
    throw error;
  }
};
export const updateQueuePositions = async (queueKey, redis, pubClient) => {
  try {
    console.log("queueKey----updateQueuePositions--------:", queueKey);
    const queueList = await redis.lRange(queueKey, 0, -1);

    if (!queueList || queueList.length === 0) return;
    let waitTime = 0;
    for (let i = 0; i < queueList.length; i++) {
      try {
        const parsed = JSON.parse(queueList[i]);

        const payload = {
          roomId: parsed.roomId,
          position: i,
          waitTime: waitTime * 60,
          message: `Your position is ${i}. Estimated wait time ${waitTime} mins`,
          type: parsed.type,
        };

        await pubClient.publish("queue_update", JSON.stringify(payload));
        waitTime += parsed.maximum_time || 0;

        // Add current user's time for next users
      } catch (err) {
        console.error("Queue parse error:", err);
      }
    }
  } catch (error) {
    console.error("updateQueuePositions error:", error);
  }
  return true;
};
