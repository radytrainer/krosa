/** Transcript export contract (docs/plan-transcript-export.md). Shared by API, worker and web. */

export type TranscriptFormat = 'DOCX' | 'PDF';
export type TranscriptCategory = 'IT_TRAINING' | 'GENERAL_TRAINING' | 'NONE';
export type StudyStatus = 'ACTIVE' | 'WITHDRAWN' | 'DROPPED_OUT';
export type TranscriptSkipReason = 'WITHDRAWN' | 'DROPPED_OUT' | 'NAME_NOT_SPLIT';
export type TranscriptWarningCode =
  | 'TITLE_MISSING'
  | 'CREDITS_UNCONFIRMED'
  | 'CATEGORY_MISSING' // per offering
  | 'BATCH_MISSING'
  | 'END_DATE_MISSING'
  | 'GENERATION_YEAR_MISSING'
  | 'GENERATION_YEAR_MISMATCH'
  | 'GRADE_SCALE_UNCONFIRMED'
  | 'SIGNER_MISSING'
  | 'SIGNATURE_MISSING';

export interface TranscriptWarning {
  code: TranscriptWarningCode;
  /** Offering warnings only. */
  offering?: { id: string; termNumber: number; title: string };
}

export interface StudentTranscriptCheck {
  exportable: boolean;
  skipReason: TranscriptSkipReason | null;
  warnings: TranscriptWarning[];
  pdfAvailable: boolean;
}

export interface GenerationTranscriptCheck {
  students: number; // all students of the generation
  exportable: number;
  skipped: { reason: TranscriptSkipReason; count: number }[];
  warnings: TranscriptWarning[]; // generation-level + offering warnings, deduplicated
  pdfAvailable: boolean;
  running: TranscriptExportView | null;
}

export type TranscriptExportStatus = 'QUEUED' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'EXPIRED';

export interface TranscriptExportView {
  id: string;
  generationId: string;
  format: TranscriptFormat;
  issueDate: string; // yyyy-mm-dd
  status: TranscriptExportStatus;
  progressCurrent: number;
  progressTotal: number;
  exported: number;
  skipped: number;
  failureCode: string | null;
  /** Codes and student IDs only (e.g. the student whose PDF conversion failed), never names. */
  failureMessage: string | null;
  queuedAt: string;
  finishedAt: string | null;
  expiresAt: string | null;
  zipSize: number | null;
}

export interface TranscriptSettingsView {
  signerName: string | null;
  signerTitle: string | null;
  place: string;
  hasSignature: boolean;
  signatureWidth: number | null;
  signatureHeight: number | null;
  updatedAt: string | null;
}

export interface TranscriptSubjectView {
  offeringId: string;
  courseCode: string;
  sheetTitle: string; // offering.title
  transcriptTitle: string | null;
  credits: string;
  creditsConfirmed: boolean;
  category: TranscriptCategory | null;
  suggestion: {
    transcriptTitle: string | null;
    credits: string | null;
    category: TranscriptCategory | null;
  } | null;
}
