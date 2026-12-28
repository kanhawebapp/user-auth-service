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
    // =====================================================
    // 1. VALIDATE USER
    // =====================================================

    if (!userId) {
      throw new Error("User ID is required");
    }

    // =====================================================
    // 2. HELPER FUNCTIONS
    // =====================================================

    const formatDob = (dob) => {
      if (!dob) return null;

      const date = new Date(dob);

      if (Number.isNaN(date.getTime())) {
        return null;
      }

      return date.toISOString().split("T")[0];
    };

    const getPositiveNumber = (value) => {
      if (
        value === null ||
        value === undefined ||
        value === ""
      ) {
        return null;
      }

      const number = Number(value);

      return Number.isFinite(number) && number > 0
        ? number
        : null;
    };

    const getNonNegativeNumber = (value) => {
      if (
        value === null ||
        value === undefined ||
        value === ""
      ) {
        return null;
      }

      const number = Number(value);

      return Number.isFinite(number) && number >= 0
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

    // =====================================================
    // 3. COMMON TIMING CALCULATION
    // =====================================================

    const calculateSessionTiming = (
      startTime,
      allocatedSeconds = null
    ) => {
      const elapsedSeconds = Math.max(
        0,
        Math.floor((Date.now() - startTime) / 1000)
      );

      // Allocated duration is unavailable
      if (
        allocatedSeconds === null ||
        !Number.isFinite(allocatedSeconds) ||
        allocatedSeconds < 0
      ) {
        return {
          startTime,
          endTime: null,

          totalSeconds: null,
          elapsedSeconds,

          remainingSeconds: null,
          remainingMinutes: null,

          timingAvailable: false,
          isExpired: false,
        };
      }

      const totalSeconds = Math.floor(
        allocatedSeconds
      );

      const remainingSeconds = Math.max(
        0,
        totalSeconds - elapsedSeconds
      );

      const remainingMinutes = Math.ceil(
        remainingSeconds / 60
      );

      const endTime =
        startTime + totalSeconds * 1000;

      return {
        startTime,
        endTime,

        totalSeconds,
        elapsedSeconds,

        remainingSeconds,
        remainingMinutes,

        timingAvailable: true,

        isExpired: remainingSeconds <= 0,
      };
    };

    // =====================================================
    // 4. COMMON INTAKE SELECT
    // =====================================================

    const intakeSelect = {
      id: true,
      name: true,
      occupation: true,
      gender: true,
      birthDate: true,
      birthTime: true,
      birthPlace: true,
      latitude: true,
      longitude: true,
      appliedOffer: true,
      pricePerMin: true,
    };

    // =====================================================
    // 5. CHECK USER ACTIVE CHAT
    // =====================================================

    const currentChatKey =
      `current_user_chat:${userId}`;

    const roomId = await redis.get(
      currentChatKey
    );

    console.log(
      "[getUserActiveChatCall] Current chat:",
      roomId
    );

    if (roomId) {
      const activeChatKey =
        `active_chat:${roomId}`;

      const activeChatRaw = await redis.get(
        activeChatKey
      );

      if (activeChatRaw) {
        const chatData = JSON.parse(
          activeChatRaw
        );

        // -------------------------------------------------
        // Validate active chat ownership
        // -------------------------------------------------

        if (
          chatData.userId !== userId ||
          !chatData.sessionId ||
          !chatData.astrologerId
        ) {
          throw new Error(
            "Invalid active chat data"
          );
        }

        const {
          sessionId,
          astrologerId,
          appliedOffer,
        } = chatData;

        // -------------------------------------------------
        // Verify ongoing session in PostgreSQL
        // -------------------------------------------------

        const session =
          await prisma.session.findFirst({
            where: {
              id: sessionId,
              userId,
              astrologerId,
              roomId,
              type: "CHAT",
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

              user: {
                select: {
                  id: true,
                  name: true,
                },
              },
            },
          });

        // Continue checking CALL if CHAT is no longer active
        if (session) {
          // -----------------------------------------------
          // Validate chat start time
          // -----------------------------------------------

          const startTime =
            getTimestamp(chatData.startTime) ??
            getTimestamp(session.startedAt);

          if (startTime === null) {
            throw new Error(
              "Invalid chat start time"
            );
          }

          // -----------------------------------------------
          // Validate chat duration
          // -----------------------------------------------

          const chatTime = getPositiveNumber(
            chatData.chatTime
          );

          if (
            chatTime === null ||
            Math.floor(chatTime * 60) <= 0
          ) {
            throw new Error(
              "Invalid chat duration"
            );
          }

          // -----------------------------------------------
          // Validate chat pricing
          // -----------------------------------------------

          const ratePerMin =
            getNonNegativeNumber(
              chatData.ratePerMin
            ) ??
            getNonNegativeNumber(
              session.ratePerMin
            );

          if (ratePerMin === null) {
            throw new Error(
              "Invalid chat pricing"
            );
          }

          // -----------------------------------------------
          // Fetch chat intake details
          // -----------------------------------------------

          const intake =
            await prisma.intake.findFirst({
              where: {
                chatId: roomId,
                userId,
                astrologerId,
              },

              select: intakeSelect,

              orderBy: {
                createdAt: "desc",
              },
            });

          // -----------------------------------------------
          // Calculate remaining CHAT time
          // -----------------------------------------------

          const totalSeconds = Math.floor(
            chatTime * 60
          );

          const timing =
            calculateSessionTiming(
              startTime,
              totalSeconds
            );

          console.log(
            "[getUserActiveChatCall] Chat timing:",
            timing
          );

          // -----------------------------------------------
          // Return active CHAT response
          // -----------------------------------------------

          return {
            success: true,

            message:
              "Active chat fetched successfully",

            data: {
              type: "CHAT",

              roomId,
              callId: null,

              sessionId: session.id,
              userId: session.userId,
              astrologerId: session.astrologerId,

              intakeId: intake?.id ?? null,

              // User details
              userName:
                intake?.name ??
                session.user?.name ??
                null,

              dob: formatDob(
                intake?.birthDate
              ),

              birthTime:
                intake?.birthTime ?? null,

              gender:
                intake?.gender ?? null,

              occupation:
                intake?.occupation ?? null,

              birthPlace:
                intake?.birthPlace ?? null,

              // Birth coordinates
              latitude:
                intake?.latitude ?? null,

              longitude:
                intake?.longitude ?? null,

              // Pricing and offers
              appliedOffer:
                appliedOffer ??
                intake?.appliedOffer ??
                null,

              ratePerMin,

              // Duration
              chatTime,
              callTime: null,

              durationSource: "REDIS",

              // Timing details
              ...timing,
            },
          };
        }

        console.warn(
          "[getUserActiveChatCall] Stale CHAT session:",
          sessionId
        );
      }
    }

    // =====================================================
    // 6. CHECK USER ACTIVE CALL
    // =====================================================

    const currentCallKey =
      `current_user_call:${userId}`;

    const callId = await redis.get(
      currentCallKey
    );

    console.log(
      "[getUserActiveChatCall] Current call:",
      callId
    );

    if (callId) {
      const activeCallKey =
        `active_call:${callId}`;

      const activeCallRaw = await redis.get(
        activeCallKey
      );

      if (activeCallRaw) {
        const callData = JSON.parse(
          activeCallRaw
        );

        // -------------------------------------------------
        // Validate active call data
        // -------------------------------------------------

        if (!callData.sessionId) {
          throw new Error(
            "Invalid active call data: sessionId missing"
          );
        }

        if (
          callData.userId &&
          callData.userId !== userId
        ) {
          throw new Error(
            "Invalid active call user"
          );
        }

        // -------------------------------------------------
        // Fetch ongoing CALL session from PostgreSQL
        // -------------------------------------------------

        const session =
          await prisma.session.findFirst({
            where: {
              id: callData.sessionId,

              // Important: logged-in user ownership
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
              type: true,
              status: true,
              roomId: true,

              ratePerMin: true,
              durationSec: true,

              startedAt: true,
              endedAt: true,

              coinsDeducted: true,
              coinsEarned: true,

              user: {
                select: {
                  id: true,
                  name: true,
                },
              },
            },
          });

        if (!session) {
          return {
            success: true,

            message:
              "No ongoing call session found",

            data: null,
          };
        }

        // -------------------------------------------------
        // Validate astrologer ownership
        // -------------------------------------------------

        if (
          callData.astrologerId &&
          callData.astrologerId !==
            session.astrologerId
        ) {
          throw new Error(
            "Active call astrologer mismatch"
          );
        }

        const astrologerId =
          session.astrologerId;

        // -------------------------------------------------
        // Fetch CALL intake details
        // -------------------------------------------------

        const intake =
          await prisma.intake.findFirst({
            where: {
              chatId:
                session.roomId ?? callId,

              userId: session.userId,

              astrologerId,
            },

            select: intakeSelect,

            orderBy: {
              createdAt: "desc",
            },
          });

        console.log(
          "[getUserActiveChatCall] Call intake found:",
          intake?.id ?? null
        );

        // -------------------------------------------------
        // Calculate CALL start time
        // -------------------------------------------------

        const startTime =
          getTimestamp(callData.startTime) ??
          getTimestamp(session.startedAt) ??
          getTimestamp(callData.loginAt);

        if (startTime === null) {
          throw new Error(
            "Invalid call start time"
          );
        }

        // -------------------------------------------------
        // Calculate CALL rate per minute
        // -------------------------------------------------

        const ratePerMin =
          getNonNegativeNumber(
            callData.ratePerMin
          ) ??
          getNonNegativeNumber(
            session.ratePerMin
          ) ??
          getNonNegativeNumber(
            intake?.pricePerMin
          );

        if (ratePerMin === null) {
          throw new Error(
            "Invalid call pricing"
          );
        }

        const appliedOffer =
          callData.appliedOffer ??
          intake?.appliedOffer ??
          null;

        // =================================================
        // 7. CALCULATE ALLOCATED CALL DURATION
        // =================================================

        let allocatedSeconds = null;

        let durationSource = "UNAVAILABLE";

        // -------------------------------------------------
        // PRIORITY 1:
        // Total allocated seconds from Redis
        // -------------------------------------------------

        const redisTotalSeconds =
          getNonNegativeNumber(
            callData.totalSeconds
          );

        // -------------------------------------------------
        // PRIORITY 2:
        // Allocated CALL minutes from Redis
        // -------------------------------------------------

        const redisCallTime =
          getNonNegativeNumber(
            callData.callTime
          );

        if (redisTotalSeconds !== null) {
          allocatedSeconds = Math.floor(
            redisTotalSeconds
          );

          durationSource = "REDIS";
        }

        else if (redisCallTime !== null) {
          allocatedSeconds = Math.floor(
            redisCallTime * 60
          );

          durationSource = "REDIS";
        }

        // -------------------------------------------------
        // PRIORITY 3:
        // Wallet-based duration estimate
        //
        // Same logic as astrologer-side API.
        // Applicable to NORMAL paid calls.
        // -------------------------------------------------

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
                  id: true,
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
            const balanceCoins =
              getNonNegativeNumber(
                wallet.balanceCoins
              );

            const lockedCoins =
              getNonNegativeNumber(
                wallet.lockedCoins
              );

            // Avoid double-counting deducted or locked coins
            if (
              balanceCoins !== null &&
              lockedCoins === 0 &&
              !existingDebit
            ) {
              const availableCoins = Math.max(
                0,
                balanceCoins - lockedCoins
              );

              // Assumes deferred, proportional billing
              allocatedSeconds = Math.floor(
                (availableCoins / ratePerMin) * 60
              );

              durationSource =
                "WALLET_ESTIMATE";

              console.log(
                "[USER ACTIVE CALL WALLET CALCULATION]",
                {
                  sessionId: session.id,
                  balanceCoins,
                  lockedCoins,
                  availableCoins,
                  ratePerMin,
                  allocatedSeconds,
                  allocatedMinutes:
                    allocatedSeconds / 60,
                }
              );
            }
          }
        }

        // =================================================
        // 8. CALCULATE REMAINING CALL TIME
        // =================================================

        const timing =
          calculateSessionTiming(
            startTime,
            allocatedSeconds
          );

        console.log(
          "[getUserActiveChatCall] Call timing:",
          {
            sessionId: session.id,
            callId,

            databaseDurationSec:
              session.durationSec,

            coinsDeducted:
              session.coinsDeducted,

            ratePerMin,

            durationSource,

            ...timing,
          }
        );

        // =================================================
        // 9. RETURN ACTIVE CALL RESPONSE
        // =================================================

        return {
          success: true,

          message:
            "Active call fetched successfully",

          data: {
            type: "CALL",

            roomId:
              session.roomId ?? callId,

            callId,

            sessionId: session.id,

            userId: session.userId,

            astrologerId:
              session.astrologerId,

            intakeId:
              intake?.id ?? null,

            // User birth details
            userName:
              intake?.name ??
              session.user?.name ??
              null,

            dob: formatDob(
              intake?.birthDate
            ),

            birthTime:
              intake?.birthTime ?? null,

            gender:
              intake?.gender ?? null,

            occupation:
              intake?.occupation ?? null,

            birthPlace:
              intake?.birthPlace ?? null,

            // Birth coordinates
            latitude:
              intake?.latitude ?? null,

            longitude:
              intake?.longitude ?? null,

            // Pricing and offers
            appliedOffer,

            ratePerMin,

            // Duration
            chatTime: null,

            callTime:
              timing.totalSeconds !== null
                ? timing.totalSeconds / 60
                : null,

            durationSource,

            // Timing details
            ...timing,
          },
        };
      }
    }

    // =====================================================
    // 10. NO ACTIVE CHAT OR CALL
    // =====================================================

    return {
      success: true,

      message:
        "No active chat or call found",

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
