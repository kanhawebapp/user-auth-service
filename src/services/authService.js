const prisma = require("../config/prisma");
const redis = require("../config/redis");
const { generateOtp } = require("../utils/otp");
const { generateAccessToken, generateRefreshToken } = require("../config/jwt");
const jwt = require("jsonwebtoken");
const { connectMongo, getDb } = require("../config/mongo");
const { sendOTP } = require("./smsService");

const OTP_EXPIRE = 300; // 5 minutes
const OTP_LIMIT = 10; // 3 per 10 min
const LOGIN_LIMIT = 5; // 5 failed attempts

// ================= LOG TO MONGO =================
async function logEvent(type, mobile, details = {}) {
  try {
    const db = await connectMongo();
    const collection = db.collection("userAuthLogs");

    await collection.insertOne({
      type,
      mobile,
      details,
      timestamp: new Date(),
    });
  } catch (error) {}
}

// ================= SEND OTP =================
const sendOTPService = async (countryCode, mobile) => {
  try {
    if (!countryCode || !mobile) {
      throw new Error("Country code and mobile required");
    }

    // Basic validation
    if (!/^\+[1-9]\d{1,4}$/.test(countryCode)) {
      throw new Error("Invalid country code");
    }

    if (!/^\d{6,14}$/.test(mobile)) {
      throw new Error("Invalid mobile number");
    }

    // Unique phone key
    const phoneKey = `${countryCode}-${mobile}`;

    // Rate limiting
    const rateKey = `otp_rate:${phoneKey}`;
    const count = await redis.incr(rateKey);

    if (count === 1) {
      await redis.expire(rateKey, 600); // 10 min window
    }

    if (count > OTP_LIMIT) {
      throw new Error("Too many OTP requests. Try later.");
    }

    // Generate OTP
    const otp = generateOtp();
    //const otp="1234";
    // Store OTP
    await redis.set(`otp:${phoneKey}`, otp, "EX", OTP_EXPIRE);
    await sendOTP({
      countryCode,
      mobile,
      otp,
    });

    // Log event
    await logEvent("OTP_GENERATED", phoneKey, { otp });

    return {
      message: "OTP sent successfully",
      otp, //need to remove in production
    };
  } catch (error) {
    await logEvent("OTP_FAILED", `${countryCode}-${mobile}`, {
      error: error.message,
    });

    throw new Error(error.message || "Failed to send OTP");
  }
};

// ================= VERIFY OTP =================

const verifyOTPService = async (
  countryCode,
  mobile,
  otp,
  source,
  playerId = null,
  andriodVersion = null,
  deviceName = null
) => {
  try {
    if (!countryCode || !mobile || !otp) {
      throw new Error("Country code, mobile and OTP required");
    }

    // =============================================
    // 1. Create unique identifier
    // =============================================

    const phoneKey = `${countryCode}-${mobile}`;

    // =============================================
    // 2. Get stored OTP
    // =============================================

    const storedOTP = await redis.get(`otp:${phoneKey}`);

    if (!storedOTP) {
      await logEvent("OTP_EXPIRED", phoneKey);
      throw new Error("OTP expired. Please request again.");
    }

    // =============================================
    // 3. Verify OTP
    // =============================================

    if (storedOTP !== otp) {
      const failKey = `login_fail:${phoneKey}`;
      const fails = await redis.incr(failKey);

      if (fails === 1) {
        await redis.expire(failKey, 900);
      }

      if (fails > LOGIN_LIMIT) {
        await logEvent("LOGIN_FAILED_LIMIT", phoneKey);
        throw new Error("Too many failed attempts. Try later.");
      }

      await logEvent("OTP_INVALID", phoneKey, {
        enteredOtp: otp,
      });

      throw new Error("Invalid OTP");
    }

    // =============================================
    // 4. OTP valid - cleanup
    // =============================================

    await redis.del(`otp:${phoneKey}`);
    await redis.del(`login_fail:${phoneKey}`);

    // =============================================
    // 5. Find existing user
    // =============================================

    let user = await prisma.user.findUnique({
      where: {
        countryCode_mobile: {
          countryCode,
          mobile,
        },
      },
    });

    let isNewUser = false;

    // =============================================
    // 6. Create new user if not exists
    // =============================================

    if (!user) {
      console.log("hello hello hello, ", andriodVersion, deviceName);
      
      user = await prisma.user.create({
        data: {
          countryCode,
          mobile,
          source,
        
          ...(playerId ? { playerId } : {}),
            andriodVersion,
          deviceName,
        },
      });

      isNewUser = true;
    }

    // =============================================
    // 7. Check deleted account
    // =============================================

    if (user.isDeleted) {
      throw new Error(
        "Your account has been deleted. Please contact our support team."
      );
    }

    // =============================================
    // 8. Save/update OneSignal playerId
    // =============================================

    if (playerId && playerId !== user.playerId) {
      user = await prisma.user.update({
        where: {
          id: user.id,
        },
        data: {
          playerId: playerId,
        },
      });

      console.log(
        `[OTP Login] OneSignal playerId updated for user: ${user.id}`
      );
    }

    // =============================================
    // 9. Generate tokens
    // =============================================

    const hasName = !!user.name;

    const accessToken = generateAccessToken(user);
    const refreshToken = generateRefreshToken(user);

    // =============================================
    // 10. Save refresh token
    // =============================================

    user = await prisma.user.update({
      where: {
        id: user.id,
      },
      data: {
        refreshToken,
      },
    });

    // =============================================
    // 11. Login success event
    // =============================================

    await logEvent("LOGIN_SUCCESS", phoneKey, {
      userId: user.id,
      isNewUser,
      playerIdUpdated: !!playerId,
    });

    // =============================================
    // 12. Return response
    // =============================================

    return {
      accessToken,
      refreshToken,
      user,
      isNewUser,
      hasName,
    };
  } catch (error) {
    await logEvent("LOGIN_FAILED", `${countryCode}${mobile}`, {
      error: error.message,
    });

    throw new Error(error.message || "Failed to verify OTP");
  }
};


// ================= REFRESH TOKEN =================
const refreshTokenService = async (token) => {
  try {
    if (!token) throw new Error("Refresh token required");

    let decoded;
    try {
      decoded = jwt.verify(token, process.env.JWT_REFRESH_SECRET);
    } catch (err) {
      throw new Error("Invalid refresh token");
    }

    const user = await prisma.user.findUnique({ where: { id: decoded.id } });
    if (!user || user.refreshToken !== token)
      throw new Error("Invalid refresh token");

    const newAccess = generateAccessToken(user);
    const newRefresh = generateRefreshToken(user);

    await prisma.user.update({
      where: { id: user.id },
      data: { refreshToken: newRefresh },
    });

    await logEvent("TOKEN_REFRESHED", user.mobile, { userId: user.id });

    return { accessToken: newAccess, refreshToken: newRefresh, user };
  } catch (error) {
    await logEvent("TOKEN_REFRESH_FAILED", null, { error: error.message });
    throw new Error(error.message || "Failed to refresh token");
  }
};

const getUserActiveChatCallService = async (userId) => {
  try {
    if (!userId) {
      throw new Error("User ID is required");
    }

    // ==========================================
    // HELPER FUNCTIONS
    // ==========================================

    const getNumber = (value, allowZero = true) => {
      if (
        value === null ||
        value === undefined ||
        value === ""
      ) {
        return null;
      }

      const number = Number(value);

      return Number.isFinite(number) &&
        (allowZero ? number >= 0 : number > 0)
        ? number
        : null;
    };

    const getTimestamp = (value) => {
      if (!value) return null;

      const numericValue = Number(value);

      if (
        Number.isFinite(numericValue) &&
        numericValue > 0
      ) {
        return numericValue;
      }

      const timestamp = new Date(value).getTime();

      return Number.isFinite(timestamp) && timestamp > 0
        ? timestamp
        : null;
    };

    const calculateRemainingSeconds = (
      startTime,
      allocatedSeconds
    ) => {
      if (
        allocatedSeconds === null ||
        !Number.isFinite(allocatedSeconds) ||
        allocatedSeconds < 0
      ) {
        return null;
      }

      const elapsedSeconds = Math.max(
        0,
        Math.floor((Date.now() - startTime) / 1000)
      );

      return Math.max(
        0,
        Math.floor(allocatedSeconds) - elapsedSeconds
      );
    };

    // ==========================================
    // FETCH ASTROLOGER NAME
    // ==========================================

    const getAstrologerName = async (astrologerId) => {
      const astrologer = await prisma.astrologer.findUnique({
        where: {
          id: astrologerId,
        },
        select: {
          name: true,
        },
      });

      return astrologer?.name ?? null;
    };

    // ==========================================
    // 1. CHECK ACTIVE CHAT
    // ==========================================

    const roomId = await redis.get(
      `current_user_chat:${userId}`
    );

    if (roomId) {
      const activeChatRaw = await redis.get(
        `active_chat:${roomId}`
      );

      if (activeChatRaw) {
        const chatData = JSON.parse(activeChatRaw);

        if (
          chatData.userId !== userId ||
          !chatData.sessionId ||
          !chatData.astrologerId
        ) {
          throw new Error("Invalid active chat data");
        }

        const session = await prisma.session.findFirst({
          where: {
            id: chatData.sessionId,
            userId,
            astrologerId: chatData.astrologerId,
            roomId,
            type: "CHAT",
            status: "ONGOING",
            endedAt: null,
          },
          select: {
            id: true,
            userId: true,
            astrologerId: true,
            startedAt: true,
            ratePerMin: true,
          },
        });

        if (session) {
          const startTime =
            getTimestamp(chatData.startTime) ??
            getTimestamp(session.startedAt);

          if (startTime === null) {
            throw new Error("Invalid chat start time");
          }

          const chatTime = getNumber(
            chatData.chatTime,
            false
          );

          if (
            chatTime === null ||
            Math.floor(chatTime * 60) <= 0
          ) {
            throw new Error("Invalid chat duration");
          }

          const ratePerMin =
            getNumber(chatData.ratePerMin) ??
            getNumber(session.ratePerMin);

          if (ratePerMin === null) {
            throw new Error("Invalid chat pricing");
          }

          // Fetch intake ID and astrologer name.

          const [intake, astrologerName] =
            await Promise.all([
              prisma.intake.findFirst({
                where: {
                  chatId: roomId,
                  userId,
                  astrologerId: session.astrologerId,
                },
                select: {
                  id: true,
                },
                orderBy: {
                  createdAt: "desc",
                },
              }),

              getAstrologerName(session.astrologerId),
            ]);

          const remainingSeconds =
            calculateRemainingSeconds(
              startTime,
              Math.floor(chatTime * 60)
            );

          // Return only required CHAT fields.

          return {
            success: true,
            message: "Active chat fetched successfully",
            data: {
              type: "CHAT",
              roomId,
              callId: null,
              sessionId: session.id,
              userId: session.userId,
              astrologerId: session.astrologerId,
              astrologerName,
              intakeId: intake?.id ?? null,
              remainingSeconds,
            },
          };
        }

        console.warn(
          "[getUserActiveChatCall] Stale CHAT session:",
          chatData.sessionId
        );
      }
    }

    // ==========================================
    // 2. CHECK ACTIVE CALL
    // ==========================================

    const callId = await redis.get(
      `current_user_call:${userId}`
    );

    if (callId) {
      const activeCallRaw = await redis.get(
        `active_call:${callId}`
      );

      if (activeCallRaw) {
        const callData = JSON.parse(activeCallRaw);

        if (!callData.sessionId) {
          throw new Error(
            "Invalid active call data: sessionId missing"
          );
        }

        if (
          callData.userId &&
          callData.userId !== userId
        ) {
          throw new Error("Invalid active call user");
        }

        const session = await prisma.session.findFirst({
          where: {
            id: callData.sessionId,
            userId,
            roomId: callId,
            type: "CALL",
            status: "ONGOING",
            endedAt: null,
          },
          select: {
            id: true,
            userId: true,
            astrologerId: true,
            roomId: true,
            startedAt: true,
            ratePerMin: true,
            coinsDeducted: true,
          },
        });

        if (!session) {
          return {
            success: true,
            message: "No ongoing call session found",
            data: null,
          };
        }

        if (
          callData.astrologerId &&
          callData.astrologerId !== session.astrologerId
        ) {
          throw new Error("Active call astrologer mismatch");
        }

        // ======================================
        // FETCH INTAKE AND ASTROLOGER NAME
        // ======================================

        const [intake, astrologerName] =
          await Promise.all([
            prisma.intake.findFirst({
              where: {
                chatId: session.roomId ?? callId,
                userId: session.userId,
                astrologerId: session.astrologerId,
              },
              select: {
                id: true,
                pricePerMin: true,
                appliedOffer: true,
              },
              orderBy: {
                createdAt: "desc",
              },
            }),

            getAstrologerName(session.astrologerId),
          ]);

        const startTime =
          getTimestamp(callData.startTime) ??
          getTimestamp(session.startedAt) ??
          getTimestamp(callData.loginAt);

        if (startTime === null) {
          throw new Error("Invalid call start time");
        }

        const ratePerMin =
          getNumber(callData.ratePerMin) ??
          getNumber(session.ratePerMin) ??
          getNumber(intake?.pricePerMin);

        if (ratePerMin === null) {
          throw new Error("Invalid call pricing");
        }

        const appliedOffer =
          callData.appliedOffer ??
          intake?.appliedOffer ??
          null;

        // ======================================
        // CALCULATE ALLOCATED CALL DURATION
        // ======================================

        let allocatedSeconds = null;

        const redisTotalSeconds = getNumber(
          callData.totalSeconds
        );

        const redisCallTime = getNumber(
          callData.callTime
        );

        // Priority 1: Redis total seconds.

        if (redisTotalSeconds !== null) {
          allocatedSeconds = Math.floor(
            redisTotalSeconds
          );
        }

        // Priority 2: Redis call time in minutes.

        else if (redisCallTime !== null) {
          allocatedSeconds = Math.floor(
            redisCallTime * 60
          );
        }

        // Priority 3: Existing wallet calculation.

        else if (
          ratePerMin > 0 &&
          appliedOffer === "NORMAL" &&
          Number(session.coinsDeducted) === 0
        ) {
          const [wallet, existingDebit] =
            await Promise.all([
              prisma.userWallet.findUnique({
                where: {
                  userId: session.userId,
                },
                select: {
                  balanceCoins: true,
                  lockedCoins: true,
                },
              }),

              prisma.walletTransaction.findFirst({
                where: {
                  sessionId: session.id,
                  type: "DEBIT",
                },
                select: {
                  id: true,
                },
              }),
            ]);

          if (wallet) {
            const balanceCoins = getNumber(
              wallet.balanceCoins
            );

            const lockedCoins = getNumber(
              wallet.lockedCoins
            );

            if (
              balanceCoins !== null &&
              lockedCoins === 0 &&
              !existingDebit
            ) {
              const availableCoins = Math.max(
                0,
                balanceCoins - lockedCoins
              );

              allocatedSeconds = Math.floor(
                (availableCoins / ratePerMin) * 60
              );
            }
          }
        }

        const remainingSeconds =
          calculateRemainingSeconds(
            startTime,
            allocatedSeconds
          );

        // Return only required CALL fields.

        return {
          success: true,
          message: "Active call fetched successfully",
          data: {
            type: "CALL",
            roomId: session.roomId ?? callId,
            callId,
            sessionId: session.id,
            userId: session.userId,
            astrologerId: session.astrologerId,
            astrologerName,
            intakeId: intake?.id ?? null,
            remainingSeconds,
          },
        };
      }
    }

    // ==========================================
    // 3. NO ACTIVE CHAT OR CALL
    // ==========================================

    return {
      success: true,
      message: "No active chat or call found",
      data: null,
    };

  } catch (error) {
    console.error(
      "getUserActiveChatCallService error:",
      error
    );

    throw error;
  }
};

module.exports = {
  sendOTPService,
  verifyOTPService,
  refreshTokenService,
  getUserActiveChatCallService
};
