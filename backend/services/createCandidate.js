import { sendWelcomeCandidateEmail } from './emailService.js';
import { buildExperienceRows, buildCourseRows, parseOptionalDate, sanitizeString } from '../utils/validation.js';

export async function createFullCandidate(prisma, data, meta) {
  const {
    fullName, phoneNumber1, phoneNumber2, dob, sex, maritalStatus,
    familyPhonePrimary, familyPhoneBackup, emailId, secondaryEmailId,
    presentAddress, presentDistrict, presentState,
    permanentAddress, permanentDistrict, permanentState,
    jobRoles, preferredDistricts, expectedSalary, languagesKnown,
    education = [], technical = [], experience = [],
    source, createdById, assignedToId, status = 'NEW',
  } = data;

  const candidate = await prisma.$transaction(async (tx) => {
    const created = await tx.candidate.create({
      data: {
        fullName,
        phoneNumber1,
        phoneNumber2,
        dob: parseOptionalDate(dob, 'date of birth', { birthDate: true }),
        sex: sanitizeString(sex, 20),
        maritalStatus: sanitizeString(maritalStatus, 20),
        familyPhonePrimary,
        familyPhoneBackup,
        emailId,
        secondaryEmailId,
        presentAddress,
        presentDistrict,
        presentState,
        permanentAddress,
        permanentDistrict,
        permanentState,
        jobRoles: Array.isArray(jobRoles) ? jobRoles : [],
        preferredDistricts: Array.isArray(preferredDistricts) ? preferredDistricts : [],
        expectedSalary,
        languagesKnown: Array.isArray(languagesKnown) ? languagesKnown : [],
        status,
        source,
        createdById,
        assignedToId,
      },
    });

    const educationRows = buildCourseRows(created.id, education);
    if (educationRows.length) await tx.candidateEducation.createMany({ data: educationRows });
    const technicalRows = buildCourseRows(created.id, technical);
    if (technicalRows.length) await tx.candidateTechnical.createMany({ data: technicalRows });
    const experienceRows = buildExperienceRows(created.id, experience);
    if (experienceRows.length) {
      await tx.candidateExperience.createMany({ data: experienceRows });
    }

    await tx.statusHistory.create({
      data: {
        candidateId: created.id,
        fromStatus: null,
        toStatus: status,
        changedById: meta.changedById,
      },
    });

    return tx.candidate.findUnique({
      where: { id: created.id },
      include: { education: true, technical: true, experience: true },
    });
  });

  if (candidate && candidate.emailId) {
    sendWelcomeCandidateEmail(candidate.emailId, candidate.fullName).catch(err => {
      console.error(`Failed sending welcome candidate email async: ${err.message}`);
    });
  }

  return candidate;
}
