import express from 'express';
import { sendRouteError } from '../utils/httpErrors.js';
import { authenticateAdmin, requireActiveAdmin, requireRole } from '../middleware/auth.js';
import { hashPassword } from '../utils/password.js';
import { serializeAdminUser } from '../utils/serializers.js';
import { validateAdminAccountInput, normalizePhone, isValidEmail, isValidPhone, isValidDistrict, parseIntInRange } from '../utils/validation.js';
import { getSmtpStatus } from '../services/emailService.js';
import { countGroupedBy } from '../utils/queries.js';

export default function createSuperAdminRoutes(prisma) {
  const router = express.Router();
  router.use(authenticateAdmin, requireActiveAdmin(prisma), requireRole(['SUPER_ADMIN']));

  router.get('/admins', async (req, res) => {
    try {
      const admins = await prisma.admin.findMany({
        where: { role: 'ADMIN' },
        select: {
          id: true,
          name: true,
          email: true,
          phone: true,
          isActive: true,
          lastLoginAt: true,
          createdAt: true,
        },
        orderBy: { name: 'asc' },
      });

      const ids = admins.map((a) => a.id);
      const [approvals, managed] = await Promise.all([
        countGroupedBy(prisma.employer, 'approvedById', { approvedById: { in: ids } }),
        countGroupedBy(prisma.admin, 'createdById', { createdById: { in: ids }, role: 'SUB_ADMIN' }),
      ]);
      const enriched = admins.map((a) => ({
        ...a,
        employerApprovals: approvals.get(a.id) || 0,
        subAdminsManaged: managed.get(a.id) || 0,
      }));

      res.json({ success: true, admins: enriched });
    } catch (err) {
      sendRouteError(res, err, 'Failed to fetch admins', 'List admins:');
    }
  });

  router.post('/admins', async (req, res) => {
    const { name, email, phone, password } = req.body;
    const validationErrors = validateAdminAccountInput({ name, email, phone, password });
    if (validationErrors.length) {
      return res.status(400).json({ error: validationErrors[0], errors: validationErrors });
    }

    try {
      const existing = await prisma.admin.findUnique({ where: { email: email.trim().toLowerCase() } });
      if (existing) return res.status(409).json({ error: 'Email already registered' });

      const hashed = await hashPassword(password);
      const admin = await prisma.admin.create({
        data: {
          name: name.trim(),
          email: email.trim().toLowerCase(),
          phone: phone?.trim() ? normalizePhone(phone) : null,
          password: hashed,
          role: 'ADMIN',
          createdById: req.admin.id,
          isActive: true,
        },
      });

      res.status(201).json({ success: true, admin: serializeAdminUser(admin) });
    } catch (err) {
      sendRouteError(res, err, 'Failed to create admin', 'Create admin:');
    }
  });

  router.put('/admins/:id/deactivate', async (req, res) => {
    try {
      const admin = await prisma.admin.update({
        where: { id: req.params.id, role: 'ADMIN' },
        data: { isActive: false },
      });
      res.json({ success: true, admin: serializeAdminUser(admin) });
    } catch (err) {
      sendRouteError(res, err, 'Failed to deactivate admin', 'Deactivate admin:');
    }
  });

  router.post('/sub-admins', async (req, res) => {
    const { name, email, phone, password, region } = req.body;
    const validationErrors = validateAdminAccountInput(
      { name, email, phone, password, region },
      { requireRegion: true },
    );
    if (validationErrors.length) {
      return res.status(400).json({ error: validationErrors[0], errors: validationErrors });
    }

    try {
      const existing = await prisma.admin.findUnique({ where: { email: email.trim().toLowerCase() } });
      if (existing) return res.status(409).json({ error: 'Email already registered' });

      const hashed = await hashPassword(password);
      const subAdmin = await prisma.admin.create({
        data: {
          name: name.trim(),
          email: email.trim().toLowerCase(),
          phone: phone?.trim() ? normalizePhone(phone) : null,
          password: hashed,
          role: 'SUB_ADMIN',
          region: region.trim(),
          createdById: req.admin.id,
          isActive: true,
        },
      });

      res.status(201).json({ success: true, subAdmin: serializeAdminUser(subAdmin) });
    } catch (err) {
      sendRouteError(res, err, 'Failed to create sub-admin', 'Create sub-admin:');
    }
  });

  router.put('/sub-admins/:id', async (req, res) => {
    const { name, email, phone, region } = req.body;
    const notText = Object.entries({ name, email, phone, region }).find(([, v]) => v !== undefined && v !== null && typeof v !== 'string');
    if (notText) return res.status(400).json({ error: `${notText[0]} must be text` });

    if (email && !isValidEmail(email)) {
      return res.status(400).json({ error: 'Invalid email address' });
    }
    if (phone?.trim() && !isValidPhone(phone)) {
      return res.status(400).json({ error: 'Phone must be a valid 10-digit Indian mobile number' });
    }
    if (region && !isValidDistrict(region)) {
      return res.status(400).json({ error: 'Invalid district selected' });
    }

    try {
      const subAdmin = await prisma.admin.update({
        where: { id: req.params.id, role: 'SUB_ADMIN' },
        data: {
          ...(name && { name: name.trim() }),
          ...(email && { email: email.trim().toLowerCase() }),
          ...(phone !== undefined && { phone: phone?.trim() ? normalizePhone(phone) : null }),
          ...(region !== undefined && { region: region?.trim() || null }),
        },
      });
      res.json({ success: true, subAdmin: serializeAdminUser(subAdmin) });
    } catch (err) {
      sendRouteError(res, err, 'Failed to update sub-admin', 'Update sub-admin:');
    }
  });

  router.put('/sub-admins/:id/deactivate', async (req, res) => {
    const { reassignOpenCandidatesTo } = req.body;
    if (reassignOpenCandidatesTo !== undefined && reassignOpenCandidatesTo !== null && typeof reassignOpenCandidatesTo !== 'string') {
      return res.status(400).json({ error: 'Invalid replacement sub-admin' });
    }
    const subAdminId = req.params.id;

    try {
      const openCandidates = await prisma.candidate.findMany({
        where: {
          assignedToId: subAdminId,
          status: { notIn: ['PLACED', 'INACTIVE', 'BLACKLISTED'] },
        },
        select: { id: true },
      });

      if (openCandidates.length > 0) {
        if (!reassignOpenCandidatesTo) {
          return res.status(400).json({
            error: 'reassignOpenCandidatesTo is required when sub-admin has open candidates',
            openCandidateCount: openCandidates.length,
          });
        }

        const replacement = await prisma.admin.findFirst({
          where: { id: reassignOpenCandidatesTo, role: 'SUB_ADMIN', isActive: true },
        });
        if (!replacement) {
          return res.status(400).json({ error: 'Replacement sub-admin is invalid or inactive' });
        }

        const ops = openCandidates.flatMap((c) => [
          prisma.candidate.update({
            where: { id: c.id },
            data: { assignedToId: reassignOpenCandidatesTo },
          }),
          prisma.assignmentLog.create({
            data: {
              candidateId: c.id,
              assignedToId: reassignOpenCandidatesTo,
              assignedById: req.admin.id,
            },
          }),
        ]);
        await prisma.$transaction([
          ...ops,
          prisma.admin.update({ where: { id: subAdminId }, data: { isActive: false } }),
        ]);
      } else {
        await prisma.admin.update({ where: { id: subAdminId }, data: { isActive: false } });
      }

      res.json({ success: true, reassigned: openCandidates.length });
    } catch (err) {
      sendRouteError(res, err, 'Failed to deactivate sub-admin', 'Deactivate sub-admin:');
    }
  });

  // --- Analytics ---

  router.get('/analytics/summary', async (req, res) => {
    try {
      const [totalEmployers, totalRequirements, vacancyAggregation] = await Promise.all([
        prisma.employer.count(),
        prisma.jobRequirement.count(),
        prisma.jobRequirement.aggregate({
          _sum: {
            vacanciesCount: true
          }
        })
      ]);

      res.json({
        success: true,
        summary: {
          employers: totalEmployers,
          requirements: totalRequirements,
          vacancies: vacancyAggregation._sum.vacanciesCount || 0
        }
      });
    } catch (err) {
      sendRouteError(res, err, 'Failed to fetch summary analytics', 'Analytics summary:');
    }
  });

  router.get('/analytics/funnel', async (req, res) => {
    try {
      const statuses = await prisma.candidate.groupBy({
        by: ['status'],
        _count: { id: true },
      });
      res.json({ success: true, funnel: statuses.map((s) => ({ status: s.status, count: s._count.id })) });
    } catch (err) {
      sendRouteError(res, err, 'Failed to fetch funnel data', 'Analytics funnel:');
    }
  });

  router.get('/analytics/source-breakdown', async (req, res) => {
    try {
      const sources = await prisma.candidate.groupBy({
        by: ['source'],
        _count: { id: true },
      });
      res.json({ success: true, breakdown: sources.map((s) => ({ source: s.source, count: s._count.id })) });
    } catch (err) {
      sendRouteError(res, err, 'Failed to fetch source breakdown', 'Analytics source:');
    }
  });

  router.get('/analytics/district-demand', async (req, res) => {
    try {
      // Supply is counted in the database rather than loading every candidate row
      const [supplyMap, jobs] = await Promise.all([
        countGroupedBy(prisma.candidate, 'presentDistrict', { presentDistrict: { not: null } }),
        prisma.jobRequirement.findMany({
          where: { isActive: true },
          select: { location: true },
        }),
      ]);

      const supply = Object.fromEntries(supplyMap);
      const demand = {};
      for (const j of jobs) {
        for (const loc of j.location || []) {
          demand[loc] = (demand[loc] || 0) + 1;
        }
      }

      const districts = [...new Set([...Object.keys(supply), ...Object.keys(demand)])].sort();
      res.json({
        success: true,
        districts: districts.map((d) => ({ district: d, supply: supply[d] || 0, demand: demand[d] || 0 })),
      });
    } catch (err) {
      sendRouteError(res, err, 'Failed to fetch district data', 'Analytics district:');
    }
  });

  router.get('/analytics/sub-admin-leaderboard', async (req, res) => {
    try {
      const subAdmins = await prisma.admin.findMany({
        where: { role: 'SUB_ADMIN', isActive: true },
        select: { id: true, name: true },
      });

      const ids = subAdmins.map((sa) => sa.id);
      const [verified, placed] = await Promise.all([
        countGroupedBy(prisma.candidate, 'createdById', { createdById: { in: ids }, status: 'VERIFIED' }),
        countGroupedBy(prisma.candidate, 'createdById', { createdById: { in: ids }, status: 'PLACED' }),
      ]);
      const leaderboard = subAdmins.map((sa) => ({
        id: sa.id,
        name: sa.name,
        verified: verified.get(sa.id) || 0,
        placed: placed.get(sa.id) || 0,
      }));

      leaderboard.sort((a, b) => b.placed - a.placed || b.verified - a.verified);
      res.json({ success: true, leaderboard });
    } catch (err) {
      sendRouteError(res, err, 'Failed to fetch leaderboard', 'Analytics leaderboard:');
    }
  });

  router.get('/analytics/time-to-placement', async (req, res) => {
    try {
      const placed = await prisma.candidate.findMany({
        where: { status: 'PLACED' },
        select: { source: true, createdAt: true, updatedAt: true },
      });

      const bySource = {};
      for (const c of placed) {
        const days = Math.round((c.updatedAt - c.createdAt) / (1000 * 60 * 60 * 24));
        if (!bySource[c.source]) bySource[c.source] = [];
        bySource[c.source].push(days);
      }

      const result = Object.entries(bySource).map(([source, daysList]) => ({
        source,
        avgDays: daysList.length ? Math.round(daysList.reduce((a, b) => a + b, 0) / daysList.length) : 0,
        count: daysList.length,
      }));

      res.json({ success: true, timeToPlacement: result });
    } catch (err) {
      sendRouteError(res, err, 'Failed to fetch time-to-placement', 'Analytics time-to-placement:');
    }
  });

  router.get('/analytics/aging', async (req, res) => {
    try {
      const thresholdDays = parseIntInRange(req.query.days, { min: 1, max: 3650, fallback: 7, label: 'days' });
      const cutoff = new Date(Date.now() - thresholdDays * 24 * 60 * 60 * 1000);

      const candidates = await prisma.candidate.findMany({
        where: {
          status: { notIn: ['PLACED', 'INACTIVE', 'BLACKLISTED', 'REJECTED_BY_EMPLOYER'] },
          updatedAt: { lt: cutoff },
        },
        select: {
          id: true,
          fullName: true,
          status: true,
          updatedAt: true,
          assignedTo: { select: { id: true, name: true } },
        },
      });

      const bySubAdmin = {};
      for (const c of candidates) {
        const key = c.assignedTo?.name || 'Unassigned';
        if (!bySubAdmin[key]) bySubAdmin[key] = [];
        const idleDays = Math.round((Date.now() - c.updatedAt) / (1000 * 60 * 60 * 24));
        bySubAdmin[key].push({ ...c, idleDays });
      }

      res.json({ success: true, aging: bySubAdmin, thresholdDays });
    } catch (err) {
      sendRouteError(res, err, 'Failed to fetch aging data', 'Analytics aging:');
    }
  });

  router.get('/analytics/placement-rate', async (req, res) => {
    try {
      const totals = await prisma.candidate.groupBy({
        by: ['source'],
        _count: { id: true },
      });
      const placed = await prisma.candidate.groupBy({
        by: ['source'],
        where: { status: 'PLACED' },
        _count: { id: true },
      });
      const placedMap = Object.fromEntries(placed.map((p) => [p.source, p._count.id]));

      res.json({
        success: true,
        rates: totals.map((t) => ({
          source: t.source,
          total: t._count.id,
          placed: placedMap[t.source] || 0,
          rate: t._count.id ? ((placedMap[t.source] || 0) / t._count.id * 100).toFixed(1) : 0,
        })),
      });
    } catch (err) {
      sendRouteError(res, err, 'Failed to fetch placement rate', 'Analytics placement rate:');
    }
  });

  router.get('/analytics/employer-trend', async (req, res) => {
    try {
      const employers = await prisma.employer.findMany({
        select: { createdAt: true, status: true },
        orderBy: { createdAt: 'asc' },
      });

      const byWeek = {};
      for (const e of employers) {
        const week = e.createdAt.toISOString().slice(0, 10);
        if (!byWeek[week]) byWeek[week] = { new: 0, active: 0 };
        byWeek[week].new += 1;
        if (e.status === 'ACTIVE') byWeek[week].active += 1;
      }

      res.json({
        success: true,
        trend: Object.entries(byWeek).map(([week, data]) => ({ week, ...data })),
      });
    } catch (err) {
      sendRouteError(res, err, 'Failed to fetch employer trend', 'Analytics employer trend:');
    }
  });

  router.get('/analytics/activity-calendar', async (req, res) => {
    try {
      const since = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
      const [statusChanges, assignments] = await Promise.all([
        prisma.statusHistory.findMany({
          where: { changedAt: { gte: since } },
          select: { changedAt: true, changedById: true, changedBy: { select: { name: true } } },
        }),
        prisma.assignmentLog.findMany({
          where: { assignedAt: { gte: since } },
          select: { assignedAt: true, assignedById: true, assignedBy: { select: { name: true } } },
        }),
      ]);

      const calendar = {};
      for (const s of statusChanges) {
        const day = s.changedAt.toISOString().slice(0, 10);
        const actor = s.changedBy?.name || s.changedById;
        calendar[`${day}:${actor}`] = (calendar[`${day}:${actor}`] || 0) + 1;
      }
      for (const a of assignments) {
        const day = a.assignedAt.toISOString().slice(0, 10);
        const actor = a.assignedBy?.name || a.assignedById;
        calendar[`${day}:${actor}`] = (calendar[`${day}:${actor}`] || 0) + 1;
      }

      res.json({
        success: true,
        activity: Object.entries(calendar).map(([key, count]) => {
          const [date, actor] = key.split(':');
          return { date, actor, count };
        }),
      });
    } catch (err) {
      sendRouteError(res, err, 'Failed to fetch activity calendar', 'Analytics activity:');
    }
  });

  // Permanent soft-deletion for Admins/Sub-Admins (preserves history, frees credentials, resets assignments)
  const softDeleteAdminUser = async (req, res, targetRole) => {
    const targetId = req.params.id;
    if (targetId === req.admin.id) {
      return res.status(400).json({ error: 'You cannot delete your own account' });
    }

    try {
      const target = await prisma.admin.findFirst({
        where: { id: targetId, role: targetRole },
      });
      if (!target) {
        return res.status(404).json({ error: `${targetRole === 'SUB_ADMIN' ? 'Sub-Admin' : 'Admin'} not found` });
      }

      // Check if they are already deleted
      if (target.name.startsWith('[Deleted]')) {
        return res.status(400).json({ error: 'Account is already deleted' });
      }

      // Update in a transaction
      await prisma.$transaction([
        // 1. Revert all assigned candidates back to unassigned status
        prisma.candidate.updateMany({
          where: { assignedToId: targetId },
          data: { assignedToId: null },
        }),
        // 2. Soft-delete the admin account by renaming, scrambling password, resetting phone, and marking inactive
        prisma.admin.update({
          where: { id: targetId },
          data: {
            name: `[Deleted] ${target.name}`,
            email: `deleted_${Date.now()}_${target.email}`,
            phone: null,
            password: `DELETED_DISABLED_${Math.random().toString(36).slice(2)}`,
            isActive: false,
          },
        }),
      ]);

      res.json({ success: true, message: `${targetRole === 'SUB_ADMIN' ? 'Sub-Admin' : 'Admin'} permanently deleted and credentials freed.` });
    } catch (err) {
      sendRouteError(res, err, `Failed to delete ${targetRole === 'SUB_ADMIN' ? 'sub-admin' : 'admin'}`, `Delete ${targetRole.toLowerCase()}:`);
    }
  };

  router.delete('/admins/:id', (req, res) => softDeleteAdminUser(req, res, 'ADMIN'));
  router.delete('/sub-admins/:id', (req, res) => softDeleteAdminUser(req, res, 'SUB_ADMIN'));

  router.put('/admins/:id/activate', async (req, res) => {
    try {
      const admin = await prisma.admin.update({
        where: { id: req.params.id, role: 'ADMIN' },
        data: { isActive: true },
      });
      res.json({ success: true, admin: serializeAdminUser(admin) });
    } catch (err) {
      sendRouteError(res, err, 'Failed to activate admin', 'Activate admin:');
    }
  });

  router.put('/sub-admins/:id/activate', async (req, res) => {
    try {
      const subAdmin = await prisma.admin.update({
        where: { id: req.params.id, role: 'SUB_ADMIN' },
        data: { isActive: true },
      });
      res.json({ success: true, subAdmin: serializeAdminUser(subAdmin) });
    } catch (err) {
      sendRouteError(res, err, 'Failed to activate sub-admin', 'Activate sub-admin:');
    }
  });

  router.get('/smtp-status', (req, res) => {
    res.json({ success: true, ...getSmtpStatus() });
  });

  router.get('/analytics/activity-logs', async (req, res) => {
    try {
      const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000); // last 30 days
      const [statusChanges, assignments, notes] = await Promise.all([
        prisma.statusHistory.findMany({
          where: { changedAt: { gte: since } },
          include: {
            changedBy: { select: { name: true, role: true } },
            candidate: { select: { id: true, fullName: true } },
          },
          orderBy: { changedAt: 'desc' },
          take: 50,
        }),
        prisma.assignmentLog.findMany({
          where: { assignedAt: { gte: since } },
          include: {
            assignedBy: { select: { name: true, role: true } },
            assignedTo: { select: { name: true, role: true } },
            candidate: { select: { id: true, fullName: true } },
          },
          orderBy: { assignedAt: 'desc' },
          take: 50,
        }),
        prisma.communicationLog.findMany({
          where: { createdAt: { gte: since } },
          include: {
            author: { select: { name: true, role: true } },
            candidate: { select: { id: true, fullName: true } },
          },
          orderBy: { createdAt: 'desc' },
          take: 50,
        }),
      ]);

      const formatRole = (role) => {
        if (role === 'SUPER_ADMIN') return 'Super Admin';
        if (role === 'ADMIN') return 'Admin';
        if (role === 'SUB_ADMIN') return 'Sub-Admin';
        return 'User';
      };

      const logs = [];

      statusChanges.forEach((s) => {
        const actorRole = formatRole(s.changedBy?.role);
        logs.push({
          id: `status-${s.id}`,
          text: `${actorRole} "${s.changedBy?.name || 'System'}" updated Candidate #${s.candidateId} (${s.candidate?.fullName || 'N/A'}) status from ${s.fromStatus || 'None'} to ${s.toStatus}`,
          timestamp: s.changedAt,
          type: 'status',
        });
      });

      assignments.forEach((a) => {
        const actorRole = formatRole(a.assignedBy?.role);
        const targetRole = formatRole(a.assignedTo?.role);
        logs.push({
          id: `assign-${a.id}`,
          text: `${actorRole} "${a.assignedBy?.name || 'System'}" assigned Candidate #${a.candidateId} (${a.candidate?.fullName || 'N/A'}) to ${targetRole} "${a.assignedTo?.name || 'N/A'}"`,
          timestamp: a.assignedAt,
          type: 'assignment',
        });
      });

      notes.forEach((n) => {
        const actorRole = formatRole(n.author?.role);
        logs.push({
          id: `note-${n.id}`,
          text: `${actorRole} "${n.author?.name || 'System'}" added note for Candidate #${n.candidateId} (${n.candidate?.fullName || 'N/A'}): "${n.note.slice(0, 80)}${n.note.length > 80 ? '...' : ''}"`,
          timestamp: n.createdAt,
          type: 'note',
        });
      });

      // Sort combined logs by timestamp desc
      logs.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));

      res.json({ success: true, logs: logs.slice(0, 50) });
    } catch (err) {
      sendRouteError(res, err, 'Failed to fetch activity logs', 'Analytics activity logs:');
    }
  });

  return router;
}
