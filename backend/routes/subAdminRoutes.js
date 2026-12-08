import express from 'express';
import { sendRouteError } from '../utils/httpErrors.js';
import { authenticateAdmin, requireActiveAdmin, requireRole } from '../middleware/auth.js';
import { serializeCandidateForSubAdmin } from '../utils/serializers.js';
import {
  updateCandidateStatus, SUB_ADMIN_FORBIDDEN, buildCandidateSearch, parsePagination, paginationMeta,
} from '../services/candidateService.js';
import { createFullCandidate } from '../services/createCandidate.js';
import {
  validateCandidateInput, normalizePhone, sanitizeString, buildExperienceRows, buildCourseRows,
  CANDIDATE_STATUSES, requireOneOf, optionalString, parseIntInRange, parseOptionalDate,
} from '../utils/validation.js';

export default function createSubAdminRoutes(prisma) {
  const router = express.Router();
  router.use(authenticateAdmin, requireActiveAdmin(prisma), requireRole(['SUB_ADMIN']));

  router.get('/candidates', async (req, res) => {
    try {
      const { status, search, minAge, maxAge, page, pageSize } = req.query;
      for (const [key, value] of Object.entries({ status, search, minAge, maxAge, page, pageSize })) {
        optionalString(value, key, 200);
      }
      const filters = { assignedToId: req.admin.id };

      if (status) {
        filters.status = requireOneOf(status, CANDIDATE_STATUSES, 'status filter');
      } else {
        filters.status = { not: 'PENDING_WIZARD' };
      }

      if (minAge || maxAge) {
        const today = new Date();
        const minVal = parseIntInRange(minAge, { min: 14, max: 100, fallback: 18, label: 'minAge' });
        const maxVal = parseIntInRange(maxAge, { min: 14, max: 100, fallback: 99, label: 'maxAge' });
        const maxDob = new Date(today.getFullYear() - minVal, today.getMonth(), today.getDate());
        const minDob = new Date(today.getFullYear() - maxVal - 1, today.getMonth(), today.getDate() + 1);
        filters.dob = { gte: minDob, lte: maxDob };
      }

      // Search and paging happen in the database instead of in memory
      const searchWhere = buildCandidateSearch(search);
      const where = { AND: [filters, searchWhere] };
      const paging = parsePagination(req.query);

      const [candidates, total, countsRaw] = await Promise.all([
        prisma.candidate.findMany({
          where,
          include: { education: true, technical: true, experience: true },
          orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
          skip: paging.skip,
          take: paging.take,
        }),
        prisma.candidate.count({ where }),
        // Status counts on the sub-admin queue (ignores the status filter)
        prisma.candidate.groupBy({
          by: ['status'],
          _count: { id: true },
          where: { assignedToId: req.admin.id },
        }),
      ]);

      const statusCounts = Object.fromEntries(
        countsRaw.map(item => [item.status, item._count.id])
      );

      res.json({
        success: true,
        candidates: candidates.map(serializeCandidateForSubAdmin),
        statusCounts,
        pagination: paginationMeta(paging, total),
      });
    } catch (err) {
      sendRouteError(res, err, 'Failed to fetch candidates', 'Sub-admin fetch candidates:');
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

      const candidate = await createFullCandidate(
        prisma,
        {
          ...body,
          source: 'SUB_ADMIN',
          createdById: req.admin.id,
          assignedToId: req.admin.id,
          status: 'NEW',
        },
        { changedById: req.admin.id },
      );

      res.status(201).json({ success: true, candidate: serializeCandidateForSubAdmin(candidate) });
    } catch (err) {
      sendRouteError(res, err, 'Failed to create candidate', 'Sub-admin create candidate:');
    }
  });

  router.put('/candidates/:id/status', async (req, res) => {
    const candidateId = parseInt(req.params.id, 10);
    if (isNaN(candidateId)) return res.status(400).json({ error: 'Invalid candidate ID' });

    const { status, note } = req.body;

    try {
      const candidate = await prisma.candidate.findFirst({
        where: { id: candidateId, assignedToId: req.admin.id },
      });
      if (!candidate) {
        return res.status(404).json({ error: 'Candidate not found or not assigned to you' });
      }

      const updated = await updateCandidateStatus(prisma, {
        candidateId,
        status,
        changedById: req.admin.id,
        note,
        forbiddenStatuses: [...SUB_ADMIN_FORBIDDEN],
      });

      res.json({ success: true, candidate: serializeCandidateForSubAdmin(updated) });
    } catch (err) {
      sendRouteError(res, err, 'Failed to update status', 'Sub-admin status update:');
    }
  });

  router.post('/candidates/:id/notes', async (req, res) => {
    const candidateId = parseInt(req.params.id, 10);
    if (isNaN(candidateId)) return res.status(400).json({ error: 'Invalid candidate ID' });

    const { note, callbackScheduledFor } = req.body;

    if (typeof note !== 'string' || !note.trim()) {
      return res.status(400).json({ error: 'note is required' });
    }

    // Limit note length
    if (note.length > 2000) {
      return res.status(400).json({ error: 'Note must be at most 2000 characters' });
    }

    try {
      const candidate = await prisma.candidate.findFirst({
        where: { id: candidateId, assignedToId: req.admin.id },
      });
      if (!candidate) {
        return res.status(404).json({ error: 'Candidate not found or not assigned to you' });
      }

      const log = await prisma.communicationLog.create({
        data: {
          candidateId,
          authorId: req.admin.id,
          note: sanitizeString(note.trim(), 2000),
          callbackAt: parseOptionalDate(callbackScheduledFor, 'callback date'),
        },
        include: { author: { select: { id: true, name: true } } },
      });

      res.status(201).json({ success: true, log: serializeCandidateForSubAdmin(log) });
    } catch (err) {
      sendRouteError(res, err, 'Failed to add note', 'Sub-admin add note:');
    }
  });

  router.get('/candidates/:id/notes', async (req, res) => {
    const candidateId = parseInt(req.params.id, 10);
    if (isNaN(candidateId)) return res.status(400).json({ error: 'Invalid candidate ID' });

    try {
      const candidate = await prisma.candidate.findFirst({
        where: { id: candidateId, assignedToId: req.admin.id },
      });
      if (!candidate) {
        return res.status(404).json({ error: 'Candidate not found or not assigned to you' });
      }

      const logs = await prisma.communicationLog.findMany({
        where: { candidateId },
        include: { author: { select: { id: true, name: true } } },
        orderBy: { createdAt: 'desc' },
      });

      res.json({ success: true, logs: logs.map(serializeCandidateForSubAdmin) });
    } catch (err) {
      sendRouteError(res, err, 'Failed to fetch notes', 'Sub-admin fetch notes:');
    }
  });

  router.get('/me/stats', async (req, res) => {
    try {
      const adminId = req.admin.id;
      const weekAgo = new Date();
      weekAgo.setDate(weekAgo.getDate() - 7);

      const [addedThisWeek, verified, placed] = await Promise.all([
        prisma.candidate.count({
          where: { createdById: adminId, createdAt: { gte: weekAgo } },
        }),
        prisma.candidate.count({
          where: { createdById: adminId, status: 'VERIFIED' },
        }),
        prisma.candidate.count({
          where: { createdById: adminId, status: 'PLACED' },
        }),
      ]);

      res.json({ success: true, stats: { addedThisWeek, verified, placed } });
    } catch (err) {
      sendRouteError(res, err, 'Failed to fetch stats', 'Sub-admin stats:');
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
      const candidate = await prisma.candidate.findFirst({
        where: { id: candidateId, assignedToId: req.admin.id },
      });
      if (!candidate) {
        return res.status(404).json({ error: 'Candidate not found or not assigned to you' });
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
        const auditLogMsg = `[Profile Edit] ${diffs.join(', ')} by sub-admin`;
        await prisma.communicationLog.create({
          data: {
            candidateId,
            authorId: req.admin.id,
            note: auditLogMsg,
          },
        });
      }

      res.json({ success: true, candidate: serializeCandidateForSubAdmin(updated) });
    } catch (err) {
      sendRouteError(res, err, 'Failed to update candidate', 'Sub-admin edit candidate:');
    }
  });

  return router;
}
