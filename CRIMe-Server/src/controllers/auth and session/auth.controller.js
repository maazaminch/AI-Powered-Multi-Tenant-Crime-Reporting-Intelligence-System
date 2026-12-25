import wrapAsync from "../../utils/wrapAsync.js";
import User from '../../models/user.model.js'
import apiError from "../../utils/apiError.js";
import apiResponse from '../../utils/apiResponse.js'
import escapeRegex from '../../utils/escapeRegex.js'
import bcrypt from 'bcrypt'
import jwt from 'jsonwebtoken'
import NotificationService from '../../services/notification.service.js'
import { verifyGoogleIdToken } from '../../services/googleOAuth.service.js';
import crypto from "crypto";
import Invite from "../../models/invite.model.js";
import PoliceStation from "../../models/policeStation.model.js";
import {
  ACCESS_TOKEN_TTL,
  ACCESS_TOKEN_TTL_MS,
  REFRESH_TOKEN_TTL_MS,
  getSessionExpiresAt
} from "../../config/authTokenConfig.js";
import {
  uploadBufferToCloudinary,
  getCloudinaryResourceType,
  deleteFromCloudinary
} from '../../services/cloudinary.storage.service.js';

class authController {

    //this controller generates link for admin and police registration
    static createInviteLinkController = wrapAsync(async (req, res) => {

    const { email, role, tenantId: inviteTenantId } = req.body;

    const currentUser = req.user;

    // ─────────────────────────────
    // Authorization
    // ─────────────────────────────

    // ─────────────────────────────
    // Authorization
    // ─────────────────────────────

    if (role === "ADMIN") {

        if (!currentUser.isSuperAdmin) {
            throw new apiError(
                403,
                "Only SuperAdmin can invite ADMIN"
            );
        }

    } else if (role === "POLICE") {

        if (currentUser.role !== "ADMIN") {
            throw new apiError(
                403,
                "Only ADMIN can invite POLICE"
            );
        }

        if (!currentUser.tenantId) {
            throw new apiError(
                400,
                "Admin tenant missing"
            );
        }

    } else {
        throw new apiError(400, "Invalid role");
    }

    // ─────────────────────────────
    // Existing User Check
    // ─────────────────────────────

    const existingUser = await User.findOne({ email });

    if (existingUser && existingUser.status !== "REJECTED") {
        throw new apiError(
            400,
            "User already exists"
        );
    }

    // ─────────────────────────────
    // Existing Invite Check
    // ─────────────────────────────

    const existingInvite = await Invite.findOne({
        email,
        role,
        isUsed: false,
        expiresAt: { $gt: new Date() }
    });

    if (existingInvite) {
        throw new apiError(
            400,
            "Active invite already exists"
        );
    }

    // ─────────────────────────────
    // Generate Token
    // ─────────────────────────────

    const rawToken = crypto
        .randomBytes(32)
        .toString("hex");

    const hashedToken = crypto
        .createHash("sha256")
        .update(rawToken)
        .digest("hex");

    // ─────────────────────────────
    // Expiry
    // ─────────────────────────────

    const expiresAt = new Date(
        Date.now() + 24 * 60 * 60 * 1000
    );

    // ─────────────────────────────
    // Tenant Logic
    // ─────────────────────────────

    let tenantId = null;

    if (role === "POLICE") {
        tenantId = currentUser.tenantId;
    } else if (role === "ADMIN" && inviteTenantId) {
        tenantId = inviteTenantId;
    }

    // ─────────────────────────────
    // Create Invite
    // ─────────────────────────────

    const invite = await Invite.create({
        email,
        role,
        tenantId,
        token: hashedToken,
        createdBy: currentUser._id,
        expiresAt
    });

    if (!invite) {
        throw new apiError(
            500,
            "Failed to create invite"
        );
    }

    // ─────────────────────────────
    // Invite Link
    // ─────────────────────────────

    const frontendUrl = process.env.FRONTEND_URL || process.env.CLIENT_ORIGIN || 'http://localhost:3000';
    const inviteLink = `${frontendUrl.replace(/\/$/, '')}/register/invite?token=${rawToken}&role=${role}`;

    // ─────────────────────────────
    // Send Email
    // ─────────────────────────────

        const messageText = `You are invited as ${role}\n\nClick below to register:\n\n${inviteLink}`;
        const messageHtml = `
            <div style="font-family:Arial,sans-serif">

            <h2>Crime Reporting System</h2>

            <p>Salam,</p>

            <p>
            You have been invited to join the Crime Reporting System as an ${role}.
            </p>

            <p>
            Use the following link to complete your account registration:
            </p>

            <p>
                <a href="${inviteLink}" style="display:inline-block;padding:10px 16px;background:#2563eb;color:#fff;text-decoration:none;border-radius:6px;">Register Now</a>
            </p>

            <p>
            This invitation link will expire in 24 hours.
            </p>

            <p>
            If you did not request this invitation, please ignore this email.
            </p>

            </div>
            `;
        // const messageHtml = `
        //     <div style="font-family: Arial, sans-serif; line-height:1.4;">
        //         <p>You are invited as <strong>${role}</strong></p>
        //         <p>
        //             <a href="${inviteLink}" style="display:inline-block;padding:10px 16px;background:#2563eb;color:#fff;text-decoration:none;border-radius:6px;">Register Now</a>
        //         </p>
        //         <p style="font-size:12px;color:#666;margin-top:12px;">Or open this link in your browser:</p>
        //         <p style="word-break:break-all;"><a href="${inviteLink}">${inviteLink}</a></p>
        //     </div>
        // `;
        

        await NotificationService.send({
        tenantId:
            role === "POLICE"
                ? currentUser.tenantId
                : null,

        userId: currentUser._id,

        type: "INVITE",

        title: `Invitation as ${role}`,

                message: messageText,
                html: messageHtml,

        email,

        channels: ["email"]
    });

    // ─────────────────────────────
    // Response
    // ─────────────────────────────

    return res.status(201).json(
        new apiResponse(
            201,
            {
                inviteLink,
                expiresAt
            },
            "Invite created successfully"
        )
    );
    });

    static registerWithInviteController = wrapAsync(async (req, res) => {

    const {
        token,
        fullName,
        password,
        confirmPassword,
        phone,
        gender,
        dateOfBirth,
        address,
        idType,
        nationalIdHash,
        profilePictureUrl,
        profilePicturePublicId,
        badgeNumber
    } = req.body;

    // ─────────────────────────────
    // Validation
    // ─────────────────────────────

    if (!token) {
        throw new apiError(
            400,
            "Invite token required"
        );
    }

    if (
        !fullName ||
        !password ||
        !confirmPassword
    ) {
        throw new apiError(
            400,
            "Required fields missing"
        );
    }

    if (password !== confirmPassword) {
        throw new apiError(
            400,
            "Password mismatch"
        );
    }

    // ─────────────────────────────
    // Hash Token
    // ─────────────────────────────

    const hashedToken = crypto
        .createHash("sha256")
        .update(token)
        .digest("hex");

    // ─────────────────────────────
    // Find Invite
    // ─────────────────────────────

    const invite = await Invite.findOne({
        token: hashedToken
    });

    if (!invite) {
        throw new apiError(
            400,
            "Invalid invite token"
        );
    }

    if (invite.isUsed) {
        throw new apiError(
            400,
            "Invite already used"
        );
    }

    if (invite.expiresAt < new Date()) {
        throw new apiError(
            400,
            "Invite expired"
        );
    }

    // ─────────────────────────────
    // Existing User Check
    // ─────────────────────────────

    const existingUser = await User.findOne({
        email: invite.email
    });

    if (existingUser && existingUser.status !== "REJECTED") {
        throw new apiError(
            400,
            "User already exists"
        );
    }

    // ─────────────────────────────
    // Role Data
    // ─────────────────────────────

    const role = invite.role;
    const email = invite.email;
    const tenantId = invite.tenantId;

    // ─────────────────────────────
    // Police Validation
    // ─────────────────────────────

    if (
        role === "POLICE" &&
        !badgeNumber
    ) {
        throw new apiError(
            400,
            "Badge number required for police"
        );
    }

    // ─────────────────────────────
    // Hash Sensitive Data
    // ─────────────────────────────

    const hashedPassword =
        await bcrypt.hash(password, 10);

    const hashedNationalId =
        await bcrypt.hash(nationalIdHash, 10);

    // ─────────────────────────────
    // Create User Object
    // ─────────────────────────────

    const userData = {
        fullName,
        email,
        password: hashedPassword,
        phone,
        gender,
        role,
        dateOfBirth,
        address,
        idType,
        nationalIdHash: hashedNationalId,

        profilePictureUrl: profilePictureUrl || null,
        profilePicturePublicId: profilePicturePublicId || null,

        tenantId: tenantId || undefined,

        badgeNumber:
            role === "POLICE"
                ? badgeNumber
                : undefined,

        status: "PENDING",

        invitedBy: invite.createdBy,
        invitedAt: invite.createdAt,
    };

    // ─────────────────────────────
    // Create User
    // ─────────────────────────────

    const user = await User.create(userData);

    if (!user) {
        throw new apiError(
            500,
            "User creation failed"
        );
    }

    // ─────────────────────────────
    // Mark Invite Used
    // ─────────────────────────────

    invite.isUsed = true;
    invite.usedAt = new Date();

    await invite.save();

    // ─────────────────────────────
    // Notifications
    // ─────────────────────────────

    if (role === "POLICE") {

        const admins = await User.find({
            tenantId,
            role: "ADMIN",
            status: "APPROVED"
        });

        for (const admin of admins) {

            await NotificationService.send({
                tenantId,
                userId: admin._id,
                type: "POLICE_REGISTERED",
                title: "New Police Registration",
                message:
                    `${fullName} registered as police officer`,
                channels: ["inapp"]
            });
        }
    }

    if (role === "ADMIN") {

        const superAdmin = await User.findOne({
            isSuperAdmin: true
        });

        if (superAdmin) {

            await NotificationService.send({
                tenantId: null,
                userId: superAdmin._id,
                type: "ADMIN_REGISTERED",
                title: "New Admin Registration",
                message:
                    `${fullName} registered as admin`,
                channels: ["inapp"]
            });
        }
    }

    // ─────────────────────────────
    // Response
    // ─────────────────────────────

    return res.status(201).json(
        new apiResponse(
            201,
            {
                userId: user._id,
                email: user.email,
                role: user.role
            },
            "Registration successful"
        )
    );
    });

    static registerCitizenController = wrapAsync(async (req, res) => {

    const {
        fullName,
        email,
        password,
        confirmPassword,
        profilePicturePublicId,
        profilePictureUrl,
        phone,
        gender,
        dateOfBirth,
        address,
        idType,
        nationalIdHash
    } = req.body;

    // ─────────────────────────────
    // 1. Validate input
    // ─────────────────────────────
    if (!fullName || !email || !password || !confirmPassword) {
        throw new apiError(400, "Required fields missing");
    }

    if (password !== confirmPassword) {
        throw new apiError(400, "Password mismatch");
    }

    // ─────────────────────────────
    // 2. Prevent role injection (IMPORTANT SECURITY FIX)
    // ─────────────────────────────
    const role = "CITIZEN";

    // ─────────────────────────────
    // 3. Check existing user
    // ─────────────────────────────
    const existUser = await User.findOne({ email });
    if (existUser) {
        throw new apiError(400, "Email already exists");
    }

    const existUserByPhone = await User.findOne({ phone });
    if (existUserByPhone) {
        throw new apiError(400, "Phone number already exists");
    }

    // ─────────────────────────────
    // 4. Hash sensitive data
    // ─────────────────────────────
    const hashPassword = await bcrypt.hash(password, 10);
    const idNoHash = await bcrypt.hash(nationalIdHash, 10);

    // ─────────────────────────────
    // 5. Build user object
    // ─────────────────────────────
    const userData = {
        fullName,
        email,
        password: hashPassword,
        profilePictureUrl: profilePictureUrl || null,
        profilePicturePublicId: profilePicturePublicId || null,
        gender,
        phone,
        role, // always CITIZEN
        dateOfBirth,
        address,
        idType,
        nationalIdHash: idNoHash,

        tenantId: null, // optional (citizens are global in your system)

        status: "APPROVED",
    };

    // ─────────────────────────────
    // 6. Create user
    // ─────────────────────────────
    const user = await User.create(userData);

    if (!user) {
        throw new apiError(500, "User creation failed");
    }

    const createdUser = await User.findById(user._id).select("-password");

    // ─────────────────────────────
    // 7. Notification
    // ─────────────────────────────
    await NotificationService.send({
        tenantId: null,
        userId: user._id,
        type: "WELCOME",
        title: "Welcome to Crime Reporting System",
        message: `Hi ${fullName}, your account is active!`,
        channels: ["inapp", 
            "email"
        ]
    });

    // ─────────────────────────────
    // 8. Response
    // ─────────────────────────────
    return res.status(201).json(
        new apiResponse(201, createdUser, "Citizen registered successfully")
    );
    });


    
    static loginController = wrapAsync(async (req, res) => {

    const { email, password } = req.body;

    const user = await User.findOne({ email });

    if (!user) {
        throw new apiError(400, "Email not registered");
    }

    if (user.authProvider === "GOOGLE" && !user.password) {
        throw new apiError(
            400,
            "This account uses Google sign-in. Please continue with Google."
        );
    }

    if (typeof user.password !== "string" || !user.password) {
        throw new apiError(400, "This account does not have a password set.");
    }

    if(user.role === "ADMIN" && user.status === "APPROVED" && user.tenantId === null) {
        throw new apiError(403, "Account approved but not assigned to a tenant. Please contact administrator.");
    }
    if(user.role === "POLICE" && user.status === "APPROVED" && user.policeStationId === null) {
        throw new apiError(403, "Account approved but not assigned to a police station. Please contact administrator.");
    }

    const comparePassword = await bcrypt.compare(password, user.password);

    if (!comparePassword) {
        throw new apiError(400, "Wrong Password");
    }

    if (user.status !== "APPROVED") {
        throw new apiError(403, "Account not approved");
    }

    // ─────────────────────────────────────────
    // Access Token
    // ─────────────────────────────────────────

    const accessToken = jwt.sign(
        {
            id: user._id,
            tenantId: user.tenantId
        },
        process.env.JWT_SECRET,
        {
            expiresIn: ACCESS_TOKEN_TTL
        }
    );

    // ─────────────────────────────────────────
    // Refresh Token
    // ─────────────────────────────────────────

    const refreshTokenId = crypto.randomBytes(16).toString("hex");

    const refreshTokenSecret = crypto.randomBytes(32).toString("hex");

    const refreshToken = `${refreshTokenId}.${refreshTokenSecret}`;

    const refreshTokenHash = await bcrypt.hash(
        refreshTokenSecret,
        10
    );

    const refreshTokenFamily = crypto.randomBytes(16).toString("hex");

    const refreshTokenExpiresAt = new Date(Date.now() + REFRESH_TOKEN_TTL_MS);

    user.refreshTokenId = refreshTokenId;
    user.refreshTokenHash = refreshTokenHash;
    user.refreshTokenExpiresAt = refreshTokenExpiresAt;
    user.refreshTokenFamily = refreshTokenFamily;
    user.lastLogin = new Date();

    await user.save();
    req.user = user;

    // ─────────────────────────────────────────
    // Cookies
    // ─────────────────────────────────────────

    const accessCookieOptions = {
        httpOnly: true,
        secure: process.env.NODE_ENV === "production" ? true : false,
        sameSite: process.env.NODE_ENV === "production" ? "none" : "lax",
        maxAge: ACCESS_TOKEN_TTL_MS
    };

    const refreshCookieOptions = {
        httpOnly: true,
        secure: process.env.NODE_ENV === "production" ? true : false,
        sameSite: process.env.NODE_ENV === "production" ? "none" : "lax",
        maxAge: REFRESH_TOKEN_TTL_MS
    };

    // ─────────────────────────────────────────
    // Safe User
    // ─────────────────────────────────────────

    const userObject = user.toObject();

    delete userObject.password;
    delete userObject.nationalIdHash;
    delete userObject.refreshTokenId;
    delete userObject.refreshTokenHash;
    delete userObject.refreshTokenExpiresAt;
    delete userObject.refreshTokenFamily;

    return res
        .status(200)
        .cookie("accessToken", accessToken, accessCookieOptions)
        .cookie("refreshToken", refreshToken, refreshCookieOptions)
        .json(
            new apiResponse(
                200,
                {
                    user: userObject
                },
                "User loggedin successfully"
            )
        );
    });

    static logoutController = wrapAsync(async (req, res) => {

    const userId = req.user._id;

    // ─────────────── Clear Refresh Token from MongoDB ───────────────
    await User.findByIdAndUpdate(userId, {
        $unset: {
            refreshTokenId: 1,
            refreshTokenHash: 1,
            refreshTokenExpiresAt: 1,
            refreshTokenFamily: 1
        }
    });

    global.io?.in(`user:${userId.toString()}`).disconnectSockets(true);

    const options = {
        httpOnly: true,
        secure: false,
        sameSite: "lax"
    };

    return res
        .status(200)
        .clearCookie("accessToken", options)
        .clearCookie("refreshToken", options)
        .json(
            new apiResponse(
                200,
                null,
                "Logged out successfully"
            )
        );
    });


    static googleLoginController = wrapAsync(async (req, res) => {
        const { idToken } = req.body;
        
        if (!idToken) {
            throw new apiError(400, "ID token is required");
        }

        // ─────────────── Verify Google ID Token ───────────────
        const payload = await verifyGoogleIdToken(idToken);
        if (!payload) {
            throw new apiError(401, "Invalid ID token");
        }

        // ─────────────── Find User by Email ───────────────
        const user = await User.findOne({ email: payload.email });
        if (!user) {
            throw new apiError(404, "User not found. Please register first.");
        }

        // ─────────────── Check User Status ───────────────
        if (user.status !== "APPROVED") {
            throw new apiError(403, "Account not approved");
        }

        // ─────────────── Update Google OAuth Fields ───────────────
        if (!user.googleId) {
            user.googleId = payload.sub;
            user.authProvider = "GOOGLE";
            user.isEmailVerified = payload.email_verified;
        }

        // ─────────────── Generate Access Token ───────────────
        const accessToken = jwt.sign(
            {
                id: user._id,
                tenantId: user.tenantId
            },
            process.env.JWT_SECRET,
            { expiresIn: ACCESS_TOKEN_TTL }
        );

        // ─────────────── Generate Refresh Token ───────────────
        const refreshTokenId = crypto.randomBytes(16).toString("hex");
        const refreshTokenSecret = crypto.randomBytes(32).toString("hex");

        const refreshToken = `${refreshTokenId}.${refreshTokenSecret}`;

        const refreshTokenHash = await bcrypt.hash(refreshTokenSecret, 10);
        const refreshTokenFamily = crypto.randomBytes(16).toString("hex");
        const refreshTokenExpiresAt = new Date(Date.now() + REFRESH_TOKEN_TTL_MS);

        // ─────────────── Store Refresh Token in MongoDB ───────────────
        user.refreshTokenId = refreshTokenId;
        user.refreshTokenHash = refreshTokenHash;
        user.refreshTokenExpiresAt = refreshTokenExpiresAt;
        user.refreshTokenFamily = refreshTokenFamily;
        user.lastLogin = new Date();
        await user.save();
        req.user = user;

        // ─────────────── Cookie Options ───────────────
        const accessCookieOptions = {
            httpOnly: true,
            secure: process.env.NODE_ENV === "production" ? true : false,
            sameSite: process.env.NODE_ENV === "production" ? "none" : "lax",   
            maxAge: ACCESS_TOKEN_TTL_MS
        };
        const refreshCookieOptions = {
            httpOnly: true,
            secure: process.env.NODE_ENV === "production" ? true : false,
            sameSite: process.env.NODE_ENV === "production" ? "none" : "lax",
            maxAge: REFRESH_TOKEN_TTL_MS
        };

        const userSafe = await User.findById(user._id).select('-password -nationalIdHash');

        return res.status(200)
            .cookie("accessToken", accessToken, accessCookieOptions)
            .cookie("refreshToken", refreshToken, refreshCookieOptions)
            .json(new apiResponse(
                200,
                {
                    user: userSafe,
                },
                'User logged in successfully via Google'
            ));
    });

    static googleRegisterCitizenController = wrapAsync(async (req, res) => {
        const {
            idToken,
            phone,
            gender,
            dateOfBirth,
            address,
            idType,
            nationalIdHash,
            profilePictureUrl,
            profilePicturePublicId
        } = req.body;

        if (!idToken) {
            throw new apiError(400, "ID token is required");
        }

        // ─────────────── Verify Google ID Token ───────────────
        const payload = await verifyGoogleIdToken(idToken);
        if (!payload) {
            throw new apiError(401, "Invalid ID token");
        }

        // ─────────────── Check Existing User ───────────────
        const existingUser = await User.findOne({ email: payload.email });
        if (existingUser) {
            throw new apiError(400, "Email already registered. Please login instead.");
        }

        const existingGoogleUser = await User.findOne({
            googleId: payload.sub
        });

        if (existingGoogleUser) {
            throw new apiError(
                400,
                "This Google account is already registered. Please login instead."
            );
        }

        const existingUserByPhone = await User.findOne({ phone });
        if (existingUserByPhone) {
            throw new apiError(400, "Phone number already exists");
        }

        // ─────────────── Hash National ID ───────────────
        const hashedNationalId = await bcrypt.hash(nationalIdHash, 10);

        // ─────────────── Create Citizen User ───────────────
        const userData = {
            fullName: payload.name,
            email: payload.email,
            phone,
            gender,
            role: "CITIZEN",
            dateOfBirth,
            address,
            idType,
            nationalIdHash: hashedNationalId,
            tenantId: null,
            status: "APPROVED",
            googleId: payload.sub,
            authProvider: "GOOGLE",
            isEmailVerified: payload.email_verified,
            profilePictureUrl: profilePictureUrl || payload.picture || null,
            profilePicturePublicId: profilePicturePublicId || null
        };

        const user = await User.create(userData);
        if (!user) {
            throw new apiError(500, "User creation failed");
        }

        // ─────────────── Generate Access Token ───────────────
        const accessToken = jwt.sign(
            {
                id: user._id,
                tenantId: user.tenantId
            },
            process.env.JWT_SECRET,
            { expiresIn: ACCESS_TOKEN_TTL }
        );

        // ─────────────── Generate Refresh Token ───────────────
        const refreshTokenId = crypto.randomBytes(16).toString("hex");
        const refreshTokenSecret = crypto.randomBytes(32).toString("hex");

        const refreshToken = `${refreshTokenId}.${refreshTokenSecret}`;

        const refreshTokenHash = await bcrypt.hash(refreshTokenSecret, 10);
        const refreshTokenFamily = crypto.randomBytes(16).toString("hex");
        const refreshTokenExpiresAt = new Date(Date.now() + REFRESH_TOKEN_TTL_MS);

        // ─────────────── Store Refresh Token in MongoDB ───────────────
        user.refreshTokenId = refreshTokenId;
        user.refreshTokenHash = refreshTokenHash;
        user.refreshTokenExpiresAt = refreshTokenExpiresAt;
        user.refreshTokenFamily = refreshTokenFamily;
        user.lastLogin = new Date();
        await user.save();

        // ─────────────── Cookie Options ───────────────
        const accessCookieOptions = {
            httpOnly: true,
            secure: process.env.NODE_ENV === "production" ? true : false,
            sameSite: process.env.NODE_ENV === "production" ? "none" : "lax",
            maxAge: ACCESS_TOKEN_TTL_MS
        };
        const refreshCookieOptions = {
            httpOnly: true,
            secure: process.env.NODE_ENV === "production" ? true : false,
            sameSite: process.env.NODE_ENV === "production" ? "none" : "lax",
            maxAge: REFRESH_TOKEN_TTL_MS
        };

        const userSafe = await User.findById(user._id).select('-password -nationalIdHash');

        // ─────────────── Send Welcome Notification ───────────────
        await NotificationService.send({
            tenantId: null,
            userId: user._id,
            type: "WELCOME",
            title: "Welcome to Crime Reporting System",
            message: `Hi ${payload.name}, your account is active!`,
            channels: ["inapp", "email"]
        });

        return res.status(201)
            .cookie("accessToken", accessToken, accessCookieOptions)
            .cookie("refreshToken", refreshToken, refreshCookieOptions)
            .json(new apiResponse(
                201,
                {
                    user: userSafe,
                },
                'Citizen registered successfully via Google'
            ));
    });


    static refreshAccessTokenController = wrapAsync(async (req, res) => {

    const refreshToken = req.cookies?.refreshToken || req.body?.refreshToken;

    if (!refreshToken) {
        throw new apiError(401, "Refresh token missing");
    }

    const separatorIndex = refreshToken.indexOf(".");

    if (separatorIndex === -1) {
        throw new apiError(401, "Invalid refresh token");
    }

    const refreshTokenId = refreshToken.slice(0, separatorIndex);
    const refreshTokenSecret = refreshToken.slice(separatorIndex + 1);

    if (!refreshTokenId || !refreshTokenSecret) {
        throw new apiError(401, "Invalid refresh token");
    }

    // Direct lookup instead of scanning all users
    const user = await User.findOne({ refreshTokenId })
        .select("+refreshTokenHash +refreshTokenFamily");

    if (!user) {
        throw new apiError(401, "Invalid or expired refresh token");
    }

    // Check expiration
    const sessionExpiresAt = getSessionExpiresAt(user);
    if (!sessionExpiresAt || sessionExpiresAt <= new Date()) {
        throw new apiError(401, "Invalid or expired refresh token");
    }

    // Verify the secret against the stored hash
    const isMatch = await bcrypt.compare(
        refreshTokenSecret,
        user.refreshTokenHash
    );

    if (!isMatch) {
        throw new apiError(401, "Invalid or expired refresh token");
    }

    if (user.status !== "APPROVED") {
        throw new apiError(403, "Account not approved");
    }

    // Rotate Refresh Token
    const newRefreshTokenId = crypto.randomBytes(16).toString("hex");

    const newRefreshTokenSecret = crypto.randomBytes(32).toString("hex");

    const newRefreshToken =
        `${newRefreshTokenId}.${newRefreshTokenSecret}`;

    const newRefreshTokenHash = await bcrypt.hash(
        newRefreshTokenSecret,
        10
    );

    const refreshTokenMaxAge = sessionExpiresAt.getTime() - Date.now();
    if (refreshTokenMaxAge <= 0) {
        throw new apiError(401, "Invalid or expired refresh token");
    }

    // Keep the same family during rotation
    const refreshTokenFamily =
        user.refreshTokenFamily || crypto.randomBytes(16).toString("hex");

    user.refreshTokenId = newRefreshTokenId;
    user.refreshTokenHash = newRefreshTokenHash;
    user.refreshTokenFamily = refreshTokenFamily;

    await user.save();
    
    // New Access Token
    const newAccessToken = jwt.sign(
        {
            id: user._id,
            tenantId: user.tenantId
        },
        process.env.JWT_SECRET,
        {
            expiresIn: ACCESS_TOKEN_TTL
        }
    );


    // Cookies
    const accessCookieOptions = {
        httpOnly: true,
        secure: process.env.NODE_ENV === "production" ? true : false,
        sameSite: process.env.NODE_ENV === "production"
            ? "none"
            : "lax",
        maxAge: ACCESS_TOKEN_TTL_MS
    };

    const refreshCookieOptions = {
        httpOnly: true,
        secure: process.env.NODE_ENV === "production" ? true : false,
        sameSite: process.env.NODE_ENV === "production"
            ? "none"
            : "lax",
        maxAge: refreshTokenMaxAge
    };


    // Safe User
    const userObject = user.toObject();

    delete userObject.password;
    delete userObject.nationalIdHash;
    delete userObject.refreshTokenId;
    delete userObject.refreshTokenHash;
    delete userObject.refreshTokenExpiresAt;
    delete userObject.refreshTokenFamily;

    return res
        .status(200)
        .cookie("accessToken", newAccessToken, accessCookieOptions)
        .cookie("refreshToken", newRefreshToken, refreshCookieOptions)
        .json(
            new apiResponse(
                200,
                {
                    user: userObject
                },
                "Access token refreshed successfully"
            )
        );
    });

    static revokeRefreshTokenController = wrapAsync(async (req, res) => {
        const userId = req.user._id;

        // ─────────────── Clear from MongoDB ───────────────
        await User.findByIdAndUpdate(userId, {
            $unset: {
                refreshTokenId: "",
                refreshTokenHash: "",
                refreshTokenExpiresAt: "",
                refreshTokenFamily: ""
            }
        });

        const options = {
            httpOnly: true,
            secure: process.env.NODE_ENV === "production" ? true : false,
            sameSite: process.env.NODE_ENV === "production" ? "none" : "lax"
        };

        return res
            .status(200)
            .clearCookie("refreshToken", options)
            .json(
                new apiResponse(
                    200,
                    null,
                    "Refresh token revoked successfully"
                )
            );
    });

    static getCurrentUserController = wrapAsync(async(req, res) => {
    const currentUser = req.user;

    if (!currentUser) {
        throw new apiError(401, "User not authenticated");
    }

    // Get fresh user data from database
    const user = await User.findById(currentUser._id)
        .select('-password -nationalIdHash')
        .populate('tenantId', 'name code region')
        .populate('policeStationId', 'stationName');

    if (!user) {
        throw new apiError(404, "User not found");
    }

    // Check if user is still approved
    if (user.status !== "APPROVED") {
        throw new apiError(403, "Account not approved");
    }

    return res.status(200).json(
        new apiResponse(200, {
            user: {
                id: user._id,
                fullName: user.fullName,
                email: user.email,
                role: user.role,
                tenantId: user.tenantId,
                policeStationId: user.policeStationId,
                isStationHead: user.isStationHead || false,
                isSuperAdmin: user.isSuperAdmin || false,
                status: user.status,
                isApproved: user.status === "APPROVED",
                phone: user.phone,
                profilePictureUrl: user.profilePictureUrl,
                gender: user.gender,
                dateOfBirth: user.dateOfBirth,
                address: user.address,
                age: user.age
            }
        }, "Current user fetched successfully"))

    });

    static uploadProfilePictureController = wrapAsync(async (req, res) => {
        const currentUser = req.user;
        const file = req.file;

        if (!file) {
            throw new apiError(400, "Profile picture file is required");
        }

        // Validate file type
        const allowedTypes = ['image/png', 'image/jpeg', 'image/webp'];
        if (!allowedTypes.includes(file.mimetype)) {
            throw new apiError(400, "Only PNG, JPEG, or WebP images are allowed");
        }

        // Validate file size (max 5MB)
        if (file.size > 5 * 1024 * 1024) {
            throw new apiError(400, "File size must be less than 5MB");
        }

        try {
            let folder, filename, storageKey, imageUrl;

            if (currentUser) {
                folder = `crime_saas/profile-pictures/${currentUser._id}`;
                filename = `profile-${currentUser._id}-${crypto.randomBytes(8).toString('hex')}`;
                const oldPublicId = currentUser.profilePicturePublicId;

                const cloudinaryResult = await uploadBufferToCloudinary(file.buffer, {
                    folder,
                    resourceType: 'image',
                    filename
                });

                // Update user with new profile picture
                currentUser.profilePicturePublicId = cloudinaryResult.public_id;
                currentUser.profilePictureUrl = cloudinaryResult.secure_url;
                await currentUser.save();

                if (oldPublicId && oldPublicId !== cloudinaryResult.public_id) {
                    try {
                        await deleteFromCloudinary(oldPublicId, 'image');
                    } catch (deleteError) {
                        console.error('Failed to delete old profile picture:', deleteError);
                    }
                }

                storageKey = cloudinaryResult.public_id;
                imageUrl = cloudinaryResult.secure_url;
            } else {
                // Unauthenticated user (registration) - upload to temp folder
                const tempId = crypto.randomBytes(16).toString('hex');
                folder = `crime_saas/temp-profile-pictures/${tempId}`;
                filename = `temp-${tempId}`;

                const cloudinaryResult = await uploadBufferToCloudinary(file.buffer, {
                    folder,
                    resourceType: 'image',
                    filename
                });

                storageKey = cloudinaryResult.public_id;
                imageUrl = cloudinaryResult.secure_url;
            }

            return res.status(200).json(
                new apiResponse(200, {
                    profilePictureUrl: imageUrl,
                    profilePicturePublicId: storageKey
                }, "Profile picture uploaded successfully")
            );
        } catch (error) {
            console.error('Profile picture upload failed:', error);
            throw new apiError(500, `Failed to upload profile picture: ${error.message}`);
        }
    });

}

export default authController;
