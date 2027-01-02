const prisma = require("../config/prisma");
const redis = require("../config/redis");
const cookie = require("cookie");
const { GraphQLError } = require("graphql");
const {
  sendOTPService,
  verifyOTPService,
  refreshTokenService,
  getUserActiveChatCallService,
} = require("../services/authService");
const { connectMongo, getDb } = require("../config/mongo");
const { v4: uuidv4 } = require("uuid");
const GraphQLJSON = require("graphql-type-json");
const path = require("path");
const fs = require("fs");
const { GraphQLUpload } = require("graphql-upload");
const { type } = require("os");
const Razorpay = require("razorpay");
const razorpay = new Razorpay({
  key_id: process.env.RAZORPAY_KEY_ID,
  key_secret: process.env.RAZORPAY_KEY_SECRET,
});

const { randomInt } = require("crypto");

const {
  generateRtcToken,
  getAgoraChatAppToken,
  createAgoraChatUser,
  generateChatToken,
  createAgoraChatRoom,
  sendAgoraChatRoomGiftNotification,
  getAgoraChatAppKey,
} = require("../utils/agoraToken");
// Helper to log events in MongoDB
async function logEvent({ userId, action, details }) {
  try {
    const db = await connectMongo();
    const collection = db.collection("userAuthLogs");
    await collection.insertOne({
      userId: userId || null,
      action,
      details: details || {},
      createdAt: new Date(),
    });
  } catch (error) {
    console.error("Failed to log event:", error.message);
  }
}

// =====================================================
// CONVERT KUNDALI DATE OF BIRTH
// =====================================================

const parseKundaliDOB = (dob) => {
  if (!dob) {
    throw new Error("Date of birth is required");
  }

  const value = String(dob).trim();

  let day;
  let month;
  let year;

  // YYYY-MM-DD

  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    [year, month, day] = value.split("-").map(Number);

    // DD-MM-YYYY
  } else if (/^\d{2}-\d{2}-\d{4}$/.test(value)) {
    [day, month, year] = value.split("-").map(Number);
  } else {
    throw new Error("Invalid date of birth format");
  }

  const date = new Date(Date.UTC(year, month - 1, day));

  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() + 1 !== month ||
    date.getUTCDate() !== day
  ) {
    throw new Error("Invalid date of birth");
  }

  return {
    day,
    month,
    year,
  };
};

// =====================================================
// CONVERT KUNDALI BIRTH TIME
// =====================================================

const parseKundaliBirthTime = (tob) => {
  if (!tob) {
    throw new Error("Birth time is required");
  }

  const value = String(tob).trim();

  if (!/^\d{1,2}:\d{2}(:\d{2})?$/.test(value)) {
    throw new Error("Invalid birth time format");
  }

  const [hour, min, seconds = 0] = value.split(":").map(Number);

  if (
    !Number.isInteger(hour) ||
    !Number.isInteger(min) ||
    hour < 0 ||
    hour > 23 ||
    min < 0 ||
    min > 59 ||
    seconds < 0 ||
    seconds > 59
  ) {
    throw new Error("Invalid birth time");
  }

  return {
    hour,
    min,
  };
};

// =====================================================
// CONVERT TIMEZONE
// Example: +05:30 => 5.5
// =====================================================

const parseKundaliTimezone = (timezone) => {
  if (timezone == null || String(timezone).trim() === "") {
    throw new Error("Timezone is required");
  }

  const value = String(timezone).trim();

  const match = value.match(/^([+-])(\d{2}):(\d{2})$/);

  if (match) {
    const sign = match[1] === "-" ? -1 : 1;

    const hours = Number(match[2]);

    const minutes = Number(match[3]);

    if (hours > 14 || minutes > 59 || (hours === 14 && minutes !== 0)) {
      throw new Error("Invalid timezone");
    }

    return sign * (hours + minutes / 60);
  }

  const numericTimezone = Number(value);

  if (!Number.isFinite(numericTimezone) || Math.abs(numericTimezone) > 14) {
    throw new Error("Invalid timezone");
  }

  return numericTimezone;
};

const extractKundaliPdfUrl = (response) => {
  if (response?.status !== true) {
    return null;
  }

  const pdfUrl = response?.pdf_url;

  if (typeof pdfUrl !== "string" || !pdfUrl.trim()) {
    return null;
  }

  try {
    const url = new URL(pdfUrl.trim());

    if (url.protocol !== "https:" || url.username || url.password) {
      return null;
    }

    return url.toString();
  } catch {
    return null;
  }
};

const getAstrologerList = async (searchInput = {}, userId = null) => {
  const { query, sortField, sortOrder, category, type } = searchInput;

  // =====================================================
  // STEP 1: PAGINATION
  // =====================================================
  const pageNumber = Math.max(1, Number(searchInput.page) || 1);

  const limitNumber = Math.min(
    100,
    Math.max(1, Number(searchInput.limit) || 10),
  );

  const skip = (pageNumber - 1) * limitNumber;

  // =====================================================
  // STEP 2: SORTING CONFIGURATION
  // =====================================================
  const normalizedSortField = String(sortField || "")
    .trim()
    .toUpperCase();

  const normalizedSortOrder =
    String(sortOrder || "DESC")
      .trim()
      .toUpperCase() === "ASC"
      ? "asc"
      : "desc";

  const sortMap = {
    EXPERIENCE: "experience",
    RATING: "rating",
  };

  const secondarySortField = sortMap[normalizedSortField];

  // =====================================================
  // STEP 3: WHERE CONDITIONS
  // =====================================================
  const AND = [];

  // Search query
  if (query && String(query).trim()) {
    const searchQuery = String(query).trim();

    AND.push({
      OR: [
        {
          name: {
            contains: searchQuery,
            mode: "insensitive",
          },
        },
        {
          skills: {
            has: searchQuery,
          },
        },
        {
          problems: {
            has: searchQuery,
          },
        },
        {
          languages: {
            has: searchQuery,
          },
        },
      ],
    });
  }

  // Category filter
  if (category && String(category).toLowerCase() !== "all") {
    AND.push({
      OR: [
        {
          skills: {
            has: category,
          },
        },
        {
          problems: {
            has: category,
          },
        },
      ],
    });
  }

  const where = {
    isDeleted: false,

    ...(AND.length > 0
      ? {
          AND,
        }
      : {}),
  };

  // =====================================================
  // STEP 4: FETCH ALL MATCHING ASTROLOGERS AND COUNT
  // =====================================================
  const [allAstrologers, totalCount] = await Promise.all([
    prisma.astrologer.findMany({
      where,

      include: {
        pricing: {
          where: {
            isActive: true,

            ...(type
              ? {
                  type,
                }
              : {}),
          },
        },
      },
    }),

    prisma.astrologer.count({
      where,
    }),
  ]);

  // =====================================================
  // STEP 5: CUSTOM SORTING
  //
  // Priority:
  // 1. Online first
  // 2. At least one active service first
  // 3. Positive rank ascending
  // 4. Rank 0 at the bottom
  // 5. Call active first
  // 6. Chat active first
  // 7. Requested rating / experience
  // 8. Created date descending
  // 9. ID ascending
  // =====================================================
  const sortedAstrologers = allAstrologers.sort((a, b) => {
    // 1. Online astrologers first
    if (a.isOnline !== b.isOnline) {
      return Number(b.isOnline) - Number(a.isOnline);
    }

    // 2. Astrologers with at least one active service first
    const aHasActiveService =
      Boolean(a.isCallActive) || Boolean(a.isChatActive);

    const bHasActiveService =
      Boolean(b.isCallActive) || Boolean(b.isChatActive);

    if (aHasActiveService !== bHasActiveService) {
      return Number(bHasActiveService) - Number(aHasActiveService);
    }

    // 3. Rank ascending; rank 0 is treated as lowest priority
    const aRank = Number(a.rank) > 0 ? Number(a.rank) : Number.MAX_SAFE_INTEGER;

    const bRank = Number(b.rank) > 0 ? Number(b.rank) : Number.MAX_SAFE_INTEGER;

    if (aRank !== bRank) {
      return aRank - bRank;
    }

    // 4. Call active first
    if (a.isCallActive !== b.isCallActive) {
      return Number(b.isCallActive) - Number(a.isCallActive);
    }

    // 5. Chat active first
    if (a.isChatActive !== b.isChatActive) {
      return Number(b.isChatActive) - Number(a.isChatActive);
    }

    // 6. Requested rating / experience sorting
    if (secondarySortField) {
      const aValue = Number(a[secondarySortField] ?? 0);
      const bValue = Number(b[secondarySortField] ?? 0);

      if (aValue !== bValue) {
        return normalizedSortOrder === "asc"
          ? aValue - bValue
          : bValue - aValue;
      }
    }

    // 7. Default createdAt descending
    const aDate = new Date(a.createdAt || 0).getTime();
    const bDate = new Date(b.createdAt || 0).getTime();

    if (aDate !== bDate) {
      return bDate - aDate;
    }

    // 8. Stable ordering
    return String(a.id).localeCompare(String(b.id));
  });

  // =====================================================
  // STEP 6: APPLY PAGINATION AFTER SORTING
  // =====================================================
  const astrologers = sortedAstrologers.slice(skip, skip + limitNumber);

  // =====================================================
  // STEP 7: ASTROLOGER IDS
  // =====================================================
  const astrologerIds = astrologers.map((astro) => astro.id);

  // =====================================================
  // STEP 8: TOTAL SESSIONS COUNT FOR EACH ASTROLOGER
  // =====================================================
  let sessionCounts = [];

  if (astrologerIds.length > 0) {
    sessionCounts = await prisma.session.groupBy({
      by: ["astrologerId"],

      where: {
        astrologerId: {
          in: astrologerIds,
        },
      },

      _count: {
        id: true,
      },
    });
  }

  // Create astrologer-wise session count map
  const sessionCountMap = new Map(
    sessionCounts.map((item) => [item.astrologerId, item._count.id]),
  );

  // =====================================================
  // STEP 9: PRICING CONFIG
  // =====================================================
  const pricingConfig = await prisma.pricingConfig.findFirst();

  // =====================================================
  // STEP 10: USER OFFER USAGE
  // =====================================================
  const usage = userId
    ? await prisma.userOfferUsage.findUnique({
        where: {
          userId,
        },
      })
    : null;

  // =====================================================
  // STEP 11: ASTROLOGER OFFERS
  // =====================================================
  let activeOffers = [];

  if (astrologerIds.length > 0) {
    activeOffers = await prisma.astrologerOffer.findMany({
      where: {
        astrologerId: {
          in: astrologerIds,
        },
        isActive: true,
      },

      include: {
        offer: true,
      },
    });
  }

  // =====================================================
  // STEP 12: OFFER MAP
  // =====================================================
  const offerMap = new Map();

  for (const item of activeOffers) {
    if (!offerMap.has(item.astrologerId)) {
      offerMap.set(item.astrologerId, item.offer);
    }
  }

  // =====================================================
  // STEP 13: MAP ASTROLOGERS
  // =====================================================
  const data = astrologers.map((astro) => {
    const specialOffer = offerMap.get(astro.id);

    const pricing = Array.isArray(astro.pricing)
      ? astro.pricing.map((p) => {
          let finalPrice = p.price;
          let appliedOffer = null;

          // 1. SPECIAL OFFER
          if (specialOffer) {
            finalPrice = specialOffer.price;
            appliedOffer = specialOffer.offerName;
          }

          // 2. FIRST OFFER
          else if (pricingConfig?.isFirstOfferEnabled && !usage?.usedFirst) {
            finalPrice =
              p.type === "CHAT"
                ? pricingConfig.firstChatPrice
                : pricingConfig.firstCallPrice;

            appliedOffer = "FIRST_TIME_OFFER";
          }

          // 3. SECOND OFFER
          else if (
            pricingConfig?.isSecondOfferEnabled &&
            usage?.usedFirst &&
            !usage?.usedSecond
          ) {
            finalPrice =
              p.type === "CHAT"
                ? pricingConfig.secondChatPrice
                : pricingConfig.secondCallPrice;

            appliedOffer = "SECOND_TIME_OFFER";
          }

          // 4. GLOBAL OFFER
          else if (pricingConfig?.isGlobalOfferEnabled) {
            finalPrice =
              p.type === "CHAT"
                ? pricingConfig.globalChatPrice
                : pricingConfig.globalCallPrice;

            appliedOffer = "GLOBAL_OFFER";
          }

          return {
            type: p.type,
            price: finalPrice,
            originalPrice: p.price,
            offerPrice: p.offerPrice ?? null,
            appliedOffer,
            commissionPercent: p.commissionPercent,
            isActive: p.isActive,
          };
        })
      : [];

    return {
      id: astro.id,
      profilePic: astro.profilePic,
      name: astro.name,
      rank: astro.rank,
      tags: astro.tags,
      displayName: astro.displayName,
      experience: astro.experience,
      rating: !astro.rating ? 4.3 : astro.rating,

      // Total sessions for this astrologer
      totalSessions: sessionCountMap.get(astro.id) || 0,

      skills: astro.skills,
      problems: astro.problems,
      languages: astro.languages,
      isBusy: astro.isBusy,
      isOnline: astro.isOnline,
      isChatActive: astro.isChatActive,
      isCallActive: astro.isCallActive,
      isLiveActive: astro.isLiveActive,

      activeOffer: specialOffer
        ? {
            id: specialOffer.id,
            offerName: specialOffer.offerName,
            price: specialOffer.price,
            description: specialOffer.description,
          }
        : null,

      pricing,
    };
  });

  // =====================================================
  // STEP 14: RESPONSE
  // =====================================================
  return {
    data,
    totalCount,
    currentPage: pageNumber,
    totalPages: Math.ceil(totalCount / limitNumber),
  };
};

//-------START KUNDALI REPORT---//
// =====================================================
// KUNDALI HELPER FUNCTIONS
// =====================================================

const kundaliAmountToPaise = (amount) => {
  const numericAmount = Number(amount);

  if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
    throw new Error("Invalid Kundali payment amount");
  }

  const scaledAmount = numericAmount * 100;

  const amountInPaise = Math.round(scaledAmount);

  if (
    !Number.isSafeInteger(amountInPaise) ||
    amountInPaise <= 0 ||
    amountInPaise > 2147483647 ||
    Math.abs(scaledAmount - amountInPaise) > 0.000001
  ) {
    throw new Error("Invalid Kundali payment amount");
  }

  return amountInPaise;
};
// =====================================================
// CHECK KUNDALI DOWNLOAD PERMISSION
// =====================================================

const canDownloadKundali = (booking) => {
  return (
    booking.paymentStatus === "SUCCESS" &&
    booking.reportStatus === "READY" &&
    Boolean(booking.pdfPath)
  );
};

// =====================================================
// FORMAT KUNDALI PRODUCT
// =====================================================

const formatKundaliProduct = (product) => ({
  ...product,

  price: Number(product.price),

  createdAt: product.createdAt?.toISOString() || null,

  updatedAt: product.updatedAt?.toISOString() || null,
});

// =====================================================
// FORMAT KUNDALI PAYMENT ORDER
// =====================================================

const formatKundaliPaymentOrder = (order) => ({
  ...order,

  totalAmount: Number(order.totalAmount),

  payableAmount: Number(order.payableAmount),

  createdAt: order.createdAt?.toISOString() || null,

  updatedAt: order.updatedAt?.toISOString() || null,

  paidAt: order.paidAt?.toISOString() || null,
});

// =====================================================
// FORMAT KUNDALI BOOKING
// =====================================================

const formatKundaliBooking = (booking) => ({
  ...booking,

  amount: Number(booking.amount),

  canDownload: canDownloadKundali(booking),

  createdAt: booking.createdAt?.toISOString() || null,

  updatedAt: booking.updatedAt?.toISOString() || null,

  paidAt: booking.paidAt?.toISOString() || null,

  generatedAt: booking.generatedAt?.toISOString() || null,

  lastDownloadedAt: booking.lastDownloadedAt?.toISOString() || null,

  paymentOrders: (booking.paymentOrders || []).map(formatKundaliPaymentOrder),
});

// =====================================================
// VALIDATE KUNDALI BIRTH DETAILS
// =====================================================

const validateKundaliBirthDetails = (input) => {
  if (!input.name?.trim()) {
    throw new Error("Name is required");
  }

  if (!input.dob) {
    throw new Error("Date of birth is required");
  }

  if (!input.tob) {
    throw new Error("Time of birth is required");
  }

  if (!input.pob?.trim()) {
    throw new Error("Place of birth is required");
  }

  // Date format: YYYY-MM-DD

  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.dob)) {
    throw new Error("Date of birth must be in YYYY-MM-DD format");
  }

  const birthDate = new Date(`${input.dob}T00:00:00.000Z`);

  if (
    Number.isNaN(birthDate.getTime()) ||
    birthDate.toISOString().slice(0, 10) !== input.dob
  ) {
    throw new Error("Invalid date of birth");
  }

  if (birthDate > new Date()) {
    throw new Error("Date of birth cannot be in the future");
  }

  // Time format: HH:mm or HH:mm:ss

  if (!/^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/.test(input.tob)) {
    throw new Error("Invalid time of birth");
  }

  if (
    !Number.isFinite(input.latitude) ||
    input.latitude < -90 ||
    input.latitude > 90
  ) {
    throw new Error("Invalid latitude");
  }

  if (
    !Number.isFinite(input.longitude) ||
    input.longitude < -180 ||
    input.longitude > 180
  ) {
    throw new Error("Invalid longitude");
  }

  if (!input.timezone?.trim()) {
    throw new Error("Timezone is required");
  }

  const timezone = input.timezone.trim();

  const offsetPattern = /^[+-](0\d|1[0-3]):[0-5]\d$|^[+-]14:00$/;

  if (!offsetPattern.test(timezone)) {
    try {
      new Intl.DateTimeFormat("en", {
        timeZone: timezone,
      });
    } catch {
      throw new Error("Invalid timezone");
    }
  }

  const language = input.language || "en";

  if (!["en", "hi"].includes(language)) {
    throw new Error("Unsupported Kundali language");
  }
};

// =====================================================
// VERIFY RAZORPAY PAYMENT SIGNATURE
// =====================================================

const verifyKundaliRazorpaySignature = ({
  razorpayOrderId,
  razorpayPaymentId,
  razorpaySignature,
}) => {
  if (
    typeof razorpaySignature !== "string" ||
    !/^[a-fA-F0-9]{64}$/.test(razorpaySignature)
  ) {
    return false;
  }

  const expectedSignature = kundaliCrypto
    .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
    .update(`${razorpayOrderId}|${razorpayPaymentId}`)
    .digest("hex");

  return kundaliCrypto.timingSafeEqual(
    Buffer.from(expectedSignature, "hex"),
    Buffer.from(razorpaySignature, "hex"),
  );
};

// =====================================================
// CONFIRM CAPTURED KUNDALI PAYMENT
// =====================================================

const confirmCapturedKundaliPayment = async ({
  razorpayOrderId,
  razorpayPaymentId,
  userId,
}) => {
  // 1. Find local payment order

  const paymentOrder = await prisma.kundaliPaymentOrder.findFirst({
    where: {
      razorpayOrderId,

      ...(userId && {
        userId,
      }),
    },

    include: {
      booking: true,
    },
  });

  if (!paymentOrder) {
    throw new Error("Kundali payment order not found");
  }

  // 2. Prevent duplicate payment processing

  if (paymentOrder.status === "PAID") {
    if (paymentOrder.razorpayPaymentId !== razorpayPaymentId) {
      throw new Error("Payment ID mismatch");
    }

    return paymentOrder.booking;
  }

  // 3. Fetch actual payment from Razorpay

  const payment = await razorpay.payments.fetch(razorpayPaymentId);

  if (!payment) {
    throw new Error("Razorpay payment not found");
  }

  // 4. Validate order ID

  if (payment.order_id !== razorpayOrderId) {
    throw new Error("Razorpay order ID mismatch");
  }

  // 5. Validate captured payment

  if (payment.status !== "captured") {
    throw new Error("Payment has not been captured yet");
  }

  // 6. Validate currency

  if (payment.currency !== paymentOrder.currency) {
    throw new Error("Payment currency mismatch");
  }

  // 7. Validate amount

  const expectedAmount = kundaliAmountToPaise(paymentOrder.payableAmount);

  if (Number(payment.amount) !== expectedAmount) {
    throw new Error("Payment amount mismatch");
  }

  // 8. Update payment order and booking atomically

  return prisma.$transaction(async (tx) => {
    const now = new Date();

    const updatedPayment = await tx.kundaliPaymentOrder.updateMany({
      where: {
        id: paymentOrder.id,

        status: {
          not: "PAID",
        },
      },

      data: {
        razorpayPaymentId,

        status: "PAID",

        paidAt: now,

        failureReason: null,
      },
    });

    // Already processed by another request or webhook

    if (updatedPayment.count === 0) {
      const existingPayment = await tx.kundaliPaymentOrder.findUnique({
        where: {
          id: paymentOrder.id,
        },
      });

      if (existingPayment.razorpayPaymentId !== razorpayPaymentId) {
        throw new Error("Payment ID mismatch");
      }

      return tx.kundaliBooking.findUnique({
        where: {
          id: paymentOrder.bookingId,
        },
      });
    }

    // Mark booking successful

    await tx.kundaliBooking.updateMany({
      where: {
        id: paymentOrder.bookingId,

        paymentStatus: {
          not: "SUCCESS",
        },
      },

      data: {
        paymentStatus: "SUCCESS",

        paidAt: now,
      },
    });

    // Do not reset reportStatus here.
    // Duplicate webhooks must not regenerate ready PDFs.

    return tx.kundaliBooking.findUnique({
      where: {
        id: paymentOrder.bookingId,
      },
    });
  });
};
//-------END KUNDALI REOPRT HELPER---//

module.exports = {
  JSON: GraphQLJSON,
  Upload: GraphQLUpload,
  Query: {
    pujaServices: async () => {
      return prisma.pujaService.findMany({
        include: {
          mantraOptions: true,
          faqs: true,
          reviews: true,
        },
        orderBy: {
          createdAt: "desc",
        },
      });
    },

    pujaService: async (_, { id, slug }) => {
      if (!id && !slug) {
        throw new GraphQLError("Provide either a Puja ID or slug.");
      }

      if (id && slug) {
        throw new GraphQLError("Provide either ID or slug, not both.");
      }

      return prisma.pujaService.findUnique({
        where: id ? { id } : { slug },
        include: {
          mantraOptions: true,
          faqs: true,
          reviews: true,
        },
      });
    },
    getUsersDetails: async (
      _,
      { page = 1, limit = 10, search = "" },
      context,
    ) => {
      try {
        const skip = (page - 1) * limit;

        const whereCondition = search
          ? {
              OR: [
                { mobile: { contains: search, mode: "insensitive" } },
                { countryCode: { contains: search, mode: "insensitive" } },
              ],
            }
          : {};

        const [users, totalCount] = await Promise.all([
          prisma.user.findMany({
            where: whereCondition,
            skip,
            take: limit,
            orderBy: { createdAt: "desc" },
          }),
          prisma.user.count({ where: whereCondition }),
        ]);

        return {
          data: users,
          totalCount,
          currentPage: page,
          totalPages: Math.ceil(totalCount / limit),
        };
      } catch (error) {
        throw new Error(error.message || "Failed to fetch users");
      }
    },
    getUserWallet: async (_, __, context) => {
      try {
        if (!context.user) {
          throw new Error("Unauthorized");
        }

        const wallet = await prisma.userWallet.findUnique({
          where: {
            userId: context.user.id,
          },
        });

        if (!wallet) {
          throw new Error("Wallet not found");
        }
        return wallet;
      } catch (error) {
        throw new Error(error.message || "Failed to fetch wallet");
      }
    },
    getUserProfile: async (_, __, context) => {
      try {
        if (!context.user) {
          throw new Error("Unauthorized. Please login.");
        }

        const user = await prisma.user.findUnique({
          where: { id: context.user.id },
          select: {
            id: true,
            name: true,
            mobile: true,
            countryCode: true,
            gender: true,
            birthDate: true,
            birthTime: true,
            occupation: true,
            profileImage: true,
          },
        });

        if (!user) {
          throw new Error("User not found");
        }

        return user;
      } catch (error) {
        throw new Error(error.message || "Failed to fetch user profile");
      }
    },
    getUserDashboard: async (_, __, context) => {
      try {
        if (!context.user) {
          throw new Error("Unauthorized");
        }

        const userId = context.user.id;

        const [
          user,
          totalCalls,
          totalChats,
          totalReviews,
          totalFollowing,
          totalBookings,
        ] = await Promise.all([
          prisma.user.findUnique({
            where: {
              id: userId,
            },

            include: {
              wallet: true,

              payments: {
                where: {
                  status: "SUCCESS",
                },

                orderBy: {
                  createdAt: "desc",
                },
              },
            },
          }),

          prisma.session.count({
            where: {
              userId,
              type: "CALL",
            },
          }),

          prisma.session.count({
            where: {
              userId,
              type: "CHAT",
            },
          }),

          prisma.review.count({
            where: {
              userId,
            },
          }),

          prisma.astrologerFollow.count({
            where: {
              userId,
            },
          }),

          prisma.serviceBooking.count({
            where: {
              userId,
            },
          }),
        ]);

        if (!user) {
          throw new Error("User not found");
        }

        const totalRecharge = user.payments.reduce(
          (sum, payment) => sum + (payment.amount || 0),
          0,
        );

        const lastRecharge = user.payments[0];

        return {
          ...user,

          stats: {
            walletBalance: user.wallet?.balanceCoins || 0,

            totalRecharge,

            totalRechargeCount: user.payments.length,

            totalCalls,

            totalChats,

            totalReviews,

            totalFollowing,

            totalBookings,

            lastRechargeAmount: lastRecharge?.amount || 0,

            lastRechargeDate: lastRecharge?.createdAt?.toISOString() || null,
          },
        };
      } catch (err) {
        throw new Error(err.message);
      }
    },
    getAstrologerReviews: async (
      _,
      { astrologerId, page = 1, limit = 10 },
      context,
    ) => {
      try {
        const safePage = Math.max(page, 1);
        const safeLimit = Math.min(limit, 20);

        const skip = (safePage - 1) * safeLimit;

        const where = {
          astrologerId,
          isFlagged: false,
        };

        const [reviews, totalCount, aggregate] = await Promise.all([
          prisma.review.findMany({
            where,

            include: {
              user: {
                select: {
                  id: true,
                  name: true,
                },
              },
            },

            orderBy: {
              createdAt: "desc",
            },

            skip,
            take: safeLimit,
          }),

          prisma.review.count({
            where,
          }),

          prisma.review.aggregate({
            where,

            _avg: {
              rating: true,
            },
          }),
        ]);

        return {
          data: reviews.map((review) => ({
            id: review.id,
            userId: review.user?.id,
            userName: review.user?.name || review.userName,
            rating: review.rating,
            comment: review.comment,
            reply: review.reply,
            createdAt: review.createdAt,
          })),

          totalCount,

          currentPage: safePage,

          totalPages: Math.ceil(totalCount / safeLimit),

          averageRating: aggregate?._avg?.rating ?? 0,
        };
      } catch (error) {
        console.error(error);
        throw new Error(error.message);
      }
    },
    getUserWalletTransactions: async (_, { filter }, context) => {
      try {
        if (!context.user) throw new Error("Unauthorized");

        const { page = 1, limit = 10, type, fromDate, toDate } = filter || {};

        const skip = (page - 1) * limit;

        const wallet = await prisma.userWallet.findUnique({
          where: { userId: context.user.id },
        });

        if (!wallet) throw new Error("Wallet not found");

        const where = {
          userWalletId: wallet.id,

          // HANDLE MULTIPLE TYPES
          ...(type && type.length > 0
            ? {
                type: {
                  in: type, // ["DEBIT", "CREDIT"]
                },
              }
            : {}),

          ...(fromDate || toDate
            ? {
                createdAt: {
                  ...(fromDate && { gte: new Date(fromDate) }),
                  ...(toDate && { lte: new Date(toDate) }),
                },
              }
            : {}),
        };

        const [transactions, totalCount] = await Promise.all([
          prisma.walletTransaction.findMany({
            where,
            include: {
              session: {
                include: {
                  astrologer: {
                    select: { name: true, displayName: true },
                  },
                },
              },
            },
            orderBy: { createdAt: "desc" },
            skip,
            take: limit,
          }),

          prisma.walletTransaction.count({ where }),
        ]);

        const formatted = transactions.map((t) => ({
          id: t.id,
          userWalletId: t.userWalletId,
          astrologerWalletId: t.astrologerWalletId,
          rechargePackId: t.rechargePackId,
          sessionId: t.sessionId,

          type: t.type,
          coins: t.coins,
          amount: t.amount,
          description: t.description,

          astrologerName:
            t.type === "DEBIT" ? t.session?.astrologer?.displayName || "" : "",

          createdAt: t.createdAt,
        }));

        return {
          data: formatted,
          totalCount,
          currentPage: page,
          totalPages: Math.ceil(totalCount / limit),
        };
      } catch (error) {
        console.error("getUserWalletTransactions error:", error);
        throw new Error(error.message);
      }
    },
    getAstrologerListBySearch: async (_, { searchInput }) => {
      try {
        return await getAstrologerList(searchInput);
      } catch (error) {
        console.error("getAstrologerListBySearch ERROR:", error);
        throw new Error(error.message);
      }
    },

    getAstrologerListForUser: async (_, { searchInput }, context) => {
      try {
        if (!context?.user?.id) {
          throw new Error("Unauthorized");
        }

        const userId = context.user.id;

        return await getAstrologerList(searchInput, userId);
      } catch (error) {
        console.error("getAstrologerListForUser ERROR:", error);
        throw error;
      }
    },

    getRechargePacks: async (_, __, context) => {
      const { user } = context;

      let where = {
        isActive: true,
      };

      let purchasedPackIds = [];

      if (user?.id) {
        // 1. Get all successful payments made by the user
        const rechargePayments = await prisma.payment.findMany({
          where: {
            userId: user.id,
            status: "SUCCESS",
          },
          select: {
            rechargePackId: true,
          },
        });

        // 2. Extract unique purchased recharge pack IDs
        // Ignore null or undefined rechargePackId values
        purchasedPackIds = [
          ...new Set(
            rechargePayments
              .map((payment) => payment.rechargePackId)
              .filter(Boolean),
          ),
        ];

        // 3. Preserve existing pack visibility behavior
        where = {
          isActive: true,
          NOT: {
            AND: [
              {
                hideAfterFirstRecharge: true,
              },
              {
                id: {
                  in: purchasedPackIds,
                },
              },
            ],
          },
        };
      }

      // 4. Fetch active recharge packs
      const packs = await prisma.rechargePack.findMany({
        where,
        orderBy: {
          price: "asc",
        },
      });

      // 5. Set isFirstTimeOfferUsed separately for each pack
      const data = packs.map((pack) => ({
        ...pack,
        isFirstTimeOfferUsed:
          pack.isFirstTimeOffer === true && purchasedPackIds.includes(pack.id),
      }));

      // 6. Return the response
      return {
        data,
        totalCount: data.length,
      };
    },
    getActiveSkills: async () => {
      return prisma.skill.findMany({
        where: {
          isActive: true,
        },
        orderBy: {
          sortOrder: "asc",
        },
        select: {
          id: true,
          name: true,
        },
      });
    },
    getActiveProblems: async () => {
      return prisma.problem.findMany({
        where: {
          isActive: true,
        },
        orderBy: {
          sortOrder: "asc",
        },
        select: {
          id: true,
          name: true,
        },
      });
    },
    getAstrologerCategories: async () => {
      const [skills, problems] = await Promise.all([
        prisma.skill.findMany({
          where: {
            isActive: true,
          },
          orderBy: {
            sortOrder: "asc",
          },
        }),

        prisma.problem.findMany({
          where: {
            isActive: true,
          },
          orderBy: {
            sortOrder: "asc",
          },
        }),
      ]);

      return [
        ...skills.map((item) => ({
          id: item.id,
          name: item.name,
          type: "SKILL",
        })),

        ...problems.map((item) => ({
          id: item.id,
          name: item.name,
          type: "PROBLEM",
        })),
      ];
    },
    getRechargePackById: async (_, { id }, context) => {
      if (!context.user) {
        throw new Error("Unauthorized");
      }
      return await prisma.rechargePack.findUnique({
        where: { id },
      });
    },

    me: async (_, __, { user }) => {
      if (!user) {
        throw new Error("Unauthorized");
      }

      return await prisma.user.findUnique({
        where: { id: user.id },
      });
    },

    getUserById: async (_, { id }, context) => {
      if (!context.user) {
        throw new Error("Unauthorized");
      }

      const user = await prisma.user.findUnique({
        where: { id },
        include: {
          wallet: true,
        },
      });

      if (!user) {
        throw new Error("User not found");
      }

      return user;
    },
    getIntakeAppliedOffer: async (_, { roomId }, context) => {
      if (!context.user) {
        throw new Error("Unauthorized");
      }

      const intake = await prisma.intake.findFirst({
        where: {
          chatId: roomId,
        },
        select: {
          id: true,
          userId: true,
          chatId: true,
          appliedOffer: true,
          pricePerMin: true,
          requestType: true,
          astrologerId: true,
        },
      });

      if (!intake) {
        throw new Error("Intake not found");
      }

      // Verify that the logged-in user owns this intake.
      if (intake.userId !== context.user.id) {
        throw new Error("Unauthorized access to intake");
      }

      console.log("Intake applied offer:", {
        roomId,
        appliedOffer: intake.appliedOffer,
        pricePerMin: intake.pricePerMin,
      });

      return intake;
    },
    getAstrologerProfile: async (_, { id }) => {
      try {
        const [astro, pricingConfig, activeOffer, totalSessions] =
          await Promise.all([
            // 1. Fetch astrologer profile and pricing from DB
            prisma.astrologer.findUnique({
              where: {
                id,
              },
              include: {
                pricing: {
                  where: {
                    isActive: true,
                  },
                },
                reviews: {
                  where: {
                    isFlagged: true,
                  },
                  orderBy: {
                    createdAt: "desc",
                  },
                },
              },
            }),

            // 2. Pricing configuration
            prisma.pricingConfig.findFirst(),

            // 3. Active astrologer offer
            prisma.astrologerOffer.findFirst({
              where: {
                astrologerId: id,
                isActive: true,
              },
              include: {
                offer: true,
              },
            }),

            // 4. Total sessions
            prisma.session.count({
              where: {
                astrologerId: id,
              },
            }),
          ]);

        if (!astro) {
          throw new Error("Astrologer not found");
        }

        const specialOffer = activeOffer?.offer ?? null;

        // No authenticated user on public profile
        const usage = null;

        return {
          id: astro.id,
          name: astro.name,
          displayName: astro.displayName,
          profilePic: astro.profilePic,
          about: astro.about,

          experience: astro.experience,
          rating: astro.rating,

          languages: astro.languages,
          skills: astro.skills,
          problems: astro.problems,

          isBusy: astro.isBusy,
          isOnline: astro.isOnline,
          isChatActive: astro.isChatActive,
          isCallActive: astro.isCallActive,
          isLiveActive: astro.isLiveActive,

          totalSessions,

          // Active offer
          activeOffer: specialOffer
            ? {
                id: specialOffer.id,
                offerName: specialOffer.offerName,
                price: specialOffer.price,
                description: specialOffer.description,
              }
            : null,

          // Pricing - SAME LOGIC AS getAstrologerList
          pricing: astro.pricing.map((p) => {
            let finalPrice = p.price;
            let appliedOffer = null;

            // 1. SPECIAL OFFER
            if (specialOffer) {
              finalPrice = specialOffer.price;
              appliedOffer = specialOffer.offerName;
            }

            // 2. FIRST OFFER
            else if (pricingConfig?.isFirstOfferEnabled && !usage?.usedFirst) {
              finalPrice =
                p.type === "CHAT"
                  ? pricingConfig.firstChatPrice
                  : pricingConfig.firstCallPrice;

              appliedOffer = "FIRST_TIME_OFFER";
            }

            // 3. SECOND OFFER
            else if (
              pricingConfig?.isSecondOfferEnabled &&
              usage?.usedFirst &&
              !usage?.usedSecond
            ) {
              finalPrice =
                p.type === "CHAT"
                  ? pricingConfig.secondChatPrice
                  : pricingConfig.secondCallPrice;

              appliedOffer = "SECOND_TIME_OFFER";
            }

            // 4. GLOBAL OFFER
            else if (pricingConfig?.isGlobalOfferEnabled) {
              finalPrice =
                p.type === "CHAT"
                  ? pricingConfig.globalChatPrice
                  : pricingConfig.globalCallPrice;

              appliedOffer = "GLOBAL_OFFER";
            }

            return {
              id: p.id,
              type: p.type,
              price: finalPrice,
              originalPrice: p.price,
              offerPrice: p.offerPrice ?? null,
              commissionPercent: p.commissionPercent,
              appliedOffer,
              isActive: p.isActive,
            };
          }),

          reviews: astro.reviews,
        };
      } catch (error) {
        console.error("getAstrologerProfile error:", error);
        throw new Error(error.message);
      }
    },
    getAstrologerById: async (_, { id }, context) => {
      try {
        if (!context.user) {
          throw new Error("Unauthorized");
        }

        const userId = context.user.id;

        const [astro, pricingConfig, usage, activeOffer, totalSessions] =
          await Promise.all([
            prisma.astrologer.findUnique({
              where: { id },
              include: {
                pricing: {
                  where: {
                    isActive: true,
                  },
                },
                reviews: {
                  where: {
                    isFlagged: true,
                  },
                  orderBy: {
                    createdAt: "desc",
                  },
                },
              },
            }),

            prisma.pricingConfig.findFirst(),

            prisma.userOfferUsage.findUnique({
              where: {
                userId,
              },
            }),

            prisma.astrologerOffer.findFirst({
              where: {
                astrologerId: id,
                isActive: true,
              },
              include: {
                offer: true,
              },
            }),

            // Total sessions for this astrologer
            prisma.session.count({
              where: {
                astrologerId: id,
              },
            }),
          ]);

        if (!astro) {
          throw new Error("Astrologer not found");
        }

        const specialOffer = activeOffer?.offer ?? null;

        return {
          id: astro.id,
          name: astro.name,
          displayName: astro.displayName,
          profilePic: astro.profilePic,
          about: astro.about,

          experience: astro.experience,
          rating: astro.rating,

          languages: astro.languages,
          skills: astro.skills,
          problems: astro.problems,

          isBusy: astro.isBusy,
          isOnline: astro.isOnline,
          isChatActive: astro.isChatActive,
          isCallActive: astro.isCallActive,
          isLiveActive: astro.isLiveActive,

          // Total sessions
          totalSessions,

          activeOffer: specialOffer
            ? {
                id: specialOffer.id,
                offerName: specialOffer.offerName,
                price: specialOffer.price,
                description: specialOffer.description,
              }
            : null,

          pricing: astro.pricing.map((p) => {
            let finalPrice = p.price;
            let appliedOffer = null;

            // 1. Special Offer
            if (specialOffer) {
              finalPrice = specialOffer.price;
              appliedOffer = specialOffer.offerName;
            }

            // 2. First Offer
            else if (pricingConfig?.isFirstOfferEnabled && !usage?.usedFirst) {
              finalPrice =
                p.type === "CHAT"
                  ? pricingConfig.firstChatPrice
                  : pricingConfig.firstCallPrice;

              appliedOffer = "FIRST_TIME_OFFER";
            }

            // 3. Second Offer
            else if (
              pricingConfig?.isSecondOfferEnabled &&
              usage?.usedFirst &&
              !usage?.usedSecond
            ) {
              finalPrice =
                p.type === "CHAT"
                  ? pricingConfig.secondChatPrice
                  : pricingConfig.secondCallPrice;

              appliedOffer = "SECOND_TIME_OFFER";
            }

            // 4. Global Offer
            else if (pricingConfig?.isGlobalOfferEnabled) {
              finalPrice =
                p.type === "CHAT"
                  ? pricingConfig.globalChatPrice
                  : pricingConfig.globalCallPrice;

              appliedOffer = "GLOBAL_OFFER";
            }

            return {
              id: p.id,
              type: p.type,
              price: finalPrice,
              originalPrice: p.price,
              offerPrice: p.offerPrice ?? null,
              commissionPercent: p.commissionPercent,
              appliedOffer,
              isActive: p.isActive,
            };
          }),

          reviews: astro.reviews,
        };
      } catch (error) {
        console.error(error);
        throw new Error(error.message);
      }
    },
    getUserChatHistory: async (_, { filter = {} }, context) => {
      try {
        if (!context.user) {
          throw new Error("Unauthorized");
        }

        const {
          page = 1,
          limit = 10,
          astrologerName,
          status,
          startDate,
          endDate,
        } = filter;

        const userId = context.user.id;

        const skip = (page - 1) * limit;

        /* =========================================
       SESSION FILTER
    ========================================= */
        const sessionWhere = {
          userId,

          ...(status && {
            status,
          }),

          ...(startDate || endDate
            ? {
                createdAt: {
                  ...(startDate && {
                    gte: new Date(startDate),
                  }),

                  ...(endDate && {
                    lte: new Date(endDate),
                  }),
                },
              }
            : {}),

          ...(astrologerName && {
            astrologer: {
              name: {
                contains: astrologerName,
                mode: "insensitive",
              },
            },
          }),
        };

        /* =========================================
       TOTAL COUNT
    ========================================= */
        const totalCount = await prisma.session.count({
          where: sessionWhere,
        });

        /* =========================================
       FETCH SESSIONS
    ========================================= */
        const sessions = await prisma.session.findMany({
          where: sessionWhere,

          include: {
            user: {
              select: {
                id: true,
                name: true,
                mobile: true,
                countryCode: true,
              },
            },

            astrologer: {
              select: {
                id: true,
                displayName: true,
                profilePic: true,
                experience: true,
                rating: true,
                skills: true,
                languages: true,

                pricing: {
                  where: {
                    isActive: true,
                  },

                  select: {
                    type: true,
                    price: true,
                    offerPrice: true,
                    commissionPercent: true,
                    isActive: true,
                  },
                },
              },
            },

            messages: {
              orderBy: {
                createdAt: "desc",
              },

              take: 1,

              select: {
                id: true,
                msgId: true,
                roomId: true,
                senderId: true,
                receiverId: true,
                message: true,
                image: true,
                sender: true,
                replyTo: true,
                createdAt: true,
              },
            },
          },

          orderBy: {
            createdAt: "desc",
          },

          skip,
          take: limit,
        });

        /* =========================================
       SUMMARY
    ========================================= */
        let totalCoinsDeducted = 0;
        let totalCoinsEarned = 0;
        let totalCommission = 0;

        sessions.forEach((session) => {
          totalCoinsDeducted += session.coinsDeducted || 0;
          totalCoinsEarned += session.coinsEarned || 0;
          totalCommission += session.commission || 0;
        });

        /* =========================================
       RESPONSE DATA
    ========================================= */
        const data = sessions.map((session, index) => {
          const lastMessage = session.messages?.[0] || null;

          // duration in minutes
          let durationMinutes = 0;

          if (session.durationSec) {
            durationMinutes = Math.ceil(session.durationSec / 60);
          }

          // active pricing
          const activePricing =
            session.astrologer?.pricing?.find((p) => p.type === "CHAT") ||
            session.astrologer?.pricing?.[0];

          return {
            srNo: skip + index + 1,

            roomId: lastMessage?.roomId || null,

            sessionId: session.id,
            source: session.source || null,

            startedAt: session.startedAt
              ? session.startedAt.toISOString()
              : null,

            endedAt: session.endedAt ? session.endedAt.toISOString() : null,

            createdAt: session.createdAt
              ? session.createdAt.toISOString()
              : null,

            status: session.status,

            durationSec: session.durationSec || 0,

            durationMinutes,

            ratePerMin:
              session.ratePerMin ||
              activePricing?.offerPrice ||
              activePricing?.price ||
              0,

            coinsDeducted: session.coinsDeducted || 0,

            coinsEarned: session.coinsEarned || 0,

            commission: session.commission || 0,

            user: {
              id: session.user?.id,
              name: session.user?.name,
              mobile: session.user?.mobile,
              countryCode: session.user?.countryCode,
            },

            astrologer: {
              id: session.astrologer?.id,
              name: session.astrologer?.displayName,
              profilePic: session.astrologer?.profilePic,
              experience: session.astrologer?.experience,
              rating: session.astrologer?.rating,
              skills: session.astrologer?.skills,
              languages: session.astrologer?.languages,
            },

            lastMessage: lastMessage
              ? {
                  id: lastMessage.id,
                  msgId: lastMessage.msgId,
                  roomId: lastMessage.roomId,
                  senderId: lastMessage.senderId,
                  receiverId: lastMessage.receiverId,
                  sender: lastMessage.sender,
                  message: lastMessage.message,
                  image: lastMessage.image,
                  replyTo: lastMessage.replyTo,

                  createdAt: lastMessage.createdAt
                    ? lastMessage.createdAt.toISOString()
                    : null,
                }
              : null,
          };
        });

        return {
          success: true,

          summary: {
            totalCoinsDeducted,
            totalCoinsEarned,
            totalCommission,
            totalRecords: totalCount,
          },

          data,

          totalCount,

          currentPage: page,

          totalPages: Math.ceil(totalCount / limit),
        };
      } catch (error) {
        console.error("getUserChatHistory error:", error);

        throw new Error(error.message || "Failed to fetch chat history");
      }
    },

    getUserCallHistory: async (_, { filter = {} }, context) => {
      try {
        if (!context.user) {
          throw new Error("Unauthorized");
        }

        const {
          page = 1,
          limit = 10,
          astrologerName,
          status,
          startDate,
          endDate,
        } = filter;

        const userId = context.user.id;

        const skip = (page - 1) * limit;

        /* =========================================
       SESSION FILTER
    ========================================= */
        const sessionWhere = {
          userId,

          // ONLY CALL SESSIONS
          type: "CALL",

          ...(status && {
            status,
          }),

          ...(startDate || endDate
            ? {
                createdAt: {
                  ...(startDate && {
                    gte: new Date(startDate),
                  }),

                  ...(endDate && {
                    lte: new Date(endDate),
                  }),
                },
              }
            : {}),

          ...(astrologerName && {
            astrologer: {
              name: {
                contains: astrologerName,
                mode: "insensitive",
              },
            },
          }),
        };

        /* =========================================
       TOTAL COUNT
    ========================================= */
        const totalCount = await prisma.session.count({
          where: sessionWhere,
        });

        /* =========================================
       FETCH SESSIONS
    ========================================= */
        const sessions = await prisma.session.findMany({
          where: sessionWhere,

          include: {
            user: {
              select: {
                id: true,
                name: true,
                mobile: true,
                countryCode: true,
              },
            },

            astrologer: {
              select: {
                id: true,
                displayName: true,
                profilePic: true,
                experience: true,
                rating: true,
                skills: true,
                languages: true,

                pricing: {
                  where: {
                    isActive: true,
                  },

                  select: {
                    type: true,
                    price: true,
                    offerPrice: true,
                    commissionPercent: true,
                    isActive: true,
                  },
                },
              },
            },
          },

          orderBy: {
            createdAt: "desc",
          },

          skip,
          take: limit,
        });

        /* =========================================
       SUMMARY
    ========================================= */
        let totalCoinsDeducted = 0;
        let totalCoinsEarned = 0;
        let totalCommission = 0;

        sessions.forEach((session) => {
          totalCoinsDeducted += session.coinsDeducted || 0;
          totalCoinsEarned += session.coinsEarned || 0;
          totalCommission += session.commission || 0;
        });

        /* =========================================
       RESPONSE DATA
    ========================================= */
        const data = sessions.map((session, index) => {
          // duration in minutes
          let durationMinutes = 0;

          if (session.durationSec) {
            durationMinutes = Math.ceil(session.durationSec / 60);
          }

          // active pricing
          const activePricing =
            session.astrologer?.pricing?.find((p) => p.type === "CALL") ||
            session.astrologer?.pricing?.[0];

          return {
            srNo: skip + index + 1,

            sessionId: session.id,

            startedAt: session.startedAt
              ? session.startedAt.toISOString()
              : null,

            endedAt: session.endedAt ? session.endedAt.toISOString() : null,

            createdAt: session.createdAt
              ? session.createdAt.toISOString()
              : null,

            status: session.status,

            durationSec: session.durationSec || 0,

            durationMinutes,

            ratePerMin:
              session.ratePerMin ||
              activePricing?.offerPrice ||
              activePricing?.price ||
              0,

            coinsDeducted: session.coinsDeducted || 0,

            coinsEarned: session.coinsEarned || 0,

            commission: session.commission || 0,

            user: {
              id: session.user?.id,
              name: session.user?.name,
              mobile: session.user?.mobile,
              countryCode: session.user?.countryCode,
            },

            astrologer: {
              id: session.astrologer?.id,
              name: session.astrologer?.displayName,
              profilePic: session.astrologer?.profilePic,
              experience: session.astrologer?.experience,
              rating: session.astrologer?.rating,
              skills: session.astrologer?.skills,
              languages: session.astrologer?.languages,
            },
          };
        });

        return {
          success: true,

          summary: {
            totalCoinsDeducted,
            totalCoinsEarned,
            totalCommission,
            totalRecords: totalCount,
          },

          data,

          totalCount,

          currentPage: page,

          totalPages: Math.ceil(totalCount / limit),
        };
      } catch (error) {
        console.error("getUserCallHistory error:", error);

        throw new Error(error.message || "Failed to fetch call history");
      }
    },

    getGifts: async (_, __, context) => {
      try {
        const gifts = await prisma.gift.findMany({
          where: {
            status: "active",
          },
          orderBy: {
            amount: "asc",
          },
        });

        return {
          data: gifts,
          totalCount: gifts.length,
        };
      } catch (error) {
        console.error("getGifts error:", error);
        throw new Error(error.message || "Failed to fetch gifts");
      }
    },

    getBanners: async (_, { language }) => {
      try {
        const whereCondition = {
          status: true,

          ...(language && {
            language,
          }),
        };

        const banners = await prisma.banner.findMany({
          where: whereCondition,

          orderBy: {
            sortorder: "asc",
          },
        });

        return {
          data: banners,
          totalCount: banners.length,
        };
      } catch (error) {
        console.error("getBanners error:", error);

        throw new Error(error.message || "Failed to fetch banners");
      }
    },
    getFaqs: async () => {
      try {
        const faqs = await prisma.faq.findMany({
          orderBy: {
            createdAt: "desc",
          },
        });

        return {
          data: faqs,
          totalCount: faqs.length,
        };
      } catch (error) {
        console.error("getFaqs error:", error);

        throw new Error(error.message || "Failed to fetch FAQs");
      }
    },

    getTestimonials: async () => {
      try {
        const testimonials = await prisma.testimonial.findMany({
          orderBy: {
            createdAt: "desc",
          },
        });

        return {
          data: testimonials,
          totalCount: testimonials.length,
        };
      } catch (error) {
        console.error("getTestimonials error:", error);

        throw new Error(error.message || "Failed to fetch testimonials");
      }
    },

    getRemedies: async () => {
      try {
        const remedies = await prisma.remedy.findMany({
          where: {
            isActive: true,
          },

          orderBy: {
            createdAt: "desc",
          },
        });

        return {
          data: remedies.map((item) => ({
            id: item.id,
            title: item.title,
            description: item.description,
            isActive: item.isActive,
            createdAt: item.createdAt.toISOString(),
            updatedAt: item.updatedAt.toISOString(),
          })),

          totalCount: remedies.length,
        };
      } catch (error) {
        console.error("getRemedies error:", error);

        throw new Error("Failed to fetch remedies");
      }
    },
    getAboutPage: async () => {
      try {
        const aboutPage = await prisma.aboutPage.findFirst({
          where: {
            status: "PUBLISHED",
          },
        });

        if (!aboutPage) {
          throw new Error("About page not found");
        }

        return {
          id: aboutPage.id,
          pageType: aboutPage.pageType,
          heroTitle: aboutPage.heroTitle,
          heroDescription: aboutPage.heroDescription,

          mentors: aboutPage.mentors || [],

          founders: aboutPage.founders || [],

          metaTitle: aboutPage.metaTitle,
          metaDescription: aboutPage.metaDescription,
          keywords: aboutPage.keywords || [],

          status: aboutPage.status,

          createdAt: aboutPage.createdAt.toISOString(),
          updatedAt: aboutPage.updatedAt.toISOString(),
        };
      } catch (error) {
        console.error("getAboutPage error:", error);

        throw new Error("Failed to fetch about page");
      }
    },
    getPrivacyPage: async () => {
      return await prisma.privacyPage.findFirst({
        where: {
          pageType: "privacy-policy",
        },
      });
    },
    getRefundPolicyPage: async () => {
      return await prisma.refundPolicyPage.findFirst({
        where: {
          pageType: "refund-policy",
        },
      });
    },
    getDisclaimerPage: async () => {
      return await prisma.disclaimerPage.findFirst({
        where: {
          pageType: "disclaimer",
        },
      });
    },

    getAppVersion: async (_, { platform }) => {
      try {
        const appVersion = await prisma.appVersion.findFirst({
          where: {
            platform,
          },

          orderBy: {
            createdAt: "desc",
          },
        });

        if (!appVersion) {
          throw new Error("App version not found");
        }

        return {
          id: appVersion.id,

          platform: appVersion.platform,

          latestVersion: appVersion.latestVersion,

          minimumVersion: appVersion.minimumVersion,

          forceUpdate: appVersion.forceUpdate,

          maintenanceMode: appVersion.maintenanceMode,

          maintenanceMessage: appVersion.maintenanceMessage,

          playStoreUrl: appVersion.playStoreUrl,

          appStoreUrl: appVersion.appStoreUrl,

          releaseNotes: appVersion.releaseNotes,

          createdAt: appVersion.createdAt.toISOString(),

          updatedAt: appVersion.updatedAt.toISOString(),
        };
      } catch (error) {
        console.error("getAppVersion error:", error);

        throw new Error(error.message || "Failed to fetch app version");
      }
    },
    getChatMessagesBySessionId: async (_, { sessionId }, context) => {
      try {
        if (!context.user) {
          throw new Error("Unauthorized");
        }

        if (!sessionId) {
          throw new Error("Session ID is required");
        }

        const messages = await prisma.message.findMany({
          where: {
            sessionId,
          },

          orderBy: {
            createdAt: "asc",
          },
        });

        return messages.map((msg) => ({
          id: msg.id,
          msgId: msg.msgId,
          roomId: msg.roomId,

          senderId: msg.senderId,
          receiverId: msg.receiverId,

          message: msg.message,
          image: msg.image,

          sender: msg.sender,

          replyTo: msg.replyTo,
          time: msg.time,

          createdAt: msg.createdAt ? msg.createdAt.toISOString() : null,
        }));
      } catch (error) {
        console.error("getChatMessagesBySessionId error:", error);

        throw new Error(error.message || "Failed to fetch session messages");
      }
    },
    getSessionRemedy: async (_, { sessionId }, context) => {
      if (!context.user) {
        throw new Error("Unauthorized");
      }

      const remedy = await prisma.sessionRemedy.findFirst({
        where: {
          sessionId,
        },
        include: {
          session: {
            include: {
              astrologer: true,
            },
          },
        },
      });

      if (!remedy) return null;

      return {
        id: remedy.id,
        remedyText: remedy.remedyText,
        createdAt: remedy.createdAt.toISOString(),
        astrologerName: remedy.session.astrologer.name,
      };
    },

    getUserSessions: async (_, { filter }, context) => {
      try {
        if (!context.user) {
          throw new Error("Unauthorized");
        }

        const userId = context.user.id;

        const {
          status,
          type,
          fromDate,
          toDate,
          page = 1,
          limit = 10,
        } = filter || {};

        const skip = (page - 1) * limit;

        // -----------------------------------
        // BUILD DYNAMIC WHERE CONDITION
        // -----------------------------------

        const where = {
          userId,

          ...(status && {
            status,
          }),

          ...(type && {
            type,
          }),

          ...(fromDate || toDate
            ? {
                createdAt: {
                  ...(fromDate && {
                    gte: new Date(fromDate),
                  }),

                  ...(toDate && {
                    lte: new Date(toDate),
                  }),
                },
              }
            : {}),
        };

        const [sessions, totalCount] = await Promise.all([
          prisma.session.findMany({
            where,

            include: {
              user: {
                select: {
                  name: true,
                },
              },

              astrologer: {
                select: {
                  name: true,
                  displayName: true,
                  profilePic: true,
                },
              },
            },

            orderBy: {
              createdAt: "desc",
            },

            skip,
            take: limit,
          }),

          prisma.session.count({
            where,
          }),
        ]);

        // -----------------------------------
        // TRANSFORM RESPONSE
        // -----------------------------------

        const formatted = sessions.map((s) => {
          const ratePerSecond = Number(s.ratePerMin || 0) / 60;

          return {
            id: s.id,

            userName: s.user?.name || "",

            astrologerName: s.astrologer?.name || "",

            displayName: s.astrologer?.displayName || "",

            astrologerImage: s.astrologer?.profilePic || "",

            // -----------------------------------
            // CALL / CHAT
            // -----------------------------------
            type: s.type,

            status: s.status,

            startedAt: s.startedAt,

            endedAt: s.endedAt,

            durationSec: s.durationSec || 0,

            durationMin: Math.ceil((s.durationSec || 0) / 60),

            ratePerMin: s.ratePerMin,

            ratePerSecond: Number(ratePerSecond.toFixed(2)),

            totalCharge: s.coinsDeducted,

            coinsEarned: s.coinsEarned,

            commission: s.commission,
          };
        });

        // -----------------------------------
        // RESPONSE
        // -----------------------------------

        return {
          data: formatted,

          totalCount,

          currentPage: page,

          totalPages: Math.ceil(totalCount / limit),
        };
      } catch (error) {
        console.error("getUserSessions error:", error);

        throw new Error(error.message || "Failed to fetch sessions");
      }
    },

    getChatMessages: async (_, { roomId, limit = 50, offset = 0 }, context) => {
      try {
        if (!context.user) {
          throw new Error("Unauthorized");
        }

        if (!roomId) {
          throw new Error("roomId is required");
        }

        const redisKey = `chat_messages:${roomId}`;

        //  Pagination (important for performance)
        // Example: last 50 messages
        const start = -(offset + limit);
        const end = offset === 0 ? -1 : -(offset + 1);

        const rawMessages = await redis.lrange(redisKey, start, end);

        if (!rawMessages || rawMessages.length === 0) {
          return [];
        }

        const parsedMessages = [];

        for (const msg of rawMessages) {
          try {
            const parsed = JSON.parse(msg);

            parsedMessages.push({
              msg_id: parsed.msg_id || "",
              sender_id: parsed.sender_id || "",
              room_id: parsed.room_id || "",
              received_id: parsed.received_id || "",
              message: parsed.message || "",
              image: parsed.image || null,
              sender: parsed.sender || "",
              replyTo: parsed.replyTo || null,

              //  FIX TIME FORMAT ISSUE
              time: isNaN(new Date(parsed.time).getTime())
                ? new Date().toISOString()
                : new Date(parsed.time).toISOString(),
            });
          } catch (err) {
            console.error("Invalid message JSON:", msg);
          }
        }

        //  Ensure correct order (old → new)
        parsedMessages.sort((a, b) => new Date(a.time) - new Date(b.time));

        return parsedMessages;
      } catch (error) {
        console.error("getChatMessages error:", error);
        throw new Error(error.message || "Failed to fetch chat messages");
      }
    },

    recentIntakes: async (_, __, context) => {
      try {
        const userId = context.user.id;

        if (!userId) {
          throw new Error("Unauthorized");
        }

        const recentIntakes = await prisma.intake.findMany({
          where: {
            userId: userId,
          },
          orderBy: {
            createdAt: "desc",
          },
          take: 5,
          include: {
            astrologer: true, // optional if you want astrologer details
          },
        });

        return {
          success: true,
          message: "Recent intake fetched successfully",
          data: recentIntakes,
        };
      } catch (error) {
        throw new Error(error.message);
      }
    },
    getFreeServices: async () => {
      try {
        const services = await prisma.freeService.findMany({
          where: {
            isActive: true,
          },
          orderBy: [
            {
              order: "asc",
            },
            {
              createdAt: "desc",
            },
          ],
        });

        return {
          data: services.map((item) => ({
            id: item.id,
            title: item.title,
            slug: item.slug,
            href: item.href,
            icon: item.icon,
            isActive: item.isActive,
            order: item.order,
            createdAt: item.createdAt.toISOString(),
            updatedAt: item.updatedAt.toISOString(),
          })),
          totalCount: services.length,
        };
      } catch (error) {
        console.error("getFreeServices error:", error);

        throw new Error(error.message || "Failed to fetch free services");
      }
    },

    getFreeServiceById: async (_, { id }) => {
      try {
        const service = await prisma.freeService.findUnique({
          where: {
            id,
          },
        });

        if (!service) {
          throw new Error("Free service not found");
        }

        return {
          id: service.id,
          title: service.title,
          slug: service.slug,
          href: service.href,
          icon: service.icon,
          isActive: service.isActive,
          order: service.order,
          createdAt: service.createdAt.toISOString(),
          updatedAt: service.updatedAt.toISOString(),
        };
      } catch (error) {
        console.error("getFreeServiceById error:", error);

        throw new Error(error.message || "Failed to fetch free service");
      }
    },

    getGiftHistory: async (_, args, context) => {
      try {
        const giftHistory = await prisma.giftHistory.findMany({
          orderBy: {
            createdAt: "desc",
          },
          include: {
            user: {
              select: {
                id: true,
                name: true,
                mobile: true,
              },
            },
            astrologer: {
              select: {
                id: true,
                name: true,
                profilePic: true,
              },
            },
          },
        });

        return giftHistory.map((item) => ({
          id: item.id,
          userId: item.userId,
          astrologerId: item.astrologerId,
          giftId: item.giftId,
          giftName: item.giftName,
          giftPrice: item.giftPrice,
          createdAt: item.createdAt.toISOString(),

          user: item.user,
          astrologer: item.astrologer,
        }));
      } catch (error) {
        console.error("getGiftHistory error:", error);
        throw new Error(error.message);
      }
    },
    isFollowing: async (_, { astrologerId }, context) => {
      try {
        const { user } = context;

        if (!user) {
          return {
            isFollowing: false,
          };
        }

        const follow = await prisma.astrologerFollow.findUnique({
          where: {
            userId_astrologerId: {
              userId: user.id,
              astrologerId,
            },
          },
        });

        return {
          isFollowing: !!follow,
        };
      } catch (error) {
        throw new Error(error.message);
      }
    },
    getAstrologerFollowersCount: async (_, { astrologerId }, context) => {
      try {
        // const { prisma } = context;

        const totalFollowers = await prisma.astrologerFollow.count({
          where: {
            astrologerId,
          },
        });

        return {
          totalFollowers,
        };
      } catch (error) {
        throw new Error(error.message);
      }
    },
    getFollowedAstrologers: async (_, { page = 1, limit = 10 }, context) => {
      try {
        const { user } = context;

        if (!user) {
          throw new Error("Unauthorized");
        }

        const skip = (page - 1) * limit;

        const total = await prisma.astrologerFollow.count({
          where: {
            userId: user.id,
          },
        });

        const followedAstrologers = await prisma.astrologerFollow.findMany({
          where: {
            userId: user.id,
          },
          include: {
            astrologer: {
              include: {
                pricing: true,
                wallet: true,
                offers: {
                  include: {
                    offer: true,
                  },
                },
              },
            },
          },
          orderBy: {
            createdAt: "desc",
          },
          skip,
          take: limit,
        });

        return {
          astrologers: followedAstrologers.map((follow) => ({
            ...follow.astrologer,
            createdAt: follow.createdAt,
            isChatActive: follow.astrologer.isChatActive,
            isCallActive: follow.astrologer.isCallActive,
            isLiveActive: follow.astrologer.isLiveActive,
            isPromotional: follow.astrologer.isPromotional,
            isBusy: follow.astrologer.isBusy,
          })),
          total,
          page,
          limit,
          totalPages: Math.ceil(total / limit),
        };
      } catch (error) {
        throw new Error(error.message);
      }
    },

    getSessionRemedies: async (_, { sessionId }, context) => {
      try {
        const { user } = context;

        if (!user) {
          throw new Error("Unauthorized");
        }

        return await prisma.sessionRemedy.findMany({
          where: {
            sessionId,
          },
          orderBy: {
            createdAt: "desc",
          },
        });
      } catch (error) {
        throw new Error(error.message);
      }
    },

    getCategories: async () => {
      try {
        const categories = await prisma.category.findMany({
          orderBy: {
            createdAt: "desc",
          },
        });

        return categories.map((category) => ({
          ...category,
          createdAt: category.createdAt.toISOString(),
        }));
      } catch (error) {
        console.error("getCategories error:", error);

        throw new Error(error.message || "Failed to fetch categories");
      }
    },

    getCategory: async (_, { slug }) => {
      try {
        const category = await prisma.category.findUnique({
          where: { slug },
          include: {
            services: {
              include: {
                astrologerMappings: {
                  select: {
                    price: true,
                  },
                },
              },
            },
          },
        });

        if (!category) {
          throw new Error("Category not found");
        }

        return {
          ...category,
          createdAt: category.createdAt.toISOString(),
          services: category.services.map((service) => ({
            ...service,
            price: service.price ?? null,
            createdAt: service.createdAt.toISOString(),
            updatedAt: service.updatedAt.toISOString(),
          })),
        };
      } catch (error) {
        console.error("getCategory error:", error);

        throw new Error(error.message || "Failed to fetch category");
      }
    },

    getServices: async () => {
      try {
        const services = await prisma.service.findMany({
          include: {
            category: true,
          },
          orderBy: {
            createdAt: "desc",
          },
        });

        return services.map((service) => ({
          ...service,

          createdAt: service.createdAt?.toISOString(),
          updatedAt: service.updatedAt?.toISOString(),

          category: service.category
            ? {
                ...service.category,
                createdAt: service.category.createdAt?.toISOString(),
                updatedAt: service.category.updatedAt?.toISOString(),
              }
            : null,
        }));
      } catch (error) {
        console.error("getServices error:", error);
        throw new Error(error.message || "Failed to fetch services");
      }
    },

    getService: async (_, { slug }) => {
      try {
        const service = await prisma.service.findUnique({
          where: {
            slug,
          },
          include: {
            category: true,

            astrologerMappings: {
              include: {
                astrologer: true,
              },
            },
          },
        });

        if (!service) {
          throw new Error("Service not found");
        }

        return {
          ...service,

          createdAt: service.createdAt.toISOString(),
          updatedAt: service.updatedAt.toISOString(),

          category: service.category
            ? {
                ...service.category,
                createdAt: service.category.createdAt.toISOString(),
              }
            : null,

          astrologerMappings: (service.astrologerMappings || []).map(
            (mapping) => ({
              ...mapping,

              astrologer: mapping.astrologer
                ? {
                    ...mapping.astrologer,
                  }
                : null,
            }),
          ),
        };
      } catch (error) {
        console.error("getService error:", error);
        throw new Error(error.message || "Failed to fetch service");
      }
    },

    getMyServiceBookings: async (_, { page = 1, limit = 10 }, { user }) => {
      const skip = (page - 1) * limit;

      const [data, totalCount] = await Promise.all([
        prisma.serviceBooking.findMany({
          where: {
            userId: user.id,
          },
          include: {
            service: true,
            astrologer: true,
          },
          orderBy: {
            createdAt: "desc",
          },
          skip,
          take: limit,
        }),
        prisma.serviceBooking.count({
          where: {
            userId: user.id,
          },
        }),
      ]);

      return {
        data,
        totalCount,
        currentPage: page,
        totalPages: Math.ceil(totalCount / limit),
      };
    },

    blogs: async () => {
      const blogs = await prisma.blog.findMany({
        include: {
          categories: {
            include: {
              category: true,
            },
          },
        },
        orderBy: {
          createdAt: "desc",
        },
      });

      return blogs.map((blog) => ({
        ...blog,
        categories: blog.categories?.map((item) => item.category) || [],
      }));
    },
    blogBySlug: async (_, { slug }) => {
      const blog = await prisma.blog.findUnique({
        where: {
          slug,
        },
        include: {
          categories: {
            include: {
              category: true,
            },
          },
        },
      });

      return {
        ...blog,
        categories: blog?.categories?.map((item) => item.category) || [],
      };
    },
    blogCategories: async () => {
      const data = await prisma.blogCategory.findMany();
      return data;
    },
    getSimilarAstrologers: async (_, { astrologerId }, context) => {
      try {
        // if (!context.user) {
        //   throw new Error("Unauthorized");
        // }

        const userId = context.user.id;

        const currentAstro = await prisma.astrologer.findUnique({
          where: {
            id: astrologerId,
          },
          select: {
            skills: true,
          },
        });

        if (!currentAstro) {
          throw new Error("Astrologer not found");
        }

        const skills = currentAstro.skills || [];

        let astrologers = await prisma.astrologer.findMany({
          where: {
            id: {
              not: astrologerId,
            },
            skills: {
              hasSome: skills,
            },
          },
          include: {
            pricing: {
              where: {
                isActive: true,
              },
            },
          },
          take: 6,
        });

        if (astrologers.length < 6) {
          const existingIds = [astrologerId, ...astrologers.map((i) => i.id)];

          const randomAstros = await prisma.astrologer.findMany({
            where: {
              id: {
                notIn: existingIds,
              },
            },
            include: {
              pricing: {
                where: {
                  isActive: true,
                },
              },
            },
            take: 6 - astrologers.length,
          });

          astrologers = [...astrologers, ...randomAstros];
        }

        const pricingConfig = await prisma.pricingConfig.findFirst();

        const usage = await prisma.userOfferUsage.findUnique({
          where: {
            userId,
          },
        });

        const result = [];

        for (const astro of astrologers) {
          const activeOffer = await prisma.astrologerOffer.findFirst({
            where: {
              astrologerId: astro.id,
              isActive: true,
            },
            include: {
              offer: true,
            },
          });

          const specialOffer = activeOffer?.offer ?? null;

          result.push({
            ...astro,

            activeOffer: specialOffer
              ? {
                  id: specialOffer.id,
                  offerName: specialOffer.offerName,
                  price: specialOffer.price,
                  description: specialOffer.description,
                }
              : null,

            pricing: astro.pricing.map((p) => {
              let finalPrice = p.price;
              let appliedOffer = null;

              if (specialOffer) {
                finalPrice = specialOffer.price;
                appliedOffer = specialOffer.offerName;
              } else if (
                pricingConfig?.isFirstOfferEnabled &&
                !usage?.usedFirst
              ) {
                finalPrice =
                  p.type === "CHAT"
                    ? pricingConfig.firstChatPrice
                    : pricingConfig.firstCallPrice;

                appliedOffer = "FIRST_TIME_OFFER";
              } else if (
                pricingConfig?.isSecondOfferEnabled &&
                usage?.usedFirst &&
                !usage?.usedSecond
              ) {
                finalPrice =
                  p.type === "CHAT"
                    ? pricingConfig.secondChatPrice
                    : pricingConfig.secondCallPrice;

                appliedOffer = "SECOND_TIME_OFFER";
              } else if (pricingConfig?.isGlobalOfferEnabled) {
                finalPrice =
                  p.type === "CHAT"
                    ? pricingConfig.globalChatPrice
                    : pricingConfig.globalCallPrice;

                appliedOffer = "GLOBAL_OFFER";
              }

              return {
                ...p,
                price: finalPrice,
                originalPrice: p.price,
                appliedOffer,
              };
            }),
          });
        }

        return result;
      } catch (error) {
        console.error(error);
        throw new Error(error.message);
      }
    },
    getUpcomingLives: async (_, { page = 1, limit = 10 }) => {
      try {
        const safePage = Math.max(1, Number(page) || 1);
        const safeLimit = Math.min(50, Math.max(1, Number(limit) || 10));
        const skip = (safePage - 1) * safeLimit;

        const where = {
          isDeleted: false,
          status: {
            in: ["LIVE", "SCHEDULED"],
          },
        };

        const [data, totalCount] = await Promise.all([
          prisma.liveStream.findMany({
            where,
            include: {
              astrologer: {
                select: {
                  id: true,
                  name: true,
                  displayName: true,
                  profilePic: true,
                  rating: true,
                },
              },
            },
            orderBy: [{ scheduledAt: "asc" }, { createdAt: "desc" }],
            skip,
            take: safeLimit,
          }),

          prisma.liveStream.count({ where }),
        ]);

        return {
          data,
          totalCount,
          currentPage: safePage,
          totalPages: Math.ceil(totalCount / safeLimit),
        };
      } catch (error) {
        console.error("getUpcomingLives Error:", error);

        throw new Error(error.message || "Failed to fetch upcoming lives");
      }
    },

    joinLive: async (_, { channelName }, { user }) => {
      let currentStep = "initialization";

      try {
        // =====================================================
        // 1. Validate authentication
        // =====================================================
        currentStep = "user authentication";

        if (!user?.id) {
          throw new Error("Unauthorized: Please log in to watch live");
        }

        if (
          !channelName ||
          typeof channelName !== "string" ||
          !channelName.trim()
        ) {
          throw new Error("A valid channel name is required");
        }

        const normalizedChannelName = channelName.trim();

        // =====================================================
        // 2. Find active live stream
        // =====================================================
        currentStep = "find live stream";

        const stream = await prisma.liveStream.findFirst({
          where: {
            channelName: normalizedChannelName,
            status: "LIVE",
            isDeleted: false,
          },
          select: {
            id: true,
            astrologerId: true,
            channelName: true,
            chatRoomId: true,
            totalViews: true,
            status: true,
          },
        });

        if (!stream) {
          throw new Error("Live stream not found or has already ended");
        }

        if (!stream.chatRoomId) {
          throw new Error("Chat room is not configured for this live stream");
        }

        // =====================================================
        // 3. Fetch logged-in user details
        // =====================================================
        currentStep = "fetch user details";

        const dbUser = await prisma.user.findUnique({
          where: {
            id: user.id,
          },
          select: {
            id: true,
            name: true,
          },
        });

        if (!dbUser) {
          throw new Error("User not found in the database");
        }

        // =====================================================
        // 4. Validate Agora RTC configuration
        // =====================================================
        currentStep = "validate Agora RTC configuration";

        const appId = process.env.AGORA_APP_ID?.trim();
        const appCertificate = process.env.AGORA_APP_CERTIFICATE?.trim();

        if (!appId || !appCertificate) {
          throw new Error(
            "Agora RTC configuration is missing. Check AGORA_APP_ID and AGORA_APP_CERTIFICATE.",
          );
        }

        // =====================================================
        // 5. Validate Agora Chat configuration
        // =====================================================
        currentStep = "validate Agora Chat configuration";

        const chatAppKey = process.env.AGORA_CHAT_APP_KEY?.trim();
        const chatAppId = process.env.AGORA_CHAT_APP_ID?.trim();
        const chatAppCertificate =
          process.env.AGORA_CHAT_APP_CERTIFICATE?.trim();

        if (!chatAppKey) {
          throw new Error("AGORA_CHAT_APP_KEY is missing");
        }

        if (!chatAppId || !chatAppCertificate) {
          throw new Error(
            "Agora Chat token configuration is missing. Check AGORA_CHAT_APP_ID and AGORA_CHAT_APP_CERTIFICATE.",
          );
        }

        // =====================================================
        // 6. Generate stable Agora Chat user ID
        // =====================================================
        currentStep = "generate Agora Chat user ID";

        const normalizedName = (dbUser.name || "user")
          .trim()
          .toLowerCase()
          .normalize("NFKD")
          .replace(/[\u0300-\u036f]/g, "")
          .replace(/[^a-z0-9]+/g, "_")
          .replace(/^_+|_+$/g, "")
          .slice(0, 40);

        const chatUserId = `${normalizedName || "user"}_${dbUser.id}`;

        // =====================================================
        // 7. Create or verify Agora Chat user
        // =====================================================
        currentStep = "create or verify Agora Chat user";

        // createAgoraChatUser is now imported from agoraToken.js.
        // No separate agoraChat.js import is required.
        await createAgoraChatUser(chatUserId);

        // =====================================================
        // 8. Get or create persistent Agora viewer session
        // =====================================================
        currentStep = "get or create viewer session";

        const now = new Date();

        // Keep this expiry aligned with your RTC token validity.
        const sessionExpiry = new Date(now.getTime() + 60 * 60 * 1000);

        let viewerSession = null;

        const sessionWhere = {
          liveStreamId_userId: {
            liveStreamId: stream.id,
            userId: dbUser.id,
          },
        };

        // Check whether this user already has a session
        // for this live stream.
        viewerSession = await prisma.liveViewerSession.findUnique({
          where: sessionWhere,
        });

        if (
          viewerSession &&
          viewerSession.expiresAt &&
          viewerSession.expiresAt > now
        ) {
          // Reuse the existing UID when the viewer refreshes.
          console.log("Reusing existing Agora viewer UID", {
            liveStreamId: stream.id,
            userId: dbUser.id,
            uid: viewerSession.agoraUid,
          });

          viewerSession = await prisma.liveViewerSession.update({
            where: sessionWhere,
            data: {
              expiresAt: sessionExpiry,
            },
          });
        } else {
          // Session does not exist or has expired.
          // Generate and persist a new UID.
          let sessionCreated = false;
          let lastSessionError = null;

          for (let attempt = 1; attempt <= 5; attempt++) {
            const newUid = Math.floor(Math.random() * 1000000) + 1;

            try {
              if (viewerSession) {
                // Existing session expired: replace its UID.
                viewerSession = await prisma.liveViewerSession.update({
                  where: sessionWhere,
                  data: {
                    agoraUid: newUid,
                    expiresAt: sessionExpiry,
                  },
                });
              } else {
                // First-time viewer: create a new session.
                viewerSession = await prisma.liveViewerSession.create({
                  data: {
                    liveStreamId: stream.id,
                    userId: dbUser.id,
                    agoraUid: newUid,
                    expiresAt: sessionExpiry,
                  },
                });
              }

              sessionCreated = true;
              break;
            } catch (error) {
              lastSessionError = error;

              // P2002 indicates a unique constraint violation.
              if (error.code === "P2002") {
                console.warn(
                  `Agora UID/session collision. Retrying attempt ${attempt}/5`,
                );
                continue;
              }

              throw error;
            }
          }

          if (!sessionCreated || !viewerSession) {
            throw (
              lastSessionError ||
              new Error("Unable to create Agora viewer session")
            );
          }
        }

        // Always use the UID stored in the database.
        const uid = viewerSession.agoraUid;

        if (!Number.isInteger(uid) || uid <= 0) {
          throw new Error("Invalid persisted Agora viewer UID");
        }

        // =====================================================
        // 9. Generate Agora RTC subscriber token
        // =====================================================
        currentStep = "generate RTC subscriber token";

        const rtcToken = generateRtcToken({
          channelName: stream.channelName,
          uid,
          role: "subscriber",
        });

        if (!rtcToken) {
          throw new Error("Failed to generate Agora RTC token");
        }

        // =====================================================
        // 10. Generate Agora Chat user token
        // =====================================================
        currentStep = "generate Agora Chat user token";

        const chatToken = await generateChatToken(chatUserId);

        if (!chatToken) {
          throw new Error("Failed to generate Agora Chat user token");
        }

        // =====================================================
        // 11. Increment total views
        // =====================================================
        currentStep = "increment live stream views";

        const updatedStream = await prisma.liveStream.update({
          where: {
            id: stream.id,
          },
          data: {
            totalViews: {
              increment: 1,
            },
          },
          select: {
            totalViews: true,
          },
        });

        // =====================================================
        // 12. Return viewer credentials
        // =====================================================
        currentStep = "prepare joinLive response";

        return {
          id: stream.id,

          // Astrologer details
          astrologerId: stream.astrologerId,

          // Live stream information
          channelName: stream.channelName,

          // Total views
          totalViews: updatedStream.totalViews,

          // Agora RTC
          appId,
          uid,
          rtcToken,

          // Agora Chat
          chatUserId,
          chatToken,
          chatRoomId: stream.chatRoomId,
          chatAppKey,
        };
      } catch (error) {
        // Never log tokens, passwords, or certificates.
        console.error("joinLive failed", {
          step: currentStep,
          channelName,
          userId: user?.id,
          errorCode: error.code,
          httpStatus: error.response?.status,
          agoraError: error.response?.data?.error,
          agoraErrorDescription: error.response?.data?.error_description,
          message: error.message,
        });

        throw new Error(
          `Failed to join live during "${currentStep}": ${error.message}`,
        );
      }
    },

    getLiveGifts: async (_, __, { user }) => {
      try {
        console.log("========== getLiveGifts ==========");
        console.log("Authenticated user:", user?.id);

        // 1. Validate authentication
        if (!user) {
          throw new Error("Unauthorized");
        }

        // 2. Validate shared Prisma client
        if (!prisma) {
          throw new Error("Prisma client is not initialized");
        }

        if (!prisma.gift) {
          throw new Error(
            "Prisma Gift model is missing. Run Prisma client generation.",
          );
        }

        // 3. Fetch active gifts from the existing Gift table
        const gifts = await prisma.gift.findMany({
          where: {
            status: "active",
          },
          select: {
            id: true,
            name: true,
            amount: true,
            image: true,
          },
          orderBy: {
            amount: "asc",
          },
        });

        console.log("Active gifts found:", gifts.length);

        // 4. Map existing Gift fields to the live-gift response
        return gifts.map((gift) => ({
          id: gift.id,
          name: gift.name,
          price: Number(gift.amount),
          image: gift.image,
          icon: gift.image,
          isActive: gift.status === "active",
        }));
      } catch (error) {
        console.error("getLiveGifts failed:", error.message);
        throw error;
      }
    },

    getCoupons: async (_, __, context) => {
      try {
        /*
         * ---------------------------------------------
         * AUTHENTICATION
         * ---------------------------------------------
         */
        if (!context.user) {
          throw new Error("Unauthorized");
        }

        const userId = context.user.id;

        /*
         * ---------------------------------------------
         * GET ALL ACTIVE COUPONS
         * ---------------------------------------------
         */
        const coupons = await prisma.coupon.findMany({
          where: {
            status: true,
            visibility: "VISIBLE",
          },
          orderBy: {
            createdAt: "desc",
          },
        });

        /*
         * ---------------------------------------------
         * REMOVE COUPONS ALREADY REDEEMED BY USER
         * ---------------------------------------------
         */
        const availableCoupons = [];

        for (const coupon of coupons) {
          const alreadyRedeemed = await prisma.couponRedemption.findFirst({
            where: {
              couponId: coupon.id,
              userId: userId,
            },
          });

          if (alreadyRedeemed) {
            continue;
          }

          /*
           * Check global redemption limit
           */
          if (
            coupon.redeemLimit !== null &&
            coupon.redeemLimit !== undefined &&
            coupon.usedCount >= coupon.redeemLimit
          ) {
            continue;
          }

          /*
           * Check coupon date
           */
          const now = new Date();

          if (coupon.startDate && coupon.startDate > now) {
            continue;
          }

          if (coupon.endDate && coupon.endDate < now) {
            continue;
          }

          availableCoupons.push(coupon);
        }

        return availableCoupons;
      } catch (error) {
        console.error("Get coupons error:", error);

        throw new Error(error.message || "Failed to fetch coupons");
      }
    },
    getServiceBooking: async (_, { bookingId }) => {
      return prisma.serviceBooking.findUnique({
        where: {
          id: bookingId,
        },
        include: {
          service: true,
          astrologer: true,
        },
      });
    },
    getPaymentInvoice: async (_, { transactionId }) => {
      try {
        const transaction = await prisma.walletTransaction.findUnique({
          where: {
            id: transactionId,
          },
          include: {
            userWallet: {
              include: {
                user: true,
              },
            },
          },
        });

        if (!transaction) {
          throw new Error("Wallet transaction not found");
        }

        if (transaction.description !== "Recharge successful") {
          throw new Error("Invoice is available only for wallet recharge");
        }

        const userId = transaction.userWallet?.user?.id;

        const payment = await prisma.payment.findFirst({
          where: {
            rechargePackId: transaction.rechargePackId,
            status: "SUCCESS",
            userId: userId,
          },
          orderBy: {
            createdAt: "desc",
          },
        });

        if (!payment) {
          throw new Error("Payment not found");
        }

        const amount = Number(payment.amount || 0);
        const gstRate = Number(payment.gstRate || 18);

        const taxableAmount = amount / (1 + gstRate / 100);

        const totalTax = amount - taxableAmount;

        return {
          id: transaction.id,

          invoiceNo: payment.invoiceNo || `INV-${transaction.id.slice(0, 8)}`,

          transactionId: payment.transactionId || transaction.id,

          razorpayOrderId: payment.razorpayOrderId || null,

          razorpayPaymentId: payment.razorpayPaymentId || null,

          amount: taxableAmount,

          discount: 0,

          taxableAmount,

          sgst: 0,
          cgst: 0,
          igst: totalTax,

          sgstRate: 0,
          cgstRate: 0,
          igstRate: gstRate,

          gstRate,

          totalTax,

          totalAmount: amount,

          amountReceived: amount,

          amountInWords: payment.amountInWords || null,

          userName: transaction.userWallet?.user?.name || "-",

          city: payment.city || "-",

          state: payment.state || "-",

          pincode: "-",

          country: transaction.userWallet?.user?.country || "India",
          placeOfSupply: payment.state || "-",

          supplierGSTIN: payment.supplierGSTIN || "07ABBFM1961C1ZN",

          supplierAddress:
            payment.supplierAddress ||
            "2ND FLOOR, 1511/2B, Kotla Mubarakpur, Bhishma Pitamah Marg, Wazir Nagar, New Delhi, South East Delhi, Delhi, 110003",

          website: payment.website || "www.dhwaniastro.com",

          email: payment.email || "support@dhwaniastro.com",

          recipientGSTIN: payment.recipientGSTIN || "-",

          transactionHistoryUrl: payment.transactionHistoryUrl || "-",

          hsnSac: payment.hsnSac || "999799",

          reverseCharge: payment.reverseCharge || false,

          panNumber: payment.panNumber || "ABBFM1961C",

          createdAt: transaction.createdAt,
        };
      } catch (error) {
        console.error("getPaymentInvoice error:", error);

        throw new Error(error.message || "Failed to fetch payment invoice");
      }
    },
    getPujaBooking: async (_, { bookingId }, { user }) => {
      if (!user?.id) {
        throw new GraphQLError("Unauthorized.");
      }

      const booking = await prisma.pujaBooking.findFirst({
        where: {
          id: bookingId,
          userId: user.id,
        },
        include: {
          puja: {
            select: {
              title: true,
            },
          },
        },
      });

      if (!booking) {
        throw new GraphQLError("Booking not found.");
      }

      return booking;
    },

    getPujaPaymentOrder: async (_, { bookingId }, { user }) => {
      if (!user?.id) {
        throw new GraphQLError("Unauthorized");
      }
      const paymentOrder = await prisma.pujaPaymentOrder.findFirst({
        where: {
          bookingId,
          userId: user.id,
        },
        orderBy: {
          createdAt: "desc",
        },
      });
      if (!paymentOrder) {
        throw new GraphQLError("Puja payment order not found");
      }
      return paymentOrder;
    },

    getServicesBankPaymentLogs: async (
      _,
      { page = 1, limit = 10, serviceType, startDate, endDate },
      { user },
    ) => {
      try {
        // 1. Validate authentication
        if (!user?.id) {
          throw new Error("Unauthorized: Please login to continue");
        }

        // 2. Validate pagination
        const currentPage = Math.max(1, Number(page) || 1);
        const pageLimit = Math.max(1, Math.min(100, Number(limit) || 10));
        const skip = (currentPage - 1) * pageLimit;

        // 3. Build filters
        const where = {
          userId: user.id,
        };

        // Optional service type filter
        if (serviceType) {
          const normalizedServiceType = serviceType.toUpperCase();

          if (!["SERVICE", "PUJA"].includes(normalizedServiceType)) {
            throw new Error(
              "Invalid serviceType. Allowed values are SERVICE and PUJA.",
            );
          }

          where.serviceType = normalizedServiceType;
        }

        // Optional start date filter
        if (startDate) {
          const parsedStartDate = new Date(startDate);

          if (Number.isNaN(parsedStartDate.getTime())) {
            throw new Error("Invalid startDate. Please provide a valid date.");
          }

          where.createdAt = {
            ...where.createdAt,
            gte: parsedStartDate,
          };
        }

        // Optional end date filter
        if (endDate) {
          const parsedEndDate = new Date(endDate);

          if (Number.isNaN(parsedEndDate.getTime())) {
            throw new Error("Invalid endDate. Please provide a valid date.");
          }

          // If endDate is date-only (YYYY-MM-DD), include the entire day.
          if (/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
            parsedEndDate.setUTCHours(23, 59, 59, 999);
          }

          where.createdAt = {
            ...where.createdAt,
            lte: parsedEndDate,
          };
        }

        // Validate date range
        if (
          where.createdAt?.gte &&
          where.createdAt?.lte &&
          where.createdAt.gte > where.createdAt.lte
        ) {
          throw new Error("startDate cannot be later than endDate.");
        }

        // 4. Fetch payment logs and total count
        const [paymentLogs, totalRecords] = await Promise.all([
          prisma.servicesBankPaymentLog.findMany({
            where,
            orderBy: {
              createdAt: "desc",
            },
            skip,
            take: pageLimit,
          }),

          prisma.servicesBankPaymentLog.count({
            where,
          }),
        ]);

        // 5. Resolve service names
        const data = await Promise.all(
          paymentLogs.map(async (payment) => {
            let serviceName = null;

            try {
              if (payment.serviceType === "PUJA") {
                // PujaService uses "title", not "name"
                const pujaService = await prisma.pujaService.findUnique({
                  where: {
                    id: payment.serviceId,
                  },
                  select: {
                    title: true,
                  },
                });

                serviceName = pujaService?.title ?? null;
              } else if (payment.serviceType === "SERVICE") {
                // Service model uses "name"
                const service = await prisma.service.findUnique({
                  where: {
                    id: payment.serviceId,
                  },
                  select: {
                    name: true,
                  },
                });

                serviceName = service?.name ?? null;
              }
            } catch (serviceError) {
              console.error(
                `Failed to fetch service name for serviceType=${payment.serviceType}, serviceId=${payment.serviceId}:`,
                serviceError.message,
              );
            }

            return {
              id: payment.id,
              userId: payment.userId,
              serviceType: payment.serviceType,
              serviceId: payment.serviceId,
              bookingId: payment.bookingId,
              invoiceNo: payment.invoiceNo,
              taxableAmount: payment.taxableAmount,
              totalTax: payment.totalTax,
              createdAt: payment.createdAt.toISOString(),
              amount: payment.amount,
              serviceName,
            };
          }),
        );

        // 6. Calculate pagination details
        const totalPages = Math.ceil(totalRecords / pageLimit);

        // 7. Return response
        return {
          success: true,
          message: "Service payment logs fetched successfully",
          data,
          pagination: {
            totalRecords,
            totalPages,
            currentPage,
            limit: pageLimit,
          },
        };
      } catch (error) {
        console.error("getServicesBankPaymentLogs error:", error);

        throw new Error(
          error.message || "Failed to fetch service payment logs",
        );
      }
    },
    getRechargePaymentLogs: async (
      _,
      { page = 1, limit = 10, startDate, endDate, status },
      { user },
    ) => {
      try {
        // 1. Validate authentication
        if (!user?.id) {
          throw new Error("Unauthorized: Please login to continue");
        }

        // 2. Validate pagination
        const currentPage = Math.max(1, Number(page) || 1);
        const pageLimit = Math.max(1, Math.min(100, Number(limit) || 10));
        const skip = (currentPage - 1) * pageLimit;

        // 3. Build filters
        const where = {
          userId: user.id,
        };

        // Optional payment status filter
        if (status) {
          const normalizedStatus = status.toUpperCase();

          const allowedStatuses = [
            "CREATED",
            "PENDING",
            "SUCCESS",
            "FAILED",
            "CANCELLED",
          ];

          if (!allowedStatuses.includes(normalizedStatus)) {
            throw new Error(
              `Invalid status. Allowed values are: ${allowedStatuses.join(", ")}`,
            );
          }

          where.status = normalizedStatus;
        }

        // 4. Validate and apply startDate
        if (startDate) {
          const parsedStartDate = new Date(startDate);

          if (Number.isNaN(parsedStartDate.getTime())) {
            throw new Error("Invalid startDate. Please provide a valid date.");
          }

          where.createdAt = {
            ...where.createdAt,
            gte: parsedStartDate,
          };
        }

        // 5. Validate and apply endDate
        if (endDate) {
          const parsedEndDate = new Date(endDate);

          if (Number.isNaN(parsedEndDate.getTime())) {
            throw new Error("Invalid endDate. Please provide a valid date.");
          }

          // Include the entire day when endDate is YYYY-MM-DD.
          if (/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
            parsedEndDate.setHours(23, 59, 59, 999);
          }

          where.createdAt = {
            ...where.createdAt,
            lte: parsedEndDate,
          };
        }

        // 6. Validate date range
        if (
          where.createdAt?.gte &&
          where.createdAt?.lte &&
          where.createdAt.gte > where.createdAt.lte
        ) {
          throw new Error("startDate cannot be later than endDate.");
        }

        // 7. Fetch payment logs and total count
        const [paymentLogs, totalRecords] = await Promise.all([
          prisma.payment.findMany({
            where,
            orderBy: {
              createdAt: "desc",
            },
            skip,
            take: pageLimit,
          }),

          prisma.payment.count({
            where,
          }),
        ]);

        // 8. Fetch recharge pack names
        const data = await Promise.all(
          paymentLogs.map(async (payment) => {
            let rechargePackName = null;
            let rechargePackDescription = null;

            try {
              if (payment.rechargePackId) {
                const rechargePack = await prisma.rechargePack.findUnique({
                  where: {
                    id: payment.rechargePackId,
                  },
                  select: {
                    name: true,
                    description: true,
                  },
                });

                rechargePackName = rechargePack?.name ?? null;
                rechargePackDescription = rechargePack?.description ?? null;
              }
            } catch (rechargePackError) {
              // Return the payment even if its recharge pack no longer exists.
              console.error(
                `Failed to fetch recharge pack ${payment.rechargePackId}:`,
                rechargePackError.message,
              );
            }

            return {
              id: payment.id,
              userId: payment.userId,
              rechargePackId: payment.rechargePackId,
              paymentOrderId: payment.paymentOrderId,

              rechargePackName,
              rechargePackDescription,

              amount: payment.amount,
              coins: payment.coins,

              provider: payment.provider,
              razorpayOrderId: payment.razorpayOrderId,
              razorpayPaymentId: payment.razorpayPaymentId,
              status: payment.status,

              invoiceNo: payment.invoiceNo,
              taxableAmount: payment.taxableAmount,
              gstRate: payment.gstRate,
              cgst: payment.cgst,
              sgst: payment.sgst,
              igst: payment.igst,
              totalTax: payment.totalTax,
              totalAmount: payment.totalAmount,

              pgChargeRate: payment.pgChargeRate,
              pgCharge: payment.pgCharge,
              pgIgst: payment.pgIgst,
              pgTotal: payment.pgTotal,
              receivableAmount: payment.receivableAmount,

              country: payment.country,
              state: payment.state,
              city: payment.city,
              platform: payment.platform,

              createdAt: payment.createdAt?.toISOString() ?? null,
            };
          }),
        );

        // 9. Calculate pagination
        const totalPages = Math.ceil(totalRecords / pageLimit);

        // 10. Return response
        return {
          success: true,
          message: "Recharge payment logs fetched successfully",
          data,
          pagination: {
            totalRecords,
            totalPages,
            currentPage,
            limit: pageLimit,
          },
        };
      } catch (error) {
        console.error("getRechargePaymentLogs error:", error);

        throw new Error(
          error.message || "Failed to fetch recharge payment logs",
        );
      }
    },

    getKudaliReportPaymentLogs: async (
      _,
      { page = 1, limit = 10, productCode, status, startDate, endDate },
      { user },
    ) => {
      try {
        // -----------------------------------------------------
        // 1. Validate authentication
        // -----------------------------------------------------

        if (!user?.id) {
          throw new Error("Unauthorized: Please login to continue");
        }

        // -----------------------------------------------------
        // 2. Validate pagination
        // -----------------------------------------------------

        const currentPage = Math.max(1, Number(page) || 1);

        const pageLimit = Math.max(1, Math.min(100, Number(limit) || 10));

        const skip = (currentPage - 1) * pageLimit;

        // -----------------------------------------------------
        // 3. Build filters
        // -----------------------------------------------------

        const where = {
          userId: user.id,
          booking: {
            userId: user.id,
          },
        };

        // Optional product code filter
        if (productCode?.trim()) {
          where.booking.productCode = {
            equals: productCode.trim(),
            mode: "insensitive",
          };
        }

        // Optional payment status filter
        if (status) {
          where.status = status;
        }

        // -----------------------------------------------------
        // 4. Start date filter
        // -----------------------------------------------------

        if (startDate) {
          const parsedStartDate = new Date(startDate);

          if (Number.isNaN(parsedStartDate.getTime())) {
            throw new Error("Invalid startDate. Please provide a valid date.");
          }

          where.createdAt = {
            ...where.createdAt,
            gte: parsedStartDate,
          };
        }

        // -----------------------------------------------------
        // 5. End date filter
        // -----------------------------------------------------

        if (endDate) {
          const parsedEndDate = new Date(endDate);

          if (Number.isNaN(parsedEndDate.getTime())) {
            throw new Error("Invalid endDate. Please provide a valid date.");
          }

          // Include the entire day for YYYY-MM-DD
          if (/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
            parsedEndDate.setUTCHours(23, 59, 59, 999);
          }

          where.createdAt = {
            ...where.createdAt,
            lte: parsedEndDate,
          };
        }

        // Validate date range
        if (
          where.createdAt?.gte &&
          where.createdAt?.lte &&
          where.createdAt.gte > where.createdAt.lte
        ) {
          throw new Error("startDate cannot be later than endDate.");
        }

        // -----------------------------------------------------
        // 6. Fetch payment logs and total records
        // -----------------------------------------------------

        const [paymentLogs, totalRecords] = await Promise.all([
          prisma.kundaliPaymentOrder.findMany({
            where,

            orderBy: [
              {
                createdAt: "desc",
              },
              {
                id: "desc",
              },
            ],

            skip,
            take: pageLimit,

            select: {
              id: true,
              userId: true,
              bookingId: true,

              razorpayOrderId: true,
              razorpayPaymentId: true,

              totalAmount: true,
              payableAmount: true,

              couponId: true,
              discount: true,
              cashback: true,

              currency: true,
              status: true,
              failureReason: true,

              paidAt: true,
              createdAt: true,
              updatedAt: true,

              booking: {
                select: {
                  id: true,
                  kundaliProductId: true,

                  name: true,
                  gender: true,
                  dob: true,
                  tob: true,
                  pob: true,

                  productName: true,
                  productCode: true,
                  reportYear: true,
                  language: true,

                  amount: true,

                  paymentStatus: true,
                  reportStatus: true,

                  pdfPath: true,
                  generatedAt: true,

                  downloadCount: true,
                  lastDownloadedAt: true,

                  paidAt: true,

                  kundaliProduct: {
                    select: {
                      id: true,
                      name: true,
                      code: true,
                      image: true,
                      category: true,
                    },
                  },
                },
              },
            },
          }),

          prisma.kundaliPaymentOrder.count({
            where,
          }),
        ]);

        // -----------------------------------------------------
        // 7. Format response data
        // -----------------------------------------------------

        const data = paymentLogs.map((payment) => {
          const booking = payment.booking;
          const product = booking.kundaliProduct;

          // A report can only be downloaded when payment
          // is successful and the report is ready.
          const canDownload =
            booking.paymentStatus === "SUCCESS" &&
            booking.reportStatus === "READY" &&
            Boolean(booking.pdfPath);

          return {
            id: payment.id,
            userId: payment.userId,
            bookingId: payment.bookingId,

            // Product information
            kundaliProductId: booking.kundaliProductId,

            productName: booking.productName || product?.name || null,

            productCode: booking.productCode || product?.code || null,

            productImage: product?.image ?? null,
            category: product?.category ?? null,

            // Birth information
            name: booking.name,
            gender: booking.gender,
            dob: booking.dob,
            tob: booking.tob,
            pob: booking.pob,

            // Report information
            reportYear: booking.reportYear,
            language: booking.language,

            // Payment information
            razorpayOrderId: payment.razorpayOrderId,
            razorpayPaymentId: payment.razorpayPaymentId,

            amount: Number(booking.amount),

            totalAmount: Number(payment.totalAmount),
            payableAmount: Number(payment.payableAmount),

            couponId: payment.couponId,
            discount: Number(payment.discount),
            cashback: Number(payment.cashback),

            currency: payment.currency,

            status: payment.status,
            paymentStatus: booking.paymentStatus,

            failureReason: payment.failureReason,

            // Report status
            reportStatus: booking.reportStatus,

            canDownload,

            generatedAt: booking.generatedAt?.toISOString() ?? null,

            downloadCount: booking.downloadCount,

            lastDownloadedAt: booking.lastDownloadedAt?.toISOString() ?? null,

            // Payment timestamps
            paidAt: payment.paidAt?.toISOString() ?? null,

            createdAt: payment.createdAt.toISOString(),

            updatedAt: payment.updatedAt.toISOString(),
          };
        });

        // -----------------------------------------------------
        // 8. Calculate pagination
        // -----------------------------------------------------

        const totalPages = Math.ceil(totalRecords / pageLimit);

        // -----------------------------------------------------
        // 9. Return response
        // -----------------------------------------------------

        return {
          success: true,

          message: "Kundali report payment logs fetched successfully",

          data,

          pagination: {
            totalRecords,
            totalPages,
            currentPage,
            limit: pageLimit,
          },
        };
      } catch (error) {
        console.error("getKudaliReportPaymentLogs error:", error);

        throw new Error(
          error.message || "Failed to fetch Kundali report payment logs",
        );
      }
    },

    getMyBookedPujaService: async (
      _,
      {
        page = 1,
        limit = 10,
        paymentStatus,
        bookingStatus,
        startDate,
        endDate,
      },
      { user },
    ) => {
      try {
        // Authentication
        if (!user?.id) {
          throw new Error("Unauthorized: Please login to continue");
        }

        const currentPage = Math.max(1, Number(page) || 1);
        const pageLimit = Math.max(1, Math.min(100, Number(limit) || 10));
        const skip = (currentPage - 1) * pageLimit;

        // Always restrict bookings to the authenticated user
        const where = {
          userId: user.id,
        };

        // Optional status filters
        if (paymentStatus) {
          where.paymentStatus = paymentStatus;
        }

        if (bookingStatus) {
          where.bookingStatus = bookingStatus;
        }

        // Date filters: filter using booking creation date
        if (startDate || endDate) {
          where.createdAt = {};

          if (startDate) {
            const start = new Date(startDate);

            if (Number.isNaN(start.getTime())) {
              throw new Error("Invalid startDate");
            }

            start.setHours(0, 0, 0, 0);
            where.createdAt.gte = start;
          }

          if (endDate) {
            const end = new Date(endDate);

            if (Number.isNaN(end.getTime())) {
              throw new Error("Invalid endDate");
            }

            // Include the entire end date
            end.setHours(23, 59, 59, 999);
            where.createdAt.lte = end;
          }

          if (startDate && endDate && new Date(startDate) > new Date(endDate)) {
            throw new Error("startDate cannot be after endDate");
          }
        }

        const [bookings, total] = await Promise.all([
          prisma.pujaBooking.findMany({
            where,
            skip,
            take: pageLimit,
            orderBy: {
              createdAt: "desc",
            },
            select: {
              id: true,
              userId: true,
              pujaId: true,
              mantraOptionId: true,
              mantraOptionName: true,
              quantity: true,
              unitPrice: true,
              totalAmount: true,
              paymentStatus: true,
              bookingStatus: true,
              createdAt: true,
              puja: {
                select: {
                  title: true,
                },
              },
            },
          }),

          prisma.pujaBooking.count({
            where,
          }),
        ]);

        const data = bookings.map((booking) => ({
          id: booking.id,
          userId: booking.userId,
          pujaId: booking.pujaId,
          pujaName: booking.puja?.title ?? null,
          mantraOptionId: booking.mantraOptionId,
          mantraOptionName: booking.mantraOptionName,
          quantity: booking.quantity,
          unitPrice: Number(booking.unitPrice),
          totalAmount: Number(booking.totalAmount),
          paymentStatus: booking.paymentStatus,
          bookingStatus: booking.bookingStatus,
          bookingDate: booking.createdAt
            ? booking.createdAt.toISOString()
            : null,
        }));

        return {
          success: true,
          message: "Your puja bookings fetched successfully",
          total,
          currentPage,
          totalPages: Math.ceil(total / pageLimit),
          limit: pageLimit,
          data,
        };
      } catch (error) {
        console.error("getMyBookedPujaService error:", error);
        throw new Error(error.message || "Failed to fetch your puja bookings");
      }
    },

    getServicesInvoice: async (_, { transactionId }) => {
      try {
        // 1. Find the service payment transaction
        const transaction = await prisma.servicesBankPaymentLog.findFirst({
          where: {
            id: transactionId,
          },
          include: {
            user: true,
          },
        });

        if (!transaction) {
          throw new Error("Service payment transaction not found");
        }

        // 2. Validate payment status
        if (transaction.status !== "SUCCESS") {
          throw new Error("Invoice is available only for successful payments");
        }

        // 3. Calculate invoice amounts
        const amount = Number(
          transaction.totalAmount ?? transaction.amount ?? 0,
        );
        const gstRate = Number(transaction.gstRate ?? 18);

        // Prefer the stored taxable amount and tax values
        const taxableAmount =
          transaction.taxableAmount != null
            ? Number(transaction.taxableAmount)
            : amount / (1 + gstRate / 100);

        const sgst = Number(transaction.sgst ?? 0);
        const cgst = Number(transaction.cgst ?? 0);
        const igst = Number(transaction.igst ?? 0);

        const totalTax =
          transaction.totalTax != null
            ? Number(transaction.totalTax)
            : sgst + cgst + igst || amount - taxableAmount;

        // 4. Fetch service name
        let serviceName = "-";

        if (transaction.serviceType === "PUJA") {
          const pujaService = await prisma.pujaService.findUnique({
            where: {
              id: transaction.serviceId,
            },
            select: {
              title: true,
            },
          });

          serviceName = pujaService?.title || "-";
        } else if (transaction.serviceType === "SERVICE") {
          const service = await prisma.service.findUnique({
            where: {
              id: transaction.serviceId,
            },
            select: {
              name: true,
            },
          });

          serviceName = service?.name || "-";
        }

        // 5. Return invoice details
        return {
          id: transaction.id,

          invoiceNo:
            transaction.invoiceNo || `INV-${transaction.id.slice(0, 8)}`,

          transactionId: transaction.razorpayPaymentId || transaction.id,

          razorpayOrderId: transaction.razorpayOrderId || null,

          razorpayPaymentId: transaction.razorpayPaymentId || null,

          amount: taxableAmount,

          discount: Number(transaction.discount ?? 0),

          taxableAmount,

          sgst,
          cgst,
          igst,

          // ServicesBankPaymentLog stores gstRate, not separate tax rates.
          sgstRate:
            transaction.gstRate != null && igst === 0
              ? Number(transaction.gstRate) / 2
              : 0,

          cgstRate:
            transaction.gstRate != null && igst === 0
              ? Number(transaction.gstRate) / 2
              : 0,

          igstRate: igst > 0 ? gstRate : 0,

          gstRate,

          totalTax,

          totalAmount: amount,

          amountReceived: Number(transaction.receivableAmount ?? amount),

          amountInWords: this.amountInWords ? this.amountInWords(amount) : null,

          userName: transaction.user?.name || "-",

          city: transaction.city || "-",

          state: transaction.state || "-",

          pincode: transaction.pincode || "-",

          country: transaction.country || transaction.user?.country || "India",

          placeOfSupply: transaction.state || "-",

          supplierGSTIN: "07ABBFM1961C1ZN",

          supplierAddress:
            "2ND FLOOR, 1511/2B, Kotla Mubarakpur, Bhishma Pitamah Marg, Wazir Nagar, New Delhi, South East Delhi, Delhi, 110003",

          website: "www.dhwaniastro.com",

          email: "support@dhwaniastro.com",

          recipientGSTIN: "-",

          transactionHistoryUrl: "-",

          hsnSac: "999799",

          reverseCharge: false,

          panNumber: "ABBFM1961C",

          serviceType: transaction.serviceType,

          serviceId: transaction.serviceId,

          serviceName,

          createdAt: transaction.createdAt,
        };
      } catch (error) {
        console.error("getServicesInvoice error:", error);

        throw new Error(error.message || "Failed to fetch service invoice");
      }
    },

    getRechargeInvoice: async (_, { transactionId }) => {
      try {
        // 1. Find the recharge payment transaction
        const transaction = await prisma.payment.findFirst({
          where: {
            id: transactionId,
          },
          include: {
            user: true,
          },
        });

        if (!transaction) {
          throw new Error("Recharge payment transaction not found");
        }

        // 2. Validate payment status
        if (transaction.status !== "SUCCESS") {
          throw new Error("Invoice is available only for successful payments");
        }

        // 3. Fetch recharge pack details
        let rechargePackName = "-";
        let rechargePackDescription = "-";

        if (transaction.rechargePackId) {
          const rechargePack = await prisma.rechargePack.findUnique({
            where: {
              id: transaction.rechargePackId,
            },
            select: {
              name: true,
              description: true,
            },
          });

          rechargePackName = rechargePack?.name || "-";
          rechargePackDescription = rechargePack?.description || "-";
        }

        // 4. Calculate invoice amounts
        const totalAmount = Number(
          transaction.totalAmount ?? transaction.amount ?? 0,
        );

        const gstRate = Number(transaction.gstRate ?? 18);

        // Prefer the stored taxable amount
        const taxableAmount =
          transaction.taxableAmount != null
            ? Number(transaction.taxableAmount)
            : totalAmount / (1 + gstRate / 100);

        const sgst = Number(transaction.sgst ?? 0);
        const cgst = Number(transaction.cgst ?? 0);
        const igst = Number(transaction.igst ?? 0);

        const totalTax =
          transaction.totalTax != null
            ? Number(transaction.totalTax)
            : sgst + cgst + igst || totalAmount - taxableAmount;

        // 5. Calculate GST rates
        const sgstRate = igst === 0 ? gstRate / 2 : 0;

        const cgstRate = igst === 0 ? gstRate / 2 : 0;

        const igstRate = igst > 0 ? gstRate : 0;

        // 6. Payment gateway charges
        const pgChargeRate = Number(transaction.pgChargeRate ?? 0);

        const pgCharge = Number(transaction.pgCharge ?? 0);

        const pgIgst = Number(transaction.pgIgst ?? 0);

        const pgTotal = Number(transaction.pgTotal ?? pgCharge + pgIgst);

        const receivableAmount = Number(
          transaction.receivableAmount ?? totalAmount,
        );

        // 7. Return recharge invoice details
        return {
          id: transaction.id,

          invoiceNo:
            transaction.invoiceNo || `INV-${transaction.id.slice(0, 8)}`,

          transactionId: transaction.razorpayPaymentId || transaction.id,

          paymentOrderId: transaction.paymentOrderId || null,

          razorpayOrderId: transaction.razorpayOrderId || null,

          razorpayPaymentId: transaction.razorpayPaymentId || null,

          // Recharge details
          rechargePackId: transaction.rechargePackId || null,

          rechargePackName,

          rechargePackDescription,

          coins: Number(transaction.coins ?? 0),

          // Invoice amounts
          amount: taxableAmount,

          taxableAmount,

          discount: 0,

          gstRate,

          sgstRate,
          cgstRate,
          igstRate,

          sgst,
          cgst,
          igst,

          totalTax,

          totalAmount,

          // Payment gateway charges
          pgChargeRate,
          pgCharge,
          pgIgst,
          pgTotal,

          // Amount after payment gateway charges
          amountReceived: receivableAmount,

          amountInWords: this.amountInWords
            ? this.amountInWords(totalAmount)
            : null,

          // Customer details
          userName: transaction.user?.name || "-",

          city: transaction.city || "-",

          state: transaction.state || "-",

          country: transaction.country || transaction.user?.country || "India",

          placeOfSupply: transaction.state || "-",

          pincode: transaction.pincode || "-",

          recipientGSTIN: "-",

          // Supplier details
          supplierGSTIN: "07ABBFM1961C1ZN",

          supplierAddress:
            "2ND FLOOR, 1511/2B, Kotla Mubarakpur, Bhishma Pitamah Marg, Wazir Nagar, New Delhi, South East Delhi, Delhi, 110003",

          website: "www.dhwaniastro.com",

          email: "support@dhwaniastro.com",

          hsnSac: "999799",

          reverseCharge: false,

          panNumber: "ABBFM1961C",

          transactionHistoryUrl: "-",

          // Payment details
          provider: transaction.provider || "-",

          status: transaction.status,

          platform: transaction.platform || "-",

          createdAt: transaction.createdAt,
        };
      } catch (error) {
        console.error("getRechargeInvoice error:", error);

        throw new Error(error.message || "Failed to fetch recharge invoice");
      }
    },

    getKundaliReportInvoice: async (_, { transactionId }, { user }) => {
      try {
        // -----------------------------------------------------
        // 1. Validate authentication
        // -----------------------------------------------------

        if (!user?.id) {
          throw new Error("Unauthorized: Please login to continue");
        }

        if (!transactionId) {
          throw new Error("Transaction ID is required");
        }

        // -----------------------------------------------------
        // 2. Find Kundali payment transaction
        // -----------------------------------------------------

        console.log("[getKundaliReportInvoice]", {
          transactionId,
          userId: user.id,
        });

        const transaction = await prisma.kundaliPaymentOrder.findFirst({
          where: {
            id: transactionId,
            userId: user.id,

            booking: {
              userId: user.id,
            },
          },

          include: {
            user: true,

            booking: {
              include: {
                kundaliProduct: true,
              },
            },
          },
        });

        if (!transaction) {
          throw new Error("Kundali report payment transaction not found");
        }

        // -----------------------------------------------------
        // 3. Validate payment status
        // -----------------------------------------------------

        if (transaction.status !== "PAID") {
          throw new Error("Invoice is available only for successful payments");
        }

        const booking = transaction.booking;

        if (!booking) {
          throw new Error("Kundali booking not found");
        }

        if (booking.paymentStatus !== "SUCCESS") {
          throw new Error("Kundali booking payment is not completed");
        }

        const product = booking.kundaliProduct;

        // -----------------------------------------------------
        // 4. Calculate invoice amounts
        // -----------------------------------------------------

        const roundAmount = (value) => {
          return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
        };

        // Original product amount before discount
        const originalAmount = roundAmount(
          transaction.totalAmount ?? booking.amount ?? 0,
        );

        const discount = roundAmount(transaction.discount ?? 0);

        const cashback = roundAmount(transaction.cashback ?? 0);

        // Actual payable amount after discount
        const totalAmount = roundAmount(
          transaction.payableAmount ?? originalAmount - discount,
        );

        if (!Number.isFinite(totalAmount) || totalAmount < 0) {
          throw new Error("Invalid transaction amount");
        }

        // -----------------------------------------------------
        // 5. Calculate GST
        // -----------------------------------------------------

        // Assumption: GST-inclusive pricing at 18%.
        const gstRate = 18;

        const taxableAmount = roundAmount(totalAmount / (1 + gstRate / 100));

        const totalTax = roundAmount(totalAmount - taxableAmount);

        // -----------------------------------------------------
        // 6. Resolve billing address
        // -----------------------------------------------------

        const userName = transaction.user?.name || "-";

        const mobile = transaction.user?.mobile || "-";

        // Fetch billing location directly from payment order
        const country = transaction.country?.trim() || "-";

        const state = transaction.state?.trim() || "-";

        const city = transaction.city?.trim() || "-";

        const platform = transaction.platform?.trim().toUpperCase() || "-";

        // Pincode is not available in KundaliPaymentOrder
        const pincode = transaction.user?.pincode || "-";

        // Supplier is registered in Delhi
        const supplierState = "Delhi";

        const normalizedState = state.trim().toLowerCase();

        const normalizedCountry = country.trim().toLowerCase();

        const isIndianCustomer = ["india", "in", "ind"].includes(
          normalizedCountry,
        );

        const isDelhiCustomer = [
          "delhi",
          "new delhi",
          "nct of delhi",
          "delhi nct",
          "national capital territory of delhi",
          "07",
        ].includes(normalizedState);

        const hasBillingState = Boolean(
          normalizedState &&
          ![
            "-",
            "unknown",
            "null",
            "undefined",
            "n/a",
            "delhi ncr",
            "ncr",
          ].includes(normalizedState),
        );

        // -----------------------------------------------------
        // 7. Calculate CGST, SGST and IGST
        // -----------------------------------------------------

        let sgst = null;
        let cgst = null;
        let igst = null;

        let sgstRate = null;
        let cgstRate = null;
        let igstRate = null;

        let taxDetailsVerified = false;

        if (isIndianCustomer && hasBillingState) {
          if (isDelhiCustomer) {
            // -----------------------------------------------
            // Intra-state transaction
            // Delhi supplier + Delhi customer
            // -----------------------------------------------

            sgstRate = gstRate / 2;
            cgstRate = gstRate / 2;
            igstRate = 0;

            sgst = roundAmount(totalTax / 2);

            // Prevent rounding differences
            cgst = roundAmount(totalTax - sgst);

            igst = 0;

            taxDetailsVerified = true;
          } else {
            // -----------------------------------------------
            // Inter-state transaction
            // Delhi supplier + Other Indian state
            // -----------------------------------------------

            sgstRate = 0;
            cgstRate = 0;
            igstRate = gstRate;

            sgst = 0;
            cgst = 0;
            igst = totalTax;

            taxDetailsVerified = true;
          }
        }

        // -----------------------------------------------------
        // 8. Resolve product information
        // -----------------------------------------------------

        const productName =
          booking.productName || product?.name || "Kundali Report";

        const productCode = booking.productCode || product?.code || "-";

        // -----------------------------------------------------
        // 9. Generate invoice reference
        // -----------------------------------------------------

        const invoiceNo = `KND-INV-${transaction.id
          .replace(/-/g, "")
          .toUpperCase()}`;

        // -----------------------------------------------------
        // 10. Convert amount into words
        // -----------------------------------------------------

        // const amountInWords =
        //   (transaction.currency || "INR") === "INR"
        //     ? convertKundaliAmountInWords(totalAmount)
        //     : null;

        // -----------------------------------------------------
        // 11. Return invoice details
        // -----------------------------------------------------

        return {
          id: transaction.id,

          invoiceNo,

          transactionId: transaction.razorpayPaymentId || transaction.id,

          paymentOrderId: transaction.id,

          bookingId: booking.id,

          userId: transaction.userId,

          razorpayOrderId: transaction.razorpayOrderId || null,

          razorpayPaymentId: transaction.razorpayPaymentId || null,

          // ---------------------------------------------------
          // Product information
          // ---------------------------------------------------

          kundaliProductId: booking.kundaliProductId,

          productName,

          productCode,

          productImage: product?.image || null,

          category: product?.category || null,

          reportYear: booking.reportYear ?? null,

          language: booking.language,

          reportStatus: booking.reportStatus,

          // Existing service invoice compatibility

          serviceType: "KUNDALI",

          serviceId: booking.kundaliProductId,

          serviceName: productName,

          // ---------------------------------------------------
          // Payment information
          // ---------------------------------------------------

          originalAmount,

          amount: taxableAmount,

          discount,

          cashback,

          taxableAmount,

          sgst,

          cgst,

          igst,

          sgstRate,

          cgstRate,

          igstRate,

          gstRate,

          totalTax,

          totalAmount,

          amountReceived: totalAmount,

          amountInWords: this.amountInWords ? this.amountInWords(amount) : null,

          currency: transaction.currency || "INR",

          paymentStatus: transaction.status,

          // ---------------------------------------------------
          // Customer information
          // ---------------------------------------------------

          userName,

          mobile,

          country,

          state,

          city,

          pincode,

          platform,

          placeOfSupply: state,

          // ---------------------------------------------------
          // Supplier information
          // ---------------------------------------------------

          supplierGSTIN: "07ABBFM1961C1ZN",

          supplierAddress:
            "2ND FLOOR, 1511/2B, Kotla Mubarakpur, Bhishma Pitamah Marg, Wazir Nagar, New Delhi, South East Delhi, Delhi, 110003",

          supplierState,

          website: "www.dhwaniastro.com",

          email: "support@dhwaniastro.com",

          recipientGSTIN: "-",

          transactionHistoryUrl: "-",

          hsnSac: "999799",

          reverseCharge: false,

          panNumber: "ABBFM1961C",

          taxDetailsVerified,

          // ---------------------------------------------------
          // Timestamps
          // ---------------------------------------------------

          paidAt: transaction.paidAt?.toISOString() ?? null,

          createdAt: transaction.createdAt.toISOString(),

          updatedAt: transaction.updatedAt.toISOString(),
        };
      } catch (error) {
        console.error("getKundaliReportInvoice error:", error);

        throw new Error(
          error.message || "Failed to fetch Kundali report invoice",
        );
      }
    },
    getLiveStatus: async (_, { chatRoomId }, { user }) => {
      try {
        // Authentication
        if (!user?.id) {
          throw new Error("Unauthorized: Please login to continue");
        }

        // Validate chatRoomId
        if (!chatRoomId) {
          throw new Error("Chat room ID is required");
        }

        // Fetch live session using chatRoomId
        const liveData = await prisma.liveStream.findFirst({
          where: {
            chatRoomId: String(chatRoomId),
          },
          select: {
            id: true,
            astrologerId: true,
            title: true,
            channelName: true,
            chatRoomId: true,
            status: true,
            scheduledAt: true,
            scheduledEndAt: true,
            startedAt: true,
            endedAt: true,
            totalViews: true,
            createdAt: true,
          },
        });

        if (!liveData) {
          return {
            success: false,
            message: "Live session not found",
            data: null,
          };
        }

        return {
          success: true,
          message: "Live status fetched successfully",
          data: {
            id: liveData.id,
            astrologerId: liveData.astrologerId,
            title: liveData.title,
            channelName: liveData.channelName,
            chatRoomId: liveData.chatRoomId,
            status: liveData.status,
            scheduledAt: liveData.scheduledAt?.toISOString() ?? null,
            scheduledEndAt: liveData.scheduledEndAt?.toISOString() ?? null,
            startedAt: liveData.startedAt?.toISOString() ?? null,
            endedAt: liveData.endedAt?.toISOString() ?? null,
            totalViews: liveData.totalViews,
            createdAt: liveData.createdAt?.toISOString() ?? null,
          },
        };
      } catch (error) {
        console.error("getLiveStatus error:", error);
        throw new Error(error.message || "Failed to fetch live status");
      }
    },

    // ======================================================
    // VIEWER CHECKS THEIR INTERACTION STATUS
    // ======================================================

    getMyLiveInteraction: async (_, { liveStreamId }, { user }) => {
      try {
        if (!user?.id) {
          throw new Error("Unauthorized");
        }

        if (!liveStreamId) {
          throw new Error("Live stream ID is required");
        }

        const request = await prisma.liveInteractionRequest.findFirst({
          where: {
            liveStreamId,
            userId: user.id,
            status: {
              in: ["PENDING", "ACCEPTED", "ENDED", "REJECTED"],
            },
          },
          orderBy: {
            createdAt: "desc",
          },
        });

        if (!request) {
          return null;
        }

        const stream = await prisma.liveStream.findFirst({
          where: {
            id: liveStreamId,
            status: "LIVE",
            isDeleted: false,
          },
          select: {
            channelName: true,
          },
        });

        if (!stream) {
          throw new Error("Live stream has ended");
        }

        const response = {
          request,
          appId: process.env.AGORA_APP_ID?.trim(),
          channelName: stream.channelName,
          uid: request.agoraUid,
          rtcToken: null,
        };

        if (request.status === "ACCEPTED") {
          const viewerSession = await prisma.liveViewerSession.findUnique({
            where: {
              liveStreamId_userId: {
                liveStreamId,
                userId: user.id,
              },
            },
          });

          if (
            !viewerSession ||
            viewerSession.expiresAt <= new Date() ||
            viewerSession.agoraUid !== request.agoraUid
          ) {
            throw new Error(
              "Viewer session expired. Please rejoin the live stream.",
            );
          }

          // Same channel + same UID, but publisher privileges.
          response.rtcToken = generateRtcToken({
            channelName: stream.channelName,
            uid: request.agoraUid,
            role: "publisher",
          });
        }

        return response;
      } catch (error) {
        console.error("getMyLiveInteraction failed:", error.message);

        throw new Error(error.message || "Unable to fetch interaction status");
      }
    },
    getLiveInteractionPricing: async (_, { astrologerId }, { user }) => {
      if (!user?.id) {
        throw new Error("Unauthorized");
      }

      if (!astrologerId) {
        throw new Error("Astrologer ID is required");
      }

      const [audioPricing, videoPricing, wallet] = await Promise.all([
        prisma.astrologerPricing.findFirst({
          where: {
            astrologerId,
            type: "AUDIO",
            isActive: true,
          },
        }),

        prisma.astrologerPricing.findFirst({
          where: {
            astrologerId,
            type: "VIDEO",
            isActive: true,
          },
        }),

        prisma.userWallet.findUnique({
          where: {
            userId: user.id,
          },
        }),
      ]);

      if (!audioPricing || !videoPricing) {
        throw new Error("Audio/video pricing is not configured.");
      }

      const audioPrice = Number(audioPricing.offerPrice ?? audioPricing.price);

      const videoPrice = Number(videoPricing.offerPrice ?? videoPricing.price);

      const walletBalance = Math.max(
        0,
        Number(wallet?.balanceCoins ?? 0) - Number(wallet?.lockedCoins ?? 0),
      );

      return {
        audioPrice,
        videoPrice,
        walletBalance,
        audioAvailable: walletBalance >= audioPrice,
        videoAvailable: walletBalance >= videoPrice,
      };
    },
    getMyLiveInteractionHistory: async (_, { searchInput = {} }, { user }) => {
      try {
        // =====================================================
        // 1. Authentication
        // =====================================================

        if (!user?.id) {
          throw new Error("Unauthorized");
        }

        // =====================================================
        // 2. Search input
        // =====================================================

        const {
          query,
          sessionId,
          astrologerName,
          status,
          interactionType,
          filterType,
          startDate,
          endDate,
          page = 1,
          limit = 10,
        } = searchInput;

        // =====================================================
        // 3. Pagination
        // =====================================================

        const safePage = Math.max(Number(page) || 1, 1);

        const safeLimit = Math.min(Math.max(Number(limit) || 10, 1), 100);

        const skip = (safePage - 1) * safeLimit;

        // =====================================================
        // 4. Base WHERE
        // =====================================================

        // Always fetch history belonging to the logged-in user.
        const where = {
          userId: user.id,
        };

        if (sessionId?.trim()) {
          where.id = sessionId.trim();
        }

        if (status) {
          where.status = status;
        }

        if (interactionType) {
          where.interactionType = interactionType;
        }

        // =====================================================
        // 5. Search filters
        // =====================================================

        const searchFilters = [];

        if (query?.trim()) {
          const searchValue = query.trim();

          searchFilters.push(
            {
              id: {
                contains: searchValue,
                mode: "insensitive",
              },
            },
            {
              astrologer: {
                name: {
                  contains: searchValue,
                  mode: "insensitive",
                },
              },
            },
            {
              astrologer: {
                displayName: {
                  contains: searchValue,
                  mode: "insensitive",
                },
              },
            },
          );
        }

        if (astrologerName?.trim()) {
          searchFilters.push({
            astrologer: {
              OR: [
                {
                  name: {
                    contains: astrologerName.trim(),
                    mode: "insensitive",
                  },
                },
                {
                  displayName: {
                    contains: astrologerName.trim(),
                    mode: "insensitive",
                  },
                },
              ],
            },
          });
        }

        if (searchFilters.length > 0) {
          where.AND = [
            {
              OR: searchFilters,
            },
          ];
        }

        // =====================================================
        // 6. Date filters (IST)
        // =====================================================

        let start;
        let end;

        const now = new Date();

        switch (filterType) {
          case "TODAY": {
            const istDate = new Date(
              now.toLocaleString("en-US", {
                timeZone: "Asia/Kolkata",
              }),
            );

            const year = istDate.getFullYear();
            const month = istDate.getMonth();
            const day = istDate.getDate();

            start = new Date(
              `${year}-${String(month + 1).padStart(2, "0")}-${String(
                day,
              ).padStart(2, "0")}T00:00:00+05:30`,
            );

            end = new Date(start);
            end.setUTCDate(end.getUTCDate() + 1);

            break;
          }

          case "WEEK": {
            start = new Date(now);
            start.setDate(start.getDate() - 7);
            end = now;
            break;
          }

          case "MONTH": {
            start = new Date(now);
            start.setMonth(start.getMonth() - 1);
            end = now;
            break;
          }

          case "YEAR": {
            start = new Date(now);
            start.setFullYear(start.getFullYear() - 1);
            end = now;
            break;
          }

          case "CUSTOM": {
            if (startDate) {
              start = new Date(`${startDate}T00:00:00+05:30`);
            }

            if (endDate) {
              end = new Date(`${endDate}T00:00:00+05:30`);
              end.setUTCDate(end.getUTCDate() + 1);
            }

            break;
          }

          default:
            break;
        }

        if (start || end) {
          where.createdAt = {};

          if (start) {
            where.createdAt.gte = start;
          }

          if (end) {
            where.createdAt.lt = end;
          }
        }

        // =====================================================
        // 7. Fetch history
        // =====================================================

        const [requests, totalCount, aggregate, audioCount, videoCount] =
          await Promise.all([
            prisma.liveInteractionRequest.findMany({
              where,

              include: {
                astrologer: {
                  select: {
                    id: true,
                    name: true,
                    displayName: true,
                  },
                },
              },

              orderBy: {
                createdAt: "desc",
              },

              skip,
              take: safeLimit,
            }),

            prisma.liveInteractionRequest.count({
              where,
            }),

            prisma.liveInteractionRequest.aggregate({
              where,

              _sum: {
                chargedCoins: true,
              },
            }),

            prisma.liveInteractionRequest.count({
              where: {
                AND: [
                  where,
                  {
                    interactionType: "AUDIO",
                  },
                ],
              },
            }),

            prisma.liveInteractionRequest.count({
              where: {
                AND: [
                  where,
                  {
                    interactionType: "VIDEO",
                  },
                ],
              },
            }),
          ]);

        // =====================================================
        // 8. Format response
        // =====================================================

        const formattedData = requests.map((item) => ({
          sessionId: item.id,

          liveStreamId: item.liveStreamId,

          astrologerId: item.astrologerId,

          astrologerName:
            item.astrologer?.displayName || item.astrologer?.name || "",

          interactionType: item.interactionType,

          status: item.status,

          ratePerMin: Number(item.ratePerMin || 0),

          chargedCoins: Number(item.chargedCoins || 0),

          durationSeconds: item.durationSeconds || 0,

          billableMinutes: item.billableMinutes || 0,

          requestedAt: item.requestedAt?.toISOString() || null,

          acceptedAt: item.acceptedAt?.toISOString() || null,

          startedAt: item.startedAt?.toISOString() || null,

          endedAt: item.endedAt?.toISOString() || null,

          createdAt: item.createdAt.toISOString(),
        }));

        // =====================================================
        // 9. Return response
        // =====================================================

        return {
          data: formattedData,

          totalCount,

          currentPage: safePage,

          totalPages: Math.ceil(totalCount / safeLimit),

          totalCoinsDeducted: Number(aggregate?._sum?.chargedCoins || 0),

          totalAudioCalls: audioCount,

          totalVideoCalls: videoCount,
        };
      } catch (error) {
        console.error("getMyLiveInteractionHistory error:", error);

        throw new Error(
          error.message || "Failed to fetch live interaction history",
        );
      }
    },
    //----START KUNDALI REPORT RSOLVER-----//
    // =====================================================
    // GET ALL ACTIVE KUNDALI PRODUCTS
    // =====================================================

    getKundaliProducts: async () => {
      try {
        const products = await prisma.kundaliProduct.findMany({
          where: {
            isActive: true,
          },

          orderBy: {
            price: "asc",
          },
        });

        return {
          data: products.map(formatKundaliProduct),

          totalCount: products.length,
        };
      } catch (error) {
        console.error("getKundaliProducts error:", error);

        throw new Error(error.message || "Failed to fetch Kundali products");
      }
    },

    getKundaliProduct: async (_, { id }) => {
      try {
        if (!id) {
          throw new Error("Kundali product ID is required");
        }

        const product = await prisma.kundaliProduct.findFirst({
          where: {
            id,

            isActive: true,
          },
        });

        if (!product) {
          throw new Error("Kundali product not found");
        }

        return formatKundaliProduct(product);
      } catch (error) {
        console.error("getKundaliProduct error:", error);

        throw new Error(error.message || "Failed to fetch Kundali product");
      }
    },

    // =====================================================
    // GET KUNDALI BOOKING
    // =====================================================

    getKundaliBooking: async (_, { bookingId }, { user }) => {
      try {
        // 1. Authentication

        if (!user?.id) {
          throw new Error("Unauthorized");
        }

        if (!bookingId) {
          throw new Error("Booking ID is required");
        }

        // 2. Fetch booking belonging to logged-in user

        const booking = await prisma.kundaliBooking.findFirst({
          where: {
            id: bookingId,

            userId: user.id,
          },

          include: {
            paymentOrders: {
              orderBy: {
                createdAt: "desc",
              },
            },
          },
        });

        if (!booking) {
          throw new Error("Kundali booking not found");
        }

        // 3. Return response

        return formatKundaliBooking(booking);
      } catch (error) {
        console.error("getKundaliBooking error:", error);

        throw new Error(error.message || "Failed to fetch Kundali booking");
      }
    },

    // =====================================================
    // GET KUNDALI PAYMENT ORDER
    // =====================================================

    getKundaliPaymentOrder: async (_, { bookingId }, context) => {
      try {
        // =====================================================
        // 1. AUTHENTICATION
        // =====================================================

        if (!context.user?.id) {
          throw new Error("Unauthorized");
        }

        const userId = context.user.id;

        if (!bookingId) {
          throw new Error("Booking ID is required");
        }

        // =====================================================
        // 2. VERIFY BOOKING OWNER
        // =====================================================

        const booking = await prisma.kundaliBooking.findFirst({
          where: {
            id: bookingId,
            userId,
          },
        });

        if (!booking) {
          throw new Error("Kundali booking not found");
        }

        // =====================================================
        // 3. FETCH PAYMENT ORDER
        // =====================================================

        let paymentOrder = await prisma.kundaliPaymentOrder.findFirst({
          where: {
            bookingId,
            userId,
            status: "PAID",
          },
          orderBy: {
            createdAt: "desc",
          },
        });

        if (!paymentOrder) {
          paymentOrder = await prisma.kundaliPaymentOrder.findFirst({
            where: {
              bookingId,
              userId,
            },
            orderBy: {
              createdAt: "desc",
            },
          });
        }

        if (!paymentOrder) {
          throw new Error("Kundali payment order not found");
        }

        // =====================================================
        // 4. RETURN RESPONSE
        // =====================================================

        return formatKundaliPaymentOrder(paymentOrder);
      } catch (error) {
        console.error("getKundaliPaymentOrder error:", error);

        throw new Error(
          error.message || "Failed to fetch Kundali payment order",
        );
      }
    },
    // =====================================================
    // GET MY KUNDALI BOOKINGS
    // =====================================================

    getMyKundaliBookings: async (_, { filter }, { user }) => {
      try {
        // 1. Authentication

        if (!user?.id) {
          throw new Error("Unauthorized: Please login to continue");
        }

        // 2. Extract filters

        const {
          page = 1,
          limit = 10,
          paymentStatus,
          reportStatus,
          search,
          startDate,
          endDate,
        } = filter || {};

        // 3. Pagination

        const currentPage = Math.max(1, Number(page) || 1);

        const pageLimit = Math.min(100, Math.max(1, Number(limit) || 10));

        const skip = (currentPage - 1) * pageLimit;

        // 4. Build where condition

        const where = {
          userId: user.id,

          ...(paymentStatus && {
            paymentStatus,
          }),

          ...(reportStatus && {
            reportStatus,
          }),
        };

        // 5. Search filter

        if (search?.trim()) {
          const searchValue = search.trim();

          where.OR = [
            {
              name: {
                contains: searchValue,

                mode: "insensitive",
              },
            },

            {
              productName: {
                contains: searchValue,

                mode: "insensitive",
              },
            },

            {
              id: {
                contains: searchValue,

                mode: "insensitive",
              },
            },
          ];
        }

        // 6. Date filters

        if (startDate || endDate) {
          where.createdAt = {};

          if (startDate) {
            const start = new Date(startDate);

            if (Number.isNaN(start.getTime())) {
              throw new Error("Invalid startDate");
            }

            where.createdAt.gte = start;
          }

          if (endDate) {
            const end = new Date(endDate);

            if (Number.isNaN(end.getTime())) {
              throw new Error("Invalid endDate");
            }

            if (/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
              end.setUTCHours(23, 59, 59, 999);
            }

            where.createdAt.lte = end;
          }

          if (
            where.createdAt.gte &&
            where.createdAt.lte &&
            where.createdAt.gte > where.createdAt.lte
          ) {
            throw new Error("startDate cannot be after endDate");
          }
        }

        // 7. Fetch bookings and total count

        const [bookings, totalCount] = await Promise.all([
          prisma.kundaliBooking.findMany({
            where,

            include: {
              paymentOrders: {
                orderBy: {
                  createdAt: "desc",
                },
              },
            },

            orderBy: {
              createdAt: "desc",
            },

            skip,

            take: pageLimit,
          }),

          prisma.kundaliBooking.count({
            where,
          }),
        ]);

        // 8. Return response

        return {
          success: true,

          message: "Kundali bookings fetched successfully",

          data: bookings.map(formatKundaliBooking),

          totalCount,

          currentPage,

          totalPages: Math.ceil(totalCount / pageLimit),
        };
      } catch (error) {
        console.error("getMyKundaliBookings error:", error);

        throw new Error(error.message || "Failed to fetch Kundali bookings");
      }
    },
    getUserActiveChatCall: async (_, __, context) => {
      try {
        // =====================================================
        // 1. AUTHENTICATION
        // =====================================================

        if (!context.user?.id) {
          throw new Error("Unauthorized");
        }

        // =====================================================
        // 2. GET USER ID FROM TOKEN CONTEXT
        // =====================================================

        const userId = context.user.id;

        console.log("[getUserActiveChatCall] User ID:", userId);

        // =====================================================
        // 3. FETCH ACTIVE CHAT OR CALL
        // =====================================================

        return await getUserActiveChatCallService(userId);
      } catch (error) {
        console.error("getUserActiveChatCall error:", error);

        throw new Error(error.message || "Failed to fetch active chat or call");
      }
    },
    getSubscriptionPlans: async (_, { filter }) => {
  try {
    // 1. Extract filters

    const {
      page = 1,
      limit = 10,
      search,
      isPopular,
      quotaPeriod,
      serviceType,
    } = filter || {};

    // 2. Pagination

    const currentPage = Math.max(1, Number(page) || 1);

    const pageLimit = Math.min(
      100,
      Math.max(1, Number(limit) || 10),
    );

    const skip = (currentPage - 1) * pageLimit;

    // 3. Build where condition

    const where = {
      isActive: true,

      ...(typeof isPopular === "boolean" && {
        isPopular,
      }),

      ...(quotaPeriod && {
        quotaPeriod,
      }),
    };

    // 4. Search filter

    if (search?.trim()) {
      const searchValue = search.trim();

      where.OR = [
        {
          name: {
            contains: searchValue,
            mode: "insensitive",
          },
        },

        {
          code: {
            contains: searchValue,
            mode: "insensitive",
          },
        },

        {
          description: {
            contains: searchValue,
            mode: "insensitive",
          },
        },
      ];
    }

    // 5. Service type filter

    if (serviceType?.trim()) {
      const service = serviceType.trim().toUpperCase();

      const validServices = ["CHAT", "CALL"];

      if (!validServices.includes(service)) {
        throw new Error("Invalid subscription service type");
      }

      where.allowedServices = {
        has: service,
      };
    }

    // 6. Fetch subscription plans and total count

    const [subscriptionPlans, totalCount] = await Promise.all([
      prisma.subscriptionPlan.findMany({
        where,

        include: {
          details: {
            where: {
              isActive: true,
            },

            orderBy: [
              {
                sortOrder: "asc",
              },
              {
                id: "asc",
              },
            ],
          },
        },

        orderBy: [
          {
            sortOrder: "asc",
          },
          {
            createdAt: "desc",
          },
          {
            id: "asc",
          },
        ],

        skip,

        take: pageLimit,
      }),

      prisma.subscriptionPlan.count({
        where,
      }),
    ]);

    // 7. Return response

    return {
      success: true,

      message: "Subscription plans fetched successfully",

      data: subscriptionPlans.map((plan) => ({
        id: plan.id,

        name: plan.name,

        code: plan.code,

        description: plan.description,

        price: plan.price,

        currency: plan.currency,

        validityDays: plan.validityDays,

        unlimitedSessions: plan.unlimitedSessions,

        sessionsPerPeriod: plan.sessionsPerPeriod,

        quotaPeriod: plan.quotaPeriod,

        maxMinutesPerSession: plan.maxMinutesPerSession,

        allowedServices: plan.allowedServices,

        badge: plan.badge,

        sortOrder: plan.sortOrder,

        isPopular: plan.isPopular,

        isActive: plan.isActive,

        details: plan.details.map((detail) => ({
          id: detail.id,

          planId: detail.planId,

          title: detail.title,

          description: detail.description,

          sortOrder: detail.sortOrder,

          isActive: detail.isActive,

          createdAt: detail.createdAt?.toISOString(),

          updatedAt: detail.updatedAt?.toISOString(),
        })),

        createdAt: plan.createdAt?.toISOString(),

        updatedAt: plan.updatedAt?.toISOString(),
      })),

      totalCount,

      currentPage,

      totalPages: Math.ceil(totalCount / pageLimit),
    };
  } catch (error) {
    console.error("getSubscriptionPlans error:", error);

    throw new Error(
      error.message || "Failed to fetch subscription plans",
    );
  }
},
getSubscriptionPlanAstrologers: async (_, __, { prisma }) => {
  return await prisma.subscriptionPlanAstrologer.findMany({
    where: {
      plan: {
        code: "DHWANI_UNLIMITED",
      },
      astrologer: {
        isDeleted: false,
      },
    },

    include: {
      plan: {
        select: {
          id: true,
          name: true,
          code: true,
          price: true,
          currency: true,
          validityDays: true,
        },
      },

      astrologer: {
        select: {
          id: true,
          name: true,
          displayName: true,
          profilePic: true,
          experience: true,
          rating: true,
          languages: true,
          skills: true,
          problems: true,
          status: true,
          isOnline: true,
          isChatActive: true,
          isCallActive: true,
          isEligibleChat: true,
          isEligibleCall: true,
        },
      },
    },

    orderBy: {
      createdAt: "desc",
    },
  });
},
  },
  //----------------start code for mutation ----------------------------
  Mutation: {
    requestOtp: async (_, { countryCode, mobile }) => {
      try {
        if (!countryCode || !mobile) {
          throw new Error("Country code and mobile required");
        }

        const result = await sendOTPService(countryCode, mobile);

        await logEvent({
          action: "REQUEST_OTP",
          details: { countryCode, mobile },
        });

        return result;
      } catch (error) {
        throw new Error(error.message || "Failed to request OTP");
      }
    },

    authWithOtp: async (
      _,
      {
        countryCode,
        mobile,
        otp,
        source,
        playerId,
        andriodVersion,
        deviceName,
      },
      { res },
    ) => {
      try {
        if (!countryCode || !mobile)
          throw new Error("Country code and mobile required");
        if (!otp) throw new Error("OTP required");

        const { accessToken, refreshToken, user, isNewUser, hasName } =
          await verifyOTPService(
            countryCode,
            mobile,
            otp,
            source,
            playerId,
            andriodVersion,
            deviceName,
          );

        if (res?.setHeader) {
          res.cookie("accessToken", accessToken, {
            httpOnly: true,
            secure: true,
            sameSite: "none",
            domain: `.${process.env.DOMAIN_NAME}`,
            maxAge: 1 * 24 * 60 * 60 * 1000,
            path: "/",
          });

          res.cookie("refreshToken", refreshToken, {
            httpOnly: true,
            secure: true,
            sameSite: "none",
            domain: `.${process.env.DOMAIN_NAME}`,
            maxAge: 7 * 24 * 60 * 60 * 1000,
            path: "/",
          });
        }

        await logEvent({
          userId: user.id,
          action: "LOGIN_OTP",
          details: {
            countryCode,
            mobile,
            source,
          },
        });

        return {
          user,
          accessToken,
          refreshToken,
          isNewUser,
          hasName,
        };
      } catch (error) {
        await logEvent({
          action: "FAILED_LOGIN_OTP",
          details: {
            countryCode,
            mobile,
            source,
            error: error.message,
          },
        });

        throw new Error(error.message || "Failed to authenticate with OTP");
      }
    },

    refreshToken: async (_, { token }, { res }) => {
      try {
        if (!token) throw new Error("Refresh token required");

        const { accessToken, refreshToken, user } =
          await refreshTokenService(token);

        if (res?.setHeader) {
          res.setHeader("Set-Cookie", [
            cookie.serialize("accessToken", accessToken, {
              httpOnly: true,
              secure: process.env.NODE_ENV === "production",
              sameSite: "Strict",
              maxAge: 60 * 15,
              path: "/",
            }),
            cookie.serialize("refreshToken", refreshToken, {
              httpOnly: true,
              secure: process.env.NODE_ENV === "production",
              sameSite: "Strict",
              maxAge: 60 * 60 * 24 * 7,
              path: "/",
            }),
          ]);
        }

        await logEvent({ userId: user.id, action: "REFRESH_TOKEN" });

        return { user, accessToken, refreshToken };
      } catch (error) {
        throw new Error(error.message || "Invalid refresh token");
      }
    },

    updateUserProfile: async (_, { input }, context) => {
      if (!context.user) {
        throw new Error("Unauthorized. Please login.");
      }

      const dbUser = await prisma.user.findUnique({
        where: {
          id: context.user.id,
        },
      });

      if (!dbUser) {
        throw new Error(
          `Authenticated user not found. User ID: ${context.user.id}`,
        );
      }

      const updatedUser = await prisma.user.update({
        where: {
          id: context.user.id,
        },
        data: {
          name: input.name,
          gender: input.gender,
          birthDate: input.birthDate ? new Date(input.birthDate) : null,
          birthTime: input.birthTime,
          occupation: input.occupation,
          birthPlace: input.birthPlace || null,
          profileImage: input.profileImage || dbUser.profileImage,
        },
      });

      await logEvent({
        userId: context.user.id,
        action: "UPDATE_PROFILE",
        details: input,
      });

      return updatedUser;
    },

    // intake for chat

    createIntake: async (_, { input }, context) => {
      if (!context.user) {
        throw new Error("Unauthorized");
      }
      const userId = context.user.id;

      // Generate Room ID
      const roomId = uuidv4();
      // Get User Wallet
      const user = await prisma.user.findUnique({
        where: { id: userId },
        include: {
          wallet: true,
        },
      });

      if (!user) {
        throw new Error("User not found");
      }
      const existingIntake = await prisma.intake.findFirst({
        where: {
          userId,
        },
        select: {
          id: true,
        },
      });

      const isFirstIntake = !existingIntake;

      // if (!user || !user.wallet) {
      //   throw new Error("Insufficient balance.Please Recharge your wallet.");
      // }

      const userQueueKey = `user_in_queue`;

      // Check duplicate user
      const alreadyExists = await redis.sismember(userQueueKey, userId);

      if (alreadyExists) {
        throw new Error(
          "Duplicate request. User has already submitted a request.",
        );
      }

      const walletBalance = user?.wallet?.balanceCoins || 0;

      // Get Astrologer with Pricing
      const astrologer = await prisma.astrologer.findUnique({
        where: { id: input.astrologerId },
        include: {
          pricing: {
            where: {
              type:
                input.requestType.toUpperCase() === "CALL" ? "CALL" : "CHAT",
              isActive: true,
            },
          },
        },
      });

      // Get pricing config
      const pricingConfig = await prisma.pricingConfig.findFirst();
      console.log("pricingConfig----------:", pricingConfig);

      // Get or create user offer usage
      let userOfferUsage = await prisma.userOfferUsage.findUnique({
        where: {
          userId,
        },
      });

      if (!userOfferUsage) {
        userOfferUsage = await prisma.userOfferUsage.create({
          data: {
            userId,
          },
        });
      }

      if (!astrologer) {
        throw new Error("Astrologer not found");
      }

      if (
        input.requestType.toUpperCase() === "CALL" &&
        !astrologer.isCallActive
      ) {
        throw new Error("Call service is disabled by astrologer");
        return;
      }

      if (
        input.requestType.toUpperCase() === "CHAT" &&
        !astrologer.isChatActive
      ) {
        throw new Error("Chat service is disabled by astrologer");
        return;
      }

      if (!astrologer.isOnline) {
        throw new Error("Astrologer is offline");
        return;
      }

      // Get pricing according to request type
      const pricing = astrologer.pricing?.[0];

      if (!pricing) {
        throw new Error(
          `${input.requestType} pricing not configured for astrologer`,
        );
      }
      const activeOffer = await prisma.astrologerOffer.findFirst({
        where: {
          astrologerId: input.astrologerId,
          isActive: true,
        },
        include: {
          offer: true,
        },
        orderBy: {
          updatedAt: "desc",
        },
      });

      // DEFAULT PRICE

      let pricePerMin = Number(pricing.price);
      let appliedOffer = "NORMAL";
      let chatTime = 60;

      const requestType =
        input.requestType.toUpperCase() === "CALL" ? "CALL" : "CHAT";

      // ----------------------------------------------------
      // FIRST TIME OFFER
      // ----------------------------------------------------

      if (
        pricingConfig?.isFirstOfferEnabled &&
        !userOfferUsage.firstOfferUsedAt
      ) {
        pricePerMin =
          requestType === "CALL"
            ? Number(pricingConfig.firstCallPrice)
            : Number(pricingConfig.firstChatPrice);

        appliedOffer = "FIRST_TIME_OFFER";
        chatTime = pricingConfig.firstTime;
        console.log(
          "first offer",
          appliedOffer,
          pricePerMin,
          pricingConfig.firstTime,
        );
      } else if (
        pricingConfig?.isSecondOfferEnabled &&
        !userOfferUsage.secondOfferUsedAt
      ) {
        pricePerMin =
          requestType === "CALL"
            ? Number(pricingConfig.secondCallPrice)
            : Number(pricingConfig.secondChatPrice);

        appliedOffer = "SECOND_TIME_OFFER";
        chatTime = pricingConfig.secondTime;
        console.log(
          "SECOND_TIME_OFFER",
          appliedOffer,
          pricePerMin,
          pricingConfig.secondTime,
        );
      } else if (pricingConfig?.isGlobalOfferEnabled) {
        pricePerMin =
          requestType === "CALL"
            ? Number(pricingConfig.globalCallPrice)
            : Number(pricingConfig.globalChatPrice);

        appliedOffer = "GLOBAL_OFFER";
        chatTime = pricingConfig.globalTime;
        console.log(
          "GLOBAL_OFFER",
          appliedOffer,
          pricePerMin,
          pricingConfig.globalTime,
        );
      } else if (
        activeOffer?.offer &&
        activeOffer.offer.isActive &&
        Number(activeOffer.offer.price) >= 0
      ) {
        pricePerMin = Number(activeOffer.offer.price);
        chatTime = Math.floor(walletBalance / pricePerMin);
        appliedOffer =
          activeOffer.offer.offerName || "ASTROLOGER_SPECIAL_OFFER";
        console.log("GLOBAL_OFFER", appliedOffer, pricePerMin);
      } else {
        pricePerMin = Number(pricing.price);

        appliedOffer = "NORMAL";
        chatTime = Math.floor(walletBalance / pricePerMin);
        console.log("NORMAL", pricePerMin);
      }
      console.log("applytime--------", chatTime);

      if (
        appliedOffer != "FIRST_TIME_OFFER" &&
        appliedOffer != "SECOND_TIME_OFFER"
      ) {
        if (chatTime < 5 && pricePerMin != 0) {
          throw new Error(
            "A minimum balance sufficient for at least 5 minutes is required. Recharge Now !",
          );
        }
      }

      if (appliedOffer == "FIRST_TIME_OFFER") {
        if (
          Math.floor(walletBalance / pricePerMin) < chatTime &&
          pricePerMin != 0
        ) {
          throw new Error(
            `A minimum balance sufficient for at least ${chatTime} minutes is required. Recharge Now !`,
          );
        }
      }

      if (appliedOffer == "SECOND_TIME_OFFER") {
        if (
          Math.floor(walletBalance / pricePerMin) < chatTime &&
          pricePerMin != 0
        ) {
          throw new Error(
            `A minimum balance sufficient for at least ${chatTime} minutes is required. Recharge Now !`,
          );
        }
      }

      if (appliedOffer == "GLOBAL_OFFER") {
        if (
          Math.floor(walletBalance / pricePerMin) < chatTime &&
          pricePerMin != 0
        ) {
          throw new Error(
            `A minimum balance sufficient for at least ${chatTime} minutes is required. Recharge Now !`,
          );
        }
      }

      //let chatTime = 0;
      // if (pricePerMin == 0) {
      //   chatTime = 3;
      // } else {
      //   chatTime = Math.floor(walletBalance / pricePerMin);
      // }

      // if (chatTime <= 0 && pricePerMin != 0) {
      //   throw new Error("Insufficient balance");
      // }

      // if (chatTime < 5 && pricePerMin != 0) {
      //   throw new Error(
      //     "A minimum balance sufficient for at least 5 minutes is required. Recharge Now !",
      //   );
      // }

      const intake = await prisma.intake.create({
        data: {
          userId,
          astrologerId: input.astrologerId,
          name: input.name,
          countryCode: input.countryCode,
          mobile: input.mobile,
          gender: input.gender,
          birthDate: new Date(input.birthDate),
          birthTime: input.birthTime,
          occupation: input.occupation,
          birthPlace: input.birthPlace,
          requestType: input.requestType,
          chatId: roomId,
          appliedOffer,
          pricePerMin,
          latitude: input.latitude,
          longitude: input.longitude,
          source: input.source,
        },
      });
      if (isFirstIntake) {
        await prisma.user.update({
          where: {
            id: userId,
          },
          data: {
            name: input.name,
            gender: input.gender,
            birthDate: new Date(input.birthDate),
            birthTime: input.birthTime,
            occupation: input.occupation,
            birthPlace: input.birthPlace,
          },
        });
      }

      const queueData = {
        user_id: userId,
        astrologerId: input.astrologerId,
        userName: input.name,
        countryCode: input.countryCode,
        mobile: input.mobile,
        gender: input.gender,
        dateOfBirth: new Date(input.birthDate),
        timeOfBirth: input.birthTime,
        occupation: input.occupation,
        location: input.birthPlace,
        astro_id: input.astrologerId,
        is_promotional: false,
        room_id: roomId,
        maximum_time: chatTime,
        user_image: user.profilePic || "",
        phoneNumber: `${input.countryCode}${input.mobile}`,
        createdAt: Date.now(),
        source: input.source,
      };

      if (
        input.requestType.toUpperCase() === "CALL" ||
        input.requestType.toUpperCase() === "CHAT"
      ) {
        const queueLength = await redis.llen(`queue:${input.astrologerId}`);

        if (queueLength > 4) {
          return {
            roomId,
            chatTime,
            intakeId: intake.id,
            message: "Sorry, queue is too long. Please try another astrologer.",
            pricePerMin,
            pricingType: pricing.type,
          };
        }

        // //const userQueueKey = `user_in_queue:${input.astrologerId}`;
        // const userQueueKey = `user_in_queue`;

        // // Check duplicate user
        // const alreadyExists = await redis.sismember(userQueueKey, userId);

        // if (alreadyExists) {
        //   return {
        //     roomId,
        //     chatTime,
        //     intakeId: intake.id,
        //     message:
        //       "Duplicate request. User has already submitted a request.",
        //     pricePerMin,
        //     pricingType: pricing.type,
        //   };
        // }

        const exists = await redis.exists(`request_data:${roomId}`);

        if (exists) return;

        await redis.set(
          `request_data:${roomId}`,
          JSON.stringify(queueData),
          "EX",
          7200,
        );
        await redis.set(
          `cleanup_:${roomId}_${input.astrologerId}_${userId}`,
          JSON.stringify(queueData),
          "EX",
          70,
        );
        await redis.rpush(
          `queue:${input.astrologerId}`,
          JSON.stringify({
            user_id: userId,
            roomId: roomId,
            maximum_time: chatTime,
            source: input.source,
            type: input.requestType.toUpperCase() === "CHAT" ? "chat" : "call",
          }),
        );

        await redis.sadd(userQueueKey, userId);

        // Return Response
        return {
          roomId,
          chatTime,
          intakeId: intake.id,
          message: "request send successfully",
          pricePerMin,
          pricingType: pricing.type,
        };
      }
    },

    createReview: async (_, { input }, context) => {
      try {
        if (!context.user) {
          throw new Error("Unauthorized");
        }

        const userId = context.user.id;

        const { astro_id, star, comment } = input;

        // Validate rating
        if (star < 1 || star > 5) {
          throw new Error("Rating must be between 1 and 5");
        }

        // Find latest completed session
        const session = await prisma.session.findFirst({
          where: {
            userId,
            astrologerId: astro_id,
            status: "COMPLETED",
          },
          orderBy: {
            createdAt: "desc",
          },
        });

        if (!session) {
          throw new Error("No completed session found with this astrologer");
        }

        // Prevent duplicate review for same session
        const existingReview = await prisma.review.findFirst({
          where: {
            userId,
            astrologerId: astro_id,
            sessionId: session.id,
          },
        });

        if (existingReview) {
          throw new Error("Review already submitted");
        }

        // Fetch user + astrologer names
        const [user, astrologer] = await Promise.all([
          prisma.user.findUnique({
            where: { id: userId },
            select: { name: true },
          }),

          prisma.astrologer.findUnique({
            where: { id: astro_id },
            select: { name: true },
          }),
        ]);

        // Create review
        const review = await prisma.review.create({
          data: {
            userId,
            astrologerId: astro_id,
            sessionId: session.id,

            rating: star,
            comment: comment || null,

            userName: user?.name || null,
            astroName: astrologer?.name || null,

            isFlagged: true,
          },
        });

        // Calculate average rating
        const avgRating = await prisma.review.aggregate({
          where: {
            astrologerId: astro_id,
            isFlagged: true,
          },
          _avg: {
            rating: true,
          },
        });

        // Update astrologer rating
        await prisma.astrologer.update({
          where: {
            id: astro_id,
          },
          data: {
            rating: Number((avgRating._avg.rating || 0).toFixed(2)),
          },
        });

        return {
          success: true,
          message: "Review submitted successfully",
          review,
        };
      } catch (error) {
        console.error("createReview error:", error);

        throw new Error(error.message || "Failed to submit review");
      }
    },

    uploadProfileImage: async (_, { file }, context) => {
      try {
        if (!context.user) {
          throw new Error("Unauthorized");
        }

        const userId = context.user.id;

        // ================= USER CHECK =================

        const user = await prisma.user.findUnique({
          where: {
            id: userId,
          },
        });

        if (!user) {
          throw new Error("User not found");
        }

        // ================= FILE =================

        const { createReadStream, filename, mimetype } = await file;

        if (!mimetype || !mimetype.startsWith("image/")) {
          throw new Error("Only image files are allowed");
        }

        // ================= FILE SIZE =================

        const MAX_FILE_SIZE = 2 * 1024 * 1024; // 2MB

        // ================= ALLOWED EXTENSIONS =================

        const ext = path.extname(filename).toLowerCase();

        const allowedExtensions = [".jpg", ".jpeg", ".png", ".webp"];

        if (!allowedExtensions.includes(ext)) {
          throw new Error("Only JPG, JPEG, PNG and WEBP images are allowed");
        }

        // ================= UPLOAD DIRECTORY =================

        // Production:
        // /var/www/chat-uploads/profile

        const uploadRoot = process.env.UPLOAD_DIR || "/var/www/chat-uploads";

        const uploadDir = path.join(uploadRoot, "profile");

        fs.mkdirSync(uploadDir, {
          recursive: true,
        });

        // ================= UNIQUE FILE NAME =================

        const newFileName = `${Date.now()}-${Math.random()
          .toString(36)
          .substring(2, 8)}${ext}`;

        const uploadPath = path.join(uploadDir, newFileName);

        // ================= SAVE FILE =================

        await new Promise((resolve, reject) => {
          const stream = createReadStream();
          const out = fs.createWriteStream(uploadPath);

          let fileSize = 0;
          let rejected = false;

          stream.on("data", (chunk) => {
            fileSize += chunk.length;

            if (fileSize > MAX_FILE_SIZE && !rejected) {
              rejected = true;

              stream.destroy();
              out.destroy();

              if (fs.existsSync(uploadPath)) {
                fs.unlinkSync(uploadPath);
              }

              reject(new Error("Profile image must be less than 2MB"));
            }
          });

          stream.on("error", (error) => {
            if (!rejected) {
              reject(error);
            }
          });

          out.on("error", (error) => {
            if (!rejected) {
              reject(error);
            }
          });

          out.on("finish", () => {
            if (!rejected) {
              resolve();
            }
          });

          stream.pipe(out);
        });

        // ================= PUBLIC URL =================

        const baseUrl =
          process.env.PROFILE_UPLOAD_BASE_URL ||
          `${process.env.BASE_URL}/chat/uploads/profile`;

        const fileUrl = `${baseUrl}/${newFileName}`;

        // ================= UPDATE USER =================

        const updatedUser = await prisma.user.update({
          where: {
            id: userId,
          },
          data: {
            profileImage: fileUrl,
          },
        });

        // ================= RESPONSE =================

        return {
          success: true,
          message: "Profile image updated successfully",
          url: fileUrl,
          filename: newFileName,
          user: updatedUser,
        };
      } catch (error) {
        console.error("uploadProfileImage error:", error);

        throw new Error(error.message || "Profile image upload failed");
      }
    },

    uploadImage: async (_, { file }, context) => {
      try {
        if (!context.user) {
          throw new Error("Unauthorized");
        }

        const { createReadStream, filename, mimetype } = await file;

        // Validate image
        if (!mimetype.startsWith("image/")) {
          throw new Error("Only image files are allowed");
        }

        // Generate unique filename
        const ext = path.extname(filename);
        const newFileName = `${Date.now()}-${Math.random()
          .toString(36)
          .substring(2, 8)}${ext}`;

        // Upload directory from .env
        const uploadDir =
          process.env.UPLOAD_DIR || path.join(__dirname, "..", "uploads");

        // Create directory if it doesn't exist
        if (!fs.existsSync(uploadDir)) {
          fs.mkdirSync(uploadDir, { recursive: true });
        }

        const uploadPath = path.join(uploadDir, newFileName);

        // Save file
        await new Promise((resolve, reject) => {
          const stream = createReadStream();
          const out = fs.createWriteStream(uploadPath);

          stream.pipe(out);

          out.on("finish", resolve);
          out.on("error", reject);
          stream.on("error", reject);
        });

        // Public URL from .env
        const baseUrl =
          process.env.UPLOAD_BASE_URL || `${process.env.BASE_URL}/chat/uploads`;

        const fileUrl = `${baseUrl}/${newFileName}`;

        return {
          url: fileUrl,
          filename: newFileName,
        };
      } catch (error) {
        console.error("uploadImage error:", error);
        throw new Error(error.message || "Upload failed");
      }
    },

    uploadCallRecording: async (
      _,
      { recording, roomId, astroId, astroName, userId, duration, callType },
      context,
    ) => {
      try {
        if (!context.user) {
          throw new Error("Unauthorized - Please login to upload recordings");
        }

        const { createReadStream, filename, mimetype } = await recording;

        const allowedMimeTypes = [
          "audio/webm",
          "audio/webm;codecs=opus",
          "audio/ogg",
          "audio/mpeg",
          "audio/mp4",
          "audio/wav",
        ];

        const isValidMimeType =
          allowedMimeTypes.some((type) => mimetype.includes(type)) ||
          mimetype.startsWith("audio/");

        if (!isValidMimeType) {
          throw new Error("Only audio files are allowed for call recordings");
        }

        const ext = filename?.split(".").pop() || "webm";

        const timestamp = new Date().toISOString().replace(/[:.]/g, "-");

        const newFileName = `call-${roomId}-${timestamp}.${ext}`;

        const uploadDir = path.join("/shared/chat-uploads", "call-recordings");
        console.log("------uploadDir-----------", uploadDir);

        // Create directory if it doesn't exist
        if (!fs.existsSync(uploadDir)) {
          fs.mkdirSync(uploadDir, {
            recursive: true,
            mode: 0o750,
          });
        }

        const uploadPath = path.join(uploadDir, newFileName);
        console.log("-----------------uploadPath--------:", uploadPath);

        await new Promise((resolve, reject) => {
          const stream = createReadStream();

          const out = fs.createWriteStream(uploadPath, {
            mode: 0o640,
          });

          stream.pipe(out);

          out.on("finish", resolve);

          out.on("error", reject);

          stream.on("error", reject);
        });

        if (!fs.existsSync(uploadPath)) {
          throw new Error("Recording file was not created");
        }

        const stats = fs.statSync(uploadPath);

        const fileSize = stats.size;

        const fileToken = Buffer.from(`${roomId}:${Date.now()}`).toString(
          "base64",
        );

        const fileUrl = `${process.env.BASE_URL}/v2/uploads/call-recordings/${newFileName}?token=${fileToken}`;
        console.log("fileUrl-------fileUrl----:", fileUrl);

        let sessionId = null;

        if (roomId) {
          const session = await prisma.session.findFirst({
            where: {
              roomId: roomId,
            },
            select: {
              id: true,
            },
          });

          if (session) {
            sessionId = session.id;
          }
        }

        const recordingData = await prisma.callRecording.create({
          data: {
            roomId: roomId,

            sessionId: sessionId,

            userId: userId || context.user.id,

            astrologerId: astroId,

            astrologerName: astroName || "",

            fileName: newFileName,

            fileUrl: fileUrl,

            // IMPORTANT:
            // Store SERVER-MOUNTED PATH
            filePath: `/var/www/chat-uploads/call-recordings/${newFileName}`,

            fileSize: fileSize,

            duration: parseInt(duration) || 0,

            callType: callType || "audio",

            timestamp: new Date().toISOString(),

            status: "active",

            isAdminOnly: true,

            uploadedBy: context.user.id || context.user.email || "unknown",

            uploadedAt: new Date(),

            metadata: {
              userAgent: context.user?.userAgent || null,

              ipAddress: context.user?.ipAddress || null,

              originalFilename: filename,

              mimeType: mimetype,
            },
          },

          include: {
            user: {
              select: {
                id: true,
                name: true,
                mobile: true,
              },
            },

            astrologer: {
              select: {
                id: true,
                name: true,
                displayName: true,
              },
            },

            session: {
              select: {
                id: true,
                status: true,
                type: true,
              },
            },
          },
        });

        // --------------------------------
        // RESPONSE
        // --------------------------------

        return {
          success: true,

          message: "Call recording uploaded successfully (Admin only access)",

          recording: {
            id: recordingData.id,

            roomId: recordingData.roomId,

            astroId: recordingData.astrologerId,

            astroName: recordingData.astrologerName,

            userId: recordingData.userId,

            duration: recordingData.duration,

            callType: recordingData.callType,

            recordingUrl: recordingData.fileUrl,

            createdAt: recordingData.createdAt.toISOString(),

            updatedAt: recordingData.updatedAt.toISOString(),
          },

          fileUrl: fileUrl,
        };
      } catch (error) {
        console.error("uploadCallRecording error:", error);

        return {
          success: false,

          message: error.message || "Failed to upload call recording",

          recording: null,

          fileUrl: null,
        };
      }
    },
    verifyRechargeCoupon: async (_, { input }, context) => {
      try {
        /*
         * =====================================================
         * AUTHENTICATION
         * =====================================================
         */
        if (!context.user) {
          throw new Error("Unauthorized: Please login to apply coupon");
        }

        const userId = context.user.id;

        const { rechargePackId, couponCode } = input;

        /*
         * =====================================================
         * VALIDATE INPUT
         * =====================================================
         */
        if (!rechargePackId) {
          throw new Error("Recharge pack ID is required");
        }

        if (!couponCode) {
          throw new Error("Coupon code is required");
        }

        /*
         * =====================================================
         * GET RECHARGE PACK
         * =====================================================
         */
        const rechargePack = await prisma.rechargePack.findUnique({
          where: {
            id: rechargePackId,
          },
        });

        if (!rechargePack) {
          throw new Error("Recharge pack not found");
        }

        /*
         * =====================================================
         * ORIGINAL RECHARGE AMOUNT
         *
         * Coupon is applied BEFORE GST.
         * =====================================================
         */
        const originalAmount = Number(rechargePack.price || 0);

        if (originalAmount <= 0) {
          throw new Error("Invalid recharge pack amount");
        }

        /*
         * =====================================================
         * FIND COUPON
         * =====================================================
         */
        const normalizedCode = couponCode.trim().toUpperCase();

        const coupon = await prisma.coupon.findUnique({
          where: {
            code: normalizedCode,
          },
        });

        if (!coupon) {
          throw new Error("Invalid coupon code");
        }

        /*
         * =====================================================
         * COUPON STATUS
         * =====================================================
         */
        if (!coupon.status) {
          throw new Error("Coupon is currently inactive");
        }

        /*
         * =====================================================
         * COUPON VISIBILITY
         * =====================================================
         */
        if (coupon.visibility !== "VISIBLE") {
          throw new Error("Coupon is currently not available");
        }

        /*
         * =====================================================
         * COUPON DATE VALIDATION
         * =====================================================
         */
        const now = new Date();

        if (coupon.startDate && coupon.startDate > now) {
          throw new Error(
            `Coupon is not active yet. Valid from ${coupon.startDate.toLocaleDateString()}`,
          );
        }

        if (coupon.endDate && coupon.endDate < now) {
          throw new Error(
            `Coupon has expired on ${coupon.endDate.toLocaleDateString()}`,
          );
        }

        /*
         * =====================================================
         * APPLICABLE CHECK
         *
         * Recharge coupons should contain:
         *
         * recharge
         * recharges
         * both
         *
         * Empty applicable is also allowed because the
         * existing service resolver treats empty value
         * as unrestricted.
         * =====================================================
         */
        const applicable = coupon.applicable?.toLowerCase();

        if (
          applicable &&
          applicable !== "recharge" &&
          applicable !== "recharges" &&
          applicable !== "both"
        ) {
          throw new Error("This coupon is not applicable for recharge");
        }

        /*
         * =====================================================
         * GLOBAL REDEMPTION LIMIT
         * =====================================================
         */
        if (
          coupon.redeemLimit !== null &&
          coupon.redeemLimit !== undefined &&
          Number(coupon.usedCount || 0) >= Number(coupon.redeemLimit)
        ) {
          throw new Error("Coupon redemption limit has been reached");
        }

        /*
         * =====================================================
         * MINIMUM ORDER AMOUNT
         *
         * Check against ORIGINAL recharge price.
         *
         * GST is NOT included.
         * =====================================================
         */
        if (
          coupon.minOrderAmount !== null &&
          coupon.minOrderAmount !== undefined &&
          originalAmount < Number(coupon.minOrderAmount)
        ) {
          throw new Error(
            `Minimum order amount of ₹${coupon.minOrderAmount} is required for this coupon`,
          );
        }

        /*
         * =====================================================
         * CHECK USER REDEMPTION
         *
         * User cannot redeem the same coupon again.
         * =====================================================
         */
        const alreadyRedeemed = await prisma.couponRedemption.findFirst({
          where: {
            couponId: coupon.id,
            userId: userId,
          },
        });

        if (alreadyRedeemed) {
          throw new Error("You have already used this coupon");
        }

        /*
         * =====================================================
         * CALCULATE DISCOUNT
         * =====================================================
         */
        let discount = 0;

        let cashback = 0;

        /*
         * =====================================================
         * DISCOUNT COUPON
         * =====================================================
         */
        if (coupon.type === "DISCOUNT") {
          /*
           * Percentage discount
           */
          if (coupon.percentage !== null && coupon.percentage !== undefined) {
            discount = (originalAmount * Number(coupon.percentage)) / 100;
          }

          /*
           * Flat discount
           */
          if (coupon.flatAmount !== null && coupon.flatAmount !== undefined) {
            discount = Number(coupon.flatAmount);
          }

          /*
           * Maximum discount
           */
          if (
            coupon.maxDiscount !== null &&
            coupon.maxDiscount !== undefined &&
            discount > Number(coupon.maxDiscount)
          ) {
            discount = Number(coupon.maxDiscount);
          }

          /*
           * Discount cannot exceed recharge price.
           */
          discount = Math.min(discount, originalAmount);
        }

        /*
         * =====================================================
         * CASHBACK
         * =====================================================
         */
        if (coupon.type === "CASHBACK") {
          cashback = (originalAmount * Number(coupon.percentage || 0)) / 100;

          /*
           * Maximum cashback
           */
          if (
            coupon.maxDiscount !== null &&
            coupon.maxDiscount !== undefined &&
            cashback > Number(coupon.maxDiscount)
          ) {
            cashback = Number(coupon.maxDiscount);
          }
        }

        /*
         * =====================================================
         * PRICE AFTER DISCOUNT
         * =====================================================
         */
        const discountedPrice = originalAmount - discount;

        /*
         * =====================================================
         * GST
         *
         * GST is calculated AFTER discount.
         * =====================================================
         */
        const gstAmount = (discountedPrice * 18) / 100;

        /*
         * =====================================================
         * FINAL PAYABLE
         * =====================================================
         */
        const payableAmount = discountedPrice + gstAmount;

        /*
         * =====================================================
         * RESPONSE
         * =====================================================
         */
        return {
          success: true,

          message: "Coupon verified successfully",

          coupon: {
            ...coupon,

            /*
             * Prisma Decimal -> Number
             */
            flatAmount:
              coupon.flatAmount !== null ? Number(coupon.flatAmount) : null,

            maxDiscount:
              coupon.maxDiscount !== null ? Number(coupon.maxDiscount) : null,

            minOrderAmount:
              coupon.minOrderAmount !== null
                ? Number(coupon.minOrderAmount)
                : null,
          },

          /*
           * Original recharge price
           */
          originalAmount: Math.round(originalAmount * 100) / 100,

          /*
           * Coupon discount
           */
          discount: Math.round(discount * 100) / 100,

          /*
           * Price after coupon
           */
          discountedPrice: Math.round(discountedPrice * 100) / 100,

          /*
           * GST
           */
          gstAmount: Math.round(gstAmount * 100) / 100,

          /*
           * Cashback
           */
          cashback: Math.round(cashback * 100) / 100,

          /*
           * Final payable amount
           */
          payableAmount: Math.round(payableAmount * 100) / 100,
        };
      } catch (error) {
        console.error("Recharge coupon verification error:", error);

        return {
          success: false,

          message: error.message || "Failed to verify recharge coupon",

          coupon: null,

          totalAmount: 0,

          discount: 0,

          cashback: 0,

          payableAmount: 0,

          gstAmount: 0,

          originalAmount: 0,

          discountedPrice: 0,
        };
      }
    },

    verifyServiceCoupon: async (_, { input }, context) => {
      try {
        /*
         * =====================================================
         * AUTHENTICATION
         * =====================================================
         */
        if (!context.user) {
          throw new Error("Unauthorized: Please login to apply coupon");
        }

        const userId = context.user.id;

        const { bookingId, couponCode } = input;

        /*
         * =====================================================
         * VALIDATE INPUT
         * =====================================================
         */
        if (!bookingId) {
          throw new Error("Booking ID is required");
        }

        if (!couponCode) {
          throw new Error("Coupon code is required");
        }

        /*
         * =====================================================
         * GET BOOKING
         * =====================================================
         */
        const booking = await prisma.serviceBooking.findUnique({
          where: {
            id: bookingId,
          },
          include: {
            service: true,
            astrologer: true,
          },
        });

        if (!booking) {
          throw new Error("Booking not found");
        }

        /*
         * =====================================================
         * CHECK BOOKING OWNER
         * =====================================================
         */
        if (booking.userId !== userId) {
          throw new Error(
            "You are not authorized to apply coupon on this booking",
          );
        }

        /*
         * =====================================================
         * CHECK PAYMENT STATUS
         * =====================================================
         */
        if (booking.status === "PAID" || booking.status === "COMPLETED") {
          throw new Error("Cannot apply coupon on already paid booking");
        }

        /*
         * =====================================================
         * ORIGINAL PRODUCT / SERVICE AMOUNT
         *
         * IMPORTANT:
         * Coupon is applied BEFORE GST.
         * =====================================================
         */
        const originalAmount = Number(booking.amount || 0);

        if (originalAmount <= 0) {
          throw new Error("Invalid booking amount");
        }

        /*
         * =====================================================
         * FIND COUPON
         * =====================================================
         */
        const normalizedCode = couponCode.trim().toUpperCase();

        const coupon = await prisma.coupon.findUnique({
          where: {
            code: normalizedCode,
          },
        });

        if (!coupon) {
          throw new Error("Invalid coupon code");
        }

        /*
         * =====================================================
         * COUPON STATUS
         * =====================================================
         */
        if (!coupon.status) {
          throw new Error("Coupon is currently inactive");
        }

        /*
         * =====================================================
         * COUPON VISIBILITY
         * =====================================================
         */
        if (coupon.visibility !== "VISIBLE") {
          throw new Error("Coupon is currently not available");
        }

        /*
         * =====================================================
         * COUPON DATE VALIDATION
         * =====================================================
         */
        const now = new Date();

        if (coupon.startDate && coupon.startDate > now) {
          throw new Error(
            `Coupon is not active yet. Valid from ${coupon.startDate.toLocaleDateString()}`,
          );
        }

        if (coupon.endDate && coupon.endDate < now) {
          throw new Error(
            `Coupon has expired on ${coupon.endDate.toLocaleDateString()}`,
          );
        }

        /*
         * =====================================================
         * APPLICABLE CHECK
         *
         * Database contains:
         *
         * services
         *
         * So normalize before checking.
         * =====================================================
         */
        const applicable = coupon.applicable?.toLowerCase();

        if (
          applicable &&
          applicable !== "service" &&
          applicable !== "services" &&
          applicable !== "both"
        ) {
          throw new Error("This coupon is not applicable for services");
        }

        /*
         * =====================================================
         * GLOBAL REDEMPTION LIMIT
         * =====================================================
         */
        if (
          coupon.redeemLimit !== null &&
          coupon.redeemLimit !== undefined &&
          Number(coupon.usedCount || 0) >= Number(coupon.redeemLimit)
        ) {
          throw new Error("Coupon redemption limit has been reached");
        }

        /*
         * =====================================================
         * MINIMUM ORDER AMOUNT
         *
         * IMPORTANT:
         * Check ORIGINAL amount.
         * GST is NOT included.
         * =====================================================
         */
        if (
          coupon.minOrderAmount !== null &&
          coupon.minOrderAmount !== undefined &&
          originalAmount < Number(coupon.minOrderAmount)
        ) {
          throw new Error(
            `Minimum order amount of ₹${coupon.minOrderAmount} is required for this coupon`,
          );
        }

        /*
         * =====================================================
         * CHECK USER REDEMPTION
         *
         * CouponRedemption is the source for checking
         * whether this user already redeemed this coupon.
         * =====================================================
         */
        const alreadyRedeemed = await prisma.couponRedemption.findFirst({
          where: {
            couponId: coupon.id,
            userId: userId,
          },
        });

        if (alreadyRedeemed) {
          throw new Error("You have already used this coupon");
        }

        /*
         * =====================================================
         * CALCULATE DISCOUNT
         * =====================================================
         */
        let discount = 0;
        let cashback = 0;

        /*
         * =====================================================
         * DISCOUNT COUPON
         * =====================================================
         */
        if (coupon.type === "DISCOUNT") {
          /*
           * Percentage discount is calculated
           * on ORIGINAL PRODUCT PRICE.
           */
          if (coupon.percentage !== null && coupon.percentage !== undefined) {
            discount = (originalAmount * Number(coupon.percentage)) / 100;
          }

          /*
           * Flat discount
           */
          if (coupon.flatAmount !== null && coupon.flatAmount !== undefined) {
            discount = Number(coupon.flatAmount);
          }

          /*
           * Maximum discount
           */
          if (
            coupon.maxDiscount !== null &&
            coupon.maxDiscount !== undefined &&
            discount > Number(coupon.maxDiscount)
          ) {
            discount = Number(coupon.maxDiscount);
          }

          /*
           * Discount cannot exceed original price
           */
          discount = Math.min(discount, originalAmount);
        }

        /*
         * =====================================================
         * CASHBACK
         * =====================================================
         */
        if (coupon.type === "CASHBACK") {
          cashback = (originalAmount * Number(coupon.percentage || 0)) / 100;

          /*
           * Maximum cashback
           */
          if (
            coupon.maxDiscount !== null &&
            coupon.maxDiscount !== undefined &&
            cashback > Number(coupon.maxDiscount)
          ) {
            cashback = Number(coupon.maxDiscount);
          }
        }

        /*
         * =====================================================
         * PRICE AFTER DISCOUNT
         * =====================================================
         */
        const discountedPrice = originalAmount - discount;

        /*
         * =====================================================
         * GST
         *
         * GST is calculated AFTER discount.
         * =====================================================
         */
        const gstAmount = (discountedPrice * 18) / 100;

        /*
         * =====================================================
         * FINAL PAYABLE
         * =====================================================
         */
        const payableAmount = discountedPrice + gstAmount;

        /*
         * =====================================================
         * RESPONSE
         * =====================================================
         */
        return {
          success: true,

          message: "Coupon verified successfully",

          coupon: {
            ...coupon,

            flatAmount:
              coupon.flatAmount !== null ? Number(coupon.flatAmount) : null,

            maxDiscount:
              coupon.maxDiscount !== null ? Number(coupon.maxDiscount) : null,

            minOrderAmount:
              coupon.minOrderAmount !== null
                ? Number(coupon.minOrderAmount)
                : null,
          },

          /*
           * Original product price
           */
          originalAmount: Math.round(originalAmount * 100) / 100,

          /*
           * Coupon discount
           */
          discount: Math.round(discount * 100) / 100,

          /*
           * Price after coupon
           */
          discountedPrice: Math.round(discountedPrice * 100) / 100,

          /*
           * GST
           */
          gstAmount: Math.round(gstAmount * 100) / 100,

          /*
           * Cashback
           */
          cashback: Math.round(cashback * 100) / 100,

          /*
           * Final payable
           */
          payableAmount: Math.round(payableAmount * 100) / 100,
        };
      } catch (error) {
        console.error("Coupon verification error:", error);

        return {
          success: false,

          message: error.message || "Failed to verify coupon",

          coupon: null,

          totalAmount: 0,

          discount: 0,

          cashback: 0,

          payableAmount: 0,

          gstAmount: 0,

          originalAmount: 0,

          discountedPrice: 0,
        };
      }
    },
    createOrder: async (_, { input }, context) => {
      try {
        // ======================
        // AUTH CHECK
        // ======================
        if (!context.user) {
          throw new Error("Unauthorized");
        }

        const userId = context.user.id;
        const { rechargePackId, coupan_code } = input;

        // ======================
        // VALIDATE RECHARGE PACK
        // ======================
        const pack = await prisma.rechargePack.findUnique({
          where: {
            id: rechargePackId,
          },
        });

        if (!pack) {
          throw new Error("Recharge pack not found");
        }

        // ======================
        // DEFAULT VALUES
        // ======================
        let coupon = null;
        let discount = 0;
        let cashback = 0;
        let finalAmount = pack.price;

        // ======================
        // APPLY COUPON (OPTIONAL)
        // ======================
        if (coupan_code && coupan_code.trim() !== "") {
          coupon = await prisma.coupon.findUnique({
            where: {
              code: coupan_code.trim(),
            },
            include: {
              rechargePacks: true,
            },
          });

          if (!coupon) {
            throw new Error("Invalid coupon code");
          }

          const now = new Date();

          // Coupon Active
          if (!coupon.status) {
            throw new Error("Coupon is inactive");
          }

          // Coupon Start Date
          if (coupon.startDate > now) {
            throw new Error("Coupon is not active yet");
          }

          // Coupon Expiry
          if (coupon.endDate < now) {
            throw new Error("Coupon has expired");
          }

          // Redeem Limit
          if (coupon.redeemLimit && coupon.usedCount >= coupon.redeemLimit) {
            throw new Error("Coupon redemption limit exceeded");
          }

          // Minimum Order Amount
          if (coupon.minOrderAmount && pack.price < coupon.minOrderAmount) {
            throw new Error(
              `Minimum recharge amount should be ₹${coupon.minOrderAmount}`,
            );
          }

          // Applicable Recharge Pack
          if (
            coupon.rechargePacks.length > 0 &&
            !coupon.rechargePacks.some((p) => p.id === pack.id)
          ) {
            throw new Error("Coupon is not applicable for this recharge pack");
          }

          // ======================
          // CALCULATE DISCOUNT
          // ======================
          if (coupon.type === "DISCOUNT") {
            // Percentage discount
            discount = (pack.price * (coupon.percentage || 0)) / 100;

            if (coupon.maxDiscount && discount > coupon.maxDiscount) {
              discount = coupon.maxDiscount;
            }
            discount = Math.min(discount, pack.price);
            finalAmount = pack.price - discount;
            // GST on discounted amount (if your business logic requires it)
            finalAmount += (finalAmount * 18) / 100;
          } else if (coupon.type === "CASHBACK") {
            // Customer pays full amount
            finalAmount = pack.price;

            // GST on full amount
            finalAmount += (finalAmount * 18) / 100;

            // Cashback amount to be credited later
            cashback = (pack.price * (coupon.percentage || 0)) / 100;

            if (coupon.maxDiscount && cashback > coupon.maxDiscount) {
              cashback = coupon.maxDiscount;
            }

            cashback = Math.min(cashback, pack.price);
          }
        } else {
          //-----NORMAL RECHARGE WITHOUT COUPAN
          finalAmount += (finalAmount * 18) / 100;
        }

        // ======================
        // CREATE RAZORPAY ORDER
        // ======================
        let isFirstRecharge = false;

        // Check whether the admin enabled the offer for this pack
        if (pack.isFirstTimeOffer === true) {
          // Check whether this user previously purchased
          // this specific pack successfully
          const previousSuccessfulRecharge =
            await prisma.paymentOrder.findFirst({
              where: {
                userId,
                rechargePackId: pack.id,
                status: "PAID",
              },
              select: {
                id: true,
              },
            });

          // Offer is available only if this pack was never purchased
          isFirstRecharge = !previousSuccessfulRecharge;
        }

        const notes = {
          userId,
          rechargePackId: pack.id,
          coins: isFirstRecharge ? pack.coins : pack.talktime,
          couponCode: coupon?.code || "",
          type: coupon?.type || "NORMAL",
        };

        if (coupon?.type === "DISCOUNT") {
          notes.discount = discount.toString();
        }

        if (coupon?.type === "CASHBACK") {
          notes.cashback = cashback.toString();
        }
        const receiptId = uuidv4();
        const order = await razorpay.orders.create({
          amount: Math.round(finalAmount * 100), // paise
          currency: "INR",
          receipt: receiptId,
          notes,
        });

        // ======================
        // SAVE PAYMENT ORDER
        // ======================
        await prisma.paymentOrder.create({
          data: {
            userId,
            rechargePackId: pack.id,
            couponId: coupon?.id || null,
            razorpayOrderId: order.id,

            originalAmount: pack.price,
            discount: discount,
            amount: finalAmount,

            coins: pack.coins,
            status: "CREATED",
          },
        });

        return {
          success: true,
          orderId: order.id,
          amount: order.amount,
          currency: order.currency,
        };
      } catch (error) {
        console.error("createOrder error:", error);
        throw new Error(error.message || "Failed to create order");
      }
    },

    createHealingOrder: async (_, { input }, context) => {
      try {
        console.log("comming in createHealingOrder");
        if (!context.user) {
          throw new Error("Unauthorized");
        }

        const userId = context.user.id;
        const { bookingId, couponCode, amount } = input;
        const booking = await prisma.serviceBooking.findUnique({
          where: {
            id: bookingId,
          },
        });
        console.log("couponCode-------:", couponCode);
        if (!booking) {
          throw new Error("Booking not found");
        }

        const totalAmount = Number(amount);

        if (!totalAmount || totalAmount <= 0) {
          throw new Error("Invalid amount");
        }

        let coupon = null;
        let discount = 0;
        let cashback = 0;
        const gst_Amount = (totalAmount * 18) / 100;
        let payableAmount = totalAmount + gst_Amount;

        // =====================================
        // APPLY COUPON
        // =====================================

        if (couponCode && couponCode.trim() !== "") {
          coupon = await prisma.coupon.findUnique({
            where: {
              code: couponCode.trim(),
            },
          });

          if (!coupon) {
            throw new Error("Invalid coupon");
          }

          const now = new Date();

          if (!coupon.status) throw new Error("Coupon inactive");

          if (coupon.startDate > now) throw new Error("Coupon not started");

          if (coupon.endDate < now) throw new Error("Coupon expired");

          if (coupon.redeemLimit && coupon.usedCount >= coupon.redeemLimit) {
            throw new Error("Coupon exhausted");
          }

          if (coupon.minOrderAmount && totalAmount < coupon.minOrderAmount) {
            throw new Error(
              `Minimum amount should be ₹${coupon.minOrderAmount}`,
            );
          }

          //--------------------------------------
          // DISCOUNT
          //--------------------------------------
          console.log("coupantype-------------:", coupon.type);
          if (coupon.type === "DISCOUNT") {
            discount = (totalAmount * (coupon.percentage || 0)) / 100;

            if (coupon.maxDiscount && discount > coupon.maxDiscount) {
              discount = coupon.maxDiscount;
            }

            discount = Math.min(discount, totalAmount);

            const amountAfterDiscount = totalAmount - discount;
            const gstAmount = (amountAfterDiscount * 18) / 100;
            payableAmount = amountAfterDiscount + gstAmount;

            console.log(payableAmount); // 1062
          }

          //--------------------------------------
          // CASHBACK
          //--------------------------------------

          if (coupon.type === "CASHBACK") {
            const gstAmount = (totalAmount * 18) / 100;
            payableAmount = totalAmount + gstAmount;

            cashback = (totalAmount * (coupon.percentage || 0)) / 100;

            if (coupon.maxDiscount && cashback > coupon.maxDiscount) {
              cashback = coupon.maxDiscount;
            }
          }
        }

        const receiptId = uuidv4();

        const order = await razorpay.orders.create({
          amount: Math.round(payableAmount * 100),
          currency: "INR",
          receipt: receiptId,

          notes: {
            bookingId: booking.id,
            serviceId: booking.serviceId,
            astrologerId: booking.astrologerId,
            userId,
            coins: amount,

            serviceType: "SERVICE",

            couponCode: coupon?.code || "",
            couponType: coupon?.type || "",

            discount: discount.toString(),
            cashback: cashback.toString(),
          },
        });

        //--------------------------------------
        // SAVE ORDER
        //--------------------------------------

        await prisma.servicePaymentOrder.create({
          data: {
            userId,
            bookingId: booking.id,
            razorpayOrderId: order.id,
            totalAmount,
            walletAmount: 0,
            payableAmount,
            status: "CREATED",
          },
        });

        return {
          success: true,
          orderId: order.id,
          currency: "INR",

          bookingId: booking.id,

          totalAmount,
          amount: payableAmount,
        };
      } catch (error) {
        console.error("createHealingOrder error:", error);

        throw new Error(error.message || "Failed to create healing order");
      }
    },

    // new astrologer
    // new astrologer
    createAstrologerApplication: async (_, { input }) => {
      try {
        if (!input.phoneNumber || !input.name) {
          throw new Error("Required fields missing");
        }

        const newApp = await prisma.astrologerApplication.create({
          data: {
            name: input.name,
            phoneNumber: input.phoneNumber,
            email: input.email,
            dob: input.dob ? new Date(input.dob) : null,
            gender: input.gender,
            languages: input.languages || [],
            problems: input.problems || [],
            skills: input.skills || [],
            experience: Number(input.experience) || 0,
            about: input.about || "",
            address: input.address || "",
            pincode: input.pincode || "",
          },
        });

        return newApp;
      } catch (error) {
        console.error("FULL ERROR:", error);
        throw error;
      }
    },

    logout: async (_, __, { user, res }) => {
      try {
        if (!user) throw new Error("Unauthorized");

        await prisma.user.update({
          where: { id: user.id },
          data: { refreshToken: null },
        });

        if (res?.setHeader) {
          res.setHeader("Set-Cookie", [
            cookie.serialize("accessToken", "", {
              httpOnly: true,
              expires: new Date(0),
              path: "/",
            }),
            cookie.serialize("refreshToken", "", {
              httpOnly: true,
              expires: new Date(0),
              path: "/",
            }),
          ]);
        }

        // Log logout
        await logEvent({ userId: user.id, action: "LOGOUT" });

        return true;
      } catch (error) {
        throw new Error(error.message || "Failed to logout");
      }
    },

    sendGift: async (_, { input }, context) => {
      try {
        if (!context.user) {
          throw new Error("Unauthorized");
        }

        const { astro_id, gift_id, giftname, giftprice, user_id } = input;

        const giftPrice = Number(giftprice);

        if (!astro_id || !gift_id || !user_id) {
          throw new Error("Missing required gift details");
        }

        if (!Number.isFinite(giftPrice) || giftPrice <= 0) {
          throw new Error("Invalid gift price");
        }

        const userWallet = await prisma.userWallet.findUnique({
          where: {
            userId: user_id,
          },
        });

        if (!userWallet) {
          throw new Error("User wallet not found");
        }

        // --------------------------------------------------
        // Check User Balance
        // --------------------------------------------------
        if (Number(userWallet.balanceCoins) < giftPrice) {
          throw new Error("Insufficient wallet balance");
        }

        // --------------------------------------------------
        // Fetch Astrologer Wallet
        // --------------------------------------------------
        const astrologerWallet = await prisma.astrologerWallet.findUnique({
          where: {
            astrologerId: astro_id,
          },
        });

        // if (!astrologerWallet) {
        //   throw new Error("Astrologer wallet not found");
        // }

        // --------------------------------------------------
        // Fetch Gift Commission
        // --------------------------------------------------
        const giftCommissionPricing = await prisma.astrologerPricing.findFirst({
          where: {
            astrologerId: astro_id,
            type: "GIFT_COMMISSION",
            isActive: true,
          },
          select: {
            commissionPercent: true,
          },
        });

        if (!giftCommissionPricing) {
          throw new Error(
            "Gift commission configuration not found for astrologer",
          );
        }

        const commissionPercent = Number(
          giftCommissionPricing.commissionPercent,
        );

        if (
          !Number.isFinite(commissionPercent) ||
          commissionPercent < 0 ||
          commissionPercent > 100
        ) {
          throw new Error("Invalid gift commission percentage");
        }

        // --------------------------------------------------
        // Calculate Astrologer Earning
        // --------------------------------------------------
        const astrologerEarning = Number(
          ((giftPrice * commissionPercent) / 100).toFixed(2),
        );

        const platformEarning = Number(
          (giftPrice - astrologerEarning).toFixed(2),
        );
        // --------------------------------------------------
        // Transaction
        // --------------------------------------------------
        const result = await prisma.$transaction(async (tx) => {
          // ------------------------------------------------
          // Debit User Wallet
          // ------------------------------------------------
          const updatedUserWallet = await tx.userWallet.update({
            where: {
              id: userWallet.id,
            },
            data: {
              balanceCoins: {
                decrement: giftPrice,
              },
            },
          });

          // ------------------------------------------------
          // Credit Astrologer Wallet
          // ONLY COMMISSION AMOUNT
          // ------------------------------------------------
          const updatedAstroWallet = await tx.astrologerWallet.update({
            where: {
              id: astrologerWallet.id,
            },
            data: {
              balanceCoins: {
                increment: astrologerEarning,
              },
            },
          });

          // ------------------------------------------------
          // Save Gift History
          // ------------------------------------------------
          await tx.giftHistory.create({
            data: {
              userId: user_id,
              astrologerId: astro_id,
              giftId: gift_id,
              giftName: giftname,
              giftPrice: giftPrice,
            },
          });

          // ------------------------------------------------
          // User Wallet Transaction
          // ------------------------------------------------
          await tx.walletTransaction.create({
            data: {
              userWalletId: userWallet.id,

              type: "DEBIT",

              coins: giftPrice,
              amount: giftPrice,

              description: `Gift Sent - ${giftname}`,
            },
          });

          // ------------------------------------------------
          // Astrologer Wallet Transaction
          // ------------------------------------------------
          await tx.walletTransaction.create({
            data: {
              astrologerWalletId: astrologerWallet.id,

              type: "CREDIT",

              coins: astrologerEarning,
              amount: astrologerEarning,

              description: `Gift Received - ${giftname}`,
            },
          });

          return {
            updatedUserWallet,
            updatedAstroWallet,
          };
        });

        return {
          success: true,
          message: "Gift sent successfully",

          userBalance: result.updatedUserWallet.balanceCoins,

          astrologerBalance: result.updatedAstroWallet.balanceCoins,

          giftPrice,

          commissionPercent,

          astrologerEarning,

          platformEarning,
        };
      } catch (error) {
        console.error("sendGift error:", error);

        throw new Error(error.message);
      }
    },
    followAstrologer: async (_, { astrologerId }, context) => {
      try {
        const { user } = context;

        if (!user) {
          throw new Error("Unauthorized");
        }

        const astrologer = await prisma.astrologer.findUnique({
          where: {
            id: astrologerId,
          },
        });
        if (!astrologer) {
          throw new Error("Astrologer not found");
        }

        const existingFollow = await prisma.astrologerFollow.findUnique({
          where: {
            userId_astrologerId: {
              userId: user.id,
              astrologerId,
            },
          },
        });

        if (existingFollow) {
          throw new Error("Already following this astrologer");
        }

        await prisma.astrologerFollow.create({
          data: {
            userId: user.id,
            astrologerId,
          },
        });

        return {
          success: true,
          message: "Astrologer followed successfully",
        };
      } catch (error) {
        throw new Error(error.message);
      }
    },
    unfollowAstrologer: async (_, { astrologerId }, context) => {
      try {
        const { user } = context;

        if (!user) {
          throw new Error("Unauthorized");
        }

        await prisma.astrologerFollow.delete({
          where: {
            userId_astrologerId: {
              userId: user.id,
              astrologerId,
            },
          },
        });

        return {
          success: true,
          message: "Astrologer unfollowed successfully",
        };
      } catch (error) {
        throw new Error(error.message);
      }
    },

    createServiceBooking: async (_, { input }) => {
      const service = await prisma.service.findUnique({
        where: { id: input.serviceId },
      });

      if (!service) {
        throw new Error("Service not found");
      }

      return prisma.serviceBooking.create({
        data: {
          ...input,
          amount: null,
        },
      });
    },
    updateBookingAstrologer: async (_, { bookingId, astrologerId }) => {
      // Check booking
      const booking = await prisma.serviceBooking.findUnique({
        where: {
          id: bookingId,
        },
      });

      if (!booking) {
        throw new Error("Booking not found");
      }

      // Check astrologer
      const astrologer = await prisma.astrologer.findUnique({
        where: {
          id: astrologerId,
        },
      });

      if (!astrologer) {
        throw new Error("Astrologer not found");
      }

      // Find service-astrologer mapping
      const mapping = await prisma.serviceAstrologer.findFirst({
        where: {
          serviceId: booking.serviceId,
          astrologerId,
        },
      });

      if (!mapping) {
        throw new Error(
          "Selected astrologer is not available for this service",
        );
      }

      // Update booking
      return prisma.serviceBooking.update({
        where: {
          id: bookingId,
        },
        data: {
          astrologerId,
          amount: mapping.price,
        },
        include: {
          astrologer: true,
          service: true,
        },
      });
    },

    confirmWalletBooking: async (
      _,
      { bookingId, astrologerId, walletAmount },
      { user },
    ) => {
      const result = await prisma.$transaction(async (tx) => {
        const booking = await tx.serviceBooking.findUnique({
          where: { id: bookingId },
        });

        if (!booking) {
          throw new Error("Booking not found");
        }

        const wallet = await tx.userWallet.findUnique({
          where: { userId: user.id },
        });

        if (!wallet || wallet.balanceCoins < walletAmount) {
          throw new Error("Insufficient wallet balance");
        }

        await tx.userWallet.update({
          where: { userId: user.id },
          data: {
            balanceCoins: {
              decrement: walletAmount,
            },
          },
        });

        const updatedBooking = await tx.serviceBooking.update({
          where: { id: bookingId },
          data: {
            astrologerId,
            bookingStatus: "COMPLETED", // or ASSIGNED as per your flow
            paymentStatus: "SUCCESS",
          },
          include: {
            astrologer: true,
            service: true,
          },
        });

        return updatedBooking;
      });

      return {
        success: true,
        message: "Booking confirmed successfully",
        booking: result,
      };
    },

    // startLive: async (_, { title }, { user }) => {
    //   try {
    //     if (!user) {
    //       throw new Error("Unauthorized");
    //     }

    //     let stream = await prisma.liveStream.findFirst({
    //       where: {
    //         astrologerId: user.id,
    //         status: "SCHEDULED",
    //       },
    //       orderBy: {
    //         scheduledAt: "asc",
    //       },
    //     });

    //     if (stream) {
    //       stream = await prisma.liveStream.update({
    //         where: {
    //           id: stream.id,
    //         },
    //         data: {
    //           status: "LIVE",
    //         },
    //       });
    //     } else {
    //       stream = await prisma.liveStream.create({
    //         data: {
    //           astrologerId: user.id,
    //           title,
    //           channelName: `astro-${user.id}`,
    //           status: "LIVE",
    //         },
    //       });
    //     }

    //     const uid = Math.floor(Math.random() * 100000);

    //     const token = generateRtcToken({
    //       channelName: stream.channelName,
    //       uid,
    //       role: "publisher",
    //     });

    //     return {
    //       token,
    //       uid,
    //       appId: process.env.AGORA_APP_ID || "3a1816ebf7bf47b094c7540e2cf2aac0",
    //       channelName: stream.channelName,
    //     };
    //   } catch (error) {
    //     console.error("startLive Error:", error);

    //     throw new Error(error.message || "Failed to start live");
    //   }
    // },

    sendLiveGift: async (_, { streamId, giftId, quantity }, { user }) => {
      try {
        console.log("========== sendLiveGift ==========");
        console.log("User ID:", user?.id);
        console.log("Stream ID:", streamId);
        console.log("Gift ID:", giftId);
        console.log("Quantity:", quantity);

        // =====================================================
        // 1. AUTHENTICATION AND INPUT VALIDATION
        // =====================================================

        if (!user?.id) {
          throw new Error("Unauthorized");
        }

        if (!prisma) {
          throw new Error("Prisma client is not initialized");
        }

        if (!Number.isInteger(quantity) || quantity < 1 || quantity > 100) {
          throw new Error("Gift quantity must be between 1 and 100");
        }

        if (!streamId || !giftId) {
          throw new Error("Stream ID and gift ID are required");
        }

        // =====================================================
        // 2. FETCH SENDER DETAILS
        // =====================================================

        const sender = await prisma.user.findUnique({
          where: {
            id: user.id,
          },
          select: {
            id: true,
            name: true,
            mobile: true,
            countryCode: true,
            profileImage: true,
          },
        });

        if (!sender) {
          throw new Error("Gift sender not found");
        }

        const senderName = (sender.name || "user")
          .trim()
          .toLowerCase()
          .normalize("NFKD")
          .replace(/[\u0300-\u036f]/g, "")
          .replace(/[^a-z0-9]+/g, "_")
          .replace(/^_+|_+$/g, "")
          .slice(0, 40);

        console.log("Gift sender details:", {
          senderId: sender.id,
          senderName,
        });

        // =====================================================
        // 3. VALIDATE THE LIVE STREAM
        // =====================================================

        const stream = await prisma.liveStream.findFirst({
          where: {
            id: streamId,
            status: "LIVE",
          },
        });

        if (!stream) {
          throw new Error("Live stream is not active");
        }

        if (stream.astrologerId === user.id) {
          throw new Error("Astrologers cannot send gifts to their own stream");
        }

        if (!stream.chatRoomId) {
          throw new Error("Live stream Chat room is not configured");
        }

        // =====================================================
        // 4. FETCH GIFT FROM THE Gift MODEL
        // =====================================================

        const gift = await prisma.gift.findFirst({
          where: {
            id: giftId,
            status: "active",
          },
          select: {
            id: true,
            name: true,
            amount: true,
            image: true,
            status: true,
          },
        });

        if (!gift) {
          throw new Error("Gift not found or inactive");
        }

        // Gift.amount replaces LiveGift.price.
        // Gift.image replaces LiveGift.icon.

        if (!Number.isSafeInteger(gift.amount) || gift.amount <= 0) {
          throw new Error("Invalid gift amount");
        }

        const totalCoins = gift.amount * quantity;

        if (!Number.isSafeInteger(totalCoins) || totalCoins <= 0) {
          throw new Error("Invalid total gift amount");
        }

        console.log("Gift details:", {
          giftId: gift.id,
          giftName: gift.name,
          giftAmount: gift.amount,
          giftImage: gift.image,
          quantity,
          totalCoins,
        });

        // =====================================================
        // 5. FETCH ASTROLOGER COMMISSION
        // =====================================================

        const commissionConfig = await prisma.astrologerPricing.findUnique({
          where: {
            astrologerId_type: {
              astrologerId: stream.astrologerId,
              type: "GIFT_COMMISSION",
            },
          },
        });

        const commissionPercent =
          commissionConfig?.isActive &&
          commissionConfig.commissionPercent != null
            ? commissionConfig.commissionPercent
            : 0;

        if (
          !Number.isFinite(commissionPercent) ||
          commissionPercent < 0 ||
          commissionPercent > 100
        ) {
          throw new Error("Invalid astrologer gift commission");
        }

        // Calculate astrologer earnings and platform commission.

        const astrologerCoins = Math.floor(
          (totalCoins * (100 - commissionPercent)) / 100,
        );

        const commissionCoins = totalCoins - astrologerCoins;

        console.log("Gift calculation:", {
          giftName: gift.name,
          quantity,
          totalCoins,
          commissionPercent,
          astrologerCoins,
          commissionCoins,
        });

        // =====================================================
        // 6. ATOMIC WALLET UPDATES AND TRANSACTION RECORDS
        // =====================================================

        const result = await prisma.$transaction(async (tx) => {
          // Create user wallet if it does not exist.

          await tx.userWallet.upsert({
            where: {
              userId: user.id,
            },
            create: {
              userId: user.id,
              balanceCoins: 0,
            },
            update: {},
          });

          // Create astrologer wallet if it does not exist.

          await tx.astrologerWallet.upsert({
            where: {
              astrologerId: stream.astrologerId,
            },
            create: {
              astrologerId: stream.astrologerId,
              balanceCoins: 0,
            },
            update: {},
          });

          // Debit the user's wallet only if sufficient coins exist.

          const debit = await tx.userWallet.updateMany({
            where: {
              userId: user.id,
              balanceCoins: {
                gte: totalCoins,
              },
            },
            data: {
              balanceCoins: {
                decrement: totalCoins,
              },
            },
          });

          if (debit.count !== 1) {
            throw new Error("Insufficient wallet balance");
          }

          // Fetch updated user wallet.

          const userWallet = await tx.userWallet.findUniqueOrThrow({
            where: {
              userId: user.id,
            },
          });

          // Credit astrologer wallet.

          await tx.astrologerWallet.update({
            where: {
              astrologerId: stream.astrologerId,
            },
            data: {
              balanceCoins: {
                increment: astrologerCoins,
              },
              totalEarned: {
                increment: astrologerCoins,
              },
              totalCommission: {
                increment: commissionCoins,
              },
            },
          });

          // Fetch updated astrologer wallet.

          const astrologerWallet = await tx.astrologerWallet.findUniqueOrThrow({
            where: {
              astrologerId: stream.astrologerId,
            },
          });

          // Record user wallet debit.

          await tx.walletTransaction.create({
            data: {
              userWalletId: userWallet.id,
              type: "DEBIT",
              coins: totalCoins,
              amount: totalCoins,
              updatedBalance: userWallet.balanceCoins,
              description: `Live gift: ${gift.name} x${quantity}`,
            },
          });

          // Record astrologer wallet credit.

          if (astrologerCoins > 0) {
            await tx.walletTransaction.create({
              data: {
                astrologerWalletId: astrologerWallet.id,
                type: "CREDIT",
                coins: astrologerCoins,
                amount: astrologerCoins,
                updatedBalance: astrologerWallet.balanceCoins,
                description: `Live gift earnings: ${gift.name} x${quantity}`,
              },
            });
          }

          // Record live gift transaction.
          //
          // IMPORTANT:
          // Verify that LiveGiftTransaction.giftId references
          // the Gift model in your Prisma schema.
          // If it still references LiveGift, update that relation
          // before using IDs from the Gift table.

          const giftTransaction = await tx.liveGiftTransaction.create({
            data: {
              streamId: stream.id,
              senderId: user.id,
              astrologerId: stream.astrologerId,
              giftId: gift.id,
              quantity,
              totalCoins,
              status: "SUCCESS",
            },
          });

          return {
            giftTransaction,
            userBalance: userWallet.balanceCoins,
            astrologerBalance: astrologerWallet.balanceCoins,
            totalCoins,
            astrologerCoins,
            commissionCoins,
          };
        });

        // =====================================================
        // 7. SEND AGORA CHAT GIFT NOTIFICATION
        // =====================================================

        // Notification failure must not roll back the gift.

        try {
          await sendAgoraChatRoomGiftNotification({
            chatRoomId: stream.chatRoomId,

            // Must match the username registered with Agora Chat.
            senderUsername: `user_${user.id}`,

            senderId: user.id,
            senderName,

            giftName: gift.name,

            // Gift.image replaces LiveGift.icon.
            icon: gift.image,

            quantity,
            totalCoins,
          });

          console.log("Agora gift notification sent successfully:", {
            senderName,
            giftName: gift.name,
            quantity,
            totalCoins,
          });
        } catch (error) {
          console.error("Agora gift notification failed:", {
            message: error.message,
            response: error.response?.data,
            senderName,
            chatRoomId: stream.chatRoomId,
          });
        }

        // =====================================================
        // 8. RETURN RESPONSE
        // =====================================================

        return {
          success: true,
          message: "Gift sent successfully",
          giftId: gift.id,
          giftName: gift.name,

          // Keep the existing response field for frontend compatibility.
          icon: gift.image,

          quantity,
          totalCoins,
          astrologerCoins: result.astrologerCoins,
          commissionCoins: result.commissionCoins,
          userBalance: result.userBalance,
          astrologerBalance: result.astrologerBalance,
          transactionId: result.giftTransaction.id,
        };
      } catch (error) {
        console.error("sendLiveGift failed:", error.message);
        throw error;
      }
    },
    leaveLive: async (_, { channelName }, context) => {
      try {
        // 1. Validate authentication
        const user = context.user;

        if (!user) {
          throw new Error("Unauthorized. Please log in.");
        }

        // 2. Validate channel name
        if (!channelName || !channelName.trim()) {
          throw new Error("Live channel name is required.");
        }

        // 3. Find the live stream
        const liveStream = await prisma.liveStream.findFirst({
          where: {
            channelName: channelName.trim(),
          },
          select: {
            id: true,
            channelName: true,
            status: true,
          },
        });

        if (!liveStream) {
          throw new Error("Live stream not found.");
        }

        // 4. Return success without ending the live stream.
        // The viewer's frontend must disconnect from Agora RTC and Chat.

        console.log(
          `User ${user.id} requested to leave live channel ${liveStream.channelName}`,
        );

        return {
          success: true,
          message: "You have left the live session successfully.",
          channelName: liveStream.channelName,
        };
      } catch (error) {
        console.error("Leave live error:", error.message);
        throw new Error(error.message || "Failed to leave live session.");
      }
    },

    softDeleteUser: async (_, __, context) => {
      try {
        if (!context?.user) {
          throw new Error("Unauthorized");
        }

        const userId = context.user.id;

        const user = await prisma.user.findUnique({
          where: {
            id: userId,
          },
          select: {
            id: true,
            isDeleted: true,
          },
        });

        if (!user) {
          throw new Error("User not found");
        }

        if (user.isDeleted) {
          throw new Error("Account deleted");
        }

        await prisma.user.update({
          where: {
            id: userId,
          },
          data: {
            isDeleted: true,
            isActive: false,
            refreshToken: null,
          },
        });

        return {
          success: true,
          message: "Account deleted successfully",
        };
      } catch (error) {
        console.error("softDeleteUser error:", error);

        throw new Error(error.message || "Failed to delete account");
      }
    },

    createPujaReview: async (_, { input }) => {
      const { pujaId, userId, userName, email, title, rating, comment, image } =
        input;

      if (!pujaId) {
        throw new GraphQLError("Puja ID is required.");
      }

      if (!userId) {
        throw new GraphQLError("User ID is required.");
      }

      if (!userName?.trim()) {
        throw new GraphQLError("Display name is required.");
      }

      if (!title?.trim()) {
        throw new GraphQLError("Review title is required.");
      }

      if (!comment?.trim()) {
        throw new GraphQLError("Review content is required.");
      }

      if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
        throw new GraphQLError("Rating must be between 1 and 5.");
      }

      const [puja, user] = await Promise.all([
        prisma.pujaService.findUnique({
          where: { id: pujaId },
          select: { id: true },
        }),
        prisma.user.findUnique({
          where: { id: userId },
          select: { id: true },
        }),
      ]);

      if (!puja) {
        throw new GraphQLError("Puja service not found.");
      }

      if (!user) {
        throw new GraphQLError("User not found.");
      }

      return prisma.pujaReview.create({
        data: {
          pujaId,
          userId,
          userName: userName.trim(),
          email: email?.trim() || null,
          title: title.trim(),
          rating,
          comment: comment.trim(),
          image: image?.trim() || null,
          status: "PENDING",
        },
      });
    },

    createPujaBooking: async (_, { input }, context) => {
      const user = context?.user;
      if (!user?.id) {
        throw new GraphQLError("Please login to book a puja.");
      }

      const { pujaId, quantity, mantraOptionId } = input;

      if (!pujaId) {
        throw new GraphQLError("Puja ID is required.");
      }

      if (!Number.isInteger(quantity) || quantity < 1 || quantity > 20) {
        throw new GraphQLError("Quantity must be between 1 and 20.");
      }

      // Verify the authenticated user exists in the database.
      const dbUser = await prisma.user.findUnique({
        where: { id: user.id },
        select: { id: true },
      });

      if (!dbUser) {
        throw new GraphQLError(
          "Authenticated user was not found in the database. Please log in again.",
        );
      }

      const puja = await prisma.pujaService.findUnique({
        where: { id: pujaId },
        include: {
          mantraOptions: {
            orderBy: { sortOrder: "asc" },
          },
        },
      });

      if (!puja) {
        throw new GraphQLError("Puja service not found.");
      }

      // Use the requested mantra, or default to the first sorted option.
      const selectedMantra = mantraOptionId
        ? puja.mantraOptions.find((option) => option.id === mantraOptionId)
        : (puja.mantraOptions[0] ?? null);

      if (!selectedMantra) {
        throw new GraphQLError(
          mantraOptionId
            ? "Selected mantra is not available for this puja."
            : "No mantra options are available for this puja.",
        );
      }

      // Price comes from the selected mantra, not puja.price.
      const unitPrice = Number(selectedMantra.offerPrice);

      if (!Number.isFinite(unitPrice) || unitPrice < 0) {
        throw new GraphQLError("Invalid selected mantra price.");
      }

      const totalAmount = unitPrice * quantity;

      return prisma.pujaBooking.create({
        data: {
          userId: dbUser.id,
          pujaId: puja.id,

          mantraOptionId: selectedMantra.id,
          mantraOptionName: selectedMantra.name,

          quantity,
          unitPrice,
          totalAmount,

          paymentStatus: "PENDING",
          bookingStatus: "PENDING",
        },
      });
    },

    createPujaOrder: async (_, { input }, context) => {
      try {
        // 1. Authenticate user
        if (!context.user?.id) {
          throw new Error("Unauthorized");
        }

        const userId = context.user.id;

        const bookingId = input?.bookingId?.trim();
        const couponCode = input?.couponCode?.trim() || "";

        if (!bookingId) {
          throw new Error("Booking ID is required");
        }

        // 2. Fetch booking belonging to the authenticated user
        const booking = await prisma.pujaBooking.findFirst({
          where: {
            id: bookingId,
            userId,
          },
          include: {
            puja: {
              select: {
                id: true,
                title: true,
              },
            },
          },
        });

        if (!booking) {
          throw new Error("Puja booking not found");
        }

        // 3. Validate payment status
        if (
          booking.paymentStatus === "SUCCESS" ||
          booking.paymentStatus === "PAID"
        ) {
          throw new Error("Puja booking is already paid");
        }

        // 4. Calculate the original amount from the database
        const totalAmount = Number(booking.totalAmount);

        if (!Number.isFinite(totalAmount) || totalAmount <= 0) {
          throw new Error("Invalid puja amount");
        }

        const GST_RATE = 18;

        let discount = 0;
        let cashback = 0;
        let coupon = null;

        // 5. Apply coupon if provided
        if (couponCode) {
          coupon = await prisma.coupon.findUnique({
            where: {
              code: couponCode,
            },
          });

          if (!coupon) {
            throw new Error("Invalid coupon code");
          }

          const now = new Date();

          if (!coupon.status) {
            throw new Error("Coupon is inactive");
          }

          if (!coupon.startDate || new Date(coupon.startDate) > now) {
            throw new Error("Coupon is not active yet");
          }

          if (!coupon.endDate || new Date(coupon.endDate) < now) {
            throw new Error("Coupon has expired");
          }

          if (
            coupon.redeemLimit != null &&
            coupon.usedCount >= coupon.redeemLimit
          ) {
            throw new Error("Coupon redemption limit reached");
          }

          if (
            coupon.minOrderAmount != null &&
            totalAmount < Number(coupon.minOrderAmount)
          ) {
            throw new Error(
              `Minimum order amount should be ₹${coupon.minOrderAmount}`,
            );
          }

          // 6. Calculate discount or cashback
          const percentage = Number(coupon.percentage ?? 0);

          if (
            !Number.isFinite(percentage) ||
            percentage < 0 ||
            percentage > 100
          ) {
            throw new Error("Invalid coupon percentage");
          }

          if (coupon.type === "DISCOUNT") {
            discount = (totalAmount * percentage) / 100;

            if (coupon.maxDiscount != null) {
              discount = Math.min(discount, Number(coupon.maxDiscount));
            }

            discount = Math.min(discount, totalAmount);
            discount = Number(discount.toFixed(2));
          } else if (coupon.type === "CASHBACK") {
            cashback = (totalAmount * percentage) / 100;

            if (coupon.maxDiscount != null) {
              cashback = Math.min(cashback, Number(coupon.maxDiscount));
            }

            cashback = Number(cashback.toFixed(2));
          } else {
            throw new Error("Unsupported coupon type");
          }
        }

        // 7. Calculate final payable amount
        const amountAfterDiscount = Math.max(0, totalAmount - discount);

        const gstAmount = Number(
          ((amountAfterDiscount * GST_RATE) / 100).toFixed(2),
        );

        const payableAmount = Number(
          (amountAfterDiscount + gstAmount).toFixed(2),
        );

        if (!Number.isFinite(payableAmount) || payableAmount <= 0) {
          throw new Error("Invalid payable amount");
        }

        // Razorpay expects the amount in paise.
        const razorpayAmount = Math.round(payableAmount * 100);

        // 8. Check for an existing order for this booking.
        // Reuse a CREATED order only when its payment amount and
        // coupon calculation match the current request.
        const existingOrder = await prisma.pujaPaymentOrder.findFirst({
          where: {
            bookingId: booking.id,
            userId,
            status: "CREATED",
          },
          orderBy: {
            createdAt: "desc",
          },
        });

        if (
          existingOrder &&
          Number(existingOrder.totalAmount) === totalAmount &&
          Number(existingOrder.discount) === discount &&
          Number(existingOrder.cashback) === cashback &&
          Number(existingOrder.payableAmount) === payableAmount &&
          (existingOrder.couponId ?? null) === (coupon?.id ?? null) &&
          existingOrder.razorpayOrderId
        ) {
          return {
            success: true,
            message: "Existing puja payment order retrieved",
            orderId: existingOrder.razorpayOrderId,
            currency: "INR",
            bookingId: booking.id,
            pujaTitle: booking.puja.title,
            totalAmount,
            amount: Math.round(Number(existingOrder.payableAmount) * 100),
          };
        }

        // 9. Create Razorpay order
        const receiptId = uuidv4();

        const razorpayOrder = await razorpay.orders.create({
          amount: razorpayAmount,
          currency: "INR",
          receipt: receiptId,
          notes: {
            bookingId: booking.id,
            pujaId: booking.pujaId,
            pujaTitle: booking.puja.title,
            userId,
            serviceType: "PUJA",
            couponCode: coupon?.code || "",
            couponType: coupon?.type || "",
            discount: discount.toString(),
            cashback: cashback.toString(),
            totalAmount: totalAmount.toString(),
            payableAmount: payableAmount.toString(),
            gstAmount: gstAmount.toString(),
          },
        });

        // 10. Save payment order in PostgreSQL
        const paymentOrder = await prisma.pujaPaymentOrder.create({
          data: {
            userId,
            bookingId: booking.id,
            razorpayOrderId: razorpayOrder.id,
            totalAmount,
            walletAmount: 0,
            payableAmount,
            couponId: coupon?.id ?? null,
            discount,
            cashback,
            status: "CREATED",
          },
        });

        console.log("Puja payment order created:", {
          paymentOrderId: paymentOrder.id,
          razorpayOrderId: razorpayOrder.id,
          bookingId: booking.id,
          totalAmount,
          discount,
          cashback,
          gstAmount,
          payableAmount,
        });

        // 11. Return response matching the GraphQL response type
        return {
          success: true,
          message: "Puja payment order created successfully",
          orderId: razorpayOrder.id,
          currency: "INR",
          bookingId: booking.id,
          pujaTitle: booking.puja.title,
          totalAmount,
          amount: razorpayAmount,
        };
      } catch (error) {
        console.error("createPujaOrder error:", error);

        throw new Error(error.message || "Failed to create puja payment order");
      }
    },

    verifyPujaCoupon: async (_, { input }, context) => {
      try {
        // =====================================================
        // 1. AUTHENTICATION
        // =====================================================
        if (!context.user) {
          throw new Error("Unauthorized: Please login to apply coupon");
        }

        const userId = context.user.id;
        const { bookingId, couponCode } = input;

        // =====================================================
        // 2. VALIDATE INPUT
        // =====================================================
        if (!bookingId) {
          throw new Error("Booking ID is required");
        }

        if (!couponCode || !couponCode.trim()) {
          throw new Error("Coupon code is required");
        }

        // =====================================================
        // 3. FETCH PUJA BOOKING
        // =====================================================
        const booking = await prisma.pujaBooking.findUnique({
          where: {
            id: bookingId,
          },
          include: {
            puja: true,
            user: false,
          },
        });

        if (!booking) {
          throw new Error("Puja booking not found");
        }

        // =====================================================
        // 4. VERIFY BOOKING OWNER
        // =====================================================
        if (booking.userId !== userId) {
          throw new Error(
            "You are not authorized to apply a coupon to this Puja booking",
          );
        }

        // =====================================================
        // 5. CHECK BOOKING PAYMENT STATUS
        // =====================================================
        if (
          booking.paymentStatus === "PAID" ||
          booking.bookingStatus === "COMPLETED"
        ) {
          throw new Error("Cannot apply a coupon to an already paid booking");
        }

        // =====================================================
        // 6. ORIGINAL PUJA AMOUNT
        // =====================================================
        const originalAmount = Number(booking.totalAmount || 0);

        if (!Number.isFinite(originalAmount) || originalAmount <= 0) {
          throw new Error("Invalid Puja booking amount");
        }

        // =====================================================
        // 7. FIND COUPON
        // =====================================================
        const normalizedCode = couponCode.trim().toUpperCase();

        const coupon = await prisma.coupon.findUnique({
          where: {
            code: normalizedCode,
          },
        });

        if (!coupon) {
          throw new Error("Invalid coupon code");
        }

        // =====================================================
        // 8. CHECK COUPON STATUS
        // =====================================================
        if (!coupon.status) {
          throw new Error("Coupon is currently inactive");
        }

        // =====================================================
        // 9. CHECK VISIBILITY
        // =====================================================
        if (coupon.visibility !== "VISIBLE") {
          throw new Error("Coupon is currently not available");
        }

        // =====================================================
        // 10. CHECK COUPON VALIDITY DATES
        // =====================================================
        const now = new Date();

        if (coupon.startDate && new Date(coupon.startDate) > now) {
          throw new Error(
            `Coupon is not active yet. Valid from ${new Date(
              coupon.startDate,
            ).toLocaleDateString()}`,
          );
        }

        if (coupon.endDate && new Date(coupon.endDate) < now) {
          throw new Error(
            `Coupon expired on ${new Date(
              coupon.endDate,
            ).toLocaleDateString()}`,
          );
        }

        // =====================================================
        // 11. CHECK PUJA APPLICABILITY
        // =====================================================
        const applicable = coupon.applicable?.trim().toLowerCase();

        const allowedApplicability = ["puja", "service", "services", "both"];

        if (applicable && !allowedApplicability.includes(applicable)) {
          throw new Error("This coupon is not applicable to Puja services");
        }

        // =====================================================
        // 12. CHECK GLOBAL REDEMPTION LIMIT
        // =====================================================
        if (
          coupon.redeemLimit !== null &&
          coupon.redeemLimit !== undefined &&
          Number(coupon.usedCount || 0) >= Number(coupon.redeemLimit)
        ) {
          throw new Error("Coupon redemption limit has been reached");
        }

        // =====================================================
        // 13. CHECK MINIMUM ORDER AMOUNT
        // =====================================================
        if (
          coupon.minOrderAmount !== null &&
          coupon.minOrderAmount !== undefined &&
          originalAmount < Number(coupon.minOrderAmount)
        ) {
          throw new Error(
            `Minimum order amount of ₹${coupon.minOrderAmount} is required for this coupon`,
          );
        }

        // =====================================================
        // 14. CHECK USER REDEMPTION
        // =====================================================
        const alreadyRedeemed = await prisma.couponRedemption.findFirst({
          where: {
            couponId: coupon.id,
            userId,
          },
        });

        if (alreadyRedeemed) {
          throw new Error("You have already used this coupon");
        }

        // =====================================================
        // 15. CALCULATE DISCOUNT AND CASHBACK
        // =====================================================
        let discount = 0;
        let cashback = 0;

        if (coupon.type === "DISCOUNT") {
          // Percentage discount
          if (coupon.percentage !== null && coupon.percentage !== undefined) {
            discount = (originalAmount * Number(coupon.percentage)) / 100;
          }

          // Flat discount takes precedence when configured,
          // matching your existing service resolver.
          if (coupon.flatAmount !== null && coupon.flatAmount !== undefined) {
            discount = Number(coupon.flatAmount);
          }

          // Apply maximum discount
          if (coupon.maxDiscount !== null && coupon.maxDiscount !== undefined) {
            discount = Math.min(discount, Number(coupon.maxDiscount));
          }

          // Discount cannot exceed original Puja amount
          discount = Math.min(discount, originalAmount);
        } else if (coupon.type === "CASHBACK") {
          cashback = (originalAmount * Number(coupon.percentage || 0)) / 100;

          // Apply maximum cashback
          if (coupon.maxDiscount !== null && coupon.maxDiscount !== undefined) {
            cashback = Math.min(cashback, Number(coupon.maxDiscount));
          }
        } else {
          throw new Error("Unsupported coupon type");
        }

        // =====================================================
        // 16. CALCULATE PRICE AFTER DISCOUNT
        // =====================================================
        const discountedPrice = Math.max(0, originalAmount - discount);

        // =====================================================
        // 17. CALCULATE GST
        // =====================================================
        // GST is calculated after discount.
        const gstAmount = (discountedPrice * 18) / 100;

        // =====================================================
        // 18. FINAL PAYABLE AMOUNT
        // =====================================================
        const payableAmount = discountedPrice + gstAmount;

        // =====================================================
        // 19. RESPONSE
        // =====================================================
        const roundMoney = (value) =>
          Math.round((value + Number.EPSILON) * 100) / 100;

        return {
          success: true,
          message: "Puja coupon verified successfully",

          coupon: {
            ...coupon,

            percentage:
              coupon.percentage !== null ? Number(coupon.percentage) : null,

            flatAmount:
              coupon.flatAmount !== null ? Number(coupon.flatAmount) : null,

            maxDiscount:
              coupon.maxDiscount !== null ? Number(coupon.maxDiscount) : null,

            minOrderAmount:
              coupon.minOrderAmount !== null
                ? Number(coupon.minOrderAmount)
                : null,
          },

          originalAmount: roundMoney(originalAmount),
          discount: roundMoney(discount),
          discountedPrice: roundMoney(discountedPrice),
          gstAmount: roundMoney(gstAmount),
          cashback: roundMoney(cashback),
          payableAmount: roundMoney(payableAmount),
        };
      } catch (error) {
        console.error("Puja coupon verification error:", error);

        return {
          success: false,
          message: error.message || "Failed to verify Puja coupon",
          coupon: null,
          originalAmount: 0,
          discount: 0,
          discountedPrice: 0,
          gstAmount: 0,
          cashback: 0,
          payableAmount: 0,
        };
      }
    },

    // ======================================================
    // CREATE LIVE INTERACTION REQUEST
    // ======================================================

    createLiveInteractionRequest: async (
      _,
      { liveStreamId, interactionType },
      { user },
    ) => {
      try {
        if (!user?.id) {
          throw new Error("Unauthorized");
        }

        if (!liveStreamId) {
          throw new Error("Live stream ID is required");
        }

        if (!["AUDIO", "VIDEO"].includes(interactionType)) {
          throw new Error("Interaction type must be AUDIO or VIDEO");
        }

        const stream = await prisma.liveStream.findFirst({
          where: {
            id: liveStreamId,
            status: "LIVE",
            isDeleted: false,
          },
          select: {
            id: true,
            astrologerId: true,
          },
        });

        if (!stream) {
          throw new Error("Live stream is not active");
        }

        // Get the UID assigned by joinLive.
        const viewerSession = await prisma.liveViewerSession.findUnique({
          where: {
            liveStreamId_userId: {
              liveStreamId,
              userId: user.id,
            },
          },
        });

        if (!viewerSession || viewerSession.expiresAt <= new Date()) {
          throw new Error(
            "Your live viewer session has expired. Please rejoin the live stream.",
          );
        }

        const request = await prisma.$transaction(
          async (tx) => {
            // Only one pending/accepted interaction per stream.
            const activeRequest = await tx.liveInteractionRequest.findFirst({
              where: {
                liveStreamId,
                status: {
                  in: ["PENDING", "ACCEPTED"],
                },
              },
            });

            if (activeRequest) {
              throw new Error(
                activeRequest.status === "ACCEPTED"
                  ? "Another viewer is currently interacting with the astrologer"
                  : "An interaction request is already pending",
              );
            }

            return tx.liveInteractionRequest.create({
              data: {
                liveStreamId,
                userId: user.id,
                astrologerId: stream.astrologerId,
                agoraUid: viewerSession.agoraUid,
                interactionType,
                status: "PENDING",
              },
            });
          },
          {
            isolationLevel: "Serializable",
          },
        );

        return request;
      } catch (error) {
        console.error("createLiveInteractionRequest failed:", error.message);

        throw new Error(error.message || "Unable to request interaction");
      }
    },

    // ======================================================
    // ASTROLOGER ACCEPT / REJECT REQUEST
    // ======================================================

    respondLiveInteractionRequest: async (
      _,
      { requestId, accept },
      { astrologer },
    ) => {
      try {
        if (!astrologer?.id) {
          throw new Error("Unauthorized: Astrologer login required");
        }

        if (!requestId) {
          throw new Error("Interaction request ID is required");
        }
        console.log("comming respondLiveInteractionRequest");
        const result = await prisma.$transaction(
          async (tx) => {
            const request = await tx.liveInteractionRequest.findUnique({
              where: {
                id: requestId,
              },
            });

            if (!request) {
              throw new Error("Interaction request not found");
            }

            if (request.astrologerId !== astrologer.id) {
              throw new Error(
                "You are not authorized to respond to this request",
              );
            }

            if (request.status !== "PENDING") {
              throw new Error(`Request is already ${request.status}`);
            }

            const stream = await tx.liveStream.findFirst({
              where: {
                id: request.liveStreamId,
                astrologerId: astrologer.id,
                status: "LIVE",
                isDeleted: false,
              },
            });

            if (!stream) {
              throw new Error("Live stream has ended");
            }

            if (accept) {
              const activeRequest = await tx.liveInteractionRequest.findFirst({
                where: {
                  liveStreamId: request.liveStreamId,
                  status: "ACCEPTED",
                  id: {
                    not: request.id,
                  },
                },
              });

              if (activeRequest) {
                throw new Error("Another viewer is already interacting");
              }
            }

            return tx.liveInteractionRequest.update({
              where: {
                id: request.id,
              },
              data: accept
                ? {
                    status: "ACCEPTED",
                    acceptedAt: new Date(),
                  }
                : {
                    status: "REJECTED",
                  },
            });
          },
          {
            isolationLevel: "Serializable",
          },
        );

        return result;
      } catch (error) {
        console.error("respondLiveInteractionRequest failed:", error.message);

        throw new Error(
          error.message || "Unable to respond to interaction request",
        );
      }
    },

    // ======================================================
    // END OR CANCEL INTERACTION
    // ======================================================

    endLiveInteraction: async (_, { requestId }, { user, astrologer }) => {
      console.log("Calling endLiveInteraction");

      try {
        // =====================================================
        // 1. Authentication and validation
        // =====================================================

        if (!user?.id && !astrologer?.id) {
          throw new Error("Unauthorized");
        }

        if (!requestId) {
          throw new Error("Interaction request ID is required");
        }

        console.log("Ending live interaction:", {
          requestId,
          userId: user?.id,
          astrologerId: astrologer?.id,
        });

        // =====================================================
        // 2. Execute everything inside one transaction
        // =====================================================

        return await prisma.$transaction(async (tx) => {
          const request = await tx.liveInteractionRequest.findUnique({
            where: {
              id: requestId,
            },
          });

          if (!request) {
            throw new Error("Interaction request not found");
          }

          const isViewer = user?.id && request.userId === user.id;

          const isAstrologer =
            astrologer?.id && request.astrologerId === astrologer.id;

          if (!isViewer && !isAstrologer) {
            throw new Error("You are not authorized to end this interaction");
          }

          // =====================================================
          // 3. Handle pending request cancellation
          // =====================================================

          if (request.status === "PENDING") {
            if (!isViewer) {
              throw new Error("Only the viewer can cancel a pending request");
            }

            const cancelled = await tx.liveInteractionRequest.updateMany({
              where: {
                id: requestId,
                status: "PENDING",
              },
              data: {
                status: "CANCELLED",
                endedAt: new Date(),
              },
            });

            if (cancelled.count === 0) {
              throw new Error("Request has already been processed");
            }

            return tx.liveInteractionRequest.findUnique({
              where: {
                id: requestId,
              },
            });
          }

          // =====================================================
          // 4. Only accepted interactions can be billed
          // =====================================================

          if (request.status !== "ACCEPTED") {
            throw new Error(
              `Cannot end interaction with status ${request.status}`,
            );
          }

          const endedAt = new Date();

          if (!request.startedAt) {
            throw new Error(
              "Interaction start time not found. Cannot calculate billing.",
            );
          }

          // =====================================================
          // 5. Calculate actual call duration
          // =====================================================

          const durationSeconds = Math.max(
            0,
            Math.floor(
              (endedAt.getTime() - new Date(request.startedAt).getTime()) /
                1000,
            ),
          );

          const completeMinutes = Math.floor(durationSeconds / 60);

          const remainingSeconds = durationSeconds % 60;

          const billableMinutes =
            completeMinutes + (remainingSeconds >= 30 ? 1 : 0);

          console.log("Interaction duration:", {
            durationSeconds,
            completeMinutes,
            remainingSeconds,
            billableMinutes,
          });

          // =====================================================
          // 6. Determine interaction type
          // =====================================================

          const interactionType = String(
            request.interactionType || "",
          ).toUpperCase();

          if (!["AUDIO", "VIDEO"].includes(interactionType)) {
            throw new Error(`Invalid interaction type: ${interactionType}`);
          }

          // =====================================================
          // 7. Fetch astrologer pricing
          // =====================================================

          const pricing = await tx.astrologerPricing.findFirst({
            where: {
              astrologerId: request.astrologerId,
              type: interactionType,
              isActive: true,
            },
          });

          if (!pricing) {
            throw new Error(
              `${interactionType} call pricing is not configured`,
            );
          }

          // Use offerPrice when available, otherwise regular price.

          const pricePerMinute = Number(pricing.offerPrice ?? pricing.price);

          const ratePerMin = pricePerMinute;

          if (!Number.isFinite(pricePerMinute) || pricePerMinute < 0) {
            throw new Error("Invalid call pricing configuration");
          }

          // =====================================================
          // 8. Calculate total deduction
          // =====================================================

          const totalCoins = Number(
            (billableMinutes * pricePerMinute).toFixed(2),
          );

          const totalDeducted = totalCoins;

          // =====================================================
          // 9. Calculate Dhwani and astrologer earnings
          // =====================================================

          const commissionPercent = Number(pricing.commissionPercent ?? 0);

          if (
            !Number.isFinite(commissionPercent) ||
            commissionPercent < 0 ||
            commissionPercent > 100
          ) {
            throw new Error("Invalid commission configuration");
          }

          // DhwaniAstro platform commission

          const astrologerEarning = Number(
            ((totalDeducted * commissionPercent) / 100).toFixed(2),
          );

          // Astrologer's net earning

          const platformEarning = Number(
            (totalDeducted - astrologerEarning).toFixed(2),
          );

          console.log("Interaction billing calculation:", {
            interactionType,
            ratePerMin,
            billableMinutes,
            totalDeducted,
            commissionPercent,
            platformEarning,
            astrologerEarning,
          });

          // =====================================================
          // 10. Deduct user wallet
          // =====================================================

          if (totalDeducted > 0) {
            let userWallet = await tx.userWallet.findUnique({
              where: {
                userId: request.userId,
              },
            });

            if (!userWallet) {
              userWallet = await tx.userWallet.create({
                data: {
                  userId: request.userId,
                  balanceCoins: 0,
                  lockedCoins: 0,
                },
              });
            }

            const balanceCoins = Number(userWallet.balanceCoins || 0);

            const lockedCoins = Number(userWallet.lockedCoins || 0);

            const availableBalance = Number(
              (balanceCoins - lockedCoins).toFixed(2),
            );

            if (availableBalance < totalDeducted) {
              throw new Error(
                `Insufficient wallet balance. Required: ${totalDeducted} coins, Available: ${availableBalance} coins`,
              );
            }

            // Conditional update protects against concurrent deductions.

            const debitResult = await tx.userWallet.updateMany({
              where: {
                id: userWallet.id,
                balanceCoins: {
                  gte: totalDeducted + lockedCoins,
                },
                lockedCoins: lockedCoins,
              },
              data: {
                balanceCoins: {
                  decrement: totalDeducted,
                },
              },
            });

            if (debitResult.count === 0) {
              throw new Error("Wallet balance changed. Please try again.");
            }

            const updatedUserWallet = await tx.userWallet.findUnique({
              where: {
                id: userWallet.id,
              },
            });

            // =====================================================
            // 11. Create user DEBIT transaction
            // =====================================================

            await tx.walletTransaction.create({
              data: {
                userWalletId: userWallet.id,
                type: "DEBIT",
                coins: totalDeducted,
                amount: totalDeducted,
                updatedBalance: updatedUserWallet.balanceCoins,
                description: `${interactionType} live interaction`,
              },
            });

            // =====================================================
            // 12. Credit astrologer wallet
            // =====================================================

            const astrologerWallet = await tx.astrologerWallet.upsert({
              where: {
                astrologerId: request.astrologerId,
              },

              create: {
                astrologerId: request.astrologerId,
                balanceCoins: astrologerEarning,
                totalEarned: astrologerEarning,
                totalCommission: platformEarning,
              },

              update: {
                balanceCoins: {
                  increment: astrologerEarning,
                },
                totalEarned: {
                  increment: astrologerEarning,
                },
                totalCommission: {
                  increment: platformEarning,
                },
              },
            });

            // =====================================================
            // 13. Create astrologer CREDIT transaction
            // =====================================================

            if (astrologerEarning > 0) {
              await tx.walletTransaction.create({
                data: {
                  astrologerWalletId: astrologerWallet.id,
                  type: "CREDIT",
                  coins: astrologerEarning,
                  amount: astrologerEarning,
                  updatedBalance: astrologerWallet.balanceCoins,
                  description: `${interactionType} live interaction`,
                },
              });
            }
          }

          // =====================================================
          // 14. Mark interaction ENDED and save report details
          // =====================================================

          // Conditional update prevents two simultaneous end requests
          // from charging the same interaction twice.

          const endedResult = await tx.liveInteractionRequest.updateMany({
            where: {
              id: requestId,
              status: "ACCEPTED",
            },

            data: {
              status: "ENDED",

              endedAt,

              // Actual call duration
              durationSeconds,

              // Number of billable minutes
              billableMinutes,

              // Total coins deducted from user
              chargedCoins: totalDeducted,

              // Historical billing rate
              ratePerMin,

              // DhwaniAstro commission
              dhwaniEarned: platformEarning,

              // Astrologer's net earning
              astrologerEarned: astrologerEarning,
            },
          });

          if (endedResult.count === 0) {
            throw new Error("Interaction has already been ended or processed");
          }

          // =====================================================
          // 15. Return updated interaction
          // =====================================================

          const updatedInteraction = await tx.liveInteractionRequest.findUnique(
            {
              where: {
                id: requestId,
              },
            },
          );

          console.log("Live interaction ended successfully:", {
            requestId,
            durationSeconds,
            billableMinutes,
            ratePerMin,
            chargedCoins: totalDeducted,
            dhwaniEarned: platformEarning,
            astrologerEarned: astrologerEarning,
          });

          return updatedInteraction;
        });
      } catch (error) {
        console.error("endLiveInteraction failed:", error);

        throw new Error(error.message || "Unable to end interaction");
      }
    },

    respondLiveInteractionRequest: async (
      _,
      { requestId, accept },
      { astrologer },
    ) => {
      try {
        // 1. Validate astrologer authentication
        if (!astrologer?.id) {
          throw new Error("Unauthorized: Astrologer login required");
        }

        if (!requestId) {
          throw new Error("Interaction request ID is required");
        }

        // 2. Fetch interaction request
        const request = await prisma.liveInteractionRequest.findUnique({
          where: {
            id: requestId,
          },
        });

        if (!request) {
          throw new Error("Interaction request not found");
        }

        // 3. Verify request belongs to this astrologer
        if (request.astrologerId !== astrologer.id) {
          throw new Error("You are not authorized to respond to this request");
        }

        // 4. Only pending requests can be accepted/rejected
        if (request.status !== "PENDING") {
          throw new Error(
            `Cannot respond to this request. Current status: ${request.status}`,
          );
        }

        // 5. Verify live stream is still active
        const stream = await prisma.liveStream.findFirst({
          where: {
            id: request.liveStreamId,
            astrologerId: astrologer.id,
            status: "LIVE",
            isDeleted: false,
          },
        });

        if (!stream) {
          throw new Error("Live stream has ended or is unavailable");
        }

        // 6. If accepting, ensure no other guest is interacting
        if (accept) {
          const activeInteraction =
            await prisma.liveInteractionRequest.findFirst({
              where: {
                liveStreamId: request.liveStreamId,
                status: "ACCEPTED",
                id: {
                  not: request.id,
                },
              },
            });

          if (activeInteraction) {
            throw new Error("Another viewer is already interacting with you");
          }
        }

        // 7. Update request status
        const updatedRequest = await prisma.liveInteractionRequest.updateMany({
          where: {
            id: requestId,
            astrologerId: astrologer.id,
            status: "PENDING",
          },
          data: accept
            ? {
                status: "ACCEPTED",
                acceptedAt: new Date(),
              }
            : {
                status: "REJECTED",
              },
        });

        if (updatedRequest.count === 0) {
          throw new Error("This request has already been processed");
        }

        // 8. Return updated request
        return prisma.liveInteractionRequest.findUnique({
          where: {
            id: requestId,
          },
        });
      } catch (error) {
        console.error("respondLiveInteractionRequest Error:", error.message);

        throw new Error(
          error.message || "Failed to respond to interaction request",
        );
      }
    },

    startLiveInteraction: async (_, { requestId }, { user, astrologer }) => {
      try {
        if (!user?.id && !astrologer?.id) {
          throw new Error("Unauthorized");
        }

        if (!requestId) {
          throw new Error("Interaction request ID is required");
        }

        return await prisma.$transaction(async (tx) => {
          const request = await tx.liveInteractionRequest.findUnique({
            where: { id: requestId },
          });

          if (!request) {
            throw new Error("Interaction request not found");
          }

          const isViewer = user?.id && request.userId === user.id;

          const isAstrologer =
            astrologer?.id && request.astrologerId === astrologer.id;

          if (!isViewer && !isAstrologer) {
            throw new Error("You are not authorized to start this interaction");
          }

          if (request.status !== "ACCEPTED") {
            throw new Error("Only accepted interactions can be started");
          }

          // Do not reset the timer if this mutation is called again.
          if (request.startedAt) {
            return request;
          }

          const startedAt = new Date();

          const result = await tx.liveInteractionRequest.updateMany({
            where: {
              id: requestId,
              status: "ACCEPTED",
              startedAt: null,
            },
            data: {
              startedAt,
            },
          });

          if (result.count === 0) {
            const latestRequest = await tx.liveInteractionRequest.findUnique({
              where: { id: requestId },
            });

            if (latestRequest?.startedAt) {
              return latestRequest;
            }

            throw new Error("Unable to start live interaction");
          }

          return tx.liveInteractionRequest.findUnique({
            where: { id: requestId },
          });
        });
      } catch (error) {
        console.error("startLiveInteraction failed:", error.message);
        throw new Error(error.message || "Unable to start interaction");
      }
    },

    createHealingEnquiry: async (_, { input }) => {
      if (!prisma) {
        throw new Error("Prisma client not found");
      }

      console.log("Healing Enquiry Input:", input);

      const enquiry = await prisma.healingEnquiry.create({
        data: {
          name: input.name.trim(),
          phone: input.phone.trim(),
          dob: input.dob,
          gender: input.gender,
          concern: input.concern?.trim() || null,
          tag: "ENQUIRY",
        },
      });

      console.log("Saved Healing Enquiry:", enquiry);

      return enquiry;
    },
    // =====================================================
    // CREATE KUNDALI BOOKING
    // =====================================================

    createKundaliBooking: async (_, { input }, context) => {
      try {
        // =====================================================
        // 1. AUTHENTICATION
        // =====================================================

        const user = context?.user;

        if (!user?.id) {
          throw new GraphQLError("Please login to download Kundali report");
        }

        // =====================================================
        // 2. VALIDATE INPUT
        // =====================================================

        if (!input?.kundaliProductId) {
          throw new GraphQLError("Kundali product ID is required");
        }

        validateKundaliBirthDetails(input);

        // =====================================================
        // 3. VERIFY AUTHENTICATED USER
        // =====================================================

        const dbUser = await prisma.user.findUnique({
          where: {
            id: user.id,
          },
          select: {
            id: true,
          },
        });

        if (!dbUser) {
          throw new GraphQLError("Authenticated user not found");
        }

        // =====================================================
        // 4. FETCH KUNDALI PRODUCT
        // =====================================================

        const product = await prisma.kundaliProduct.findFirst({
          where: {
            id: input.kundaliProductId,
            isActive: true,
          },
        });

        if (!product) {
          throw new GraphQLError("Kundali product not found or inactive");
        }

        // =====================================================
        // 5. VALIDATE REPORT YEAR
        // =====================================================

        const productCode = String(product.code || "")
          .trim()
          .toUpperCase();

        const isVarshaphal = ["VARSHAPHAL"].includes(productCode);

        let reportYear = null;

        if (isVarshaphal) {
          if (input.reportYear == null) {
            throw new GraphQLError(
              "Report year is required for Varshaphal report",
            );
          }

          if (
            !Number.isInteger(input.reportYear) ||
            input.reportYear < 1900 ||
            input.reportYear > 2100
          ) {
            throw new GraphQLError("Invalid report year");
          }

          reportYear = input.reportYear;
        }

        // =====================================================
        // 6. FETCH PRODUCT PRICE FROM DATABASE
        // =====================================================

        const amount = Number(product.price);

        if (!Number.isFinite(amount) || amount <= 0) {
          throw new GraphQLError("Invalid Kundali product price");
        }

        kundaliAmountToPaise(amount);

        // =====================================================
        // 7. CREATE KUNDALI BOOKING
        // =====================================================

        const booking = await prisma.kundaliBooking.create({
          data: {
            userId: dbUser.id,

            kundaliProductId: product.id,

            // Birth details

            name: input.name.trim(),

            gender: input.gender?.trim() || null,

            dob: input.dob,

            tob: input.tob,

            pob: input.pob.trim(),

            latitude: input.latitude,

            longitude: input.longitude,

            timezone: input.timezone.trim(),

            language: input.language || "en",

            // Product snapshot

            productName: product.name,

            productCode: product.code,

            // Report year

            reportYear,

            // Original product amount

            amount,

            // Default statuses

            paymentStatus: "PENDING",

            reportStatus: "PENDING",
          },
        });

        console.log("Kundali booking created:", {
          bookingId: booking.id,
          userId: booking.userId,
          productCode: booking.productCode,
          reportYear: booking.reportYear,
          amount,
        });

        // =====================================================
        // 8. RETURN RESPONSE
        // =====================================================

        return formatKundaliBooking(booking);
      } catch (error) {
        console.error("createKundaliBooking error:", error);

        throw new Error(error.message || "Failed to create Kundali booking");
      }
    },

    createDownloadReportOrder: async (_, { input }, context) => {
      let lockKey = null;
      let lockToken = null;
      let lockAcquired = false;

      try {
        // =====================================================
        // 1. AUTHENTICATE USER
        // =====================================================

        if (!context.user?.id) {
          throw new Error("Unauthorized");
        }

        const userId = context.user.id;

        const bookingId = input?.bookingId?.trim();

        const couponCode = input?.couponCode?.trim().toUpperCase() || "";

        if (!bookingId) {
          throw new Error("Booking ID is required");
        }

        // =====================================================
        // 2. PREVENT CONCURRENT PAYMENT ORDER CREATION
        // =====================================================

        lockKey = `kundali:payment:lock:${bookingId}`;

        lockToken = uuidv4();

        const lock = await redis.set(lockKey, lockToken, "EX", 120, "NX");

        if (lock !== "OK") {
          throw new Error(
            "Payment order is being processed. Please try again.",
          );
        }

        lockAcquired = true;

        // =====================================================
        // 3. FETCH KUNDALI BOOKING
        // =====================================================

        const booking = await prisma.kundaliBooking.findFirst({
          where: {
            id: bookingId,
            userId,
          },
        });

        if (!booking) {
          throw new Error("Kundali booking not found");
        }

        // =====================================================
        // 4. VALIDATE PAYMENT STATUS
        // =====================================================

        if (booking.paymentStatus === "SUCCESS") {
          throw new Error("Kundali booking is already paid");
        }

        const paidOrder = await prisma.kundaliPaymentOrder.findFirst({
          where: {
            bookingId: booking.id,
            userId,
            status: "PAID",
          },
          select: {
            id: true,
          },
        });

        if (paidOrder) {
          throw new Error(
            "Payment has already been completed for this booking",
          );
        }

        // =====================================================
        // 5. CALCULATE ORIGINAL AMOUNT FROM DATABASE
        // =====================================================

        const totalAmount = Number(booking.amount);

        if (!Number.isFinite(totalAmount) || totalAmount <= 0) {
          throw new Error("Invalid Kundali booking amount");
        }

        const totalAmountPaise = kundaliAmountToPaise(totalAmount);

        const GST_RATE = 18;

        let coupon = null;
        let discount = 0;
        let cashback = 0;

        // =====================================================
        // 6. VALIDATE COUPON
        // =====================================================

        if (couponCode) {
          coupon = await prisma.coupon.findUnique({
            where: {
              code: couponCode,
            },
          });

          if (!coupon) {
            throw new Error("Invalid coupon code");
          }

          // -------------------------------------------------
          // CHECK COUPON STATUS
          // -------------------------------------------------

          if (!coupon.status) {
            throw new Error("Coupon is currently inactive");
          }

          // -------------------------------------------------
          // CHECK COUPON VISIBILITY
          // -------------------------------------------------

          if (coupon.visibility !== "VISIBLE") {
            throw new Error("Coupon is currently not available");
          }

          // -------------------------------------------------
          // CHECK COUPON VALIDITY DATES
          // -------------------------------------------------

          const now = new Date();

          if (coupon.startDate && new Date(coupon.startDate) > now) {
            throw new Error("Coupon is not active yet");
          }

          if (coupon.endDate && new Date(coupon.endDate) < now) {
            throw new Error("Coupon has expired");
          }

          // -------------------------------------------------
          // CHECK KUNDALI REPORT APPLICABILITY
          // -------------------------------------------------

          const applicable = String(coupon.applicable || "")
            .trim()
            .toLowerCase();

          const allowedApplicability = ["kundali-report"];

          if (!allowedApplicability.includes(applicable)) {
            throw new Error("This coupon is not applicable to Kundali reports");
          }

          // -------------------------------------------------
          // CHECK GLOBAL REDEMPTION LIMIT
          // -------------------------------------------------

          if (
            coupon.redeemLimit != null &&
            Number(coupon.usedCount || 0) >= Number(coupon.redeemLimit)
          ) {
            throw new Error("Coupon redemption limit has been reached");
          }

          // -------------------------------------------------
          // CHECK MINIMUM ORDER AMOUNT
          // -------------------------------------------------

          if (
            coupon.minOrderAmount != null &&
            totalAmount < Number(coupon.minOrderAmount)
          ) {
            throw new Error(
              `Minimum order amount of ₹${coupon.minOrderAmount} is required for this coupon`,
            );
          }

          // -------------------------------------------------
          // CHECK USER COUPON REDEMPTION
          // -------------------------------------------------

          const alreadyRedeemed = await prisma.couponRedemption.findFirst({
            where: {
              couponId: coupon.id,
              userId,
            },
          });

          if (alreadyRedeemed) {
            throw new Error("You have already used this coupon");
          }

          // -------------------------------------------------
          // VALIDATE COUPON CONFIGURATION
          // -------------------------------------------------

          const percentage = Number(coupon.percentage ?? 0);

          const flatAmount =
            coupon.flatAmount != null ? Number(coupon.flatAmount) : null;

          const maxDiscount =
            coupon.maxDiscount != null ? Number(coupon.maxDiscount) : null;

          if (
            !Number.isFinite(percentage) ||
            percentage < 0 ||
            percentage > 100
          ) {
            throw new Error("Invalid coupon percentage");
          }

          if (
            flatAmount != null &&
            (!Number.isFinite(flatAmount) || flatAmount < 0)
          ) {
            throw new Error("Invalid coupon flat amount");
          }

          if (
            maxDiscount != null &&
            (!Number.isFinite(maxDiscount) || maxDiscount < 0)
          ) {
            throw new Error("Invalid maximum discount");
          }

          // =================================================
          // 7. CALCULATE DISCOUNT OR CASHBACK
          // =================================================

          if (coupon.type === "DISCOUNT") {
            // Percentage discount

            discount = (totalAmount * percentage) / 100;

            // Flat discount takes precedence

            if (flatAmount != null) {
              discount = flatAmount;
            }

            // Apply maximum discount

            if (maxDiscount != null) {
              discount = Math.min(discount, maxDiscount);
            }

            // Discount cannot exceed original amount

            discount = Math.min(discount, totalAmount);
          } else if (coupon.type === "CASHBACK") {
            // Cashback does not reduce the payable amount

            cashback = (totalAmount * percentage) / 100;

            // Apply maximum cashback

            if (maxDiscount != null) {
              cashback = Math.min(cashback, maxDiscount);
            }

            cashback = Math.min(cashback, totalAmount);
          } else {
            throw new Error("Unsupported coupon type");
          }
        }

        // =====================================================
        // 8. CONVERT DISCOUNT AND CASHBACK INTO PAISE
        // =====================================================

        const discountPaise = Math.round(discount * 100);

        const cashbackPaise = Math.round(cashback * 100);

        discount = discountPaise / 100;

        cashback = cashbackPaise / 100;

        // =====================================================
        // 9. CALCULATE PRICE AFTER DISCOUNT
        // =====================================================

        const discountedPricePaise = Math.max(
          0,
          totalAmountPaise - discountPaise,
        );

        const discountedPrice = discountedPricePaise / 100;

        // =====================================================
        // 10. CALCULATE GST AFTER DISCOUNT
        // =====================================================

        const gstAmountPaise = Math.round(
          (discountedPricePaise * GST_RATE) / 100,
        );

        const gstAmount = gstAmountPaise / 100;

        // =====================================================
        // 11. CALCULATE FINAL PAYABLE AMOUNT
        // =====================================================

        const razorpayAmount = discountedPricePaise + gstAmountPaise;

        const payableAmount = razorpayAmount / 100;

        if (razorpayAmount <= 0) {
          throw new Error(
            "This coupon requires a free booking flow, which is not currently supported",
          );
        }

        kundaliAmountToPaise(payableAmount);

        console.log("Kundali payment calculation:", {
          bookingId: booking.id,
          couponCode: coupon?.code ?? null,
          couponType: coupon?.type ?? null,
          totalAmount,
          discount,
          cashback,
          discountedPrice,
          gstAmount,
          payableAmount,
          razorpayAmount,
        });

        // =====================================================
        // 12. PREPARE COMMON RESPONSE
        // =====================================================

        const buildOrderResponse = (paymentOrder, message) => ({
          success: true,

          message,

          orderId: paymentOrder.razorpayOrderId,

          paymentOrderId: paymentOrder.id,

          currency: paymentOrder.currency,

          bookingId: booking.id,

          kundaliProductId: booking.kundaliProductId,

          productName: booking.productName,

          productCode: booking.productCode,

          reportYear: booking.reportYear ?? null,

          couponId: coupon?.id ?? null,

          couponCode: coupon?.code ?? null,

          totalAmount,

          discount,

          cashback,

          discountedPrice,

          gstRate: GST_RATE,

          gstAmount,

          payableAmount,

          // Razorpay amount in paise

          amount: razorpayAmount,

          razorpayKeyId: process.env.RAZORPAY_KEY_ID,
        });

        // =====================================================
        // 13. CHECK EXISTING PAYMENT ORDER
        // =====================================================

        const existingOrder = await prisma.kundaliPaymentOrder.findFirst({
          where: {
            bookingId: booking.id,
            userId,
            status: "CREATED",
          },
          orderBy: {
            createdAt: "desc",
          },
        });

        if (existingOrder?.razorpayOrderId) {
          const gatewayOrder = await razorpay.orders.fetch(
            existingOrder.razorpayOrderId,
          );

          // Payment received but webhook may be pending

          if (gatewayOrder.status === "paid") {
            throw new Error(
              "Payment already received. Please wait for confirmation.",
            );
          }

          // -------------------------------------------------
          // CHECK EXISTING ORDER AMOUNT AND COUPON
          // -------------------------------------------------

          const isSameOrder =
            Number(existingOrder.totalAmount) === totalAmount &&
            Number(existingOrder.discount ?? 0) === discount &&
            Number(existingOrder.cashback ?? 0) === cashback &&
            Number(existingOrder.payableAmount) === payableAmount &&
            (existingOrder.couponId ?? null) === (coupon?.id ?? null) &&
            Number(gatewayOrder.amount) === razorpayAmount &&
            gatewayOrder.currency === "INR" &&
            Number(gatewayOrder.amount_paid) === 0 &&
            ["created", "attempted"].includes(gatewayOrder.status);

          if (isSameOrder) {
            return buildOrderResponse(
              existingOrder,
              "Existing download report payment order retrieved",
            );
          }

          // Do not create another payable order when
          // an existing order has different coupon details.

          throw new Error(
            "An existing payment order has different coupon or amount details. Please resolve the previous order before continuing.",
          );
        }

        if (existingOrder) {
          throw new Error("Previous payment order is awaiting reconciliation");
        }

        // =====================================================
        // 14. CREATE LOCAL PAYMENT ORDER
        // =====================================================

        const paymentOrder = await prisma.kundaliPaymentOrder.create({
          data: {
            userId,

            bookingId: booking.id,

            totalAmount,

            payableAmount,

            couponId: coupon?.id ?? null,

            discount,

            cashback,

            currency: "INR",

            status: "CREATED",
          },
        });

        // =====================================================
        // 15. PREPARE RAZORPAY NOTES
        // =====================================================

        const notes = {
          bookingId: booking.id,

          paymentOrderId: paymentOrder.id,

          kundaliProductId: booking.kundaliProductId,

          productName: booking.productName,

          productCode: booking.productCode,

          userId,

          serviceType: "KUNDALI",

          couponCode: coupon?.code || "",

          couponType: coupon?.type || "",

          discount: discount.toString(),

          cashback: cashback.toString(),

          totalAmount: totalAmount.toString(),

          payableAmount: payableAmount.toString(),
        };

        console.log("Razorpay Notes:", notes);
        console.log("Razorpay Notes Count:", Object.keys(notes).length);

        // =====================================================
        // 16. CREATE RAZORPAY ORDER
        // =====================================================

        let razorpayOrder;

        try {
          razorpayOrder = await razorpay.orders.create({
            amount: razorpayAmount,

            currency: "INR",

            receipt: paymentOrder.id,

            notes,
          });
        } catch (gatewayError) {
          // Do not automatically create another gateway order.
          // The original request may have reached Razorpay.

          await prisma.kundaliPaymentOrder.update({
            where: {
              id: paymentOrder.id,
            },
            data: {
              failureReason: "Gateway order creation requires verification",
            },
          });

          throw gatewayError;
        }

        // =====================================================
        // 17. SAVE RAZORPAY ORDER ID
        // =====================================================

        const updatedPaymentOrder = await prisma.kundaliPaymentOrder.update({
          where: {
            id: paymentOrder.id,
          },
          data: {
            razorpayOrderId: razorpayOrder.id,

            failureReason: null,
          },
        });

        // =====================================================
        // 18. LOG PAYMENT ORDER
        // =====================================================

        console.log("Download report payment order created:", {
          paymentOrderId: updatedPaymentOrder.id,

          razorpayOrderId: razorpayOrder.id,

          bookingId: booking.id,

          productCode: booking.productCode,

          reportYear: booking.reportYear,

          couponId: coupon?.id ?? null,

          couponCode: coupon?.code ?? null,

          couponType: coupon?.type ?? null,

          totalAmount,

          discount,

          cashback,

          discountedPrice,

          gstAmount,

          payableAmount,

          razorpayAmount,
        });

        // =====================================================
        // 19. RETURN RESPONSE
        // =====================================================

        return buildOrderResponse(
          updatedPaymentOrder,
          "Download report payment order created successfully",
        );
      } catch (error) {
        console.error("createDownloadReportOrder error:", error);

        throw new Error(
          error.message || "Failed to create download report payment order",
        );
      } finally {
        // =====================================================
        // 20. RELEASE REDIS LOCK
        // =====================================================

        if (lockAcquired && lockKey && lockToken) {
          try {
            await redis.eval(
              `
          if redis.call("GET", KEYS[1]) == ARGV[1] then
            return redis.call("DEL", KEYS[1])
          else
            return 0
          end
          `,
              1,
              lockKey,
              lockToken,
            );
          } catch (redisError) {
            console.error(
              "Kundali payment lock release error:",
              redisError.message,
            );
          }
        }
      }
    },

    verifyKundaliPayment: async (_, { input }, context) => {
      try {
        // =====================================================
        // 1. AUTHENTICATION
        // =====================================================

        if (!context.user?.id) {
          throw new Error("Unauthorized");
        }

        const userId = context.user.id;

        const { razorpayOrderId, razorpayPaymentId, razorpaySignature } = input;

        // =====================================================
        // 2. VALIDATE INPUT
        // =====================================================

        if (!razorpayOrderId || !razorpayPaymentId || !razorpaySignature) {
          throw new Error("Payment details are required");
        }

        // =====================================================
        // 3. FETCH LOCAL PAYMENT ORDER
        // =====================================================

        const paymentOrder = await prisma.kundaliPaymentOrder.findFirst({
          where: {
            razorpayOrderId,
            userId,
          },
        });

        if (!paymentOrder) {
          throw new Error("Kundali payment order not found");
        }

        // =====================================================
        // 4. VERIFY RAZORPAY SIGNATURE
        // =====================================================

        const isValidSignature = verifyKundaliRazorpaySignature({
          razorpayOrderId: paymentOrder.razorpayOrderId,

          razorpayPaymentId,

          razorpaySignature,
        });

        if (!isValidSignature) {
          throw new Error("Invalid Razorpay payment signature");
        }

        // =====================================================
        // 5. CONFIRM CAPTURED PAYMENT
        // =====================================================

        const booking = await confirmCapturedKundaliPayment({
          razorpayOrderId: paymentOrder.razorpayOrderId,

          razorpayPaymentId,

          userId,
        });

        // =====================================================
        // 6. RETURN RESPONSE
        // =====================================================

        return {
          success: true,

          message: "Kundali payment verified successfully",

          booking: formatKundaliBooking(booking),
        };
      } catch (error) {
        console.error("verifyKundaliPayment error:", error);

        throw new Error(error.message || "Failed to verify Kundali payment");
      }
    },

    verifyKundaliReportCoupon: async (_, { input }, context) => {
      try {
        // =====================================================
        // 1. AUTHENTICATION
        // =====================================================

        if (!context.user?.id) {
          throw new Error("Unauthorized: Please login to apply coupon");
        }

        const userId = context.user.id;

        const { bookingId, couponCode } = input;

        // =====================================================
        // 2. VALIDATE INPUT
        // =====================================================

        if (!bookingId?.trim()) {
          throw new Error("Booking ID is required");
        }

        if (!couponCode?.trim()) {
          throw new Error("Coupon code is required");
        }

        // =====================================================
        // 3. FETCH KUNDALI BOOKING
        // =====================================================

        const booking = await prisma.kundaliBooking.findFirst({
          where: {
            id: bookingId.trim(),
            userId,
          },
        });

        if (!booking) {
          throw new Error("Kundali report booking not found");
        }

        // =====================================================
        // 4. CHECK BOOKING PAYMENT STATUS
        // =====================================================

        if (booking.paymentStatus === "SUCCESS") {
          throw new Error("Cannot apply a coupon to an already paid booking");
        }

        const paidOrder = await prisma.kundaliPaymentOrder.findFirst({
          where: {
            bookingId: booking.id,
            userId,
            status: "PAID",
          },
          select: {
            id: true,
          },
        });

        if (paidOrder) {
          throw new Error(
            "Payment has already been completed for this booking",
          );
        }

        // =====================================================
        // 5. ORIGINAL KUNDALI REPORT AMOUNT
        // =====================================================

        const originalAmount = Number(booking.amount || 0);

        if (!Number.isFinite(originalAmount) || originalAmount <= 0) {
          throw new Error("Invalid Kundali report amount");
        }

        const originalAmountPaise = kundaliAmountToPaise(originalAmount);

        // =====================================================
        // 6. FIND COUPON
        // =====================================================

        const normalizedCode = couponCode.trim().toUpperCase();

        const coupon = await prisma.coupon.findUnique({
          where: {
            code: normalizedCode,
          },
        });

        if (!coupon) {
          throw new Error("Invalid coupon code");
        }

        // =====================================================
        // 7. CHECK COUPON STATUS
        // =====================================================

        if (!coupon.status) {
          throw new Error("Coupon is currently inactive");
        }

        // =====================================================
        // 8. CHECK COUPON VISIBILITY
        // =====================================================

        if (coupon.visibility !== "VISIBLE") {
          throw new Error("Coupon is currently not available");
        }

        // =====================================================
        // 9. CHECK COUPON VALIDITY DATES
        // =====================================================

        const now = new Date();

        if (coupon.startDate && new Date(coupon.startDate) > now) {
          throw new Error(
            `Coupon is not active yet. Valid from ${new Date(
              coupon.startDate,
            ).toLocaleDateString()}`,
          );
        }

        if (coupon.endDate && new Date(coupon.endDate) < now) {
          throw new Error(
            `Coupon expired on ${new Date(
              coupon.endDate,
            ).toLocaleDateString()}`,
          );
        }

        // =====================================================
        // 10. CHECK KUNDALI REPORT APPLICABILITY
        // =====================================================

        const applicable = coupon.applicable?.trim().toLowerCase();

        const allowedApplicability = ["kundali-report"];

        if (!applicable || !allowedApplicability.includes(applicable)) {
          throw new Error("This coupon is not applicable to Kundali reports");
        }

        // =====================================================
        // 11. CHECK GLOBAL REDEMPTION LIMIT
        // =====================================================

        if (
          coupon.redeemLimit != null &&
          Number(coupon.usedCount || 0) >= Number(coupon.redeemLimit)
        ) {
          throw new Error("Coupon redemption limit has been reached");
        }

        // =====================================================
        // 12. CHECK MINIMUM ORDER AMOUNT
        // =====================================================

        if (
          coupon.minOrderAmount != null &&
          originalAmount < Number(coupon.minOrderAmount)
        ) {
          throw new Error(
            `Minimum order amount of ₹${coupon.minOrderAmount} is required for this coupon`,
          );
        }

        // =====================================================
        // 13. CHECK USER REDEMPTION
        // =====================================================

        const alreadyRedeemed = await prisma.couponRedemption.findFirst({
          where: {
            couponId: coupon.id,
            userId,
          },
        });

        if (alreadyRedeemed) {
          throw new Error("You have already used this coupon");
        }

        // =====================================================
        // 14. VALIDATE COUPON CONFIGURATION
        // =====================================================

        const percentage = Number(coupon.percentage ?? 0);

        const flatAmount =
          coupon.flatAmount != null ? Number(coupon.flatAmount) : null;

        const maxDiscount =
          coupon.maxDiscount != null ? Number(coupon.maxDiscount) : null;

        if (
          !Number.isFinite(percentage) ||
          percentage < 0 ||
          percentage > 100
        ) {
          throw new Error("Invalid coupon percentage");
        }

        if (
          flatAmount != null &&
          (!Number.isFinite(flatAmount) || flatAmount < 0)
        ) {
          throw new Error("Invalid coupon flat amount");
        }

        if (
          maxDiscount != null &&
          (!Number.isFinite(maxDiscount) || maxDiscount < 0)
        ) {
          throw new Error("Invalid maximum discount");
        }

        // =====================================================
        // 15. CALCULATE DISCOUNT AND CASHBACK
        // =====================================================

        let discount = 0;
        let cashback = 0;

        if (coupon.type === "DISCOUNT") {
          // Percentage discount

          discount = (originalAmount * percentage) / 100;

          // Flat discount takes precedence

          if (flatAmount != null) {
            discount = flatAmount;
          }

          // Apply maximum discount

          if (maxDiscount != null) {
            discount = Math.min(discount, maxDiscount);
          }

          // Discount cannot exceed original report amount

          discount = Math.min(discount, originalAmount);
        } else if (coupon.type === "CASHBACK") {
          // Cashback does not reduce the payable amount

          cashback = (originalAmount * percentage) / 100;

          // Apply maximum cashback

          if (maxDiscount != null) {
            cashback = Math.min(cashback, maxDiscount);
          }

          cashback = Math.min(cashback, originalAmount);
        } else {
          throw new Error("Unsupported coupon type");
        }

        // =====================================================
        // 16. CONVERT AMOUNTS INTO PAISE
        // =====================================================

        const discountPaise = Math.round(discount * 100);

        const cashbackPaise = Math.round(cashback * 100);

        // =====================================================
        // 17. CALCULATE PRICE AFTER DISCOUNT
        // =====================================================

        const discountedPricePaise = Math.max(
          0,
          originalAmountPaise - discountPaise,
        );

        // =====================================================
        // 18. CALCULATE GST
        // GST is calculated after discount
        // =====================================================

        const GST_RATE = 18;

        const gstAmountPaise = Math.round(
          (discountedPricePaise * GST_RATE) / 100,
        );

        // =====================================================
        // 19. CALCULATE FINAL PAYABLE AMOUNT
        // =====================================================

        const payableAmountPaise = discountedPricePaise + gstAmountPaise;

        // Current Razorpay flow requires a positive amount.

        if (payableAmountPaise <= 0) {
          throw new Error(
            "This coupon requires a free booking flow, which is not currently supported",
          );
        }

        kundaliAmountToPaise(payableAmountPaise / 100);

        // =====================================================
        // 20. RETURN RESPONSE
        // =====================================================

        return {
          success: true,

          message: "Kundali report coupon verified successfully",

          coupon: {
            ...coupon,

            percentage:
              coupon.percentage != null ? Number(coupon.percentage) : null,

            flatAmount,

            maxDiscount,

            minOrderAmount:
              coupon.minOrderAmount != null
                ? Number(coupon.minOrderAmount)
                : null,
          },

          originalAmount: originalAmountPaise / 100,

          discount: discountPaise / 100,

          discountedPrice: discountedPricePaise / 100,

          gstAmount: gstAmountPaise / 100,

          cashback: cashbackPaise / 100,

          payableAmount: payableAmountPaise / 100,
        };
      } catch (error) {
        console.error("Kundali report coupon verification error:", error);

        return {
          success: false,

          message: error.message || "Failed to verify Kundali report coupon",

          coupon: null,

          originalAmount: 0,

          discount: 0,

          discountedPrice: 0,

          gstAmount: 0,

          cashback: 0,

          payableAmount: 0,
        };
      }
    },

    downloadKundaliReport: async (_, { bookingId }, context) => {
      let claimedGeneration = false;
      let currentBookingId = null;
      let currentUserId = null;

      try {
        // =====================================================
        // 1. AUTHENTICATE USER
        // =====================================================

        if (!context?.user?.id) {
          throw new Error("Unauthorized: Please login to download report");
        }

        const userId = context.user.id;

        currentUserId = userId;

        const normalizedBookingId = String(bookingId || "").trim();

        if (!normalizedBookingId) {
          throw new Error("Booking ID is required");
        }

        // =====================================================
        // 2. FETCH KUNDALI BOOKING
        // =====================================================

        const booking = await prisma.kundaliBooking.findFirst({
          where: {
            id: normalizedBookingId,
            userId,
          },
        });

        if (!booking) {
          throw new Error("Kundali booking not found");
        }

        currentBookingId = booking.id;

        // =====================================================
        // 3. VERIFY BOOKING PAYMENT STATUS
        // =====================================================

        if (booking.paymentStatus !== "SUCCESS") {
          throw new Error(
            "Please complete payment before downloading the report",
          );
        }

        // =====================================================
        // 4. VERIFY PAYMENT ORDER
        // =====================================================

        const paymentOrder = await prisma.kundaliPaymentOrder.findFirst({
          where: {
            bookingId: booking.id,

            userId,

            status: "PAID",

            razorpayPaymentId: {
              not: null,
            },
          },

          orderBy: {
            createdAt: "desc",
          },
        });

        if (!paymentOrder) {
          throw new Error("Payment confirmation not found");
        }

        // =====================================================
        // 5. BUILD COMMON RESPONSE
        // =====================================================

        const buildReportResponse = (
          reportBooking,
          success,
          message,
          pdfUrl = null,
        ) => {
          return {
            success,

            message,

            bookingId: reportBooking.id,

            productName: reportBooking.productName,

            productCode: reportBooking.productCode,

            reportYear: reportBooking.reportYear ?? null,

            paymentStatus: reportBooking.paymentStatus,

            reportStatus: reportBooking.reportStatus,

            pdfUrl,

            downloadCount: reportBooking.downloadCount ?? 0,

            generatedAt: reportBooking.generatedAt?.toISOString() || null,
          };
        };

        // =====================================================
        // 6. CHECK EXISTING GENERATED PDF
        // =====================================================
        //
        // If PDF is already generated, return the saved URL.
        // Do not call the third-party API again.
        //

        if (booking.reportStatus === "READY") {
          const existingPdfUrl = extractKundaliPdfUrl({
            status: true,
            pdf_url: booking.pdfPath,
          });

          if (!existingPdfUrl) {
            throw new Error(
              "Saved Kundali PDF URL is invalid. Please contact support.",
            );
          }

          console.log("Returning existing Kundali PDF:", {
            bookingId: booking.id,
            productCode: booking.productCode,
            reportYear: booking.reportYear,
          });

          return buildReportResponse(
            booking,
            true,
            "Kundali report is ready to download",
            existingPdfUrl,
          );
        }

        // =====================================================
        // 7. CHECK REPORT GENERATION STATUS
        // =====================================================

        if (booking.reportStatus === "GENERATING") {
          return buildReportResponse(
            booking,
            false,
            "Your report is currently being generated. Please try again shortly.",
          );
        }

        // =====================================================
        // 8. DETERMINE REPORT API ENDPOINT
        // =====================================================

        const productCode = String(booking.productCode || "")
          .trim()
          .toUpperCase();

        // const reportEndpoints = {

        //   VARSHAPHAL: "varshphal_horoscope_pdf",
        // };

        // const apiEndpoint = reportEndpoints[productCode];

        // if (!apiEndpoint) {
        //   throw new Error(`Unsupported Kundali report type: ${productCode}`);
        // }

        // =====================================================
        // 9. PARSE BIRTH DETAILS
        // =====================================================

        const { day, month, year } = parseKundaliDOB(booking.dob);

        const { hour, min } = parseKundaliBirthTime(booking.tob);

        const tzone = parseKundaliTimezone(booking.timezone);

        // =====================================================
        // 10. VALIDATE LATITUDE AND LONGITUDE
        // =====================================================

        if (booking.latitude == null || booking.longitude == null) {
          throw new Error("Birth location coordinates are missing");
        }

        const latitude = Number(booking.latitude);

        const longitude = Number(booking.longitude);

        if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90) {
          throw new Error("Invalid birth latitude");
        }

        if (
          !Number.isFinite(longitude) ||
          longitude < -180 ||
          longitude > 180
        ) {
          throw new Error("Invalid birth longitude");
        }

        // =====================================================
        // 11. VALIDATE NAME AND BIRTH PLACE
        // =====================================================

        const name = String(booking.name || "").trim();

        const place = String(booking.pob || "").trim();

        if (!name) {
          throw new Error("Birth name is required");
        }

        if (!place) {
          throw new Error("Birth place is required");
        }

        // =====================================================
        // 12. VALIDATE VARSHAPHAL REPORT YEAR
        // =====================================================
        let reportYear = "";
        if (productCode == "VARSHAPHAL") {
          reportYear = Number(booking.reportYear);

          if (
            booking.reportYear == null ||
            !Number.isInteger(reportYear) ||
            reportYear < year ||
            reportYear > 2100
          ) {
            throw new Error("Invalid Varshaphal report year");
          }
        }

        // =====================================================
        // 13. PREPARE REPORT LANGUAGE
        // =====================================================

        const language = String(booking.language || "en")
          .trim()
          .toLowerCase();

        const languageMap = {
          en: "en",
          english: "en",
          hi: "hi",
          hindi: "hi",
          "hi-in": "hi",
          "en-in": "en",
        };

        const reportLanguage = languageMap[language] || "en";

        // =====================================================
        // 14. VALIDATE GENDER
        // =====================================================

        const gender = String(booking.gender || "")
          .trim()
          .toLowerCase();

        if (!["male", "female"].includes(gender)) {
          throw new Error("Valid gender is required to generate this report");
        }

        // =====================================================
        // 15. PREPARE CHART STYLE
        // =====================================================

        const allowedChartStyles = [
          "north_indian",
          "south_indian",
          "east_indian",
        ];

        const savedChartStyle = String(booking.chartStyle || "north_indian")
          .trim()
          .toLowerCase();

        const chartStyle = allowedChartStyles.includes(savedChartStyle)
          ? savedChartStyle
          : "north_indian";

        // =====================================================
        // 16. VALIDATE API CONFIGURATION
        // =====================================================

        const apiKey = String(process.env.ASTROLOGY_PDF_API_KEY || "").trim();

        console.log("apiKey=====================:1", apiKey);

        if (!apiKey) {
          throw new Error("Astrology PDF API key is not configured");
        }
        let baseUrl = "";
        if (productCode == "VARSHAPHAL") {
          baseUrl = process.env.ASTROLOGY_PDF_BASE_URL.replace(/\/+$/, "");
        } else if (productCode == "BASICHORO") {
          baseUrl = process.env.BASICHORO_URL.replace(/\/+$/, "");
        } else if (productCode == "PROHORO") {
          baseUrl = "https://pdf.astrologyapi.com/v1/pro_horoscope_pdf".replace(
            /\/+$/,
            "",
          );
        } else if (productCode == "MATCHMAKING") {
          baseUrl = "https://pdf.astrologyapi.com/v1/match_making_pdf".replace(
            /\/+$/,
            "",
          );
        } else if (productCode == "GEMREPORT") {
          baseUrl =
            "https://pdf.astrologyapi.com/v1/basic_gemstone_report_pdf".replace(
              /\/+$/,
              "",
            );
        } else if (productCode == "PRONUMEROREPORT") {
          baseUrl =
            "https://pdf.astrologyapi.com/v1/pro_numerology_report".replace(
              /\/+$/,
              "",
            );
        } else if (productCode == "PREKUNDALIREPORT") {
          baseUrl =
            "https://pdf.astrologyapi.com/v1/premium_kundli_report".replace(
              /\/+$/,
              "",
            );
        } else if (productCode == "MINIHORO") {
          baseUrl =
            "https://pdf.astrologyapi.com/v1/mini_horoscope_pdf".replace(
              /\/+$/,
              "",
            );
        }

        console.log("baseUrl=====================:2", baseUrl);

        const apiUrl = `${baseUrl}`;
        if (!baseUrl) {
          throw new Error(
            `Astrology PDF API URL is not configured for ${productCode}`,
          );
        }

        console.log("apiUrl=====================:3", apiUrl);
        // =====================================================
        // 17. PREPARE ASTROLOGY API REQUEST PAYLOAD
        // =====================================================

        const payload = {
          name,

          day,

          month,

          year,

          hour,

          min,

          latitude,

          longitude,

          tzone,

          gender,

          place,

          logo_url: process.env.ASTROLOGY_LOGO_URL || "",

          chart_style: chartStyle,

          footer_link:
            process.env.ASTROLOGY_FOOTER_LINK || "https://dhwaniastro.com",

          company_name:
            process.env.ASTROLOGY_COMPANY_NAME || "Dhwani Astro LLP",

          company_info:
            process.env.ASTROLOGY_COMPANY_INFO ||
            "Astrology consultation and horoscope services",

          domain_url:
            process.env.ASTROLOGY_DOMAIN_URL || "https://dhwaniastro.com",

          company_email: process.env.ASTROLOGY_COMPANY_EMAIL || "",

          company_landline: process.env.ASTROLOGY_COMPANY_LANDLINE || "",

          company_mobile: process.env.ASTROLOGY_COMPANY_MOBILE || "",

          varshaphal_year: reportYear,
        };

        // =====================================================
        // 18. CLAIM REPORT GENERATION
        // =====================================================
        //
        // Prevent multiple requests from generating the
        // same PDF simultaneously.
        //

        const claimedBooking = await prisma.kundaliBooking.updateMany({
          where: {
            id: booking.id,

            userId,

            paymentStatus: "SUCCESS",

            reportStatus: {
              in: ["PENDING", "FAILED"],
            },
          },

          data: {
            reportStatus: "GENERATING",

            generationError: null,
          },
        });

        // =====================================================
        // HANDLE CONCURRENT GENERATION REQUEST
        // =====================================================

        if (claimedBooking.count === 0) {
          const latestBooking = await prisma.kundaliBooking.findFirst({
            where: {
              id: booking.id,
              userId,
            },
          });

          if (!latestBooking || latestBooking.paymentStatus !== "SUCCESS") {
            throw new Error("Kundali booking is not available for download");
          }

          if (latestBooking.reportStatus === "READY") {
            const existingPdfUrl = extractKundaliPdfUrl({
              status: true,
              pdf_url: latestBooking.pdfPath,
            });

            if (!existingPdfUrl) {
              throw new Error("Saved Kundali PDF URL is invalid");
            }

            return buildReportResponse(
              latestBooking,
              true,
              "Kundali report is ready to download",
              existingPdfUrl,
            );
          }

          if (latestBooking.reportStatus === "GENERATING") {
            return buildReportResponse(
              latestBooking,
              false,
              "Your report is currently being generated. Please try again shortly.",
            );
          }

          throw new Error(
            "Unable to start report generation. Please try again.",
          );
        }

        claimedGeneration = true;

        console.log("Generating Kundali PDF:", {
          bookingId: booking.id,

          productCode,

          reportYear,

          reportLanguage,

          chartStyle,
        });

        // =====================================================
        // 19. CALL ASTROLOGY PDF API
        // =====================================================
        console.log("request payload : ", JSON.stringify(payload));
        const response = await fetch(apiUrl, {
          method: "POST",

          headers: {
            "x-astrologyapi-key": apiKey,

            "Accept-Language": reportLanguage,

            "Content-Type": "application/json",
          },

          body: JSON.stringify(payload),

          signal: AbortSignal.timeout(120000),

          redirect: "error",
        });

        console.log("response-----------:", response);

        // =====================================================
        // 20. VALIDATE HTTP RESPONSE
        // =====================================================

        if (!response.ok) {
          console.error("Astrology PDF API HTTP error:", response.status);

          throw new Error(
            `Astrology PDF API failed with status ${response.status}`,
          );
        }

        // =====================================================
        // 21. PARSE THIRD-PARTY JSON RESPONSE
        // =====================================================
        //
        // Expected response:
        //
        // {
        //   "status": true,
        //   "pdf_url": "https://.../report.pdf"
        // }
        //

        let pdfResponse;

        try {
          pdfResponse = await response.json();
        } catch {
          throw new Error("Invalid JSON response received from Astrology API");
        }

        console.log("Astrology PDF API Response:", {
          bookingId: booking.id,

          status: pdfResponse?.status,

          hasPdfUrl: Boolean(pdfResponse?.pdf_url),
        });

        // =====================================================
        // 22. VALIDATE ASTROLOGY API STATUS
        // =====================================================

        if (pdfResponse?.status !== true) {
          throw new Error(
            "Astrology API could not generate the Kundali report",
          );
        }

        // =====================================================
        // 23. EXTRACT AND VALIDATE PDF URL
        // =====================================================

        const pdfUrl = extractKundaliPdfUrl(pdfResponse);

        if (!pdfUrl) {
          throw new Error(
            "Valid PDF download URL not received from Astrology API",
          );
        }

        // =====================================================
        // 24. SAVE GENERATED PDF DETAILS
        // =====================================================

        const savedReport = await prisma.kundaliBooking.updateMany({
          where: {
            id: booking.id,

            userId,

            paymentStatus: "SUCCESS",

            reportStatus: "GENERATING",
          },

          data: {
            pdfPath: pdfUrl,

            reportStatus: "READY",

            generatedAt: new Date(),

            generationError: null,
          },
        });

        if (savedReport.count === 0) {
          throw new Error("Unable to save generated Kundali report");
        }

        claimedGeneration = false;

        // =====================================================
        // 25. FETCH UPDATED BOOKING
        // =====================================================

        const updatedBooking = await prisma.kundaliBooking.findFirst({
          where: {
            id: booking.id,

            userId,

            paymentStatus: "SUCCESS",

            reportStatus: "READY",
          },
        });

        if (!updatedBooking) {
          throw new Error("Generated Kundali report is not available");
        }

        // =====================================================
        // 26. SUCCESS LOG
        // =====================================================

        console.log("KUNDALI PDF GENERATED SUCCESSFULLY:", {
          bookingId: updatedBooking.id,

          productName: updatedBooking.productName,

          productCode: updatedBooking.productCode,

          reportYear: updatedBooking.reportYear,

          paymentStatus: updatedBooking.paymentStatus,

          reportStatus: updatedBooking.reportStatus,

          generatedAt: updatedBooking.generatedAt,
        });

        // =====================================================
        // 27. RETURN PDF DOWNLOAD RESPONSE
        // =====================================================

        return buildReportResponse(
          updatedBooking,
          true,
          "Kundali report generated successfully",
          updatedBooking.pdfPath,
        );
      } catch (error) {
        console.error("downloadKundaliReport error:", error.message);

        // =====================================================
        // 28. UPDATE FAILED GENERATION STATUS
        // =====================================================

        if (claimedGeneration && currentBookingId && currentUserId) {
          try {
            await prisma.kundaliBooking.updateMany({
              where: {
                id: currentBookingId,

                userId: currentUserId,

                reportStatus: "GENERATING",
              },

              data: {
                reportStatus: "FAILED",

                generationError: String(
                  error.message || "PDF generation failed",
                ).slice(0, 500),
              },
            });
          } catch (updateError) {
            console.error(
              "Failed to update Kundali report status:",
              updateError.message,
            );
          }
        }

        // =====================================================
        // 29. HANDLE API TIMEOUT
        // =====================================================

        if (error.name === "TimeoutError" || error.name === "AbortError") {
          throw new Error(
            "Kundali report generation timed out. Please contact support before retrying.",
          );
        }

        throw new Error(error.message || "Failed to download Kundali report");
      }
    },
    downloadMatchmakingReport: async (_, { bookingId, payload }, context) => {
      let claimedGeneration = false;
      let currentBookingId = null;
      let currentUserId = null;

      try {
        // =====================================================
        // 1. AUTHENTICATE USER
        // =====================================================

        if (!context?.user?.id) {
          throw new Error("Unauthorized: Please login to download report");
        }

        const userId = context.user.id;

        currentUserId = userId;

        const normalizedBookingId = String(bookingId || "").trim();

        if (!normalizedBookingId) {
          throw new Error("Booking ID is required");
        }

        // =====================================================
        // 2. FETCH BOOKING
        // =====================================================
        // Only fetch booking and payment-related details.
        // Birth details will come directly from the payload.

        const booking = await prisma.kundaliBooking.findFirst({
          where: {
            id: normalizedBookingId,
            userId,
          },
          select: {
            id: true,
            userId: true,
            productName: true,
            productCode: true,
            reportYear: true,
            paymentStatus: true,
            reportStatus: true,
            pdfPath: true,
            generatedAt: true,
            downloadCount: true,
          },
        });

        if (!booking) {
          throw new Error("Matchmaking booking not found");
        }

        currentBookingId = booking.id;

        // =====================================================
        // 3. VERIFY PRODUCT CODE
        // =====================================================

        const productCode = String(booking.productCode || "")
          .trim()
          .toUpperCase();

        if (productCode !== "MATCHMAKING") {
          throw new Error("This booking is not valid for a matchmaking report");
        }

        // =====================================================
        // 4. VERIFY BOOKING PAYMENT STATUS
        // =====================================================

        if (booking.paymentStatus !== "SUCCESS") {
          throw new Error(
            "Please complete payment before downloading the report",
          );
        }

        // =====================================================
        // 5. VERIFY PAYMENT ORDER
        // =====================================================

        const paymentOrder = await prisma.kundaliPaymentOrder.findFirst({
          where: {
            bookingId: booking.id,
            userId,
            status: "PAID",
            razorpayPaymentId: {
              not: null,
            },
          },
          orderBy: {
            createdAt: "desc",
          },
          select: {
            id: true,
          },
        });

        if (!paymentOrder) {
          throw new Error("Payment confirmation not found");
        }

        // =====================================================
        // 6. BUILD COMMON RESPONSE
        // =====================================================

        const buildReportResponse = (
          reportBooking,
          success,
          message,
          pdfUrl = null,
        ) => {
          return {
            success,
            message,
            bookingId: reportBooking.id,
            productName: reportBooking.productName,
            productCode: reportBooking.productCode,
            reportYear: reportBooking.reportYear ?? null,
            paymentStatus: reportBooking.paymentStatus,
            reportStatus: reportBooking.reportStatus,
            pdfUrl,
            downloadCount: reportBooking.downloadCount ?? 0,
            generatedAt: reportBooking.generatedAt?.toISOString() || null,
          };
        };

        // =====================================================
        // 7. CHECK EXISTING GENERATED PDF
        // =====================================================
        // One paid booking generates one report.
        // If already generated, return the existing PDF.

        if (booking.reportStatus === "READY") {
          const existingPdfUrl = extractKundaliPdfUrl({
            status: true,
            pdf_url: booking.pdfPath,
          });

          if (!existingPdfUrl) {
            throw new Error("Saved matchmaking PDF URL is invalid");
          }

          return buildReportResponse(
            booking,
            true,
            "Matchmaking report is ready to download",
            existingPdfUrl,
          );
        }

        // =====================================================
        // 8. CHECK GENERATING STATUS
        // =====================================================

        if (booking.reportStatus === "GENERATING") {
          return buildReportResponse(
            booking,
            false,
            "Your matchmaking report is currently being generated. Please try again shortly.",
          );
        }

        // =====================================================
        // 9. VALIDATE REQUEST PAYLOAD
        // =====================================================

        if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
          throw new Error("Matchmaking payload is required");
        }

        // =====================================================
        // 10. VALIDATION HELPERS
        // =====================================================

        const validateString = (value, fieldName) => {
          console.log(fieldName + "====1===========" + fieldName);
          if (typeof value !== "string" || !value.trim()) {
            console.log(fieldName + "===========2222222222====" + fieldName);
            throw new Error(`${fieldName} is required`);
          }

          return value.trim();
        };

        const validateNumber = (
          value,
          fieldName,
          min,
          max,
          integer = false,
        ) => {
          if (typeof value !== "number" || !Number.isFinite(value)) {
            console.log(fieldName + "==========33333333333=====" + fieldName);
            throw new Error(`Invalid ${fieldName}`);
          }

          if (value < min || value > max) {
            throw new Error(`${fieldName} must be between ${min} and ${max}`);
          }

          if (integer && !Number.isInteger(value)) {
            throw new Error(`${fieldName} must be an integer`);
          }

          return value;
        };

        const validateBoolean = (value, fieldName) => {
          if (typeof value !== "boolean") {
            throw new Error(`${fieldName} must be a boolean`);
          }

          return value;
        };

        const validateBirthDate = (day, month, year, person) => {
          const date = new Date(Date.UTC(year, month - 1, day));

          if (
            date.getUTCFullYear() !== year ||
            date.getUTCMonth() !== month - 1 ||
            date.getUTCDate() !== day
          ) {
            throw new Error(`Invalid ${person} birth date`);
          }

          const today = new Date();

          today.setUTCHours(0, 0, 0, 0);

          if (date > today) {
            throw new Error(`${person} birth date cannot be in the future`);
          }
        };

        const currentYear = new Date().getFullYear();

        // =====================================================
        // 11. VALIDATE MALE BIRTH DETAILS
        // =====================================================

        const maleDetails = {
          m_first_name: validateString(payload.m_first_name, "Male first name"),

          m_last_name: String(payload.m_last_name ?? "").trim(),

          m_day: validateNumber(payload.m_day, "Male birth day", 1, 31, true),

          m_month: validateNumber(
            payload.m_month,
            "Male birth month",
            1,
            12,
            true,
          ),

          m_year: validateNumber(
            payload.m_year,
            "Male birth year",
            1900,
            currentYear,
            true,
          ),

          m_hour: validateNumber(
            payload.m_hour,
            "Male birth hour",
            0,
            23,
            true,
          ),

          m_minute: validateNumber(
            payload.m_minute,
            "Male birth minute",
            0,
            59,
            true,
          ),

          m_latitude: validateNumber(
            payload.m_latitude,
            "Male latitude",
            -90,
            90,
          ),

          m_longitude: validateNumber(
            payload.m_longitude,
            "Male longitude",
            -180,
            180,
          ),

          m_timezone: validateNumber(
            payload.m_timezone,
            "Male timezone",
            -12,
            14,
          ),

          m_place: validateString(payload.m_place, "Male birth place"),
        };

        validateBirthDate(
          maleDetails.m_day,
          maleDetails.m_month,
          maleDetails.m_year,
          "Male",
        );

        // =====================================================
        // 12. VALIDATE FEMALE BIRTH DETAILS
        // =====================================================

        const femaleDetails = {
          f_first_name: validateString(
            payload.f_first_name,
            "Female first name",
          ),

          f_last_name: String(payload.f_last_name ?? "").trim(),

          f_day: validateNumber(payload.f_day, "Female birth day", 1, 31, true),

          f_month: validateNumber(
            payload.f_month,
            "Female birth month",
            1,
            12,
            true,
          ),

          f_year: validateNumber(
            payload.f_year,
            "Female birth year",
            1900,
            currentYear,
            true,
          ),

          f_hour: validateNumber(
            payload.f_hour,
            "Female birth hour",
            0,
            23,
            true,
          ),

          f_minute: validateNumber(
            payload.f_minute,
            "Female birth minute",
            0,
            59,
            true,
          ),

          f_latitude: validateNumber(
            payload.f_latitude,
            "Female latitude",
            -90,
            90,
          ),

          f_longitude: validateNumber(
            payload.f_longitude,
            "Female longitude",
            -180,
            180,
          ),

          f_timezone: validateNumber(
            payload.f_timezone,
            "Female timezone",
            -12,
            14,
          ),

          f_place: validateString(payload.f_place, "Female birth place"),
        };

        validateBirthDate(
          femaleDetails.f_day,
          femaleDetails.f_month,
          femaleDetails.f_year,
          "Female",
        );

        // =====================================================
        // 13. VALIDATE REPORT LANGUAGE
        // =====================================================

        const language = String(payload.language || "en")
          .trim()
          .toLowerCase();

        const languageMap = {
          en: "en",
          english: "en",
          hi: "hi",
          hindi: "hi",
          "en-in": "en",
          "hi-in": "hi",
        };

        const reportLanguage = languageMap[language];

        if (!reportLanguage) {
          throw new Error("Unsupported report language");
        }

        // =====================================================
        // 14. VALIDATE CHART STYLE
        // =====================================================

        const chartStyle = String(payload.chart_style || "NORTH_INDIAN")
          .trim()
          .toUpperCase();

        const allowedChartStyles = [
          "NORTH_INDIAN",
          "SOUTH_INDIAN",
          "EAST_INDIAN",
        ];

        if (!allowedChartStyles.includes(chartStyle)) {
          throw new Error("Invalid chart style");
        }

        // =====================================================
        // 15. VALIDATE MATCHMAKING OPTIONS
        // =====================================================

        const ashtakoot = validateBoolean(
          payload.ashtakoot ?? true,
          "ashtakoot",
        );

        const dashakoot = validateBoolean(
          payload.dashakoot ?? true,
          "dashakoot",
        );

        const papasamyam = validateBoolean(
          payload.papasamyam ?? true,
          "papasamyam",
        );

        // =====================================================
        // 16. VALIDATE API CONFIGURATION
        // =====================================================

        const apiKey = String(process.env.ASTROLOGY_PDF_API_KEY || "").trim();

        if (!apiKey) {
          throw new Error("Astrology PDF API key is not configured");
        }

        const apiUrl = "https://pdf.astrologyapi.com/v1/match_making_pdf";

        // =====================================================
        // 17. PREPARE THIRD-PARTY API PAYLOAD
        // =====================================================
        // All male and female birth details are received
        // directly from the frontend.

        const requestPayload = {
          ...maleDetails,
          ...femaleDetails,

          ashtakoot,
          dashakoot,
          papasamyam,

          chart_style: chartStyle,
          language: reportLanguage,

          // Company branding

          logo_url: process.env.ASTROLOGY_LOGO_URL || "",

          footer_link:
            process.env.ASTROLOGY_FOOTER_LINK || "https://dhwaniastro.com",

          company_name:
            process.env.ASTROLOGY_COMPANY_NAME || "Dhwani Astro LLP",

          company_info:
            process.env.ASTROLOGY_COMPANY_INFO ||
            "Astrology consultation and horoscope services",

          domain_url:
            process.env.ASTROLOGY_DOMAIN_URL || "https://dhwaniastro.com",

          company_email: process.env.ASTROLOGY_COMPANY_EMAIL || "",

          company_landline: process.env.ASTROLOGY_COMPANY_LANDLINE || "",

          company_mobile: process.env.ASTROLOGY_COMPANY_MOBILE || "",
        };

        // =====================================================
        // 18. CLAIM REPORT GENERATION
        // =====================================================
        // Prevent duplicate third-party API calls.

        const claimedBooking = await prisma.kundaliBooking.updateMany({
          where: {
            id: booking.id,
            userId,
            productCode: booking.productCode,
            paymentStatus: "SUCCESS",
            reportStatus: {
              in: ["PENDING", "FAILED"],
            },
          },
          data: {
            reportStatus: "GENERATING",
            generationError: null,
          },
        });

        // =====================================================
        // 19. HANDLE CONCURRENT REQUEST
        // =====================================================

        if (claimedBooking.count === 0) {
          const latestBooking = await prisma.kundaliBooking.findFirst({
            where: {
              id: booking.id,
              userId,
              productCode: booking.productCode,
            },
          });

          if (!latestBooking || latestBooking.paymentStatus !== "SUCCESS") {
            throw new Error(
              "Matchmaking booking is not available for download",
            );
          }

          if (latestBooking.reportStatus === "READY") {
            const existingPdfUrl = extractKundaliPdfUrl({
              status: true,
              pdf_url: latestBooking.pdfPath,
            });

            if (!existingPdfUrl) {
              throw new Error("Saved matchmaking PDF URL is invalid");
            }

            return buildReportResponse(
              latestBooking,
              true,
              "Matchmaking report is ready to download",
              existingPdfUrl,
            );
          }

          if (latestBooking.reportStatus === "GENERATING") {
            return buildReportResponse(
              latestBooking,
              false,
              "Your matchmaking report is currently being generated",
            );
          }

          throw new Error("Unable to start matchmaking report generation");
        }

        claimedGeneration = true;

        console.log("[MATCHMAKING REPORT GENERATING]", {
          bookingId: booking.id,
          productCode,
          language: reportLanguage,
          chartStyle,
          ashtakoot,
          dashakoot,
          papasamyam,
        });

        // =====================================================
        // 20. CALL MATCHMAKING PDF API
        // =====================================================

        const response = await fetch(apiUrl, {
          method: "POST",

          headers: {
            "x-astrologyapi-key": apiKey,
            "Accept-Language": reportLanguage,
            "Content-Type": "application/json",
          },

          body: JSON.stringify(requestPayload),

          signal: AbortSignal.timeout(120000),

          redirect: "error",
        });

        console.log("[MATCHMAKING API RESPONSE]", {
          bookingId: booking.id,
          status: response.status,
          ok: response.ok,
        });

        // =====================================================
        // 21. VALIDATE HTTP RESPONSE
        // =====================================================

        if (!response.ok) {
          console.error("[MATCHMAKING API HTTP ERROR]", {
            bookingId: booking.id,
            status: response.status,
          });

          throw new Error(
            `Matchmaking PDF API failed with status ${response.status}`,
          );
        }

        // =====================================================
        // 22. PARSE API RESPONSE
        // =====================================================

        let pdfResponse;

        try {
          pdfResponse = await response.json();
        } catch {
          throw new Error(
            "Invalid JSON response received from Matchmaking API",
          );
        }

        console.log("[MATCHMAKING PDF RESPONSE]", {
          bookingId: booking.id,
          status: pdfResponse?.status,
          hasPdfUrl: Boolean(pdfResponse?.pdf_url),
        });

        // =====================================================
        // 23. VALIDATE API STATUS
        // =====================================================

        if (pdfResponse?.status !== true) {
          throw new Error(
            "Astrology API could not generate the matchmaking report",
          );
        }

        // =====================================================
        // 24. EXTRACT PDF URL
        // =====================================================

        const pdfUrl = extractKundaliPdfUrl(pdfResponse);

        if (!pdfUrl) {
          throw new Error(
            "Valid matchmaking PDF URL not received from Astrology API",
          );
        }

        // =====================================================
        // 25. SAVE GENERATED PDF
        // =====================================================

        const savedReport = await prisma.kundaliBooking.updateMany({
          where: {
            id: booking.id,
            userId,
            productCode: booking.productCode,
            paymentStatus: "SUCCESS",
            reportStatus: "GENERATING",
          },
          data: {
            pdfPath: pdfUrl,
            reportStatus: "READY",
            generatedAt: new Date(),
            generationError: null,
          },
        });

        if (savedReport.count === 0) {
          throw new Error("Unable to save generated matchmaking report");
        }

        claimedGeneration = false;

        // =====================================================
        // 26. FETCH UPDATED BOOKING
        // =====================================================

        const updatedBooking = await prisma.kundaliBooking.findFirst({
          where: {
            id: booking.id,
            userId,
            paymentStatus: "SUCCESS",
            reportStatus: "READY",
          },
        });

        if (!updatedBooking) {
          throw new Error("Generated matchmaking report is not available");
        }

        // =====================================================
        // 27. SUCCESS LOG
        // =====================================================

        console.log("[MATCHMAKING PDF GENERATED SUCCESSFULLY]", {
          bookingId: updatedBooking.id,
          productName: updatedBooking.productName,
          productCode: updatedBooking.productCode,
          paymentStatus: updatedBooking.paymentStatus,
          reportStatus: updatedBooking.reportStatus,
          generatedAt: updatedBooking.generatedAt,
        });

        // =====================================================
        // 28. RETURN RESPONSE
        // =====================================================

        return buildReportResponse(
          updatedBooking,
          true,
          "Matchmaking report generated successfully",
          updatedBooking.pdfPath,
        );
      } catch (error) {
        console.error("[downloadMatchmakingReport ERROR]", error.message);

        // =====================================================
        // 29. UPDATE FAILED GENERATION STATUS
        // =====================================================

        if (claimedGeneration && currentBookingId && currentUserId) {
          try {
            await prisma.kundaliBooking.updateMany({
              where: {
                id: currentBookingId,
                userId: currentUserId,
                reportStatus: "GENERATING",
              },
              data: {
                reportStatus: "FAILED",

                generationError: String(
                  error.message || "PDF generation failed",
                ).slice(0, 500),
              },
            });
          } catch (updateError) {
            console.error(
              "[MATCHMAKING STATUS UPDATE FAILED]",
              updateError.message,
            );
          }
        }

        // =====================================================
        // 30. HANDLE API TIMEOUT
        // =====================================================

        if (error.name === "TimeoutError" || error.name === "AbortError") {
          throw new Error(
            "Matchmaking report generation timed out. Please contact support before retrying.",
          );
        }

        throw new Error(
          error.message || "Failed to download matchmaking report",
        );
      }
    },
  },
};
