import express from 'express';
import jwt from 'jsonwebtoken';
import rateLimit from 'express-rate-limit';
import env from '../config/env.js';
import AppError from '../utils/AppError.js';
import { asyncHandler } from '../utils/asyncHandler.js';
import { hashPassword, verifyPassword } from '../utils/password.js';
import { validateEmployerInput, sanitizeString, MAX_LENGTHS, buildJobData } from '../utils/validation.js';
import { authenticateEmployer, enforceEmployerOwnership } from '../middleware/security.js';
import { sendWelcomeEmployerEmail } from '../services/emailService.js';

const EMPLOYER_STATUS_MESSAGES = {
  PENDING_VERIFICATION: 'Your account is awaiting verification by our team.',
  REJECTED: 'Your account registration was not approved.',
  SUSPENDED: 'Your account has been blocked.',
};

export default function createEmployerRoutes(prisma) {
  const router = express.Router();

  // Re-checks the employer's current status on every authenticated request,
  // so suspending/rejecting an employer takes effect immediately (not when the JWT expires).
  const requireActiveEmployer = asyncHandler(async (req, res, next) => {
    const employer = await prisma.employer.findUnique({
      where: { id: req.employer.id },
      select: { status: true },
    });
    if (!employer) throw new AppError('Employer account not found.', 401);
    if (employer.status !== 'ACTIVE') {
      throw new AppError(EMPLOYER_STATUS_MESSAGES[employer.status] || 'Your account is not active.', 403);
    }
    next();
  });
  const employerAuth = [authenticateEmployer, requireActiveEmployer];

  const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: env.NODE_ENV === 'production' ? 10 : 100,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many login attempts. Please try again in 15 minutes.' },
  });

  // ─────────────────────────────────────────────────────────────────
  // EMPLOYER REGISTRATION
  // ─────────────────────────────────────────────────────────────────
  router.post('/signup', authLimiter, asyncHandler(async (req, res) => {
    const { companyName, email, phoneNumber, password } = req.body;

    const validationErrors = validateEmployerInput({ companyName, email, phoneNumber, password });
    if (validationErrors.length) {
      throw new AppError(validationErrors[0], 400);
    }

    const normalizedEmail = email.trim().toLowerCase();
    const normalizedPhone = String(phoneNumber).replace(/\D/g, '').slice(-10);

    const existing = await prisma.employer.findFirst({
      where: { OR: [{ email: normalizedEmail }, { phoneNumber: normalizedPhone }] }
    });
    if (existing) throw new AppError('Email or Phone already registered.', 400);

    const hashedPassword = await hashPassword(password);

    const employer = await prisma.employer.create({
      data: {
        companyName: sanitizeString(companyName, 200),
        email: normalizedEmail,
        phoneNumber: normalizedPhone,
        password: hashedPassword,
        // Self-registered employers must be verified by an admin before they can log in
        status: 'PENDING_VERIFICATION',
      }
    });

    sendWelcomeEmployerEmail(employer.email, employer.companyName).catch(err => {
      console.error(`Failed sending welcome employer email async: ${err.message}`);
    });

    res.status(201).json({
      success: true,
      status: 'PENDING_VERIFICATION',
      message: 'Account created. Our team will verify your company before you can log in.',
    });
  }));

  // ─────────────────────────────────────────────────────────────────
  // EMPLOYER LOGIN
  // ─────────────────────────────────────────────────────────────────
  router.post('/login', authLimiter, asyncHandler(async (req, res) => {
    const { identifier, password } = req.body;

    if (typeof identifier !== 'string' || typeof password !== 'string' || !identifier.trim() || !password.trim()) {
      throw new AppError('Email/phone and password are required.', 400);
    }

    const employer = await prisma.employer.findFirst({
      where: { OR: [{ email: identifier.trim().toLowerCase() }, { phoneNumber: identifier.trim() }] }
    });

    if (!employer) throw new AppError('Invalid credentials.', 401);

    const passwordValid = await verifyPassword(password, employer.password);
    if (!passwordValid) throw new AppError('Invalid credentials.', 401);

    if (employer.status !== 'ACTIVE') {
      throw new AppError(EMPLOYER_STATUS_MESSAGES[employer.status] || 'Your account is not active.', 403);
    }

    const token = jwt.sign({ id: employer.id, role: 'EMPLOYER' }, env.JWT_SECRET, { expiresIn: '7d' });
    res.status(200).json({
      success: true,
      token,
      employerId: employer.id,
      companyName: employer.companyName,
      email: employer.email,
      phoneNumber: employer.phoneNumber
    });
  }));

  // ─────────────────────────────────────────────────────────────────
  // CONCURRENT DEMAND COMPILATION PLACEMENT
  // ─────────────────────────────────────────────────────────────────
  router.post('/jobs', ...employerAuth, asyncHandler(async (req, res) => {
    const { jobs } = req.body;

    if (!Array.isArray(jobs) || jobs.length === 0) {
      throw new AppError('At least one job is required.', 400);
    }
    if (jobs.length > 50) {
      throw new AppError('Maximum 50 jobs per request.', 400);
    }

    const jobData = jobs.map(job => ({
      ...buildJobData(job),
      employerId: req.employer.id,
    }));

    await prisma.jobRequirement.createMany({ data: jobData });
    res.status(201).json({ success: true });
  }));

  // ─────────────────────────────────────────────────────────────────
  // BLIND SELECTION AUTOMATED MATCHING ENGINE
  // ─────────────────────────────────────────────────────────────────
  const EMPLOYER_MATCH_LIMIT = 50;

  router.get('/orders/:employerId', ...employerAuth, enforceEmployerOwnership, asyncHandler(async (req, res) => {
    const jobs = await prisma.jobRequirement.findMany({
      where: { employerId: req.employer.id, isActive: true },
      orderBy: { createdAt: 'desc' }
    });

    const enrichedJobs = await Promise.all(jobs.map(async (job) => {
      const matchWhere = {
        status: { not: 'PENDING_WIZARD' },
        jobRoles: { has: job.roleTitle },
        OR: [
          { preferredDistricts: { hasSome: (job.location || []).length > 0 ? job.location : [] } },
          { preferredDistricts: { has: 'All Locations' } },
          { preferredDistricts: { isEmpty: true } }
        ]
      };
      // Each job shows at most EMPLOYER_MATCH_LIMIT profiles; matchCount is the full total
      const [matches, matchCount] = await Promise.all([
        prisma.candidate.findMany({
          where: matchWhere,
          // Blind matching: only load the non-identifying fields employers are allowed to see
          select: {
            id: true,
            presentDistrict: true,
            sex: true,
            education: { select: { course: true } },
            experience: { select: { fromYear: true, toYear: true } },
          },
          orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
          take: EMPLOYER_MATCH_LIMIT,
        }),
        prisma.candidate.count({ where: matchWhere }),
      ]);

      const anonymizedMatches = matches.map(c => {
        let totalExp = 0;
        c.experience.forEach(exp => {
          if(exp.fromYear && exp.toYear) totalExp += (parseInt(exp.toYear, 10) - parseInt(exp.fromYear, 10));
        });

        const topEdu = c.education.length > 0 ? c.education[0].course : 'Not Specified';

        return {
          id: c.id,
          candidateIdNumber: `HB-${String(c.id).padStart(4, '0')}`,
          experienceYears: totalExp > 0 ? `${totalExp} Years` : 'Fresher',
          topEducation: topEdu,
          location: c.presentDistrict || 'Unknown',
          gender: c.sex || 'Not Specified',
        };
      });

      return { ...job, matchedCandidates: anonymizedMatches, matchCount };
    }));

    res.status(200).json({ success: true, jobs: enrichedJobs });
  }));

  // ─────────────────────────────────────────────────────────────────
  // UPDATE REQUISITION DETAILS
  // ─────────────────────────────────────────────────────────────────
  router.put('/orders/:orderId', ...employerAuth, asyncHandler(async (req, res) => {
    // Same rules as job creation; the role title itself is not editable here (as before)
    const { roleTitle, ...editable } = req.body || {};
    const jobUpdate = buildJobData(editable, { partial: true });
    const { orderId } = req.params;

    const order = await prisma.jobRequirement.findFirst({
      where: { id: orderId, employerId: req.employer.id, isActive: true }
    });
    if (!order) throw new AppError('Active job requirement not found.', 404);

    const effectiveMin = jobUpdate.minAge ?? order.minAge;
    const effectiveMax = jobUpdate.maxAge ?? order.maxAge;
    if (effectiveMin > effectiveMax) {
      throw new AppError('Minimum age cannot be greater than maximum age', 400);
    }

    const updated = await prisma.jobRequirement.update({
      where: { id: orderId },
      data: jobUpdate,
    });

    res.status(200).json({ success: true, job: updated });
  }));

  // ─────────────────────────────────────────────────────────────────
  // REQUISITION CLOSURE (SOFT DELETE)
  // ─────────────────────────────────────────────────────────────────
  router.delete('/orders/:orderId', ...employerAuth, asyncHandler(async (req, res) => {
    const { orderId } = req.params;
    
    const order = await prisma.jobRequirement.findFirst({
      where: { id: orderId, employerId: req.employer.id }
    });
    if (!order) throw new AppError('Order not found.', 404);

    await prisma.jobRequirement.update({ where: { id: orderId }, data: { isActive: false } });
    res.status(200).json({ success: true });
  }));

  // GET PROFILE DETAILS
  router.get('/profile', ...employerAuth, asyncHandler(async (req, res) => {
    const employer = await prisma.employer.findUnique({
      where: { id: req.employer.id },
      select: { id: true, companyName: true, email: true, phoneNumber: true }
    });
    if (!employer) throw new AppError('Employer profile not found.', 404);
    res.status(200).json({ success: true, employer });
  }));

  // UPDATE PROFILE (EMAIL AND PASSWORD)
  // authLimiter also caps guessing of currentPassword by someone holding a stolen token
  router.put('/profile', authLimiter, ...employerAuth, asyncHandler(async (req, res) => {
    const { email, password, currentPassword } = req.body;
    const employerId = req.employer.id;

    // Changing the login email or password requires re-entering the current password,
    // so a stolen token alone can't be turned into a permanent account takeover.
    if (email !== undefined || password !== undefined) {
      if (typeof currentPassword !== 'string' || !currentPassword) {
        throw new AppError('Current password is required.', 400);
      }
      const current = await prisma.employer.findUnique({
        where: { id: employerId },
        select: { password: true },
      });
      if (!current || !(await verifyPassword(currentPassword, current.password))) {
        throw new AppError('Current password is incorrect.', 400);
      }
    }

    const data = {};

    if (email !== undefined) {
      const trimmedEmail = String(email).trim().toLowerCase();
      if (!trimmedEmail) {
        throw new AppError('Email address cannot be empty.', 400);
      }
      
      const emailRegex = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;
      if (!emailRegex.test(trimmedEmail)) {
        throw new AppError('Invalid email format.', 400);
      }

      // Check duplicates
      const existing = await prisma.employer.findFirst({
        where: { email: trimmedEmail, NOT: { id: employerId } }
      });
      if (existing) {
        throw new AppError('Email address is already registered by another account.', 400);
      }

      data.email = trimmedEmail;
    }

    if (password !== undefined) {
      const trimmedPassword = String(password).trim();
      if (trimmedPassword.length < 8 || trimmedPassword.length > MAX_LENGTHS.password) {
        throw new AppError(`Password must be 8-${MAX_LENGTHS.password} characters.`, 400);
      }
      data.password = await hashPassword(trimmedPassword);
    }

    if (Object.keys(data).length === 0) {
      throw new AppError('No changes provided.', 400);
    }

    const updated = await prisma.employer.update({
      where: { id: employerId },
      data
    });

    res.status(200).json({
      success: true,
      message: 'Profile updated successfully.',
      companyName: updated.companyName,
      email: updated.email
    });
  }));

  return router;
}
