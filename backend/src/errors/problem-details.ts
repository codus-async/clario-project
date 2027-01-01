import type { FieldError } from "./app-error.js";

export interface ProblemDetails {
  code: string;
  title: string;
  status: number;
  detail: string;
  instance: string;
  timestamp_utc: string;
  institution_timezone: string;
  field_errors?: FieldError[];
  /** RFC 9457 extension members (e.g. `import_report` for bulk import). */
  [extension: string]: unknown;
}

export interface ErrorResponse {
  error: ProblemDetails;
}
