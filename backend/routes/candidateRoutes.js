import crypto from 'crypto';
import express from 'express';
import jwt from 'jsonwebtoken';
import rateLimit from 'express-rate-limit';
import env from '../config/env.js';
import AppError from '../utils/AppError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import {
  sanitizeString, buildExperienceRows, buildCourseRows, normalizePhone, isValidPhone, isValidEmail,
  optionalString, optionalStringArray, parseOptionalDate, MAX_LENGTHS,
} from '../utils/validation.js';
import { authenticateCandidate, enforceCandidateOwnership } from '../middleware/security.js';
import { sendOTPEmail, sendWelcomeCandidateEmail } from '../services/emailService.js';
import { CANDIDATE_DEEP_INCLUDE } from '../utils/queries.js';
import logger from '../utils/logger.js';

export default function createCandidateRoutes(prisma) {
  const router = express.Router();

  // Helper — generate 6 digit OTP (cryptographically secure)
  const generateOTP = () => crypto.randomInt(100000, 1000000).toString();

  // Helper — delete expired OTPs for an email (cleanup)
  const cleanupOldOTPs = async (prismaInstance, email) => {
    await prismaInstance.otpToken.deleteMany({
      where: { email }
    });
  };

  // OTP rate limiter — 5 OTP requests per 10 min per IP
  const otpLimiter = rateLimit({
    windowMs: 10 * 60 * 1000,
    max: env.NODE_ENV === 'production' ? 5 : 50,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many OTP requests. Please try again later.' },
  });

  // Strict rate limiter for auth endpoints
  const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: env.NODE_ENV === 'production' ? 10 : 100,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many login attempts. Please try again in 15 minutes.' },
  });

  // Helper — generate, persist, and dispatch (or log in console mode) an OTP
  const issueAndDispatchOtp = async (emailLower, { isResend = false } = {}) => {
    await cleanupOldOTPs(prisma, emailLower);

    const otp = generateOTP();
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes from now

    await prisma.otpToken.create({
      data: {
        email: emailLower,
        otp,
        expiresAt,
        attempts: 0,
      },
    });

    // Only print the OTP when no real email is sent (console mode is never used in production)
    if (env.EMAIL_MODE !== 'smtp') {
      console.log('\n=========================================');
      console.log(`🔑 DEV ${isResend ? 'RESEND ' : ''}OTP CODE FOR ${emailLower}: ${otp}`);
      console.log('ℹ️  EMAIL_MODE=console — Email NOT sent');
      console.log('=========================================\n');
    }

    if (env.EMAIL_MODE === 'smtp') {
      sendOTPEmail(emailLower, otp).catch((err) => {
        logger.error(`❌ Failed to ${isResend ? 'resend' : 'send'} OTP email in background: ${err.message || err}`);
      });
    }
  };

  // ─────────────────────────────────────────────────────────────────
  // STEP 1 - TRANSMIT EMAIL OTP
  // ─────────────────────────────────────────────────────────────────
  router.post('/send-otp', otpLimiter, asyncHandler(async (req, res) => {
    const { email } = req.body;
    if (!email) throw new AppError('Email address is required', 400);

    const emailLower = String(email).trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailLower)) {
      throw new AppError('Invalid email format', 400);
    }

    await issueAndDispatchOtp(emailLower);

    res.json({
      success: true,
      message: env.EMAIL_MODE === 'smtp'
        ? 'OTP sent to your email.'
        : 'OTP logged to dev console (email skipped).',
    });
  }));

  // ─────────────────────────────────────────────────────────────────
  // STEP 2 - VALIDATE OTP & ASSIGN SESSION TOKEN
  // ─────────────────────────────────────────────────────────────────
  router.post('/verify-otp', authLimiter, asyncHandler(async (req, res) => {
    const { email, otpCode } = req.body;
    if (!email || !otpCode) throw new AppError('Email and OTP required', 400);

    const emailLower = String(email).trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailLower)) throw new AppError('Invalid email format', 400);

    const isBypass = env.ALLOW_DEV_OTP_BYPASS && String(otpCode) === '123456';

    if (isBypass) {
      await cleanupOldOTPs(prisma, emailLower);
    } else {
      // Find the latest OTP token record
      const record = await prisma.otpToken.findFirst({
        where: { email: emailLower },
        orderBy: { createdAt: 'desc' }
      });

      if (!record) {
        throw new AppError('OTP not found. Please request a new one.', 400);
      }

      // Too many attempts
      if (record.attempts >= 5) {
        await cleanupOldOTPs(prisma, emailLower);
        throw new AppError('Too many failed attempts. Please press Resend OTP to request a new code.', 400);
      }

      // Expired
      if (new Date() > record.expiresAt) {
        await cleanupOldOTPs(prisma, emailLower);
        throw new AppError('OTP expired. Please request a new one.', 400);
      }

      // Incorrect code
      if (record.otp !== String(otpCode)) {
        await prisma.otpToken.update({
          where: { id: record.id },
          data: { attempts: record.attempts + 1 }
        });
        const remaining = 6 - (record.attempts + 1);
        throw new AppError(`Invalid OTP. ${remaining} attempt${remaining === 1 ? '' : 's'} remaining.`, 400);
      }

      // OTP is valid - clean it up
      await cleanupOldOTPs(prisma, emailLower);
    }

    let candidate = await prisma.candidate.findUnique({
      where: { emailId: emailLower }
    });

    if (!candidate) {
      try {
        candidate = await prisma.candidate.create({
          data: { 
            emailId: emailLower, 
            phoneNumber1: 'EMAIL_AUTO_' + crypto.randomBytes(8).toString('hex'),
            status: 'PENDING_WIZARD', 
            source: 'USER_PORTAL' 
          }
        });
      } catch (createErr) {
        if (createErr?.code === 'P2002') {
          throw new AppError('This candidate already exists.', 409);
        }
        throw createErr;
      }
    }

    const token = jwt.sign(
      { id: candidate.id, role: 'CANDIDATE', phone: candidate.phoneNumber1, email: candidate.emailId },
      env.JWT_SECRET,
      { expiresIn: '7d' }
    );
    res.json({ success: true, token, candidateId: candidate.id, profileStatus: candidate.status });
  }));

  // ─────────────────────────────────────────────────────────────────
  // STEP 3 - RESEND OTP
  // ─────────────────────────────────────────────────────────────────
  router.post('/resend-otp', otpLimiter, asyncHandler(async (req, res) => {
    const { email } = req.body;
    if (!email) throw new AppError('Email address is required', 400);

    const emailLower = String(email).trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailLower)) {
      throw new AppError('Invalid email format', 400);
    }

    // Rate limit — don't allow resend more than once per 60 seconds
    const recentOtp = await prisma.otpToken.findFirst({
      where: { email: emailLower },
      orderBy: { createdAt: 'desc' }
    });

    if (recentOtp) {
      const secondsSinceCreated = (Date.now() - new Date(recentOtp.createdAt).getTime()) / 1000;
      if (secondsSinceCreated < 60) {
        const waitSeconds = Math.ceil(60 - secondsSinceCreated);
        throw new AppError(`Please wait ${waitSeconds} seconds before requesting a new OTP.`, 429);
      }
    }

    await issueAndDispatchOtp(emailLower, { isResend: true });

    res.json({
      success: true,
      message: env.EMAIL_MODE === 'smtp'
        ? 'New OTP sent to your email.'
        : 'New OTP logged to dev console (email skipped).',
    });
  }));

  // ─────────────────────────────────────────────────────────────────
  // INTERMEDIATE PROFILE SAVE ENGINE
  // ─────────────────────────────────────────────────────────────────
  router.post('/save-wizard-step', authenticateCandidate, enforceCandidateOwnership, asyncHandler(async (req, res) => {
    const { candidateId, sectionIndex } = req.body;
    const p = req.body.updatedPayload && typeof req.body.updatedPayload === 'object' ? req.body.updatedPayload : {};
    const effectiveId = candidateId || req.candidate.id;

    if (parseInt(effectiveId, 10) !== parseInt(req.candidate.id, 10)) {
      throw new AppError('You can only update your own profile', 403);
    }

    const section = Number(sectionIndex);
    if (![1, 2, 3].includes(section)) {
      throw new AppError('sectionIndex must be 1, 2 or 3', 400);
    }

    if (section === 1) {
      // Same rules as the wizard form (ProfileWizard.jsx), enforced server-side
      const textFields = {
        fullName: 100, sex: 20, maritalStatus: 20, dob: 30, phoneNumber1: 20, phoneNumber2: 20,
        familyPhonePrimary: 20, familyPhoneBackup: 20, secondaryEmailId: MAX_LENGTHS.email,
        presentAddress: 1000, presentDistrict: 100, presentState: 100,
        permanentAddress: 1000, permanentDistrict: 100, permanentState: 100,
      };
      for (const [field, max] of Object.entries(textFields)) optionalString(p[field], field, max);

      const phone1 = p.phoneNumber1 ? normalizePhone(p.phoneNumber1) : undefined;
      if (phone1 !== undefined && !isValidPhone(phone1, { required: true })) {
        throw new AppError('Enter a valid 10-digit mobile number', 400);
      }
      const phone2 = p.phoneNumber2 ? normalizePhone(p.phoneNumber2) : null;
      if (phone2 && !isValidPhone(phone2)) {
        throw new AppError('Enter a valid 10-digit alternate mobile number', 400);
      }
      // Family numbers have no format rule in the form (may be landlines): allow phone characters only
      for (const field of ['familyPhonePrimary', 'familyPhoneBackup']) {
        if (p[field] && !/^[0-9+()\-\s]{6,20}$/.test(p[field])) {
          throw new AppError(`Invalid ${field}`, 400);
        }
      }
      if (p.secondaryEmailId && !isValidEmail(p.secondaryEmailId)) {
        throw new AppError('Please enter a valid secondary email address', 400);
      }
      const dob = parseOptionalDate(p.dob, 'date of birth', { birthDate: true });

      // 🛡️ Check if another candidate has the same phoneNumber1 to prevent database conflict
      if (phone1) {
        const existing = await prisma.candidate.findFirst({
          where: {
            phoneNumber1: phone1,
            NOT: { id: req.candidate.id }
          }
        });
        if (existing) {
          throw new AppError('This primary mobile number is already registered to another account', 409);
        }
      }

      await prisma.candidate.update({
        where: { id: req.candidate.id },
        data: {
          fullName: sanitizeString(p.fullName, 100),
          dob,
          sex: sanitizeString(p.sex, 20),
          maritalStatus: sanitizeString(p.maritalStatus, 20),
          phoneNumber1: phone1, // undefined keeps the current value
          phoneNumber2: phone2,
          familyPhonePrimary: p.familyPhonePrimary?.trim() || null,
          familyPhoneBackup: p.familyPhoneBackup?.trim() || null,
          // emailId is intentionally not updatable here: it is the OTP-verified login identity
          secondaryEmailId: p.secondaryEmailId?.trim().toLowerCase() || null,
          presentAddress: sanitizeString(p.presentAddress, 500),
          presentDistrict: sanitizeString(p.presentDistrict, 50),
          presentState: sanitizeString(p.presentState, 50),
          permanentAddress: sanitizeString(p.permanentAddress, 500),
          permanentDistrict: sanitizeString(p.permanentDistrict, 50),
          permanentState: sanitizeString(p.permanentState, 50),
        },
      });
    } else if (section === 2) {
      optionalStringArray(p.jobRoles, 'jobRoles', { maxItems: 50, maxLength: 100 });
      optionalStringArray(p.preferredDistricts, 'preferredDistricts', { maxItems: 50, maxLength: 100 });
      optionalStringArray(p.languagesKnown, 'languagesKnown', { maxItems: 50, maxLength: 100 });
      optionalString(p.expectedSalary, 'expectedSalary', MAX_LENGTHS.salary);

      await prisma.candidate.update({
        where: { id: req.candidate.id },
        data: {
          jobRoles: { set: Array.isArray(p.jobRoles) ? p.jobRoles.map(r => sanitizeString(r, 100)) : [] },
          preferredDistricts: { set: Array.isArray(p.preferredDistricts) ? p.preferredDistricts.map(d => sanitizeString(d, 50)) : [] },
          expectedSalary: sanitizeString(p.expectedSalary, 50),
          languagesKnown: { set: Array.isArray(p.languagesKnown) ? p.languagesKnown.map(l => sanitizeString(l, 50)) : [] },
        },
      });
    } else if (section === 3) {
      for (const field of ['education', 'technical', 'experience']) {
        if (p[field] !== undefined && p[field] !== null && (!Array.isArray(p[field]) || p[field].length > 30)) {
          throw new AppError(`${field} must be a list of up to 30 entries`, 400);
        }
      }
      // Wizard rows are only kept when they name an institution (as before)
      const withInstitution = (rows) => (Array.isArray(rows) ? rows.filter((item) => typeof item?.institution === 'string' && item.institution.trim()) : []);
      const education = buildCourseRows(req.candidate.id, withInstitution(p.education));
      const technical = buildCourseRows(req.candidate.id, withInstitution(p.technical));
      const experience = buildExperienceRows(req.candidate.id, p.experience);

      // One transaction: a failed insert can no longer leave the profile with its history wiped
      await prisma.$transaction(async (tx) => {
        await tx.candidateEducation.deleteMany({ where: { candidateId: req.candidate.id } });
        await tx.candidateTechnical.deleteMany({ where: { candidateId: req.candidate.id } });
        await tx.candidateExperience.deleteMany({ where: { candidateId: req.candidate.id } });
        if (education.length) await tx.candidateEducation.createMany({ data: education });
        if (technical.length) await tx.candidateTechnical.createMany({ data: technical });
        if (experience.length) await tx.candidateExperience.createMany({ data: experience });
      });
    }
    res.json({ success: true, message: 'Section baseline checkpoint saved successfully' });
  }));

  // ─────────────────────────────────────────────────────────────────
  // SUBMIT ROSTER REGISTRATION PROFILE
  // ─────────────────────────────────────────────────────────────────
  router.post('/finalize', authenticateCandidate, asyncHandler(async (req, res) => {
    const candidate = await prisma.candidate.findUnique({
      where: { id: req.candidate.id },
      select: { fullName: true, emailId: true, status: true }
    });
    
    if (!candidate) throw new AppError('Candidate not found', 404);

    // Only profiles that haven't entered the admin pipeline yet move to PENDING_ADMIN_CALL.
    // Statuses set by admins (VERIFIED, PLACED, BLACKLISTED, ...) must not be reset by the candidate.
    const isFirstSubmission = candidate.status === 'PENDING_WIZARD';
    const canEnterPipeline = isFirstSubmission || candidate.status === 'NEW';
    const newStatus = canEnterPipeline ? 'PENDING_ADMIN_CALL' : candidate.status;

    if (canEnterPipeline) {
      await prisma.candidate.update({ where: { id: req.candidate.id }, data: { status: newStatus } });
    }

    // Welcome email is decided server-side only: once, on the first self-registered submission.
    // (Admin-created candidates already receive it when the admin creates them.)
    if (isFirstSubmission && candidate.emailId) {
      sendWelcomeCandidateEmail(candidate.emailId, candidate.fullName).catch(err => {
        logger.error(`Failed sending welcome candidate email async: ${err.message}`);
      });
    }
    res.json({ success: true, status: newStatus });
  }));

  // ─────────────────────────────────────────────────────────────────
  // READ COMPLETE DEEP PROFILE DATA
  // ─────────────────────────────────────────────────────────────────
  router.get('/profile/:candidateId', authenticateCandidate, enforceCandidateOwnership, asyncHandler(async (req, res) => {
    const candidate = await prisma.candidate.findUnique({
      where: { id: req.candidate.id },
      include: CANDIDATE_DEEP_INCLUDE
    });
    if (!candidate) throw new AppError('Candidate not found', 404);
    res.json({ success: true, candidate });
  }));

  return router;
}
