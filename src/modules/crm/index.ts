/** The CRM module's public surface. */
export { type Actor, type Ctx, need, actorLabel, NotFound, InvalidInput } from "./context";
export * from "./domain/normalise";
export { parseCsv, toCsv, CsvError } from "./domain/csv";
export { IMPORT_FIELDS, IMPORT_FIELD_KEYS, guessMapping, mapRow, type ImportField, type ImportMapping } from "./domain/import-mapping";
export {
  createOrganization, updateOrganization, createPerson, updatePerson, addContactPoint, removeContactPoint, getOrganization,
  getPerson, peopleOf, contactPoints, listOrganizations, ventureMembers, prepareOrganization, ORG_LIFECYCLES,
  PERSON_LIFECYCLES, LEGAL_FORMS, type OrgInput, type PersonInput, type CreateResult, type OrgRow, type PersonRow,
  type ContactPointRow, type OrgListRow, type OrgLifecycle, type PersonLifecycle, type LegalForm,
} from "./records";
export {
  findOrganizationMatches, findPersonMatches, recordCandidates, openCandidates, dismissCandidate, scanRecentForDuplicates,
  BLOCK_AT, REVIEW_FROM, type Match, type CandidateRow,
} from "./duplicates";
export { mergeOrganizations, mergePeople, type MergeResult } from "./merge";
export {
  pipelines, defaultPipeline, updateStage, createDeal, moveDeal, moveDealToKey, updateDeal, getDeal, dealsFor, board,
  stageHistory, LOST_REASONS, type LostReason, type Stage, type Pipeline, type DealRow, type DealInput,
} from "./deals";
export { addActivity, addNote, timeline, type ActivityRow, type ActivityInput } from "./timeline";
export {
  createTask, setTaskStatus, listTasks, bookAppointment, setAppointmentStatus, listAppointments, APPOINTMENT_STATUSES,
  type TaskRow, type TaskInput, type AppointmentRow, type AppointmentStatus,
} from "./tasks";
export {
  customFieldDefs, defineCustomField, removeCustomField, validateCustom, CUSTOM_FIELD_TYPES, type CustomFieldDef,
  type CustomEntity, type CustomFieldType,
} from "./custom-fields";
export { search, type SearchHit } from "./search";
export {
  uploadImport, getImport, listImports, setImportMapping, previewImport, runImport, processImport, importReport,
  rollbackImport, exportContactsCsv, MAX_IMPORT_ROWS, MAX_IMPORT_BYTES, type ImportRow, type PreviewRow, type ImportReportRow,
} from "./importer";
export { ingestWebsite, ingestAllVentures, ingestEnquiry, type IngestResult } from "./website-ingest";
export { registerCrm } from "./jobs";
