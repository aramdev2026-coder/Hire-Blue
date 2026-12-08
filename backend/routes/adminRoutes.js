import express from 'express';
import { sendRouteError } from '../utils/httpErrors.js';
import { authenticateAdmin, requireActiveAdmin, requireRole } from '../middleware/auth.js';
import {
  enrichCandidateWithSourceLabel,
  serializeEmployer,
  EMPLOYER_PUBLIC_SELECT,
} from '../utils/serializers.js';
import {
  sanitizeString, validateCandidateInput, normalizePhone, buildExperienceRows, buildCourseRows, buildJobData,
  MAX_LENGTHS, EMPLOYER_STATUSES, requireOneOf, optionalString, isValidEmail, parseOptionalDate,
} from '../utils/validation.js';
import { hashPassword } from '../utils/password.js';
import {
  updateCandidateStatus,
  assignCandidates,
  buildCandidateFilters,
  findDuplicatePhones,
  buildCandidateSearch,
  parsePagination,
  paginationMeta,
} from '../services/candidateService.js';
import { createFullCandidate } from '../services/createCandidate.js';
import { CANDIDATE_DEEP_INCLUDE, countGroupedBy } from '../utils/queries.js';
import { sendWelcomeEmployerEmail } from '../services/emailService.js';

export default function createAdminRoutes(prisma) {
  const router = express.Router();
  router.use(authenticateAdmin, requireActiveAdmin(prisma), requireRole(['ADMIN', 'SUPER_ADMIN']));

  async function getAdminMap() {
    const admins = await prisma.admin.findMany({ select: { id: true, name: true, role: true } });
    return Object.fromEntries(admins.map((a) => [a.id, a]));
  }

  router.get('/employers', async (req, res) => {
    try {
      const { status } = req.query;
      const filters = status ? { status: requireOneOf(status, EMPLOYER_STATUSES, 'status filter') } : {};
      const employers = await prisma.employer.findMany({
        where: filters,
        include: { jobs: true, approvedBy: { select: { id: true, name: true } } },
        orderBy: { createdAt: 'desc' },
      });
      res.json({ success: true, employers: employers.map(serializeEmployer) });
    } catch (err) {
      sendRouteError(res, err, 'Failed to fetch employers', 'Fetch employers:');
    }
  });

  router.post('/employers', async (req, res) => {
    try {
      const { companyName, phoneNumber, email, password, status = 'ACTIVE' } = req.body;
      optionalString(companyName, 'Company Name', 200);
      optionalString(phoneNumber, 'Phone Number', 20);
      optionalString(email, 'Email', MAX_LENGTHS.email);

      if (!companyName?.trim()) {
        return res.status(400).json({ error: 'Company Name is required' });
      }
      if (!phoneNumber?.trim()) {
        return res.status(400).json({ error: 'Phone Number is required' });
      }
      if (email?.trim() && !isValidEmail(email)) {
        return res.status(400).json({ error: 'Invalid email address' });
      }

      const normalizedPhone = String(phoneNumber).replace(/\D/g, '').slice(-10);
      if (normalizedPhone.length !== 10) {
        return res.status(400).json({ error: 'Phone number must be a valid 10-digit number' });
      }

      // No default password: every employer account must get its own initial password
      const pwd = typeof password === 'string' ? password.trim() : '';
      if (pwd.length < 8 || pwd.length > MAX_LENGTHS.password) {
        return res.status(400).json({ error: `Initial password must be 8-${MAX_LENGTHS.password} characters` });
      }

      if (!EMPLOYER_STATUSES.includes(status)) {
        return res.status(400).json({ error: 'Invalid status' });
      }

      // Generate a unique placeholder email if optional email is not specified
      const normalizedEmail = email?.trim()
        ? email.trim().toLowerCase()
        : `employer-${normalizedPhone}@aramftc.com`;

      // Check duplicates
      const existing = await prisma.employer.findFirst({
        where: { OR: [{ email: normalizedEmail }, { phoneNumber: normalizedPhone }] }
      });
      if (existing) {
        return res.status(409).json({ error: 'Email or Phone Number is already registered.' });
      }

      const hashedPassword = await hashPassword(pwd);

      const created = await prisma.employer.create({
        data: {
          companyName: sanitizeString(companyName, 200),
          email: normalizedEmail,
          phoneNumber: normalizedPhone,
          password: hashedPassword,
          status,
          approvedById: status === 'ACTIVE' ? req.admin.id : null,
          approvedAt: status === 'ACTIVE' ? new Date() : null,
        }
      });

      if (created && created.email && !created.email.endsWith('@aramftc.com')) {
        sendWelcomeEmployerEmail(created.email, created.companyName).catch(err => {
          console.error(`Failed sending welcome employer email async: ${err.message}`);
        });
      }

      res.status(201).json({ success: true, employer: serializeEmployer(created) });
    } catch (err) {
      sendRouteError(res, err, 'Failed to create employer account', 'Create employer:');
    }
  });

  router.put('/employers/:id/status', async (req, res) => {
    const { id } = req.params;
    const { status } = req.body;
    if (!EMPLOYER_STATUSES.includes(status)) {
      return res.status(400).json({ error: 'Invalid status' });
    }
    try {
      const data = { status };
      if (status === 'ACTIVE') {
        data.approvedById = req.admin.id;
        data.approvedAt = new Date();
      }
      const employer = await prisma.employer.update({ where: { id }, data });
      res.json({ success: true, employer: serializeEmployer(employer) });
    } catch (err) {
      sendRouteError(res, err, 'Failed to update employer', 'Update employer:');
    }
  });

  router.post('/employers/:id/jobs', async (req, res) => {
    const { id } = req.params;
    const { jobs } = req.body;

    if (!Array.isArray(jobs) || jobs.length === 0) {
      return res.status(400).json({ error: 'At least one job is required.' });
    }
    if (jobs.length > 50) {
      return res.status(400).json({ error: 'Maximum 50 jobs per request.' });
    }

    try {
      const jobData = jobs.map(job => ({
        employerId: id,
        ...buildJobData({ maritalStatus: 'No Preference', ...job }),
      }));

      const employer = await prisma.employer.findUnique({ where: { id } });
      if (!employer) return res.status(404).json({ error: 'Employer not found' });

      await prisma.jobRequirement.createMany({ data: jobData });
      res.status(201).json({ success: true, message: 'Jobs added successfully' });
    } catch (err) {
      sendRouteError(res, err, 'Failed to create job requirements', 'Admin create employer jobs:');
    }
  });

  router.get('/candidates', async (req, res) => {
    try {
      // Filtering, search and paging all happen in the database (previously every
      // candidate with all relations was loaded into memory and filtered in JS).
      const search = buildCandidateSearch(req.query.search);
      const where = { AND: [buildCandidateFilters(req.query), search] };
      const paging = parsePagination(req.query);

      // Status counts use the same district/role/age/search filters, ignoring the status filter
      const countWhere = { AND: [buildCandidateFilters({ ...req.query, status: undefined }), search] };

      const [candidates, total, countsRaw, adminMap] = await Promise.all([
        prisma.candidate.findMany({
          where,
          include: {
            ...CANDIDATE_DEEP_INCLUDE,
            createdBy: { select: { id: true, name: true, role: true } },
            assignedTo: { select: { id: true, name: true } },
            shortlistedJob: { include: { employer: { select: { id: true, companyName: true } } } },
          },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          skip: paging.skip,
          take: paging.take,
        }),
        prisma.candidate.count({ where }),
        prisma.candidate.groupBy({ by: ['status'], _count: { id: true }, where: countWhere }),
        getAdminMap(),
      ]);

      const statusCounts = Object.fromEntries(
        countsRaw.map(item => [item.status, item._count.id])
      );

      res.json({
        success: true,
        candidates: candidates.map((c) => enrichCandidateWithSourceLabel(c, adminMap)),
        statusCounts,
        pagination: paginationMeta(paging, total),
      });
    } catch (err) {
      sendRouteError(res, err, 'Failed to fetch candidates', 'Fetch candidates:');
    }
  });

  router.get('/candidates/duplicates', async (req, res) => {
    try {
      const duplicates = await findDuplicatePhones(prisma);
      res.json({ success: true, duplicates });
    } catch (err) {
      sendRouteError(res, err, 'Failed to detect duplicates', 'Duplicate detection:');
    }
  });

  router.post('/candidates/assign', async (req, res) => {
    const { candidateIds, subAdminId, subAdminIds, strategy } = req.body;

    // Validate candidateIds are integers
    if (!Array.isArray(candidateIds) || candidateIds.some(id => typeof id !== 'number' || !Number.isInteger(id))) {
      return res.status(400).json({ error: 'candidateIds must be an array of integers' });
    }

    try {
      const result = await assignCandidates(prisma, {
        candidateIds,
        subAdminId,
        subAdminIds,
        strategy,
        assignedById: req.admin.id,
      });
      res.json({ success: true, ...result });
    } catch (err) {
      sendRouteError(res, err, 'Failed to assign candidates', 'Assign candidates:');
    }
  });

  router.get('/candidates/:id', async (req, res) => {
    try {
      const candidateId = parseInt(req.params.id, 10);
      if (isNaN(candidateId)) return res.status(400).json({ error: 'Invalid candidate ID' });

      const candidate = await prisma.candidate.findUnique({
        where: { id: candidateId },
        include: {
          ...CANDIDATE_DEEP_INCLUDE,
          createdBy: { select: { id: true, name: true } },
          assignedTo: { select: { id: true, name: true } },
          shortlistedJob: { include: { employer: { select: EMPLOYER_PUBLIC_SELECT } } },
        },
      });
      if (!candidate) return res.status(404).json({ error: 'Candidate not found' });
      const adminMap = await getAdminMap();
      res.json({ success: true, candidate: enrichCandidateWithSourceLabel(candidate, adminMap) });
    } catch (err) {
      sendRouteError(res, err, 'Failed to fetch candidate', 'Fetch candidate:');
    }
  });

  router.post('/candidates', async (req, res) => {
    const body = {
      ...req.body,
      phoneNumber1: normalizePhone(req.body.phoneNumber1),
      phoneNumber2: req.body.phoneNumber2 ? normalizePhone(req.body.phoneNumber2) : null,
      familyPhonePrimary: req.body.familyPhonePrimary ? normalizePhone(req.body.familyPhonePrimary) : null,
      familyPhoneBackup: req.body.familyPhoneBackup ? normalizePhone(req.body.familyPhoneBackup) : null,
    };

    const validationErrors = validateCandidateInput(body);
    if (validationErrors.length) {
      return res.status(400).json({ error: validationErrors[0], errors: validationErrors });
    }

    if (!body.fullName || !body.phoneNumber1) {
      return res.status(400).json({ error: 'fullName and phoneNumber1 are required' });
    }

    try {
      const existing = await prisma.candidate.findUnique({ where: { phoneNumber1: body.phoneNumber1 } });
      if (existing) {
        return res.status(409).json({ error: 'A candidate with this phone number already exists' });
      }

      // Sanitize string inputs
      body.fullName = sanitizeString(body.fullName, 100);
      body.presentAddress = body.presentAddress ? sanitizeString(body.presentAddress, 500) : null;
      body.permanentAddress = body.permanentAddress ? sanitizeString(body.permanentAddress, 500) : null;

      const source = req.admin.role === 'SUPER_ADMIN' ? 'SUPER_ADMIN' : 'ADMIN';
      const candidate = await createFullCandidate(
        prisma,
        {
          ...body,
          source,
          createdById: req.admin.id,
          assignedToId: body.assignedToId || null,
          status: 'NEW',
        },
        { changedById: req.admin.id },
      );

      const adminMap = await getAdminMap();
      res.status(201).json({ success: true, candidate: enrichCandidateWithSourceLabel(candidate, adminMap) });
    } catch (err) {
      sendRouteError(res, err, 'Failed to create candidate', 'Admin create candidate:');
    }
  });

  router.put('/candidates/:id/status', async (req, res) => {
    const candidateId = parseInt(req.params.id, 10);
    if (isNaN(candidateId)) return res.status(400).json({ error: 'Invalid candidate ID' });

    const { status, shortlistedJobId, note } = req.body;

    try {
      const updated = await updateCandidateStatus(prisma, {
        candidateId,
        status,
        shortlistedJobId,
        changedById: req.admin.id,
        note,
      });
      res.json({ success: true, candidate: updated });
    } catch (err) {
      sendRouteError(res, err, 'Failed to update status', 'Admin status update:');
    }
  });

  router.get('/sub-admins', async (req, res) => {
    try {
      const subAdmins = await prisma.admin.findMany({
        where: { role: 'SUB_ADMIN' },
        select: {
          id: true,
          name: true,
          email: true,
          phone: true,
          region: true,
          isActive: true,
          lastLoginAt: true,
          createdAt: true,
        },
        orderBy: { name: 'asc' },
      });

      // Three grouped queries total, instead of three counts per sub-admin
      const ids = subAdmins.map((sa) => sa.id);
      const [assigned, added, placed] = await Promise.all([
        countGroupedBy(prisma.candidate, 'assignedToId', { assignedToId: { in: ids }, status: { notIn: ['PLACED', 'INACTIVE', 'BLACKLISTED', 'PENDING_WIZARD'] } }),
        countGroupedBy(prisma.candidate, 'createdById', { createdById: { in: ids }, status: { not: 'PENDING_WIZARD' } }),
        countGroupedBy(prisma.candidate, 'createdById', { createdById: { in: ids }, status: 'PLACED' }),
      ]);
      const enriched = subAdmins.map((sa) => ({
        ...sa,
        assignedCount: assigned.get(sa.id) || 0,
        addedCount: added.get(sa.id) || 0,
        placedCount: placed.get(sa.id) || 0,
      }));

      res.json({ success: true, subAdmins: enriched });
    } catch (err) {
      sendRouteError(res, err, 'Failed to fetch sub-admins', 'List sub-admins:');
    }
  });

  router.get('/jobs', async (req, res) => {
    try {
      const { location, employerId, district, role } = req.query;
      for (const [key, value] of Object.entries({ location, employerId, district, role })) {
        optionalString(value, key, 200);
      }
      const filters = { isActive: true };
      if (location || district) filters.location = { has: location || district };
      if (employerId) filters.employerId = employerId;
      if (role) filters.roleTitle = role;

      const jobs = await prisma.jobRequirement.findMany({
        where: filters,
        include: { employer: { select: { id: true, companyName: true } } },
        orderBy: { createdAt: 'desc' },
      });

      const jobsWithEmployerName = jobs.map((j) => ({
        ...j,
        employerName: j.employer?.companyName,
      }));

      res.json({ success: true, jobs: jobsWithEmployerName });
    } catch (err) {
      sendRouteError(res, err, 'Failed to fetch jobs', 'Fetch jobs:');
    }
  });

  router.get('/employers/:id/jobs', async (req, res) => {
    try {
      const employer = await prisma.employer.findUnique({
        where: { id: req.params.id },
        include: { jobs: true },
      });
      if (!employer) return res.status(404).json({ error: 'Employer not found' });
      res.json({ success: true, employer: serializeEmployer(employer), jobs: employer.jobs });
    } catch (err) {
      sendRouteError(res, err, 'Failed to fetch employer jobs', 'Fetch employer jobs:');
    }
  });

  // Matches are capped per request; the response's totalMatches carries the full count.
  const MATCH_LIMIT = 200;
  const findMatches = async (where) => {
    const [matches, totalMatches] = await Promise.all([
      prisma.candidate.findMany({
        where,
        include: { experience: true },
        orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
        take: MATCH_LIMIT,
      }),
      prisma.candidate.count({ where }),
    ]);
    return { matches, totalMatches, limit: MATCH_LIMIT };
  };

  router.get('/jobs/:id/matches', async (req, res) => {
    try {
      if (req.params.id === 'all') {
        const jobs = await prisma.jobRequirement.findMany({
          select: { roleTitle: true, location: true },
        });
        const roles = [...new Set(jobs.map(j => j.roleTitle).filter(Boolean))];
        const locations = [...new Set(jobs.flatMap(j => j.location || []).filter(Boolean))];

        const result = await findMatches({
          status: { in: ['PENDING_ADMIN_CALL', 'VERIFIED', 'NEW'] },
          jobRoles: { hasSome: roles },
          OR: [
            { preferredDistricts: { hasSome: locations } },
            { preferredDistricts: { has: 'All Locations' } },
            { preferredDistricts: { isEmpty: true } },
          ],
        });

        return res.json({
          success: true,
          job: { id: 'all', roleTitle: 'All Roles', employer: { companyName: 'All Companies' } },
          ...result,
        });
      }

      const job = await prisma.jobRequirement.findUnique({
        where: { id: req.params.id },
        include: { employer: { select: { companyName: true } } },
      });
      if (!job) return res.status(404).json({ error: 'Job not found' });

      const minAgeVal = job.minAge || 18;
      const maxAgeVal = job.maxAge || 99;
      const today = new Date();
      const maxDob = new Date(today.getFullYear() - minAgeVal, today.getMonth(), today.getDate());
      const minDob = new Date(today.getFullYear() - maxAgeVal - 1, today.getMonth(), today.getDate() + 1);

      const result = await findMatches({
        status: { in: ['PENDING_ADMIN_CALL', 'VERIFIED', 'NEW'] },
        jobRoles: { hasSome: [job.roleTitle] },
        dob: {
          gte: minDob,
          lte: maxDob
        },
        OR: [
          { preferredDistricts: { hasSome: job.location?.length ? job.location : [] } },
          { preferredDistricts: { has: 'All Locations' } },
          { preferredDistricts: { isEmpty: true } },
        ],
      });

      res.json({ success: true, job, ...result });
    } catch (err) {
      sendRouteError(res, err, 'Failed to fetch matches', 'Fetch job matches:');
    }
  });

  router.get('/notifications', async (req, res) => {
    try {
      const [pendingEmployers, subAdmins, agingCandidates] = await Promise.all([
        prisma.employer.count({ where: { status: 'PENDING_VERIFICATION' } }),
        prisma.admin.findMany({
          where: { role: 'SUB_ADMIN', isActive: true },
          select: { id: true, name: true },
        }),
        prisma.candidate.count({
          where: {
            status: { notIn: ['PLACED', 'INACTIVE', 'BLACKLISTED', 'REJECTED_BY_EMPLOYER'] },
            updatedAt: { lt: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000) },
          },
        }),
      ]);

      const queueSizes = await countGroupedBy(prisma.candidate, 'assignedToId', {
        assignedToId: { in: subAdmins.map((sa) => sa.id) },
        status: { notIn: ['PLACED', 'INACTIVE', 'BLACKLISTED'] },
      });
      const emptyQueues = subAdmins.filter((sa) => !queueSizes.get(sa.id));

      res.json({
        success: true,
        notifications: {
          pendingEmployerApprovals: pendingEmployers,
          emptySubAdminQueues: emptyQueues,
          agingCandidates,
        },
      });
    } catch (err) {
      sendRouteError(res, err, 'Failed to fetch notifications', 'Notifications:');
    }
  });

  router.put('/candidates/:id', async (req, res) => {
    const candidateId = parseInt(req.params.id, 10);
    if (isNaN(candidateId)) return res.status(400).json({ error: 'Invalid candidate ID' });

    const body = {
      ...req.body,
      phoneNumber1: normalizePhone(req.body.phoneNumber1),
      phoneNumber2: req.body.phoneNumber2 ? normalizePhone(req.body.phoneNumber2) : null,
      familyPhonePrimary: req.body.familyPhonePrimary ? normalizePhone(req.body.familyPhonePrimary) : null,
      familyPhoneBackup: req.body.familyPhoneBackup ? normalizePhone(req.body.familyPhoneBackup) : null,
    };

    const validationErrors = validateCandidateInput(body);
    if (validationErrors.length) {
      return res.status(400).json({ error: validationErrors[0], errors: validationErrors });
    }

    try {
      const candidate = await prisma.candidate.findUnique({
        where: { id: candidateId },
      });
      if (!candidate) {
        return res.status(404).json({ error: 'Candidate not found' });
      }

      // Check duplicates for phoneNumber1
      if (body.phoneNumber1 !== candidate.phoneNumber1) {
        const existing = await prisma.candidate.findUnique({ where: { phoneNumber1: body.phoneNumber1 } });
        if (existing) {
          return res.status(409).json({ error: 'A candidate with this phone number already exists' });
        }
      }

      // Track changes for Audit Log
      const diffs = [];
      const trackFields = [
        { key: 'fullName', label: 'Full Name' },
        { key: 'phoneNumber1', label: 'Phone' },
        { key: 'presentDistrict', label: 'Present District' },
        { key: 'permanentDistrict', label: 'Permanent District' },
        { key: 'expectedSalary', label: 'Expected Salary' },
      ];

      trackFields.forEach(({ key, label }) => {
        if (body[key] !== undefined && body[key] !== candidate[key]) {
          diffs.push(`${label} updated from "${candidate[key] || ''}" to "${body[key] || ''}"`);
        }
      });

      // Update candidate fields and associations
      const updated = await prisma.$transaction(async (tx) => {
        // Delete existing associated rows
        await tx.candidateEducation.deleteMany({ where: { candidateId } });
        await tx.candidateTechnical.deleteMany({ where: { candidateId } });
        await tx.candidateExperience.deleteMany({ where: { candidateId } });

        // Re-create new associated rows
        const educationRows = buildCourseRows(candidateId, body.education);
        if (educationRows.length) await tx.candidateEducation.createMany({ data: educationRows });
        const technicalRows = buildCourseRows(candidateId, body.technical);
        if (technicalRows.length) await tx.candidateTechnical.createMany({ data: technicalRows });
        const experienceRows = buildExperienceRows(candidateId, body.experience);
        if (experienceRows.length) {
          await tx.candidateExperience.createMany({ data: experienceRows });
        }

        return tx.candidate.update({
          where: { id: candidateId },
          data: {
            fullName: sanitizeString(body.fullName, 100),
            phoneNumber1: body.phoneNumber1,
            phoneNumber2: body.phoneNumber2,
            dob: parseOptionalDate(body.dob, 'date of birth', { birthDate: true }),
            sex: sanitizeString(body.sex, 20),
            maritalStatus: sanitizeString(body.maritalStatus, 20),
            familyPhonePrimary: body.familyPhonePrimary,
            familyPhoneBackup: body.familyPhoneBackup,
            emailId: body.emailId,
            secondaryEmailId: body.secondaryEmailId,
            presentAddress: body.presentAddress ? sanitizeString(body.presentAddress, 500) : null,
            presentDistrict: body.presentDistrict,
            presentState: body.presentState,
            permanentAddress: body.permanentAddress ? sanitizeString(body.permanentAddress, 500) : null,
            permanentDistrict: body.permanentDistrict,
            permanentState: body.permanentState,
            preferredDistricts: body.preferredDistricts || [],
            expectedSalary: body.expectedSalary,
            jobRoles: body.jobRoles || [],
            languagesKnown: body.languagesKnown || [],
          },
        });
      });

      // Insert audit note in CommunicationLog if anything changed
      if (diffs.length > 0) {
        const auditLogMsg = `[Profile Edit] ${diffs.join(', ')} by admin`;
        await prisma.communicationLog.create({
          data: {
            candidateId,
            authorId: req.admin.id,
            note: auditLogMsg,
          },
        });
      }

      const adminMap = await getAdminMap();
      res.json({ success: true, candidate: enrichCandidateWithSourceLabel(updated, adminMap) });
    } catch (err) {
      sendRouteError(res, err, 'Failed to update candidate', 'Admin edit candidate:');
    }
  });

  router.post('/jobs', async (req, res) => {
    try {
      const { employerId } = req.body;

      if (!employerId || typeof employerId !== 'string') {
        return res.status(400).json({ error: 'Employer ID is required' });
      }

      const jobData = buildJobData(req.body, { roleTitleMax: 200 });

      // Verify employer exists
      const employer = await prisma.employer.findUnique({ where: { id: employerId } });
      if (!employer) {
        return res.status(404).json({ error: 'Employer not found' });
      }

      const job = await prisma.jobRequirement.create({
        data: { ...jobData, employerId, isActive: true },
      });

      res.status(201).json({ success: true, job });
    } catch (err) {
      sendRouteError(res, err, 'Failed to create job requirement', 'Create job requirement by admin:');
    }
  });

  return router;
}
