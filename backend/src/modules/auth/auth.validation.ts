/**
 * The generic request-validation middleware now lives in
 * `backend/src/middleware/request-validation.ts` so every module (F-64 auth,
 * F-01 platform, …) shares one implementation. This module re-exports it to
 * keep the authentication module's imports stable.
 */
export {
  createBodyValidator,
  createQueryValidator,
  getValidatedBody,
  getValidatedQuery,
} from "../../middleware/request-validation.js";
