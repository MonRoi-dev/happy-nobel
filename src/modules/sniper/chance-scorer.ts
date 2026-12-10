import { createHash } from 'node:crypto';
import type { RejectReason } from './sniper.types.ts';

export const EXPERIENCE_ORDER = [
  'noExperience',
  'between1And3',
  'between3And6',
  'moreThan6',
] as const;

export type ExperienceLevel = (typeof EXPERIENCE_ORDER)[number];

export interface PrefilterCandidateInput {
  readonly name: string;
  readonly companyName: string;
  readonly publishedAt: string;
  readonly closed?: boolean | null;
  readonly responsesCount?: number | null;
  readonly experience?: string | null;
  readonly salaryTo?: number | null;
  readonly currency?: string | null;
  readonly gross?: boolean | null;
}

export interface PrefilterProfileInput {
  readonly experience?: string | null;
  readonly minSalary?: number | null;
  readonly maxResponses: number;
  readonly maxAgeHours: number;
  readonly excludedWords?: string | null;
  readonly isCompanyBlacklisted?: (name: string) => boolean;
}

export interface ChanceScoreCandidateInput {
  readonly publishedAt: string;
  readonly responsesCount?: number | null;
  readonly experience?: string | null;
  readonly recruiterOnline?: boolean | null;
  readonly salaryFrom?: number | null;
  readonly salaryTo?: number | null;
  readonly gross?: boolean | null;
  readonly employerRating?: string | null;
  readonly accredited?: boolean | null;
}

export interface ChanceScoreProfileInput {
  readonly experience?: string | null;
  readonly minSalary?: number | null;
}

export function experienceDistance(
  vacExp?: string | null,
  userExp?: string | null
): number {
  const v = vacExp?.trim() ?? '';
  const u = userExp?.trim() ?? '';
  if (!v || !u || v === u) {
    return 0;
  }

  const idxVac = EXPERIENCE_ORDER.indexOf(v as ExperienceLevel);
  const idxUser = EXPERIENCE_ORDER.indexOf(u as ExperienceLevel);
  if (idxVac === -1 || idxUser === -1) {
    return 0;
  }

  return Math.abs(idxVac - idxUser);
}

export function ageHours(publishedAtIso: string, nowMs = Date.now()): number {
  const trimmed = publishedAtIso.trim();
  if (!trimmed) {
    return 0;
  }
  const ms = Date.parse(trimmed);
  if (Number.isNaN(ms)) {
    return 0;
  }
  return Math.max(0, (nowMs - ms) / 3_600_000);
}

export function effectiveNetSalary(
  amount: number,
  gross?: boolean | null
): number {
  if (gross === true) {
    return Math.round(amount * 0.87);
  }
  return amount;
}

export function prefilter(
  candidate: PrefilterCandidateInput,
  profile: PrefilterProfileInput,
  nowMs = Date.now()
): RejectReason | null {
  if (candidate.closed === true) {
    return 'closed';
  }

  if (ageHours(candidate.publishedAt, nowMs) > profile.maxAgeHours) {
    return 'stale';
  }

  if ((candidate.responsesCount ?? 0) > profile.maxResponses) {
    return 'overcrowded';
  }

  const profileExp = profile.experience?.trim() ?? '';
  const candExp = candidate.experience?.trim() ?? '';
  if (
    profileExp.length > 0 &&
    candExp.length > 0 &&
    experienceDistance(candExp, profileExp) >= 2
  ) {
    return 'grade_mismatch';
  }

  const normalizedCurrency = candidate.currency?.trim().toUpperCase() ?? '';
  if (
    profile.minSalary != null &&
    profile.minSalary > 0 &&
    candidate.salaryTo != null &&
    (normalizedCurrency === '' || normalizedCurrency === 'RUR' || normalizedCurrency === 'RUB') &&
    effectiveNetSalary(candidate.salaryTo, candidate.gross) < profile.minSalary * 0.8
  ) {
    return 'salary_low';
  }

  if (profile.excludedWords && profile.excludedWords.trim().length > 0) {
    const lowerName = candidate.name.toLowerCase();
    const phrases = profile.excludedWords
      .split(',')
      .map((phrase) => phrase.trim().toLowerCase())
      .filter((phrase) => phrase.length > 0);
    if (phrases.some((phrase) => lowerName.includes(phrase))) {
      return 'excluded_word';
    }
  }

  if (profile.isCompanyBlacklisted?.(candidate.companyName)) {
    return 'blacklisted';
  }

  return null;
}

export function chanceScore(
  candidate: ChanceScoreCandidateInput,
  profile: ChanceScoreProfileInput,
  nowMs = Date.now()
): number {
  const responses = Math.max(0, candidate.responsesCount ?? 200);
  const competition =
    35 * (1 - Math.min(1, Math.log10(1 + responses) / Math.log10(1000)));

  const hours = ageHours(candidate.publishedAt, nowMs);
  const freshness =
    hours < 6 ? 25 : hours < 24 ? 18 : hours < 72 ? 8 : 2;

  const profileExp = profile.experience?.trim() ?? '';
  const candExp = candidate.experience?.trim() ?? '';
  let grade: number;
  if (!profileExp || !candExp) {
    grade = 10;
  } else if (experienceDistance(candExp, profileExp) === 0) {
    grade = 15;
  } else {
    grade = 5;
  }

  const recruiter = candidate.recruiterOnline === true ? 10 : 0;

  let salary: number;
  if (candidate.salaryFrom == null && candidate.salaryTo == null) {
    salary = 4;
  } else if (!profile.minSalary || profile.minSalary <= 0) {
    salary = 8;
  } else {
    const effective =
      candidate.salaryFrom != null
        ? effectiveNetSalary(candidate.salaryFrom, candidate.gross)
        : effectiveNetSalary(candidate.salaryTo!, candidate.gross);
    salary = effective >= profile.minSalary ? 10 : 5;
  }

  const parsedRating = Number(
    String(candidate.employerRating ?? '').trim().replace(',', '.')
  );
  const employer =
    (Number.isFinite(parsedRating) && parsedRating >= 4 ? 3 : 0) +
    (candidate.accredited ? 2 : 0);

  const rawTotal = competition + freshness + grade + recruiter + salary + employer;
  return Math.max(0, Math.min(100, Math.round(rawTotal)));
}

export function finalScore(fit: number, chance: number): number {
  return Math.max(0, Math.min(100, Math.round(0.65 * fit + 0.35 * chance)));
}

export function computeDescriptionHash(text: string): string {
  const normalized = text
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  return createHash('sha1').update(normalized, 'utf8').digest('hex');
}

export function computeProfileFingerprint(
  resumeRawText: string,
  customPromptRules: string | null | undefined,
  minMatchScore: number,
  autoThreshold: number
): string {
  const payload = JSON.stringify([
    resumeRawText.replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim(),
    (customPromptRules ?? '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim(),
    minMatchScore,
    autoThreshold,
  ]);
  return createHash('sha1').update(payload, 'utf8').digest('hex').slice(0, 16);
}
